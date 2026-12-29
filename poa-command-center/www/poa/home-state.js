'use strict';
// What the Home page says and offers, decided from the router's own status.
// No page access here, so scripts/test-home-state.js can check every situation offline.
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PoaHome = factory();
}(typeof self !== 'undefined' ? self : this, function() {
  const FAILED = { refused: 'refused the password', rejected: 'did not let the router in', timeout: 'did not answer in time', no_address: 'gives no address' };
  const quote = (name) => name ? `'${name}'` : 'The saved Wi-Fi';

  // The main network's way out: the cable, or the Wi-Fi the router has joined
  function wifiUplink(s) {
    const ov = s.ov, rep = s.rep || {};
    if (/^eth/.test(ov.default_dev || '')) return '';
    return (rep.connected && rep.ssid) || (ov.sta_ip && ov.sta_ssid) || '';
  }

  function via(s) {
    const ssid = wifiUplink(s);
    return ssid ? `Wi-Fi '${ssid}'` : 'the WAN cable';
  }

  // What is wrong on the line. After a refused switch the router stays where it was, and the old complaint
  // is about the other address: while the router holds its own, the line works
  function lineProblem(ov, ownIp) {
    const has = /^\d/.test(ov.eth1_ip || '') && ov.eth1_ip.split('/')[0] === ownIp;
    return has ? '' : (ov.last_error || '');
  }

  // The router does not answer. off: { seen, restarting }
  function offlineState(off) {
    return off.restarting
      ? { color: 'amber', label: 'One moment', title: 'The router is restarting', msg: 'This takes about a minute. The page goes on by itself.' }
      : { color: 'red', label: 'No answer', title: 'The router does not answer',
        msg: `Check that this device is still on its Wi-Fi or cable. The page keeps trying.${off.seen ? ` Last answer at ${off.seen}.` : ''}` };
  }

  // s: { ov, rep, offline, mode, onLine, exit, exitSet, vpn, join, picking, portalTried }; exitSet: the exit node that is
  // chosen, working or not; vpn: 'signin' or 'silent' when Tailscale needs help; onLine is what the Line page says, so both pages always agree
  // acts: up to two of the names in HOME_ACTS of home.js; the first is the main one
  function homeState(s) {
    const ov = s.ov, up = ov.uplink || {}, join = s.join;
    const st = (kind, color, label, title, msg, acts = [], main = true) =>
      ({ kind, color, label, title, msg, acts, main, nets: ['pick', 'missing', 'none'].includes(kind) });

    // Joining a Wi-Fi interrupts the router's own for a moment
    if (s.offline && !(join && join.phase === 'busy')) {
      const o = offlineState(s.offline);
      return st('offline', o.color, o.label, o.title, o.msg);
    }
    if (!ov.guard_running && ov.uptime_sec > 120) {
      return st('stopped', 'red', 'Problem', 'The router needs a restart', 'Its control service is not running.', ['restart']);
    }
    if (!s.mode) return st('loading', 'gray', 'One moment', 'Checking the connection...', '');

    if (s.mode !== 'travel') {
      const l = s.onLine, tested = l.kind === 'tested';
      return st('line_' + l.kind, l.color, l.label, l.title, l.msg, tested ? ['devices', 'disconnect'] : l.acts, tested || l.main);
    }

    if (join && join.phase === 'busy') {
      return st('joining', 'amber', 'Connecting', `Connecting to ${quote(join.ssid)}...`,
        `${join.msg || 'This takes up to half a minute.'} The router's own Wi-Fi may pause for a few seconds.`);
    }
    if (s.picking) {
      return st('pick', 'gray', 'Wi-Fi', 'Choose a Wi-Fi', 'The router joins it and shares it with all your devices.', ['unpick'], false);
    }
    if (ov.captive_portal) {
      const how = s.exitSet ? ` Traffic is set to go through ${s.exitSet}, so the page may not open until you go out directly.` : '';
      const acts = ['portal', s.exitSet ? 'direct' : 'pick'];
      return s.portalTried
        ? st('portal', 'amber', 'One step left', 'The router is not signed in yet', `If you just signed in, your device probably used its own internet, so only that device was let through.${how}`, acts)
        : st('portal', 'amber', 'One step left', 'This Wi-Fi wants you to sign in first', `The router is connected, but not let through yet. One sign-in counts for all your devices.${how}`, acts);
    }
    // The new network failed, and the router went back to the old one
    const now = wifiUplink(s);
    const back = join && FAILED[join.phase] && ov.internet_ok && now && now !== join.ssid;
    if (back) {
      return st('kept', 'amber', 'Not changed', `${quote(join.ssid)} ${FAILED[join.phase]}`, `You are still online through ${quote(now)}.`,
        [join.phase === 'refused' ? 'password' : 'retry', 'keep']);
    }
    if (ov.internet_ok) {
      if (s.exitSet && s.vpn === 'signin') {
        return st('online', 'amber', 'Online, without your VPN', 'Tailscale needs you to sign in', `Your traffic does not go through ${s.exitSet} until then.`, ['signin']);
      }
      return st('online', 'green', 'Online', 'You are online',
        `Through ${via(s)}.${s.exit ? ` All traffic goes through your Tailscale exit node ${s.exit}.` : ''}`);
    }
    if (join && join.phase === 'checking') {
      return st('checking', 'amber', 'Almost there', `Connected to ${quote(join.ssid)}`, 'Checking the internet...');
    }

    // Our own attempt is newer than what the router remembers
    const failed = join ? join.phase : (up.phase === 'rescue' ? up.reason : '');
    const name = quote(join ? join.ssid : up.ssid);
    if (failed === 'refused') {
      return st('refused', 'red', 'Not connected', `${name} refused the password`, 'Enter the password again.', ['password', 'pick']);
    }
    if (failed === 'rejected') {
      return st('rejected', 'red', 'Not connected', `${name} did not let the router in`, 'It may only accept known devices. Try again, or choose another Wi-Fi.', ['retry', 'pick']);
    }
    if (failed === 'timeout') {
      return st('timeout', 'amber', 'Not connected', `${name} did not answer in time`, 'The signal may be too weak. Move the router closer, or choose another Wi-Fi.', ['retry', 'pick']);
    }
    const locked = up.reason === 'no_address_locked', lock = (s.rep || {}).locked_bssid;
    if (failed === 'no_address' && !locked) {
      return st('no_address', 'amber', 'No internet', `${name} gives no address`,
        'The Wi-Fi accepts the router, but gives it no address. The router keeps trying. Another place in the building or another network may work.', ['pick'], false);
    }
    if (up.phase === 'rescue') {
      return st('missing', 'amber', 'Offline', `${name} ${failed === 'no_answer' ? 'does not answer' : 'is not in range'}`,
        lock ? "The router looks for one access point only ('Only this access point' under Wi-Fi). Somewhere else that never works."
          : 'The router joins a saved network as soon as it sees one. You can also choose another below.', lock ? ['unlock'] : []);
    }
    if (up.phase === 'lost' || up.phase === 'trying') {
      return st('connecting', 'amber', 'Connecting', `Connecting to ${quote(up.ssid)}...`, 'This takes up to half a minute.');
    }
    if (up.reason === 'no_address') {
      return st('no_address', 'amber', 'No internet', `${quote(up.ssid)} gives no address`,
        'The Wi-Fi works, but gives the router no address. It looks for another access point of the same network.', ['pick'], false);
    }
    if (locked) {
      return st('no_address_locked', 'amber', 'No internet', `${quote(up.ssid)} gives no address`,
        "The router is locked to one access point ('Only this access point' under Wi-Fi), and that one gives no address.", ['unlock', 'pick']);
    }
    if (ov.wan_up && s.exitSet) {
      return st('no_internet', 'amber', 'No internet', 'Connected, but no internet',
        `All traffic is set to go through your exit node ${s.exitSet}. That can also hide a hotel sign-in page. Go out directly, then look again.`, ['direct', 'pick']);
    }
    if (ov.wan_up) {
      return st('no_internet', 'amber', 'No internet', 'Connected, but no internet',
        `The network behind ${via(s)} answers, but the internet does not.`, ['pick'], false);
    }
    return st('none', 'gray', 'Offline', 'No internet yet', 'Choose a Wi-Fi below, or plug an internet cable into the WAN port.');
  }

  // 'signin' or 'silent' when Tailscale is switched on but cannot work, else ''
  function vpnTrouble(ts) {
    const d = (ts || {}).data || {};
    if (d.BackendState === 'NeedsLogin') return 'signin';
    return d.BackendState === 'Running' && (d.Self || {}).Online === false ? 'silent' : '';
  }

  function vpnText(ts, wg, exit) {
    const state = ((ts || {}).data || {}).BackendState || '';
    const wire = wg && wg.connected ? ' WireGuard is connected.' : '';
    if (vpnTrouble(ts) === 'silent') return 'Tailscale is on, but has no contact. This network may block it.' + wire;
    if (state === 'Running') return (exit ? `Tailscale is on, all traffic goes through ${exit}.` : 'Tailscale is on, traffic goes out directly.') + wire;
    if (state === 'NeedsLogin') return 'Tailscale needs you to sign in.' + wire;
    return 'Tailscale is off.' + wire;
  }

  // The row of facts at the top of Home on a laptop, only from status the page already has.
  // s: { ov, rep, ts, ap, mode, otIp, exit, tested: { ip, at, silent } }; cells: { name, color, value, note, act: [text, action] }
  function pathCells(s) {
    const ov = s.ov, rep = s.rep || {}, ssid = wifiUplink(s), cells = [];
    const dbm = rep.connected && Number(rep.signal) ? `${rep.signal} dBm` : '';
    const ip = (v) => /^\d/.test(v || '') ? v.split('/')[0] : '';
    const speed = /^\d+M$/.test(ov.wan_link_speed || '') ? `, ${ov.wan_link_speed.slice(0, -1)} Mbps` : '';
    const add = (name, color, value, note, act) => cells.push({ name, color, value, note: note || '', act: act || null });
    const change = [ssid || !ov.internet_ok ? 'Change Wi-Fi' : 'Use Wi-Fi', s.mode === 'travel' ? 'pick' : 'wifi'];

    if (s.mode !== 'travel') {
      const problem = lineProblem(ov, s.otIp), plugged = Number(ov.eth1_link ?? 1) !== 0, at = ip(ov.eth1_ip);
      const cable = plugged ? `WAN cable is in${speed}` : 'WAN cable is out';
      if (s.mode === 'krones_l2') add('Line', plugged ? 'green' : 'amber', 'L2 PROFINET', cable);
      else {
        add('Router address on the line', problem ? 'red' : (at && plugged ? 'green' : 'amber'), at || 'None', cable);
        const ok = at && plugged && !problem && s.tested && s.tested.ip === at, silent = ok && s.tested.silent;
        add(s.mode === 'krones_line' ? 'Gateway and PLC' : 'PLC', silent ? 'amber' : (ok ? 'green' : 'gray'), silent ? 'No full answer' : (ok ? 'Answered' : 'Not tested'), ok ? `At ${s.tested.at}` : '');
      }
      // On a line the router does not test the internet, it only knows whether a Wi-Fi is joined
      const on = !!ssid && !!(ov.wan_up || ov.internet_ok);
      add('Internet', on ? 'green' : 'amber', on ? ssid : 'No Wi-Fi', on ? [dbm, 'internet not tested here'].filter(Boolean).join(', ') : '', change);
    } else {
      if (ssid) add('Wi-Fi', dbm && rep.signal < -78 ? 'amber' : 'green', ssid, [dbm, dbm && rep.channel && `channel ${rep.channel}`].filter(Boolean).join(', '), change);
      else add('WAN cable', 'green', 'Plugged in', speed.slice(2), change);
      const mine = ip(ssid ? (rep.ip || ov.sta_ip) : ov.eth1_ip);
      add('Internet', ov.internet_ok ? 'green' : 'amber', ov.internet_ok ? 'Works' : 'No connection', mine && `Router is ${mine} there`);
    }

    const d = (s.ts || {}).data || {}, self = d.Self || {}, peers = Object.values(d.Peer || {});
    const wire = ov.wg_status && ov.wg_status.connected ? 'WireGuard is connected' : '';
    const on = `${peers.filter(p => p.Online).length} of ${peers.length} devices online`;
    if (!d.BackendState) add('Tailscale', 'gray', '...', wire, ['Open', 'vpn']);
    else if (d.BackendState === 'NeedsLogin') add('Tailscale', 'amber', 'Sign-in needed', wire, ['Open', 'vpn']);
    else if (d.BackendState !== 'Running') add('Tailscale', 'gray', 'Off', wire, ['Open', 'vpn']);
    // Running only means that it is switched on. Without contact a colleague cannot reach this router
    else if (self.Online === false) add('Tailscale', 'amber', 'No contact', ['Others cannot reach this router', wire].filter(Boolean).join('. '), ['Open', 'vpn']);
    else add('Tailscale', 'green', (self.TailscaleIPs || [])[0] || 'On', [s.exit ? `All traffic goes through ${s.exit}` : (peers.length ? on : ''), wire].filter(Boolean).join('. '), ['Exit node', 'exit']);
    if (s.mode === 'travel') add('Router', 'green', ip(ov.lan_ip) || '192.168.8.1', s.ap && s.ap.ssid ? `Its Wi-Fi: ${s.ap.ssid}` : '', ['Wi-Fi name', 'ap']);
    return cells;
  }

  // How to join a scanned network: 'none', 'psk2', 'sae-mixed', or '' when this router cannot
  function joinType(ap) {
    const e = ap.encryption || {};
    if (!e.enabled) return 'none';
    const auth = e.authentication || [];
    if (auth.includes('psk')) return 'psk2';
    if (auth.includes('sae')) return 'sae-mixed';
    return auth.length || (e.wep || []).length ? '' : 'psk2';
  }

  // One entry per name, strongest signal first; count tells how many access points share it.
  // An open network is never mixed with a protected one of the same name: it can be a stranger's
  function groupNetworks(aps) {
    const best = {};
    aps.filter(ap => ap.ssid).forEach(ap => {
      const key = (joinType(ap) === 'none' ? 'open ' : 'protected ') + ap.ssid;
      const old = best[key];
      const count = (old ? old.count : 0) + 1;
      best[key] = { ...(!old || (ap.signal || -100) > (old.signal || -100) ? ap : old), count };
    });
    return Object.values(best).sort((a, b) => (b.signal || -100) - (a.signal || -100));
  }

  return { homeState, offlineState, lineProblem, wifiUplink, vpnTrouble, vpnText, pathCells, joinType, groupNetworks };
}));
