'use strict';
// Every situation the Settings page can show, and what its saves send. Run: node scripts/test-settings-state.js
const assert = require('assert');
const S = require('../poa-command-center/www/poa/settings-state.js');
let n = 0;
const eq = (a, b, name) => { n++; assert.deepStrictEqual(a, b, name); };

// Internet Wi-Fi: status, repeater, mode, own attempt -> kind, value, actions
const ov = { guard_running: true, uptime_sec: 900 };
const online = { ...ov, internet_ok: true, wan_up: true, sta_ip: '10.0.0.5', sta_ssid: 'Hotel', default_dev: 'phy0-sta0' };
const on = { connected: true, ssid: 'Hotel' };
const lost = (reason) => ({ ...ov, uplink: { phase: 'rescue', ssid: 'Hotel', reason } });
const at = (phase) => ({ phase, ssid: 'Hotel' });
for (const [name, o, rep, mode, join, kind, value, acts] of [
  ['mode not known yet', ov, {}, '', null, 'loading', '...', []],
  ['control service down', { uptime_sec: 900 }, {}, 'travel', null, 'stopped', 'Problem', ['restart']],
  ['not connected', ov, {}, 'travel', null, 'none', 'Not connected', []],
  ['online by Wi-Fi', online, on, 'travel', null, 'online', 'Hotel', []],
  ['online by cable', { ...online, default_dev: 'eth1' }, {}, 'travel', null, 'online', 'Internet by cable', []],
  ['joining', ov, {}, 'travel', at('busy'), 'joining', 'Connecting', []],
  ['joined, testing', ov, {}, 'travel', at('checking'), 'checking', 'Connecting', []],
  ['sign-in page', { ...ov, captive_portal: true }, on, 'travel', null, 'portal', 'Sign-in needed', ['portal']],
  ['no internet', { ...ov, wan_up: true }, on, 'travel', null, 'no_internet', 'No internet', []],
  ['wrong password', ov, {}, 'travel', at('refused'), 'refused', 'Not connected', ['password']],
  ['not let in', ov, {}, 'travel', at('rejected'), 'rejected', 'Not connected', ['retry']],
  ['timed out', ov, {}, 'travel', at('timeout'), 'timeout', 'Not connected', ['retry']],
  ['out of range', lost('missing'), {}, 'travel', null, 'missing', 'Out of reach', []],
  ['joined, but no address', ov, {}, 'travel', at('no_address'), 'no_address', 'No address', []],
  ['locked access point gives no address', { ...ov, uplink: { phase: 'ok', ssid: 'Hotel', reason: 'no_address_locked' } }, {}, 'travel', null, 'no_address_locked', 'No address', ['unlock']],
  ['router is trying', { ...ov, uplink: { phase: 'trying', ssid: 'Hotel' } }, {}, 'travel', null, 'connecting', 'Connecting', []],
  ['on a line, online', online, on, 'krones_line', null, 'online', 'Hotel', []],
  ['on a line, joined; the router reports no internet there', { ...online, internet_ok: false }, on, 'krones_line', null, 'online', 'Hotel', []],
  ['on a line, joining', ov, {}, 'krones_machine', at('busy'), 'joining', 'Connecting', []],
  ['on a line, no Wi-Fi', ov, {}, 'krones_line', null, 'none', 'Not connected', []],
  ['on a line, only the line answers', { ...ov, wan_up: true }, {}, 'krones_line', null, 'none', 'Not connected', []]
]) {
  const r = S.wifiState({ ov: o, rep, mode, join });
  eq([r.kind, r.value, r.acts], [kind, value, acts], name);
  if (mode.startsWith('krones')) assert(!/plug|WAN port/.test(r.msg), `${name}: never suggest moving the cable on a line`);
}

// The router's own Wi-Fi
const ap = { ssid: 'Mine', encryption: 'psk2' };
eq(S.apState({}).value, '...', 'not loaded');
eq(S.apState(ap), { value: 'Mine', msg: '' }, 'on');
eq(S.apState({ ...ap, disabled: true }).value, 'Off', 'off');
assert(/no password/.test(S.apState({ ...ap, encryption: 'none' }).msg), 'open Wi-Fi is pointed out');
eq(S.apError(ap, { channel: '6' }), '', 'other settings need no password');
assert(S.apError(ap, { ssid: '' }), 'empty name');
assert(S.apError(ap, { ssid: 'é'.repeat(17) }), '34 bytes');
eq(S.apError(ap, { ssid: 'é'.repeat(16) }), '', '32 bytes');
assert(S.apError(ap, { key: 'short' }) && S.apError(ap, { key: 'pässword1' }), 'bad passwords');
assert(S.apError({ ...ap, encryption: 'none' }, { encryption: 'psk2' }), 'closing an open Wi-Fi needs a password');
eq(S.apWarning({ ssid: 'x', key: 'y' }), null, 'no question for a new name');
eq(S.apWarning({ disabled: true })[2], 'Turn off', 'question before the Wi-Fi goes off');
eq(S.apWarning({ disabled: false }), null, 'none for turning it on');
eq(S.apWarning({ encryption: 'none' })[2], 'Remove password', 'question before it is open');
assert(/'New' again with the new password/.test(S.apSaved(ap, { ssid: 'New', key: '12345678' })));
assert(/'Mine' again with/.test(S.apSaved(ap, { key: '12345678' })));
assert(!/again/.test(S.apSaved(ap, { channel: '6' })));

// Tailscale
const office = { ID: 'n1', HostName: 'office', TailscaleIPs: ['100.64.0.9'], Online: true, ExitNodeOption: true };
const old = { ID: 'n2', HostName: 'attic', TailscaleIPs: ['100.64.0.8'], Online: false, ExitNodeOption: true };
const prefs = { RouteAll: true, RunSSH: true, CorpDNS: false, AdvertiseRoutes: ['0.0.0.0/0', '::/0'] };
const ts = (data, p = prefs) => ({ running: 1, prefs: p, data: { BackendState: 'Running', Self: { TailscaleIPs: ['100.64.0.1'] }, Peer: { a: old, b: office }, ...data } });
const direct = ts({}), via = ts({ ExitNodeStatus: { Online: true, TailscaleIPs: ['100.64.0.9/32'] } });
const dead = ts({}, { ...prefs, ExitNodeID: 'n2' });
const off = { running: 0, prefs: {}, data: {} };
for (const [name, t, kind, act] of [
  ['not loaded', undefined, 'loading', ''], ['off', off, 'off', 'up'], ['stopped, service on', ts({ BackendState: 'Stopped' }), 'off', 'up'],
  ['on', direct, 'on', 'down'], ['starting', ts({ BackendState: 'Starting' }), 'starting', 'down'],
  ['needs sign-in', ts({ BackendState: 'NeedsLogin' }), 'signin', 'up'],
  ['sign-in page ready', ts({ BackendState: 'NeedsLogin', AuthURL: 'https://x' }), 'signin', 'down'],
  ['needs approval', ts({ BackendState: 'NeedsMachineAuth' }), 'approve', 'down']
]) { const r = S.vpnState(t); eq([r.kind, r.act], [kind, act], name); }

for (const [name, t, value, usable] of [
  ['not loaded', undefined, '...', false], ['Tailscale off', off, 'Needs Tailscale', false], ['direct', direct, 'Direct', true],
  ['in use', via, 'office', true], ['in use but offline', dead, 'attic', true], ['none offered', ts({ Peer: {} }), 'Direct', false]
]) { const r = S.exitState(t); eq([r.value, r.usable], [value, usable], `exit node: ${name}`); }
eq(S.exitState(dead).bad, true, 'an offline exit node is a problem');
eq(S.exitChoices(direct).map(x => x.name), ['office', 'attic'], 'online first');
eq(S.exitChoices(ts({ Peer: { a: { ...office, ExitNodeOption: false } } }, { ...prefs, ExitNodeID: 'n1' })).length, 1, 'the one in use stays in the list');

const all = { exit_node: '', accept_routes: true, ssh: true, accept_dns: false, advertise_exit: true };
eq(S.tsArgs(direct, {}), all, 'options are sent as they are');
eq(S.tsArgs(via, { ssh: false }), { ...all, exit_node: '100.64.0.9', ssh: false }, 'one change keeps the rest');
eq(S.tsArgs(dead, {}).exit_node, '100.64.0.8', 'an offline exit node is not dropped');
eq(S.tsArgs(via, { exit_node: '' }), all, 'going direct');
eq(S.tsArgs(off, { ssh: true }), null, 'never send guesses while Tailscale is off');

for (const h of ['100.64.0.1', '100.127.9.9', 'router.tail1.ts.net']) eq(S.viaTailnet(h), true, h);
for (const h of ['192.168.8.1', '100.63.0.1', '100.128.0.1', 'router.lan']) eq(S.viaTailnet(h), false, h);

assert(S.passwordError('short', 'short') && S.passwordError('longenough', 'different1') && S.passwordError('pässword99', 'pässword99'));
eq(S.passwordError('longenough', 'longenough'), '', 'good password');
console.log(`settings state: ${n} checks OK`);
