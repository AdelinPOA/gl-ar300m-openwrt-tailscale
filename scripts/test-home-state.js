'use strict';
// Every situation the Home page can show. Run: node scripts/test-home-state.js
const assert = require('assert');
const { homeState, wifiUplink, vpnText, joinType, groupNetworks } = require('../poa-command-center/www/poa/home-state.js');

const base = { guard_running: true, uptime_sec: 900, eth1_link: 1, uplink: {} };
const wifi = { ...base, eth1_link: 0, default_dev: 'phy0-sta0', wan_up: true };
const rep = { connected: true, ssid: 'Hotel' };
const rescue = (reason) => ({ ov: { ...base, eth1_link: 0, uplink: { phase: 'rescue', ssid: 'Hotel', reason } } });
const line = { mode: 'krones_line', modeName: 'Krones Line', line: 'Line 3' };

// name, input, kind, colour, first action, text that must appear
const cases = [
  ['router does not answer', { ov: { ...wifi, internet_ok: true }, rep, offline: { seen: 'a minute ago' } }, 'offline', 'red', undefined, 'not answer'],
  ['router restarts', { ov: { ...wifi, internet_ok: true }, rep, offline: { restarting: true } }, 'offline', 'amber', undefined, 'restart'],
  ['service stopped', { ov: { ...base, guard_running: false } }, 'stopped', 'red', 'restart', 'restart'],
  ['service still starting', { ov: { ...base, guard_running: false, uptime_sec: 60 } }, 'none', 'gray', undefined, 'No internet'],
  ['mode not known yet', { ov: { ...base, internet_ok: true }, mode: '' }, 'loading', 'gray', undefined, 'Checking'],
  ['on a line', { ...line, ov: base }, 'line', 'green', 'devices', 'Connected to Line 3'],
  ['on a line without a profile', { ...line, line: '', ov: base }, 'line', 'green', 'devices', 'Connected to a line'],
  ['L2 makes no firewall promise', { ...line, mode: 'krones_l2', ov: base }, 'line', 'green', 'devices', 'only the laptop you chose'],
  ['line error', { ...line, ov: { ...base, last_error: 'Address in use' } }, 'line_error', 'red', 'disconnect', 'Address in use'],
  ['line error wins over a missing cable', { ...line, ov: { ...base, eth1_link: 0, last_error: 'x' } }, 'line_error', 'red', 'disconnect', 'x'],
  ['line cable out', { ...line, ov: { ...base, eth1_link: 0 } }, 'line_unplugged', 'amber', 'disconnect', 'is out'],
  ['a line wins over a hotel page', { ...line, ov: { ...base, captive_portal: true } }, 'line', 'green', 'devices', 'Line 3'],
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
  ['locked access point gives no address', { ov: { ...base, eth1_link: 0, uplink: { phase: 'ok', ssid: 'Hotel', reason: 'no_address_locked' } } }, 'no_address_locked', 'amber', 'wifi', 'Only this access point'],
  ['no internet behind the Wi-Fi', { ov: wifi, rep }, 'no_internet', 'amber', 'pick', 'the internet does not'],
  ['nothing connected', { ov: { ...base, eth1_link: 0 } }, 'none', 'gray', undefined, 'Choose a Wi-Fi'],
  ['choosing while online', { ov: { ...wifi, internet_ok: true }, rep, picking: true }, 'pick', 'gray', 'unpick', 'Choose a Wi-Fi'],
  ['joining replaces the old status', { ov: { ...wifi, internet_ok: true }, rep, join: { phase: 'busy', ssid: 'Cafe' } }, 'joining', 'amber', undefined, "'Cafe'"],
  ['joining does not hide a line', { ...line, ov: base, join: { phase: 'busy', ssid: 'Cafe' } }, 'line', 'green', 'devices', 'Line 3'],
  ['joined, internet not checked yet', { ov: wifi, join: { phase: 'checking', ssid: 'Cafe' } }, 'checking', 'amber', undefined, "Connected to 'Cafe'"],
  ['joined a hotel Wi-Fi', { ov: { ...wifi, captive_portal: true }, join: { phase: 'checking', ssid: 'Cafe' } }, 'portal', 'amber', 'portal', 'sign in'],
  ['new network refused the password', { ...rescue('out_of_range'), join: { phase: 'refused', ssid: 'Cafe' } }, 'refused', 'red', 'password', "'Cafe' refused"],
  ['new network rejects the router', { ov: base, join: { phase: 'rejected', ssid: 'Cafe' } }, 'rejected', 'red', 'retry', 'did not let'],
  ['new network too slow', { ov: base, join: { phase: 'timeout', ssid: 'Cafe' } }, 'timeout', 'amber', 'retry', 'in time'],
  ['new network joined, but no address', { ov: base, join: { phase: 'no_address', ssid: 'Cafe' } }, 'no_address', 'amber', 'pick', 'keeps trying']
];
for (const [name, input, kind, color, act, text] of cases) {
  const r = homeState({ mode: 'travel', modeName: 'Travel Mode', ...input });
  assert.strictEqual(r.kind, kind, name);
  assert.strictEqual(r.color, color, name);
  assert.strictEqual(r.acts[0], act, name);
  assert(`${r.title} ${r.msg}`.includes(text), `${name}: "${r.title} ${r.msg}" lacks "${text}"`);
  assert.strictEqual(r.nets, ['pick', 'missing', 'none'].includes(kind), name);
}

assert.strictEqual(wifiUplink({ ov: { default_dev: 'eth1' }, rep }), '');
assert.strictEqual(vpnText({ data: { BackendState: 'Running' } }, null, ''), 'Tailscale is on, traffic goes out directly.');
assert(vpnText({}, { connected: true }, '').includes('WireGuard is connected'));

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
