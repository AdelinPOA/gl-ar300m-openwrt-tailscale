'use strict';
// What the Settings page says, and what a save sends, decided from the router's own status.
// No page access here, so scripts/test-settings-state.js can check every situation offline.
(function(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./home-state.js'));
  else root.PoaSettings = factory(root.PoaHome);
}(typeof self !== 'undefined' ? self : this, function(Home) {
  const firstIp = (x) => String((((x || {}).TailscaleIPs || [])[0]) || '').split('/')[0];

  // The internet Wi-Fi. Home shows the line while on one; here the Wi-Fi can be changed there too.
  // s: { ov, rep, mode, join }
  function wifiState(s) {
    const wifi = Home.wifiUplink(s), line = !!s.mode && s.mode !== 'travel';
    // On a line the router does not test the internet: joined is all it knows
    const ov = line ? { ...s.ov, internet_ok: !!wifi && !!(s.ov.wan_up || s.ov.internet_ok) } : s.ov;
    const st = Home.homeState({ ...s, ov, mode: s.mode ? 'travel' : '', picking: false });
    if (line && st.kind === 'online') Object.assign(st, { title: `Connected to '${wifi}'`, msg: 'The router does not test the internet while it is on a line.' });
    st.acts = st.acts.filter(a => ['restart', 'portal', 'password', 'retry', 'keep', 'unlock', 'direct'].includes(a));
    st.value = { loading: '...', stopped: 'Problem', online: wifi || 'Internet by cable', portal: 'Sign-in needed',
      joining: 'Connecting', checking: 'Connecting', connecting: 'Connecting', no_internet: 'No internet', kept: wifi, missing: 'Out of reach',
      no_address: 'No address', no_address_locked: 'No address' }[st.kind] || 'Not connected';
    if (line && !wifi && ['none', 'no_internet'].includes(st.kind)) {
      Object.assign(st, { kind: 'none', value: 'Not connected', title: 'No internet on the line',
        msg: 'Choose a Wi-Fi below. The line cable stays where it is.' });
    }
    return st;
  }

  function apState(ap) {
    if (!ap || ap.ssid === undefined) return { value: '...', msg: '' };
    if (ap.disabled) return { value: 'Off', msg: "The router's own Wi-Fi is off. Turn it on under Channel and power." };
    if (ap.encryption === 'none') return { value: ap.ssid, msg: 'This Wi-Fi has no password. Anyone nearby can use it.' };
    return { value: ap.ssid, msg: '' };
  }

  // The exit node Tailscale is set to use, also while that device is offline
  function exitNode(ts) {
    const d = (ts || {}).data || {}, prefs = (ts || {}).prefs || {}, cur = d.ExitNodeStatus;
    const peers = Object.values(d.Peer || {});
    const set = peers.find(p => prefs.ExitNodeID && p.ID === prefs.ExitNodeID);
    const ip = firstIp(cur) || firstIp(set) || prefs.ExitNodeIP || '';
    if (!ip) return null;
    const p = set || peers.find(x => firstIp(x) === ip) || {};
    return { ip, name: p.HostName || ip, online: cur && cur.Online !== undefined ? !!cur.Online : !!p.Online };
  }

  // Every device that offers itself, and the one in use even if it no longer does
  function exitChoices(ts) {
    const cur = exitNode(ts);
    const list = Object.values((((ts || {}).data) || {}).Peer || {}).filter(p => p.ExitNodeOption && firstIp(p))
      .map(p => ({ ip: firstIp(p), name: p.HostName || firstIp(p), online: !!p.Online }))
      .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
    if (cur && !list.some(x => x.ip === cur.ip)) list.unshift(cur);
    return list;
  }

  // Settings can be read and changed only while the Tailscale service answers
  const tsKnown = (ts) => Object.keys((ts || {}).prefs || {}).length > 0;

  function vpnState(ts) {
    const st = (kind, value, msg, act) => ({ kind, value, msg, act });
    if (!ts || ts.running === undefined) return st('loading', '...', 'Checking Tailscale...', '');
    const d = ts.data || {}, state = d.BackendState || '';
    if (Home.vpnTrouble(ts) === 'silent') return st('on', 'No contact', 'Tailscale is on, but has no contact. This network may block it.', 'down');
    if (state === 'Running') return st('on', 'On', `This router is ${firstIp(d.Self) || 'connected'} in your tailnet.`, 'down');
    if (state === 'NeedsLogin') {
      return d.AuthURL ? st('signin', 'Sign-in needed', 'Open the page below and sign in. This page notices when you are done.', 'down')
        : st('signin', 'Sign-in needed', 'This router is not in your tailnet yet.', 'up');
    }
    if (state === 'NeedsMachineAuth') return st('approve', 'Waiting', 'An administrator of your tailnet must approve this router.', 'down');
    if (ts.running && state && state !== 'Stopped') return st('starting', 'Starting', 'Tailscale is starting...', 'down');
    return st('off', 'Off', 'Your choices are kept while it is off.', 'up');
  }

  function exitState(ts) {
    const cur = exitNode(ts);
    if (!ts || ts.running === undefined) return { value: '...', msg: '', usable: false };
    if (((ts.data || {}).BackendState) !== 'Running' || !tsKnown(ts)) return { value: 'Needs Tailscale', msg: 'Turn Tailscale on to choose.', usable: false };
    if (cur && !cur.online) return { value: cur.name, msg: `${cur.name} is offline, so your devices may have no internet. Choose another, or go out directly.`, usable: true, bad: true };
    if (cur) return { value: cur.name, msg: `All internet traffic goes through ${cur.name}.`, usable: true };
    if (!exitChoices(ts).length) return { value: 'Direct', msg: 'No device in your tailnet offers itself as an exit node.', usable: false };
    return { value: 'Direct', msg: 'Internet traffic goes out directly.', usable: true };
  }

  // `apply` sets every option at once, so each one must be sent: the changed ones, and the rest as they are.
  // Returns null when the present options are not known, because sending guesses would erase them.
  function tsArgs(ts, change) {
    if (!tsKnown(ts)) return null;
    const p = ts.prefs, adv = p.AdvertiseRoutes || [], cur = exitNode(ts);
    return {
      exit_node: cur ? cur.ip : '', accept_routes: !!p.RouteAll, ssh: !!p.RunSSH, accept_dns: !!p.CorpDNS,
      advertise_exit: adv.includes('0.0.0.0/0') || adv.includes('::/0'), ...change
    };
  }

  // What to ask before Wi-Fi settings are saved; '' when nothing can lock the person out
  function apWarning(change) {
    if (change.disabled) return ["Turn off the router's Wi-Fi?", 'Every device on it is cut off. To turn it on again you need a cable to the LAN port.', 'Turn off'];
    if (change.encryption === 'none') return ['Remove the password?', 'Anyone nearby can then use this Wi-Fi and try to open this page.', 'Remove password'];
    return null;
  }

  function apError(ap, change) {
    if (change.ssid !== undefined) {
      if (!change.ssid) return 'Enter a Wi-Fi name.';
      if (new TextEncoder().encode(change.ssid).length > 32) return 'The Wi-Fi name is too long.';
    }
    const enc = change.encryption || ap.encryption;
    if (change.key && (change.key.length < 8 || change.key.length > 63 || !/^[\x20-\x7e]+$/.test(change.key))) {
      return 'The Wi-Fi password has 8 to 63 characters, without accents.';
    }
    if (ap.encryption === 'none' && enc !== 'none' && !change.key) return 'Enter a password for this Wi-Fi.';
    return '';
  }

  // What to say after a save: devices drop off when the name or the password changes
  function apSaved(ap, change) {
    if (change.disabled) return "The router's Wi-Fi is off.";
    if (change.ssid || change.key || change.encryption) {
      return `The Wi-Fi restarts. Connect to '${change.ssid || ap.ssid}' again${change.key ? ' with the new password' : ''}, then come back here.`;
    }
    return 'The Wi-Fi restarts. This takes about 5 seconds.';
  }

  function passwordError(a, b) {
    if (a.length < 8 || !/^[\x20-\x7e]+$/.test(a)) return 'The router password needs at least 8 characters, without accents.';
    return a === b ? '' : 'The two passwords are not the same.';
  }

  // Reached through the tailnet, so turning Tailscale off cuts this page off
  const viaTailnet = (host) => /\.ts\.net\.?$/i.test(host) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(host);

  return { wifiState, apState, exitNode, exitChoices, tsKnown, vpnState, exitState, tsArgs, apWarning, apError, apSaved, passwordError, viaTailnet };
}));
