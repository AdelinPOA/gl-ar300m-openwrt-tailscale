'use strict';

let SID = sessionStorage.getItem('poa_sid') || '';
let ACTIVE_TAB = 'overview';
let SELECTED_MODE = 'travel';
let PROX_EXIT_IP = '100.100.10.10';
let CURRENT_EXIT = '';
let FAST_TIMER = null;
let SLOW_TIMER = null;
let LAST_PEERS = [];
let LAST_STATE = { ov: {}, fm: {}, ts: {}, bw: { rx: 0, tx: 0 } };

// Throughput history (last 24 points = ~72s)
const BW = { prevRx: null, prevTx: null, prevTs: null, rxHist: Array(24).fill(0), txHist: Array(24).fill(0) };

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function toast(msg, ms = 3600) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), ms);
}

function showConfirm(title, msg) {
  return new Promise(resolve => {
    $('confirm-title').textContent = title;
    $('confirm-msg').textContent = msg;
    $('confirm-modal').classList.remove('hidden');
    const done = (ok) => {
      $('confirm-modal').classList.add('hidden');
      resolve(ok);
    };
    $('confirm-ok').onclick = () => done(true);
    $('confirm-cancel').onclick = () => done(false);
  });
}

function wifiBarsSvg(dbm) {
  const v = Number(dbm);
  const lvl = isNaN(v) ? 0 : (v >= -58 ? 4 : v >= -68 ? 3 : v >= -78 ? 2 : 1);
  const col = lvl >= 3 ? '#10b981' : (lvl === 2 ? '#f59e0b' : '#ef4444');
  const bar = (x, h, n) => `<rect x="${x}" y="${14-h}" width="3" height="${h}" rx="1" fill="${n <= lvl ? col : 'rgba(148,163,184,0.25)'}"/>`;
  return `<svg width="16" height="14" viewBox="0 0 16 14" style="vertical-align:-2px;margin-right:5px;">${bar(0,4,1)}${bar(4,7,2)}${bar(8,10,3)}${bar(12,13,4)}</svg>`;
}

function fmtBytes(b) {
  const n = Number(b) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  return Math.round(n / 1024) + ' KB';
}

function fmtUptime(s) {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return (d ? d + 'd ' : '') + h + 'h ' + m + 'm';
}

async function ubus(obj, method, params = {}) {
  const res = await fetch('/ubus', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'call',
      params: [SID || '00000000000000000000000000000000', obj, method, params]
    })
  });
  const data = await res.json();
  if (data.error) {
    if (data.error.code === -32002) { logout(); throw new Error('Session expired'); }
    throw new Error(data.error.message || 'ubus error');
  }
  const r = data.result;
  if (!Array.isArray(r) || r[0] !== 0) {
    if (r && r[0] === 6) { logout(); throw new Error('Access denied'); }
    throw new Error('RPC error ' + (r ? r[0] : '?'));
  }
  return r[1] || {};
}

// Theme
document.documentElement.setAttribute('data-theme', localStorage.getItem('poa_theme') || 'dark');
function toggleTheme() {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('poa_theme', next);
}
$('theme-toggle').onclick = toggleTheme;

// Navigation
const TITLES = {
  overview: ['Overview', 'Live telemetry, throughput & UniFi-style topology'],
  wifi: ['Wi-Fi & Internet', 'Manage Repeater uplink & private POA-WRT AP'],
  krones: ['Krones OT Workbench', 'Industrial safe modes, ARP guard & PLC/HMI diagnostics'],
  vpn: ['VPN & Tailscale', 'Tailnet mesh, Exit Node switcher & Kernel WireGuard'],
  system: ['Tools & System', 'Field Ping/Port diagnostics, logs & system controls']
};

window.switchTab = function(tab) {
  ACTIVE_TAB = tab;
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tab));
  $('page-title').textContent = TITLES[tab][0];
  $('page-sub').textContent = TITLES[tab][1];
  refreshSecondary();
  if (tab === 'krones') renderBlueprintNow();
};

document.querySelectorAll('.nav-item').forEach(b => b.onclick = () => switchTab(b.dataset.tab));

// Command Palette (Ctrl+K / Cmd+K)
const CMD_ACTIONS = [
  { name: 'Go to Overview', hint: 'Tab', run: () => switchTab('overview') },
  { name: 'Go to Wi-Fi Repeater & AP', hint: 'Tab', run: () => switchTab('wifi') },
  { name: 'Go to Krones OT Workbench', hint: 'Tab', run: () => switchTab('krones') },
  { name: 'Go to VPN & Tailscale', hint: 'Tab', run: () => switchTab('vpn') },
  { name: 'Go to Field Tools & Logs', hint: 'Tab', run: () => switchTab('system') },
  { name: 'Toggle Tailscale Exit Node (Direct ↔ prox)', hint: 'VPN', run: () => $('quick-exit-btn').click() },
  { name: 'Scan Nearby Wi-Fi Networks', hint: 'Wi-Fi', run: () => { switchTab('wifi'); $('rep-scan-btn').click(); } },
  { name: 'Probe Krones PLC (.2) & HMI VNC (.250)', hint: 'Krones', run: () => { switchTab('krones'); $('fm-probe-btn').click(); } },
  { name: 'Find Free Technician IPs (ARP)', hint: 'Krones', run: () => { switchTab('krones'); $('fm-scan-btn').click(); } },
  { name: 'Switch Dark / Light Theme', hint: 'UI', run: toggleTheme },
  { name: 'Open Classic OpenWrt LuCI (Advanced)', hint: 'External', run: () => window.open('/cgi-bin/luci/', '_blank') },
  { name: 'Reboot GL-AR300M Router', hint: 'Power', run: () => $('sys-reboot-btn').click() }
];

function openCmdk() {
  $('cmdk-modal').classList.remove('hidden');
  $('cmdk-input').value = '';
  renderCmdk('');
  $('cmdk-input').focus();
}
function closeCmdk() { $('cmdk-modal').classList.add('hidden'); }
function renderCmdk(q) {
  const f = q.toLowerCase();
  const items = CMD_ACTIONS.filter(a => a.name.toLowerCase().includes(f) || a.hint.toLowerCase().includes(f));
  $('cmdk-list').innerHTML = items.map((a, i) =>
    `<button class="cmdk-item" data-idx="${i}"><span>${esc(a.name)}</span><span class="badge gray">${esc(a.hint)}</span></button>`
  ).join('') || '<div class="muted sm" style="padding:12px;">No matching actions</div>';
  $('cmdk-list').querySelectorAll('.cmdk-item').forEach(btn => {
    btn.onclick = () => { closeCmdk(); items[Number(btn.dataset.idx)].run(); };
  });
}
$('cmdk-trigger').onclick = openCmdk;
$('cmdk-input').oninput = (e) => renderCmdk(e.target.value);
$('cmdk-modal').onclick = (e) => { if (e.target === $('cmdk-modal')) closeCmdk(); };
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openCmdk(); }
  if (e.key === 'Escape') { closeCmdk(); $('confirm-modal').classList.add('hidden'); }
});

// Auth & Smart Low-CPU Polling
function showApp() {
  $('login-screen').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
  refreshFast();
  refreshSecondary();
  clearInterval(FAST_TIMER);
  clearInterval(SLOW_TIMER);
  FAST_TIMER = setInterval(() => { if (!document.hidden) refreshFast(); }, 3000);
  SLOW_TIMER = setInterval(() => { if (!document.hidden) refreshSecondary(); }, 15000);
}

function logout() {
  SID = '';
  sessionStorage.removeItem('poa_sid');
  clearInterval(FAST_TIMER);
  clearInterval(SLOW_TIMER);
  $('app-shell').classList.add('hidden');
  $('login-screen').classList.remove('hidden');
}
$('logout-btn').onclick = logout;

$('login-form').onsubmit = async (e) => {
  e.preventDefault();
  $('login-err').textContent = '';
  $('login-btn').disabled = true;
  $('login-btn').textContent = 'Signing in...';
  try {
    const r = await ubus('session', 'login', {
      username: $('login-user').value.trim(),
      password: $('login-pass').value
    });
    if (!r.ubus_rpc_session) throw new Error('Invalid');
    SID = r.ubus_rpc_session;
    sessionStorage.setItem('poa_sid', SID);
    $('login-pass').value = '';
    showApp();
  } catch (err) {
    $('login-err').textContent = 'Invalid credentials — please check your password.';
  } finally {
    $('login-btn').disabled = false;
    $('login-btn').textContent = 'Sign In';
  }
};

// Fast 3s poll (pure /proc + /sys -> <10ms on MIPS!)
async function refreshFast() {
  try {
    const ov = await ubus('luci.poaui', 'overview');
    LAST_STATE.ov = ov;
    renderOverviewMetrics(ov);
    updateBwChart(ov);
    if (window.PoaTopo) PoaTopo.renderLiveTopology($('unifi-topo-wrap'), LAST_STATE);
  } catch (e) { console.warn('fast poll:', e.message); }
}

// Secondary poll (on tab switch & every 15s; LocalAPI unix socket = <15ms!)
async function refreshSecondary() {
  try {
    const [fm, ts, rep, ap] = await Promise.all([
      ubus('luci.fieldmode', 'status'),
      ubus('luci.tailscale', 'status'),
      ubus('luci.repeater', 'status'),
      ubus('luci.poaui', 'ap_get')
    ]);
    LAST_STATE.fm = fm;
    LAST_STATE.ts = ts;
    renderModeBadges(fm);
    renderTailscaleSummary(ts);
    renderWifi(rep, ap);
    renderKrones(fm);
    renderVpn(ts);
    if (window.PoaTopo) PoaTopo.renderLiveTopology($('unifi-topo-wrap'), LAST_STATE);
  } catch (e) { console.warn('secondary poll:', e.message); }
}

const MODE_NAMES = {
  travel: 'Travel Mode',
  krones_line: 'Krones Line',
  krones_machine: 'Krones Machine',
  krones_l2: 'L2 PROFINET'
};

function renderOverviewMetrics(ov) {
  $('topo-guard').textContent = ov.guard_running ? 'ar300m-guard' : 'guard off';
  $('topo-guard').className = 'badge ' + (ov.guard_running ? 'green' : 'gray');

  const led = ov.led_mode || 'none:1';
  const ledTxt = led.startsWith('none:1') ? 'LED: Solid Green' : (led.startsWith('timer') ? 'LED: Blinking' : 'LED: Off');
  $('topo-led').textContent = ledTxt;
  $('topo-led').className = 'badge ' + (led.startsWith('none:1') ? 'green' : 'amber');

  const clients = ov.clients || [];
  $('clients-count').textContent = String(clients.length);

  // RAM & Flash
  const ramTot = ov.mem_total_kb || 1;
  const ramAvail = ov.mem_avail_kb || 0;
  const ramPct = Math.round(((ramTot - ramAvail) / ramTot) * 100);
  $('kpi-ram').textContent = Math.round(ramAvail / 1024) + ' MB free';
  $('kpi-ram-pct').textContent = ramPct + '% used';
  $('bar-ram').style.width = ramPct + '%';

  const flTot = ov.ov_total_kb || 1;
  const flUsed = ov.ov_used_kb || 0;
  const flPct = Math.round((flUsed / flTot) * 100);
  $('kpi-flash').textContent = ((ov.ov_avail_kb || 0) / 1024).toFixed(1) + ' MB free';
  $('kpi-flash-pct').textContent = flPct + '% used';
  $('bar-flash').style.width = flPct + '%';

  $('ov-uptime').textContent = 'Uptime ' + fmtUptime(ov.uptime_sec || 0) + ' • Load ' + (ov.load || '—');
  $('wg-list').textContent = (ov.wg_ifaces || '').trim() || 'none';

  $('clients-tbody').innerHTML = clients.length
    ? clients.map(c => {
        const link = c.conn === 'wifi'
          ? `${wifiBarsSvg(c.signal)}<span class="mono sm">${esc(c.signal)} dBm${c.rate ? ' · ' + Math.round(Number(c.rate)) + 'M' : ''}</span>`
          : `<span class="badge blue">Wired LAN</span>`;
        return `<tr>
          <td><strong>${esc(c.host)}</strong><div class="muted" style="font-size:11px;">${esc(c.mac)}</div></td>
          <td><code>${esc(c.ip)}</code></td>
          <td>${link}</td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="3" class="muted">No active LAN/Wi-Fi devices</td></tr>';
}

function updateBwChart(ov) {
  const rx = Number(ov.rx_bytes) || 0;
  const tx = Number(ov.tx_bytes) || 0;
  const now = Date.now();
  $('tr-dev-badge').textContent = ov.traffic_dev || 'eth1';
  $('tot-rx').textContent = fmtBytes(rx);
  $('tot-tx').textContent = fmtBytes(tx);
  $('tot-ts-rx').textContent = fmtBytes(ov.ts_rx_bytes);
  $('tot-ts-tx').textContent = fmtBytes(ov.ts_tx_bytes);

  let rxMbps = 0, txMbps = 0;
  if (BW.prevTs !== null && now > BW.prevTs && rx >= BW.prevRx && tx >= BW.prevTx) {
    const dt = (now - BW.prevTs) / 1000;
    rxMbps = ((rx - BW.prevRx) * 8) / (dt * 1e6);
    txMbps = ((tx - BW.prevTx) * 8) / (dt * 1e6);
  }
  BW.prevRx = rx; BW.prevTx = tx; BW.prevTs = now;
  LAST_STATE.bw = { rx: rxMbps, tx: txMbps };
  BW.rxHist.push(rxMbps); BW.rxHist.shift();
  BW.txHist.push(txMbps); BW.txHist.shift();

  $('tr-rx').textContent = rxMbps.toFixed(2);
  $('tr-tx').textContent = txMbps.toFixed(2);

  const maxVal = Math.max(1, ...BW.rxHist, ...BW.txHist) * 1.15;
  const toPath = (arr) => arr.map((v, i) => {
    const x = (i / (arr.length - 1)) * 400;
    const y = 96 - (v / maxVal) * 86;
    return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  const pRx = toPath(BW.rxHist);
  const pTx = toPath(BW.txHist);
  $('path-rx').setAttribute('d', pRx);
  $('path-tx').setAttribute('d', pTx);
  $('path-rx-area').setAttribute('d', pRx + ' L400,100 L0,100 Z');
  $('path-tx-area').setAttribute('d', pTx + ' L400,100 L0,100 Z');
}

function renderModeBadges(fm) {
  const mode = fm.mode || 'travel';
  const label = MODE_NAMES[mode] || mode;
  const col = mode === 'travel' ? 'blue' : (mode === 'krones_l2' ? 'red' : (mode === 'krones_machine' ? 'green' : 'amber'));
  $('top-mode-pill').textContent = label;
  $('top-mode-pill').className = 'pill clickable ' + col;
  $('kpi-mode').textContent = label;
  $('kpi-mode-tag').textContent = mode === 'travel' ? 'WAN' : 'OT';
  $('kpi-mode-tag').className = 'badge ' + col;
}

function renderTailscaleSummary(ts) {
  const d = ts.data || {};
  const state = d.BackendState || 'Stopped';
  const ip = (d.Self && d.Self.TailscaleIPs && d.Self.TailscaleIPs[0]) || '—';
  const exitIp = (d.ExitNodeStatus && d.ExitNodeStatus.TailscaleIPs && d.ExitNodeStatus.TailscaleIPs[0]) ? d.ExitNodeStatus.TailscaleIPs[0].split('/')[0] : '';
  CURRENT_EXIT = exitIp;

  $('top-ts-pill').textContent = state === 'Running' ? ('TS ' + ip) : ('TS ' + state);
  $('top-ts-pill').className = 'pill clickable ' + (state === 'Running' ? 'green' : 'gray');
  $('kpi-exit').textContent = exitIp ? exitIp : 'Direct Internet';
  $('kpi-exit-tag').textContent = exitIp ? 'Active' : 'Direct';
  $('kpi-exit-tag').className = 'badge ' + (exitIp ? 'green' : 'gray');
  $('quick-exit-btn').textContent = exitIp ? 'Switch to Direct' : 'Route via prox';
}

function renderWifi(rep, ap) {
  $('rep-badge').textContent = rep.connected ? ('Connected: ' + rep.ssid) : 'Disconnected';
  $('rep-badge').className = 'badge ' + (rep.connected ? 'green' : 'gray');
  $('rep-info').textContent = rep.connected
    ? `IP ${rep.ip} • Channel ${rep.channel} • Signal ${rep.signal} dBm`
    : 'Repeater off — POA-WRT has 100% Wi-Fi airtime';

  $('ap-badge').textContent = ap.disabled ? 'Disabled' : 'Active';
  $('ap-badge').className = 'badge ' + (ap.disabled ? 'gray' : 'green');
  if (document.activeElement !== $('ap-ssid')) $('ap-ssid').value = ap.ssid || 'POA-WRT';
  if (document.activeElement !== $('ap-chan')) $('ap-chan').value = ap.channel || 'auto';
  if (document.activeElement !== $('ap-ht')) $('ap-ht').value = ap.htmode || 'HT20';
  $('ap-dis').checked = !!ap.disabled;
}

function renderBlueprintNow() {
  if (!window.PoaTopo) return;
  PoaTopo.renderModeBlueprint($('mode-blueprint-wrap'), {
    mode: SELECTED_MODE,
    ot_ip: $('fm-ip').value.trim(),
    ot_netmask: $('fm-mask').value.trim(),
    ot_gateway: $('fm-gw').value.trim(),
    ot_routes: $('fm-routes').value.trim()
  });
}

function updateOtFormVisibility() {
  const m = SELECTED_MODE;
  $('l2-warn').classList.toggle('hidden', m !== 'krones_l2');
  $('ot-fields').classList.toggle('hidden', m === 'travel' || m === 'krones_l2');
  $('ot-line-fields').classList.toggle('hidden', m !== 'krones_line');
  updateOtPreview();
  renderBlueprintNow();
}

function updateOtPreview() {
  const ip = $('fm-ip').value.trim();
  const parts = ip.split('.');
  if (parts.length === 4) {
    const pfx = parts.slice(0, 3).join('.');
    $('ot-preview-pill').textContent = `PLC ${pfx}.2 • HMI ${pfx}.250`;
  }
}
['fm-ip', 'fm-mask', 'fm-gw', 'fm-routes'].forEach(id => {
  $(id).oninput = () => { updateOtPreview(); renderBlueprintNow(); };
});

function renderKrones(fm) {
  if (!window._fmInit) {
    SELECTED_MODE = fm.mode || 'travel';
    $('fm-ip').value = fm.ot_ip || '192.168.0.240';
    $('fm-mask').value = fm.ot_netmask || '255.255.255.0';
    $('fm-gw').value = fm.ot_gateway || '';
    $('fm-routes').value = fm.ot_routes || '';
    $('fm-arp').checked = fm.arp_check !== false;
    window._fmInit = true;
    updateOtFormVisibility();
  }
  document.querySelectorAll('.mode-card').forEach(c => c.classList.toggle('selected', c.dataset.mode === SELECTED_MODE));

  const profs = fm.profiles || [];
  $('fm-profiles-tbody').innerHTML = profs.map((p, idx) => `
    <tr>
      <td><strong>${esc(p.name)}</strong></td>
      <td><span class="badge blue">${esc(MODE_NAMES[p.mode] || p.mode)}</span> <code style="margin-left:4px;">${esc(p.ot_ip)}</code></td>
      <td style="text-align:right;white-space:nowrap;">
        <button class="btn sm primary" data-prof-apply="${idx}">Apply</button>
        <button class="btn sm danger ghost" data-prof-del="${esc(p.id)}">✕</button>
      </td>
    </tr>
  `).join('') || '<tr><td colspan="3" class="muted">No saved profiles yet</td></tr>';

  $('fm-profiles-tbody').querySelectorAll('[data-prof-apply]').forEach(btn => {
    btn.onclick = () => loadProfile(profs[Number(btn.dataset.profApply)]);
  });
  $('fm-profiles-tbody').querySelectorAll('[data-prof-del]').forEach(btn => {
    btn.onclick = () => delProfile(btn.dataset.profDel);
  });
}

function renderVpn(ts) {
  const d = ts.data || {};
  const prefs = ts.prefs || {};
  const state = d.BackendState || 'Stopped';
  const self = d.Self || {};
  const peers = d.Peer || {};
  const curExit = (d.ExitNodeStatus && d.ExitNodeStatus.TailscaleIPs && d.ExitNodeStatus.TailscaleIPs[0]) ? d.ExitNodeStatus.TailscaleIPs[0].split('/')[0] : '';

  $('ts-badge').textContent = state;
  $('ts-badge').className = 'badge ' + (state === 'Running' ? 'green' : (state === 'NeedsLogin' ? 'amber' : 'red'));
  $('ts-ip').textContent = (self.TailscaleIPs && self.TailscaleIPs[0]) || '—';
  $('ts-host').textContent = self.HostName || 'GL-AR300M';
  $('ts-ver').textContent = ts.version || '—';
  $('ts-exit-cur').textContent = curExit || 'None (Direct)';

  if (!window._tsPrefsInit && Object.keys(prefs).length) {
    $('ts-routes').checked = !!prefs.RouteAll;
    $('ts-ssh').checked = !!prefs.RunSSH;
    $('ts-dns').checked = !!prefs.CorpDNS;
    const adv = prefs.AdvertiseRoutes || [];
    $('ts-adv-exit').checked = adv.includes('0.0.0.0/0') || adv.includes('::/0');
    window._tsPrefsInit = true;
  }

  if (d.AuthURL) {
    $('ts-auth-box').innerHTML = `Auth required: <a href="${esc(d.AuthURL)}" target="_blank">${esc(d.AuthURL)}</a>`;
    $('ts-auth-box').classList.remove('hidden');
  } else {
    $('ts-auth-box').classList.add('hidden');
  }

  const sel = $('ts-exit-sel');
  const prevVal = sel.value || curExit;
  sel.innerHTML = '<option value="">None (Direct Internet)</option>';
  LAST_PEERS = Object.keys(peers).map(k => peers[k]).sort((a, b) => {
    if (a.Online !== b.Online) return a.Online ? -1 : 1;
    return (a.HostName || '').localeCompare(b.HostName || '');
  });

  LAST_PEERS.forEach(p => {
    const ip = (p.TailscaleIPs && p.TailscaleIPs[0]) || '—';
    if (p.ExitNodeOption && ip !== '—') {
      if ((p.HostName || '').toLowerCase() === 'prox') PROX_EXIT_IP = ip;
      const opt = document.createElement('option');
      opt.value = ip;
      opt.textContent = `${p.HostName} (${ip})`;
      if (ip === prevVal) opt.selected = true;
      sel.appendChild(opt);
    }
  });
  renderPeersTable($('peer-filter').value);
}

function renderPeersTable(q = '') {
  const f = q.toLowerCase();
  const rows = LAST_PEERS.filter(p => !f || (p.HostName || '').toLowerCase().includes(f) || ((p.TailscaleIPs && p.TailscaleIPs[0]) || '').includes(f)).map(p => {
    const ip = (p.TailscaleIPs && p.TailscaleIPs[0]) || '—';
    const path = p.Online ? (p.CurAddr ? 'Direct' : (p.Relay ? 'DERP (' + p.Relay + ')' : 'Idle')) : 'Offline';
    return `<tr>
      <td><strong>${esc(p.HostName)}</strong></td>
      <td><code>${esc(ip)}</code></td>
      <td class="muted">${esc(p.OS)}</td>
      <td><span class="badge ${p.Online ? 'green' : 'gray'}">${p.Online ? 'Online' : 'Offline'}</span></td>
      <td class="muted sm">${esc(path)}</td>
      <td>${p.ExitNodeOption ? '<span class="badge blue">Exit</span>' : '—'}</td>
    </tr>`;
  });
  $('ts-peers-tbody').innerHTML = rows.join('') || '<tr><td colspan="6" class="muted">No matching peers</td></tr>';
}
$('peer-filter').oninput = (e) => renderPeersTable(e.target.value);

// Actions
$('refresh-btn').onclick = () => { refreshFast(); refreshSecondary(); toast('Telemetry refreshed'); };

$('quick-exit-btn').onclick = async () => {
  const nextExit = CURRENT_EXIT ? '' : PROX_EXIT_IP;
  toast(nextExit ? ('Routing traffic through Exit Node ' + nextExit + '...') : 'Switching back to Direct Internet...');
  await ubus('luci.tailscale', 'apply', {
    exit_node: nextExit, accept_routes: true, ssh: true, advertise_exit: false, accept_dns: false
  });
  setTimeout(refreshSecondary, 1500);
};

// Wi-Fi Repeater
$('rep-scan-btn').onclick = async () => {
  $('rep-scan-results').innerHTML = '<p class="muted sm">Scanning 2.4 GHz spectrum...</p>';
  try {
    const r = await ubus('luci.repeater', 'scan');
    const raw = (r.results || []).filter(x => x.ssid);
    const best = {};
    raw.forEach(ap => {
      if (!best[ap.ssid] || (ap.signal || -100) > (best[ap.ssid].signal || -100)) {
        best[ap.ssid] = { ...ap, count: (best[ap.ssid]?.count || 0) + 1 };
      } else {
        best[ap.ssid].count++;
      }
    });
    const list = Object.values(best).sort((a, b) => (b.signal || -100) - (a.signal || -100));
    if (!list.length) { $('rep-scan-results').innerHTML = '<p class="muted sm">No networks found. Click Scan again.</p>'; return; }
    $('rep-scan-results').innerHTML = `<table>
      <thead><tr><th>SSID</th><th>Signal</th><th>Ch</th><th>Sec</th><th></th></tr></thead>
      <tbody>${list.map((ap, i) => {
        const open = !(ap.encryption && ap.encryption.enabled);
        return `<tr>
          <td><strong>${esc(ap.ssid)}</strong>${ap.count > 1 ? ` <span class="tag">${ap.count} APs</span>` : ''}</td>
          <td class="mono sm">${wifiBarsSvg(ap.signal)}${ap.signal} dBm</td>
          <td class="mono">${ap.channel}</td>
          <td><span class="badge ${open ? 'amber' : 'gray'}">${open ? 'Open' : 'WPA2'}</span></td>
          <td style="text-align:right;"><button class="btn sm primary" data-pick-idx="${i}">${open ? 'Connect' : 'Select'}</button></td>
        </tr>`;
      }).join('')}</tbody></table>`;
    $('rep-scan-results').querySelectorAll('[data-pick-idx]').forEach(btn => {
      btn.onclick = () => {
        const ap = list[Number(btn.dataset.pickIdx)];
        const open = !(ap.encryption && ap.encryption.enabled);
        pickWifi(ap.ssid, ap.channel, open);
      };
    });
  } catch (e) { toast('Scan error: ' + e.message); }
};

function pickWifi(ssid, ch, isOpen) {
  $('rep-ssid').value = ssid;
  $('rep-chan').value = String(ch || '');
  $('rep-enc').value = isOpen ? 'none' : 'psk2';
  $('rep-pass').value = '';
  if (isOpen) $('rep-conn-btn').click();
  else { toast('Selected "' + ssid + '" — enter password & click Connect'); $('rep-pass').focus(); }
}

$('rep-conn-btn').onclick = async () => {
  const ssid = $('rep-ssid').value.trim();
  if (!ssid) return toast('Enter or select a Wi-Fi network first');
  const r = await ubus('luci.repeater', 'connect', {
    ssid, password: $('rep-pass').value, encryption: $('rep-enc').value,
    channel: $('rep-chan').value.trim(), bssid: $('rep-bssid').value.trim(), macaddr: $('rep-mac').value.trim()
  });
  toast(r.output || 'Connecting...', 5000);
  setTimeout(refreshSecondary, 5500);
};

$('rep-disc-btn').onclick = async () => {
  const r = await ubus('luci.repeater', 'disconnect');
  toast(r.output || 'Repeater disconnected');
  setTimeout(refreshSecondary, 3000);
};

$('ap-save-btn').onclick = async () => {
  const r = await ubus('luci.poaui', 'ap_set', {
    ssid: $('ap-ssid').value.trim(), key: $('ap-key').value,
    channel: $('ap-chan').value, htmode: $('ap-ht').value, disabled: $('ap-dis').checked
  });
  $('ap-key').value = '';
  toast(r.output || 'AP saved');
};

// Krones OT
document.querySelectorAll('.mode-card').forEach(c => {
  c.onclick = () => {
    SELECTED_MODE = c.dataset.mode;
    document.querySelectorAll('.mode-card').forEach(x => x.classList.toggle('selected', x === c));
    updateOtFormVisibility();
  };
});

$('fm-apply-btn').onclick = async () => {
  if (SELECTED_MODE === 'krones_l2') {
    const ok = await showConfirm('Enable L2 PROFINET Bridge?', 'This bridges eth1 directly to LAN/Wi-Fi and disables router DHCP/RA to prevent Rogue DHCP on the production line. Make sure your laptop has a static IP.');
    if (!ok) return;
  }
  toast('Applying ' + (MODE_NAMES[SELECTED_MODE] || SELECTED_MODE) + ' (ARP check)...');
  const r = await ubus('luci.fieldmode', 'apply', {
    mode: SELECTED_MODE, ot_ip: $('fm-ip').value.trim(), ot_netmask: $('fm-mask').value.trim(),
    ot_gateway: $('fm-gw').value.trim(), ot_routes: $('fm-routes').value.trim(), arp_check: $('fm-arp').checked
  });
  toast(r.output || 'Applied', 5000);
  setTimeout(() => { refreshFast(); refreshSecondary(); }, 2000);
};

$('fm-probe-btn').onclick = async () => {
  const out = $('fm-probe-out');
  out.classList.remove('hidden');
  out.innerHTML = '<div class="muted sm">Probing PLC (.2) &amp; HMI VNC (.250)...</div>';
  const r = await ubus('luci.fieldmode', 'probe', { ot_ip: $('fm-ip').value.trim() });
  if (r.error) { out.textContent = r.error; return; }
  const pill = (ok, t) => `<span class="badge ${ok ? 'green' : 'gray'}">${t} ${ok ? 'OK' : '—'}</span>`;
  out.innerHTML = `
    <div class="probe-card">
      <div class="probe-head"><strong>PLC</strong><code>${esc(r.plc_ip)}</code></div>
      <div class="btn-row" style="margin-bottom:8px;">${pill(r.plc_ping,'Ping')} ${pill(r.plc_s7,'S7/102')} ${pill(r.plc_http,'HTTP/80')}</div>
      <a class="btn sm ghost" href="http://${esc(r.plc_ip)}" target="_blank">Open PLC Web ↗</a>
    </div>
    <div class="probe-card">
      <div class="probe-head"><strong>HMI (VNC)</strong><code>${esc(r.hmi_ip)}</code></div>
      <div class="btn-row" style="margin-bottom:8px;">${pill(r.hmi_ping,'Ping')} ${pill(r.hmi_vnc,'VNC/5900')}</div>
      <button class="btn sm ghost" id="copy-vnc-btn">Copy VNC Address</button>
    </div>`;
  const copyBtn = $('copy-vnc-btn');
  if (copyBtn) copyBtn.onclick = () => {
    navigator.clipboard?.writeText(r.hmi_ip + ':5900');
    toast('Copied ' + r.hmi_ip + ':5900');
  };
};

$('fm-scan-btn').onclick = async () => {
  const out = $('fm-scan-out');
  out.classList.remove('hidden');
  out.textContent = 'Checking ARP table & free technician IPs on eth1...';
  const ip = $('fm-ip').value.trim() || '192.168.0.240';
  const sub = ip.split('.').slice(0, 3).join('.');
  const r = await ubus('luci.poaui', 'ot_scan', { subnet: sub });
  const freeList = r.suggested_free || [];
  const free = freeList.map((x, idx) =>
    `<button class="chip" style="color:var(--green);border-color:rgba(16,185,129,0.4);" data-free-ip="${idx}">${esc(x)}</button>`
  ).join('') || '<span class="muted">No cable / none checked</span>';
  const neigh = (r.neighbors || []).map(n => `<code>${esc(n.ip)}</code> <span class="muted sm">(${esc(n.mac)})</span>`).join(', ') || '<span class="muted">None in eth1 ARP cache</span>';
  out.innerHTML = `<div><strong>Suggested Free IPs (${esc(r.prefix)}.x):</strong><div class="chip-row" style="margin-top:6px;">${free}</div></div><div style="margin-top:10px;"><strong>Active eth1 Neighbors:</strong> ${neigh}</div>`;
  out.querySelectorAll('[data-free-ip]').forEach(btn => {
    btn.onclick = () => {
      const chosen = freeList[Number(btn.dataset.freeIp)];
      $('fm-ip').value = chosen;
      updateOtPreview();
      renderBlueprintNow();
      toast('Selected ' + chosen);
    };
  });
};

$('fm-prof-save').onclick = async () => {
  const name = $('fm-prof-name').value.trim();
  if (!name) return toast('Enter a profile name first');
  await ubus('luci.fieldmode', 'save_profile', {
    name, mode: SELECTED_MODE, ot_ip: $('fm-ip').value.trim(), ot_netmask: $('fm-mask').value.trim(),
    ot_gateway: $('fm-gw').value.trim(), ot_routes: $('fm-routes').value.trim()
  });
  $('fm-prof-name').value = '';
  toast('Profile saved');
  refreshSecondary();
};

function loadProfile(p) {
  SELECTED_MODE = p.mode || 'krones_machine';
  $('fm-ip').value = p.ot_ip || '';
  $('fm-mask').value = p.ot_netmask || '255.255.255.0';
  $('fm-gw').value = p.ot_gateway || '';
  $('fm-routes').value = p.ot_routes || '';
  updateOtFormVisibility();
  $('fm-apply-btn').click();
}

async function delProfile(id) {
  const ok = await showConfirm('Delete Profile?', 'Remove this saved Krones profile permanently?');
  if (!ok) return;
  await ubus('luci.fieldmode', 'delete_profile', { id });
  toast('Profile removed');
  refreshSecondary();
}

// VPN
$('ts-apply-btn').onclick = async () => {
  toast('Applying Tailscale settings...');
  const r = await ubus('luci.tailscale', 'apply', {
    exit_node: $('ts-exit-sel').value, accept_routes: $('ts-routes').checked,
    ssh: $('ts-ssh').checked, advertise_exit: $('ts-adv-exit').checked, accept_dns: $('ts-dns').checked
  });
  window._tsPrefsInit = false;
  toast(r.output || 'Tailscale updated');
  setTimeout(refreshSecondary, 1500);
};
$('ts-down-btn').onclick = async () => { await ubus('luci.tailscale', 'action', { cmd: 'down' }); toast('Tailscale disconnected'); setTimeout(refreshSecondary, 1500); };
$('ts-restart-btn').onclick = async () => { await ubus('luci.tailscale', 'action', { cmd: 'restart' }); toast('Restarting tailscaled...'); setTimeout(refreshSecondary, 2500); };

// Tools & Logs
window.presetTool = function(h, p) { $('tool-host').value = h; $('tool-port').value = p; $('tool-run-btn').click(); };

$('tool-run-btn').onclick = async () => {
  const out = $('tool-out');
  out.classList.remove('hidden');
  out.textContent = 'Running diagnostic...';
  const r = await ubus('luci.poaui', 'tool_test', { host: $('tool-host').value.trim(), port: $('tool-port').value.trim() });
  out.textContent = r.output || 'Done';
};

$('logs-refresh-btn').onclick = async () => {
  $('logs-out').textContent = 'Fetching logs...';
  const r = await ubus('luci.poaui', 'logs');
  $('logs-out').textContent = r.output || 'No logs';
};

$('sys-reboot-btn').onclick = async () => {
  const ok = await showConfirm('Reboot GL-AR300M?', 'The router will restart and return online in ~60 seconds.');
  if (!ok) return;
  await ubus('luci.poaui', 'reboot');
  toast('Router is rebooting (~60s)...', 8000);
};

// Auto-resume session
if (SID) {
  ubus('luci.poaui', 'overview').then(showApp).catch(logout);
}
