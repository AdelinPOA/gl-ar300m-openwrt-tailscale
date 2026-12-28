'use strict';
// Status in plain words, saved networks, DNS domains, line profile sharing, updates and support.
// Loaded after app.js and uses its helpers.

let LAST_UPDATE = null;

// --- Countries ------------------------------------------------------------
const COUNTRIES = ('AE AL AR AT AU BA BE BG BH BO BR BY CA CH CL CN CO CR CY CZ DE DK DO DZ EC EE EG ES FI FR ' +
  'GB GE GR GT HK HN HR HU ID IE IL IN IS IT JO JP KE KR KW KZ LB LK LT LU LV MA MD ME MK MT MX MY NG NI NL NO NZ ' +
  'OM PE PH PK PL PR PT PY QA RO RS RU SA SE SG SI SK SV TH TN TR TW TZ UA US UY UZ VN ZA').split(' ');

function countryName(cc) {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(cc) || cc; } catch (e) { return cc; }
}

function browserZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; }
}

// The country whose time zones include the one this device uses; empty when the browser cannot tell
function guessCountry() {
  const tz = browserZone();
  try {
    return COUNTRIES.find(cc => {
      const l = new Intl.Locale('und-' + cc);
      const zones = l.getTimeZones ? l.getTimeZones() : l.timeZones;
      return (zones || []).includes(tz);
    }) || '';
  } catch (e) { return ''; }
}

function fillCountries(sel, first) {
  const list = COUNTRIES.map(cc => [cc, countryName(cc)]).sort((a, b) => a[1].localeCompare(b[1]));
  sel.innerHTML = first + list.map(([cc, name]) => `<option value="${cc}">${esc(name)} (${cc})</option>`).join('');
}

fillCountries($('ap-country'), '<option value="00">World default (00)</option>');
$('ap-country').insertAdjacentHTML('beforeend', '<option value="PA">⚡ Turbo: Panama (PA)</option>');

// --- Status card ----------------------------------------------------------
function waitingText(rep) {
  const name = rep.target_ssid || 'The saved Wi-Fi';
  if (rep.uplink_reason === 'refused') return `'${name}' refused the password.`;
  const why = rep.uplink_reason === 'no_answer' ? 'does not answer' : 'is not in range';
  return `'${name}' ${why}. The router keeps its own Wi-Fi on and joins a saved network as soon as it sees one.`;
}

const goWifi = () => switchTab('wifi');
const pickOther = ['Choose a Wi-Fi', () => { switchTab('wifi'); $('rep-scan-btn').click(); }];

function homeStatus() {
  const ov = LAST_STATE.ov || {};
  const rep = LAST_STATE.rep || {};
  const up = ov.uplink || {};
  const mode = (LAST_STATE.fm || {}).mode || ACTIVE_ROUTER_MODE;
  const net = up.ssid ? `'${up.ssid}'` : 'The saved Wi-Fi';
  const via = rep.connected ? `Wi-Fi '${rep.ssid}'` : 'the WAN cable';
  const exit = CURRENT_EXIT ? ' All traffic goes through your Tailscale exit node.' : '';

  if (!ov.guard_running && ov.uptime_sec > 120) {
    return ['red', 'The router needs a restart', 'Its control service is not running.', ['Restart', () => $('sys-reboot-btn').click()]];
  }
  if (mode && mode !== 'travel') {
    const inet = ov.internet_ok ? `Internet works through ${via}.` : 'No internet connection.';
    return [ov.last_error ? 'red' : 'green', `Connected to a line (${MODE_NAMES[mode] || mode})`, ov.last_error || inet,
      ['Disconnect from line', () => $('line-disconnect-btn').click()]];
  }
  if (ov.captive_portal) {
    // Opened from this device, so the hotel page sees a normal browser
    return ['amber', 'This Wi-Fi wants you to sign in first', 'Open its page, sign in, and come back. All your devices are then online.',
      ['Open sign-in page', () => window.open(/^https?:\/\//.test(up.portal_url || '') ? up.portal_url : 'http://neverssl.com/', '_blank', 'noopener')], ['Choose another Wi-Fi', pickOther[1]]];
  }
  if (ov.internet_ok) return ['green', 'You are online', `Through ${via}.${exit}`, null, ['Change Wi-Fi', goWifi]];
  if (up.phase === 'rescue') {
    if (up.reason === 'refused') return ['red', `${net} refused the password`, 'Enter the password again.', ['Enter password', () => {
      switchTab('wifi');
      $('rep-ssid').value = up.ssid;
      $('rep-pass').value = '';
      $('rep-pass').focus();
    }], pickOther];
    const why = up.reason === 'no_answer' ? 'does not answer' : 'is not in range';
    return ['amber', `${net} ${why}`, 'The router keeps looking and joins a saved network as soon as it sees one.', pickOther];
  }
  if (up.phase === 'lost' || up.phase === 'trying') return ['amber', `Connecting to ${net}...`, 'This takes up to half a minute.'];
  if (up.reason === 'no_address') return ['amber', `${net} gives no address`, 'The Wi-Fi works, but gives the router no address. It looks for another access point of the same network.', pickOther];
  if (up.reason === 'no_address_locked') return ['amber', `${net} gives no address`, 'The locked access point gives the router no address. Clear Lock BSSID on the Wi-Fi page, then connect again.', ['Open Wi-Fi', goWifi], pickOther];
  if (ov.wan_up) return ['amber', 'Connected, but no internet', `The network behind ${via} answers, but the internet does not.`, null, pickOther];
  return ['gray', 'No internet yet', 'Pick a Wi-Fi, or plug an internet cable into the WAN port.', pickOther];
}

function renderHome() {
  if (!LAST_STATE.ov || LAST_STATE.ov.uptime_sec === undefined) return;
  const [color, title, msg, main, second] = homeStatus();
  const fresh = LAST_STATE.ov.update_version || '';
  $('home-update').classList.toggle('hidden', !fresh);
  $('home-update-txt').textContent = fresh ? `Version ${fresh} is available.` : '';
  $('home-dot').className = 'home-dot ' + color;
  if ($('home-title').textContent !== title) $('home-title').textContent = title;
  if ($('home-msg').textContent !== msg) $('home-msg').textContent = msg;
  [[$('home-btn'), main], [$('home-btn2'), second]].forEach(([btn, act]) => {
    btn.classList.toggle('hidden', !act);
    if (act) {
      btn.textContent = act[0];
      btn.onclick = act[1];
    }
  });
}

// --- Saved networks -------------------------------------------------------
const savedNets = () => (LAST_STATE.rep && LAST_STATE.rep.saved) || [];
function isSavedNet(ssid) { return savedNets().some(n => n.ssid === ssid); }

function renderSavedNets(rep) {
  const box = $('rep-saved');
  const list = rep.saved || [];
  box.classList.toggle('hidden', !list.length);
  box.innerHTML = '<div class="rf-m-label">Saved networks (joined automatically)</div>' + list.map((n, i) =>
    `<div class="saved-net"><span>${esc(n.ssid)}</span>
      ${rep.connected && rep.ssid === n.ssid ? '<span class="badge green">Connected</span>' : `<button class="btn xs ghost" data-net-join="${i}">Connect</button>`}
      <button class="btn xs danger ghost" data-net-forget="${i}">Forget</button></div>`).join('');
  box.querySelectorAll('[data-net-join]').forEach(b => {
    b.onclick = () => { const n = list[Number(b.dataset.netJoin)]; pickWifi(n.ssid, '', n.encryption === 'none'); };
  });
  box.querySelectorAll('[data-net-forget]').forEach(b => {
    b.onclick = async () => {
      const n = list[Number(b.dataset.netForget)];
      const inUse = rep.connected && rep.ssid === n.ssid;
      if (!await showConfirm(`Forget '${n.ssid}'?`, inUse ? 'The router disconnects from it now.' : 'You will need its password to connect again.', 'Forget')) return;
      const r = await ubus('luci.repeater', 'forget', { ssid: n.ssid });
      toast(r.output || 'Done', r.rc === 0 ? 'success' : 'error');
      refreshSecondary();
    };
  });
}

// --- DNS domains ----------------------------------------------------------
function renderDnsSites(sites) {
  $('sdns-sites').innerHTML = '';
  sites.forEach(addDnsSite);
}

function addDnsSite(site) {
  const row = document.createElement('div');
  row.className = 'form-row dns-site';
  row.innerHTML = `<div class="field"><label>Domain<input type="text" class="mono" data-dns="domain" placeholder="office.example.com"></label></div>
    <div class="field"><label>Its DNS server<div class="btn-row nowrap"><input type="text" class="mono" data-dns="server" placeholder="10.0.0.53"><button type="button" class="btn sm danger ghost" aria-label="Remove this domain">✕</button></div></label></div>`;
  row.querySelector('[data-dns=domain]').value = site.domain || '';
  row.querySelector('[data-dns=server]').value = site.server || '';
  row.querySelector('button').onclick = () => row.remove();
  $('sdns-sites').appendChild(row);
}

function readDnsSites() {
  return Array.from(document.querySelectorAll('#sdns-sites .dns-site')).map(row => ({
    domain: row.querySelector('[data-dns=domain]').value.trim(),
    server: row.querySelector('[data-dns=server]').value.trim()
  })).filter(x => x.domain || x.server);
}
$('sdns-add-btn').onclick = () => addDnsSite({});

// --- Files ----------------------------------------------------------------
function saveFile(name, data, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const fileDate = () => new Date().toISOString().slice(0, 10);

// --- Line profiles to and from colleagues ---------------------------------
const PROFILE_KEYS = ['name', 'mode', 'ot_ip', 'ot_netmask', 'ot_gateway', 'ot_routes', 'tech_ips', 'probe_ips', 'customer', 'location', 'plant_nr', 'vlan_id', 'subnet_id'];

async function shareProfile(p) {
  const out = { type: 'poa-line-profile', version: 1, profile: {} };
  PROFILE_KEYS.forEach(k => { if (p[k]) out.profile[k] = p[k]; });
  if (p.has_catalog) {
    const c = await ubus('luci.fieldmode', 'get_line_catalog', { id: p.id });
    if (!c.ok) return toast('Could not read the device list', 'error');
    out.catalog = c.catalog;
  }
  saveFile(`line-${p.name.replace(/[^A-Za-z0-9-]+/g, '_')}.json`, JSON.stringify(out), 'application/json');
  toast('Profile downloaded. Send the file to a colleague; they import it here.', 'success', 5000);
}

async function importProfile(file) {
  let o = null;
  try { o = JSON.parse(await file.text()); } catch (e) {}
  if (!o || o.type !== 'poa-line-profile' || !o.profile) return toast('This is not a shared line profile', 'error');
  const args = {};
  PROFILE_KEYS.forEach(k => { args[k] = String(o.profile[k] ?? ''); });
  // Two routers must not start with the same technician address
  const free = args.tech_ips.split(/\s+/).filter(ip => ip && ip !== args.ot_ip);
  if (free.length) args.ot_ip = free[Math.floor(Math.random() * free.length)];
  if (o.catalog) args.line_json = JSON.stringify({ meta: o.catalog.meta, devices: o.catalog.devices });
  const same = ((LAST_STATE.fm || {}).profiles || []).find(p => p.name === args.name);
  if (same) {
    if (!await showConfirm(`Replace '${args.name}'?`, 'You already have a profile with this name.', 'Replace', 'primary')) return;
    args.overwrite_id = same.id;
  }
  const r = await ubus('luci.fieldmode', 'save_profile', args);
  if (r.rc !== 0) return toast(r.output || 'Import failed', 'error', 6000);
  toast(`Imported '${args.name}' with the address ${args.ot_ip}`, 'success', 5000);
  refreshSecondary();
}

$('prof-import-btn').onclick = () => $('prof-import-file').click();
$('prof-import-file').onchange = (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) importProfile(f).catch(err => toast('Import error: ' + err.message, 'error'));
};

// --- Updates, backup, support ---------------------------------------------
$('home-update-btn').onclick = () => { switchTab('system'); $('upd-check-btn').click(); };

$('upd-check-btn').onclick = () => withBusy($('upd-check-btn'), 'Checking...', async () => {
  setBanner('upd-msg', 'Looking for a newer version...', 'info');
  try {
    const r = await ubusPollJob('luci.poaui-sys', 'update_check');
    if (r.rc !== 0) return setBanner('upd-msg', r.output || 'The check failed.', 'error');
    LAST_UPDATE = r;
    const l = r.latest;
    $('upd-install-btn').classList.toggle('hidden', !r.newer);
    $('upd-backup-row').classList.toggle('hidden', !r.newer);
    $('upd-notes').classList.toggle('hidden', !r.newer || !l.notes.length);
    $('upd-notes').innerHTML = l.notes.map(n => `<li>${esc(n)}</li>`).join('');
    if (r.newer) {
      $('upd-install-btn').textContent = `Install ${l.version}`;
      setBanner('upd-msg', `Version ${l.version} is available (${fmtBytes(l.size)}). You have ${r.current}.`, 'info');
    } else setBanner('upd-msg', `You have the newest version (${r.current}).`, 'success');
  } catch (e) { setBanner('upd-msg', 'The check failed: ' + e.message, 'error'); }
});

$('upd-install-btn').onclick = async () => {
  const v = LAST_UPDATE && LAST_UPDATE.latest.version;
  if (!v || !await showConfirm(`Install version ${v}?`, 'The router downloads and checks the file, then restarts. You are offline for about 4 minutes. Do not unplug it. Your settings are kept.', 'Install', 'primary')) return;
  await withBusy($('upd-install-btn'), 'Installing...', async () => {
    try {
      if ($('upd-backup').checked && !await downloadBackup()) {
        return setBanner('upd-msg', 'The backup failed. Nothing was installed.', 'error');
      }
      let r = await ubus('luci.poaui-sys', 'update_install', { version: v });
      const start = Date.now();
      while (r.pending && Date.now() - start < 1000000) {
        setBanner('upd-msg', `Downloading and checking... ${Math.round((Date.now() - start) / 1000)} s`, 'info');
        await new Promise(res => setTimeout(res, 3000));
        const st = await ubus('luci.poaui-sys', 'job_status', { job_id: r.job_id });
        if (st.status === 'done') r = st.result;
        else if (st.status !== 'running') r = { rc: 1, output: st.error || 'The download stopped. Nothing was changed.' };
      }
      setBanner('upd-msg', r.output || 'The update failed.', r.rc === 0 ? 'warn' : 'error');
      if (r.rc === 0) waitForRouter(v);
    } catch (e) { setBanner('upd-msg', 'Update error: ' + e.message, 'error'); }
  });
};

// Reload once the router answers again, so the page and the firmware match
function waitForRouter(version) {
  const start = Date.now();
  const timer = setInterval(async () => {
    const min = (Date.now() - start) / 60000;
    if (min > 10) {
      clearInterval(timer);
      return setBanner('upd-msg', 'The router is not back yet. Reconnect to its Wi-Fi, then reload this page.', 'warn');
    }
    if (min < 1.5) return;
    try {
      const r = await fetch('/poa/index.html', { cache: 'no-store' });
      if (r.ok) {
        clearInterval(timer);
        toast(`Version ${version} is running`, 'success');
        setTimeout(() => location.reload(), 1500);
      }
    } catch (e) {}
  }, 5000);
}

async function downloadBackup() {
  try {
    const r = await fetch('/cgi-bin/cgi-backup', { method: 'POST', body: new URLSearchParams({ sessionid: SID }) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.blob();
    if (!data.size) throw new Error('empty file');
    saveFile(`router-backup-${fileDate()}.tar.gz`, data, 'application/gzip');
    return true;
  } catch (e) {
    toast('Backup failed: ' + e.message, 'error');
    return false;
  }
}
$('bak-btn').onclick = () => withBusy($('bak-btn'), 'Preparing...', downloadBackup);

$('rpt-btn').onclick = () => withBusy($('rpt-btn'), 'Collecting...', async () => {
  try {
    const r = await ubusPollJob('luci.poaui-sys', 'support_report');
    if (!r.text) throw new Error(r.output || 'no data');
    saveFile(`router-report-${fileDate()}.txt`, r.text, 'text/plain');
  } catch (e) { toast('Report failed: ' + e.message, 'error'); }
});
