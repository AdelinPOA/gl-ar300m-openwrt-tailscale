'use strict';
// What the Tools page says about the router, a test and the log. Run: node scripts/test-tools-state.js
const assert = require('assert');
const T = require('../poa-command-center/www/poa/tools-state.js');
let n = 0;
const is = (got, want, name) => { assert.deepStrictEqual(got, want, name); n++; };

const ov = { uptime_sec: 900, guard_running: true, load: '0.4 0.3 0.2', mem_total_kb: 120000, mem_avail_kb: 40000, ov_total_kb: 6000, ov_avail_kb: 3000 };
const h = (more, cpu = 10) => { const r = T.health({ ...ov, ...more }, cpu); return [r.value, r.bad]; };
is(h({}), ['Good', false], 'healthy');
is(h({}, null), ['Good', false], 'one reading of the processor is not a problem');
is(h({ mem_avail_kb: 8000 }), ['Memory is almost full', true], 'low memory');
is(h({ ov_avail_kb: 100 }), ['Storage is almost full', true], 'full storage');
is(h({}, 99), ['The processor is very busy', true], 'busy');
is(h({ guard_running: false }), ['The control service is not running', true], 'guard down');
is(h({ guard_running: false, uptime_sec: 60 }), ['Good', false], 'guard still starting');
is(T.health({}, null).value, '...', 'nothing read yet');
is(T.health({ uptime_sec: 900, guard_running: true }, null).value, 'Good', 'sizes missing from the status are not a full disk');

const run = (name, running) => ({ name, running, pid: running ? 12 : '—' });
is(T.services([run('dnsmasq', true), run('tailscaled', false)]).value, 'Good, 1 off', 'Tailscale may be off');
is(T.services([run('dnsmasq', true), run('tailscaled', false)]).rows[1].text, 'Off', 'and says so');
is(T.services([run('ar300m-guard', false)]).bad, true, 'the control service may not');
is(T.services([]).value, '...', 'not read yet');

is(T.testError('ping', '', ''), 'Enter an address or a name.', 'empty');
assert(T.testError('ping', 'http://a.b/c', '')); n++;
assert(T.testError('ping', '-c5', '')); n++;
assert(T.testError('tcp', '10.0.0.1', '70000')); n++;
is(T.testError('tcp', '10.0.0.1', '102'), '', 'fine');

const kind = (mode, output, more) => T.testResult(mode, 'x.test', '102', { output, ...more }).kind;
is(kind('ping', '3 packets transmitted, 3 packets received, 0% packet loss\nround-trip min/avg/max = 1.0/20.4/30.1 ms'), 'good');
is(T.testResult('ping', 'x', '', { output: '0% packet loss\nround-trip min/avg/max = 1.0/20.4/30.1 ms' }).msg, 'It takes 20 ms.');
is(kind('ping', '3 packets transmitted, 1 packets received, 66% packet loss'), 'warn', 'some lost');
is(kind('ping', '3 packets transmitted, 0 packets received, 100% packet loss'), 'bad', 'all lost');
is(T.testResult('ping', 'x', '', { output: "ping: bad address 'x'" }).title, 'The name x was not found');
is(kind('tcp', 'TCP 10.0.0.1:102 -> OPEN'), 'good');
is(kind('tcp', 'TCP OPEN.test:102 -> CLOSED / TIMEOUT'), 'bad');
is(T.testResult('dns', 'x', '', { output: 'Server:\t127.0.0.1\nAddress:\t127.0.0.1:53\n\nName:\tx\nAddress: 1.2.3.4' }).msg, '1.2.3.4', 'the address of the DNS server is not the answer');
is(kind('dns', "Server:\t127.0.0.1\nAddress:\t127.0.0.1:53\n\n** server can't find x: NXDOMAIN"), 'bad');
assert(T.testResult('ping', 'x.test', '', { output: '' }).msg.includes('name')); n++;
is(kind('traceroute', 'traceroute to x.test (1.2.3.4), 20 hops max\n 1  10.0.0.1  1 ms\n 2  1.2.3.4  9 ms'), 'good');
is(kind('traceroute', 'traceroute to x.test (1.2.3.4), 20 hops max\n 1  10.0.0.1  1 ms\n 2  *\n 3  *'), 'warn', 'stops on the way');
is(kind('traceroute', 'traceroute to x.test (1.2.3.4), 20 hops max\n 1  *'), 'bad');
const hops = (end) => 'traceroute to x.test (1.2.3.4), 12 hops max\n' + Array.from({ length: 11 }, (_, i) => ` ${i + 1}  10.0.0.${i + 1}  1 ms\n`).join('') + ` 12  ${end}  9 ms`;
is(T.testResult('traceroute', 'x.test', '', { output: hops('1.2.3.4') }).title, 'x.test is 12 steps away');
is(T.testResult('traceroute', 'x.test', '', { output: hops('10.0.0.12') }).title, 'x.test is more than 12 steps away', 'a long path is not a broken one');
is(kind('ping', '', { rc: 1 }), 'bad', 'refused');
is(kind('ping', '', { pending: true }), 'warn', 'still running');

const log = ['Mon Dec 28 23:00:01 2026 daemon.err a[1]: broken', 'Mon Dec 28 23:00:02 2026 daemon.info b[1]: no error here', 'Mon Dec 28 23:00:03 2026 kern.warn kernel: hot', ''].join('\n');
is(T.logLines(log, '', false).map(l => l.level), ['err', '', 'warn'], 'the level the router wrote counts, not the words');
is(T.logLines(log, '', true).length, 2, 'problems only');
is(T.logLines(log, 'HOT', false).length, 1, 'find');
is(T.logLines('', '', false), [], 'empty');
console.log(`tools state: ${n} checks OK`);
