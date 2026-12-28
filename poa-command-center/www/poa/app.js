'use strict';

// uhttpd cannot send frame headers for static files, so refuse to run inside a frame
if (window.top !== window.self) {
  document.documentElement.textContent = '';
  throw new Error('POA-WRT does not run inside a frame');
}

let SID = sessionStorage.getItem('poa_sid') || '';
let ACTIVE_TAB = 'overview';
let SELECTED_MODE = 'travel';
let ACTIVE_ROUTER_MODE = 'travel';
let DEFAULT_EXIT_IP = '';
let DEFAULT_EXIT_NAME = '';
let CURRENT_EXIT = '';
let FAST_TIMER = null;
let SLOW_TIMER = null;
let LOG_AUTO_TIMER = null;
let LAST_PEERS = [];
let LAST_CLIENTS = [];
let LAST_SCAN_APS = [];
let LAST_BEST_CH = null;
let LAST_LOGS_RAW = '';
let LAST_INSPECT = null;
let ACTIVE_INSP_TAB = 'services';
let ACTIVE_DIAG_MODE = 'ping';
let PEER_ONLINE_ONLY = false;
let CMDK_IDX = 0;
let CMDK_FILTERED = [];
let LAST_AP = {};
let LAST_SMART = { policy: 'suggest', revert_unplug: true, daemon_running: false, state: {} };
let LAST_SEC_TS = 0;
let LAST_STATE_EPOCH = null;
let LAST_STATE = { ov: {}, fm: {}, ts: {}, bw: { rx: 0, tx: 0 } };
let PREV_CPU = null;
let FAST_FAILS = 0;
let REP_SELECTED_SSID = '';
let REP_CONNECT = { active: false, joined: false, targetSsid: '', startedAt: 0, hadReload: false, prevSsid: '', prevConnected: false, timer: null, tickTimer: null, collapseTimer: null };
let SELECTED_PROFILE_ID = '';
let NDC_PARSED = null;
let NDC_SHEET_IDX = 0;
let NDC_TECH_SELECTED = [];
let NDC_TECH_POOL = [];
let NDC_DIR_CATALOG = null;
let NDC_DIR_PROFILE_ID = '';
let NDC_DIR_ROLE = 'all';
let NDC_LAST_LOADED_CAT_ID = '';

// Throughput history (last 24 points = ~72s)
const BW = { prevRx: null, prevTx: null, prevTs: null, rxHist: Array(24).fill(0), txHist: Array(24).fill(0), peak: 0 };

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function toast(msg, type = 'info', ms = 3800) {
  const stack = $('toast-stack');
  const el = document.createElement('div');
  el.className = 'toast-item ' + type;
  el.textContent = msg;
  el.onclick = () => el.remove();
  stack.appendChild(el);
  setTimeout(() => { if (el.parentNode) el.remove(); }, ms);
}

// Promise-safe Confirmation Modal (resolves false on Escape or backdrop click)
let ACTIVE_CONFIRM_DONE = null;
function showConfirm(title, msg, okLabel = 'Confirm', okClass = 'danger') {
  return new Promise(resolve => {
    $('confirm-title').textContent = title;
    $('confirm-msg').textContent = msg;
    const okBtn = $('confirm-ok');
    okBtn.textContent = okLabel;
    okBtn.className = 'btn ' + okClass;
    $('confirm-modal').classList.remove('hidden');
    const done = (ok) => {
      ACTIVE_CONFIRM_DONE = null;
      $('confirm-modal').classList.add('hidden');
      resolve(ok);
    };
    ACTIVE_CONFIRM_DONE = done;
    okBtn.onclick = () => done(true);
    $('confirm-cancel').onclick = () => done(false);
    $('confirm-modal').onclick = (e) => { if (e.target === $('confirm-modal')) done(false); };
  });
}

// Mandatory TURBO RF Consent Modal
let ACTIVE_TURBO_DONE = null;
function showTurboConsentModal(prevCountry, curDistance) {
  return new Promise(resolve => {
    $('turbo-modal-prev').textContent = 'Restores ' + (prevCountry || '00') + ' on disable';
    const distSel = $('turbo-modal-dist');
    if (curDistance && ['0', '300', '1000', '2500', '5000'].includes(String(curDistance))) {
      distSel.value = String(curDistance);
    } else {
      distSel.value = '300';
    }
    const chk = $('turbo-agree-chk');
    const okBtn = $('turbo-confirm-btn');
    chk.checked = false;
    okBtn.disabled = true;
    chk.onchange = () => { okBtn.disabled = !chk.checked; };

    $('turbo-modal').classList.remove('hidden');
    const done = (res) => {
      ACTIVE_TURBO_DONE = null;
      $('turbo-modal').classList.add('hidden');
      resolve(res);
    };
    ACTIVE_TURBO_DONE = done;
    okBtn.onclick = () => {
      if (!chk.checked) return;
      done({ agreed: true, distance: distSel.value });
    };
    $('turbo-cancel-btn').onclick = () => done(null);
    $('turbo-modal').onclick = (e) => { if (e.target === $('turbo-modal')) done(null); };
  });
}

function wifiBarsSvg(dbm) {
  const v = Number(dbm);
  const lvl = isNaN(v) ? 0 : (v >= -58 ? 4 : v >= -68 ? 3 : v >= -78 ? 2 : 1);
  const col = lvl >= 3 ? 'var(--green)' : (lvl === 2 ? 'var(--amber)' : 'var(--red)');
  const bar = (x, h, n) => `<rect x="${x}" y="${14-h}" width="3" height="${h}" rx="1" fill="${n <= lvl ? col : 'rgba(148,163,184,0.25)'}"/>`;
  return `<svg width="16" height="14" viewBox="0 0 16 14" style="vertical-align:-2px;margin-right:5px;">${bar(0,4,1)}${bar(4,7,2)}${bar(8,10,3)}${bar(12,13,4)}</svg>`;
}

function fmtBytes(b) {
  const n = Number(b) || 0;
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

function fmtUptime(s) {
  const sec = Number(s) || 0;
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return (d ? d + 'd ' : '') + h + 'h ' + m + 'm';
}

function validIpv4(ip) {
  const p = String(ip || '').trim().split('.');
  return p.length === 4 && p.every(x => /^\d{1,3}$/.test(x) && Number(x) >= 0 && Number(x) <= 255)
    && !(p.every(x => Number(x) === 0)) && !(p.every(x => Number(x) === 255));
}

function ipv4ToInt(ip) {
  if (!validIpv4(ip)) return null;
  const p = String(ip).trim().split('.').map(Number);
  return ((p[0] * 16777216) + (p[1] * 65536) + (p[2] * 256) + p[3]);
}

function netmaskPrefixLen(mask) {
  const p = String(mask || '').trim().split('.');
  if (p.length !== 4 || !p.every(x => /^\d{1,3}$/.test(x) && Number(x) >= 0 && Number(x) <= 255)) return 0;
  let seenZero = false;
  let ones = 0;
  for (let i = 0; i < 4; i++) {
    const oct = Number(p[i]);
    for (let b = 7; b >= 0; b--) {
      if ((oct >> b) & 1) {
        if (seenZero) return 0;
        ones++;
      } else {
        seenZero = true;
      }
    }
  }
  return (ones >= 1 && ones <= 30) ? ones : 0;
}

function validNetmask(mask) {
  return netmaskPrefixLen(mask) >= 1;
}

function validHostInSubnet(ip, mask) {
  const a = ipv4ToInt(ip);
  const p = netmaskPrefixLen(mask);
  if (a === null || p < 1) return false;
  const block = Math.pow(2, 32 - p);
  const host = a % block;
  return host > 0 && host < (block - 1);
}

function sameSubnet(ip1, ip2, mask) {
  const a1 = ipv4ToInt(ip1);
  const a2 = ipv4ToInt(ip2);
  const p = netmaskPrefixLen(mask);
  if (a1 === null || a2 === null || p < 1) return false;
  const block = Math.pow(2, 32 - p);
  return Math.floor(a1 / block) === Math.floor(a2 / block);
}

function validCidr(cidr) {
  const parts = String(cidr || '').trim().split('/');
  if (parts.length !== 2 || !/^\d{1,2}$/.test(parts[1])) return false;
  const pfx = Number(parts[1]);
  if (pfx < 1 || pfx > 32) return false;
  const o = parts[0].split('.');
  return o.length === 4 && o.every(x => /^\d{1,3}$/.test(x) && Number(x) >= 0 && Number(x) <= 255);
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
  if (!res.ok) throw new Error('HTTP ' + res.status);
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

async function ubusPollJob(obj, method, params = {}, onPending = null) {
  let r = await ubus(obj, method, params);
  if (!r || !r.pending || !r.job_id) return r;
  const jobId = r.job_id;
  if (onPending) onPending(r);
  const deadline = Date.now() + 55000;
  while (Date.now() < deadline) {
    await new Promise(res => setTimeout(res, 1000));
    const st = await ubus(obj, 'job_status', { job_id: jobId });
    if (!st || st.status === 'not_found') break;
    if (st.status === 'done' && st.result) return st.result;
    if (st.status === 'error') {
      return { rc: 1, output: st.error || 'Background job failed', error: st.error || 'Background job failed' };
    }
  }
  return r;
}

// Theme
document.documentElement.setAttribute('data-theme', localStorage.getItem('poa_theme') || 'dark');
function toggleTheme() {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('poa_theme', next);
}
$('theme-toggle').onclick = toggleTheme;
$('mob-theme-btn').onclick = toggleTheme;

// Password eye toggles
function wireEye(btnId, inpId) {
  const btn = $(btnId), inp = $(inpId);
  if (btn && inp) btn.onclick = () => { inp.type = inp.type === 'password' ? 'text' : 'password'; };
}
function setBanner(id, msg, type = 'info') {
  const el = $(id);
  if (!el) return;
  el.textContent = msg;
  el.className = 'action-banner ' + type;
}

function hideBanner(id) {
  const el = $(id);
  if (el) el.classList.add('hidden');
}

async function withBusy(btn, busyLabel, fn) {
  if (!btn || btn.disabled) return;
  const origHtml = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('is-busy');
  btn.innerHTML = `<span class="btn-spinner"></span><span>${esc(busyLabel)}</span>`;
  try {
    return await fn();
  } finally {
    btn.classList.remove('is-busy');
    btn.innerHTML = origHtml;
    btn.disabled = false;
  }
}

function setLinkHealth(ok) {
  const pill = $('top-conn-pill');
  const dot = $('live-dot');
  const mobDot = document.querySelector('#mobile-topbar .pulse-dot');
  if (ok) {
    FAST_FAILS = 0;
    if (pill) pill.classList.add('hidden');
    if (dot) dot.classList.remove('amber');
    if (mobDot) mobDot.classList.remove('amber');
  } else {
    FAST_FAILS++;
    if (FAST_FAILS >= 2) {
      if (pill) {
        pill.textContent = 'Reconnecting...';
        pill.classList.remove('hidden');
      }
      if (dot) dot.classList.add('amber');
      if (mobDot) mobDot.classList.add('amber');
    }
  }
}

wireEye('login-pass-eye', 'login-pass');
wireEye('ap-key-eye', 'ap-key');
wireEye('rep-pass-eye', 'rep-pass');

// Navigation
const TITLES = {
  overview: ['Home', ''],
  wifi: ['Wi-Fi & Turbo RF', 'Regulatory unlock, 2.4 GHz spectrum analyzer, Repeater & AP'],
  krones: ['Krones OT Workbench', 'Industrial safe modes, ARP guard & PLC/HMI diagnostics'],
  vpn: ['VPN & Tailscale', 'Tailnet mesh, Exit Node switcher & Kernel WireGuard'],
  system: ['Tools & System', 'Diagnostics, logs, updates, network map & router health']
};

window.switchTab = function(tab) {
  ACTIVE_TAB = tab;
  document.querySelectorAll('.nav-item').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tab);
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tab));
  document.querySelector('.main').classList.toggle('at-home', tab === 'overview');
  $('page-title').textContent = TITLES[tab][0];
  $('page-sub').textContent = TITLES[tab][1];
  if (Date.now() - LAST_SEC_TS > 5000) refreshSecondary();
  if (tab === 'krones') renderBlueprintNow();
  if (tab === 'system' && !LAST_INSPECT) refreshInspector();
};

document.querySelectorAll('.nav-item').forEach(b => b.onclick = () => switchTab(b.dataset.tab));

function showTool(id) {
  switchTab('system');
  $(id).scrollIntoView({ block: 'start' });
}

// Command Palette (Ctrl+K / Cmd+K) with full keyboard navigation
const CMD_ACTIONS = [
  { name: 'Go to Home', hint: 'Tab', run: () => switchTab('overview') },
  { name: 'Go to Wi-Fi & Turbo RF', hint: 'Tab', run: () => switchTab('wifi') },
  { name: 'Go to Krones OT Workbench', hint: 'Tab', run: () => switchTab('krones') },
  { name: 'Go to VPN & Tailscale', hint: 'Tab', run: () => switchTab('vpn') },
  { name: 'Go to Field Tools & Logs', hint: 'Tab', run: () => switchTab('system') },
  { name: 'Toggle TURBO RF Max-Range Mode', hint: 'RF', run: () => { switchTab('wifi'); $('wifi-turbo-btn').click(); } },
  { name: 'Smart Auto-Detect eth1 Network', hint: 'Smart', run: () => { switchTab('krones'); $('smart-detect-btn').click(); } },
  { name: 'Scan Nearby Wi-Fi & 2.4 GHz Spectrum', hint: 'Wi-Fi', run: () => { switchTab('wifi'); $('rep-scan-btn').click(); } },
  { name: 'Toggle Tailscale Exit Node (Direct ↔ Exit)', hint: 'VPN', run: () => $('quick-exit-btn').click() },
  { name: 'Probe Krones PLC (.2) & HMI VNC (.250)', hint: 'Krones', run: () => { switchTab('krones'); $('fm-probe-btn').click(); } },
  { name: 'Find Free Technician IPs (ARP)', hint: 'Krones', run: () => { switchTab('krones'); $('fm-scan-btn').click(); } },
  { name: 'Show Map, Router Health & Traffic', hint: 'Tools', run: () => showTool('tools-live') },
  { name: 'Show Connected Clients', hint: 'Tools', run: () => showTool('clients-card') },
  { name: 'Check for Updates', hint: 'System', run: () => { switchTab('system'); $('upd-check-btn').click(); } },
  { name: 'Download Support Report', hint: 'System', run: () => { switchTab('system'); $('rpt-btn').click(); } },
  { name: 'Inspect Live Routes & Services', hint: 'Tools', run: () => { switchTab('system'); refreshInspector(); } },
  { name: 'Switch Dark / Light Theme', hint: 'UI', run: toggleTheme },
  { name: 'Open Classic OpenWrt LuCI (Advanced)', hint: 'External', run: () => window.open('/cgi-bin/luci/', '_blank') },
  { name: 'Reboot Router', hint: 'Power', run: () => $('sys-reboot-btn').click() }
];

function openCmdk() {
  $('cmdk-modal').classList.remove('hidden');
  $('cmdk-input').value = '';
  CMDK_IDX = 0;
  renderCmdk('');
  $('cmdk-input').focus();
}
function closeCmdk() { $('cmdk-modal').classList.add('hidden'); }
function renderCmdk(q) {
  const f = q.toLowerCase();
  CMDK_FILTERED = CMD_ACTIONS.filter(a => a.name.toLowerCase().includes(f) || a.hint.toLowerCase().includes(f));
  if (CMDK_IDX >= CMDK_FILTERED.length) CMDK_IDX = 0;
  $('cmdk-list').innerHTML = CMDK_FILTERED.map((a, i) =>
    `<button class="cmdk-item${i === CMDK_IDX ? ' kb-active' : ''}" data-idx="${i}"><span>${esc(a.name)}</span><span class="badge gray">${esc(a.hint)}</span></button>`
  ).join('') || '<div class="muted sm" style="padding:12px;">No matching actions</div>';
  $('cmdk-list').querySelectorAll('.cmdk-item').forEach(btn => {
    btn.onclick = () => { closeCmdk(); CMDK_FILTERED[Number(btn.dataset.idx)].run(); };
  });
}
$('cmdk-trigger').onclick = openCmdk;
$('mob-cmdk-btn').onclick = openCmdk;
$('cmdk-input').oninput = (e) => { CMDK_IDX = 0; renderCmdk(e.target.value); };
$('cmdk-input').onkeydown = (e) => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (CMDK_FILTERED.length) { CMDK_IDX = (CMDK_IDX + 1) % CMDK_FILTERED.length; renderCmdk($('cmdk-input').value); }
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (CMDK_FILTERED.length) { CMDK_IDX = (CMDK_IDX - 1 + CMDK_FILTERED.length) % CMDK_FILTERED.length; renderCmdk($('cmdk-input').value); }
  } else if (e.key === 'Enter' && CMDK_FILTERED[CMDK_IDX]) {
    e.preventDefault();
    closeCmdk();
    CMDK_FILTERED[CMDK_IDX].run();
  }
};
$('cmdk-modal').onclick = (e) => { if (e.target === $('cmdk-modal')) closeCmdk(); };
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openCmdk(); }
  if (e.key === 'Escape') {
    closeCmdk();
    if (ACTIVE_CONFIRM_DONE) ACTIVE_CONFIRM_DONE(false);
    else if (!$('line-modal').classList.contains('hidden')) closeLineModal();
    if (ACTIVE_TURBO_DONE) ACTIVE_TURBO_DONE(null);
  }
});

// Auth & Smart Low-CPU Polling (never saturates uhttpd max_requests=3 on MIPS)
let FAST_IN_FLIGHT = false;
let SEC_IN_FLIGHT = false;

function showApp() {
  $('login-screen').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
  refreshFast().then(() => refreshSecondary());
  clearInterval(FAST_TIMER);
  clearInterval(SLOW_TIMER);
  FAST_TIMER = setInterval(() => { if (!document.hidden) refreshFast(); }, 5000);
  SLOW_TIMER = setInterval(() => { if (!document.hidden) refreshSecondary(); }, 30000);
}

function logout() {
  SID = '';
  LAST_STATE_EPOCH = null;
  window._fmInit = false;
  window._lastActiveMode = '';
  window._tsPrefsInit = false;
  sessionStorage.removeItem('poa_sid');
  clearInterval(FAST_TIMER);
  clearInterval(SLOW_TIMER);
  clearInterval(LOG_AUTO_TIMER);
  stopRepeaterMonitor();
  HOME_NET = null;
  HOME_PICK = HOME_ASK = false;
  setLinkHealth(true);
  LOG_AUTO_TIMER = null;
  $('app-shell').classList.add('hidden');
  $('login-screen').classList.remove('hidden');
}
$('logout-btn').onclick = logout;
$('mob-logout-btn').onclick = logout;

$('login-form').onsubmit = async (e) => {
  e.preventDefault();
  $('login-err').textContent = '';
  const user = $('login-user').value.trim();
  const pass = $('login-pass').value;
  if (!user || !pass) {
    $('login-err').textContent = 'Please enter both username and password.';
    return;
  }
  $('login-btn').disabled = true;
  $('login-btn').textContent = 'Signing in...';
  try {
    const r = await ubus('session', 'login', { username: user, password: pass });
    if (!r.ubus_rpc_session) throw new Error('Invalid');
    SID = r.ubus_rpc_session;
    sessionStorage.setItem('poa_sid', SID);
    $('login-pass').value = '';
    showApp();
  } catch (err) {
    $('login-err').textContent = 'Invalid credentials — please check your password.';
  } finally {
    $('login-btn').disabled = false;
    $('login-btn').textContent = 'Sign In to Router';
  }
};

// Fast 4s poll with in-flight guard
async function refreshFast() {
  if (FAST_IN_FLIGHT) return;
  FAST_IN_FLIGHT = true;
  try {
    const ov = await ubus('luci.poaui', 'overview');
    setLinkHealth(true);
    LAST_STATE.ov = ov;
    renderOverviewMetrics(ov);
    renderHome();
    updateBwChart(ov);
    if (window.PoaTopo) PoaTopo.renderLiveTopology($('unifi-topo-wrap'), LAST_STATE);
    if (ov.state_epoch != null) {
      if (LAST_STATE_EPOCH !== null && ov.state_epoch !== LAST_STATE_EPOCH && !SEC_IN_FLIGHT) {
        refreshSecondary();
      }
      LAST_STATE_EPOCH = ov.state_epoch;
    }
  } catch (e) {
    setLinkHealth(false);
    console.warn('fast poll:', e.message);
  }
  finally { FAST_IN_FLIGHT = false; }
}

// Secondary poll (sequential to stay gentle on uhttpd max_requests=3!)
async function refreshSecondary() {
  if (SEC_IN_FLIGHT) return;
  SEC_IN_FLIGHT = true;
  try {
    const fm = await ubus('luci.fieldmode', 'status');
    LAST_STATE.fm = fm;
    renderModeBadges(fm);
    renderKrones(fm);

    const ts = await ubus('luci.tailscale', 'status');
    LAST_STATE.ts = ts;
    renderTailscaleSummary(ts);
    renderVpn(ts);

    const rep = await ubus('luci.repeater', 'status');
    LAST_STATE.rep = rep;
    const ap = await ubus('luci.poaui', 'ap_get');
    LAST_AP = ap;
    renderWifi(rep, ap);
    renderSavedNets(rep);
    renderHome();

    const sm = await ubus('luci.poaui', 'smart_status');
    LAST_SMART = sm;
    renderSmartMode(sm);
    LAST_SEC_TS = Date.now();

    if (window.PoaTopo) PoaTopo.renderLiveTopology($('unifi-topo-wrap'), LAST_STATE);
  } catch (e) { console.warn('secondary poll:', e.message); }
  finally { SEC_IN_FLIGHT = false; }
}

const MODE_NAMES = {
  travel: 'Travel Mode',
  krones_line: 'Krones Line',
  krones_machine: 'Krones Machine',
  krones_l2: 'L2 PROFINET'
};

function computeCpuPct(ticksStr) {
  const parts = String(ticksStr || '').trim().split(/\s+/).map(Number);
  if (parts.length < 4 || parts.some(isNaN)) return null;
  const idle = parts[3] + (parts[4] || 0);
  const total = parts.reduce((a, b) => a + b, 0);
  let pct = null;
  if (PREV_CPU && total > PREV_CPU.total) {
    const dTot = total - PREV_CPU.total;
    const dIdle = idle - PREV_CPU.idle;
    pct = Math.max(0, Math.min(100, Math.round(((dTot - dIdle) / dTot) * 100)));
  }
  PREV_CPU = { total, idle };
  return pct;
}

function renderOverviewMetrics(ov) {
  if (ov.hw_model) {
    $('side-model').textContent = ov.hw_model.replace(/^GL\.iNet\s*/i, '');
    $('sys-model').textContent = ov.hw_model;
  }
  if (ov.fw_version) $('sys-fw-badge').textContent = 'OpenWrt ' + ov.fw_version;
  if (ov.poa_version) {
    $('side-ver').textContent = 'v' + ov.poa_version;
    if (!LAST_UPDATE) $('upd-badge').textContent = 'v' + ov.poa_version;
  }
  $('sys-kernel').textContent = (ov.kernel || '—') + ' • ' + (ov.tcp_cc || 'bbr').toUpperCase();
  $('topo-bbr').textContent = (ov.tcp_cc || 'bbr').toUpperCase();

  $('topo-guard').textContent = ov.guard_running ? 'ar300m-guard' : 'guard off';
  $('topo-guard').className = 'badge ' + (ov.guard_running ? 'green' : 'gray');

  const ledPat = ov.led_pattern || '';
  const ledMap = {
    ts_up:          ['LED: Solid Green (Tailscale UP)', 'green'],
    inet_up:        ['LED: Pulse (Internet UP)', 'blue'],
    no_inet:        ['LED: Slow Blink (No Internet)', 'amber'],
    captive_portal: ['LED: 2Hz Blink (Captive Portal)', 'amber'],
    ot_l3:          ['LED: Heartbeat (OT L3 Mode)', 'green'],
    ot_l2:          ['LED: Long Pulse (OT L2 Bridge)', 'red'],
    conflict:       ['LED: Alert 5Hz (Conflict / Error)', 'red'],
    switching:      ['LED: Fast Strobe (Switching)', 'amber'],
    off:            ['LED: Off', 'gray']
  };
  if (ledPat && ledMap[ledPat]) {
    $('topo-led').textContent = ledMap[ledPat][0];
    $('topo-led').className = 'badge ' + ledMap[ledPat][1];
  } else {
    const led = ov.led_mode || 'none:1';
    const ledTxt = led.startsWith('none:1') ? 'LED: Solid Green' : (led.startsWith('timer') ? 'LED: Blinking' : 'LED: Off');
    $('topo-led').textContent = ledTxt;
    $('topo-led').className = 'badge ' + (led.startsWith('none:1') ? 'green' : 'amber');
  }

  // Turbo global indicators
  const isTurbo = !!ov.wifi_turbo;
  $('top-turbo-pill').classList.toggle('hidden', !isTurbo);
  $('nav-turbo-dot').classList.toggle('hidden', !isTurbo);
  $('kpi-rf-card').classList.toggle('turbo-kpi', isTurbo);
  $('kpi-rf-badge').textContent = isTurbo ? '⚡ PA TURBO' : (ov.wifi_country || '00');
  $('kpi-rf-badge').className = 'badge mono ' + (isTurbo ? 'turbo' : 'green');
  $('kpi-rf-val').textContent = (ov.wifi_txpower || '—') + ' dBm' + (ov.wifi_txpower_mw && ov.wifi_txpower_mw !== '—' ? ` (${ov.wifi_txpower_mw} mW)` : '');
  $('kpi-rf-sub').textContent = `Ch ${ov.wifi_channel || '?'} • ${ov.wifi_htmode || 'HT20'}${ov.wifi_distance > 0 ? ' • ' + ov.wifi_distance + 'm' : ''}`;
  $('side-rf').textContent = (isTurbo ? '⚡ ' : '') + (ov.wifi_txpower || '—') + ' dBm';

  // CPU %
  const cpuPct = computeCpuPct(ov.cpu_ticks);
  const load1 = String(ov.load || '0').split(' ')[0];
  $('kpi-load').textContent = 'Load ' + load1;
  if (cpuPct !== null) {
    $('kpi-cpu').textContent = cpuPct + '%';
    $('side-cpu').textContent = cpuPct + '%';
    $('bar-cpu').style.width = cpuPct + '%';
    $('bar-cpu').className = 'bar-fill ' + (cpuPct > 80 ? 'red' : (cpuPct > 55 ? 'amber' : 'cyan'));
  } else {
    $('kpi-cpu').textContent = load1 + ' load';
  }

  // RAM & ZRAM
  const ramTot = ov.mem_total_kb || 1;
  const ramAvail = ov.mem_avail_kb || 0;
  const ramPct = Math.round(((ramTot - ramAvail) / ramTot) * 100);
  $('kpi-ram').textContent = Math.round(ramAvail / 1024) + ' MB free';
  $('kpi-ram-pct').textContent = ramPct + '% used';
  $('side-ram').textContent = ramPct + '%';
  $('bar-ram').style.width = ramPct + '%';
  $('bar-ram').className = 'bar-fill ' + (ramPct > 85 ? 'red' : (ramPct > 70 ? 'amber' : 'blue'));

  const swTot = Math.round((ov.swap_total_kb || 0) / 1024);
  const swUsed = Math.round(((ov.swap_total_kb || 0) - (ov.swap_free_kb || 0)) / 1024);
  $('sys-zram').textContent = swTot ? `${swUsed} / ${swTot} MB ZRAM` : 'Disabled';

  // Flash & Physical Ports
  const flTot = ov.ov_total_kb || 1;
  const flUsed = ov.ov_used_kb || 0;
  const flPct = Math.round((flUsed / flTot) * 100);
  $('kpi-flash').textContent = ((ov.ov_avail_kb || 0) / 1024).toFixed(1) + ' MB free';
  $('kpi-flash-pct').textContent = flPct + '% used';
  $('kpi-ports').textContent = `LAN ${ov.lan_link_speed || '—'} • WAN ${ov.wan_link_speed || '—'}`;
  $('bar-flash').style.width = flPct + '%';

  $('ov-uptime').textContent = 'Uptime ' + fmtUptime(ov.uptime_sec || 0) + ' • Load ' + (ov.load || '—');
  const wgs = ov.wg_status || {};
  const wgIfs = wgs.interfaces || [];
  const wgNames = (ov.wg_ifaces || '').trim() || wgIfs.map(i => i.name).join(' ') || 'none';
  $('wg-list').textContent = wgNames;
  $('wg-zone').textContent = wgs.zone_ready ? `Ready (MSS ${wgs.mss_clamp || 1380})` : 'Zone missing';
  let firstPeer = null;
  let totalWgRx = 0, totalWgTx = 0;
  wgIfs.forEach(ifc => {
    totalWgRx += Number(ifc.rx_bytes || 0);
    totalWgTx += Number(ifc.tx_bytes || 0);
    (ifc.peers || []).forEach(p => { if (!firstPeer || p.connected) firstPeer = p; });
  });
  if (wgs.connected) {
    $('wg-badge').textContent = 'Connected';
    $('wg-badge').className = 'badge green';
  } else if ((wgs.configured_count || 0) > 0) {
    $('wg-badge').textContent = 'Configured';
    $('wg-badge').className = 'badge amber';
  } else {
    $('wg-badge').textContent = 'Standby';
    $('wg-badge').className = 'badge blue';
  }
  $('wg-peer').textContent = firstPeer
    ? `${firstPeer.endpoint || 'listening'} (${firstPeer.allowed_ips || '—'})`
    : 'Not configured';
  $('wg-hs').textContent = firstPeer
    ? ((firstPeer.handshake_age_sec >= 0 ? `${firstPeer.handshake_age_sec}s ago` : 'No handshake') + ` • ↓${fmtBytes(totalWgRx)} ↑${fmtBytes(totalWgTx)}`)
    : '—';
  $('vpn-ts-bytes').textContent = `↓ ${fmtBytes(ov.ts_rx_bytes)} / ↑ ${fmtBytes(ov.ts_tx_bytes)}`;

  const sd = ov.split_dns;
  if (sd) {
    const sdActive = !!sd.active;
    const sdBadge = $('sdns-badge');
    if (sdActive) {
      sdBadge.textContent = `Active (${sd.rules_count || 0} rules)`;
      sdBadge.className = 'badge green';
    } else if (!sd.enabled) {
      sdBadge.textContent = 'Disabled';
      sdBadge.className = 'badge gray';
    } else {
      sdBadge.textContent = 'Paused (' + (sd.reason || 'idle') + ')';
      sdBadge.className = 'badge amber';
    }
    const activeSummary = (sd.sites || []).map(x => `${x.domain} -> ${x.server}`);
    if (sd.ts_domain && sd.ts_dns) activeSummary.push(`${sd.ts_domain} -> ${sd.ts_dns}`);
    $('sdns-summary').textContent = activeSummary.length ? activeSummary.join(' • ') : 'No forwarding rules configured';
    if (!window._sdnsInit) {
      $('sdns-enabled').checked = sd.enabled !== false;
      renderDnsSites(sd.sites || []);
      $('sdns-ts-domain').value = sd.ts_domain || '';
      $('sdns-ts-dns').value = sd.ts_dns || '';
      window._sdnsInit = true;
    }
  }

  // Update topbar Smart pill & the suggestion on Home
  const sp = ov.smart_policy || 'suggest';
  const spLabel = ov.smart_needs_action ? 'Smart Suggestion' : ('Smart: ' + (sp === 'auto' ? 'Auto' : (sp === 'suggest' ? 'Suggest' : 'Off')));
  $('top-smart-pill').textContent = spLabel;
  $('top-smart-pill').className = 'pill clickable ' + (ov.smart_needs_action ? 'amber' : (sp === 'auto' ? 'cyan' : (sp === 'suggest' ? 'blue' : 'gray')));
  const otErr = ACTIVE_ROUTER_MODE !== 'travel' ? (ov.last_error || '') : '';
  $('ot-alert').classList.toggle('hidden', !otErr);
  if ($('ot-alert-msg').textContent !== otErr) $('ot-alert-msg').textContent = otErr;
  const lg = ov.lan_guard || {};
  const lanErr = lg.state === 'isolated' ? `Unplug the cable from the LAN port: it looks like a production line (${lg.reason}). The line belongs in the WAN port. The LAN port works again after you unplug it.` : '';
  $('lan-alert').classList.toggle('hidden', !lanErr);
  if ($('lan-alert-msg').textContent !== lanErr) $('lan-alert-msg').textContent = lanErr;
  $('line-disconnect-btn').classList.toggle('hidden', ACTIVE_ROUTER_MODE === 'travel');

  const ban = $('smart-banner');
  if (ov.smart_needs_action && ov.smart_recommended) {
    $('smart-banner-title').textContent = 'Switch to ' + (MODE_NAMES[ov.smart_recommended] || ov.smart_recommended);
    $('smart-banner-evid').textContent = ov.smart_evidence || '';
    ban.classList.remove('hidden');
  } else {
    ban.classList.add('hidden');
  }

  LAST_CLIENTS = ov.clients || [];
  $('clients-count').textContent = String(LAST_CLIENTS.length);
  renderClientsTable($('client-filter').value);
}

function renderClientsTable(q = '') {
  const f = q.toLowerCase();
  const list = LAST_CLIENTS.filter(c =>
    !f || (c.host || '').toLowerCase().includes(f) || (c.ip || '').includes(f) || (c.mac || '').toLowerCase().includes(f)
  );
  $('clients-tbody').innerHTML = list.length
    ? list.map(c => {
        const isWifi = c.conn === 'wifi';
        const link = isWifi
          ? `${wifiBarsSvg(c.signal)}<span class="mono sm">${esc(c.signal)} dBm${c.rate ? ' · ' + Math.round(Number(c.rate)) + 'M' : ''}</span>`
          : `<span class="badge ${c.state === 'active' ? 'blue' : 'gray'}">Wired ${c.state === 'active' ? 'Active' : 'Idle'}</span>`;
        const traffic = isWifi && (Number(c.rx_bytes) > 0 || Number(c.tx_bytes) > 0)
          ? `<div class="mono sm">↓${fmtBytes(c.tx_bytes)}</div><div class="mono sm">↑${fmtBytes(c.rx_bytes)}</div><div class="muted" style="font-size:10.5px;">${fmtUptime(c.connected_sec)}</div>`
          : `<span class="muted sm">—</span>`;
        return `<tr>
          <td><strong>${esc(c.host)}</strong><div class="muted mono" style="font-size:10.5px;">${esc(c.mac)}</div></td>
          <td><code>${esc(c.ip)}</code></td>
          <td>${link}</td>
          <td>${traffic}</td>
        </tr>`;
      }).join('')
    : '<tr><td colspan="4" class="muted">No matching active LAN/Wi-Fi devices</td></tr>';
}
$('client-filter').oninput = (e) => renderClientsTable(e.target.value);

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
  const dev = ov.traffic_dev || 'eth1';
  if (BW.prevDev === dev && BW.prevTs !== null && now > BW.prevTs && rx >= BW.prevRx && tx >= BW.prevTx) {
    const dt = (now - BW.prevTs) / 1000;
    if (dt >= 0.5) {
      rxMbps = Math.min(300, ((rx - BW.prevRx) * 8) / (dt * 1e6));
      txMbps = Math.min(300, ((tx - BW.prevTx) * 8) / (dt * 1e6));
    }
  }
  BW.prevDev = dev; BW.prevRx = rx; BW.prevTx = tx; BW.prevTs = now;
  LAST_STATE.bw = { rx: rxMbps, tx: txMbps };
  BW.rxHist.push(rxMbps); BW.rxHist.shift();
  BW.txHist.push(txMbps); BW.txHist.shift();
  BW.peak = Math.max(BW.peak, rxMbps, txMbps);

  $('tr-rx').textContent = rxMbps.toFixed(2);
  $('tr-tx').textContent = txMbps.toFixed(2);
  $('tr-peak-badge').textContent = 'Peak ' + BW.peak.toFixed(1) + 'M';

  const maxVal = Math.max(1, ...BW.rxHist, ...BW.txHist) * 1.15;
  $('chart-y-max').textContent = maxVal >= 10 ? Math.round(maxVal) + 'M' : maxVal.toFixed(1) + 'M';
  $('chart-y-mid').textContent = (maxVal / 2) >= 10 ? Math.round(maxVal / 2) + 'M' : (maxVal / 2).toFixed(1) + 'M';

  const x0 = 36, xW = 382;
  const toPath = (arr) => arr.map((v, i) => {
    const x = x0 + (i / (arr.length - 1)) * xW;
    const y = 96 - (v / maxVal) * 80;
    return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');

  const pRx = toPath(BW.rxHist);
  const pTx = toPath(BW.txHist);
  $('path-rx').setAttribute('d', pRx);
  $('path-tx').setAttribute('d', pTx);
  $('path-rx-area').setAttribute('d', pRx + ` L${x0 + xW},96 L${x0},96 Z`);
  $('path-tx-area').setAttribute('d', pTx + ` L${x0 + xW},96 L${x0},96 Z`);
}

function renderModeBadges(fm) {
  const mode = fm.mode || 'travel';
  ACTIVE_ROUTER_MODE = mode;
  const label = MODE_NAMES[mode] || mode;
  const col = mode === 'travel' ? 'blue' : (mode === 'krones_l2' ? 'red' : (mode === 'krones_machine' ? 'green' : 'amber'));
  $('top-mode-pill').textContent = label;
  $('top-mode-pill').className = 'pill clickable ' + col;
  $('kpi-mode').textContent = label;
  $('kpi-mode-tag').textContent = mode === 'travel' ? 'WAN' : 'OT';
  $('kpi-mode-tag').className = 'badge ' + col;
}

function updateQuickExitBtn() {
  const btn = $('quick-exit-btn');
  if (!btn) return;
  if (CURRENT_EXIT) {
    btn.disabled = false;
    btn.textContent = 'Switch to Direct';
  } else if (DEFAULT_EXIT_IP) {
    btn.disabled = false;
    btn.textContent = 'Route via ' + (DEFAULT_EXIT_NAME || DEFAULT_EXIT_IP);
  } else {
    btn.disabled = true;
    btn.textContent = 'No Exit Node Available';
  }
}

function renderTailscaleSummary(ts) {
  const d = ts.data || {};
  const state = d.BackendState || 'Stopped';
  const ip = (d.Self && d.Self.TailscaleIPs && d.Self.TailscaleIPs[0]) || '—';
  const exitIp = (d.ExitNodeStatus && d.ExitNodeStatus.TailscaleIPs && d.ExitNodeStatus.TailscaleIPs[0]) ? d.ExitNodeStatus.TailscaleIPs[0].split('/')[0] : '';
  CURRENT_EXIT = exitIp;

  let exitName = exitIp;
  if (exitIp && d.Peer) {
    Object.values(d.Peer).forEach(p => {
      if (p.TailscaleIPs && p.TailscaleIPs[0] === exitIp && p.HostName) exitName = p.HostName;
    });
  }

  $('top-ts-pill').textContent = state === 'Running' ? ('TS ' + ip) : ('TS ' + state);
  $('top-ts-pill').className = 'pill clickable ' + (state === 'Running' ? 'green' : 'gray');
  $('kpi-exit').textContent = exitIp ? exitName : 'Direct Internet';
  $('kpi-exit-tag').textContent = exitIp ? 'Active' : 'Direct';
  $('kpi-exit-tag').className = 'badge ' + (exitIp ? 'green' : 'gray');
  updateQuickExitBtn();
}

function stopRepeaterMonitor() {
  clearTimeout(REP_CONNECT.timer);
  clearInterval(REP_CONNECT.tickTimer);
  clearTimeout(REP_CONNECT.collapseTimer);
  REP_CONNECT.timer = null;
  REP_CONNECT.tickTimer = null;
  REP_CONNECT.collapseTimer = null;
  REP_CONNECT.active = false;
  homeJoin(null);
}

function setRepeaterStepUI(opts) {
  const box = $('rep-progress-box');
  if (!box) return;
  box.classList.remove('hidden', 'is-error', 'is-warn', 'is-done');
  if (opts.boxClass) box.classList.add(opts.boxClass);
  $('rep-prog-spinner').classList.toggle('hidden', !opts.spin);
  $('rep-prog-title').textContent = opts.title || 'Connecting...';
  $('rep-prog-wpa').textContent = opts.wpa || '—';
  $('rep-prog-wpa').className = 'badge mono ' + (opts.wpaClass || 'gray');
  $('rep-prog-timer').textContent = opts.elapsed != null ? (opts.elapsed + 's') : '';
  $('rep-prog-msg').textContent = opts.msg || '';
  const evEl = $('rep-prog-event');
  if (opts.eventText) {
    evEl.textContent = opts.eventText;
    evEl.classList.remove('hidden');
  } else {
    evEl.classList.add('hidden');
  }
  const actEl = $('rep-prog-actions');
  actEl.classList.toggle('hidden', !opts.showActions);
  if (opts.showActions) {
    $('rep-act-edit').classList.toggle('hidden', opts.hideEdit === true);
  }
  const activeStep = opts.activeStep || 0;
  const errStep = opts.errStep || 0;
  const doneUpTo = opts.doneUpTo || 0;
  box.querySelectorAll('.rep-step').forEach(el => {
    const n = Number(el.dataset.step);
    el.classList.remove('pending', 'active', 'done', 'error');
    const dot = el.querySelector('.step-dot');
    if (errStep === n) {
      el.classList.add('error');
      dot.textContent = '!';
    } else if (doneUpTo >= n) {
      el.classList.add('done');
      dot.textContent = '✓';
    } else if (activeStep === n) {
      el.classList.add('active');
      dot.textContent = String(n);
    } else {
      el.classList.add('pending');
      dot.textContent = String(n);
    }
  });
}

function renderWifi(rep, ap) {
  const connected = !!rep.connected;
  const showLiveConnected = connected && !(REP_CONNECT.active && rep.ssid !== REP_CONNECT.targetSsid);

  if (showLiveConnected) {
    $('rep-badge').textContent = 'Connected: ' + rep.ssid;
    $('rep-badge').className = 'badge green';
    $('rep-connected-box').classList.remove('hidden');
    $('rep-info').classList.add('hidden');
    $('rep-st-ssid').innerHTML = `${wifiBarsSvg(rep.signal)}${esc(rep.ssid)} <span class="muted">(${esc(rep.signal)} dBm)</span>`;
    $('rep-st-ip').textContent = (rep.ip || '—') + (rep.gateway ? (' → ' + rep.gateway) : '');
    const rate = [rep.tx_rate, rep.rx_rate].filter(Boolean).length
      ? `↑${rep.tx_rate || '—'} ↓${rep.rx_rate || '—'}` : '';
    $('rep-st-rate').textContent = `Ch ${rep.channel || '—'}${rate ? ' • ' + rate : ''}`;
    $('rep-st-sec').textContent = `${rep.key_mgmt || 'Wi-Fi'} • ${fmtUptime(rep.uptime || 0)}`;
    if (!REP_CONNECT.active) $('rep-progress-box').classList.add('hidden');
  } else if (rep.enabled && !connected && !REP_CONNECT.active) {
    $('rep-connected-box').classList.add('hidden');
    $('rep-info').classList.add('hidden');
    const stName = rep.state || 'scanning';
    const target = rep.target_ssid || rep.ssid || 'upstream Wi-Fi';
    if (stName === 'auth_failed') {
      $('rep-badge').textContent = 'Auth Failed';
      $('rep-badge').className = 'badge red';
      setRepeaterStepUI({
        boxClass: 'is-error', spin: false, title: `Failed: ${target}`,
        wpa: rep.wpa_state || 'AUTH_ERR', wpaClass: 'red',
        doneUpTo: 2, errStep: 3,
        msg: rep.error_hint || 'Authentication failed. Check password or security mode.',
        eventText: rep.last_event || '',
        showActions: true
      });
    } else if (stName === 'waiting') {
      $('rep-badge').textContent = 'Out of reach';
      $('rep-badge').className = 'badge amber';
      setRepeaterStepUI({
        boxClass: 'is-warn', spin: false, title: `${target} is not reachable`,
        wpa: 'WAITING', wpaClass: 'amber', doneUpTo: 1, errStep: 2,
        msg: waitingText(rep),
        showActions: true, hideEdit: true
      });
    } else {
      const stepMap = { starting: 1, scanning: 2, authenticating: 2, handshake: 3, dhcp: 4 };
      const cur = stepMap[stName] || 2;
      $('rep-badge').textContent = 'Connecting...';
      $('rep-badge').className = 'badge amber';
      setRepeaterStepUI({
        spin: true, title: `Connecting to ${target}`,
        wpa: rep.wpa_state || stName.toUpperCase(), wpaClass: 'amber',
        doneUpTo: cur - 1, activeStep: cur,
        msg: rep.error_hint || (cur === 4 ? 'Associated! Requesting DHCP IP address...' : cur === 3 ? 'Negotiating WPA handshake...' : 'Searching for & joining upstream AP...'),
        eventText: rep.last_event || '',
        showActions: true
      });
    }
  } else if (!REP_CONNECT.active) {
    $('rep-badge').textContent = 'Disconnected';
    $('rep-badge').className = 'badge gray';
    $('rep-connected-box').classList.add('hidden');
    $('rep-info').classList.remove('hidden');
    $('rep-info').textContent = 'Not connected to another Wi-Fi. Scan and pick one; it is remembered for next time.';
    $('rep-progress-box').classList.add('hidden');
  }

  // TURBO Hero & RF Telemetry Strip
  const isTurbo = !!ap.turbo;
  $('turbo-hero-card').classList.toggle('turbo-on', isTurbo);
  $('turbo-state-badge').textContent = isTurbo ? '⚡ TURBO ACTIVE' : 'STANDARD';
  $('turbo-state-badge').className = 'badge mono ' + (isTurbo ? 'turbo' : 'gray');
  $('wifi-turbo-btn').classList.toggle('active', isTurbo);
  $('wifi-turbo-btn-txt').textContent = isTurbo ? ('Disable TURBO RF (Restore ' + (ap.prev_country || '00') + ')') : 'Enable TURBO RF';

  $('rf-country').textContent = (ap.live_country || ap.country || '—') + (isTurbo ? ' (36 dBm cap)' : '');
  $('rf-country').className = 'mono' + (isTurbo ? ' turbo-txt' : '');
  $('rf-txpower').textContent = (ap.live_txpower || '—') + ' dBm' + (ap.live_txpower_mw && ap.live_txpower_mw !== '—' ? ` (${ap.live_txpower_mw} mW)` : '');
  $('rf-max-txp').textContent = (ap.max_txpower || '20') + ' dBm (Ch 1–' + (ap.max_channel || 11) + ')';
  const chLabel = (ap.live_channel && ap.channel && ap.channel !== 'auto' && String(ap.live_channel) !== String(ap.channel))
    ? `Ch ${ap.live_channel} (locked; UCI ${ap.channel}) • ${ap.htmode || 'HT20'}`
    : `Ch ${ap.live_channel || ap.channel || '—'} • ${ap.htmode || 'HT20'}`;
  $('rf-chan-live').textContent = chLabel;
  $('rf-noise').textContent = (ap.noise || '—') + ' dBm';
  $('rf-dist-live').textContent = ap.distance > 0 ? (ap.distance + 'm Long-Range') : 'Standard (0m)';

  // AP form fields (don't clobber active typing)
  $('ap-badge').textContent = ap.disabled ? 'Disabled' : 'Active';
  $('ap-badge').className = 'badge ' + (ap.disabled ? 'gray' : 'green');
  if (document.activeElement !== $('ap-ssid')) $('ap-ssid').value = ap.ssid || '';
  if (document.activeElement !== $('ap-enc')) $('ap-enc').value = ap.encryption || 'psk2';
  if (document.activeElement !== $('ap-chan')) $('ap-chan').value = ap.channel || 'auto';
  if (document.activeElement !== $('ap-ht')) $('ap-ht').value = ap.htmode || 'HT20';
  if (document.activeElement !== $('ap-country')) {
    const ccSel = $('ap-country');
    const ccVal = ap.country || '00';
    if (!Array.from(ccSel.options).some(o => o.value === ccVal)) {
      const opt = document.createElement('option');
      opt.value = ccVal; opt.textContent = ccVal;
      ccSel.appendChild(opt);
    }
    ccSel.value = ccVal;
  }
  if (document.activeElement !== $('ap-distance')) {
    $('ap-distance').value = String(ap.distance || 0);
  }
  if (document.activeElement !== $('ap-txpower')) {
    const sel = $('ap-txpower');
    const curTx = ap.txpower || 'auto';
    sel.innerHTML = '<option value="auto">Auto (Max Hardware Power)</option>';
    (ap.txpower_list || []).slice().reverse().forEach(item => {
      const opt = document.createElement('option');
      opt.value = String(item.dbm);
      opt.textContent = `${item.dbm} dBm (${item.mw} mW)`;
      sel.appendChild(opt);
    });
    sel.value = curTx || 'auto';
  }
  $('ap-hidden').checked = !!ap.hidden;
  $('ap-isolate').checked = !!ap.isolate;
  $('ap-dis').checked = !!ap.disabled;
  if (LAST_SCAN_APS.length > 0) renderSpectrumPanel();
}

// TURBO RF Button Handler (with Mandatory Consent Popup on Enable!)
$('wifi-turbo-btn').onclick = async () => {
  const isTurbo = !!LAST_AP.turbo;
  if (!isTurbo) {
    const consent = await showTurboConsentModal(LAST_AP.country || LAST_AP.prev_country || '00', LAST_AP.distance || 300);
    if (!consent || !consent.agreed) return;
    $('wifi-turbo-btn').disabled = true;
    try {
      const r = await ubus('luci.poaui', 'wifi_turbo', {
        enable: true,
        distance: consent.distance,
        agreed: true
      });
      if (r.rc !== 0) { toast(r.output || 'Failed to enable Turbo RF', 'error', 5000); return; }
      LAST_AP = { ...LAST_AP, turbo: true, country: 'PA', live_country: 'PA', distance: Number(consent.distance) || 0 };
      renderWifi(LAST_STATE.rep || {}, LAST_AP);
      toast(r.output || 'TURBO RF Activated!', 'turbo', 5500);
      setTimeout(() => { refreshFast(); refreshSecondary(); }, 5500);
    } catch (e) {
      toast('Turbo RF error: ' + e.message, 'error');
    } finally {
      $('wifi-turbo-btn').disabled = false;
    }
  } else {
    $('wifi-turbo-btn').disabled = true;
    try {
      const r = await ubus('luci.poaui', 'wifi_turbo', { enable: false, agreed: false });
      LAST_AP = { ...LAST_AP, turbo: false, country: r.country || LAST_AP.prev_country || '00', live_country: r.country || '00', distance: Number(r.distance) || 0 };
      renderWifi(LAST_STATE.rep || {}, LAST_AP);
      toast(r.output || 'TURBO RF disabled', 'success', 4500);
      setTimeout(() => { refreshFast(); refreshSecondary(); }, 5500);
    } catch (e) {
      toast('Error disabling Turbo RF: ' + e.message, 'error');
    } finally {
      $('wifi-turbo-btn').disabled = false;
    }
  }
};

// Selecting PA in country dropdown triggers consent modal if Turbo isn't already on
$('ap-country').onchange = async () => {
  if ($('ap-country').value === 'PA' && !LAST_AP.turbo) {
    const consent = await showTurboConsentModal(LAST_AP.country || '00', $('ap-distance').value || 300);
    if (!consent || !consent.agreed) {
      $('ap-country').value = LAST_AP.country || '00';
      return;
    }
    const r = await ubus('luci.poaui', 'wifi_turbo', { enable: true, distance: consent.distance, agreed: true });
    toast(r.output || 'TURBO RF Activated!', 'turbo', 5500);
    setTimeout(() => { refreshFast(); refreshSecondary(); }, 4500);
  }
};

function renderBlueprintNow() {
  if (!window.PoaTopo) return;
  const isLive = SELECTED_MODE === ACTIVE_ROUTER_MODE;
  $('bp-stage-badge').textContent = isLive ? 'Active on Router' : 'Preview (Click Apply)';
  $('bp-stage-badge').className = 'badge ' + (isLive ? 'green' : 'amber');
  PoaTopo.renderModeBlueprint($('mode-blueprint-wrap'), {
    mode: SELECTED_MODE,
    ot_ip: $('fm-ip').value.trim(),
    ot_netmask: $('fm-mask').value.trim(),
    ot_gateway: $('fm-gw').value.trim(),
    ot_routes: $('fm-routes').value.trim(),
    eth1_link: LAST_STATE.ov.eth1_link === 1
  });
}

function validateOtInputs() {
  const errEl = $('ot-val-err');
  if (SELECTED_MODE === 'travel' || SELECTED_MODE === 'krones_l2') {
    errEl.classList.add('hidden');
    return true;
  }
  const ip = $('fm-ip').value.trim();
  const mask = $('fm-mask').value.trim();
  const gw = $('fm-gw').value.trim();
  const routes = $('fm-routes').value.trim();
  let msg = '';
  if (!validIpv4(ip)) msg = 'Invalid Technician IPv4 address (e.g. 192.168.0.240).';
  else if (!validNetmask(mask)) msg = 'Invalid contiguous Netmask (e.g. 255.255.255.0, /1 to /30).';
  else if (!validHostInSubnet(ip, mask)) msg = 'Technician IP must be a valid host address (not network or broadcast).';
  else if (SELECTED_MODE === 'krones_line' && gw) {
    if (!validIpv4(gw)) msg = 'Invalid Line Gateway IPv4 address.';
    else if (!validHostInSubnet(gw, mask)) msg = 'Line Gateway must be a valid host address.';
    else if (!sameSubnet(ip, gw, mask)) msg = 'Line Gateway must be inside the same subnet as Technician IP.';
    else if (gw === ip) msg = 'Line Gateway cannot equal Technician IP.';
  }
  if (!msg && SELECTED_MODE === 'krones_line' && routes) {
    const bad = routes.split(/\s+/).filter(Boolean).find(c => !validCidr(c));
    if (bad) msg = `Invalid CIDR in Extra Line Subnets: '${bad}' (e.g. 10.50.0.0/16).`;
  }

  if (msg) {
    errEl.textContent = msg;
    errEl.classList.remove('hidden');
    return false;
  }
  errEl.classList.add('hidden');
  return true;
}

function updateOtFormVisibility() {
  const m = SELECTED_MODE;
  $('l2-warn').classList.toggle('hidden', m !== 'krones_l2');
  $('ot-fields').classList.toggle('hidden', m === 'travel' || m === 'krones_l2');
  $('ot-line-fields').classList.toggle('hidden', m !== 'krones_line');
  $('ot-none-hint').classList.toggle('hidden', m !== 'travel' && m !== 'krones_l2');
  $('ot-none-hint').textContent = m === 'krones_l2'
    ? 'L2 Bridge needs no IP on the router. Set a static IP on your laptop.'
    : 'Travel Mode needs no OT settings. Pick a Krones mode above to set the technician IP.';
  updateOtPreview();
  validateOtInputs();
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
  $(id).oninput = () => { updateOtPreview(); validateOtInputs(); renderBlueprintNow(); };
});

function renderKrones(fm) {
  const activeEl = document.activeElement;
  const kronesTab = $('tab-krones');
  const editingKrones = !!(activeEl && kronesTab && kronesTab.contains(activeEl) && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT' || activeEl.tagName === 'TEXTAREA'));
  if (!window._fmInit) {
    SELECTED_MODE = fm.mode || 'travel';
    $('fm-ip').value = fm.ot_ip || '192.168.0.240';
    $('fm-mask').value = fm.ot_netmask || '255.255.255.0';
    $('fm-gw').value = fm.ot_gateway || '';
    $('fm-routes').value = fm.ot_routes || '';
    window._fmInit = true;
    window._lastActiveMode = fm.mode || 'travel';
    updateOtFormVisibility();
  } else if (window._lastActiveMode && window._lastActiveMode !== fm.mode) {
    if (!editingKrones) {
      SELECTED_MODE = fm.mode || 'travel';
      $('fm-ip').value = fm.ot_ip || '192.168.0.240';
      $('fm-mask').value = fm.ot_netmask || '255.255.255.0';
      $('fm-gw').value = fm.ot_gateway || '';
      $('fm-routes').value = fm.ot_routes || '';
      updateOtFormVisibility();
    }
    window._lastActiveMode = fm.mode || 'travel';
  } else if (!window._lastActiveMode) {
    window._lastActiveMode = fm.mode || 'travel';
  }
  document.querySelectorAll('.mode-card').forEach(c => {
    const isSel = c.dataset.mode === SELECTED_MODE;
    const isLive = c.dataset.mode === ACTIVE_ROUTER_MODE;
    c.classList.toggle('selected', isSel);
    c.classList.toggle('live-active', isLive);
    c.setAttribute('aria-pressed', isSel ? 'true' : 'false');
    const liveTag = c.querySelector('.mode-live-tag');
    if (liveTag) liveTag.classList.toggle('hidden', !isLive);
  });

  const profs = fm.profiles || [];
  const activeProfId = fm.active_profile || '';
  if (!SELECTED_PROFILE_ID && activeProfId) SELECTED_PROFILE_ID = activeProfId;
  $('fm-profiles-tbody').innerHTML = profs.map((p, idx) => {
    const techList = (p.tech_ips || '').trim().split(/\s+/).filter(Boolean);
    const isLiveProf = activeProfId && p.id === activeProfId && fm.mode === 'krones_line';
    const badges = [ `<span class="badge blue">${esc(MODE_NAMES[p.mode] || p.mode)}</span>` ];
    if (p.has_catalog) badges.push(`<span class="badge cyan mono">NDC${techList.length ? ' • ' + techList.length + ' Tech' : ''}</span>`);
    if (p.vlan_id) badges.push(`<span class="badge gray mono">V${esc(p.vlan_id)}</span>`);
    if (isLiveProf) badges.push('<span class="badge green">ACTIVE</span>');
    const cfgIp = p.ot_gateway ? `${p.ot_ip || ''} → GW ${p.ot_gateway}` : (p.ot_ip || '');
    const inspectBtn = p.has_catalog ? `<button class="btn sm ghost" data-prof-inspect="${idx}">Devices</button>` : '';
    return `
    <tr class="${p.id === SELECTED_PROFILE_ID ? 'row-selected' : ''}">
      <td><strong>${esc(p.name)}</strong>${p.plant_nr ? `<div class="muted sm mono">${esc(p.plant_nr)}${p.location ? ' • ' + esc(p.location) : ''}</div>` : ''}</td>
      <td><div class="btn-row" style="gap:4px;">${badges.join('')}</div><code style="display:inline-block;margin-top:3px;">${esc(cfgIp)}</code></td>
      <td style="text-align:right;white-space:nowrap;">
        ${inspectBtn}
        <button class="btn sm primary" data-prof-apply="${idx}">Connect</button>
        <button class="btn sm ghost" data-prof-share="${idx}" title="Save as a file for a colleague">Share</button>
        <button class="btn sm danger ghost" data-prof-del="${esc(p.id)}">✕</button>
      </td>
    </tr>`;
  }).join('') || '<tr><td colspan="3" class="muted">No saved profiles yet</td></tr>';

  $('fm-profiles-tbody').querySelectorAll('[data-prof-inspect]').forEach(btn => {
    btn.onclick = () => inspectLineProfile(profs[Number(btn.dataset.profInspect)]);
  });
  $('fm-profiles-tbody').querySelectorAll('[data-prof-apply]').forEach(btn => {
    btn.onclick = () => connectProfile(profs[Number(btn.dataset.profApply)]);
  });
  $('fm-profiles-tbody').querySelectorAll('[data-prof-share]').forEach(btn => {
    btn.onclick = () => shareProfile(profs[Number(btn.dataset.profShare)]).catch(e => toast('Share error: ' + e.message, 'error'));
  });
  $('fm-profiles-tbody').querySelectorAll('[data-prof-del]').forEach(btn => {
    btn.onclick = () => delProfile(btn.dataset.profDel);
  });

  // Update NDC overwrite dropdown while keeping user selection
  const owSel = $('ndc-overwrite-sel');
  if (owSel) {
    const prevOw = owSel.value;
    const lineProfs = profs.filter(p => p.mode === 'krones_line');
    owSel.innerHTML = '<option value="">New Line Profile</option>' + lineProfs.map(p =>
      `<option value="${esc(p.id)}">Update: ${esc(p.name)}</option>`
    ).join('');
    if (prevOw && lineProfs.some(p => p.id === prevOw)) owSel.value = prevOw;
  }

  // Auto-load active NDC catalog once when switching onto an active krones_line profile
  if (fm.mode === 'krones_line' && activeProfId && activeProfId !== NDC_LAST_LOADED_CAT_ID) {
    const ap = profs.find(p => p.id === activeProfId && p.has_catalog);
    if (ap) {
      NDC_LAST_LOADED_CAT_ID = activeProfId;
      inspectLineProfile(ap, true);
    }
  }
  updateDirDnsBadge(fm);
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
  $('ts-dnsname').textContent = (self.DNSName || '—').replace(/\.$/, '');
  $('ts-host').textContent = (self.HostName || '—') + (self.Relay ? (' • DERP ' + self.Relay.toUpperCase()) : '');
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

  let safeAuthUrl = '';
  if (d.AuthURL) {
    try {
      const u = new URL(d.AuthURL);
      if (u.protocol === 'https:') safeAuthUrl = u.href;
    } catch (e) {}
  }
  if (safeAuthUrl) {
    $('ts-auth-box').innerHTML = `Auth required: <a href="${esc(safeAuthUrl)}" target="_blank" rel="noopener noreferrer">${esc(safeAuthUrl)}</a>`;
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

  const onlineCnt = LAST_PEERS.filter(p => p.Online).length;
  $('peers-online-badge').textContent = `${onlineCnt} / ${LAST_PEERS.length} Online`;

  let preferredExit = null;
  let firstOnlineExit = null;
  let firstAnyExit = null;
  LAST_PEERS.forEach(p => {
    const ip = (p.TailscaleIPs && p.TailscaleIPs[0]) || '—';
    if (p.ExitNodeOption && ip !== '—') {
      const candidate = { ip, name: p.HostName || ip };
      if (ip === localStorage.getItem('poa_exit')) preferredExit = candidate;
      if (p.Online && !firstOnlineExit) firstOnlineExit = candidate;
      if (!firstAnyExit) firstAnyExit = candidate;
      const opt = document.createElement('option');
      opt.value = ip;
      opt.textContent = `${p.HostName} (${ip})${p.Online ? '' : ' [Offline]'}`;
      if (ip === prevVal) opt.selected = true;
      sel.appendChild(opt);
    }
  });
  const chosenExit = preferredExit || firstOnlineExit || firstAnyExit;
  DEFAULT_EXIT_IP = chosenExit ? chosenExit.ip : '';
  DEFAULT_EXIT_NAME = chosenExit ? chosenExit.name : '';
  updateQuickExitBtn();
  renderPeersTable($('peer-filter').value);
}

function renderPeersTable(q = '') {
  const f = q.toLowerCase();
  const rows = LAST_PEERS.filter(p => {
    if (PEER_ONLINE_ONLY && !p.Online) return false;
    if (!f) return true;
    return (p.HostName || '').toLowerCase().includes(f) || ((p.TailscaleIPs && p.TailscaleIPs[0]) || '').includes(f);
  }).map(p => {
    const ip = (p.TailscaleIPs && p.TailscaleIPs[0]) || '—';
    const path = p.Online ? (p.CurAddr ? 'Direct' : (p.Relay ? 'DERP (' + p.Relay + ')' : 'Idle')) : 'Offline';
    const isCurExit = ip === CURRENT_EXIT;
    const act = p.ExitNodeOption
      ? `<button class="btn xs ${isCurExit ? 'accent' : 'ghost'}" data-set-exit="${esc(isCurExit ? '' : ip)}">${isCurExit ? 'Active Exit' : 'Use Exit'}</button>`
      : '<span class="muted">—</span>';
    return `<tr>
      <td><strong>${esc(p.HostName)}</strong></td>
      <td><code>${esc(ip)}</code></td>
      <td class="muted">${esc(p.OS)}</td>
      <td><span class="badge ${p.Online ? 'green' : 'gray'}">${p.Online ? 'Online' : 'Offline'}</span></td>
      <td class="muted sm">${esc(path)}</td>
      <td>${act}</td>
    </tr>`;
  });
  $('ts-peers-tbody').innerHTML = rows.join('') || '<tr><td colspan="6" class="muted">No matching peers</td></tr>';
  $('ts-peers-tbody').querySelectorAll('[data-set-exit]').forEach(btn => {
    btn.onclick = () => applyTailscaleWithExit(btn.dataset.setExit);
  });
}
$('peer-filter').oninput = (e) => renderPeersTable(e.target.value);
$('peer-online-chip').onclick = () => {
  PEER_ONLINE_ONLY = !PEER_ONLINE_ONLY;
  $('peer-online-chip').classList.toggle('active', PEER_ONLINE_ONLY);
  renderPeersTable($('peer-filter').value);
};

async function applyTailscaleWithExit(nextExit) {
  const prefs = (LAST_STATE.ts && LAST_STATE.ts.prefs) || {};
  const adv = prefs.AdvertiseRoutes || [];
  if (nextExit) localStorage.setItem('poa_exit', nextExit);
  toast(nextExit ? ('Routing traffic through Exit Node ' + nextExit + '...') : 'Switching back to Direct Internet...', 'info');
  await ubus('luci.tailscale', 'apply', {
    exit_node: nextExit,
    accept_routes: prefs.RouteAll !== undefined ? !!prefs.RouteAll : true,
    ssh: prefs.RunSSH !== undefined ? !!prefs.RunSSH : true,
    advertise_exit: adv.includes('0.0.0.0/0') || adv.includes('::/0'),
    accept_dns: !!prefs.CorpDNS
  });
  setTimeout(refreshSecondary, 1500);
}

// Actions
$('refresh-btn').onclick = () => { refreshFast(); refreshSecondary(); toast('Telemetry refreshed', 'success', 2000); };
$('sdns-save-btn').onclick = async () => {
  const btn = $('sdns-save-btn');
  const enabled = $('sdns-enabled').checked;
  const sites = readDnsSites();
  const ts_domain = $('sdns-ts-domain').value.trim();
  const ts_dns = $('sdns-ts-dns').value.trim();
  await withBusy(btn, 'Syncing...', async () => {
    setBanner('sdns-msg', 'Saving and syncing Split-DNS...', 'info');
    try {
      const r = await ubus('luci.poaui', 'split_dns_set', {
        enabled,
        sites,
        ts_domain,
        ts_dns
      });
      if (r && r.rc === 0) {
        window._sdnsInit = false;
        setBanner('sdns-msg', r.output || 'Split-DNS saved and synced.', 'success');
        toast('Split-DNS settings saved', 'success');
        refreshFast();
      } else {
        setBanner('sdns-msg', (r && r.output) || 'Failed to save Split-DNS settings.', 'error');
        toast((r && r.output) || 'Split-DNS save failed', 'error');
      }
    } catch (e) {
      setBanner('sdns-msg', 'Split-DNS save error: ' + (e.message || e), 'error');
      toast('Split-DNS save error', 'error');
    }
  });
};
$('quick-exit-btn').onclick = () => {
  if (!CURRENT_EXIT && !DEFAULT_EXIT_IP) {
    toast('No Tailscale exit node is currently advertised on your tailnet', 'warn');
    return;
  }
  applyTailscaleWithExit(CURRENT_EXIT ? '' : DEFAULT_EXIT_IP);
};

// Wi-Fi Repeater & Spectrum Scan
function renderSpectrumPanel() {
  if (!window.PoaTopo || !LAST_SCAN_APS.length) return;
  const rep = LAST_STATE.rep || {};
  const repLocked = !!rep.connected;
  const sp = PoaTopo.renderSpectrum(
    $('spectrum-wrap'),
    LAST_SCAN_APS,
    LAST_AP.live_channel || LAST_AP.channel,
    LAST_AP.max_channel || 13,
    {
      repeaterLocked: repLocked,
      repeaterSsid: rep.ssid || '',
      uciChannel: LAST_AP.channel || ''
    }
  );
  LAST_BEST_CH = sp.bestChannel;
  $('spec-best-wrap').classList.remove('hidden');
  const btn = $('spec-apply-best');
  if (repLocked) {
    btn.textContent = `Save Ch ${sp.bestChannel} (after Repeater)`;
    btn.title = `Single-radio router is locked to "${rep.ssid || 'upstream'}" while Repeater is connected; Ch ${sp.bestChannel} takes effect after Disconnect.`;
  } else {
    btn.textContent = `Apply Cleanest Ch ${sp.bestChannel}`;
    btn.title = `Switch POA-WRT AP to cleanest Channel ${sp.bestChannel}`;
  }
}

let SCAN_IN_FLIGHT = false;
async function runWifiScan() {
  if (SCAN_IN_FLIGHT) return;
  SCAN_IN_FLIGHT = true;
  renderHome();
  const b1 = $('rep-scan-btn'), b2 = $('spec-scan-btn');
  const h1 = b1.innerHTML, h2 = b2.innerHTML;
  b1.disabled = true; b2.disabled = true;
  b1.classList.add('is-busy'); b2.classList.add('is-busy');
  b1.innerHTML = '<span class="btn-spinner"></span><span>Scanning...</span>';
  b2.innerHTML = '<span class="btn-spinner"></span><span>Scanning...</span>';
  $('rep-scan-results').innerHTML = '<p class="muted sm">Scanning 2.4 GHz spectrum...</p>';
  $('spec-ap-count').textContent = 'Scanning...';
  try {
    const r = await ubusPollJob('luci.repeater', 'scan');
    const raw = (r.results || []).filter(x => x.ssid);
    LAST_SCAN_APS = raw;
    $('spec-ap-count').textContent = raw.length + ' APs detected';
    $('spec-ap-count').className = 'badge blue mono';

    renderSpectrumPanel();

    const list = PoaHome.groupNetworks(raw);
    if (!list.length) { $('rep-scan-results').innerHTML = '<p class="muted sm">No networks found. Click Scan again.</p>'; return; }
    const curSsid = (LAST_STATE.rep && LAST_STATE.rep.connected) ? LAST_STATE.rep.ssid : '';
    $('rep-scan-results').innerHTML = `<table>
      <thead><tr><th>SSID</th><th>Signal</th><th>Ch</th><th>Sec</th><th></th></tr></thead>
      <tbody>${list.map((ap, i) => {
        const open = !(ap.encryption && ap.encryption.enabled);
        const isConn = curSsid && ap.ssid === curSsid;
        const isSel = REP_SELECTED_SSID && ap.ssid === REP_SELECTED_SSID;
        const saved = isSavedNet(ap.ssid);
        return `<tr class="${isSel ? 'row-selected' : ''}">
          <td><strong>${esc(ap.ssid)}</strong>${isConn ? ' <span class="badge green">Connected</span>' : (saved ? ' <span class="badge blue">Saved</span>' : '')}${ap.count > 1 ? ` <span class="tag">${ap.count} APs</span>` : ''}</td>
          <td class="mono sm">${wifiBarsSvg(ap.signal)}${ap.signal} dBm</td>
          <td class="mono">${ap.channel}</td>
          <td><span class="badge ${open ? 'amber' : 'gray'}">${open ? 'Open' : 'WPA2'}</span></td>
          <td style="text-align:right;"><button class="btn sm ${isConn ? 'ghost' : 'primary'}" data-pick-idx="${i}">${isConn ? 'Active' : (open || saved ? 'Connect' : 'Select')}</button></td>
        </tr>`;
      }).join('')}</tbody></table>`;
    $('rep-scan-results').querySelectorAll('[data-pick-idx]').forEach(btn => {
      btn.onclick = () => {
        const ap = list[Number(btn.dataset.pickIdx)];
        const open = !(ap.encryption && ap.encryption.enabled);
        $('rep-scan-results').querySelectorAll('tbody tr').forEach(tr => tr.classList.remove('row-selected'));
        btn.closest('tr')?.classList.add('row-selected');
        pickWifi(ap.ssid, ap.channel, open);
      };
    });
  } catch (e) { toast('Scan error: ' + e.message, 'error'); }
  finally {
    SCAN_IN_FLIGHT = false;
    renderHome();
    b1.classList.remove('is-busy'); b2.classList.remove('is-busy');
    b1.innerHTML = h1; b2.innerHTML = h2;
    b1.disabled = false; b2.disabled = false;
  }
}

$('rep-scan-btn').onclick = runWifiScan;
$('spec-scan-btn').onclick = runWifiScan;
$('spec-apply-best').onclick = async () => {
  if (!LAST_BEST_CH) return;
  await withBusy($('spec-apply-best'), 'Switching...', async () => {
    const rep = LAST_STATE.rep || {};
    const repLocked = !!rep.connected;
    $('ap-chan').value = String(LAST_BEST_CH);
    const r = await ubus('luci.poaui', 'ap_set', { channel: String(LAST_BEST_CH) });
    if (r.rc !== 0) {
      setBanner('ap-status-msg', r.output || 'Failed to switch channel', 'error');
      return toast(r.output || 'Channel switch failed', 'error');
    }
    if (repLocked) {
      const msg = `Saved Ch ${LAST_BEST_CH} in config — radio0 stays locked on Ch ${LAST_AP.live_channel || '?'} while Repeater "${rep.ssid || 'upstream'}" is connected. It activates after Disconnect.`;
      setBanner('ap-status-msg', msg, 'warn');
      toast(msg, 'warn', 6000);
    } else {
      setBanner('ap-status-msg', `Switching AP to Channel ${LAST_BEST_CH} (radio reload ~5s)...`, 'info');
      toast(r.output || ('Switched AP to Channel ' + LAST_BEST_CH), 'success');
    }
    setTimeout(() => { refreshFast(); refreshSecondary(); }, 4500);
  });
};

$('rep-rand-mac').onclick = () => {
  const bytes = [0x02, ...Array.from({ length: 5 }, () => Math.floor(Math.random() * 256))];
  $('rep-mac').value = bytes.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  toast('Generated random locally-administered MAC', 'info', 2200);
};

function pickWifi(ssid, ch, isOpen) {
  REP_SELECTED_SSID = ssid;
  $('rep-ssid').value = ssid;
  $('rep-chan').value = String(ch || '');
  $('rep-enc').value = isOpen ? 'none' : 'psk2';
  $('rep-pass').value = '';
  hideBanner('rep-err');
  if (isOpen || isSavedNet(ssid)) {
    $('rep-conn-btn').click();
  } else {
    toast('Selected "' + ssid + '" (Ch ' + (ch || 'auto') + ') — enter password & click Connect', 'info');
    $('rep-pass').focus();
    $('rep-pass').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function startRepeaterMonitor(targetSsid) {
  stopRepeaterMonitor();
  REP_CONNECT.active = true;
  REP_CONNECT.targetSsid = targetSsid;
  REP_CONNECT.startedAt = Date.now();
  REP_CONNECT.hadReload = false;
  REP_CONNECT.joined = false;
  REP_CONNECT.prevSsid = (LAST_STATE.rep && LAST_STATE.rep.ssid) || '';
  REP_CONNECT.prevConnected = !!(LAST_STATE.rep && LAST_STATE.rep.connected);
  homeJoin('busy', targetSsid);
  hideBanner('rep-err');
  $('rep-connected-box').classList.add('hidden');
  $('rep-info').classList.add('hidden');
  $('rep-badge').textContent = 'Connecting...';
  $('rep-badge').className = 'badge amber';

  const getElapsed = () => Math.round((Date.now() - REP_CONNECT.startedAt) / 1000);
  setRepeaterStepUI({
    spin: true, title: `Connecting to ${targetSsid}`,
    wpa: 'RELOADING', wpaClass: 'amber', elapsed: 0,
    activeStep: 1,
    msg: 'Reloading radio0 — POA-WRT Wi-Fi may pause 2–3 seconds...',
    showActions: false
  });

  REP_CONNECT.tickTimer = setInterval(() => {
    if (REP_CONNECT.active) $('rep-prog-timer').textContent = getElapsed() + 's';
  }, 1000);

  const poll = async () => {
    if (!REP_CONNECT.active) return;
    const elapsedMs = Date.now() - REP_CONNECT.startedAt;
    const elapsed = Math.round(elapsedMs / 1000);
    // Once the Wi-Fi is joined, the router may still have to find an access point that gives an address
    if (elapsedMs >= (REP_CONNECT.joined ? 90000 : 30000)) {
      const lastRep = LAST_STATE.rep || {};
      stopRepeaterMonitor();
      homeJoin('timeout', targetSsid);
      $('rep-badge').textContent = 'Timed Out';
      $('rep-badge').className = 'badge amber';
      setRepeaterStepUI({
        boxClass: 'is-warn', spin: false, title: `Timeout connecting to ${targetSsid}`,
        wpa: lastRep.wpa_state || 'TIMEOUT', wpaClass: 'amber', elapsed,
        doneUpTo: REP_CONNECT.joined ? 3 : 1, activeStep: REP_CONNECT.joined ? 4 : 2,
        msg: REP_CONNECT.joined
          ? 'The Wi-Fi accepts the router, but gives it no address. The router keeps trying; another place in the building or another network may work.'
          : lastRep.error_hint || 'Could not join within 30 s. Check password, signal strength, or channel.',
        eventText: lastRep.last_event || '',
        showActions: true
      });
      toast(`Repeater connection to "${targetSsid}" timed out`, 'warn', 5500);
      return;
    }

    try {
      const rep = await ubus('luci.repeater', 'status');
      LAST_STATE.rep = rep;
      setLinkHealth(true);
      if (elapsedMs >= 2500 && rep.state === 'dhcp') REP_CONNECT.joined = true;

      const isOldAp = rep.connected && rep.ssid && rep.ssid !== targetSsid && !REP_CONNECT.hadReload;
      if (elapsedMs < 2500 || isOldAp) {
        setRepeaterStepUI({
          spin: true, title: `Connecting to ${targetSsid}`,
          wpa: 'RELOADING', wpaClass: 'amber', elapsed,
          activeStep: 1,
          msg: `Switching radio0 to "${targetSsid}" (brief Wi-Fi pause expected)...`,
          showActions: false
        });
      } else if (rep.state === 'connected' && (rep.ssid === targetSsid || elapsedMs >= 4000)) {
        stopRepeaterMonitor();
        homeJoin('checking', rep.ssid || targetSsid);
        $('rep-badge').textContent = 'Connected: ' + (rep.ssid || targetSsid);
        $('rep-badge').className = 'badge green';
        setRepeaterStepUI({
          boxClass: 'is-done', spin: false, title: `Connected to ${rep.ssid || targetSsid}`,
          wpa: 'COMPLETED', wpaClass: 'green', elapsed,
          doneUpTo: 4,
          msg: `Online! IP ${rep.ip}${rep.gateway ? ' → GW ' + rep.gateway : ''} • Ch ${rep.channel} • ${rep.signal} dBm`,
          showActions: false
        });
        toast(`Repeater connected to "${rep.ssid || targetSsid}" (${rep.ip})`, 'success', 5000);
        refreshFast();
        refreshSecondary();
        REP_CONNECT.collapseTimer = setTimeout(() => {
          if (!REP_CONNECT.active && LAST_STATE.rep && LAST_STATE.rep.connected) {
            renderWifi(LAST_STATE.rep, LAST_AP);
          }
        }, 6000);
        return;
      } else if (rep.state === 'waiting' && elapsed >= 15) {
        stopRepeaterMonitor();
        renderWifi(rep, LAST_AP);
        toast(waitingText(rep), 'warn', 6000);
        return;
      } else if (rep.state === 'auth_failed') {
        stopRepeaterMonitor();
        homeJoin(/rejected/.test(rep.error_hint || '') ? 'rejected' : 'refused', targetSsid);
        $('rep-badge').textContent = 'Auth Failed';
        $('rep-badge').className = 'badge red';
        setRepeaterStepUI({
          boxClass: 'is-error', spin: false, title: `Failed to join ${targetSsid}`,
          wpa: rep.wpa_state || 'AUTH_ERR', wpaClass: 'red', elapsed,
          doneUpTo: 2, errStep: 3,
          msg: rep.error_hint || 'Authentication failed — check your Wi-Fi password and security mode.',
          eventText: rep.last_event || '',
          showActions: true
        });
        toast(rep.error_hint || 'Repeater authentication failed', 'error', 6000);
        return;
      } else {
        if (!rep.connected) REP_CONNECT.hadReload = true;
        const stepMap = { starting: 1, scanning: 2, authenticating: 2, handshake: 3, dhcp: 4 };
        const cur = stepMap[rep.state] || 2;
        homeJoin('busy', targetSsid, cur);
        const msgs = {
          1: 'Reloading wireless configuration...',
          2: `Scanning & associating with "${targetSsid}"...`,
          3: 'Associated! Verifying WPA2/WPA3 passphrase...',
          4: 'Authenticated! Requesting DHCP IP address...'
        };
        setRepeaterStepUI({
          spin: true, title: `Connecting to ${targetSsid}`,
          wpa: rep.wpa_state || (rep.state || 'STARTING').toUpperCase(), wpaClass: 'blue', elapsed,
          doneUpTo: cur - 1, activeStep: cur,
          msg: rep.error_hint || msgs[cur],
          eventText: rep.last_event || '',
          showActions: elapsed >= 12
        });
      }
    } catch (e) {
      REP_CONNECT.hadReload = true;
      setLinkHealth(false);
      setRepeaterStepUI({
        spin: true, title: `Connecting to ${targetSsid}`,
        wpa: 'RELOADING', wpaClass: 'amber', elapsed,
        activeStep: 1,
        msg: 'POA-WRT radio is reloading — waiting to reconnect to router...',
        showActions: false
      });
    }
    REP_CONNECT.timer = setTimeout(poll, 1500);
  };

  REP_CONNECT.timer = setTimeout(poll, 1200);
}

// After a page reload the form is empty, but the router still knows which network failed
function fillFailedNet() {
  if (!$('rep-ssid').value) $('rep-ssid').value = (LAST_STATE.rep && LAST_STATE.rep.target_ssid) || '';
}
$('rep-act-edit').onclick = () => {
  fillFailedNet();
  $('rep-pass').focus();
  $('rep-pass').select();
  $('rep-pass').scrollIntoView({ behavior: 'smooth', block: 'center' });
};
$('rep-act-retry').onclick = () => { fillFailedNet(); $('rep-conn-btn').click(); };
$('rep-act-cancel').onclick = () => $('rep-disc-btn').click();

['rep-ssid', 'rep-pass'].forEach(id => {
  $(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('rep-conn-btn').click(); }
  });
});

// Starts joining a network and follows it. Returns '' once started, or what is wrong.
async function joinWifi(net) {
  const { ssid, password, encryption, channel, bssid, macaddr } = net;
  if (!ssid) return 'Enter or select an upstream Wi-Fi network first.';
  if (encryption !== 'none') {
    if (!password && !isSavedNet(ssid)) return 'Enter the Wi-Fi password.';
    if (password && (password.length < 8 || password.length > 63)) return 'The Wi-Fi password has 8 to 63 characters.';
  }
  try {
    const r = await ubus('luci.repeater', 'connect', { ssid, password, encryption, channel, bssid, macaddr });
    if (r.rc !== 0) return r.output || 'Failed to start repeater connection.';
  } catch (e) { return 'The router did not answer: ' + e.message; }
  REP_SELECTED_SSID = ssid;
  startRepeaterMonitor(ssid);
  return '';
}

$('rep-conn-btn').onclick = async () => {
  hideBanner('rep-err');
  await withBusy($('rep-conn-btn'), 'Sending...', async () => {
    const ssid = $('rep-ssid').value.trim();
    const err = await joinWifi({
      ssid, password: $('rep-pass').value, encryption: $('rep-enc').value,
      channel: $('rep-chan').value.trim(), bssid: $('rep-bssid').value.trim(), macaddr: $('rep-mac').value.trim()
    });
    if (!err) return toast(`Connecting to "${ssid}" — tracking live progress...`, 'info', 3500);
    setBanner('rep-err', err, 'error');
    $(ssid ? 'rep-pass' : 'rep-ssid').focus();
  });
};

$('rep-disc-btn').onclick = async () => {
  stopRepeaterMonitor();
  hideBanner('rep-err');
  await withBusy($('rep-disc-btn'), 'Disconnecting...', async () => {
    try {
      const r = await ubus('luci.repeater', 'disconnect');
      toast(r.output || 'Repeater disconnected', 'info');
      $('rep-badge').textContent = 'Disconnecting...';
      $('rep-badge').className = 'badge amber';
      $('rep-connected-box').classList.add('hidden');
      $('rep-progress-box').classList.add('hidden');
      $('rep-info').classList.remove('hidden');
      $('rep-info').textContent = 'Disconnecting...';
      setTimeout(() => { refreshFast(); refreshSecondary(); }, 3500);
    } catch (e) {
      toast('Disconnect error: ' + e.message, 'error');
    }
  });
};

$('ap-save-btn').onclick = async () => {
  const key = $('ap-key').value;
  const enc = $('ap-enc').value;
  if (key && enc !== 'none' && key.length < 8) {
    setBanner('ap-status-msg', 'Wi-Fi passphrase must be at least 8 characters.', 'error');
    return toast('Wi-Fi passphrase must be at least 8 characters', 'error');
  }
  await withBusy($('ap-save-btn'), 'Saving...', async () => {
    try {
      const r = await ubus('luci.poaui', 'ap_set', {
        ssid: $('ap-ssid').value.trim(),
        key,
        encryption: enc,
        channel: $('ap-chan').value,
        htmode: $('ap-ht').value,
        country: $('ap-country').value,
        txpower: $('ap-txpower').value,
        distance: $('ap-distance').value,
        hidden: $('ap-hidden').checked,
        isolate: $('ap-isolate').checked,
        disabled: $('ap-dis').checked
      });
      if (r.rc !== 0) {
        setBanner('ap-status-msg', r.output || 'Failed to save AP settings.', 'error');
        return toast(r.output || 'Save failed', 'error', 5000);
      }
      $('ap-key').value = '';
      setBanner('ap-status-msg', 'Saved! Reloading radio0 (~5s)...', 'info');
      toast(r.output || 'AP & RF settings saved', 'success', 4000);
      const confirmAp = async (attempt) => {
        try {
          const ap = await ubus('luci.poaui', 'ap_get');
          LAST_AP = ap;
          renderWifi(LAST_STATE.rep || {}, ap);
          setBanner('ap-status-msg', `Applied — live Ch ${ap.live_channel || ap.channel}, ${ap.live_txpower || '—'} dBm (${ap.live_country || ap.country}).`, 'success');
          refreshFast();
        } catch (e) {
          if (attempt < 2) setTimeout(() => confirmAp(attempt + 1), 3000);
        }
      };
      setTimeout(() => confirmAp(1), 3500);
    } catch (e) {
      setBanner('ap-status-msg', 'Error: ' + e.message, 'error');
      toast('AP save error: ' + e.message, 'error');
    }
  });
};

// Krones OT & Smart Auto-Mode
const SMART_TYPE_LABELS = {
  idle: 'Not Scanned',
  no_cable: 'No Cable (Travel)',
  wan_dhcp: 'DHCP WAN (IT/Hotel)',
  krones_line: 'Krones Line OT',
  krones_machine: 'Krones Machine PROFINET',
  unknown_ot_silent: 'Unknown / Silent OT'
};

function renderSmartMode(sm) {
  if (!sm) return;
  const pol = sm.policy || 'suggest';
  const st = sm.state || {};
  $('smart-daemon-badge').textContent = sm.daemon_running ? 'poa-smartd: ON' : 'poa-smartd: OFF';
  $('smart-daemon-badge').className = 'badge mono ' + (sm.daemon_running ? 'green' : 'gray');
  $('smart-policy-ctrl').querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.spol === pol));
  $('smart-revert-chk').checked = sm.revert_unplug !== false;

  $('sm-link').textContent = st.eth1_carrier === 1 ? 'UP (Connected)' : 'DOWN (No Cable)';
  $('sm-link').className = 'mono' + (st.eth1_carrier === 1 ? '' : ' muted');
  $('sm-type').textContent = SMART_TYPE_LABELS[st.detected_type] || st.detected_type || '—';
  $('sm-rec').textContent = st.recommended_mode ? (MODE_NAMES[st.recommended_mode] || st.recommended_mode) : '—';
  $('sm-conf').textContent = (st.confidence || 'none').toUpperCase();
  $('sm-act').textContent = st.action_taken || 'none';
  $('sm-evidence').textContent = st.evidence || 'Plug a cable into eth1 or click Detect Connected Network.';

  const hasConflict = (st.recommended_mode === 'krones_line' || st.recommended_mode === 'krones_machine') && !st.suggested_ip;
  const diffLine = st.recommended_mode === 'krones_line' && ACTIVE_ROUTER_MODE === 'krones_line' && st.suggested_gw && st.suggested_gw !== ((LAST_STATE.fm && LAST_STATE.fm.ot_gateway) || '');
  const needsApply = !!(st.recommended_mode && st.confidence && st.confidence !== 'none' && !hasConflict && (st.recommended_mode !== ACTIVE_ROUTER_MODE || diffLine));
  const applyBtn = $('smart-apply-rec-btn');
  applyBtn.classList.toggle('hidden', !needsApply);
  if (needsApply) applyBtn.textContent = 'Apply ' + (MODE_NAMES[st.recommended_mode] || st.recommended_mode);

  const hist = st.history || [];
  $('smart-history').innerHTML = hist.length
    ? hist.map(h => {
        const dt = h.ts ? new Date(h.ts * 1000).toLocaleTimeString() : '—';
        return `<div class="smart-hist-item">
          <div><span class="mono muted">${esc(dt)}</span> · <strong>${esc(SMART_TYPE_LABELS[h.type] || h.type)}</strong></div>
          <span class="badge gray">${esc(h.action || '—')}</span>
        </div>`;
      }).join('')
    : '<div class="muted sm">No detection events recorded yet.</div>';
}

async function saveSmartConfig(policy, revert) {
  try {
    const r = await ubus('luci.poaui', 'smart_config', { policy, revert_unplug: revert });
    toast(r.output || 'Smart Auto-Mode updated', 'success', 2600);
    LAST_SEC_TS = 0;
    refreshFast();
    refreshSecondary();
  } catch (e) { toast('Smart config error: ' + e.message, 'error'); }
}

$('smart-policy-ctrl').querySelectorAll('.seg-btn').forEach(b => {
  b.onclick = () => saveSmartConfig(b.dataset.spol, $('smart-revert-chk').checked);
});
$('smart-revert-chk').onchange = () => {
  const activePol = $('smart-policy-ctrl').querySelector('.seg-btn.active')?.dataset.spol || 'suggest';
  saveSmartConfig(activePol, $('smart-revert-chk').checked);
};

$('smart-detect-btn').onclick = async () => {
  const btn = $('smart-detect-btn');
  btn.disabled = true;
  btn.textContent = 'Scanning eth1...';
  try {
    const r = await ubusPollJob('luci.poaui-diag', 'smart_detect', { apply: false });
    if (r.state) {
      LAST_SMART.state = r.state;
      renderSmartMode(LAST_SMART);
      toast('Smart Detect: ' + (SMART_TYPE_LABELS[r.state.detected_type] || r.state.detected_type), 'info', 3500);
    }
    LAST_SEC_TS = 0;
    refreshFast();
  } catch (e) { toast('Smart detect error: ' + e.message, 'error'); }
  finally {
    btn.disabled = false;
    btn.textContent = 'Detect Connected Network';
  }
};

async function applySmartRecommendation() {
  const st = (LAST_SMART && LAST_SMART.state) || {};
  const rec = st.recommended_mode || LAST_STATE.ov.smart_recommended;
  if (!rec) return;
  if ((rec === 'krones_line' || rec === 'krones_machine') && !st.suggested_ip) {
    toast('IP conflict detected — choose a free technician IP manually before applying.', 'error', 5500);
    return;
  }
  let l2Client = '';
  if (rec === 'krones_l2') {
    l2Client = await pickL2Client();
    if (!l2Client) return;
  }
  setBanner('fm-status-msg', `Applying recommended mode: ${MODE_NAMES[rec] || rec}...`, 'info');
  toast('Applying recommended mode: ' + (MODE_NAMES[rec] || rec) + '...', 'info');
  try {
    const r = await ubusPollJob('luci.fieldmode', 'apply', {
      mode: rec,
      ot_ip: st.suggested_ip || '',
      ot_netmask: st.suggested_mask || '255.255.255.0',
      ot_gateway: rec === 'krones_line' ? (st.suggested_gw || '') : '',
      ot_routes: rec === 'krones_line' ? (st.suggested_routes || '') : '',
      l2_client: l2Client
    });
    setBanner('fm-status-msg', r.output || 'Applied', r.rc === 0 ? 'success' : 'error');
    toast(r.output || 'Applied', r.rc === 0 ? 'success' : 'error', 4500);
    if (r.rc === 0) window._fmInit = false;
    LAST_SEC_TS = 0;
    setTimeout(() => { refreshFast(); refreshSecondary(); }, 2000);
  } catch (e) {
    setBanner('fm-status-msg', 'Apply failed: ' + e.message, 'error');
    toast('Apply error: ' + e.message, 'error');
  }
}
$('smart-apply-rec-btn').onclick = applySmartRecommendation;
$('smart-banner-apply').onclick = applySmartRecommendation;

document.querySelectorAll('.mode-card').forEach(c => {
  c.onclick = () => {
    SELECTED_MODE = c.dataset.mode;
    document.querySelectorAll('.mode-card').forEach(x => { x.classList.toggle('selected', x === c); x.setAttribute('aria-pressed', x === c ? 'true' : 'false'); });
    updateOtFormVisibility();
  };
});

$('fm-apply-btn').onclick = async () => {
  if (!validateOtInputs()) return toast('Fix invalid OT IP / Netmask before applying', 'error');
  let l2Client = '';
  if (SELECTED_MODE === 'krones_l2') {
    l2Client = await pickL2Client();
    if (!l2Client) return;
  }
  await withBusy($('fm-apply-btn'), 'Applying...', async () => {
    setBanner('fm-status-msg', `Applying ${MODE_NAMES[SELECTED_MODE] || SELECTED_MODE} (ARP conflict check)...`, 'info');
    try {
    const applyIp = $('fm-ip').value.trim();
    const applyMask = $('fm-mask').value.trim();
    const applyGw = SELECTED_MODE === 'krones_line' ? $('fm-gw').value.trim() : '';
    const applyRoutes = SELECTED_MODE === 'krones_line' ? $('fm-routes').value.trim() : '';
    const applyProfId = SELECTED_MODE === 'krones_line' ? SELECTED_PROFILE_ID : '';
    const r = await ubusPollJob('luci.fieldmode', 'apply', {
      mode: SELECTED_MODE,
      ot_ip: applyIp,
      ot_netmask: applyMask,
      ot_gateway: applyGw,
      ot_routes: applyRoutes,
      profile_id: applyProfId,
      l2_client: l2Client
    });
    setBanner('fm-status-msg', r.output || 'Applied', r.rc === 0 ? 'success' : 'error');
    toast(r.output || 'Applied', r.rc === 0 ? 'success' : 'error', 5000);
    if (r.rc === 0) window._fmInit = false;
    setTimeout(() => { refreshFast(); refreshSecondary(); }, 2000);
  } catch (e) {
      setBanner('fm-status-msg', 'Apply failed: ' + e.message, 'error');
      toast('Apply error: ' + e.message, 'error');
    }
  });
};

$('fm-probe-btn').onclick = async () => {
  const out = $('fm-probe-out');
  out.classList.remove('hidden');
  out.innerHTML = '<div class="muted sm">Probing PLC (.2) &amp; HMI VNC (.250)...</div>';
  await withBusy($('fm-probe-btn'), 'Probing...', async () => {
    try {
      const r = await ubusPollJob('luci.fieldmode', 'probe', { ot_ip: $('fm-ip').value.trim() });
      if (!r || r.error) {
        out.innerHTML = `<div class="muted sm">${esc((r && r.error) || 'Probe failed')}</div>`;
        return;
      }
      const warnHtml = r.warning
        ? `<div class="alert warn" style="grid-column:1 / -1;margin:0 0 8px 0;">${esc(r.warning)}</div>`
        : '';
      const pill = (ok, t) => `<span class="badge ${ok ? 'green' : 'gray'}">${t} ${ok ? 'OK' : '—'}</span>`;
      out.innerHTML = warnHtml + `
      <div class="probe-card">
        <div class="probe-head"><strong>PLC</strong><code>${esc(r.plc_ip)}</code></div>
        <div class="btn-row" style="margin-bottom:8px;">${pill(r.plc_ping,'Ping')} ${pill(r.plc_s7,'S7/102')} ${pill(r.plc_http,'HTTP/80')}</div>
        <a class="btn sm ghost" href="http://${esc(r.plc_ip)}" target="_blank">Open PLC Web ↗</a>
      </div>
      <div class="probe-card">
        <div class="probe-head"><strong>HMI (VNC)</strong><code>${esc(r.hmi_ip)}</code></div>
        <div class="btn-row" style="margin-bottom:8px;">${pill(r.hmi_ping,'Ping')} ${pill(r.hmi_vnc,'VNC/5900')}</div>
        <div class="btn-row">
          <a class="btn sm accent" href="vnc://${esc(r.hmi_ip)}:5900">VNC ↗</a>
          <button class="btn sm ghost" id="dl-vnc-btn">.vnc</button>
          <button class="btn sm ghost" id="copy-vnc-btn">Copy</button>
        </div>
      </div>`;
      const dlBtn = $('dl-vnc-btn');
      if (dlBtn) dlBtn.onclick = () => downloadVncFile(r.hmi_ip, 'Krones-HMI');
      const copyBtn = $('copy-vnc-btn');
      if (copyBtn) copyBtn.onclick = () => {
        navigator.clipboard?.writeText(r.hmi_ip + ':5900');
        toast('Copied ' + r.hmi_ip + ':5900', 'success', 2200);
      };
    } catch (e) {
      out.innerHTML = `<div class="muted sm">Probe error: ${esc(e.message)}</div>`;
      toast('Probe error: ' + e.message, 'error');
    }
  });
};

$('fm-scan-btn').onclick = async () => {
  const out = $('fm-scan-out');
  out.classList.remove('hidden');
  out.textContent = 'Checking ARP table & free technician IPs...';
  await withBusy($('fm-scan-btn'), 'Scanning...', async () => {
    try {
      const ip = $('fm-ip').value.trim() || '192.168.0.240';
      const sub = ip.split('.').slice(0, 3).join('.');
      const profs = (LAST_STATE.fm && LAST_STATE.fm.profiles) || [];
      const curProf = profs.find(p => p.id === SELECTED_PROFILE_ID && p.mode === 'krones_line' && p.tech_ips);
      const scanProfId = curProf ? curProf.id : '';
      const scanIps = curProf ? curProf.tech_ips : '';
      const r = await ubusPollJob('luci.poaui-diag', 'ot_scan', { subnet: sub, profile_id: scanProfId, ips: scanIps });
      if (!r || r.error) {
        out.textContent = (r && r.error) || 'Scan failed';
        return;
      }
      renderOtScanResult(out, r, curProf ? `Technician Pool (${curProf.name})` : `${r.prefix}.x`);
    } catch (e) {
      out.textContent = 'Scan error: ' + e.message;
      toast('Scan error: ' + e.message, 'error');
    }
  });
};

function renderOtScanResult(outEl, r, label) {
  const pDev = r.probe_dev || 'eth1';
  const freeList = r.suggested_free || [];
  const results = Array.isArray(r.results) ? r.results : [];
  let chipsHtml = '';
  if (r.carrier === 0) {
    chipsHtml = '<span class="muted">No Ethernet cable detected on eth1</span>';
  } else if (results.length > 0) {
    chipsHtml = results.map((item, idx) => {
      if (item.free) {
        return `<button class="chip ndc-chip-free mono" data-free-ip="${idx}">${esc(item.ip)} FREE</button>`;
      }
      return `<span class="chip ndc-chip-busy mono" title="${esc(item.mac ? 'MAC ' + item.mac : 'Responded to ARP')}">${esc(item.ip)} IN USE${item.mac ? ' (' + esc(item.mac) + ')' : ''}</span>`;
    }).join('');
  } else {
    chipsHtml = freeList.map((x, idx) =>
      `<button class="chip ndc-chip-free mono" data-free-ip-fb="${idx}">${esc(x)}</button>`
    ).join('') || '<span class="muted">All candidate IPs responded or probe errored</span>';
  }
  const neigh = (r.neighbors || []).map(n => `<code>${esc(n.ip)}</code> <span class="muted sm">(${esc(n.mac)})</span>`).join(', ') || `<span class="muted">None in ${esc(pDev)} ARP cache</span>`;
  outEl.innerHTML = `<div><strong>${esc(label)} on ${esc(pDev)}:</strong><div class="chip-row" style="margin-top:6px;">${chipsHtml}</div></div><div style="margin-top:10px;"><strong>Active ${esc(pDev)} Neighbors:</strong> ${neigh}</div>`;
  outEl.querySelectorAll('[data-free-ip]').forEach(btn => {
    btn.onclick = () => {
      const chosen = results[Number(btn.dataset.freeIp)].ip;
      $('fm-ip').value = chosen;
      updateOtPreview();
      validateOtInputs();
      renderBlueprintNow();
      toast('Selected ' + chosen, 'success', 2200);
    };
  });
  outEl.querySelectorAll('[data-free-ip-fb]').forEach(btn => {
    btn.onclick = () => {
      const chosen = freeList[Number(btn.dataset.freeIpFb)];
      $('fm-ip').value = chosen;
      updateOtPreview();
      validateOtInputs();
      renderBlueprintNow();
      toast('Selected ' + chosen, 'success', 2200);
    };
  });
}

function downloadVncFile(ip, hostLabel) {
  const safeName = String(hostLabel || ip).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 48) || 'krones-hmi';
  const content = `[Connection]\r\nHost=${ip}\r\nPort=5900\r\nFriendlyName=${hostLabel || ip}\r\n`;
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName + '.vnc';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('Downloaded ' + safeName + '.vnc', 'success', 2200);
}

// --- Krones NDC Upload & Line Device Directory ---
function currentNdcSheet() {
  if (!NDC_PARSED || !NDC_PARSED.sheets.length) return null;
  return NDC_PARSED.sheets[NDC_SHEET_IDX] || NDC_PARSED.sheets[0];
}

function renderNdcTechChips() {
  const box = $('ndc-tech-chips');
  if (!box) return;
  if (!NDC_TECH_POOL.length) {
    box.innerHTML = '<span class="muted sm">No technician IPs selected yet — add at least one IP in the subnet.</span>';
    return;
  }
  box.innerHTML = NDC_TECH_POOL.map((ip, idx) => {
    const active = NDC_TECH_SELECTED.includes(ip);
    return `<button type="button" class="chip mono ${active ? 'ndc-chip-free' : ''}" data-ntech="${idx}">${active ? '✓ ' : ''}${esc(ip)}</button>`;
  }).join('');
  box.querySelectorAll('[data-ntech]').forEach(btn => {
    btn.onclick = () => {
      const ip = NDC_TECH_POOL[Number(btn.dataset.ntech)];
      if (NDC_TECH_SELECTED.includes(ip)) NDC_TECH_SELECTED = NDC_TECH_SELECTED.filter(x => x !== ip);
      else NDC_TECH_SELECTED.push(ip);
      renderNdcTechChips();
      const s = currentNdcSheet();
      if (s) $('ndc-m-cnt').textContent = `${s.devices.length} dev • ${NDC_TECH_SELECTED.length} tech`;
    };
  });
}

function renderNdcPreview() {
  const s = currentNdcSheet();
  const prev = $('ndc-preview');
  if (!s || !prev) return;
  prev.classList.remove('hidden');
  const m = s.meta || {};
  $('ndc-m-cust').textContent = [m.customer, m.location].filter(Boolean).join(' • ') || '—';
  $('ndc-m-plant').textContent = [m.plant_nr, m.description].filter(Boolean).join(' • ') || '—';
  const pfx = window.PoaNdc ? PoaNdc.maskToPrefix(s.netmask) : 0;
  $('ndc-m-sub').textContent = `${s.subnet_id || '—'} / ${pfx ? '/' + pfx + ' (' + s.netmask + ')' : s.netmask}`;
  $('ndc-m-gw').textContent = `${s.gateway || 'none'}${s.vlan_id ? ' • VLAN ' + s.vlan_id : ''}`;
  $('ndc-name').value = s.suggested_name || '';
  $('ndc-mask').value = s.netmask || '255.255.255.0';
  $('ndc-gw').value = s.gateway || '';
  $('ndc-routes').value = '';
  // Re-importing the same line updates its profile instead of adding a duplicate
  const twin = ((LAST_STATE.fm && LAST_STATE.fm.profiles) || []).find(p => p.mode === 'krones_line' &&
    p.ot_gateway === (s.gateway || '') && p.ot_netmask === s.netmask &&
    (!s.subnet_id || !p.subnet_id || p.subnet_id === s.subnet_id) && (p.plant_nr || '') === (m.plant_nr || ''));
  $('ndc-overwrite-sel').value = twin ? twin.id : '';
  NDC_TECH_POOL = (s.tech_candidates || []).slice();
  NDC_TECH_SELECTED = (s.tech_ips || []).slice();
  $('ndc-m-cnt').textContent = `${s.devices.length} dev • ${NDC_TECH_SELECTED.length} tech`;
  renderNdcTechChips();

  const warnBox = $('ndc-warnings');
  if (s.warnings && s.warnings.length) {
    warnBox.innerHTML = s.warnings.map(w => `<div>• ${esc(w)}</div>`).join('');
    warnBox.classList.remove('hidden');
  } else {
    warnBox.classList.add('hidden');
  }
  const stMsg = $('ndc-status-msg');
  if (stMsg) stMsg.classList.add('hidden');
}

async function handleNdcFile(file) {
  if (!file || !window.PoaNdc) return;
  try {
    setBanner('ndc-status-msg', `Parsing ${file.name}...`, 'info');
    const buf = await file.arrayBuffer();
    const parsed = await PoaNdc.parseFile(buf, file.name);
    NDC_PARSED = parsed;
    NDC_SHEET_IDX = parsed.primaryIndex || 0;

    const shRow = $('ndc-sheet-row');
    const shSel = $('ndc-sheet-sel');
    if (parsed.sheets.length > 1) {
      shSel.innerHTML = parsed.sheets.map((sh, i) => `<option value="${i}">${esc(sh.sheetName)} (${sh.devices.length} dev, ${sh.tech_ips.length} tech)</option>`).join('');
      shSel.value = String(NDC_SHEET_IDX);
      shRow.classList.remove('hidden');
    } else {
      shRow.classList.add('hidden');
    }
    renderNdcPreview();
    toast(`Parsed ${file.name} (${parsed.sheets[NDC_SHEET_IDX].devices.length} devices, ${parsed.sheets[NDC_SHEET_IDX].tech_ips.length} tech IPs)`, 'success', 4200);
  } catch (e) {
    toast('NDC parse error: ' + (e.message || e), 'error', 6000);
    setBanner('ndc-status-msg', 'Parse error: ' + (e.message || e), 'error');
  }
}

async function saveNdcProfile(autoConnect) {
  const s = currentNdcSheet();
  if (!s) return toast('Upload a Krones NDC file first', 'warn');
  const name = $('ndc-name').value.trim();
  const mask = $('ndc-mask').value.trim();
  const gw = $('ndc-gw').value.trim();
  const routes = $('ndc-routes').value.trim();
  const overwriteId = $('ndc-overwrite-sel').value || '';
  if (!name) return toast('Enter a profile name', 'warn');
  if (!validNetmask(mask)) return toast('Invalid netmask', 'error');
  if (gw && (!validIpv4(gw) || !validHostInSubnet(gw, mask))) return toast('Invalid Line Gateway for netmask', 'error');
  if (!NDC_TECH_SELECTED.length) return toast('Select or add at least one Technician IP', 'warn');
  if (routes) {
    const bad = routes.split(/\s+/).filter(Boolean).find(c => !validCidr(c));
    if (bad) return toast(`Invalid CIDR route: ${bad}`, 'error');
  }

  const primaryIp = NDC_TECH_SELECTED[0];
  const techIpsStr = NDC_TECH_SELECTED.join(' ');
  const probeIpsStr = (s.probe_ips || []).join(' ');
  const subnetId = s.subnet_id || (window.PoaNdc ? PoaNdc.networkAddress(primaryIp, mask) : '');
  const catObj = window.PoaNdc ? PoaNdc.buildCatalogPayload(s, { netmask: mask, gateway: gw, subnet_id: subnetId }) : { meta: s.meta || {}, devices: s.devices || [] };
  const lineJson = JSON.stringify(catObj);
  const cust = (s.meta && s.meta.customer) || '';
  const loc = (s.meta && s.meta.location) || '';
  const plantNr = (s.meta && s.meta.plant_nr) || '';
  const vlanId = (s.meta && s.meta.vlan_id) || '';

  const btn = autoConnect ? $('ndc-save-connect-btn') : $('ndc-save-btn');
  await withBusy(btn, autoConnect ? 'Saving & Scanning...' : 'Saving...', async () => {
    setBanner('ndc-status-msg', 'Saving Krones line profile & device catalog...', 'info');
    const r = await ubus('luci.fieldmode', 'save_profile', {
      name: name,
      mode: 'krones_line',
      ot_ip: primaryIp,
      ot_netmask: mask,
      ot_gateway: gw,
      ot_routes: routes,
      tech_ips: techIpsStr,
      probe_ips: probeIpsStr,
      customer: cust,
      location: loc,
      plant_nr: plantNr,
      vlan_id: vlanId,
      subnet_id: subnetId,
      line_json: lineJson,
      overwrite_id: overwriteId
    });
    if (!r || r.rc !== 0) {
      const msg = (r && r.output) || 'Failed to save NDC profile';
      setBanner('ndc-status-msg', msg, 'error');
      toast(msg, 'error', 5500);
      return;
    }

    const savedId = r.id;
    SELECTED_PROFILE_ID = savedId;
    NDC_DIR_PROFILE_ID = savedId;
    NDC_DIR_CATALOG = { schema_version: 1, id: savedId, meta: catObj.meta, tech_ips: NDC_TECH_SELECTED.slice(), devices: catObj.devices };
    NDC_LAST_LOADED_CAT_ID = savedId;
    renderNdcDirectory();
    setBanner('ndc-status-msg', `Saved '${name}' (${r.devices_count || 0} devices, ${r.tech_ips_count || 0} technician IPs).`, 'success');
    toast(`Saved Krones line '${name}'`, 'success');

    if (autoConnect) {
      LAST_STATE.fm = await ubus('luci.fieldmode', 'status');
      openLineWizard(savedId);
      return;
    }

    refreshSecondary();
  });
}

function updateDirDnsBadge(fm) {
  const b = $('ndc-dir-dns-badge');
  if (!b) return;
  const active = fm && fm.mode === 'krones_line' && fm.active_profile && fm.active_profile === NDC_DIR_PROFILE_ID;
  b.textContent = active ? 'Local DNS: Active' : 'Local DNS: Standby';
  b.className = 'badge mono ' + (active ? 'green' : 'gray');
}

async function inspectLineProfile(p, silent) {
  if (!p || !p.id) return;
  try {
    const r = await ubus('luci.fieldmode', 'get_line_catalog', { id: p.id });
    if (!r || !r.ok || !r.catalog) {
      if (!silent) toast((r && r.error) || 'Catalog not found', 'warn');
      return;
    }
    NDC_DIR_PROFILE_ID = p.id;
    NDC_DIR_CATALOG = r.catalog;
    NDC_DIR_ROLE = 'all';
    document.querySelectorAll('#ndc-role-chips .chip').forEach(c => c.classList.toggle('active', c.dataset.nrole === 'all'));
    renderNdcDirectory();
    if (!silent) $('ndc-dir-card').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    if (!silent) toast('Load catalog error: ' + e.message, 'error');
  }
}

function rolePorts(role) {
  if (role === 'plc') return '102,80';
  if (role === 'hmi') return '5900,80';
  if (role === 'ipc') return '5900,3389,80';
  if (role === 'switch' || role === 'router') return '80,443,22';
  return '80';
}

function roleBadgeClass(role) {
  if (role === 'plc') return 'green';
  if (role === 'hmi') return 'cyan';
  if (role === 'switch' || role === 'router') return 'blue';
  if (role === 'ipc') return 'amber';
  if (role === 'drive') return 'gray';
  return 'gray';
}

function renderNdcDirectory() {
  const card = $('ndc-dir-card');
  if (!card || !NDC_DIR_CATALOG) return;
  card.classList.remove('hidden');
  const m = NDC_DIR_CATALOG.meta || {};
  const tech = NDC_DIR_CATALOG.tech_ips || [];
  const devs = NDC_DIR_CATALOG.devices || [];
  $('ndc-dir-title').textContent = `${m.customer || m.source_file || NDC_DIR_PROFILE_ID} (${devs.length})`;
  $('ndc-dir-meta').textContent = [
    m.plant_nr ? 'Plant ' + m.plant_nr : '',
    m.description || '',
    m.subnet_id ? `${m.subnet_id} / ${m.netmask || ''}` : '',
    m.gateway ? 'GW ' + m.gateway : '',
    m.vlan_id ? 'VLAN ' + m.vlan_id : '',
    tech.length ? `Tech Pool: ${tech[0]}..${tech[tech.length - 1]} (${tech.length})` : ''
  ].filter(Boolean).join(' • ');
  updateDirDnsBadge(LAST_STATE.fm);

  const q = ($('ndc-dir-search').value || '').trim().toLowerCase();
  const filtered = devs.filter(d => {
    if (NDC_DIR_ROLE === 'net') { if (d.role !== 'switch' && d.role !== 'router') return false; }
    else if (NDC_DIR_ROLE === 'oem') { if (d.role !== 'oem' && d.role !== 'energy' && d.role !== 'device') return false; }
    else if (NDC_DIR_ROLE !== 'all' && d.role !== NDC_DIR_ROLE) return false;
    if (!q) return true;
    return [d.ip, d.eq, d.machine, d.desc, d.host, d.role].join(' ').toLowerCase().includes(q);
  });

  const tb = $('ndc-dir-tbody');
  tb.innerHTML = filtered.map((d, idx) => {
    const showVnc = (d.role === 'hmi' || d.role === 'ipc');
    const vncBtns = showVnc
      ? `<a class="btn xs accent" href="vnc://${esc(d.ip)}:5900">VNC ↗</a><button type="button" class="btn xs ghost" data-ndc-dlvnc="${idx}">.vnc</button><button type="button" class="btn xs ghost" data-ndc-copy="${idx}">Copy</button>`
      : '';
    return `
      <tr>
        <td><code class="mono">${esc(d.ip)}</code>${d.real_ip ? `<div class="muted sm mono">real ${esc(d.real_ip)}</div>` : ''}</td>
        <td><span class="badge ${roleBadgeClass(d.role)} mono">${esc((d.role || 'device').toUpperCase())}</span></td>
        <td><strong>${esc(d.machine || d.eq || '—')}</strong>${d.eq && d.machine ? `<div class="muted sm mono">${esc(d.eq)}</div>` : ''}</td>
        <td>${esc(d.desc || '—')}${d.host ? `<div class="muted sm mono">${esc(d.host)}</div>` : ''}</td>
        <td style="white-space:nowrap;">
          <div class="btn-row" style="gap:4px;">
            <button type="button" class="btn xs ghost" data-ndc-probe="${idx}">Probe</button>
            <a class="btn xs ghost" href="http://${esc(d.ip)}" target="_blank" rel="noopener noreferrer">Web ↗</a>
            ${vncBtns}
          </div>
          <div class="ndc-probe-inline" id="ndc-prb-${idx}"></div>
        </td>
      </tr>`;
  }).join('') || '<tr><td colspan="5" class="muted">No matching devices</td></tr>';

  tb.querySelectorAll('[data-ndc-dlvnc]').forEach(btn => {
    btn.onclick = () => {
      const d = filtered[Number(btn.dataset.ndcDlvnc)];
      downloadVncFile(d.ip, d.host || d.machine || d.eq || d.ip);
    };
  });
  tb.querySelectorAll('[data-ndc-copy]').forEach(btn => {
    btn.onclick = () => {
      const d = filtered[Number(btn.dataset.ndcCopy)];
      navigator.clipboard?.writeText(d.ip + ':5900');
      toast('Copied ' + d.ip + ':5900', 'success', 2000);
    };
  });
  tb.querySelectorAll('[data-ndc-probe]').forEach(btn => {
    btn.onclick = async () => {
      const idx = Number(btn.dataset.ndcProbe);
      const d = filtered[idx];
      const outEl = $('ndc-prb-' + idx);
      if (outEl) outEl.innerHTML = '<span class="muted sm">Probing...</span>';
      await withBusy(btn, '...', async () => {
        try {
          const portsStr = rolePorts(d.role);
          const pr = await ubusPollJob('luci.poaui-diag', 'device_probe', { ip: d.ip, ports: portsStr });
          if (!outEl) return;
          if (!pr || pr.error) {
            outEl.innerHTML = `<span class="muted sm">${esc((pr && pr.error) || 'Failed')}</span>`;
            return;
          }
          const pills = [ `<span class="badge ${pr.ping ? 'green' : 'gray'}">ICMP ${pr.ping ? 'OK' : '—'}</span>` ];
          const pMap = pr.ports || {};
          Object.keys(pMap).forEach(port => {
            pills.push(`<span class="badge ${pMap[port] ? 'green' : 'gray'}">:${esc(port)} ${pMap[port] ? 'OPEN' : '—'}</span>`);
          });
          outEl.innerHTML = pills.join('');
        } catch (e) {
          if (outEl) outEl.innerHTML = `<span class="muted sm">${esc(e.message)}</span>`;
        }
      });
    };
  });
}

(function bindNdcUi() {
  const dz = $('ndc-dropzone');
  const inp = $('ndc-file-input');
  if (inp) inp.onchange = (e) => { if (e.target.files && e.target.files[0]) handleNdcFile(e.target.files[0]); inp.value = ''; };
  if (dz) {
    dz.ondragover = (e) => { e.preventDefault(); dz.classList.add('dragover'); };
    dz.ondragleave = () => dz.classList.remove('dragover');
    dz.ondrop = (e) => {
      e.preventDefault();
      dz.classList.remove('dragover');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) handleNdcFile(e.dataTransfer.files[0]);
    };
  }
  const shSel = $('ndc-sheet-sel');
  if (shSel) shSel.onchange = () => { NDC_SHEET_IDX = Number(shSel.value) || 0; renderNdcPreview(); };
  const addBtn = $('ndc-tech-add-btn');
  if (addBtn) addBtn.onclick = () => {
    const ip = $('ndc-tech-add-ip').value.trim();
    const mask = $('ndc-mask').value.trim() || '255.255.255.0';
    const gw = $('ndc-gw').value.trim();
    if (!validIpv4(ip) || !validHostInSubnet(ip, mask)) return toast('Enter a valid host IPv4 in the line subnet', 'error');
    if (gw && ip === gw) return toast('Technician IP cannot equal Gateway', 'error');
    const s = currentNdcSheet();
    if (s && s.subnet_id && !sameSubnet(ip, s.subnet_id, mask)) return toast('IP is outside line subnet ' + s.subnet_id + '/' + mask, 'error');
    if (!NDC_TECH_POOL.includes(ip)) NDC_TECH_POOL.push(ip);
    if (!NDC_TECH_SELECTED.includes(ip)) NDC_TECH_SELECTED.push(ip);
    $('ndc-tech-add-ip').value = '';
    renderNdcTechChips();
    if (s) $('ndc-m-cnt').textContent = `${s.devices.length} dev • ${NDC_TECH_SELECTED.length} tech`;
  };
  const saveBtn = $('ndc-save-btn');
  if (saveBtn) saveBtn.onclick = () => saveNdcProfile(false);
  const saveConnBtn = $('ndc-save-connect-btn');
  if (saveConnBtn) saveConnBtn.onclick = () => saveNdcProfile(true);
  const clrBtn = $('ndc-clear-btn');
  if (clrBtn) clrBtn.onclick = () => {
    NDC_PARSED = null;
    NDC_TECH_POOL = [];
    NDC_TECH_SELECTED = [];
    $('ndc-preview').classList.add('hidden');
    $('ndc-sheet-row').classList.add('hidden');
  };
  const dirSearch = $('ndc-dir-search');
  if (dirSearch) dirSearch.oninput = renderNdcDirectory;
  document.querySelectorAll('#ndc-role-chips .chip').forEach(btn => {
    btn.onclick = () => {
      NDC_DIR_ROLE = btn.dataset.nrole;
      document.querySelectorAll('#ndc-role-chips .chip').forEach(x => x.classList.toggle('active', x === btn));
      renderNdcDirectory();
    };
  });
  const dirScanBtn = $('ndc-dir-scan-btn');
  if (dirScanBtn) dirScanBtn.onclick = async () => {
    if (!NDC_DIR_CATALOG || !(NDC_DIR_CATALOG.tech_ips || []).length) return toast('No technician IPs in this line catalog', 'warn');
    const outEl = $('ndc-dir-scan-out');
    outEl.classList.remove('hidden');
    outEl.textContent = 'Scanning technician pool on eth1...';
    await withBusy(dirScanBtn, 'Scanning...', async () => {
      const ipsStr = NDC_DIR_CATALOG.tech_ips.join(' ');
      const sub = NDC_DIR_CATALOG.tech_ips[0].split('.').slice(0, 3).join('.');
      const r = await ubusPollJob('luci.poaui-diag', 'ot_scan', { subnet: sub, profile_id: NDC_DIR_PROFILE_ID, ips: ipsStr });
      if (!r || r.error) { outEl.textContent = (r && r.error) || 'Scan failed'; return; }
      renderOtScanResult(outEl, r, 'Technician Pool');
    });
  };
})();

$('fm-prof-save').onclick = async () => {
  const name = $('fm-prof-name').value.trim();
  if (!name) return toast('Enter a profile name first', 'warn');
  if (!validateOtInputs()) return toast('Fix invalid OT IP / Netmask / Gateway before saving', 'error');
  try {
    const r = await ubus('luci.fieldmode', 'save_profile', {
      name,
      mode: SELECTED_MODE,
      ot_ip: $('fm-ip').value.trim(),
      ot_netmask: $('fm-mask').value.trim(),
      ot_gateway: SELECTED_MODE === 'krones_line' ? $('fm-gw').value.trim() : '',
      ot_routes: SELECTED_MODE === 'krones_line' ? $('fm-routes').value.trim() : ''
    });
    if (!r || r.rc !== 0) {
      toast((r && r.output) || 'Failed to save profile', 'error', 5000);
      return;
    }
    $('fm-prof-name').value = '';
    toast('Profile saved', 'success');
    refreshSecondary();
  } catch (e) {
    toast('Save profile error: ' + e.message, 'error');
  }
};

// Guided connect / disconnect. Each step is checked on the router before the next one unlocks.
let LINE_RUN = 0; // bumped to cancel whatever the dialog is currently waiting for
const LINE_STEPS = ['Profile', 'Cable out', 'Set address', 'Cable in', 'Check address', 'Test line'];

function lineView(step, msg, kind, buttons) {
  $('line-steps').innerHTML = LINE_STEPS.map((s, i) =>
    `<li class="${i < step ? 'done' : (i === step ? 'now' : '')}">${esc(s)}</li>`).join('');
  $('line-steps').classList.toggle('hidden', step < 0);
  $('line-msg').className = 'line-msg ' + (kind || 'info');
  $('line-msg').textContent = msg;
  $('line-actions').innerHTML = '';
  (buttons || []).forEach(([label, cls, fn]) => {
    const b = document.createElement('button');
    b.className = 'btn ' + cls;
    b.textContent = label;
    b.onclick = fn;
    $('line-actions').appendChild(b);
  });
}

function closeLineModal() {
  LINE_RUN++;
  $('line-modal').classList.add('hidden');
  setTimeout(() => { refreshFast(); refreshSecondary(); }, 300);
}
$('line-close').onclick = closeLineModal;

// Polls fn every 1.5 s until it returns something truthy; null on timeout or cancel
async function lineWait(run, seconds, fn) {
  const end = Date.now() + seconds * 1000;
  while (run === LINE_RUN && Date.now() < end) {
    try {
      const v = await fn();
      if (run !== LINE_RUN) return null;
      if (v) return v;
    } catch (e) {}
    await new Promise(res => setTimeout(res, 1500));
  }
  return null;
}
const lineStatus = () => ubus('luci.poaui', 'overview');
const cableIs = (v) => async () => { const o = await lineStatus(); return Number(o.eth1_link) === v; };

function lineFail(step, reason, p) {
  lineView(step, reason, 'bad', [
    ['Try again', 'ghost', () => runLineWizard(p)],
    ['Disconnect', 'danger', () => disconnectLine()]
  ]);
}

// Line and Machine profiles go through the guided connect; others only fill the form
function connectProfile(p) {
  if (p.has_catalog) inspectLineProfile(p, true);
  if (p.mode === 'krones_line' || p.mode === 'krones_machine') return openLineWizard(p.id);
  SELECTED_MODE = p.mode;
  SELECTED_PROFILE_ID = '';
  updateOtFormVisibility();
  $('fm-apply-btn').click();
}

function openLineWizard(id) {
  const profs = ((LAST_STATE.fm && LAST_STATE.fm.profiles) || []).filter(p => p.mode === 'krones_line' || p.mode === 'krones_machine');
  LINE_RUN++;
  $('line-title').textContent = 'Connect to line';
  $('line-prof-row').classList.remove('hidden');
  $('line-modal').classList.remove('hidden');
  if (!profs.length) {
    $('line-prof-row').classList.add('hidden');
    lineView(0, 'No saved Line or Machine profile. Import the NDC file or save a profile first.', 'bad', []);
    return;
  }
  $('line-prof').innerHTML = profs.map(p => `<option value="${esc(p.id)}">${esc(p.name)} — ${esc(p.ot_ip)}${p.ot_gateway ? ' via ' + esc(p.ot_gateway) : ''}</option>`).join('');
  if (id && profs.some(p => p.id === id)) $('line-prof').value = id;
  lineView(0, 'Pick the line or machine you are standing at.', 'info', [
    ['Next', 'primary', () => runLineWizard(profs.find(p => p.id === $('line-prof').value))]
  ]);
}

async function applyLineProfile(p, ip) {
  const line = p.mode === 'krones_line';
  const r = await ubusPollJob('luci.fieldmode', 'apply', {
    mode: p.mode,
    ot_ip: ip,
    ot_netmask: p.ot_netmask || '255.255.255.0',
    ot_gateway: line ? (p.ot_gateway || '') : '',
    ot_routes: line ? (p.ot_routes || '') : '',
    profile_id: line ? p.id : ''
  });
  window._fmInit = false;
  return r && !r.pending ? r : { rc: 1, output: 'The router did not confirm the mode change' };
}

// Waits until the router owns ip on the line, or reports why it does not
async function waitLineAddress(run, ip) {
  return await lineWait(run, 25, async () => {
    const o = await lineStatus();
    if (Number(o.eth1_link) !== 1) return { err: 'The cable was unplugged.' };
    if (String(o.eth1_ip || '').split('/')[0] === ip) return { ok: true };
    if (/^CONFLICT/.test(o.last_error || '') && o.last_error.includes(ip + ' ')) return { conflict: true };
    return null;
  }) || { err: 'The router could not claim ' + ip + '.' };
}

async function linePlcTargets(p) {
  if (p.has_catalog) {
    try {
      const r = await ubus('luci.fieldmode', 'get_line_catalog', { id: p.id });
      const plcs = ((r && r.catalog && r.catalog.devices) || []).filter(d => d.role === 'plc' && validIpv4(d.ip)).map(d => d.ip);
      if (plcs.length) return plcs.slice(0, 3);
    } catch (e) {}
  }
  const saved = String(p.probe_ips || '').split(/\s+/).filter(validIpv4).filter(ip => ip !== p.ot_gateway);
  if (saved.length) return saved.slice(0, 3);
  return p.mode === 'krones_machine' ? [p.ot_ip.split('.').slice(0, 3).join('.') + '.2'] : [];
}

async function lineAnswers(run, ip) {
  for (let i = 0; i < 2 && run === LINE_RUN; i++) {
    const r = await ubusPollJob('luci.poaui-diag', 'device_probe', { ip: ip, ports: '102' });
    if (r && (r.ping || (r.ports && r.ports['102']))) return true;
  }
  return false;
}

async function runLineWizard(p) {
  if (!p) return;
  const run = ++LINE_RUN;
  const live = () => run === LINE_RUN;
  $('line-prof-row').classList.add('hidden');
  $('line-title').textContent = 'Connect to ' + p.name;
  try {
    lineView(1, 'Unplug the cable from the router\'s WAN port. Leave the LAN port empty or on your laptop, never on the line.', 'info', []);
    if (!await lineWait(run, 300, cableIs(0))) {
      if (live()) lineFail(1, 'The WAN cable is still plugged in.', p);
      return;
    }

    let ip = p.ot_ip;
    lineView(2, `Setting the router to ${ip}...`, 'info', []);
    let r = await applyLineProfile(p, ip);
    if (!live()) return;
    if (r.rc !== 0) return lineFail(2, r.output || 'The mode change failed.', p);

    lineView(3, 'Now plug the line cable into the router\'s WAN port.', 'info', []);
    if (!await lineWait(run, 300, cableIs(1))) {
      if (live()) lineFail(3, 'No cable detected in the WAN port.', p);
      return;
    }

    lineView(4, `Checking that nobody else uses ${ip}...`, 'info', []);
    let a = await waitLineAddress(run, ip);
    if (!live()) return;
    if (a.conflict) {
      lineView(4, `${ip} is already in use. Looking for a free technician address...`, 'warn', []);
      const pool = String(p.tech_ips || '').split(/\s+/).filter(validIpv4);
      if (!pool.length) return lineFail(4, `Unplug the cable. ${ip} is in use and this profile has no other technician address.`, p);
      const sr = await ubusPollJob('luci.poaui-diag', 'ot_scan', { subnet: ip.split('.').slice(0, 3).join('.'), profile_id: p.id, ips: pool.join(' ') });
      if (!live()) return;
      const next = ((sr && sr.suggested_free) || []).find(x => x !== ip);
      if (!next) return lineFail(4, 'Unplug the cable. Every technician address of this profile is in use.', p);
      ip = next;
      lineView(4, `Switching to free address ${ip}...`, 'info', []);
      r = await applyLineProfile(p, ip);
      if (!live()) return;
      if (r.rc !== 0) return lineFail(4, 'Unplug the cable. ' + (r.output || 'The mode change failed.'), p);
      a = await waitLineAddress(run, ip);
      if (!live()) return;
    }
    if (!a.ok) return lineFail(4, 'Unplug the cable. ' + (a.err || `${ip} is in use as well.`), p);

    lineView(5, 'Testing the connection to the line...', 'info', []);
    const gw = p.mode === 'krones_line' ? p.ot_gateway : '';
    if (gw && !await lineAnswers(run, gw)) {
      if (live()) lineFail(5, `Unplug the cable. The gateway ${gw} does not answer: wrong switch port, wrong VLAN or wrong profile.`, p);
      return;
    }
    const plcs = await linePlcTargets(p);
    let plc = '';
    for (const x of plcs) {
      if (!live()) return;
      if (await lineAnswers(run, x)) { plc = x; break; }
    }
    if (!live()) return;
    if (plcs.length && !plc) return lineFail(5, `Unplug the cable. No PLC answers (${plcs.join(', ')}). It may be switched off, or this is the wrong port or profile.`, p);
    if (!plcs.length && !gw) return lineFail(5, 'Unplug the cable. This profile has no gateway or PLC address, so the connection cannot be verified.', p);
    lineView(6, `You can work. Router address ${ip}` + (gw ? `, gateway ${gw} OK` : '') +
      (plc ? `, PLC ${plc} OK.` : '. This profile lists no PLC, so only the gateway was tested.'), 'good', [['Close', 'primary', closeLineModal]]);
  } catch (e) {
    if (live()) lineFail(4, 'Unplug the cable. Lost contact with the router: ' + e.message, p);
  }
}

async function disconnectLine() {
  const run = ++LINE_RUN;
  $('line-title').textContent = 'Disconnect from line';
  $('line-prof-row').classList.add('hidden');
  $('line-modal').classList.remove('hidden');
  lineView(-1, 'Unplug the cable from the router\'s WAN port. The router then returns to Travel mode.', 'info', []);
  if (!await lineWait(run, 300, cableIs(0))) {
    if (run === LINE_RUN) lineView(-1, 'The WAN cable is still plugged in. Nothing was changed.', 'bad', [['Try again', 'primary', disconnectLine]]);
    return;
  }
  lineView(-1, 'Returning to Travel mode...', 'info', []);
  let r;
  try {
    r = await ubusPollJob('luci.fieldmode', 'apply', { mode: 'travel' });
  } catch (e) {
    r = { rc: 1, output: e.message };
  }
  if (run !== LINE_RUN) return;
  window._fmInit = false;
  if (r && r.rc === 0) lineView(-1, 'Disconnected. The router is in Travel mode.', 'good', [['Close', 'primary', closeLineModal]]);
  else lineView(-1, 'Leave the cable unplugged. ' + ((r && r.output) || 'The mode change failed.'), 'bad', [['Try again', 'primary', disconnectLine]]);
}
$('line-connect-btn').onclick = () => openLineWizard(SELECTED_PROFILE_ID);
$('line-disconnect-btn').onclick = disconnectLine;

// L2 Bridge: exactly one laptop may reach the line. Resolves to its MAC, or '' when cancelled.
function pickL2Client() {
  const ov = LAST_STATE.ov || {};
  const clients = (ov.clients || []).filter(c => c.mac);
  if (Number(ov.eth1_link) !== 1) {
    toast('Plug the line cable into the WAN port first. L2 Bridge does not start without it.', 'error', 6000);
    return Promise.resolve('');
  }
  if (!clients.length) {
    toast('No connected laptop found. Connect it to the router first.', 'error', 6000);
    return Promise.resolve('');
  }
  $('l2-client').innerHTML = '<option value="">Choose your laptop...</option>' + clients.map(c =>
    `<option value="${esc(c.mac)}">${esc(c.host)} — ${esc(c.ip)} (${c.conn === 'wifi' ? 'Wi-Fi' : 'wired'}, ${esc(c.mac)})</option>`).join('');
  const saved = (LAST_STATE.fm && LAST_STATE.fm.l2_client) || '';
  if (clients.some(c => c.mac === saved)) $('l2-client').value = saved;
  $('l2-pick').classList.remove('hidden');
  const sync = () => { $('confirm-ok').disabled = !$('l2-client').value; };
  $('l2-client').onchange = sync;
  const answer = showConfirm('Enable L2 PROFINET Bridge?', 'Only the laptop you choose reaches the line; every other device is blocked. The router stops giving out IP addresses, so set a static IP on the laptop. 30 seconds after the cable is unplugged, the router returns to Travel.', 'Enable L2 Bridge', 'danger');
  sync();
  return answer.then(ok => {
    $('l2-pick').classList.add('hidden');
    $('confirm-ok').disabled = false;
    return ok ? $('l2-client').value : '';
  });
}

async function delProfile(id) {
  const ok = await showConfirm('Delete Profile?', 'Remove this saved Krones profile and any uploaded NDC catalog permanently?');
  if (!ok) return;
  await ubus('luci.fieldmode', 'delete_profile', { id });
  if (SELECTED_PROFILE_ID === id) SELECTED_PROFILE_ID = '';
  if (NDC_DIR_PROFILE_ID === id) {
    NDC_DIR_PROFILE_ID = '';
    NDC_DIR_CATALOG = null;
    NDC_LAST_LOADED_CAT_ID = '';
    const card = $('ndc-dir-card');
    if (card) card.classList.add('hidden');
  }
  toast('Profile removed', 'info');
  refreshSecondary();
}

// VPN
function pollTailscaleSettle(targetStates, doneLabel) {
  let tries = 0;
  const tick = async () => {
    tries++;
    try {
      const ts = await ubus('luci.tailscale', 'status');
      LAST_STATE.ts = ts;
      renderTailscaleSummary(ts);
      renderVpn(ts);
      const bs = (ts.data && ts.data.BackendState) || (ts.running ? 'Starting' : 'Stopped');
      if (targetStates.includes(bs) || tries >= 10) {
        setBanner('ts-status-msg', `${doneLabel} (State: ${bs})`, bs === 'Running' ? 'success' : (bs === 'Stopped' ? 'warn' : 'info'));
        return;
      }
      setBanner('ts-status-msg', `Waiting for Tailscale... (State: ${bs})`, 'info');
    } catch (e) {}
    setTimeout(tick, 1500);
  };
  setTimeout(tick, 1200);
}

$('ts-apply-btn').onclick = async () => {
  await withBusy($('ts-apply-btn'), 'Applying...', async () => {
    setBanner('ts-status-msg', 'Applying Tailscale settings...', 'info');
    try {
      const r = await ubus('luci.tailscale', 'apply', {
        exit_node: $('ts-exit-sel').value, accept_routes: $('ts-routes').checked,
        ssh: $('ts-ssh').checked, advertise_exit: $('ts-adv-exit').checked, accept_dns: $('ts-dns').checked
      });
      if (r.rc !== 0) {
        setBanner('ts-status-msg', r.output || 'Tailscale apply failed', 'error');
        return toast(r.output || 'Tailscale apply failed', 'error', 5000);
      }
      window._tsPrefsInit = false;
      toast(r.output || 'Tailscale updated', 'success');
      pollTailscaleSettle(['Running', 'NeedsLogin'], 'Tailscale updated');
    } catch (e) {
      setBanner('ts-status-msg', 'Error: ' + e.message, 'error');
      toast('Tailscale error: ' + e.message, 'error');
    }
  });
};
$('ts-down-btn').onclick = async () => {
  await withBusy($('ts-down-btn'), 'Stopping...', async () => {
    try {
      const r = await ubus('luci.tailscale', 'action', { cmd: 'down' });
      if (r.rc !== 0) {
        setBanner('ts-status-msg', r.output || 'Failed to stop Tailscale', 'error');
        return;
      }
      toast('Tailscale disconnected', 'warn');
      pollTailscaleSettle(['Stopped'], 'Tailscale stopped');
    } catch (e) {
      setBanner('ts-status-msg', 'Error: ' + e.message, 'error');
    }
  });
};
$('ts-restart-btn').onclick = async () => {
  await withBusy($('ts-restart-btn'), 'Restarting...', async () => {
    try {
      const r = await ubus('luci.tailscale', 'action', { cmd: 'restart' });
      if (r.rc !== 0) {
        setBanner('ts-status-msg', r.output || 'Restart failed', 'error');
        return;
      }
      toast('Restarting tailscaled...', 'info');
      pollTailscaleSettle(['Running', 'NeedsLogin'], 'Tailscale restarted');
    } catch (e) {
      setBanner('ts-status-msg', 'Error: ' + e.message, 'error');
    }
  });
};

// Diagnostics (Ping / TCP / DNS / Traceroute)
function setDiagMode(mode) {
  ACTIVE_DIAG_MODE = mode;
  $('diag-mode-ctrl').querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.dmode === mode));
  $('tool-port-wrap').classList.toggle('hidden', mode !== 'tcp');
}
$('diag-mode-ctrl').querySelectorAll('.seg-btn').forEach(b => { b.onclick = () => setDiagMode(b.dataset.dmode); });
setDiagMode('ping');

window.presetTool = function(h, p, mode = 'ping') {
  setDiagMode(mode);
  $('tool-host').value = h;
  $('tool-port').value = p;
  $('tool-run-btn').click();
};

$('tool-run-btn').onclick = async () => {
  const out = $('tool-out');
  out.classList.remove('hidden');
  $('tool-copy-btn').classList.remove('hidden');
  out.textContent = `Running ${ACTIVE_DIAG_MODE.toUpperCase()} diagnostic...`;
  await withBusy($('tool-run-btn'), 'Running...', async () => {
    try {
      const r = await ubusPollJob('luci.poaui-diag', 'tool_test', {
        host: $('tool-host').value.trim(),
        port: ACTIVE_DIAG_MODE === 'tcp' ? $('tool-port').value.trim() : '',
        mode: ACTIVE_DIAG_MODE
      });
      out.textContent = r.output || 'Done';
    } catch (e) {
      out.textContent = 'Error: ' + e.message;
    }
  });
};
$('tool-copy-btn').onclick = () => {
  navigator.clipboard?.writeText($('tool-out').textContent);
  toast('Diagnostic output copied', 'success', 2000);
};

// Live Network & Services Inspector
function renderInspectorTab() {
  if (!LAST_INSPECT) return;
  const isSvc = ACTIVE_INSP_TAB === 'services';
  $('insp-services').classList.toggle('hidden', !isSvc);
  $('insp-pre').classList.toggle('hidden', isSvc);
  if (isSvc) {
    $('insp-services').innerHTML = (LAST_INSPECT.services || []).map(s => `
      <div class="svc-card">
        <div>
          <div class="svc-name">${esc(s.name)}</div>
          <div class="svc-pid mono">PID ${esc(s.pid)}</div>
        </div>
        <span class="badge ${s.running ? 'green' : 'gray'}">${s.running ? 'Running' : 'Stopped'}</span>
      </div>`).join('');
  } else if (ACTIVE_INSP_TAB === 'interfaces') {
    $('insp-pre').textContent = (LAST_INSPECT.interfaces || '') + (LAST_INSPECT.switch_ports ? '\n\n--- Switch Ports ---\n' + LAST_INSPECT.switch_ports : '');
  } else if (ACTIVE_INSP_TAB === 'routes') {
    $('insp-pre').textContent = LAST_INSPECT.routes || 'No routes';
  } else if (ACTIVE_INSP_TAB === 'arp') {
    $('insp-pre').textContent = LAST_INSPECT.arp || 'ARP table empty';
  }
}

async function refreshInspector() {
  try {
    LAST_INSPECT = await ubus('luci.poaui', 'net_inspect');
    renderInspectorTab();
  } catch (e) { toast('Inspector error: ' + e.message, 'error'); }
}
$('insp-refresh-btn').onclick = refreshInspector;
$('insp-tab-ctrl').querySelectorAll('.seg-btn').forEach(b => {
  b.onclick = () => {
    ACTIVE_INSP_TAB = b.dataset.itab;
    $('insp-tab-ctrl').querySelectorAll('.seg-btn').forEach(x => x.classList.toggle('active', x === b));
    if (!LAST_INSPECT) refreshInspector(); else renderInspectorTab();
  };
});

// Live Logs Console (Search + Severity Colors + Auto-Tail + Download)
function renderLogs() {
  const q = $('logs-filter').value.trim().toLowerCase();
  const lines = (LAST_LOGS_RAW || '').split('\n').filter(l => !q || l.toLowerCase().includes(q));
  $('logs-out').innerHTML = lines.length
    ? lines.map(l => {
        let cls = 'log-line';
        if (/err|fail|crit|denied|drop/i.test(l)) cls += ' log-err';
        else if (/warn|timeout|retry/i.test(l)) cls += ' log-warn';
        else if (/up|connected|ready|started|bound/i.test(l)) cls += ' log-ok';
        return `<div class="${cls}">${esc(l)}</div>`;
      }).join('')
    : '<div class="muted">No matching log lines.</div>';
}

async function fetchLogs() {
  const n = Number($('logs-lines').value) || 100;
  const r = await ubus('luci.poaui', 'logs', { lines: n });
  LAST_LOGS_RAW = r.output || '';
  renderLogs();
}
$('logs-refresh-btn').onclick = fetchLogs;
$('logs-lines').onchange = fetchLogs;
$('logs-filter').oninput = renderLogs;
$('logs-auto-btn').onclick = () => {
  if (LOG_AUTO_TIMER) {
    clearInterval(LOG_AUTO_TIMER);
    LOG_AUTO_TIMER = null;
    $('logs-auto-btn').textContent = 'Auto-Tail OFF';
    $('logs-auto-btn').classList.remove('active');
  } else {
    fetchLogs();
    LOG_AUTO_TIMER = setInterval(() => { if (!document.hidden && ACTIVE_TAB === 'system') fetchLogs(); }, 5000);
    $('logs-auto-btn').textContent = 'Auto-Tail ON (5s)';
    $('logs-auto-btn').classList.add('active');
  }
};
$('logs-dl-btn').onclick = () => {
  if (!LAST_LOGS_RAW) return toast('Load logs first', 'warn');
  saveFile('poa-wrt-system.log', LAST_LOGS_RAW, 'text/plain');
};

$('sys-reboot-btn').onclick = async () => {
  const ok = await showConfirm('Reboot Router?', 'The router will restart and return online in ~60 seconds.', 'Reboot Now', 'danger');
  if (!ok) return;
  await ubus('luci.poaui', 'reboot');
  toast('Router is rebooting (~60s)...', 'warn', 8000);
};

// Auto-resume session, once home.js is there too
document.addEventListener('DOMContentLoaded', () => {
  if (SID) ubus('luci.poaui', 'overview').then(showApp).catch(logout);
});

document.querySelectorAll('[data-goto]').forEach(b => { b.addEventListener('click', () => switchTab(b.dataset.goto)); });
document.querySelectorAll('[data-tool]').forEach(b => {
  b.addEventListener('click', () => { const [h, p, m] = b.dataset.tool.split('|'); presetTool(h, p, m); });
});
document.querySelectorAll('.mode-card').forEach(c => {
  c.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); c.click(); } });
});
