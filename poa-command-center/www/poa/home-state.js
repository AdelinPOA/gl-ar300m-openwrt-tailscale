'use strict';
// What the Home page says and offers, decided from the router's own status.
// No page access here, so scripts/test-home-state.js can check every situation offline.
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PoaHome = factory();
}(typeof self !== 'undefined' ? self : this, function() {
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

  // The router does not answer. off: { seen, restarting }
  function offlineState(off) {
    return off.restarting
      ? { color: 'amber', label: 'One moment', title: 'The router is restarting', msg: 'This takes about a minute. The page goes on by itself.' }
      : { color: 'red', label: 'No answer', title: 'The router does not answer',
        msg: `Check that this device is still on its Wi-Fi or cable. The page keeps trying.${off.seen ? ` Last answer at ${off.seen}.` : ''}` };
  }

  // s: { ov, rep, offline, mode, modeName, line, hasDevices, exit, join, picking }
  // acts: up to two of restart, devices, disconnect, portal, pick, wifi, unpick, password, retry; the first is the main one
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
      const where = s.line || 'a line';
      if (ov.last_error) return st('line_error', 'red', 'Problem on the line', `${s.line || s.modeName} has a problem`, ov.last_error, ['disconnect', 'devices']);
      if (Number(ov.eth1_link ?? 1) === 0) {
        return st('line_unplugged', 'amber', 'On a line', `The cable to ${where} is out`, 'Plug the line cable into the WAN port again, or disconnect.', ['disconnect'], false);
      }
      const msg = s.mode === 'krones_l2' ? 'L2 PROFINET: only the laptop you chose reaches the line.'
        : 'The line cannot start a connection to you or to the internet.';
      return st('line', 'green', 'On a line', `Connected to ${where}`, msg, ['devices', 'disconnect']);
    }

    if (join && join.phase === 'busy') {
      return st('joining', 'amber', 'Connecting', `Connecting to ${quote(join.ssid)}...`,
        `${join.msg || 'This takes up to half a minute.'} The router's own Wi-Fi may pause for a few seconds.`);
    }
    if (s.picking) {
      return st('pick', 'gray', 'Wi-Fi', 'Choose a Wi-Fi', 'The router joins it and shares it with all your devices.', ['unpick'], false);
    }
    if (ov.captive_portal) {
      return st('portal', 'amber', 'One step left', 'This Wi-Fi wants you to sign in first',
        'You are connected, but its owner has not let you through yet.', ['portal', 'pick']);
    }
    if (ov.internet_ok) {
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
    const locked = up.reason === 'no_address_locked';
    if (failed === 'no_address' && !locked) {
      return st('no_address', 'amber', 'No internet', `${name} gives no address`,
        'The Wi-Fi accepts the router, but gives it no address. The router keeps trying. Another place in the building or another network may work.', ['pick'], false);
    }
    if (up.phase === 'rescue') {
      return st('missing', 'amber', 'Offline', `${name} ${failed === 'no_answer' ? 'does not answer' : 'is not in range'}`,
        'The router joins a saved network as soon as it sees one. You can also choose another below.');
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
        "The router is locked to one access point, which gives no address. In Settings, press the network again and leave 'Only this access point' empty.", ['wifi', 'pick']);
    }
    if (ov.wan_up) {
      return st('no_internet', 'amber', 'No internet', 'Connected, but no internet',
        `The network behind ${via(s)} answers, but the internet does not.`, ['pick'], false);
    }
    return st('none', 'gray', 'Offline', 'No internet yet', 'Choose a Wi-Fi below, or plug an internet cable into the WAN port.');
  }

  function vpnText(ts, wg, exit) {
    const state = ((ts || {}).data || {}).BackendState || '';
    const wire = wg && wg.connected ? ' WireGuard is connected.' : '';
    if (state === 'Running') return (exit ? `Tailscale is on, all traffic goes through ${exit}.` : 'Tailscale is on, traffic goes out directly.') + wire;
    if (state === 'NeedsLogin') return 'Tailscale needs you to sign in.' + wire;
    return 'Tailscale is off.' + wire;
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

  return { homeState, offlineState, wifiUplink, vpnText, joinType, groupNetworks };
}));
