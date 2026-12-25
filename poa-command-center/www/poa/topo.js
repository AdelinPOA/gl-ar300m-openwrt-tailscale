'use strict';

(function() {
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, function(c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function trunc(s, n) {
    s = String(s || '');
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  function prefixOf(ip) {
    var parts = String(ip || '').trim().split('.');
    return parts.length >= 3 ? parts.slice(0, 3).join('.') : '192.168.0';
  }

  function bezier(x1, y1, x2, y2) {
    var mx = (x1 + x2) / 2;
    return 'M' + x1 + ',' + y1 + ' C' + mx + ',' + y1 + ' ' + mx + ',' + y2 + ' ' + x2 + ',' + y2;
  }

  function cardNode(opts) {
    var x = opts.x, y = opts.y, w = opts.w || 184, h = opts.h || 54;
    var stroke = opts.stroke || 'var(--svg-border)';
    var accent = opts.accent || 'var(--blue)';
    var dim = opts.dim ? ' opacity="0.52"' : '';
    var act = opts.action ? ' data-action="' + esc(opts.action) + '"' : '';
    var cls = 'svg-node' + (opts.active ? ' active' : '');
    var dotColor = opts.dot || accent;
    return [
      '<g class="' + cls + '"' + act + dim + '>',
      '  <rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="11" fill="var(--svg-card)" stroke="' + stroke + '" stroke-width="1.35"/>',
      '  <rect x="' + x + '" y="' + (y + 10) + '" width="3.5" height="' + (h - 20) + '" rx="2" fill="' + accent + '"/>',
      '  <circle cx="' + (x + w - 14) + '" cy="' + (y + 15) + '" r="3.8" fill="' + dotColor + '"/>',
      '  <text x="' + (x + 14) + '" y="' + (y + 21) + '" fill="var(--svg-text)" font-size="12" font-weight="700">' + esc(trunc(opts.title, 22)) + '</text>',
      '  <text x="' + (x + 14) + '" y="' + (y + 39) + '" fill="var(--svg-muted)" font-size="10.8" class="mono">' + esc(trunc(opts.sub, 25)) + '</text>',
      '</g>'
    ].join('\n');
  }

  function badgePill(x, y, text, color, bg) {
    var w = Math.max(64, text.length * 6.3 + 16);
    var rx = x - w / 2;
    return [
      '<g pointer-events="none">',
      '  <rect x="' + rx + '" y="' + (y - 10) + '" width="' + w + '" height="20" rx="10" fill="' + bg + '" stroke="' + color + '" stroke-width="1"/>',
      '  <text x="' + x + '" y="' + (y + 3.5) + '" text-anchor="middle" fill="' + color + '" font-size="9.8" font-weight="700" class="mono">' + esc(text) + '</text>',
      '</g>'
    ].join('\n');
  }

  function sigColor(dbm) {
    var v = Number(dbm);
    if (isNaN(v)) return 'var(--green)';
    if (v >= -58) return 'var(--green)';
    if (v >= -70) return 'var(--cyan)';
    if (v >= -80) return 'var(--amber)';
    return 'var(--red)';
  }

  function renderLiveTopology(el, st) {
    if (!el) return;
    st = st || {};
    var ov = st.ov || {};
    var fm = st.fm || {};
    var ts = st.ts || {};
    var bw = st.bw || { rx: 0, tx: 0 };

    var mode = fm.mode || 'travel';
    var clients = ov.clients || [];
    var wanIp = ov.eth1_ip ? ov.eth1_ip.split('/')[0] : '';
    var wanLink = ov.eth1_link === 1;
    var staIp = ov.sta_ip ? ov.sta_ip.split('/')[0] : '';
    var staSsid = ov.sta_ssid || '';
    var lanIp = (ov.lan_ip || '192.168.8.1').split('/')[0];
    var hwShort = (ov.hw_model || 'GL-AR300M').replace(/^GL\.iNet\s*/i, '').replace(/\s*\(NOR\)/i, '');

    var tsData = ts.data || {};
    var tsState = tsData.BackendState || 'Stopped';
    var tsIp = (tsData.Self && tsData.Self.TailscaleIPs && tsData.Self.TailscaleIPs[0]) || '—';
    var exitIp = (tsData.ExitNodeStatus && tsData.ExitNodeStatus.TailscaleIPs && tsData.ExitNodeStatus.TailscaleIPs[0])
      ? tsData.ExitNodeStatus.TailscaleIPs[0].split('/')[0] : '';
    var exitName = '';
    if (exitIp && tsData.Peer) {
      Object.keys(tsData.Peer).forEach(function(k) {
        var p = tsData.Peer[k];
        if (p && p.TailscaleIPs && p.TailscaleIPs[0] === exitIp) exitName = p.HostName || '';
      });
    }

    var isTurbo = !!ov.wifi_turbo;
    var routerRing = isTurbo ? 'var(--turbo)' : (tsState === 'Running' ? 'var(--green)' : (tsState === 'NeedsLogin' ? 'var(--amber)' : 'var(--blue)'));
    var modeLabel = { travel: 'TRAVEL', krones_line: 'KRONES LINE', krones_machine: 'PROFINET', krones_l2: 'L2 BRIDGE' }[mode] || mode.toUpperCase();
    var rfPillTxt = (isTurbo ? '⚡ TURBO ' : 'RF ') + (ov.wifi_txpower || '—') + ' dBm · Ch' + (ov.wifi_channel || '?');

    var svg = [];
    svg.push('<svg viewBox="0 0 960 286" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg" class="unifi-svg">');
    svg.push('<defs>');
    svg.push('  <pattern id="unifi-dots-live" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="var(--svg-dot)"/></pattern>');
    svg.push('  <radialGradient id="hub-glow-live" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="' + routerRing + '" stop-opacity="0.24"/><stop offset="100%" stop-color="' + routerRing + '" stop-opacity="0"/></radialGradient>');
    svg.push('</defs>');
    svg.push('<rect width="960" height="286" rx="12" fill="url(#unifi-dots-live)"/>');
    svg.push('<circle cx="400" cy="140" r="112" fill="url(#hub-glow-live)"/>');

    // LEFT COLUMN: Clients -> Hub
    var hubLeftX = 350, hubY = 140;
    var showClients = clients.slice(0, 4);
    if (showClients.length === 0) {
      var pEmpty = bezier(214, 140, hubLeftX, hubY);
      svg.push('<path d="' + pEmpty + '" fill="none" stroke="var(--svg-border)" stroke-width="1.6" stroke-dasharray="4 4"/>');
      svg.push(cardNode({
        x: 24, y: 113, w: 190, h: 54,
        title: 'No Active Clients', sub: (ov.ap_ssid || 'POA-WRT') + ' • Ready',
        accent: 'var(--svg-idle)', dot: 'var(--svg-idle)', dim: true, action: 'clients'
      }));
    } else {
      var spacing = showClients.length === 1 ? 0 : Math.min(60, 196 / (showClients.length - 1));
      var startY = 140 - ((showClients.length - 1) * spacing) / 2 - 25;
      showClients.forEach(function(c, idx) {
        var cy = Math.round(startY + idx * spacing);
        var midY = cy + 25;
        var isWifi = c.conn === 'wifi';
        var col = isWifi ? sigColor(c.signal) : 'var(--blue)';
        var d = bezier(214, midY, hubLeftX, hubY);
        svg.push('<path d="' + d + '" fill="none" stroke="' + col + '" stroke-opacity="0.34" stroke-width="2"/>');
        svg.push('<path d="' + d + '" fill="none" stroke="' + col + '" stroke-width="2" class="flow-line"/>');
        var sub = c.ip + (isWifi && c.signal ? (' · ' + c.signal + 'dBm') : (' · ' + (ov.lan_link_speed || 'LAN')));
        svg.push(cardNode({
          x: 24, y: cy, w: 190, h: 50,
          title: (isWifi ? '◉ ' : '▣ ') + (c.host || 'Client'),
          sub: sub, accent: col, dot: col, active: true, action: 'clients'
        }));
      });
      if (clients.length > 4) {
        svg.push(badgePill(119, 268, '+' + (clients.length - 4) + ' more clients', 'var(--blue)', 'var(--svg-card)'));
      }
    }

    // CENTER HUB
    svg.push(badgePill(400, 68, rfPillTxt, isTurbo ? 'var(--turbo)' : 'var(--cyan)', 'var(--svg-card)'));
    svg.push('<g class="svg-node active" data-action="krones">');
    svg.push('  <circle cx="400" cy="140" r="50" fill="var(--svg-card)" stroke="' + routerRing + '" stroke-width="2.6"/>');
    svg.push('  <circle cx="400" cy="140" r="41" fill="none" stroke="' + routerRing + '" stroke-opacity="0.28" stroke-width="1"/>');
    svg.push('  <rect x="385" y="121" width="30" height="16" rx="4" fill="none" stroke="' + routerRing + '" stroke-width="1.8"/>');
    svg.push('  <circle cx="392" cy="129" r="1.6" fill="' + routerRing + '"/><circle cx="398" cy="129" r="1.6" fill="' + routerRing + '"/><line x1="404" y1="129" x2="410" y2="129" stroke="' + routerRing + '" stroke-width="1.8"/>');
    svg.push('  <text x="400" y="155" text-anchor="middle" fill="var(--svg-text)" font-size="11.2" font-weight="700">' + esc(trunc(hwShort, 12)) + '</text>');
    svg.push('  <text x="400" y="169" text-anchor="middle" fill="var(--svg-muted)" font-size="10" class="mono">' + esc(lanIp) + '</text>');
    svg.push('</g>');
    svg.push(badgePill(400, 206, modeLabel, routerRing, 'var(--svg-card)'));
    svg.push(badgePill(400, 232, 'LAN ' + (ov.lan_link_speed || '—') + ' · WAN ' + (ov.wan_link_speed || '—'), 'var(--svg-idle)', 'var(--svg-card)'));

    // UPPER RIGHT: Internet Uplink -> Tailscale Mesh
    var hubRightX = 450;
    var internetOn = (mode === 'travel' && !!wanIp) || !!staIp;
    var wanCol = internetOn ? 'var(--blue)' : 'var(--svg-idle)';
    var pUp = bezier(hubRightX, 126, 550, 68);
    svg.push('<path d="' + pUp + '" fill="none" stroke="' + wanCol + '" stroke-opacity="0.32" stroke-width="2.2"/>');
    if (internetOn) {
      svg.push('<path d="' + pUp + '" fill="none" stroke="' + wanCol + '" stroke-width="2.2" class="flow-line"/>');
      var bwTxt = '↓' + bw.rx.toFixed(1) + ' ↑' + bw.tx.toFixed(1) + 'M';
      svg.push(badgePill(500, 84, bwTxt, 'var(--green)', 'var(--svg-card)'));
    }

    var upTitle = staIp ? ('Wi-Fi: ' + staSsid) : (mode === 'travel' ? 'WAN (eth1)' : 'Internet Uplink');
    var upSub = staIp ? staIp : (mode === 'travel' ? (wanIp || (wanLink ? 'Link Up (No IP)' : 'No Cable')) : 'Optional Repeater');
    svg.push(cardNode({
      x: 550, y: 40, w: 176, h: 54,
      title: upTitle, sub: upSub,
      accent: wanCol, dot: internetOn ? 'var(--green)' : 'var(--svg-idle)',
      active: internetOn, dim: !internetOn, action: 'wifi'
    }));

    var tsOn = tsState === 'Running';
    var tsCol = tsOn ? 'var(--green)' : 'var(--amber)';
    var pTs = bezier(726, 67, 766, 67);
    svg.push('<path d="' + pTs + '" fill="none" stroke="' + tsCol + '" stroke-opacity="0.4" stroke-width="2"/>');
    if (tsOn) svg.push('<path d="' + pTs + '" fill="none" stroke="' + tsCol + '" stroke-width="2" class="flow-line"/>');
    svg.push(cardNode({
      x: 766, y: 40, w: 172, h: 54,
      title: exitIp ? ('Exit → ' + (exitName || exitIp)) : 'Tailscale Mesh',
      sub: tsOn ? (tsIp + (exitIp ? ' (Exit)' : '')) : tsState,
      accent: tsCol, dot: tsCol, active: tsOn, dim: !tsOn, action: 'vpn'
    }));

    // LOWER RIGHT: Krones OT Branch
    var otActive = mode !== 'travel';
    var otCol = mode === 'krones_l2' ? 'var(--red)' : (mode === 'krones_line' ? 'var(--amber)' : (mode === 'krones_machine' ? 'var(--green)' : 'var(--svg-idle)'));
    var pOt = bezier(hubRightX, 154, 550, 212);
    svg.push('<path d="' + pOt + '" fill="none" stroke="' + otCol + '" stroke-opacity="' + (otActive ? '0.45' : '0.25') + '" stroke-width="2.2"' + (mode === 'krones_l2' ? ' stroke-dasharray="6 4"' : (otActive ? '' : ' stroke-dasharray="4 4"')) + '/>');
    if (otActive) svg.push('<path d="' + pOt + '" fill="none" stroke="' + otCol + '" stroke-width="2.2" class="flow-line"/>');

    var otIp = fm.ot_ip || '192.168.0.240';
    var pfx = prefixOf(otIp);

    if (mode === 'travel') {
      svg.push(cardNode({
        x: 550, y: 185, w: 176, h: 54,
        title: 'Krones OT (Standby)', sub: 'Switch RIGHT or Click',
        accent: 'var(--svg-idle)', dot: 'var(--svg-idle)', dim: true, action: 'krones'
      }));
      svg.push(cardNode({
        x: 766, y: 185, w: 172, h: 54,
        title: 'PLC .2 / HMI .250', sub: 'Isolated in Travel Mode',
        accent: 'var(--svg-idle)', dot: 'var(--svg-idle)', dim: true, action: 'krones'
      }));
    } else if (mode === 'krones_machine') {
      svg.push(cardNode({
        x: 550, y: 185, w: 176, h: 54,
        title: 'eth1 PROFINET NAT', sub: otIp + ' • Zero DHCP',
        accent: 'var(--green)', dot: 'var(--green)', active: true, action: 'krones'
      }));
      svg.push('<path d="' + bezier(726, 200, 766, 176) + '" fill="none" stroke="var(--green)" stroke-width="1.8" class="flow-line"/>');
      svg.push('<path d="' + bezier(726, 224, 766, 240) + '" fill="none" stroke="var(--green)" stroke-width="1.8" class="flow-line"/>');
      svg.push(cardNode({
        x: 766, y: 150, w: 172, h: 48,
        title: 'PLC (S7 :102)', sub: pfx + '.2',
        accent: 'var(--green)', dot: 'var(--green)', active: true, action: 'krones'
      }));
      svg.push(cardNode({
        x: 766, y: 210, w: 172, h: 48,
        title: 'HMI (VNC :5900)', sub: pfx + '.250',
        accent: 'var(--green)', dot: 'var(--green)', active: true, action: 'krones'
      }));
    } else if (mode === 'krones_line') {
      svg.push(cardNode({
        x: 550, y: 185, w: 176, h: 54,
        title: 'eth1 Line OT NAT', sub: otIp + ' • ARP Guard',
        accent: 'var(--amber)', dot: 'var(--amber)', active: true, action: 'krones'
      }));
      svg.push('<path d="' + bezier(726, 212, 766, 212) + '" fill="none" stroke="var(--amber)" stroke-width="2" class="flow-line"/>');
      svg.push(cardNode({
        x: 766, y: 185, w: 172, h: 54,
        title: 'Line GW ' + (fm.ot_gateway || '—'), sub: fm.ot_routes || (pfx + '.0/24'),
        accent: 'var(--amber)', dot: 'var(--amber)', active: true, action: 'krones'
      }));
    } else if (mode === 'krones_l2') {
      svg.push(cardNode({
        x: 550, y: 185, w: 176, h: 54,
        title: 'L2 PROFINET Bridge', sub: 'br-lan ↔ eth1 (DHCP OFF)',
        accent: 'var(--red)', dot: 'var(--red)', active: true, action: 'krones'
      }));
      svg.push('<path d="' + bezier(726, 212, 766, 212) + '" fill="none" stroke="var(--red)" stroke-width="2" stroke-dasharray="5 4"/>');
      svg.push(cardNode({
        x: 766, y: 185, w: 172, h: 54,
        title: 'TIA Portal DCP', sub: 'Accessible Devices L2',
        accent: 'var(--red)', dot: 'var(--red)', active: true, action: 'krones'
      }));
    }

    if (otActive) {
      svg.push('<line x1="638" y1="104" x2="638" y2="174" stroke="var(--red)" stroke-opacity="0.38" stroke-width="1.5" stroke-dasharray="3 3"/>');
      svg.push(badgePill(638, 139, 'IT ✕ OT ISOLATED', 'var(--red)', 'var(--svg-card)'));
    }

    svg.push('</svg>');
    el.innerHTML = svg.join('\n');

    el.querySelectorAll('.svg-node[data-action]').forEach(function(node) {
      node.onclick = function() {
        var act = node.getAttribute('data-action');
        if (act === 'clients') {
          var cc = document.getElementById('clients-card');
          if (cc) cc.scrollIntoView({ behavior: 'smooth' });
        } else if (window.switchTab) {
          window.switchTab(act);
        }
      };
    });
  }

  function renderModeBlueprint(el, cfg) {
    if (!el) return;
    cfg = cfg || {};
    var m = cfg.mode || 'travel';
    var ip = cfg.ot_ip || '192.168.0.240';
    var gw = cfg.ot_gateway || '—';
    var routes = cfg.ot_routes || '';
    var linkUp = !!cfg.eth1_link;
    var pfx = prefixOf(ip);

    var col = { travel: 'var(--blue)', krones_line: 'var(--amber)', krones_machine: 'var(--green)', krones_l2: 'var(--red)' }[m] || 'var(--blue)';
    var engineTxt = m === 'krones_l2' ? 'L2 Transparent Bridge' : (m === 'travel' ? 'WAN NAT + Tailscale' : 'L3 NAT + ARP Guard');
    var dhcpTxt = m === 'krones_l2' ? 'DHCP: OFF (Safe)' : 'LAN DHCP: ON | WAN/OT: OFF';

    var target1Title = m === 'travel' ? 'Hotel / Site WAN (DHCP)'
      : (m === 'krones_line' ? 'Krones Line Switch'
      : (m === 'krones_machine' ? 'Single Machine Switch' : 'PROFINET Switch (L2)'));
    var target1Sub = m === 'travel' ? ('eth1 ' + (linkUp ? 'Link UP' : 'No Cable'))
      : (m === 'krones_line' ? ('eth1 = ' + ip)
      : (m === 'krones_machine' ? ('eth1 = ' + ip) : 'eth1 bridged to br-lan'));

    var target2Title = m === 'travel' ? 'Internet + Tailscale'
      : (m === 'krones_line' ? 'All Line Machines'
      : (m === 'krones_machine' ? ('PLC ' + pfx + '.2 | HMI ' + pfx + '.250') : 'TIA Portal DCP Scan'));
    var target2Sub = m === 'travel' ? 'BBR + Tailnet Mesh'
      : (m === 'krones_line' ? ('via GW ' + gw + (routes ? ' (' + trunc(routes, 16) + ')' : ''))
      : (m === 'krones_machine' ? 'S7 :102 & VNC :5900' : 'Static IP on Laptop'));

    var svg = [];
    svg.push('<svg viewBox="0 0 880 175" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg" class="unifi-svg">');
    svg.push('<defs><pattern id="unifi-dots-bp" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="var(--svg-dot)"/></pattern></defs>');
    svg.push('<rect width="880" height="175" rx="12" fill="url(#unifi-dots-bp)"/>');

    svg.push('<path d="' + bezier(200, 88, 270, 88) + '" fill="none" stroke="var(--blue)" stroke-width="2.2" class="flow-line"/>');
    svg.push('<path d="' + bezier(460, 88, 520, 88) + '" fill="none" stroke="' + col + '" stroke-width="2.2" class="flow-line"/>');
    svg.push('<path d="' + bezier(675, 88, 706, 88) + '" fill="none" stroke="' + col + '" stroke-width="2.2" class="flow-line"/>');

    svg.push(cardNode({
      x: 16, y: 58, w: 184, h: 60,
      title: 'Your Laptop (LAN/Wi-Fi)', sub: 'eth0 + POA-WRT • 192.168.8.x',
      accent: 'var(--blue)', dot: 'var(--green)', active: true
    }));
    svg.push(cardNode({
      x: 270, y: 50, w: 190, h: 76,
      title: 'POA-WRT (192.168.8.1)', sub: engineTxt,
      accent: col, dot: col, active: true
    }));
    svg.push(badgePill(365, 142, dhcpTxt, m === 'krones_l2' ? 'var(--red)' : 'var(--green)', 'var(--svg-card)'));
    svg.push(cardNode({
      x: 520, y: 58, w: 155, h: 60,
      title: target1Title, sub: target1Sub,
      accent: col, dot: linkUp ? 'var(--green)' : 'var(--svg-idle)', active: true
    }));
    svg.push(cardNode({
      x: 706, y: 58, w: 160, h: 60,
      title: target2Title, sub: target2Sub,
      accent: col, dot: col, active: true
    }));

    svg.push(badgePill(235, 68, 'LAN', 'var(--blue)', 'var(--svg-card)'));
    svg.push(badgePill(490, 68, linkUp ? 'eth1 UP' : 'eth1', col, 'var(--svg-card)'));
    svg.push('</svg>');
    el.innerHTML = svg.join('\n');
  }

  // 2.4 GHz Interactive Spectrum & Channel Congestion SVG Analyzer
  function renderSpectrum(el, aps, ownChannel, maxCh, opts) {
    if (!el) return { bestChannel: 1 };
    opts = opts || {};
    var repLocked = !!opts.repeaterLocked;
    var repSsid = opts.repeaterSsid || '';
    var uciCh = opts.uciChannel || '';

    aps = (aps || []).filter(function(a) { return Number(a.channel) >= 1 && Number(a.channel) <= 14; });
    maxCh = Math.max(11, Math.min(13, Number(maxCh) || 13));

    var W = 820, H = 195, padL = 44, padR = 24, padT = 18, padB = 34;
    var plotW = W - padL - padR, plotH = H - padT - padB;
    var chToX = function(ch) { return padL + ((ch - 0.5) / 14) * plotW; };
    var dbmToY = function(dbm) {
      var clamped = Math.max(-100, Math.min(-25, Number(dbm) || -95));
      return padT + ((clamped - (-25)) / (-100 - (-25))) * plotH;
    };

    var palette = ['var(--blue)', 'var(--cyan)', 'var(--series-violet)', 'var(--amber)', 'var(--series-pink)', 'var(--series-teal)', 'var(--turbo)'];
    var svg = [];
    svg.push('<svg id="spectrum-svg" viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="100%" style="min-width:560px;display:block;" xmlns="http://www.w3.org/2000/svg">');

    // Horizontal dBm grid
    [-30, -50, -70, -90].forEach(function(db) {
      var y = dbmToY(db).toFixed(1);
      svg.push('<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="var(--border)" stroke-dasharray="3 3"/>');
      svg.push('<text x="' + (padL - 6) + '" y="' + (Number(y) + 3.5) + '" text-anchor="end" fill="var(--svg-muted)" font-size="9.5" class="mono">' + db + '</text>');
    });

    // Compute congestion score for channels 1..maxCh
    var scores = {};
    for (var c = 1; c <= maxCh; c++) scores[c] = 0;
    aps.forEach(function(ap) {
      var ac = Number(ap.channel);
      var sig = Number(ap.signal) || -95;
      var weight = Math.max(1, sig + 100);
      for (var c2 = 1; c2 <= maxCh; c2++) {
        var dist = Math.abs(c2 - ac);
        if (dist === 0) scores[c2] += weight * 1.4;
        else if (dist <= 2) scores[c2] += weight * 0.85;
        else if (dist <= 4) scores[c2] += weight * 0.3;
      }
    });

    // Prefer non-overlapping 1, 6, 11 (or 13 if maxCh>=13)
    var candidates = maxCh >= 13 ? [1, 6, 11, 13] : [1, 6, 11];
    var bestCh = candidates[0];
    candidates.forEach(function(c) {
      if (scores[c] < scores[bestCh]) bestCh = c;
    });

    // Highlight best channel band
    var bx = chToX(bestCh);
    svg.push('<rect x="' + (bx - 22).toFixed(1) + '" y="' + padT + '" width="44" height="' + plotH + '" rx="6" fill="var(--green)" fill-opacity="0.09" stroke="var(--green)" stroke-opacity="0.35" stroke-dasharray="3 3"/>');

    // Draw bell curves for discovered APs (top 18 strongest) with hover tooltips & vertical label de-collision
    var topAps = aps.slice().sort(function(a, b) { return (b.signal || -100) - (a.signal || -100); }).slice(0, 18);
    var chLabelUsed = {};
    topAps.forEach(function(ap, idx) {
      var ch = Number(ap.channel);
      var cx = chToX(ch);
      var topY = dbmToY(ap.signal);
      var baseY = padT + plotH;
      var halfW = (2.1 / 14) * plotW;
      var col = palette[idx % palette.length];
      var secTxt = (ap.encryption && ap.encryption.enabled) ? 'WPA2/WPA3' : 'Open';
      var tip = (ap.ssid || 'Hidden') + ' • Ch ' + ch + ' • ' + (ap.signal != null ? ap.signal + ' dBm' : '—') + ' • ' + secTxt;
      var d = 'M' + (cx - halfW).toFixed(1) + ',' + baseY.toFixed(1)
        + ' C' + (cx - halfW * 0.55).toFixed(1) + ',' + baseY.toFixed(1)
        + ' ' + (cx - halfW * 0.45).toFixed(1) + ',' + topY.toFixed(1)
        + ' ' + cx.toFixed(1) + ',' + topY.toFixed(1)
        + ' C' + (cx + halfW * 0.45).toFixed(1) + ',' + topY.toFixed(1)
        + ' ' + (cx + halfW * 0.55).toFixed(1) + ',' + baseY.toFixed(1)
        + ' ' + (cx + halfW).toFixed(1) + ',' + baseY.toFixed(1) + ' Z';
      svg.push('<path class="spec-ap-curve" d="' + d + '" fill="' + col + '" fill-opacity="0.16" stroke="' + col + '" stroke-width="1.6"><title>' + esc(tip) + '</title></path>');
      if (idx < 6) {
        var stack = chLabelUsed[ch] || 0;
        chLabelUsed[ch] = stack + 1;
        var ly = Math.max(padT + 11, topY - 5 - stack * 12);
        svg.push('<text x="' + cx.toFixed(1) + '" y="' + ly.toFixed(1) + '" text-anchor="middle" fill="' + col + '" font-size="9.5" font-weight="650" pointer-events="none">' + esc(trunc(ap.ssid, 12)) + '</text>');
      }
    });

    // Own AP marker (with edge clamping & single-radio Repeater lock clarity)
    var own = Number(ownChannel);
    if (own >= 1 && own <= 14) {
      var ox = chToX(own);
      var ownLabel = repLocked ? ('POA Ch ' + own + ' (Repeater)') : ('POA Ch ' + own);
      var badgeW = Math.max(64, ownLabel.length * 6.3 + 16);
      var bxClamped = Math.max(padL + badgeW / 2, Math.min(W - padR - badgeW / 2, ox));
      svg.push('<line x1="' + ox.toFixed(1) + '" y1="' + padT + '" x2="' + ox.toFixed(1) + '" y2="' + (padT + plotH) + '" stroke="var(--turbo)" stroke-width="2" stroke-dasharray="4 3"/>');
      svg.push(badgePill(bxClamped, padT + 8, ownLabel, 'var(--turbo)', 'var(--svg-card)'));
    }

    // Channel X-axis labels
    for (var chLbl = 1; chLbl <= 13; chLbl++) {
      var lx = chToX(chLbl);
      var isBest = chLbl === bestCh;
      var isLocked = chLbl > maxCh;
      svg.push('<text x="' + lx.toFixed(1) + '" y="' + (H - 12) + '" text-anchor="middle" fill="' + (isBest ? 'var(--green)' : (isLocked ? 'var(--svg-idle)' : 'var(--svg-muted)')) + '" font-size="' + (isBest ? '11' : '10') + '" font-weight="' + (isBest ? '700' : '500') + '" class="mono">' + chLbl + (isBest ? '★' : '') + '</text>');
    }
    svg.push('</svg>');

    var ownLegend = own >= 1
      ? ('POA-WRT Live: Ch ' + own + (repLocked ? (' — locked to "' + esc(repSsid || 'upstream') + '" (single radio' + (uciCh && String(uciCh) !== 'auto' && String(uciCh) !== String(own) ? '; UCI Ch ' + esc(uciCh) + ' applies after Disconnect' : '') + ')') : ''))
      : 'POA-WRT Live: —';

    svg.push('<div class="spec-legend">');
    svg.push('  <span class="spec-leg-item"><span class="spec-swatch orange"></span>' + ownLegend + '</span>');
    svg.push('  <span class="spec-leg-item"><span class="spec-swatch green"></span>Ch ' + bestCh + '★ Cleanest</span>');
    svg.push('  <span class="spec-leg-item muted">Bell height = signal (dBm) • Width = 20 MHz overlap • Hover curve for details</span>');
    svg.push('</div>');

    el.innerHTML = svg.join('\n');
    return { bestChannel: bestCh, scores: scores };
  }

  window.PoaTopo = {
    renderLiveTopology: renderLiveTopology,
    renderModeBlueprint: renderModeBlueprint,
    renderSpectrum: renderSpectrum
  };
})();
