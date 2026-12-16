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
    var accent = opts.accent || '#3b82f6';
    var dim = opts.dim ? ' opacity="0.52"' : '';
    var act = opts.action ? ' data-action="' + esc(opts.action) + '"' : '';
    var cls = 'svg-node' + (opts.active ? ' active' : '');
    var dotColor = opts.dot || accent;
    return [
      '<g class="' + cls + '"' + act + dim + '>',
      '  <rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="11" fill="var(--svg-card)" stroke="' + stroke + '" stroke-width="1.35"/>',
      '  <rect x="' + x + '" y="' + (y + 10) + '" width="3.5" height="' + (h - 20) + '" rx="2" fill="' + accent + '"/>',
      '  <circle cx="' + (x + w - 14) + '" cy="' + (y + 15) + '" r="3.8" fill="' + dotColor + '"/>',
      '  <text x="' + (x + 14) + '" y="' + (y + 21) + '" fill="var(--svg-text)" font-size="12.5" font-weight="700">' + esc(trunc(opts.title, 22)) + '</text>',
      '  <text x="' + (x + 14) + '" y="' + (y + 39) + '" fill="var(--svg-muted)" font-size="11" class="mono">' + esc(trunc(opts.sub, 25)) + '</text>',
      '</g>'
    ].join('\n');
  }

  function badgePill(x, y, text, color, bg) {
    var w = Math.max(66, text.length * 6.5 + 16);
    var rx = x - w / 2;
    return [
      '<g pointer-events="none">',
      '  <rect x="' + rx + '" y="' + (y - 10) + '" width="' + w + '" height="20" rx="10" fill="' + bg + '" stroke="' + color + '" stroke-width="1"/>',
      '  <text x="' + x + '" y="' + (y + 3.5) + '" text-anchor="middle" fill="' + color + '" font-size="10" font-weight="700" class="mono">' + esc(text) + '</text>',
      '</g>'
    ].join('\n');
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

    var tsData = ts.data || {};
    var tsState = tsData.BackendState || 'Stopped';
    var tsIp = (tsData.Self && tsData.Self.TailscaleIPs && tsData.Self.TailscaleIPs[0]) || '—';
    var exitIp = (tsData.ExitNodeStatus && tsData.ExitNodeStatus.TailscaleIPs && tsData.ExitNodeStatus.TailscaleIPs[0])
      ? tsData.ExitNodeStatus.TailscaleIPs[0].split('/')[0] : '';

    var routerRing = tsState === 'Running' ? '#10b981' : (tsState === 'NeedsLogin' ? '#f59e0b' : '#3b82f6');
    var modeLabel = { travel: 'TRAVEL', krones_line: 'KRONES LINE', krones_machine: 'PROFINET', krones_l2: 'L2 BRIDGE' }[mode] || mode.toUpperCase();

    var svg = [];
    svg.push('<svg viewBox="0 0 960 280" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg" class="unifi-svg">');
    svg.push('<defs>');
    svg.push('  <pattern id="unifi-dots-live" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="var(--svg-dot)"/></pattern>');
    svg.push('  <radialGradient id="hub-glow-live" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="' + routerRing + '" stop-opacity="0.22"/><stop offset="100%" stop-color="' + routerRing + '" stop-opacity="0"/></radialGradient>');
    svg.push('</defs>');
    svg.push('<rect width="960" height="280" rx="12" fill="url(#unifi-dots-live)"/>');
    svg.push('<circle cx="400" cy="140" r="105" fill="url(#hub-glow-live)"/>');

    // LEFT COLUMN: Clients -> Hub (365, 140)
    var hubLeftX = 352, hubY = 140;
    var showClients = clients.slice(0, 4);
    if (showClients.length === 0) {
      var pEmpty = bezier(214, 140, hubLeftX, hubY);
      svg.push('<path d="' + pEmpty + '" fill="none" stroke="var(--svg-border)" stroke-width="1.6" stroke-dasharray="4 4"/>');
      svg.push(cardNode({
        x: 24, y: 113, w: 190, h: 54,
        title: 'No Active Clients', sub: (ov.ap_ssid || 'POA-WRT') + ' • Ready',
        accent: '#64748b', dot: '#64748b', dim: true, action: 'clients'
      }));
    } else {
      var spacing = showClients.length === 1 ? 0 : Math.min(60, 196 / (showClients.length - 1));
      var startY = 140 - ((showClients.length - 1) * spacing) / 2 - 25;
      showClients.forEach(function(c, idx) {
        var cy = Math.round(startY + idx * spacing);
        var midY = cy + 25;
        var isWifi = c.conn === 'wifi';
        var col = isWifi ? '#10b981' : '#3b82f6';
        var d = bezier(214, midY, hubLeftX, hubY);
        svg.push('<path d="' + d + '" fill="none" stroke="' + col + '" stroke-opacity="0.35" stroke-width="2"/>');
        svg.push('<path d="' + d + '" fill="none" stroke="' + col + '" stroke-width="2" class="flow-line"/>');
        var sub = c.ip + (isWifi && c.signal ? (' · ' + c.signal + 'dBm') : ' · LAN');
        svg.push(cardNode({
          x: 24, y: cy, w: 190, h: 50,
          title: (isWifi ? '◉ ' : '▣ ') + (c.host || 'Client'),
          sub: sub, accent: col, dot: col, active: true, action: 'clients'
        }));
      });
      if (clients.length > 4) {
        svg.push(badgePill(119, 263, '+' + (clients.length - 4) + ' more clients', '#3b82f6', 'var(--svg-card)'));
      }
    }

    // CENTER HUB: GL-AR300M (cx=400, cy=140)
    svg.push('<g class="svg-node active" data-action="krones">');
    svg.push('  <circle cx="400" cy="140" r="48" fill="var(--svg-card)" stroke="' + routerRing + '" stroke-width="2.5"/>');
    svg.push('  <circle cx="400" cy="140" r="39" fill="none" stroke="' + routerRing + '" stroke-opacity="0.28" stroke-width="1"/>');
    svg.push('  <rect x="385" y="124" width="30" height="16" rx="4" fill="none" stroke="' + routerRing + '" stroke-width="1.8"/>');
    svg.push('  <circle cx="392" cy="132" r="1.6" fill="' + routerRing + '"/><circle cx="398" cy="132" r="1.6" fill="' + routerRing + '"/><line x1="404" y1="132" x2="410" y2="132" stroke="' + routerRing + '" stroke-width="1.8"/>');
    svg.push('  <text x="400" y="156" text-anchor="middle" fill="var(--svg-text)" font-size="11.5" font-weight="700">GL-AR300M</text>');
    svg.push('  <text x="400" y="170" text-anchor="middle" fill="var(--svg-muted)" font-size="10" class="mono">' + esc(lanIp) + '</text>');
    svg.push('</g>');
    svg.push(badgePill(400, 202, modeLabel, routerRing, 'var(--svg-card)'));

    // UPPER RIGHT: Internet Uplink -> Tailscale Mesh / Homelab
    var hubRightX = 448;
    var internetOn = (mode === 'travel' && !!wanIp) || !!staIp;
    var wanCol = internetOn ? '#3b82f6' : '#64748b';
    var pUp = bezier(hubRightX, 128, 550, 68);
    svg.push('<path d="' + pUp + '" fill="none" stroke="' + wanCol + '" stroke-opacity="0.32" stroke-width="2.2"/>');
    if (internetOn) {
      svg.push('<path d="' + pUp + '" fill="none" stroke="' + wanCol + '" stroke-width="2.2" class="flow-line"/>');
      var bwTxt = '↓' + bw.rx.toFixed(1) + ' ↑' + bw.tx.toFixed(1) + 'M';
      svg.push(badgePill(498, 86, bwTxt, '#10b981', 'var(--svg-card)'));
    }

    var upTitle = staIp ? ('Wi-Fi: ' + staSsid) : (mode === 'travel' ? 'WAN (eth1)' : 'Internet Uplink');
    var upSub = staIp ? staIp : (mode === 'travel' ? (wanIp || (wanLink ? 'Link Up (No IP)' : 'No Cable')) : 'Optional Repeater');
    svg.push(cardNode({
      x: 550, y: 40, w: 176, h: 54,
      title: upTitle, sub: upSub,
      accent: wanCol, dot: internetOn ? '#10b981' : '#64748b',
      active: internetOn, dim: !internetOn, action: 'wifi'
    }));

    // Uplink -> Tailscale Mesh
    var tsOn = tsState === 'Running';
    var tsCol = tsOn ? '#10b981' : '#f59e0b';
    var pTs = bezier(726, 67, 766, 67);
    svg.push('<path d="' + pTs + '" fill="none" stroke="' + tsCol + '" stroke-opacity="0.4" stroke-width="2"/>');
    if (tsOn) svg.push('<path d="' + pTs + '" fill="none" stroke="' + tsCol + '" stroke-width="2" class="flow-line"/>');
    svg.push(cardNode({
      x: 766, y: 40, w: 172, h: 54,
      title: exitIp ? 'Tailscale → prox' : 'Tailscale Mesh',
      sub: tsOn ? (tsIp + (exitIp ? ' (Exit)' : '')) : tsState,
      accent: tsCol, dot: tsCol, active: tsOn, dim: !tsOn, action: 'vpn'
    }));

    // LOWER RIGHT: Krones OT Network Branch
    var otActive = mode !== 'travel';
    var otCol = mode === 'krones_l2' ? '#ef4444' : (mode === 'krones_line' ? '#f59e0b' : (mode === 'krones_machine' ? '#10b981' : '#64748b'));
    var pOt = bezier(hubRightX, 152, 550, 212);
    svg.push('<path d="' + pOt + '" fill="none" stroke="' + otCol + '" stroke-opacity="' + (otActive ? '0.45' : '0.25') + '" stroke-width="2.2"' + (mode === 'krones_l2' ? ' stroke-dasharray="6 4"' : (otActive ? '' : ' stroke-dasharray="4 4"')) + '/>');
    if (otActive) {
      svg.push('<path d="' + pOt + '" fill="none" stroke="' + otCol + '" stroke-width="2.2" class="flow-line"/>');
    }

    var otIp = fm.ot_ip || '192.168.0.240';
    var pfx = prefixOf(otIp);

    if (mode === 'travel') {
      svg.push(cardNode({
        x: 550, y: 185, w: 176, h: 54,
        title: 'Krones OT (Standby)', sub: 'Switch RIGHT or Click',
        accent: '#64748b', dot: '#64748b', dim: true, action: 'krones'
      }));
      svg.push(cardNode({
        x: 766, y: 185, w: 172, h: 54,
        title: 'PLC .2 / HMI .250', sub: 'Isolated when in Travel',
        accent: '#64748b', dot: '#64748b', dim: true, action: 'krones'
      }));
    } else if (mode === 'krones_machine') {
      svg.push(cardNode({
        x: 550, y: 185, w: 176, h: 54,
        title: 'eth1 PROFINET NAT', sub: otIp + ' • Zero DHCP',
        accent: '#10b981', dot: '#10b981', active: true, action: 'krones'
      }));
      svg.push('<path d="' + bezier(726, 200, 766, 176) + '" fill="none" stroke="#10b981" stroke-width="1.8" class="flow-line"/>');
      svg.push('<path d="' + bezier(726, 224, 766, 240) + '" fill="none" stroke="#10b981" stroke-width="1.8" class="flow-line"/>');
      svg.push(cardNode({
        x: 766, y: 150, w: 172, h: 48,
        title: 'PLC (S7 :102)', sub: pfx + '.2',
        accent: '#10b981', dot: '#10b981', active: true, action: 'krones'
      }));
      svg.push(cardNode({
        x: 766, y: 210, w: 172, h: 48,
        title: 'HMI (VNC :5900)', sub: pfx + '.250',
        accent: '#10b981', dot: '#10b981', active: true, action: 'krones'
      }));
    } else if (mode === 'krones_line') {
      svg.push(cardNode({
        x: 550, y: 185, w: 176, h: 54,
        title: 'eth1 Line OT NAT', sub: otIp + ' • ARP Guard',
        accent: '#f59e0b', dot: '#f59e0b', active: true, action: 'krones'
      }));
      svg.push('<path d="' + bezier(726, 212, 766, 212) + '" fill="none" stroke="#f59e0b" stroke-width="2" class="flow-line"/>');
      svg.push(cardNode({
        x: 766, y: 185, w: 172, h: 54,
        title: 'Line GW ' + (fm.ot_gateway || '—'), sub: fm.ot_routes || (pfx + '.0/24'),
        accent: '#f59e0b', dot: '#f59e0b', active: true, action: 'krones'
      }));
    } else if (mode === 'krones_l2') {
      svg.push(cardNode({
        x: 550, y: 185, w: 176, h: 54,
        title: 'L2 PROFINET Bridge', sub: 'br-lan ↔ eth1 (DHCP OFF)',
        accent: '#ef4444', dot: '#ef4444', active: true, action: 'krones'
      }));
      svg.push('<path d="' + bezier(726, 212, 766, 212) + '" fill="none" stroke="#ef4444" stroke-width="2" stroke-dasharray="5 4"/>');
      svg.push(cardNode({
        x: 766, y: 185, w: 172, h: 54,
        title: 'TIA Portal DCP', sub: 'Accessible Devices L2',
        accent: '#ef4444', dot: '#ef4444', active: true, action: 'krones'
      }));
    }

    // Visual IT != OT Firewall Shield when in OT mode with Repeater
    if (otActive) {
      svg.push('<line x1="638" y1="104" x2="638" y2="174" stroke="#ef4444" stroke-opacity="0.35" stroke-width="1.5" stroke-dasharray="3 3"/>');
      svg.push(badgePill(638, 139, 'IT ✕ OT ISOLATED', '#ef4444', 'var(--svg-card)'));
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
    var pfx = prefixOf(ip);

    var col = { travel: '#3b82f6', krones_line: '#f59e0b', krones_machine: '#10b981', krones_l2: '#ef4444' }[m] || '#3b82f6';
    var engineTxt = m === 'krones_l2' ? 'L2 Transparent Bridge' : (m === 'travel' ? 'WAN NAT + Tailscale' : 'L3 NAT + ARP Guard');
    var dhcpTxt = m === 'krones_l2' ? 'DHCP: OFF (Safe)' : 'LAN DHCP: ON | WAN/OT: OFF';

    var target1Title = m === 'travel' ? 'Hotel / Site WAN (DHCP)'
      : (m === 'krones_line' ? ('Krones Line Switch')
      : (m === 'krones_machine' ? ('Single Machine Switch') : 'PROFINET Switch (L2)'));
    var target1Sub = m === 'travel' ? 'eth1 = DHCP Client'
      : (m === 'krones_line' ? ('eth1 = ' + ip)
      : (m === 'krones_machine' ? ('eth1 = ' + ip) : 'eth1 bridged to br-lan'));

    var target2Title = m === 'travel' ? 'Internet + Tailscale'
      : (m === 'krones_line' ? ('All Line Machines')
      : (m === 'krones_machine' ? ('PLC ' + pfx + '.2 | HMI ' + pfx + '.250') : 'TIA Portal DCP Scan'));
    var target2Sub = m === 'travel' ? 'BBR + prox Exit Node'
      : (m === 'krones_line' ? ('via GW ' + gw + (routes ? ' (' + trunc(routes, 16) + ')' : ''))
      : (m === 'krones_machine' ? ('S7 :102 & VNC :5900') : 'Static IP on Laptop'));

    var svg = [];
    svg.push('<svg viewBox="0 0 880 175" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg" class="unifi-svg">');
    svg.push('<defs><pattern id="unifi-dots-bp" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="var(--svg-dot)"/></pattern></defs>');
    svg.push('<rect width="880" height="175" rx="12" fill="url(#unifi-dots-bp)"/>');

    // Pipes
    svg.push('<path d="' + bezier(200, 88, 270, 88) + '" fill="none" stroke="#3b82f6" stroke-width="2.2" class="flow-line"/>');
    svg.push('<path d="' + bezier(460, 88, 520, 88) + '" fill="none" stroke="' + col + '" stroke-width="2.2" class="flow-line"/>');
    svg.push('<path d="' + bezier(675, 88, 706, 88) + '" fill="none" stroke="' + col + '" stroke-width="2.2" class="flow-line"/>');

    // Nodes
    svg.push(cardNode({
      x: 16, y: 58, w: 184, h: 60,
      title: 'Your Laptop (LAN/Wi-Fi)', sub: 'eth0 + POA-WRT • 192.168.8.x',
      accent: '#3b82f6', dot: '#10b981', active: true
    }));

    svg.push(cardNode({
      x: 270, y: 50, w: 190, h: 76,
      title: 'GL-AR300M (192.168.8.1)', sub: engineTxt,
      accent: col, dot: col, active: true
    }));
    svg.push(badgePill(365, 142, dhcpTxt, m === 'krones_l2' ? '#ef4444' : '#10b981', 'var(--svg-card)'));

    svg.push(cardNode({
      x: 520, y: 58, w: 155, h: 60,
      title: target1Title, sub: target1Sub,
      accent: col, dot: col, active: true
    }));

    svg.push(cardNode({
      x: 706, y: 58, w: 160, h: 60,
      title: target2Title, sub: target2Sub,
      accent: col, dot: col, active: true
    }));

    svg.push(badgePill(235, 68, 'LAN', '#3b82f6', 'var(--svg-card)'));
    svg.push(badgePill(490, 68, 'WAN eth1', col, 'var(--svg-card)'));

    svg.push('</svg>');
    el.innerHTML = svg.join('\n');
  }

  window.PoaTopo = {
    renderLiveTopology: renderLiveTopology,
    renderModeBlueprint: renderModeBlueprint
  };
})();
