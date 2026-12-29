'use strict';
// Every situation the Home page can show. Run: node scripts/test-home-state.js
const assert = require('assert');
const { homeState, wifiUplink, vpnTrouble, vpnText, pathCells, joinType, groupNetworks } = require('../poa-command-center/www/poa/home-state.js');
const { lineState } = require('../poa-command-center/www/poa/line-state.js');

const homeJs = require('fs').readFileSync(require.resolve('../poa-command-center/www/poa/home.js'), 'utf8');

const base = { guard_running: true, uptime_sec: 900, eth1_link: 1, uplink: {} };
const wifi = { ...base, eth1_link: 0, default_dev: 'phy0-sta0', wan_up: true };
const rep = { connected: true, ssid: 'Hotel' };
const rescue = (reason) => ({ ov: { ...base, eth1_link: 0, uplink: { phase: 'rescue', ssid: 'Hotel', reason } } });
const on = { ...base, eth1_ip: '10.50.10.24/24' };
const tested = { ip: '10.50.10.24', at: '09:42', text: 'gateway OK' };
const line = { mode: 'krones_line', line: 'Line 3' };

// name, input, kind, colour, first action, text that must appear
const cases = [
  ['router does not answer', { ov: { ...wifi, internet_ok: true }, rep, offline: { seen: 'a minute ago' } }, 'offline', 'red', undefined, 'not answer'],
  ['router restarts', { ov: { ...wifi, internet_ok: true }, rep, offline: { restarting: true } }, 'offline', 'amber', undefined, 'restart'],
  ['service stopped', { ov: { ...base, guard_running: false } }, 'stopped', 'red', 'restart', 'restart'],
  ['service still starting', { ov: { ...base, guard_running: false, uptime_sec: 60 } }, 'none', 'gray', undefined, 'No internet'],
  ['mode not known yet', { ov: { ...base, internet_ok: true }, mode: '' }, 'loading', 'gray', undefined, 'Checking'],
  ['on a line', { ...line, ov: on }, 'line_untested', 'gray', 'test', 'Connected to Line 3'],
  ['on a tested line', { ...line, ov: on, tested }, 'line_tested', 'green', 'devices', 'You can work on Line 3'],
  ['on a line without an address yet', { ...line, ov: base, tested }, 'line_address', 'amber', 'disconnect', 'Checking the address'],
  ['a guided step failed', { ...line, ov: on, onLine: { kind: 'failed', color: 'red', label: 'Not connected', title: 'Unplug the cable', msg: 'No PLC answers.', acts: ['line'], main: true } }, 'line_failed', 'red', 'line', 'Unplug the cable'],
  ['on a line without a profile', { ...line, line: '', ov: on }, 'line_untested', 'gray', 'test', 'Connected to a line'],
  ['L2 makes no firewall promise', { ...line, mode: 'krones_l2', ov: base }, 'line_l2', 'green', 'disconnect', 'Only the laptop you chose'],
  ['line error', { ...line, ov: { ...base, last_error: 'Address in use' } }, 'line_error', 'red', 'disconnect', 'Address in use'],
  ['line error wins over a missing cable', { ...line, ov: { ...base, eth1_link: 0, last_error: 'x' } }, 'line_error', 'red', 'disconnect', 'x'],
  ['line cable out', { ...line, ov: { ...base, eth1_link: 0 } }, 'line_unplugged', 'amber', 'travel', 'is out'],
  ['a line wins over a hotel page', { ...line, ov: { ...on, captive_portal: true } }, 'line_untested', 'gray', 'test', 'Line 3'],
  ['a silent PLC is no failure', { ...line, ov: on, tested: { ...tested, silent: 'the PLC does not answer' } }, 'line_silent', 'amber', 'test', 'Connected, but the PLC'],
  ['still on the line after a refused switch', { ...line, ov: { ...on, last_error: 'CONFLICT: 10.0.0.9 is in use' }, fm: { ot_ip: '10.50.10.24' } }, 'line_untested', 'gray', 'test', 'Connected to Line 3'],
  ['signed in with the wrong device', { ov: { ...wifi, captive_portal: true }, rep, portalTried: true }, 'portal', 'amber', 'portal', 'its own internet'],
  ['hotel sign-in with an exit node', { ov: { ...wifi, captive_portal: true }, rep, exitSet: 'home-server' }, 'portal', 'amber', 'portal', 'go out directly'],
  ['the exit node may hide a sign-in page', { ov: wifi, rep, exitSet: 'home-server' }, 'no_internet', 'amber', 'direct', 'home-server'],
  ['the exit node does not work without a sign-in', { ov: { ...wifi, internet_ok: true }, rep, exitSet: 'home-server', vpn: 'signin' }, 'online', 'amber', 'signin', 'does not go through home-server'],
  ['Tailscale never used', { ov: { ...wifi, internet_ok: true }, rep, vpn: 'signin' }, 'online', 'green', undefined, 'You are online'],
  ['locked to an access point somewhere else', { ...rescue('out_of_range'), rep: { locked_bssid: '02:00:00:00:00:01' } }, 'missing', 'amber', 'unlock', 'one access point only'],
  ['new network refused, old one is back', { ov: { ...wifi, internet_ok: true }, rep, join: { phase: 'refused', ssid: 'Cafe' } }, 'kept', 'amber', 'password', "online through 'Hotel'"],
  ['the network works after all', { ov: { ...wifi, internet_ok: true }, rep, join: { phase: 'timeout', ssid: 'Hotel' } }, 'online', 'green', undefined, 'online'],
  ['hotel sign-in', { ov: { ...wifi, captive_portal: true }, rep }, 'portal', 'amber', 'portal', 'sign in'],
  ['online over Wi-Fi', { ov: { ...wifi, internet_ok: true }, rep }, 'online', 'green', undefined, "Wi-Fi 'Hotel'"],
  ['online before the Wi-Fi details arrive', { ov: { ...wifi, internet_ok: true, sta_ip: '172.16.0.2', sta_ssid: 'Hotel' } }, 'online', 'green', undefined, "Wi-Fi 'Hotel'"],
  ['online over the cable, Wi-Fi joined too', { ov: { ...base, internet_ok: true, default_dev: 'eth1' }, rep }, 'online', 'green', undefined, 'the WAN cable'],
  ['online through an exit node', { ov: { ...wifi, internet_ok: true }, rep, exit: 'home-server' }, 'online', 'green', undefined, 'exit node home-server'],
  ['saved Wi-Fi refused the password', rescue('refused'), 'refused', 'red', 'password', "'Hotel' refused"],
  ['saved Wi-Fi out of range', rescue('out_of_range'), 'missing', 'amber', undefined, 'not in range'],
  ['saved Wi-Fi silent', rescue('no_answer'), 'missing', 'amber', undefined, 'does not answer'],
  ['router is connecting', { ov: { ...base, uplink: { phase: 'trying', ssid: 'Hotel' } } }, 'connecting', 'amber', undefined, "'Hotel'"],
  ['connection lost', { ov: { ...base, uplink: { phase: 'lost', ssid: '' } } }, 'connecting', 'amber', undefined, 'saved Wi-Fi'],
  ['Wi-Fi gives no address', { ov: { ...base, eth1_link: 0, uplink: { phase: 'ok', ssid: 'Hotel', reason: 'no_address' } } }, 'no_address', 'amber', 'pick', 'gives no address'],
  ['locked access point gives no address', { ov: { ...base, eth1_link: 0, uplink: { phase: 'ok', ssid: 'Hotel', reason: 'no_address_locked' } } }, 'no_address_locked', 'amber', 'unlock', 'Only this access point'],
  ['no internet behind the Wi-Fi', { ov: wifi, rep }, 'no_internet', 'amber', 'pick', 'the internet does not'],
  ['nothing connected', { ov: { ...base, eth1_link: 0 } }, 'none', 'gray', undefined, 'Choose a Wi-Fi'],
  ['choosing while online', { ov: { ...wifi, internet_ok: true }, rep, picking: true }, 'pick', 'gray', 'unpick', 'Choose a Wi-Fi'],
  ['joining replaces the old status', { ov: { ...wifi, internet_ok: true }, rep, join: { phase: 'busy', ssid: 'Cafe' } }, 'joining', 'amber', undefined, "'Cafe'"],
  ['joining does not hide a line', { ...line, ov: on, join: { phase: 'busy', ssid: 'Cafe' } }, 'line_untested', 'gray', 'test', 'Line 3'],
  ['joined, internet not checked yet', { ov: wifi, join: { phase: 'checking', ssid: 'Cafe' } }, 'checking', 'amber', undefined, "Connected to 'Cafe'"],
  ['joined a hotel Wi-Fi', { ov: { ...wifi, captive_portal: true }, join: { phase: 'checking', ssid: 'Cafe' } }, 'portal', 'amber', 'portal', 'sign in'],
  ['new network refused the password', { ...rescue('out_of_range'), join: { phase: 'refused', ssid: 'Cafe' } }, 'refused', 'red', 'password', "'Cafe' refused"],
  ['new network rejects the router', { ov: base, join: { phase: 'rejected', ssid: 'Cafe' } }, 'rejected', 'red', 'retry', 'did not let'],
  ['new network too slow', { ov: base, join: { phase: 'timeout', ssid: 'Cafe' } }, 'timeout', 'amber', 'retry', 'in time'],
  ['new network joined, but no address', { ov: base, join: { phase: 'no_address', ssid: 'Cafe' } }, 'no_address', 'amber', 'pick', 'keeps trying']
];
for (const [name, input, kind, color, act, text] of cases) {
  const onLine = lineState({ ov: input.ov, fm: { mode: input.mode || 'travel', ...input.fm }, profile: input.line ? { name: input.line } : null, tested: input.tested });
  const r = homeState({ mode: 'travel', onLine, ...input });
  assert.strictEqual(r.kind, kind, name);
  assert.strictEqual(r.color, color, name);
  assert.strictEqual(r.acts[0], act, name);
  // Every button that is offered must exist on the page
  r.acts.forEach(a => assert(new RegExp(`^  ${a}: \\[`, 'm').test(homeJs), `${name}: no button for ${a}`));
  assert(`${r.title} ${r.msg}`.includes(text), `${name}: "${r.title} ${r.msg}" lacks "${text}"`);
  assert.strictEqual(r.nets, ['pick', 'missing', 'none'].includes(kind), name);
}

assert.strictEqual(wifiUplink({ ov: { default_dev: 'eth1' }, rep }), '');
assert.strictEqual(vpnTrouble({ data: { BackendState: 'Running', Self: { Online: false } } }), 'silent');
assert(vpnText({ data: { BackendState: 'Running', Self: { Online: false } } }, null, '').includes('no contact'));
assert.strictEqual(vpnText({ data: { BackendState: 'Running' } }, null, ''), 'Tailscale is on, traffic goes out directly.');
assert(vpnText({}, { connected: true }, '').includes('WireGuard is connected'));

// The row of facts on a laptop
const ts = (o) => ({ data: { BackendState: 'Running', Self: { TailscaleIPs: ['100.64.0.1'], Online: true }, Peer: { a: { Online: true }, b: { Online: false } }, ...o } });
const cells = (o) => Object.fromEntries(pathCells({ mode: 'travel', rep: {}, ts: ts(), ap: { ssid: 'POA' }, exit: '', ...o }).map(c => [c.name, c]));
const seen = (c) => [c.color, c.value, c.note];
const hotel = cells({ ov: { ...wifi, internet_ok: true, lan_ip: '192.168.8.1/24' }, rep: { ...rep, signal: -61, channel: 6, ip: '10.0.0.5' } });
assert.deepStrictEqual(Object.keys(hotel), ['Wi-Fi', 'Internet', 'Tailscale', 'Router']);
assert.deepStrictEqual(seen(hotel['Wi-Fi']), ['green', 'Hotel', '-61 dBm, channel 6']);
assert.deepStrictEqual(seen(hotel.Internet), ['green', 'Works', 'Router is 10.0.0.5 there']);
assert.deepStrictEqual(seen(hotel.Tailscale), ['green', '100.64.0.1', '1 of 2 devices online']);
assert.deepStrictEqual(seen(hotel.Router), ['green', '192.168.8.1', 'Its Wi-Fi: POA']);
assert.strictEqual(cells({ ov: wifi, rep: { ...rep, signal: -85 } })['Wi-Fi'].color, 'amber', 'a weak signal is not green');
assert.deepStrictEqual(seen(cells({ ov: { ...base, internet_ok: true, default_dev: 'eth1', wan_link_speed: '100M', eth1_ip: '10.1.1.9/24' }, rep })['WAN cable']), ['green', 'Plugged in', '100 Mbps']);
const at = (o, t) => cells({ mode: 'krones_line', ov: { ...on, wan_link_speed: '100M', ...o }, tested: t });
assert.deepStrictEqual(seen(at({}, null)['Router address on the line']), ['green', '10.50.10.24', 'WAN cable is in, 100 Mbps']);
assert.deepStrictEqual(seen(at({}, null)['Gateway and PLC']), ['gray', 'Not tested', '']);
assert.deepStrictEqual(seen(at({}, tested)['Gateway and PLC']), ['green', 'Answered', 'At 09:42']);
for (const [why, o] of [['cable out', { eth1_link: 0 }], ['conflict', { last_error: 'x' }], ['no address', { eth1_ip: '' }], ['other address', { eth1_ip: '10.50.10.25/24' }]]) {
  assert.strictEqual(at(o, tested)['Gateway and PLC'].color, 'gray', `an old test does not count: ${why}`);
}
assert.deepStrictEqual(seen(at({}, { ...tested, silent: 'the PLC does not answer' })['Gateway and PLC']).slice(0, 2), ['amber', 'No full answer']);
assert.deepStrictEqual(seen(cells({ mode: 'krones_line', ov: { ...on, wan_up: true }, rep }).Internet).slice(0, 2), ['green', 'Hotel'], 'the router does not test the internet on a line');
assert.strictEqual(at({}, null).Internet.color, 'amber', 'no Wi-Fi on a line');
assert.notStrictEqual(at({ eth1_link: 0 }, null)['Router address on the line'].color, 'green');
assert(!('Gateway and PLC' in cells({ mode: 'krones_l2', ov: base })), 'the router cannot test a line in L2');
const tail = (o) => seen(cells({ ov: wifi, ts: { data: o } }).Tailscale);
assert.deepStrictEqual(tail({ BackendState: 'Running', Self: { Online: false } }), ['amber', 'No contact', 'Others cannot reach this router']);
assert.deepStrictEqual(tail({ BackendState: 'NeedsLogin' }).slice(0, 2), ['amber', 'Sign-in needed']);
assert.deepStrictEqual(tail({ BackendState: 'Stopped' }).slice(0, 2), ['gray', 'Off']);
assert.deepStrictEqual(tail({}).slice(0, 2), ['gray', '...']);

const enc = (o) => ({ ssid: 'x', encryption: { enabled: true, ...o } });
assert.strictEqual(joinType({ encryption: { enabled: false } }), 'none');
assert.strictEqual(joinType(enc({ wpa: [2], authentication: ['psk'] })), 'psk2');
assert.strictEqual(joinType(enc({ wpa: [2, 3], authentication: ['psk', 'sae'] })), 'psk2');
assert.strictEqual(joinType(enc({ wpa: [3], authentication: ['sae'] })), 'sae-mixed');
assert.strictEqual(joinType(enc({ wpa: [2], authentication: ['802.1x'] })), '');
assert.strictEqual(joinType(enc({ wep: ['open'] })), '');
assert.strictEqual(joinType(enc({})), 'psk2');

const g = groupNetworks([{ ssid: 'a', signal: -80 }, { ssid: '', signal: -20 }, { ssid: 'b', signal: -60 }, { ssid: 'a', signal: -50, channel: 6 }]);
assert.deepStrictEqual(g, [{ ssid: 'a', signal: -50, channel: 6, count: 2 }, { ssid: 'b', signal: -60, count: 1 }]);
const twins = groupNetworks([{ ...enc({ authentication: ['psk'] }), signal: -70 }, { ssid: 'x', signal: -40, encryption: { enabled: false } }]);
assert.deepStrictEqual(twins.map(n => [joinType(n), n.count]), [['none', 1], ['psk2', 1]], 'an open network does not hide a protected one of the same name');
console.log(`home state: ${cases.length} situations OK`);
