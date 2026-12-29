'use strict';
// What the Tools page says about the router, a test and the log, decided from raw data.
// No page access here, so scripts/test-tools-state.js can check every situation offline.
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PoaTools = factory();
}(typeof self !== 'undefined' ? self : this, function() {
  const LEDS = {
    ts_up: 'On: Tailscale is connected', inet_up: 'Pulsing: internet works', no_inet: 'Blinking slowly: no internet',
    captive_portal: 'Blinking: a sign-in page is waiting', ot_l3: 'Heartbeat: on a line', ot_l2: 'Long pulses: L2 PROFINET',
    conflict: 'Blinking fast: a problem on the line', switching: 'Flickering: changing the mode', off: 'Off'
  };

  // cpu: percent, or null until there are two readings. bars: { name, text, pct, bad }
  function health(ov, cpu) {
    if (!ov || ov.uptime_sec === undefined) return { value: '...', bad: false, bars: [] };
    const load = String(ov.load || '').split(' ')[0];
    const total = ov.mem_total_kb || 0, free = ov.mem_avail_kb || 0;
    const disk = ov.ov_total_kb || 0, diskFree = ov.ov_avail_kb || 0;
    const mb = (kb) => (kb / 1024).toFixed(kb < 10240 ? 1 : 0) + ' MB free';
    const bars = [
      { name: 'Processor', pct: cpu, text: cpu === null ? 'Measuring...' : `${cpu}% busy`, bad: cpu !== null && cpu > 95, warn: 'The processor is very busy' },
      { name: 'Memory', pct: total ? Math.round((total - free) / total * 100) : null, text: total ? mb(free) : 'Not known', bad: total > 0 && free < 12288, warn: 'Memory is almost full' },
      { name: 'Storage for settings', pct: disk ? Math.round((disk - diskFree) / disk * 100) : null, text: disk ? mb(diskFree) : 'Not known', bad: disk > 0 && diskFree < 512, warn: 'Storage is almost full' }
    ];
    const first = bars.find(b => b.bad);
    const guard = !ov.guard_running && ov.uptime_sec > 120;
    return { value: guard ? 'The control service is not running' : (first ? first.warn : 'Good'), bad: guard || !!first, bars, load };
  }

  // Services the router cannot do without, and those that may be off by choice
  const SERVICES = {
    'ar300m-guard': ['Control service', true], 'poa-uplinkd': ['Internet Wi-Fi', true], dnsmasq: ['Addresses and names (DHCP, DNS)', true],
    uhttpd: ['This web page', true], rpcd: ['Commands of this page', true], hostapd: ["The router's own Wi-Fi", false],
    tailscaled: ['Tailscale', false], 'poa-smartd': ['Automatic switching', false], dropbear: ['SSH', false]
  };
  function services(list) {
    if (!list || !list.length) return { value: '...', bad: false, rows: [] };
    const rows = list.map(s => {
      const [name, needed] = SERVICES[s.name] || [s.name, false];
      return { name, id: s.name, pid: s.running ? s.pid : '', bad: needed && !s.running, text: s.running ? 'Running' : (needed ? 'Not running' : 'Off') };
    });
    const bad = rows.filter(r => r.bad);
    const off = rows.filter(r => !r.bad && !r.pid).length;
    return { value: bad.length ? `${bad[0].name}: not running` : (off ? `Good, ${off} off` : 'All running'), bad: bad.length > 0, rows };
  }

  function testError(mode, host, port) {
    if (!host) return 'Enter an address or a name.';
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(host)) return 'This is not an address or a name. Leave out http:// and anything after a slash.';
    if (mode === 'tcp' && !(/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) return 'Enter a port from 1 to 65535.';
    return '';
  }

  // One sentence for what a test printed. kind: good, warn or bad
  function testResult(mode, host, port, r) {
    const say = (kind, title, msg) => ({ kind, title, msg: msg || '' });
    const out = String((r && r.output) || '');
    if (!r || r.rc) return say('bad', 'The test did not run', out);
    if (r.pending) return say('warn', 'The test takes too long', 'Try it again in a moment.');
    if (mode === 'tcp') {
      return /-> OPEN/.test(out) ? say('good', `Port ${port} on ${host} is open`) : say('bad', `Port ${port} on ${host} does not answer`, 'The device may be off, or it blocks this port.');
    }
    if (mode === 'ping') {
      const loss = out.match(/([\d.]+)% packet loss/), time = out.match(/= [\d.]+\/([\d.]+)\//);
      if (!loss) return /bad address|unknown host/i.test(out) ? say('bad', `The name ${host} was not found`) 
        : say('bad', `${host} does not answer`, /[a-z]/i.test(host) ? 'The name may not exist on this network. Try DNS name.' : '');
      if (Number(loss[1]) >= 100) return say('bad', `${host} does not answer`, 'Some devices never answer a ping. Try TCP with a port you know.');
      const avg = time ? ` It takes ${Math.round(Number(time[1]))} ms.` : '';
      return Number(loss[1]) > 0 ? say('warn', `${host} answers, but not every time`, `${loss[1]}% of the packets got lost.${avg}`) : say('good', `${host} answers`, avg.trim());
    }
    if (mode === 'dns') {
      const at = out.search(/^Name:/m);
      const ips = at < 0 ? [] : (out.slice(at).match(/^Address[^:]*:\s*(\S+)/gm) || []).map(l => l.replace(/^Address[^:]*:\s*/, ''));
      return ips.length ? say('good', `${host} was found`, Array.from(new Set(ips)).slice(0, 4).join(', '))
        : say('bad', `${host} was not found`, /timed out|no servers/i.test(out) ? 'The DNS server does not answer.' : 'The name may be misspelt, or this network does not know it.');
    }
    const hops = out.split('\n').filter(l => /^\s*\d+\s/.test(l));
    const goal = (out.match(/\(([\d.]+)\)/) || [])[1] || host;
    const last = hops.filter(l => /\d+\.\d+\.\d+\.\d+/.test(l)).pop() || '';
    if (last.split(/\s+/).includes(goal)) return say('good', `${host} is ${last.trim().split(/\s+/)[0]} steps away`);
    // The router asks for at most 12 steps, so a longer path is not a broken one
    if (/^\s*12\s/.test(last)) return say('warn', `${host} is more than 12 steps away`, 'The test stops there. Use Ping to see if it answers.');
    return last ? say('warn', `The path to ${host} stops`, `The last device that answered is ${last.match(/\d+\.\d+\.\d+\.\d+/)[0]}.`) : say('bad', `No device on the way to ${host} answers`);
  }

  // The router writes the level itself, for example "daemon.err"
  function logLevel(line) {
    const m = line.match(/\s[a-z0-9]+\.(emerg|alert|crit|err|warn|notice|info|debug)\s/);
    if (m) return ['emerg', 'alert', 'crit', 'err'].includes(m[1]) ? 'err' : (m[1] === 'warn' ? 'warn' : '');
    return /\b(error|failed|denied)\b/i.test(line) ? 'err' : (/\b(warning|timeout)\b/i.test(line) ? 'warn' : '');
  }
  function logLines(raw, text, problems) {
    const q = String(text || '').trim().toLowerCase();
    return String(raw || '').split('\n').filter(l => l.trim()).map(l => ({ text: l, level: logLevel(l) }))
      .filter(l => (!problems || l.level) && (!q || l.text.toLowerCase().includes(q)));
  }

  function signalText(dbm) {
    const v = Number(dbm);
    return !v ? '' : (v >= -68 ? 'good signal' : (v >= -78 ? 'fair signal' : 'weak signal'));
  }
  function clientText(c) {
    if (c.conn === 'wifi') return ['Wi-Fi', signalText(c.signal), c.rate ? Math.round(Number(c.rate)) + ' Mbps' : ''].filter(Boolean).join(', ');
    return c.state === 'active' ? 'Cable' : 'Cable, idle';
  }

  return { LEDS, health, services, testError, testResult, logLevel, logLines, signalText, clientText };
}));
