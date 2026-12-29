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
$('set-theme-btn').onclick = toggleTheme;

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
  el.classList.toggle('hidden', !off || !(LINE || ROW_PAGES.includes(ACTIVE_TAB)));
  if (!off) return;
  const st = PoaHome.offlineState(off);
  const txt = `${st.title}. ${st.msg}`;
  if (el.textContent !== txt) el.textContent = txt;
}

wireEye('login-pass-eye', 'login-pass');

// Navigation
const TITLES = {
  overview: 'Home',
  wifi: 'Wi-Fi',
  vpn: 'VPN',
  krones: 'Line',
  system: 'Router'
};

// The address remembers the page, so reload and the browser's Back button work
const PAGES = { overview: 'home', wifi: 'wifi', vpn: 'vpn', krones: 'line', system: 'router' };
const ROW_PAGES = ['wifi', 'vpn', 'system']; // the pages made of rows that open
const pageFromAddress = () => Object.keys(PAGES).find(t => '#' + PAGES[t] === location.hash) || 'overview';
window.addEventListener('popstate', () => {
  if (!SID) return;
  cancelDialogs();
  switchTab(pageFromAddress());
});

window.switchTab = function(tab) {
  if (tab !== ACTIVE_TAB) {
    HOME_ASK = HOME_PICK = false;
    window.scrollTo(0, 0);
  }
  ACTIVE_TAB = tab;
  if (location.hash !== '#' + PAGES[tab]) history.pushState(null, '', '#' + PAGES[tab]);
  document.querySelectorAll('.nav-item').forEach(b => {
    const here = b.dataset.tab === tab;
    b.classList.toggle('active', here);
    if (here) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tab));
  document.querySelector('.main').classList.toggle('at-home', tab === 'overview' || tab === 'krones');
  document.querySelector('.main').classList.toggle('at-settings', ROW_PAGES.includes(tab));
  // One Wi-Fi picker, used by Home and by Wi-Fi
  $(tab === 'wifi' ? 'set-pick' : 'home-pick').appendChild($('wifi-pick'));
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

// Command Palette (Ctrl+K / Cmd+K) with full keyboard navigation
// words: what people may type for it besides the name
const CMD_ACTIONS = [
  { name: 'Home', hint: 'Page', run: () => switchTab('overview') },
  { name: 'Wi-Fi', hint: 'Page', words: 'internet network', run: () => switchTab('wifi') },
  { name: 'VPN', hint: 'Page', words: 'tailscale wireguard homelab', run: () => switchTab('vpn') },
  { name: 'Line', hint: 'Page', words: 'krones machine plc connect', run: () => switchTab('krones') },
  { name: 'Router', hint: 'Page', words: 'settings tools', run: () => switchTab('system') },
  { name: 'Connect to a machine with an address', hint: 'Line', words: 'quick ip 192.168.0.240 profinet technician krones', run: () => { switchTab('krones'); if (LINE) return; $('line-saved').open = true; $('lq-ip').focus(); } },
  { name: 'Change the internet Wi-Fi', hint: 'Wi-Fi', words: 'hotel airplane plane network scan', run: () => { openSetting('set-wifi'); runWifiScan(); } },
  { name: 'Open the sign-in page of this Wi-Fi', hint: 'Home', words: 'hotel captive portal login airplane plane', run: () => HOME_ACTS.portal[1]() },
  { name: "Change the router's Wi-Fi name and password", hint: 'Wi-Fi', words: 'ssid key', run: () => openSetting('set-ap') },
  { name: 'Tailscale: on, off and sign-in', hint: 'VPN', words: 'vpn homelab login', run: () => openSetting('set-ts') },
  { name: () => CURRENT_EXIT ? `Exit node: stop using ${CURRENT_EXIT_NAME}` : 'Exit node: choose', hint: 'VPN', words: 'vpn homelab traffic direct', run: () => CURRENT_EXIT ? applyTailscaleWithExit('') : openSetting('set-exit') },
  { name: 'Reach my home network (accept routes)', hint: 'VPN', words: 'subnet homelab nas printer tailscale options ssh', run: () => openSetting('set-tsopt') },
  { name: 'My Tailscale devices', hint: 'VPN', words: 'peers online server tailnet', run: () => openSetting('set-peers') },
  { name: 'Channel and power', hint: 'Wi-Fi', words: 'radio quiet scan', run: () => openSetting('set-radio') },
  { name: 'WireGuard: status and setup', hint: 'VPN', words: 'vpn homelab wg', run: () => openSetting('set-wg') },
  { name: 'Check for updates', hint: 'Router', words: 'version firmware', run: () => { openSetting('set-update'); $('upd-check-btn').click(); } },
  { name: 'Download a support report', hint: 'Router', words: 'help problem', run: () => { openSetting('tool-report'); $('rpt-btn').click(); } },
  { name: 'Download a backup', hint: 'Router', words: 'save settings', run: () => openSetting('set-backup') },
  { name: 'TURBO RF', hint: 'Wi-Fi', words: 'power', run: () => { openSetting('set-turbo'); $('wifi-turbo-btn').click(); } },
  { name: 'What is on the WAN cable? (detect)', hint: 'Line', run: () => openExpert('smart-detect-btn') },
  { name: 'Check the PLC and HMI of a machine', hint: 'Line', run: () => openExpert('exp-probe') },
  { name: 'Find a free address on the line', hint: 'Line', words: 'ip', run: () => openExpert('exp-scan') },
  { name: 'Test a connection (ping, TCP, DNS)', hint: 'Router', run: () => openSetting('tool-test') },
  { name: 'Connected devices', hint: 'Wi-Fi', words: 'clients', run: () => openSetting('tool-clients') },
  { name: 'Router health', hint: 'Router', words: 'cpu memory', run: () => openSetting('tool-health') },
  { name: 'Network map', hint: 'Router', run: () => openSetting('tool-map') },
  { name: 'Services, addresses and routes', hint: 'Router', run: () => openSetting('tool-inspect') },
  { name: 'System log', hint: 'Router', run: () => openSetting('tool-logs') },
  { name: 'Dark or light theme', hint: 'Page', run: toggleTheme },
  { name: 'Open classic LuCI', hint: 'New tab', run: () => window.open('/cgi-bin/luci/', '_blank') },
  { name: 'Restart the router', hint: 'Router', words: 'reboot', run: () => $('sys-reboot-btn').click() },
  { name: 'Sign out', hint: 'Page', words: 'logout', run: () => logout() }
];
const cmdName = (a) => typeof a.name === 'function' ? a.name() : a.name;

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
  CMDK_FILTERED = CMD_ACTIONS.filter(a => [cmdName(a), a.hint, a.words].join(' ').toLowerCase().includes(f));
  if (CMDK_IDX >= CMDK_FILTERED.length) CMDK_IDX = 0;
  $('cmdk-list').innerHTML = CMDK_FILTERED.map((a, i) =>
    `<button type="button" role="option" id="cmdk-${i}" aria-selected="${i === CMDK_IDX}" class="cmdk-item${i === CMDK_IDX ? ' kb-active' : ''}" data-idx="${i}"><span>${esc(cmdName(a))}</span><span>${esc(a.hint)}</span></button>`
  ).join('') || '<p class="home-sub cmdk-none">Nothing found. Try another word.</p>';
  $('cmdk-input').setAttribute('aria-activedescendant', CMDK_FILTERED.length ? 'cmdk-' + CMDK_IDX : '');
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
  resetTools();
  sessionStorage.removeItem('poa_sid');
  clearInterval(FAST_TIMER);
  clearInterval(SLOW_TIMER);
  stopRepeaterMonitor();
  HOME_NET = null;
  HOME_PICK = HOME_ASK = false;
  RESTART_AT = 0;
  setLinkHealth(true);
  $('app-shell').classList.add('hidden');
  $('login-screen').classList.remove('hidden');
  $('login-err').textContent = typeof why === 'string' ? why : '';
  document.title = 'Sign in - POA-WRT';
}
$('logout-btn').onclick = logout;
$('set-logout-btn').onclick = logout;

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
    $('login-err').textContent = err.denied || err.message === 'Invalid' ? 'Wrong user name or password.'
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
    renderMap();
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

    renderMap();
  } catch (e) { console.warn('secondary poll:', e.message); }
  finally { SEC_IN_FLIGHT = false; }
}

const MODE_NAMES = {
  travel: 'Travel',
  krones_line: 'Line',
  krones_machine: 'Machine',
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
  if (ov.hw_model) $('side-model').textContent = ov.hw_model.replace(/^GL\.iNet\s*/i, '');
  if (ov.poa_version) {
    $('side-ver').textContent = 'v' + ov.poa_version;
    $('upd-badge').textContent = ov.update_version ? `Version ${ov.update_version} available` : 'v' + ov.poa_version;
  }
  $('nav-turbo-dot').classList.toggle('hidden', !ov.wifi_turbo);
  $('side-rf').textContent = (ov.wifi_turbo ? 'TURBO ' : '') + (ov.wifi_txpower || '—') + ' dBm';
  renderTools(ov);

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
    $('wg-badge').textContent = 'Not connected';
    $('wg-badge').className = 'badge amber';
  } else {
    $('wg-badge').textContent = 'Not set up';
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
      sdBadge.textContent = 'On';
      sdBadge.className = 'badge green';
    } else if (!sd.enabled) {
      sdBadge.textContent = 'Off';
      sdBadge.className = 'badge gray';
    } else {
      sdBadge.textContent = 'Paused (' + (sd.reason || 'idle') + ')';
      sdBadge.className = 'badge amber';
    }
    const activeSummary = (sd.sites || []).map(x => `${x.domain}: ${x.server}`);
    if (sd.ts_domain && sd.ts_dns) activeSummary.push(`${sd.ts_domain}: ${sd.ts_dns}`);
    $('sdns-summary').textContent = activeSummary.length ? activeSummary.join(', ') : 'No names set up yet.';
    if (!window._sdnsInit) {
      $('sdns-enabled').checked = sd.enabled !== false;
      renderDnsSites(sd.sites || []);
      $('sdns-ts-domain').value = sd.ts_domain || '';
      $('sdns-ts-dns').value = sd.ts_dns || '';
      window._sdnsInit = true;
    }
  }

  const otErr = ACTIVE_ROUTER_MODE !== 'travel' ? PoaHome.lineProblem(ov, (LAST_STATE.fm || {}).ot_ip) : '';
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

}

function renderModeBadges(fm) {
  ACTIVE_ROUTER_MODE = fm.mode || 'travel';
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
  $('wifi-turbo-btn-txt').textContent = isTurbo ? 'Turn TURBO RF off' : 'Turn TURBO RF on';

  $('rf-country').textContent = (ap.live_country || ap.country || '—') + (isTurbo ? ' (36 dBm cap)' : '');
  $('rf-country').className = 'mono' + (isTurbo ? ' turbo-txt' : '');
  $('rf-txpower').textContent = (ap.live_txpower || '—') + ' dBm' + (ap.live_txpower_mw && ap.live_txpower_mw !== '—' ? ` (${ap.live_txpower_mw} mW)` : '');
  $('rf-max-txp').textContent = (ap.max_txpower || '20') + ' dBm (Ch 1–' + (ap.max_channel || 11) + ')';
  const chLabel = (ap.live_channel && ap.channel && ap.channel !== 'auto' && String(ap.live_channel) !== String(ap.channel))
    ? `Ch ${ap.live_channel} (saved: ${ap.channel}), ${ap.htmode || 'HT20'}`
    : `Ch ${ap.live_channel || ap.channel || '—'} • ${ap.htmode || 'HT20'}`;
  $('rf-chan-live').textContent = chLabel;
  $('rf-noise').textContent = (ap.noise || '—') + ' dBm';
  $('rf-dist-live').textContent = ap.distance > 0 ? (ap.distance + ' m') : 'Normal';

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
      if (r.rc !== 0) { toast(r.output || 'The router refused this.', 'error', 5000); return; }
      LAST_AP = { ...LAST_AP, turbo: true, country: 'PA', live_country: 'PA', distance: Number(consent.distance) || 0 };
      renderRadio(LAST_AP);
      renderSettings();
      toast('TURBO RF is on', 'turbo', 5500);
      setTimeout(() => { refreshFast(); refreshSecondary(); }, 5500);
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      $('wifi-turbo-btn').disabled = false;
    }
  } else {
    $('wifi-turbo-btn').disabled = true;
    try {
      const r = await ubus('luci.poaui', 'wifi_turbo', { enable: false, agreed: false });
      if (r.rc) return toast(r.output || 'The router refused this. TURBO RF is still on.', 'error');
      LAST_AP = { ...LAST_AP, turbo: false, country: r.country || LAST_AP.prev_country || '00', live_country: r.country || '00', distance: Number(r.distance) || 0 };
      renderRadio(LAST_AP);
      renderSettings();
      toast('TURBO RF is off', 'success', 4500);
      setTimeout(() => { refreshFast(); refreshSecondary(); }, 5500);
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      $('wifi-turbo-btn').disabled = false;
    }
  }
};

function renderBlueprintNow() {
  if (!window.PoaTopo) return;
  const isLive = SELECTED_MODE === ACTIVE_ROUTER_MODE;
  $('bp-stage-badge').textContent = isLive ? 'This is how it works now' : 'This is how it would work';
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
  if (!validIpv4(ip)) msg = 'Your address is not valid. Example: 192.168.0.240.';
  else if (!validNetmask(mask)) msg = 'The netmask is not valid. Example: 255.255.255.0.';
  else if (!validHostInSubnet(ip, mask)) msg = 'Your address is the first or last of this network, which no device may use.';
  else if (mode === 'krones_line' && gw) {
    if (!validIpv4(gw)) msg = 'The gateway is not a valid address.';
    else if (!validHostInSubnet(gw, mask)) msg = 'The gateway is the first or last address of this network, which no device may use.';
    else if (!sameSubnet(ip, gw, mask)) msg = 'The gateway and your address are not in the same network.';
    else if (gw === ip) msg = 'The gateway and your address are the same.';
  }
  if (!msg && mode === 'krones_line' && routes) {
    const bad = routes.split(/\s+/).filter(Boolean).find(c => !validCidr(c));
    if (bad) msg = `'${bad}' is not a network. Example: 10.50.0.0/16.`;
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
    ? 'The router needs no address in this mode. Set a static address on your laptop.'
    : 'Travel needs no addresses.';
  $('fm-save-box').classList.toggle('hidden', m === 'travel' || m === 'krones_l2');
  updateOtPreview();
  validateOtInputs();
  renderBlueprintNow();
}

function updateOtPreview() {
  const ip = $('fm-ip').value.trim();
  const parts = ip.split('.');
  if (parts.length === 4) {
    const pfx = parts.slice(0, 3).join('.');
    $('ot-preview-pill').textContent = SELECTED_MODE === 'krones_machine' ? `The PLC is usually at ${pfx}.2 and the HMI at ${pfx}.250.` : '';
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
  setText('ev-mode', MODE_NAMES[fm.mode] || '');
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
    owSel.innerHTML = '<option value="">A new line</option>' + lineProfs.map(p =>
      `<option value="${esc(p.id)}">Replace ${esc(p.name)}</option>`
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
  $('ts-host').textContent = (self.HostName || '—') + (self.Relay ? (', relay ' + self.Relay.toUpperCase()) : '');
  $('ts-ver').textContent = ts.version || '—';

  LAST_PEERS = Object.keys(peers).map(k => peers[k]).sort((a, b) => {
    if (a.Online !== b.Online) return a.Online ? -1 : 1;
    return (a.HostName || '').localeCompare(b.HostName || '');
  });

  const onlineCnt = LAST_PEERS.filter(p => p.Online).length;
  $('peers-online-badge').textContent = `${onlineCnt} of ${LAST_PEERS.length} online`;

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
      ? `<button class="btn xs ${isCurExit ? 'accent' : 'ghost'}" data-set-exit="${esc(isCurExit ? '' : ip)}">${isCurExit ? 'Stop using' : 'Use as exit'}</button>`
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
  $('ts-peers-tbody').innerHTML = rows.join('') || '<tr><td colspan="6" class="muted">No device found.</td></tr>';
  $('ts-peers-tbody').querySelectorAll('[data-set-exit]').forEach(btn => {
    btn.onclick = () => applyTailscaleWithExit(btn.dataset.setExit);
  });
}
$('peer-filter').oninput = (e) => renderPeersTable(e.target.value);
$('peer-online-chip').onclick = () => {
  PEER_ONLINE_ONLY = !PEER_ONLINE_ONLY;
  $('peer-online-chip').classList.toggle('active', PEER_ONLINE_ONLY);
  $('peer-online-chip').setAttribute('aria-pressed', String(PEER_ONLINE_ONLY));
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
  await withBusy(btn, 'Saving...', async () => {
    setBanner('sdns-msg', 'Saving...', 'info');
    try {
      const r = await ubus('luci.poaui', 'split_dns_set', {
        enabled,
        sites,
        ts_domain,
        ts_dns
      });
      if (r && r.rc === 0) {
        window._sdnsInit = false;
        setBanner('sdns-msg', 'Saved.', 'success');
        refreshFast();
      } else {
        setBanner('sdns-msg', (r && r.output) || 'The router refused this.', 'error');
      }
    } catch (e) {
      setBanner('sdns-msg', NO_ANSWER, 'error');
    }
  });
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
    btn.textContent = `Save channel ${sp.bestChannel} for later`;
    btn.title = `The router has one radio and follows '${rep.ssid || 'the internet Wi-Fi'}'. Channel ${sp.bestChannel} is used after you disconnect from it.`;
  } else {
    btn.textContent = `Use channel ${sp.bestChannel}, the quietest`;
    btn.title = '';
  }
}

let SCAN_IN_FLIGHT = false;
let LAST_SCAN_AT = 0;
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
    LAST_SCAN_AT = Date.now();
    $('spec-ap-count').textContent = raw.length + ' access points';

    renderSpectrumPanel();
  } catch (e) { toast(e.message, 'error'); }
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
    let r;
    try {
      r = await ubus('luci.poaui', 'ap_set', { channel: String(LAST_BEST_CH) });
    } catch (e) { return setBanner('radio-msg', NO_ANSWER, 'error'); }
    if (r.rc !== 0) return setBanner('radio-msg', r.output || 'The router refused this.', 'error');
    if (repLocked) {
      const msg = `Saved. The router stays on channel ${LAST_AP.live_channel || '?'} while it is connected to '${rep.ssid || 'the internet Wi-Fi'}', and uses channel ${LAST_BEST_CH} after that.`;
      setBanner('radio-msg', msg, 'info');
    } else {
      setBanner('radio-msg', `Switching to channel ${LAST_BEST_CH}. The Wi-Fi drops for about 5 seconds.`, 'info');
    }
    setTimeout(() => { refreshFast(); refreshSecondary(); }, 4500);
  });
};

$('rep-rand-mac').onclick = () => {
  const bytes = [0x02, ...Array.from({ length: 5 }, () => Math.floor(Math.random() * 256))];
  $('rep-mac').value = bytes.map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  toast('Random address filled in', 'info', 2200);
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
  if (!ssid) return 'Choose a Wi-Fi first.';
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
    if (r.rc !== 0) return r.output || 'The router could not start connecting.';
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
  idle: 'Not checked yet',
  no_cable: 'No cable',
  wan_dhcp: 'A network with internet',
  krones_line: 'A production line',
  krones_machine: 'A single machine',
  unknown_ot_silent: 'Unknown, nothing answers'
};

function renderSmartMode(sm) {
  if (!sm) return;
  const pol = sm.policy || 'suggest';
  const st = sm.state || {};
  const stopped = pol !== 'off' && sm.daemon_running === false;
  setText('ev-auto', stopped ? 'Not running' : ({ auto: 'On', suggest: 'Only suggests', off: 'Off' }[pol] || pol));
  $('ev-auto').classList.toggle('bad', stopped);
  $('smart-policy-ctrl').querySelectorAll('.seg-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.spol === pol);
    b.setAttribute('aria-pressed', String(b.dataset.spol === pol));
  });
  $('smart-revert-chk').checked = sm.revert_unplug !== false;

  $('sm-link').textContent = st.eth1_carrier === 1 ? 'Plugged in' : 'No cable';
  $('sm-type').textContent = SMART_TYPE_LABELS[st.detected_type] || st.detected_type || '—';
  $('sm-rec').textContent = st.recommended_mode ? (MODE_NAMES[st.recommended_mode] || st.recommended_mode) : '—';
  $('sm-conf').textContent = ({ high: 'Sure', medium: 'Fairly sure', low: 'Not sure' }[st.confidence] || '—');
  $('sm-act').textContent = st.action_taken || '—';
  $('sm-evidence').textContent = st.evidence || 'Plug a cable into the WAN port, then press Detect. The router only listens and asks; L2 PROFINET never starts by itself.';

  const hasConflict = (st.recommended_mode === 'krones_line' || st.recommended_mode === 'krones_machine') && !st.suggested_ip;
  const diffLine = st.recommended_mode === 'krones_line' && ACTIVE_ROUTER_MODE === 'krones_line' && st.suggested_gw && st.suggested_gw !== ((LAST_STATE.fm && LAST_STATE.fm.ot_gateway) || '');
  const needsApply = !!(st.recommended_mode && st.confidence && st.confidence !== 'none' && !hasConflict && (st.recommended_mode !== ACTIVE_ROUTER_MODE || diffLine));
  const applyBtn = $('smart-apply-rec-btn');
  applyBtn.classList.toggle('hidden', !needsApply);
  if (needsApply) applyBtn.textContent = 'Switch to ' + (MODE_NAMES[st.recommended_mode] || st.recommended_mode);

  const hist = st.history || [];
  $('smart-history').innerHTML = hist.length
    ? hist.map(h => {
        const dt = h.ts ? new Date(h.ts * 1000).toLocaleTimeString() : '—';
        return `<div class="home-row"><span class="home-row-txt"><strong>${esc(SMART_TYPE_LABELS[h.type] || h.type)}</strong><span class="home-sub">${esc([dt, h.action].filter(Boolean).join(', '))}</span></span></div>`;
      }).join('')
    : '<p class="home-row home-sub">Nothing yet.</p>';
}

async function saveSmartConfig(policy, revert) {
  try {
    const r = await ubus('luci.poaui', 'smart_config', { policy, revert_unplug: revert });
    toast(r.rc ? (r.output || 'The router refused this.') : 'Saved', r.rc ? 'error' : 'success', 2600);
    LAST_SEC_TS = 0;
    refreshFast();
    refreshSecondary();
  } catch (e) {
    toast(e.message, 'error');
    renderSmartMode(LAST_SMART); // the switches show what the router has
  }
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
  await withBusy(btn, 'Looking...', async () => {
  try {
    const r = await ubusPollJob('luci.poaui-diag', 'smart_detect', { apply: false });
    if (r.state) {
      LAST_SMART.state = r.state;
      renderSmartMode(LAST_SMART);
      toast('On the WAN cable: ' + (SMART_TYPE_LABELS[r.state.detected_type] || r.state.detected_type), 'info', 3500);
    } else toast(r.pending ? 'This takes longer than usual. Look again in a moment.' : (r.output || 'The router found nothing.'), 'warn');
    LAST_SEC_TS = 0;
    refreshFast();
  } catch (e) { toast(e.message, 'error'); }
  });
};

async function applySmartRecommendation() {
  const st = (LAST_SMART && LAST_SMART.state) || {};
  const rec = st.recommended_mode || LAST_STATE.ov.smart_recommended;
  if (!rec) return;
  if ((rec === 'krones_line' || rec === 'krones_machine') && !st.suggested_ip) {
    toast('The address is in use. Choose a free one yourself first.', 'error', 5500);
    return;
  }
  let l2Client = '';
  if (rec === 'krones_l2') {
    l2Client = await pickL2Client();
    if (!l2Client) return;
  }
  setBanner('fm-status-msg', `Switching to ${MODE_NAMES[rec] || rec}...`, 'info');
  $('exp-mode').open = true;
  $('exp-mode').scrollIntoView({ block: 'start' });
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
    setBanner('fm-status-msg', e.message + ' Look at the status above before you try again.', 'error');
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
  if (!validateOtInputs()) return $('fm-ip').focus();
  let l2Client = '';
  if (SELECTED_MODE === 'krones_l2') {
    l2Client = await pickL2Client();
    if (!l2Client) return;
  }
  await withBusy($('fm-apply-btn'), 'Switching...', async () => {
    setBanner('fm-status-msg', `Switching to ${MODE_NAMES[SELECTED_MODE] || SELECTED_MODE}. The router first checks that nobody else has the address...`, 'info');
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
      setBanner('fm-status-msg', e.message + ' Look at the status above before you try again.', 'error');
    }
  });
};

// The network both rows ask about: what was typed there, or else the last address on a line
function rowAddress(id, err) {
  const ip = $(id).value.trim() || (LAST_STATE.fm || {}).ot_ip || '192.168.0.240';
  $(err).textContent = validIpv4(ip) ? '' : 'This address is not valid. Example: 192.168.0.240.';
  return validIpv4(ip) ? ip : '';
}
$('probe-other').onclick = () => openSetting('tool-test');

$('probe-form').onsubmit = async (e) => {
  e.preventDefault();
  const ip = rowAddress('probe-ip', 'probe-err');
  if (!ip) return;
  const out = $('fm-probe-out');
  out.classList.remove('hidden');
  out.innerHTML = '<p class="home-sub">Asking the PLC and the HMI...</p>';
  await withBusy($('fm-probe-btn'), 'Checking...', async () => {
    try {
      const r = await ubusPollJob('luci.fieldmode', 'probe', { ot_ip: ip });
      if (!r || r.error) {
        out.innerHTML = `<p class="home-sub">${esc((r && r.error) || 'The check did not run.')}</p>`;
        return;
      }
      const warnHtml = r.warning
        ? `<div class="alert warn" style="grid-column:1 / -1;margin:0 0 8px 0;">${esc(r.warning)}</div>`
        : '';
      const pill = (ok, t) => `<span class="badge ${ok ? 'green' : 'gray'}">${t}: ${ok ? 'answers' : 'no answer'}</span>`;
      out.innerHTML = warnHtml + `
      <div class="probe-card">
        <div class="probe-head"><strong>PLC</strong><code>${esc(r.plc_ip)}</code></div>
        <div class="btn-row" style="margin-bottom:8px;">${pill(r.plc_ping,'Ping')} ${pill(r.plc_s7,'S7/102')} ${pill(r.plc_http,'HTTP/80')}</div>
        <a class="btn sm ghost" href="http://${esc(r.plc_ip)}" target="_blank" rel="noopener noreferrer">Open its web page</a>
      </div>
      <div class="probe-card">
        <div class="probe-head"><strong>HMI (VNC)</strong><code>${esc(r.hmi_ip)}</code></div>
        <div class="btn-row" style="margin-bottom:8px;">${pill(r.hmi_ping,'Ping')} ${pill(r.hmi_vnc,'VNC/5900')}</div>
        <div class="btn-row">
          <a class="btn sm ghost" href="vnc://${esc(r.hmi_ip)}:5900">Open VNC</a>
          <button class="btn sm ghost" id="dl-vnc-btn">VNC file</button>
          <button class="btn sm ghost" id="copy-vnc-btn">Copy address</button>
        </div>
      </div>`;
      const dlBtn = $('dl-vnc-btn');
      if (dlBtn) dlBtn.onclick = () => downloadVncFile(r.hmi_ip, 'Krones-HMI');
      const copyBtn = $('copy-vnc-btn');
      if (copyBtn) copyBtn.onclick = () => {
        copyText(r.hmi_ip + ':5900', 'Copied ' + r.hmi_ip + ':5900');
      };
    } catch (e) {
      out.innerHTML = `<p class="home-sub">${esc(e.message)}</p>`;
    }
  });
};

$('scan-form').onsubmit = async (e) => {
  e.preventDefault();
  const ip = rowAddress('scan-ip', 'scan-err');
  if (!ip) return;
  const out = $('fm-scan-out');
  out.classList.remove('hidden');
  out.textContent = 'Asking which addresses are in use...';
  await withBusy($('fm-scan-btn'), 'Looking...', async () => {
    try {
      const sub = ip.split('.').slice(0, 3).join('.');
      // On a whole line only the addresses of the technician may be used
      const on = lineProfile();
      const curProf = on && on.mode === 'krones_line' && on.tech_ips && on.ot_ip.startsWith(sub + '.') ? on : null;
      const scanProfId = curProf ? curProf.id : '';
      const scanIps = curProf ? curProf.tech_ips : '';
      const r = await ubusPollJob('luci.poaui-diag', 'ot_scan', { subnet: sub, profile_id: scanProfId, ips: scanIps });
      if (!r || r.error) {
        out.textContent = (r && r.error) || 'The check did not run.';
        return;
      }
      renderOtScanResult(out, r, curProf ? `Technician addresses of ${curProf.name}` : `${sub}.x`, curProf);
    } catch (e) {
      out.textContent = e.message;
    }
  });
};

// A chosen address goes into 'Connect with an address'; nothing connects before the person presses Connect
function pickFreeAddress(ip, p) {
  const line = p && p.mode === 'krones_line';
  $('lq-ip').value = ip;
  $('lq-ip').dataset.touched = '1';
  $('lq-mask').value = p ? p.ot_netmask || '' : '';
  $('lq-gw').value = line ? p.ot_gateway || '' : '';
  $('lq-routes').value = line ? p.ot_routes || '' : '';
  $('line-saved').open = true;
  $('line-quick').scrollIntoView({ block: 'center' });
  toast(ip + ' is filled in. Press Connect to use it.', 'success', 4000);
}

function renderOtScanResult(outEl, r, label, p) {
  const pDev = r.probe_dev || 'eth1';
  const freeList = r.suggested_free || [];
  const results = Array.isArray(r.results) ? r.results : [];
  let chipsHtml = '';
  if (r.carrier === 0) {
    chipsHtml = '<span class="muted">There is no cable in the WAN port.</span>';
  } else if (results.length > 0) {
    chipsHtml = results.map((item, idx) => {
      if (item.free) {
        return `<button class="chip ndc-chip-free mono" data-free-ip="${idx}">${esc(item.ip)}, free</button>`;
      }
      return `<span class="chip ndc-chip-busy mono" title="${esc(item.mac ? 'MAC ' + item.mac : 'Responded to ARP')}">${esc(item.ip)}, in use${item.mac ? ' (' + esc(item.mac) + ')' : ''}</span>`;
    }).join('');
  } else {
    chipsHtml = freeList.map((x, idx) =>
      `<button class="chip ndc-chip-free mono" data-free-ip-fb="${idx}">${esc(x)}</button>`
    ).join('') || '<span class="muted">No free address found.</span>';
  }
  const neigh = (r.neighbors || []).map(n => `<code>${esc(n.ip)}</code> <span class="muted sm">(${esc(n.mac)})</span>`).join(', ') || `<span class="muted">None seen yet</span>`;
  outEl.innerHTML = `<div><strong>${esc(label)}</strong><p class="home-sub">Press a free address to use it.</p><div class="chip-row" style="margin-top:6px;">${chipsHtml}</div></div><div style="margin-top:10px;"><strong>Devices seen on this port (${esc(pDev)}):</strong> ${neigh}</div>`;
  outEl.querySelectorAll('[data-free-ip]').forEach(btn => {
    btn.onclick = () => {
      const chosen = results[Number(btn.dataset.freeIp)].ip;
      pickFreeAddress(chosen, p);
    };
  });
  outEl.querySelectorAll('[data-free-ip-fb]').forEach(btn => {
    btn.onclick = () => {
      const chosen = freeList[Number(btn.dataset.freeIpFb)];
      pickFreeAddress(chosen, p);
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
    box.innerHTML = '<span class="muted sm">No address yet. Add at least one that belongs to you.</span>';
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
      if (s) $('ndc-m-cnt').textContent = ndcCount(s);
    };
  });
}

const ndcCount = (s) => `Devices: ${s.devices.length}. Your addresses: ${NDC_TECH_SELECTED.length}.`;

function renderNdcPreview() {
  const s = currentNdcSheet();
  const prev = $('ndc-preview');
  if (!s || !prev) return;
  prev.classList.remove('hidden');
  const m = s.meta || {};
  $('ndc-m-cust').textContent = [m.customer, m.location].filter(Boolean).join(', ') || '—';
  $('ndc-m-plant').textContent = [m.plant_nr, m.description].filter(Boolean).join(', ') || '—';
  const pfx = window.PoaNdc ? PoaNdc.maskToPrefix(s.netmask) : 0;
  $('ndc-m-sub').textContent = `${s.subnet_id || '—'}${pfx ? '/' + pfx : ''} (${s.netmask})`;
  $('ndc-m-gw').textContent = `${s.gateway || 'None'}${s.vlan_id ? ', VLAN ' + s.vlan_id : ''}`;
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
  $('ndc-m-cnt').textContent = ndcCount(s);
  renderNdcTechChips();

  const warnBox = $('ndc-warnings');
  if (s.warnings && s.warnings.length) {
    warnBox.innerHTML = s.warnings.map(w => `<p>${esc(w)}</p>`).join('');
    warnBox.classList.remove('hidden');
  } else {
    warnBox.classList.add('hidden');
  }
  const stMsg = $('ndc-status-msg');
  if (stMsg) stMsg.classList.add('hidden');
}

function clearNdc() {
  NDC_PARSED = null;
  NDC_TECH_POOL = [];
  NDC_TECH_SELECTED = [];
  $('ndc-file-input').value = '';
  $('ndc-preview').classList.add('hidden');
  $('ndc-sheet-row').classList.add('hidden');
  hideBanner('ndc-status-msg');
}

async function handleNdcFile(file) {
  if (!file || !window.PoaNdc) return;
  try {
    setBanner('ndc-status-msg', `Reading ${file.name}...`, 'info');
    const buf = await file.arrayBuffer();
    const parsed = await PoaNdc.parseFile(buf, file.name);
    NDC_PARSED = parsed;
    NDC_SHEET_IDX = parsed.primaryIndex || 0;

    const shRow = $('ndc-sheet-row');
    const shSel = $('ndc-sheet-sel');
    if (parsed.sheets.length > 1) {
      shSel.innerHTML = parsed.sheets.map((sh, i) => `<option value="${i}">${esc(sh.sheetName)} (${sh.devices.length} devices)</option>`).join('');
      shSel.value = String(NDC_SHEET_IDX);
      shRow.classList.remove('hidden');
    } else {
      shRow.classList.add('hidden');
    }
    renderNdcPreview();
  } catch (e) {
    // Nothing of an earlier file may stay on screen: it would be saved under the wrong name
    clearNdc();
    setBanner('ndc-status-msg', `This file could not be read. Choose the Excel or CSV file as Krones exported it. (${e.message || e})`, 'error');
  }
}

async function saveNdcProfile(autoConnect) {
  const s = currentNdcSheet();
  if (!s) return toast('Choose the Krones network file first', 'warn');
  const name = $('ndc-name').value.trim();
  const mask = $('ndc-mask').value.trim();
  const gw = $('ndc-gw').value.trim();
  const routes = $('ndc-routes').value.trim();
  const overwriteId = $('ndc-overwrite-sel').value || '';
  if (!name) return toast('Enter a name for the line', 'warn');
  if (!validNetmask(mask)) return toast('The netmask is not valid.', 'error');
  if (gw && (!validIpv4(gw) || !validHostInSubnet(gw, mask))) return toast('The gateway does not fit the netmask.', 'error');
  if (!NDC_TECH_SELECTED.length) return toast('Choose at least one address of your own', 'warn');
  if (routes) {
    const bad = routes.split(/\s+/).filter(Boolean).find(c => !validCidr(c));
    if (bad) return toast(`'${bad}' is not a network. Example: 10.50.0.0/16.`, 'error');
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
  await withBusy(btn, 'Saving...', async () => {
    setBanner('ndc-status-msg', 'Saving...', 'info');
    let r;
    try { r = await ubus('luci.fieldmode', 'save_profile', {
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
    }); } catch (e) { r = { rc: 1, output: e.message }; }
    if (!r || r.rc !== 0) {
      const msg = (r && r.output) || 'The line was not saved.';
      setBanner('ndc-status-msg', msg, 'error');
      return;
    }

    const savedId = r.id;
    SELECTED_PROFILE_ID = savedId;
    NDC_DIR_PROFILE_ID = savedId;
    NDC_DIR_CATALOG = { schema_version: 1, id: savedId, meta: catObj.meta, tech_ips: NDC_TECH_SELECTED.slice(), devices: catObj.devices };
    NDC_LAST_LOADED_CAT_ID = savedId;
    setBanner('ndc-status-msg', `Saved '${name}'. Devices: ${r.devices_count || 0}. Your addresses: ${r.tech_ips_count || 0}.`, 'success');
    toast(`Saved '${name}'`, 'success');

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
    if (!validIpv4(ip) || !validHostInSubnet(ip, mask)) return toast('This address is not valid on this line.', 'error');
    if (gw && ip === gw) return toast('This is the address of the gateway.', 'error');
    const s = currentNdcSheet();
    if (s && s.subnet_id && !sameSubnet(ip, s.subnet_id, mask)) return toast(`This address is outside the line (${s.subnet_id} / ${mask}).`, 'error');
    if (!NDC_TECH_POOL.includes(ip)) NDC_TECH_POOL.push(ip);
    if (!NDC_TECH_SELECTED.includes(ip)) NDC_TECH_SELECTED.push(ip);
    $('ndc-tech-add-ip').value = '';
    renderNdcTechChips();
    if (s) $('ndc-m-cnt').textContent = ndcCount(s);
  };
  const saveBtn = $('ndc-save-btn');
  if (saveBtn) saveBtn.onclick = () => saveNdcProfile(false);
  const saveConnBtn = $('ndc-save-connect-btn');
  if (saveConnBtn) saveConnBtn.onclick = () => saveNdcProfile(true);
  const clrBtn = $('ndc-clear-btn');
  if (clrBtn) clrBtn.onclick = clearNdc;
  const dirScanBtn = $('ndc-dir-scan-btn');
  if (dirScanBtn) dirScanBtn.onclick = async () => {
    if (!NDC_DIR_CATALOG || !(NDC_DIR_CATALOG.tech_ips || []).length) return toast('This line file lists no technician addresses.', 'warn');
    const outEl = $('ndc-dir-scan-out');
    outEl.classList.remove('hidden');
    outEl.textContent = 'Asking which addresses are in use...';
    await withBusy(dirScanBtn, 'Scanning...', async () => {
      const ipsStr = NDC_DIR_CATALOG.tech_ips.join(' ');
      const sub = NDC_DIR_CATALOG.tech_ips[0].split('.').slice(0, 3).join('.');
      let r;
      try { r = await ubusPollJob('luci.poaui-diag', 'ot_scan', { subnet: sub, profile_id: NDC_DIR_PROFILE_ID, ips: ipsStr }); }
      catch (e) { outEl.textContent = e.message; return; }
      if (!r || r.error) { outEl.textContent = (r && r.error) || 'Scan failed'; return; }
      renderOtScanResult(outEl, r, 'Technician addresses', ((LAST_STATE.fm || {}).profiles || []).find(x => x.id === NDC_DIR_PROFILE_ID));
    });
  };
})();

$('fm-prof-save').onclick = async () => {
  const name = $('fm-prof-name').value.trim();
  if (!name) return toast('Enter a name for the line first', 'warn');
  if (SELECTED_MODE === 'travel') return toast('Choose a line or a machine above first. Travel is not a line.', 'warn');
  if (!validateOtInputs()) return $('fm-ip').focus();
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
      toast((r && r.output) || 'The line was not saved.', 'error', 5000);
      return;
    }
    $('fm-prof-name').value = '';
    toast('Line saved', 'success');
    refreshSecondary();
  } catch (e) {
    toast(e.message, 'error');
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
