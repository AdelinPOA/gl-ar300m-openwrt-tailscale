'use strict';
// Every situation the Line page can show. Run: node scripts/test-line-state.js
const assert = require('assert');
const L = require('../poa-command-center/www/poa/line-state.js');

const profiles = [
  { id: 'a', name: 'Line 3', mode: 'krones_line', ot_ip: '10.50.10.24' },
  { id: 'b', name: 'Labeller', mode: 'krones_machine', ot_ip: '192.168.0.240' },
  { id: 'c', name: 'Packer', mode: 'krones_machine', ot_ip: '192.168.0.240' },
  { id: 'd', name: 'Washer', mode: 'krones_machine', ot_ip: '192.168.7.240' }
];
const line = { mode: 'krones_line', active_profile: 'a', ot_ip: '10.50.10.24', ot_gateway: '10.50.10.1', profiles };
const machine = (ip) => ({ mode: 'krones_machine', active_profile: '', ot_ip: ip, profiles });
const on = { eth1_link: 1, eth1_ip: '10.50.10.24/24', last_error: '' };
const tested = { ip: '10.50.10.24', text: 'gateway OK' };

// name, status, field mode, tested, kind, colour, actions, text that must appear
const cases = [
  ['mode not known yet', on, {}, null, 'loading', 'gray', [], 'Checking'],
  ['no saved lines', on, { mode: 'travel', profiles: [] }, null, 'choose', 'gray', [], 'first line'],
  ['choose, cable out', { eth1_link: 0 }, { mode: 'travel', profiles }, null, 'choose', 'gray', [], 'leave the line cable out'],
  ['choose, some cable in', { eth1_link: 1 }, { mode: 'travel', profiles }, null, 'choose', 'gray', [], 'just connect'],
  ['connected, not tested', on, line, null, 'untested', 'gray', ['test', 'disconnect'], 'Connected to Line 3'],
  ['tested', on, line, tested, 'tested', 'green', ['disconnect'], 'You can work on Line 3'],
  ['a test of another address does not count', on, line, { ip: '10.50.10.25', text: '' }, 'untested', 'gray', ['test', 'disconnect'], 'not tested'],
  ['address not taken yet', { ...on, eth1_ip: '' }, line, tested, 'address', 'amber', ['disconnect'], '10.50.10.24 only if nobody'],
  ['duplicate address', { ...on, eth1_ip: '', last_error: 'CONFLICT: x' }, line, tested, 'error', 'red', ['disconnect'], 'CONFLICT'],
  ['cable out', { ...on, eth1_link: 0 }, line, tested, 'unplugged', 'amber', ['travel'], 'Line 3 is out'],
  ['the PLC is silent', on, line, { ...tested, silent: 'the PLC does not answer', text: 'You can go on' }, 'silent', 'amber', ['test', 'disconnect'], 'Connected, but the PLC'],
  ['a refused switch leaves the line as it was', { ...on, last_error: 'CONFLICT: 10.0.0.9 is in use' }, line, tested, 'tested', 'green', ['disconnect'], 'Line 3'],
  ['L2', { ...on, eth1_ip: '' }, { mode: 'krones_l2', profiles }, null, 'l2', 'green', ['disconnect'], 'Only the laptop'],
  ['L2, cable out', { eth1_link: 0 }, { mode: 'krones_l2', profiles }, null, 'unplugged', 'amber', ['travel'], 'is out']
];
for (const [name, ov, fm, t, kind, color, acts, text] of cases) {
  const r = L.lineState({ ov, fm, tested: t, profile: L.activeProfile(fm, '') });
  assert.strictEqual(r.kind, kind, name);
  assert.strictEqual(r.color, color, name);
  assert.deepStrictEqual(r.acts, acts, name);
  assert.strictEqual(r.devices, ['tested', 'silent', 'untested'].includes(kind), `${name}: devices only when they can answer`);
  assert.strictEqual(r.saved, !['loading', 'choose'].includes(kind), `${name}: saved lines stay in reach while on a line`);
  assert(`${r.title} ${r.msg}`.includes(text), `${name}: "${r.title} ${r.msg}" lacks "${text}"`);
}

// Which saved line this is
assert.strictEqual(L.activeProfile(line, '').name, 'Line 3');
assert.strictEqual(L.activeProfile({ ...line, active_profile: '' }, 'a'), null);
assert.strictEqual(L.activeProfile(machine('192.168.0.240'), ''), null, 'two machines share the address');
assert.strictEqual(L.activeProfile(machine('192.168.0.240'), 'c').name, 'Packer');
assert.strictEqual(L.activeProfile(machine('192.168.7.240'), '-'), null, 'a typed address gets no name of a saved machine');
assert.strictEqual(L.activeProfile(machine('192.168.7.240'), 'c').name, 'Washer', 'the only one with this address');
assert.strictEqual(L.activeProfile({ mode: 'travel', profiles }, 'a'), null);

// No answer from the router: never green, no buttons, and it says where the router was
const off = L.lineState({ ov: on, fm: line, tested, profile: profiles[0], offline: { seen: '' } });
assert.deepStrictEqual([off.kind, off.acts, off.devices], ['offline', [], false]);
assert(off.color !== 'green' && off.msg.includes('Line 3'), off.msg);

// Guided steps
const run = (step, kind, msg) => L.runState({ step, kind, msg, name: 'Line 3' });
assert.strictEqual(run(3, 'bad', 'Unplug the cable. No PLC answers.').title, 'Unplug the cable');
assert.strictEqual(run(3, 'bad', 'Unplug the cable. No PLC answers.').msg, 'No PLC answers.');
assert.strictEqual(run(1, 'bad', 'Still plugged in.').title, 'This step did not work');
assert.strictEqual(run(2, 'info', 'x').title, 'Plug the line cable into the WAN port');
assert.strictEqual(run(-1, 'good', 'x').title, 'Disconnected');
for (let i = 1; i < L.STEPS.length; i++) assert(run(i, 'info', 'x').title, `step ${i} has a title`);

// Another address: free, in the same network, not the gateway; and who has the first one
const scan = { results: [{ ip: '192.168.0.240', free: false, mac: '02:00:00:00:00:09' }, { ip: '192.168.0.241', free: false }, { ip: '192.168.0.245', free: true }] };
assert.deepStrictEqual(L.otherAddress('192.168.0.240', '255.255.255.0', '', scan), { mac: '02:00:00:00:00:09', free: '192.168.0.245' });
assert.strictEqual(L.otherAddress('192.168.0.240', '255.255.255.0', '192.168.0.245', scan).free, '', 'never the gateway');
assert.strictEqual(L.otherAddress('192.168.0.10', '255.255.255.240', '', scan).free, '', 'not outside the netmask');
assert.deepStrictEqual(L.otherAddress('192.168.0.240', '', '', null), { mac: '', free: '' });

// Devices
const ips = (d) => d.map(x => x.ip).join(' ');
assert.strictEqual(ips(L.lineDevices(machine('192.168.0.240'), null, null)), '192.168.0.2 192.168.0.250');
assert.strictEqual(ips(L.lineDevices(line, { probe_ips: '10.50.10.1 10.50.10.11' }, null)), '10.50.10.1 10.50.10.11');
const devs = [{ ip: '1', role: 'plc', machine: 'Filler' }, { ip: '2', role: 'switch' }, { ip: '3', role: 'energy' }];
assert.strictEqual(L.lineDevices(line, null, { devices: devs }), devs);
assert.strictEqual(ips(L.filterDevices(devs, 'net', '')), '2');
assert.strictEqual(ips(L.filterDevices(devs, 'oem', '')), '3');
assert.strictEqual(ips(L.filterDevices(devs, 'all', ' FILL')), '1');
console.log(`line state: ${cases.length} situations OK`);
