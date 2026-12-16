'use strict';

let SID = sessionStorage.getItem('poa_sid') || '';
let SELECTED_MODE = 'travel';
let PROX_EXIT_IP = '100.100.10.10';
let CURRENT_EXIT = '';
let POLL_TIMER = null;

const $ = (id) => document.getElementById(id);

function toast(msg, ms = 3500) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), ms);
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
    if (data.error.code === -32002) {
      logout();
      throw new Error('Session expired');
    }
    throw new Error(data.error.message || 'ubus error');
  }
  const r = data.result;
  if (!Array.isArray(r) || r[0] !== 0) {
    if (r && r[0] === 6) { logout(); throw new Error('Access denied'); }
    throw new Error('RPC failed (' + (r ? r[0] : '?') + ')');
  }
  return r[1] || {};
}

function fmtUptime(s) {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return (d ? d + 'd ' : '') + h + 'h ' + m + 'm';
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// Theme
const savedTheme = localStorage.getItem('poa_theme') || 'dark';
document.documentElement.setAttribute('data-theme', savedTheme);
$('theme-toggle').onclick = () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('poa_theme', next);
};

// Navigation
const TITLES = {
  overview: ['Overview', 'Live router telemetry & network topology'],
  wifi: ['Wi-Fi & Internet', 'Manage Repeater uplink and POA-WRT Access Point'],
  krones: ['Krones OT Workbench', 'Safe industrial modes, ARP guard & PLC/HMI diagnostics'],
  vpn: ['VPN & Tailscale', 'Tailnet mesh, Exit Node switcher & Kernel WireGuard'],
  system: ['System & Tools', 'Field diagnostics, power & advanced OpenWrt access']
};

window.switchTab = function(tab) {
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tab));
  $('page-title').textContent = TITLES[tab][0];
  $('page-sub').textContent = TITLES[tab][1];
};

document.querySelectorAll('.nav-item').forEach(b => {
  b.onclick = () => switchTab(b.dataset.tab);
});

// Auth
function showApp() {
  $('login-screen').classList.add('hidden');
  $('app-shell').classList.remove('hidden');
  refreshAll();
  clearInterval(POLL_TIMER);
  POLL_TIMER = setInterval(refreshAll, 6000);
}

function logout() {
  SID = '';
  sessionStorage.removeItem('poa_sid');
  clearInterval(POLL_TIMER);
  $('app-shell').classList.add('hidden');
  $('login-screen').classList.remove('hidden');
}

$('logout-btn').onclick = logout;

$('login-form').onsubmit = async (e) => {
  e.preventDefault();
  $('login-err').textContent = '';
  try {
    const r = await ubus('session', 'login', {
      username: $('login-user').value.trim(),
      password: $('login-pass').value
    });
    if (!r.ubus_rpc_session) throw new Error('Invalid credentials');
    SID = r.ubus_rpc_session;
    sessionStorage.setItem('poa_sid', SID);
    $('login-pass').value = '';
    showApp();
  } catch (err) {
    $('login-err').textContent = 'Login failed: check password';
  }
};

// Data refresh
const MODE_NAMES = {
  travel: 'Travel Mode',
  krones_line: 'Krones Line',
  krones_machine: 'Krones Machine',
  krones_l2: 'L2 PROFINET'
};

async function refreshAll() {
  try {
    const [ov, fm, ts, rep, ap] = await Promise.all([
      ubus('luci.poaui', 'overview'),
      ubus('luci.fieldmode', 'status'),
      ubus('luci.tailscale', 'status'),
      ubus('luci.repeater', 'status'),
      ubus('luci.poaui', 'ap_get')
    ]);
    renderOverview(ov, fm, ts);
    renderWifi(rep, ap);
    renderKrones(fm);
    renderVpn(ts, ov);
  } catch (e) {
    console.warn('Refresh error:', e.message);
  }
}

function renderOverview(ov, fm, ts) {
  const mode = fm.mode || 'travel';
  const modeLabel = MODE_NAMES[mode] || mode;
  $('top-mode-pill').textContent = modeLabel;
  $('top-mode-pill').className = 'pill ' + (mode === 'travel' ? 'blue' : (mode === 'krones_l2' ? 'red' : 'amber'));
  $('kpi-mode').textContent = modeLabel;
  $('topo-mode').textContent = modeLabel;
  $('topo-bbr').textContent = (ov.tcp_cc || 'bbr').toUpperCase() + ' • Kernel 6.12';
  $('topo-guard').textContent = ov.guard_running ? 'ar300m-guard active' : 'ar300m-guard off';
  $('topo-guard').className = 'badge ' + (ov.guard_running ? 'green' : 'gray');

  const clients = ov.clients || [];
  $('topo-clients').textContent = clients.length + ' connected';
  $('topo-ap').textContent = (ov.ap_ssid || 'POA-WRT') + ' • ' + (ov.lan_ip || '192.168.8.1');

  const wanUp = ov.eth1_link === 1 && ov.eth1_ip;
  $('topo-wan-dot').className = 'topo-dot ' + (wanUp || ov.sta_ip ? 'green' : 'gray');
  $('topo-wan').textContent = wanUp ? ('eth1: ' + ov.eth1_ip) : (ov.eth1_link ? 'eth1: Link (No IP)' : 'eth1: No Cable');
  $('topo-sta').textContent = ov.sta_ip ? ('Wi-Fi: ' + (ov.sta_ssid || '') + ' (' + ov.sta_ip + ')') : 'Repeater: Off';

  // Tailscale summary
  const tsData = ts.data || {};
  const tsState = tsData.BackendState || 'Stopped';
  const tsIp = (tsData.Self && tsData.Self.TailscaleIPs && tsData.Self.TailscaleIPs[0]) || '—';
  const exitIp = (tsData.ExitNodeStatus && tsData.ExitNodeStatus.TailscaleIPs && tsData.ExitNodeStatus.TailscaleIPs[0]) ? tsData.ExitNodeStatus.TailscaleIPs[0].split('/')[0] : '';
  CURRENT_EXIT = exitIp;

  $('top-ts-pill').textContent = tsState === 'Running' ? ('TS: ' + tsIp) : ('TS: ' + tsState);
  $('top-ts-pill').className = 'pill ' + (tsState === 'Running' ? 'green' : 'gray');
  $('topo-ts-dot').className = 'topo-dot ' + (tsState === 'Running' ? 'green' : 'amber');
  $('topo-ts-ip').textContent = tsIp;
  $('topo-ts-exit').textContent = exitIp ? ('Exit: ' + exitIp) : 'Exit: Direct';
  $('kpi-exit').textContent = exitIp ? ('Exit: ' + exitIp) : 'Direct Internet';
  $('quick-exit-btn').textContent = exitIp ? 'Switch to Direct' : 'Use prox Exit Node';

  // RAM & Flash
  const ramUsed = Math.max(0, (ov.mem_total_kb || 1) - (ov.mem_avail_kb || 0));
  const ramPct = Math.round((ramUsed / (ov.mem_total_kb || 1)) * 100);
  $('kpi-ram').textContent = Math.round((ov.mem_avail_kb || 0) / 1024) + ' MB free';
  $('bar-ram').style.width = ramPct + '%';

  const flPct = Math.round(((ov.ov_used_kb || 0) / (ov.ov_total_kb || 1)) * 100);
  $('kpi-flash').textContent = ((ov.ov_avail_kb || 0) / 1024).toFixed(1) + ' MB free';
  $('bar-flash').style.width = flPct + '%';

  $('ov-uptime').textContent = 'Uptime: ' + fmtUptime(ov.uptime_sec || 0) + ' • Load: ' + (ov.load || '—');

  $('clients-tbody').innerHTML = clients.length
    ? clients.map(c => `<tr><td><strong>${esc(c.host)}</strong></td><td><code>${esc(c.ip)}</code></td><td class="muted">${esc(c.mac)}</td></tr>`).join('')
    : '<tr><td colspan="3" class="muted">No active DHCP leases</td></tr>';
}

function renderWifi(rep, ap) {
  $('rep-badge').textContent = rep.connected ? ('Connected: ' + rep.ssid) : 'Disconnected';
  $('rep-badge').className = 'badge ' + (rep.connected ? 'green' : 'gray');
  $('rep-info').textContent = rep.connected
    ? `IP: ${rep.ip} • Channel ${rep.channel} • Signal ${rep.signal} dBm`
    : 'Repeater inactive (POA-WRT has 100% Wi-Fi airtime)';

  $('ap-badge').textContent = ap.disabled ? 'Disabled' : 'Active';
  $('ap-badge').className = 'badge ' + (ap.disabled ? 'gray' : 'green');
  if (document.activeElement !== $('ap-ssid')) $('ap-ssid').value = ap.ssid || 'POA-WRT';
  if (document.activeElement !== $('ap-chan')) $('ap-chan').value = ap.channel || 'auto';
  if (document.activeElement !== $('ap-ht')) $('ap-ht').value = ap.htmode || 'HT20';
  $('ap-dis').checked = !!ap.disabled;
}

function renderKrones(fm) {
  if (!window._fmInit) {
    SELECTED_MODE = fm.mode || 'travel';
    $('fm-ip').value = fm.ot_ip || '192.168.0.240';
    $('fm-mask').value = fm.ot_netmask || '255.255.255.0';
    $('fm-gw').value = fm.ot_gateway || '';
    $('fm-routes').value = fm.ot_routes || '';
    $('fm-arp').checked = fm.arp_check !== false;
    window._fmInit = true;
  }
  document.querySelectorAll('.mode-card').forEach(c => {
    c.classList.toggle('selected', c.dataset.mode === SELECTED_MODE);
  });

  const profs = fm.profiles || [];
  $('fm-profiles-tbody').innerHTML = profs.map(p => `
    <tr>
      <td><strong>${esc(p.name)}</strong></td>
      <td><span class="badge blue">${esc(MODE_NAMES[p.mode] || p.mode)}</span><br><code>${esc(p.ot_ip)}</code></td>
      <td>
        <button class="btn sm primary" onclick='loadProfile(${JSON.stringify(p)})'>Apply</button>
        <button class="btn sm danger ghost" onclick="delProfile('${esc(p.id)}')">✕</button>
      </td>
    </tr>
  `).join('') || '<tr><td colspan="3" class="muted">No saved profiles</td></tr>';
}

function renderVpn(ts, ov) {
  const d = ts.data || {};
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

  if (d.AuthURL) {
    $('ts-auth-box').innerHTML = `Auth required: <a href="${esc(d.AuthURL)}" target="_blank">${esc(d.AuthURL)}</a>`;
    $('ts-auth-box').classList.remove('hidden');
  } else {
    $('ts-auth-box').classList.add('hidden');
  }

  const sel = $('ts-exit-sel');
  const prevVal = sel.value || curExit;
  sel.innerHTML = '<option value="">None (Direct Internet)</option>';
  const rows = [];
  Object.keys(peers).sort((a, b) => (peers[a].HostName || '').localeCompare(peers[b].HostName || '')).forEach(k => {
    const p = peers[k];
    const ip = (p.TailscaleIPs && p.TailscaleIPs[0]) || '—';
    if (p.ExitNodeOption && ip !== '—') {
      if ((p.HostName || '').toLowerCase() === 'prox') PROX_EXIT_IP = ip;
      const opt = document.createElement('option');
      opt.value = ip;
      opt.textContent = `${p.HostName} (${ip})`;
      if (ip === prevVal) opt.selected = true;
      sel.appendChild(opt);
    }
    const conn = p.Online ? (p.CurAddr ? 'Direct' : (p.Relay ? 'DERP (' + p.Relay + ')' : 'Idle')) : 'Offline';
    rows.push(`<tr>
      <td><strong>${esc(p.HostName)}</strong></td>
      <td><code>${esc(ip)}</code></td>
      <td>${esc(p.OS)}</td>
      <td><span class="badge ${p.Online ? 'green' : 'gray'}">${p.Online ? 'Online' : 'Offline'}</span></td>
      <td class="muted">${esc(conn)}</td>
      <td>${p.ExitNodeOption ? '✓' : '—'}</td>
    </tr>`);
  });
  $('ts-peers-tbody').innerHTML = rows.join('');

  $('wg-list').textContent = 'Active interfaces: ' + ((ov.wg_ifaces || '').trim() || 'none');
}

// Actions
$('refresh-btn').onclick = () => { refreshAll(); toast('Refreshed'); };

$('quick-exit-btn').onclick = async () => {
  const nextExit = CURRENT_EXIT ? '' : PROX_EXIT_IP;
  toast(nextExit ? ('Routing via Exit Node ' + nextExit + '...') : 'Switching to Direct Internet...');
  await ubus('luci.tailscale', 'apply', {
    exit_node: nextExit, accept_routes: true, ssh: true, advertise_exit: false, accept_dns: false
  });
  setTimeout(refreshAll, 1500);
};

// Wi-Fi Repeater & AP
$('rep-scan-btn').onclick = async () => {
  $('rep-scan-results').innerHTML = '<p class="muted sm">Scanning 2.4 GHz networks...</p>';
  try {
    const r = await ubus('luci.repeater', 'scan');
    const list = (r.results || []).filter(x => x.ssid).sort((a, b) => (b.signal || -100) - (a.signal || -100));
    if (!list.length) { $('rep-scan-results').innerHTML = '<p class="muted sm">No networks found.</p>'; return; }
    $('rep-scan-results').innerHTML = `<table>
      <thead><tr><th>SSID</th><th>Signal</th><th>Ch</th><th>Sec</th><th></th></tr></thead>
      <tbody>${list.map(ap => {
        const open = !(ap.encryption && ap.encryption.enabled);
        const cls = ap.signal >= -65 ? 'green' : (ap.signal >= -78 ? 'amber' : 'red');
        return `<tr>
          <td><strong>${esc(ap.ssid)}</strong></td>
          <td><span class="badge ${cls}">${ap.signal} dBm</span></td>
          <td>${ap.channel}</td>
          <td class="muted">${open ? 'Open' : 'WPA2'}</td>
          <td><button class="btn sm primary" onclick='pickWifi(${JSON.stringify(ap.ssid)},${ap.channel},${open})'>${open ? 'Connect' : 'Select'}</button></td>
        </tr>`;
      }).join('')}</tbody></table>`;
  } catch (e) { toast('Scan failed: ' + e.message); }
};

window.pickWifi = function(ssid, ch, isOpen) {
  $('rep-ssid').value = ssid;
  $('rep-chan').value = String(ch || '');
  $('rep-enc').value = isOpen ? 'none' : 'psk2';
  $('rep-pass').value = '';
  if (isOpen) $('rep-conn-btn').click();
  else { toast('Enter password for ' + ssid + ' and click Connect'); $('rep-pass').focus(); }
};

$('rep-conn-btn').onclick = async () => {
  const ssid = $('rep-ssid').value.trim();
  if (!ssid) return toast('Enter or select an SSID first');
  const r = await ubus('luci.repeater', 'connect', {
    ssid, password: $('rep-pass').value, encryption: $('rep-enc').value,
    channel: $('rep-chan').value.trim(), bssid: $('rep-bssid').value.trim(), macaddr: $('rep-mac').value.trim()
  });
  toast(r.output || 'Connecting...');
  setTimeout(refreshAll, 5000);
};

$('rep-disc-btn').onclick = async () => {
  const r = await ubus('luci.repeater', 'disconnect');
  toast(r.output || 'Disconnected');
  setTimeout(refreshAll, 3000);
};

$('ap-save-btn').onclick = async () => {
  const r = await ubus('luci.poaui', 'ap_set', {
    ssid: $('ap-ssid').value.trim(), key: $('ap-key').value,
    channel: $('ap-chan').value, htmode: $('ap-ht').value, disabled: $('ap-dis').checked
  });
  $('ap-key').value = '';
  toast(r.output || 'AP updated');
};

// Krones OT
document.querySelectorAll('.mode-card').forEach(c => {
  c.onclick = () => {
    SELECTED_MODE = c.dataset.mode;
    document.querySelectorAll('.mode-card').forEach(x => x.classList.toggle('selected', x === c));
  };
});

$('fm-apply-btn').onclick = async () => {
  toast('Applying mode (with ARP Guard)...');
  const r = await ubus('luci.fieldmode', 'apply', {
    mode: SELECTED_MODE, ot_ip: $('fm-ip').value.trim(), ot_netmask: $('fm-mask').value.trim(),
    ot_gateway: $('fm-gw').value.trim(), ot_routes: $('fm-routes').value.trim(), arp_check: $('fm-arp').checked
  });
  toast(r.output || 'Done', 5000);
  setTimeout(refreshAll, 2000);
};

$('fm-probe-btn').onclick = async () => {
  const out = $('fm-probe-out');
  out.classList.remove('hidden');
  out.textContent = 'Probing PLC (.2) & HMI VNC (.250)...';
  const r = await ubus('luci.fieldmode', 'probe', { ot_ip: $('fm-ip').value.trim() });
  const b = (ok, t) => `<span class="badge ${ok ? 'green' : 'gray'}" style="margin-right:6px;">${t}: ${ok ? 'OK' : 'DOWN'}</span>`;
  out.innerHTML = `
    <div style="margin-bottom:6px;"><strong>PLC (${esc(r.plc_ip)}):</strong> ${b(r.plc_ping,'Ping')} ${b(r.plc_s7,'S7/102')} ${b(r.plc_http,'HTTP/80')}</div>
    <div><strong>HMI (${esc(r.hmi_ip)}):</strong> ${b(r.hmi_ping,'Ping')} ${b(r.hmi_vnc,'VNC/5900')}
      <button class="btn sm ghost" style="margin-left:8px;" onclick="navigator.clipboard?.writeText('${esc(r.hmi_ip)}:5900');toast('Copied VNC address')">Copy VNC</button>
    </div>`;
};

$('fm-scan-btn').onclick = async () => {
  const out = $('fm-scan-out');
  out.classList.remove('hidden');
  out.textContent = 'Checking ARP table & free technician IPs on eth1...';
  const ip = $('fm-ip').value.trim() || '192.168.0.240';
  const sub = ip.split('.').slice(0, 3).join('.');
  const r = await ubus('luci.poaui', 'ot_scan', { subnet: sub });
  const free = (r.suggested_free || []).map(x =>
    `<button class="btn sm ghost" style="margin:3px;" onclick="$('fm-ip').value='${esc(x)}';toast('Selected ${esc(x)}')">${esc(x)}</button>`
  ).join('') || '<span class="muted">None checked (cable unplugged?)</span>';
  const neigh = (r.neighbors || []).map(n => `<code>${esc(n.ip)}</code> (${esc(n.mac)})`).join(', ') || '<span class="muted">None in ARP cache</span>';
  out.innerHTML = `<div><strong>Suggested Free IPs (${esc(r.prefix)}.x):</strong><br>${free}</div><div style="margin-top:8px;"><strong>Known eth1 Neighbors:</strong> ${neigh}</div>`;
};

$('fm-prof-save').onclick = async () => {
  const name = $('fm-prof-name').value.trim();
  if (!name) return toast('Enter a profile name');
  await ubus('luci.fieldmode', 'save_profile', {
    name, mode: SELECTED_MODE, ot_ip: $('fm-ip').value.trim(), ot_netmask: $('fm-mask').value.trim(),
    ot_gateway: $('fm-gw').value.trim(), ot_routes: $('fm-routes').value.trim()
  });
  $('fm-prof-name').value = '';
  toast('Profile saved');
  refreshAll();
};

window.loadProfile = async function(p) {
  SELECTED_MODE = p.mode || 'krones_machine';
  $('fm-ip').value = p.ot_ip || '';
  $('fm-mask').value = p.ot_netmask || '255.255.255.0';
  $('fm-gw').value = p.ot_gateway || '';
  $('fm-routes').value = p.ot_routes || '';
  $('fm-apply-btn').click();
};

window.delProfile = async function(id) {
  await ubus('luci.fieldmode', 'delete_profile', { id });
  toast('Profile deleted');
  refreshAll();
};

// VPN
$('ts-apply-btn').onclick = async () => {
  toast('Updating Tailscale...');
  const r = await ubus('luci.tailscale', 'apply', {
    exit_node: $('ts-exit-sel').value, accept_routes: $('ts-routes').checked,
    ssh: $('ts-ssh').checked, advertise_exit: $('ts-adv-exit').checked, accept_dns: $('ts-dns').checked
  });
  toast(r.output || 'Tailscale updated');
  setTimeout(refreshAll, 1500);
};
$('ts-down-btn').onclick = async () => { await ubus('luci.tailscale', 'action', { cmd: 'down' }); toast('Tailscale disconnected'); setTimeout(refreshAll, 1500); };
$('ts-restart-btn').onclick = async () => { await ubus('luci.tailscale', 'action', { cmd: 'restart' }); toast('Tailscale restarting...'); setTimeout(refreshAll, 2500); };

// System & Tools
$('tool-run-btn').onclick = async () => {
  const out = $('tool-out');
  out.classList.remove('hidden');
  out.textContent = 'Running check...';
  const r = await ubus('luci.poaui', 'tool_test', { host: $('tool-host').value.trim(), port: $('tool-port').value.trim() });
  out.textContent = r.output || 'Done';
};

$('sys-reboot-btn').onclick = async () => {
  if (!confirm('Reboot GL-AR300M now?')) return;
  await ubus('luci.poaui', 'reboot');
  toast('Router is rebooting (~60s)...', 8000);
};

// Auto-resume session if already logged in
if (SID) {
  ubus('luci.poaui', 'overview').then(showApp).catch(logout);
}
