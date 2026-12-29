'use strict';
// What the Line page says and offers, decided from the router's own status.
// No page access here, so scripts/test-line-state.js can check every situation offline.
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./home-state.js'));
  else root.PoaLine = factory(root.PoaHome);
}(typeof self !== 'undefined' ? self : this, function(Home) {
  const STEPS = ['Choose the line', 'Set the router\'s address', 'Plug the line cable in', 'Check that the address is free', 'Test the gateway and a PLC'];
  const STEP_TITLES = ['Move the cable', 'Setting the router\'s address...', 'Plug the line cable into the WAN port', 'Checking the address...', 'Testing the line...'];
  const words = (s) => String(s || '').split(/\s+/).filter(Boolean);
  const isGuided = (p) => p.mode === 'krones_line' || p.mode === 'krones_machine';

  // The saved line the router is on. It remembers lines, but not machines, and many machines use the
  // same address: then only the one chosen on this page counts, because a wrong name is worse than none.
  // chosenId '-': the address was typed by hand, so it belongs to no saved machine.
  function activeProfile(fm, chosenId) {
    const profs = (fm && fm.profiles) || [];
    if (!fm || !isGuided(fm) || (chosenId === '-' && fm.mode === 'krones_machine')) return null;
    if (fm.mode === 'krones_line') return profs.find(p => p.id === fm.active_profile) || null;
    const same = profs.filter(p => p.mode === fm.mode && (p.ot_ip === fm.ot_ip || words(p.tech_ips).includes(fm.ot_ip)));
    return same.find(p => p.id === chosenId) || (same.length === 1 ? same[0] : null);
  }

  // One guided step. Failures say first what to do with the cable.
  function runState(run) {
    const { step, kind, msg } = run;
    if (kind === 'bad') {
      const unplug = /^Unplug the cable\. /.test(msg);
      return { color: 'red', label: 'Not connected', title: unplug ? 'Unplug the cable' : 'This step did not work', msg: msg.replace(/^Unplug the cable\. /, '') };
    }
    if (step < 0) return { color: kind === 'good' ? 'green' : 'amber', label: 'Disconnecting', title: kind === 'good' ? 'Disconnected' : 'Disconnect from line', msg };
    return { color: kind === 'warn' ? 'amber' : 'gray', label: run.name ? `Connecting to ${run.name}` : 'Connecting', title: STEP_TITLES[step], msg };
  }

  // The first other address that nobody answered on. ip was refused; scan: what ot_scan found
  function otherAddress(ip, mask, gateway, scan) {
    const num = (x) => x.split('.').reduce((a, b) => a * 256 + Number(b), 0);
    const size = 2 ** 32 - num(mask || '255.255.255.0'), net = Math.floor(num(ip) / size);
    const list = (scan && scan.results) || [];
    const fits = (x) => x !== ip && x !== gateway && Math.floor(num(x) / size) === net && num(x) % size > 0 && num(x) % size < size - 1;
    return { mac: (list.find(r => r.ip === ip) || {}).mac || '', free: (list.find(r => r.free && fits(r.ip)) || {}).ip || '' };
  }

  // s: { ov, fm, profile, offline, tested: { ip, text, silent } }; acts: disconnect, travel, test
  function lineState(s) {
    const ov = s.ov || {}, fm = s.fm || {}, p = s.profile;
    const st = (kind, color, label, title, msg, acts = [], main = true) =>
      ({ kind, color, label, title, msg, acts, main, choose: kind === 'choose', devices: ['tested', 'silent', 'untested'].includes(kind),
        saved: !['choose', 'offline', 'loading'].includes(kind) });
    const name = p ? p.name : (fm.mode === 'krones_machine' ? 'a machine' : 'a line');
    const cable = Number(ov.eth1_link ?? 1) !== 0;
    const ip = /^\d/.test(ov.eth1_ip || '') ? ov.eth1_ip.split('/')[0] : '';

    if (s.offline) {
      const o = Home.offlineState(s.offline);
      return st('offline', o.color, o.label, o.title, o.msg + (fm.mode && fm.mode !== 'travel' ? ` It was on ${name}, and may still be.` : ''));
    }
    if (!fm.mode) return st('loading', 'gray', 'One moment', 'Checking the router...', '');
    if (fm.mode === 'travel') {
      if (!(fm.profiles || []).length) return st('choose', 'gray', 'Not on a line', 'Add your first line', 'Then connecting is one button. The page tells you when to plug the cable in.');
      return st('choose', 'gray', 'Not on a line', 'Which line are you at?', Number(ov.eth1_link) === 1
        ? 'There is a cable in the WAN port. If it is the line cable, just connect.'
        : 'It is best to leave the line cable out for now. The page tells you when to plug it in.');
    }
    const problem = Home.lineProblem(ov, fm.ot_ip);
    if (problem) return st('error', 'red', 'Problem on the line', p ? `${p.name} has a problem` : 'The line has a problem', problem, ['disconnect']);
    if (!cable) return st('unplugged', 'amber', 'On a line', `The cable to ${name} is out`, 'Plug the line cable into the WAN port again. If you have left, go back to Travel: only there the router notices hotel sign-in pages.', ['travel']);
    if (fm.mode === 'krones_l2') return st('l2', 'green', 'L2 PROFINET', 'Your laptop is directly on the line', 'Only the laptop you chose reaches it. It needs a static address.', ['disconnect'], false);
    if (!ip) return st('address', 'amber', 'On a line', 'Checking the address...', `The router takes ${fm.ot_ip || 'its address'} only if nobody else on the line uses it.`, ['disconnect'], false);
    if (s.tested && s.tested.ip === ip && s.tested.silent) {
      return st('silent', 'amber', 'Connected', `Connected, but ${s.tested.silent}`, s.tested.text, ['test', 'disconnect'], false);
    }
    if (s.tested && s.tested.ip === ip) return st('tested', 'green', 'Connected', `You can work on ${name}`, s.tested.text, ['disconnect'], false);
    return st('untested', 'gray', 'Connected, not tested', `Connected to ${name}`, `The router is ${ip} here. The gateway and PLC are not tested yet.`, ['test', 'disconnect']);
  }

  // Devices to show: the line file, or the addresses that the profile and the Krones standard give
  function lineDevices(fm, profile, catalog) {
    if (catalog && (catalog.devices || []).length) return catalog.devices;
    const out = [], add = (ip, role, machine) => { if (ip && !out.some(d => d.ip === ip)) out.push({ ip, role, machine }); };
    if (fm.mode === 'krones_line') add(fm.ot_gateway, 'router', 'Line gateway');
    words(profile && profile.probe_ips).forEach(ip => add(ip, 'plc', 'PLC'));
    if (fm.mode === 'krones_machine' && fm.ot_ip) {
      const net = fm.ot_ip.split('.').slice(0, 3).join('.');
      add(net + '.2', 'plc', 'PLC');
      add(net + '.250', 'hmi', 'HMI');
    }
    return out;
  }

  function filterDevices(devs, role, text) {
    const q = String(text || '').trim().toLowerCase();
    const groups = { net: ['switch', 'router'], oem: ['oem', 'energy', 'device'] };
    return devs.filter(d => (role === 'all' || (groups[role] || [role]).includes(d.role)) &&
      (!q || [d.ip, d.eq, d.machine, d.desc, d.host, d.role].join(' ').toLowerCase().includes(q)));
  }

  return { STEPS, isGuided, activeProfile, otherAddress, runState, lineState, lineDevices, filterDevices };
}));
