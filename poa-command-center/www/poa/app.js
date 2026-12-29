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
let CURRENT_EXIT_NAME = '';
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
let RESTART_AT = 0; // when the person asked for a restart
let LAST_SEEN = '';
let REP_CONNECT = { active: false, joined: false, targetSsid: '', startedAt: 0, hadReload: false, timer: null };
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
  if (type === 'error') ms = Math.max(ms, 7000);
  setTimeout(() => { if (el.parentNode) el.remove(); }, ms);
}

async function copyText(text, done) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) { // not allowed on http pages
    const t = document.createElement('textarea');
    t.value = text;
    document.body.appendChild(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    if (!ok) return toast('This browser does not allow copying. Select the text by hand.', 'error');
  }
  toast(done, 'success', 2000);
}

// While a dialog is open the page behind it cannot be reached, and closing it goes back to where you were
let DIALOG_FROM = null;
const openDialogs = () => document.querySelectorAll('.modal-backdrop:not(.hidden)').length;
function openDialog(id, focusId) {
  if (!openDialogs()) DIALOG_FROM = document.activeElement;
  $(id).classList.remove('hidden');
  $('app-shell').inert = true;
  $(focusId).focus();
}
function closeDialog(id) {
  if ($(id).classList.contains('hidden')) return;
  $(id).classList.add('hidden');
  if (openDialogs()) return;
  $('app-shell').inert = false;
  if (DIALOG_FROM && DIALOG_FROM.isConnected) DIALOG_FROM.focus({ preventScroll: true });
}
function cancelDialogs() {
  closeCmdk();
  if (ACTIVE_CONFIRM_DONE) ACTIVE_CONFIRM_DONE(false);
  if (ACTIVE_TURBO_DONE) ACTIVE_TURBO_DONE(null);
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
    openDialog('confirm-modal', okClass === 'danger' ? 'confirm-cancel' : 'confirm-ok');
    const done = (ok) => {
      ACTIVE_CONFIRM_DONE = null;
      closeDialog('confirm-modal');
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
    $('turbo-modal-prev').textContent = `Turning it off brings back ${prevCountry && prevCountry !== '00' ? countryName(prevCountry) : 'the world default'}.`;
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

    openDialog('turbo-modal', 'turbo-cancel-btn');
    $('turbo-modal').scrollTop = 0;
    const done = (res) => {
      ACTIVE_TURBO_DONE = null;
      closeDialog('turbo-modal');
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

// ms: give up after this time; without it a router that is gone leaves the page waiting for minutes
async function ubus(obj, method, params = {}, ms = 0) {
  let data;
  try {
    const res = await fetch('/ubus', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ms && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'call',
        params: [SID || '00000000000000000000000000000000', obj, method, params]
      })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    data = await res.json();
  } catch (e) { throw new Error('The router did not answer.'); }
  const r = data.result, code = data.error ? data.error.code : (Array.isArray(r) ? r[0] : '?');
  if (code === -32002 || code === 6) {
    logout(RESTART_AT ? 'The router is back. Sign in again.' : 'You were signed out. Sign in again.');
    throw Object.assign(new Error('You are signed out.'), { denied: true });
  }
  if (code !== 0) throw new Error(`The router reported an error (${code}).`);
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
  btn.onclick = () => {
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    btn.textContent = show ? 'Hide' : 'Show';
  };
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

const isOffline = () => FAST_FAILS >= (RESTART_AT ? 1 : 2);
function setLinkHealth(ok) {
  const was = isOffline();
  const dot = $('live-dot');
  const mobDot = document.querySelector('#mobile-topbar .pulse-dot');
  if (ok) {
    FAST_FAILS = 0;
    LAST_SEEN = new Date().toTimeString().slice(0, 5);
    if (was && RESTART_AT) {
      RESTART_AT = 0;
      toast('The router is back.', 'success');
    }
  } else FAST_FAILS++;
  if (RESTART_AT && Date.now() - RESTART_AT > 300000) RESTART_AT = 0;
  const off = isOffline();
  [dot, mobDot].forEach(d => {
    d.classList.toggle('amber', off);
    d.title = off ? 'The router does not answer' : 'The router answers';
  });
  renderStale();
  if (off || was) {
    renderHome();
    renderLine();
  }
}

// Home and Line say it in their title; the other pages, and the guided steps, get a line at the top
const offlineInfo = () => isOffline() ? { seen: LAST_SEEN, restarting: !!RESTART_AT } : null;
function renderStale() {
  const off = offlineInfo(), el = $('stale-note');
  el.classList.toggle('hidden', !off || !(LINE || ['settings', 'system'].includes(ACTIVE_TAB)));
  if (!off) return;
  const st = PoaHome.offlineState(off);
  const txt = `${st.title}. ${st.msg}`;
  if (el.textContent !== txt) el.textContent = txt;
}

wireEye('login-pass-eye', 'login-pass');

// Navigation
const TITLES = {
  overview: 'Home',
  krones: 'Line',
  settings: 'Settings',
  system: 'Tools'
};

// Old names of what is now one row of Settings; the network map and the labels at the top use them
const SETTING_ROWS = { wifi: 'set-wifi', vpn: 'set-ts', turbo: 'set-turbo' };

// The address remembers the page, so reload and the browser's Back button work
const PAGES = { overview: 'home', krones: 'line', settings: 'settings', system: 'tools' };
const pageFromAddress = () => Object.keys(PAGES).find(t => '#' + PAGES[t] === location.hash) || 'overview';
window.addEventListener('popstate', () => {
  if (!SID) return;
  cancelDialogs();
  switchTab(pageFromAddress());
});

window.switchTab = function(tab) {
  if (SETTING_ROWS[tab]) return openSetting(SETTING_ROWS[tab]);
  if (tab !== ACTIVE_TAB) {
    HOME_ASK = HOME_PICK = false;
    window.scrollTo(0, 0);
  }
  ACTIVE_TAB = tab;
  if (location.hash !== '#' + PAGES[tab]) history.pushState(null, '', '#' + PAGES[tab]);
  document.querySelectorAll('.nav-item').forEach(b => {
    const here = b.dataset.tab === (tab === 'system' ? 'settings' : tab);
    b.classList.toggle('active', here);
    if (here) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tab));
  document.querySelector('.main').classList.toggle('at-home', tab === 'overview' || tab === 'krones');
  document.querySelector('.main').classList.toggle('at-settings', tab === 'settings' || tab === 'system');
  // One Wi-Fi picker, used by Home and by Settings
  $(tab === 'settings' ? 'set-pick' : 'home-pick').appendChild($('wifi-pick'));
  renderHome();
  $('page-title').textContent = TITLES[tab];
  document.title = TITLES[tab] + ' - POA-WRT';
  renderStale();
  if (Date.now() - LAST_SEC_TS > 5000) refreshSecondary();
  if (tab === 'krones') {
    renderBlueprintNow();
    renderLine();
  }
  if (tab === 'system' && !LAST_INSPECT) refreshInspector();
};

document.querySelectorAll('.nav-item').forEach(b => b.onclick = () => switchTab(b.dataset.tab));

function showTool(id) {
  switchTab('system');
  $(id).scrollIntoView({ block: 'start' });
}

// Command Palette (Ctrl+K / Cmd+K) with full keyboard navigation
const CMD_ACTIONS = [
  { name: 'Home', hint: 'Page', run: () => switchTab('overview') },
  { name: 'Line', hint: 'Page', run: () => switchTab('krones') },
  { name: 'Settings', hint: 'Page', run: () => switchTab('settings') },
  { name: 'Tools', hint: 'Page', run: () => switchTab('system') },
  { name: 'Change the internet Wi-Fi', hint: 'Settings', run: () => { switchTab('wifi'); runWifiScan(); } },
  { name: "Change the router's Wi-Fi name and password", hint: 'Settings', run: () => openSetting('set-ap') },
  { name: 'Tailscale: on, off and sign-in', hint: 'Settings', run: () => switchTab('vpn') },
  { name: 'Exit node: switch on or off', hint: 'Settings', run: () => toggleExit() },
  { name: 'Check for updates', hint: 'Settings', run: () => { openSetting('set-update'); $('upd-check-btn').click(); } },
  { name: 'Download a support report', hint: 'Settings', run: () => { openSetting('set-backup'); $('rpt-btn').click(); } },
  { name: 'TURBO RF', hint: 'Expert', run: () => { switchTab('turbo'); $('wifi-turbo-btn').click(); } },
  { name: 'What is on the WAN cable? (detect)', hint: 'Line', run: () => openExpert('smart-detect-btn') },
  { name: 'Check the PLC and HMI of a machine', hint: 'Line', run: () => openExpert('fm-probe-btn') },
  { name: 'Find a free address on the line', hint: 'Line', run: () => openExpert('fm-scan-btn') },
  { name: 'Test a connection (ping, TCP, DNS)', hint: 'Tools', run: () => showTool('tool-test') },
  { name: 'Connected devices', hint: 'Tools', run: () => showTool('tool-clients') },
  { name: 'Router health', hint: 'Tools', run: () => showTool('tool-health') },
  { name: 'Network map', hint: 'Tools', run: () => showTool('tool-map') },
  { name: 'Services, addresses and routes', hint: 'Tools', run: () => showTool('tool-inspect') },
  { name: 'System log', hint: 'Tools', run: () => showTool('tool-logs') },
  { name: 'Dark or light theme', hint: 'Page', run: toggleTheme },
  { name: 'Open classic LuCI', hint: 'New tab', run: () => window.open('/cgi-bin/luci/', '_blank') },
  { name: 'Restart the router', hint: 'Settings', run: () => $('sys-reboot-btn').click() }
];

function openCmdk() {
  if (!SID || openDialogs()) return;
  $('cmdk-input').value = '';
  CMDK_IDX = 0;
  renderCmdk('');
  openDialog('cmdk-modal', 'cmdk-input');
}
function closeCmdk() { closeDialog('cmdk-modal'); }
function renderCmdk(q) {
  const f = q.toLowerCase();
  CMDK_FILTERED = CMD_ACTIONS.filter(a => a.name.toLowerCase().includes(f) || a.hint.toLowerCase().includes(f));
  if (CMDK_IDX >= CMDK_FILTERED.length) CMDK_IDX = 0;
  $('cmdk-list').innerHTML = CMDK_FILTERED.map((a, i) =>
    `<button class="cmdk-item${i === CMDK_IDX ? ' kb-active' : ''}" data-idx="${i}"><span>${esc(a.name)}</span><span>${esc(a.hint)}</span></button>`
  ).join('') || '<p class="home-sub cmdk-none">Nothing found. Try another word.</p>';
  $('cmdk-list').querySelectorAll('.cmdk-item').forEach(btn => {
    btn.onclick = () => { closeCmdk(); CMDK_FILTERED[Number(btn.dataset.idx)].run(); };
  });
}
$('cmdk-trigger').onclick = openCmdk;
$('cmdk-close').onclick = closeCmdk;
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
  if (e.key === 'Escape') cancelDialogs();
});

// Auth & Smart Low-CPU Polling (never saturates uhttpd max_requests=3 on MIPS)
let FAST_IN_FLIGHT = false;
let SEC_IN_FLIGHT = false;

function showApp() {
  $('login-screen').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
  const tab = pageFromAddress();
  history.replaceState(null, '', '#' + PAGES[tab]);
  LAST_SEC_TS = Date.now(); // the line below asks for everything, one call after the other
  switchTab(tab);
  refreshFast().then(() => refreshSecondary());
  clearInterval(FAST_TIMER);
  clearInterval(SLOW_TIMER);
  FAST_TIMER = setInterval(() => { if (!document.hidden) refreshFast(); }, 5000);
  SLOW_TIMER = setInterval(() => { if (!document.hidden) refreshSecondary(); }, 30000);
}

function logout(why) {
  cancelDialogs();
  SID = '';
  LAST_STATE_EPOCH = null;
  LINE_RUN++;
  LINE = null;
  window._fmInit = false;
  window._lastActiveMode = '';
  resetSettings();
  sessionStorage.removeItem('poa_sid');
  clearInterval(FAST_TIMER);
  clearInterval(SLOW_TIMER);
  clearInterval(LOG_AUTO_TIMER);
  stopRepeaterMonitor();
  HOME_NET = null;
  HOME_PICK = HOME_ASK = false;
  RESTART_AT = 0;
  setLinkHealth(true);
  LOG_AUTO_TIMER = null;
  $('app-shell').classList.add('hidden');
  $('login-screen').classList.remove('hidden');
  $('login-err').textContent = typeof why === 'string' ? why : '';
  document.title = 'Sign in - POA-WRT';
}
$('logout-btn').onclick = logout;
$('mob-logout-btn').onclick = logout;

$('login-form').onsubmit = async (e) => {
  e.preventDefault();
  $('login-err').textContent = '';
  const user = $('login-user').value.trim();
  const pass = $('login-pass').value;
  if (!user || !pass) {
    $('login-err').textContent = 'Enter your password.';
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
    $('login-err').textContent = err.denied || err.message === 'Invalid' ? 'Wrong password. Try again.'
      : `${err.message} Check that this device is on the router's Wi-Fi or cable.`;
    if (err.denied) $('login-pass').select();
  } finally {
    $('login-btn').disabled = false;
    $('login-btn').textContent = 'Sign in';
  }
};

// Fast 4s poll with in-flight guard
async function refreshFast() {
  if (FAST_IN_FLIGHT) return;
  FAST_IN_FLIGHT = true;
  try {
    const ov = await ubus('luci.poaui', 'overview', {}, 10000);
    setLinkHealth(true);
    LAST_STATE.ov = ov;
    renderOverviewMetrics(ov);
    renderHome();
    renderLine();
    updateBwChart(ov);
    if (window.PoaTopo) PoaTopo.renderLiveTopology($('unifi-topo-wrap'), LAST_STATE);
    if (ov.state_epoch != null) {
      if (LAST_STATE_EPOCH !== null && ov.state_epoch !== LAST_STATE_EPOCH && !SEC_IN_FLIGHT) {
        refreshSecondary();
      }
      LAST_STATE_EPOCH = ov.state_epoch;
    }
  } catch (e) {
    if (SID) setLinkHealth(false);
    console.warn('fast poll:', e.message);
  }
  finally { FAST_IN_FLIGHT = false; }
}

// Secondary poll (sequential to stay gentle on uhttpd max_requests=3!)
async function refreshSecondary() {
  if (SEC_IN_FLIGHT) return;
  SEC_IN_FLIGHT = true;
  try {
    const fm = await ubus('luci.fieldmode', 'status', {}, 20000);
    LAST_STATE.fm = fm;
    renderModeBadges(fm);
    renderKrones(fm);
    renderLine();

    const ts = await ubus('luci.tailscale', 'status', {}, 20000);
    LAST_STATE.ts = ts;
    renderTailscaleSummary(ts);
    renderVpn(ts);

    const rep = await ubus('luci.repeater', 'status', {}, 20000);
    LAST_STATE.rep = rep;
    const ap = await ubus('luci.poaui', 'ap_get', {}, 20000);
    LAST_AP = ap;
    renderRadio(ap);
    renderHome();

    const sm = await ubus('luci.poaui', 'smart_status', {}, 20000);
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
    $('upd-badge').textContent = ov.update_version ? `Version ${ov.update_version} available` : 'v' + ov.poa_version;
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

  const otErr = ACTIVE_ROUTER_MODE !== 'travel' ? (ov.last_error || '') : '';
  $('ot-alert').classList.toggle('hidden', !otErr);
  if ($('ot-alert-msg').textContent !== otErr) $('ot-alert-msg').textContent = otErr;
  const lg = ov.lan_guard || {};
  const lanErr = lg.state === 'isolated' ? `Unplug the cable from the LAN port: it looks like a production line (${lg.reason}). The line belongs in the WAN port. The LAN port works again after you unplug it.` : '';
  $('lan-alert').classList.toggle('hidden', !lanErr);
  if ($('lan-alert-msg').textContent !== lanErr) $('lan-alert-msg').textContent = lanErr;

  const ban = $('smart-banner');
  if (ov.smart_needs_action && ov.smart_recommended) {
    $('smart-banner-title').textContent = 'The WAN cable looks like: ' + (MODE_NAMES[ov.smart_recommended] || ov.smart_recommended);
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
  $('kpi-mode').textContent = label;
  $('kpi-mode-tag').textContent = mode === 'travel' ? 'WAN' : 'OT';
  $('kpi-mode-tag').className = 'badge ' + col;
}

function renderTailscaleSummary(ts) {
  const d = ts.data || {};
  const exitIp = (d.ExitNodeStatus && d.ExitNodeStatus.TailscaleIPs && d.ExitNodeStatus.TailscaleIPs[0]) ? d.ExitNodeStatus.TailscaleIPs[0].split('/')[0] : '';
  CURRENT_EXIT = exitIp;

  let exitName = exitIp;
  if (exitIp && d.Peer) {
    Object.values(d.Peer).forEach(p => {
      if (p.TailscaleIPs && p.TailscaleIPs[0] === exitIp && p.HostName) exitName = p.HostName;
    });
  }

  CURRENT_EXIT_NAME = exitName;
}

function stopRepeaterMonitor() {
  clearTimeout(REP_CONNECT.timer);
  REP_CONNECT.timer = null;
  REP_CONNECT.active = false;
  homeJoin(null);
}

function renderRadio(ap) {
  const isTurbo = !!ap.turbo;
  $('turbo-state-badge').textContent = isTurbo ? 'On' : 'Off';
  $('turbo-state-badge').className = 'badge ' + (isTurbo ? 'turbo' : 'gray');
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
      renderRadio(LAST_AP);
      renderSettings();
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
      renderRadio(LAST_AP);
      renderSettings();
      toast(r.output || 'TURBO RF disabled', 'success', 4500);
      setTimeout(() => { refreshFast(); refreshSecondary(); }, 5500);
    } catch (e) {
      toast('Error disabling Turbo RF: ' + e.message, 'error');
    } finally {
      $('wifi-turbo-btn').disabled = false;
    }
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

// What is wrong with a line's addresses, or ''
function otInputError(mode, ip, mask, gw, routes) {
  let msg = '';
  if (!validIpv4(ip)) msg = 'Invalid Technician IPv4 address (e.g. 192.168.0.240).';
  else if (!validNetmask(mask)) msg = 'Invalid contiguous Netmask (e.g. 255.255.255.0, /1 to /30).';
  else if (!validHostInSubnet(ip, mask)) msg = 'Technician IP must be a valid host address (not network or broadcast).';
  else if (mode === 'krones_line' && gw) {
    if (!validIpv4(gw)) msg = 'Invalid Line Gateway IPv4 address.';
    else if (!validHostInSubnet(gw, mask)) msg = 'Line Gateway must be a valid host address.';
    else if (!sameSubnet(ip, gw, mask)) msg = 'Line Gateway must be inside the same subnet as Technician IP.';
    else if (gw === ip) msg = 'Line Gateway cannot equal Technician IP.';
  }
  if (!msg && mode === 'krones_line' && routes) {
    const bad = routes.split(/\s+/).filter(Boolean).find(c => !validCidr(c));
    if (bad) msg = `Invalid CIDR in Extra Line Subnets: '${bad}' (e.g. 10.50.0.0/16).`;
  }
  return msg;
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
  const msg = otInputError(SELECTED_MODE, ip, mask, gw, routes);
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

}

function renderVpn(ts) {
  const d = ts.data || {};
  const self = d.Self || {};
  const peers = d.Peer || {};

  $('ts-ip').textContent = (self.TailscaleIPs && self.TailscaleIPs[0]) || '—';
  $('ts-dnsname').textContent = (self.DNSName || '—').replace(/\.$/, '');
  $('ts-host').textContent = (self.HostName || '—') + (self.Relay ? (' • DERP ' + self.Relay.toUpperCase()) : '');
  $('ts-ver').textContent = ts.version || '—';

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
    }
  });
  const chosenExit = preferredExit || firstOnlineExit || firstAnyExit;
  DEFAULT_EXIT_IP = chosenExit ? chosenExit.ip : '';
  DEFAULT_EXIT_NAME = chosenExit ? chosenExit.name : '';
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

// Actions
$('refresh-btn').onclick = () => withBusy($('refresh-btn'), 'Refreshing...', async () => {
  await refreshFast();
  await refreshSecondary();
  if (FAST_FAILS) toast('The router did not answer.', 'error');
});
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
function toggleExit() {
  if (!CURRENT_EXIT && !DEFAULT_EXIT_IP) {
    toast('No device in your tailnet offers itself as an exit node.', 'warn');
    return;
  }
  applyTailscaleWithExit(CURRENT_EXIT ? '' : DEFAULT_EXIT_IP);
}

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
  const btn = $('spec-scan-btn');
  btn.disabled = true;
  btn.textContent = 'Scanning...';
  $('spec-ap-count').textContent = 'Scanning...';
  try {
    const r = await ubusPollJob('luci.repeater', 'scan');
    const raw = (r.results || []).filter(x => x.ssid);
    LAST_SCAN_APS = raw;
    $('spec-ap-count').textContent = raw.length + ' access points';

    renderSpectrumPanel();
  } catch (e) { toast('Scan error: ' + e.message, 'error'); }
  finally {
    SCAN_IN_FLIGHT = false;
    renderHome();
    btn.disabled = false;
    btn.textContent = 'Scan channels';
  }
}

$('spec-scan-btn').onclick = runWifiScan;
$('spec-apply-best').onclick = async () => {
  if (!LAST_BEST_CH) return;
  await withBusy($('spec-apply-best'), 'Switching...', async () => {
    const rep = LAST_STATE.rep || {};
    const repLocked = !!rep.connected;
    const r = await ubus('luci.poaui', 'ap_set', { channel: String(LAST_BEST_CH) });
    if (r.rc !== 0) {
      setBanner('radio-msg', r.output || 'Failed to switch channel', 'error');
      return toast(r.output || 'Channel switch failed', 'error');
    }
    if (repLocked) {
      const msg = `Saved Ch ${LAST_BEST_CH} in config — radio0 stays locked on Ch ${LAST_AP.live_channel || '?'} while Repeater "${rep.ssid || 'upstream'}" is connected. It activates after Disconnect.`;
      setBanner('radio-msg', msg, 'warn');
      toast(msg, 'warn', 6000);
    } else {
      setBanner('radio-msg', `Switching AP to Channel ${LAST_BEST_CH} (radio reload ~5s)...`, 'info');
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

// Follows an attempt to join until it works, fails or takes too long; Home and Settings show it
function startRepeaterMonitor(targetSsid) {
  stopRepeaterMonitor();
  REP_CONNECT.active = true;
  REP_CONNECT.targetSsid = targetSsid;
  REP_CONNECT.startedAt = Date.now();
  REP_CONNECT.hadReload = false;
  REP_CONNECT.joined = false;
  homeJoin('busy', targetSsid);

  const poll = async () => {
    if (!REP_CONNECT.active) return;
    const elapsed = Date.now() - REP_CONNECT.startedAt;
    // Once the Wi-Fi is joined, the router may still have to find an access point that gives an address
    if (elapsed >= (REP_CONNECT.joined ? 90000 : 30000)) {
      stopRepeaterMonitor();
      homeJoin(REP_CONNECT.joined ? 'no_address' : 'timeout', targetSsid);
      return;
    }
    try {
      const rep = await ubus('luci.repeater', 'status');
      if (!REP_CONNECT.active) return;
      LAST_STATE.rep = rep;
      setLinkHealth(true);
      if (elapsed >= 2500 && rep.state === 'dhcp') REP_CONNECT.joined = true;
      const isOldAp = rep.connected && rep.ssid && rep.ssid !== targetSsid && !REP_CONNECT.hadReload;
      if (elapsed < 2500 || isOldAp) {
        homeJoin('busy', targetSsid, 1);
      } else if (rep.state === 'connected' && (rep.ssid === targetSsid || elapsed >= 4000)) {
        stopRepeaterMonitor();
        homeJoin('checking', rep.ssid || targetSsid);
        toast(`Connected to "${rep.ssid || targetSsid}"`, 'success', 5000);
        refreshFast();
        refreshSecondary();
        return;
      } else if (rep.state === 'waiting' && elapsed >= 15000) {
        stopRepeaterMonitor();
        toast(waitingText(rep), 'warn', 6000);
        refreshFast();
        return;
      } else if (rep.state === 'auth_failed') {
        stopRepeaterMonitor();
        homeJoin(/rejected/.test(rep.error_hint || '') ? 'rejected' : 'refused', targetSsid);
        return;
      } else {
        if (!rep.connected) REP_CONNECT.hadReload = true;
        homeJoin('busy', targetSsid, { starting: 1, scanning: 2, authenticating: 2, handshake: 3, dhcp: 4 }[rep.state] || 2);
      }
    } catch (e) {
      REP_CONNECT.hadReload = true;
      setLinkHealth(false);
    }
    if (REP_CONNECT.active) REP_CONNECT.timer = setTimeout(poll, 1500);
  };
  REP_CONNECT.timer = setTimeout(poll, 1200);
}

// Starts joining a network and follows it. Returns '' once started, or what is wrong.
async function joinWifi(net) {
  const { ssid, password, encryption, channel, bssid, macaddr } = net;
  if (!ssid) return 'Enter or select an upstream Wi-Fi network first.';
  if (encryption === 'none') {
    // Anybody can open a network with a known name, and joining it would replace the saved password
    if (isSavedNet(ssid, false) && !await showConfirm(`Join '${ssid}' without a password?`,
      'The network you saved with this name has a password. This one is open and may belong to somebody else. Joining it replaces the saved one.', 'Join anyway')) {
      return 'Cancelled. Nothing was changed.';
    }
  } else {
    if (!password && !isSavedNet(ssid)) return 'Enter the Wi-Fi password.';
    if (password && (password.length < 8 || password.length > 63)) return 'The Wi-Fi password has 8 to 63 characters.';
  }
  try {
    const r = await ubus('luci.repeater', 'connect', { ssid, password, encryption, channel, bssid, macaddr });
    if (r.rc !== 0) return r.output || 'Failed to start repeater connection.';
  } catch (e) { return e.message; }
  startRepeaterMonitor(ssid);
  return '';
}

$('rep-disc-btn').onclick = async () => {
  stopRepeaterMonitor();
  await withBusy($('rep-disc-btn'), 'Disconnecting...', async () => {
    try {
      const r = await ubus('luci.repeater', 'disconnect');
      toast(r.output || 'Disconnected', r.rc === 0 ? 'info' : 'error', 5000);
      setTimeout(() => { refreshFast(); refreshSecondary(); }, 3500);
    } catch (e) { toast(e.message, 'error'); }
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
$('smart-banner-apply').onclick = () => switchTab('krones'); // the guided steps, not a direct switch

document.querySelectorAll('.mode-card').forEach(c => {
  c.onclick = () => {
    SELECTED_MODE = c.dataset.mode;
    document.querySelectorAll('.mode-card').forEach(x => { x.classList.toggle('selected', x === c); x.setAttribute('aria-pressed', x === c ? 'true' : 'false'); });
    updateOtFormVisibility();
  };
});

$('fm-apply-btn').onclick = async () => {
  LINE_TESTED = null; // a test of the previous connection says nothing about this one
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
        copyText(r.hmi_ip + ':5900', 'Copied ' + r.hmi_ip + ':5900');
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
    setBanner('ndc-status-msg', `Saved '${name}' (${r.devices_count || 0} devices, ${r.tech_ips_count || 0} technician IPs).`, 'success');
    toast(`Saved Krones line '${name}'`, 'success');

    if (autoConnect) {
      LAST_STATE.fm = await ubus('luci.fieldmode', 'status');
      openLinePanel('');
      const p = (LAST_STATE.fm.profiles || []).find(x => x.id === savedId);
      if (p) connectProfile(p);
      return;
    }

    refreshSecondary();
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

// L2 Bridge: exactly one laptop may reach the line. Resolves to its MAC, or '' when cancelled.
function pickL2Client() {
  const ov = LAST_STATE.ov || {};
  const clients = (ov.clients || []).filter(c => c.mac);
  if (Number(ov.eth1_link) !== 1) {
    toast('Plug the line cable into the WAN port first. L2 PROFINET does not start without it.', 'error', 6000);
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
  const answer = showConfirm('Turn L2 PROFINET on?', 'Only the laptop you choose reaches the line; every other device is blocked. The router stops giving out IP addresses, so set a static IP on the laptop. 30 seconds after the cable is unplugged, the router returns to Travel.', 'Turn on', 'danger');
  $('l2-client').focus();
  sync();
  return answer.then(ok => {
    $('l2-pick').classList.add('hidden');
    $('confirm-ok').disabled = false;
    return ok ? $('l2-client').value : '';
  });
}

async function delProfile(id) {
  const ok = await showConfirm('Delete this line?', 'Its addresses and its device list are removed from the router for good.', 'Delete');
  if (!ok) return;
  try {
    const r = await ubus('luci.fieldmode', 'delete_profile', { id });
    if (r.rc) return toast(r.output || 'The line was not deleted.', 'error');
  } catch (e) { return toast(e.message, 'error'); }
  if (SELECTED_PROFILE_ID === id) SELECTED_PROFILE_ID = '';
  if (NDC_DIR_PROFILE_ID === id) {
    NDC_DIR_PROFILE_ID = '';
    NDC_DIR_CATALOG = null;
    NDC_LAST_LOADED_CAT_ID = '';
  }
  toast('Line deleted', 'info');
  refreshSecondary();
}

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
  copyText($('tool-out').textContent, 'Copied');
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
  const ok = await showConfirm('Restart the router?', 'Everyone on it is offline for about a minute.', 'Restart', 'danger');
  if (!ok) return;
  try {
    await ubus('luci.poaui', 'reboot');
    RESTART_AT = Date.now();
    toast('The router restarts. It is back in about a minute.', 'warn', 8000);
  } catch (e) { toast(e.message, 'error'); }
};

// Auto-resume session, once home.js is there too
document.addEventListener('DOMContentLoaded', () => {
  // No answer is not the same as signed out: open the page and let it say so
  if (SID) ubus('luci.poaui', 'overview', {}, 10000).then(showApp).catch(() => { if (SID) showApp(); });
});

document.querySelectorAll('[data-goto]').forEach(b => { b.addEventListener('click', () => switchTab(b.dataset.goto)); });
document.querySelectorAll('[data-tool]').forEach(b => {
  b.addEventListener('click', () => { const [h, p, m] = b.dataset.tool.split('|'); presetTool(h, p, m); });
});
document.querySelectorAll('.mode-card').forEach(c => {
  c.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); c.click(); } });
});
