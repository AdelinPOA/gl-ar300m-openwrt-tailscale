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

// --- Status card ----------------------------------------------------------
function waitingText(rep) {
  const name = rep.target_ssid || 'The saved Wi-Fi';
  if (rep.uplink_reason === 'refused') return `'${name}' refused the password.`;
  const why = rep.uplink_reason === 'no_answer' ? 'does not answer' : 'is not in range';
  return `'${name}' ${why}. The router keeps its own Wi-Fi on and joins a saved network as soon as it sees one.`;
}

let HOME_JOIN = null;    // our own attempt to join: { phase, ssid, msg, at }, see homeState
let HOME_NET = null;     // the network whose password is asked, or that was tried last
let HOME_ASK = false;    // the password form is open
let HOME_PICK = false;   // choosing a Wi-Fi although there is a connection
let HOME_SCANNED = false;
let HOME_PORTAL_AT = 0;  // when the sign-in page was first opened from here
let HOME_KIND = '';      // what Home showed last
let HOME_DRAWN = {};

const JOIN_MSGS = ['', 'Starting the radio.', 'Looking for the network.', 'Checking the password.', 'Getting an address.'];

function homeJoin(phase, ssid, step) {
  HOME_JOIN = phase ? { phase, ssid, msg: JOIN_MSGS[step || 0], at: Date.now() } : null;
  if (!phase) return;
  HOME_PICK = HOME_ASK = false;
  if (phase === 'checking') HOME_NET = null;
  renderHome();
}

const HOME_ACTS = {
  restart: ['Restart router', () => $('sys-reboot-btn').click()],
  devices: ['Show the devices', () => switchTab('krones')],
  disconnect: ['Disconnect from line', () => disconnectLine()],
  travel: ['Back to Travel', () => disconnectLine()],
  signin: ['Sign in to Tailscale', () => openSetting('set-ts')],
  direct: ['Go out directly', () => applyTailscaleWithExit('')],
  keep: ['Keep this Wi-Fi', () => { HOME_JOIN = null; renderHome(); }],
  unlock: ['Remove the lock', () => unlockWifi()],
  test: ['Test now', () => { switchTab('krones'); testNow(); }],
  line: ['Open Line', () => switchTab('krones')],
  // Opened from this device, so the hotel page sees a normal browser
  portal: ['Open sign-in page', () => {
    HOME_PORTAL_AT = HOME_PORTAL_AT || Date.now();
    const url = ((LAST_STATE.ov || {}).uplink || {}).portal_url || '';
    window.open(/^https?:\/\//.test(url) ? url : 'http://neverssl.com/', '_blank', 'noopener');
  }],
  pick: ['Choose another Wi-Fi', () => {
    HOME_JOIN = null;
    HOME_PICK = true;
    renderHome();
    runWifiScan();
  }],
  unpick: ['Cancel', () => { HOME_PICK = false; renderHome(); }],
  password: ['Enter password', () => {
    const ssid = (HOME_JOIN || {}).ssid || ((LAST_STATE.ov || {}).uplink || {}).ssid || '';
    askPassword(HOME_NET && HOME_NET.ssid === ssid ? HOME_NET : { ssid, encryption: (savedNets().find(n => n.ssid === ssid) || {}).encryption || 'psk2' });
  }],
  retry: ['Try again', () => {
    const net = HOME_NET || { ssid: HOME_JOIN.ssid, encryption: 'psk2' };
    if (net.password || net.encryption === 'none' || isSavedNet(net.ssid)) joinFromHome(net);
    else askPassword(net);
  }]
};

// The same network again, through whichever access point is best
function unlockWifi() {
  const ssid = (LAST_STATE.rep || {}).target_ssid || (LAST_STATE.rep || {}).ssid || '';
  joinFromHome({ ssid, encryption: (savedNets().find(n => n.ssid === ssid) || {}).encryption || 'psk2' });
}

function askPassword(net) {
  HOME_NET = net;
  HOME_ASK = true;
  $('home-hidden').classList.toggle('hidden', !net.hidden);
  $('home-ssid').value = '';
  $('home-enc').value = net.encryption;
  $('home-pass-box').classList.remove('hidden');
  $('home-pass-label').textContent = net.hidden ? 'Password' : `Password for '${net.ssid}'`;
  $('home-pass').value = '';
  $('home-pass').type = 'password';
  $('home-pass-eye').textContent = 'Show';
  $('home-join-err').textContent = '';
  renderHome();
  $(net.hidden ? 'home-ssid' : 'home-pass').focus();
}

async function joinFromHome(net) {
  // The expert fields of Settings; kept with the network, so that Try again uses them too
  const extra = (id, old) => (ACTIVE_TAB === 'wifi' && $(id).value.trim()) || old || '';
  net = { ...net, channel: extra('rep-chan', net.channel), bssid: extra('rep-bssid', net.bssid), macaddr: extra('rep-mac', net.macaddr) };
  HOME_NET = net;
  const err = await joinWifi({
    ssid: net.ssid, password: net.password || '', encryption: net.encryption, channel: String(net.channel), bssid: net.bssid, macaddr: net.macaddr
  });
  if (!err) {
    ['rep-chan', 'rep-bssid', 'rep-mac'].forEach(id => { $(id).value = ''; });
    return;
  }
  if (HOME_ASK) $('home-join-err').textContent = err;
  else toast(err, 'error', 5500);
}

wireEye('home-pass-eye', 'home-pass');
$('home-join').onsubmit = (e) => {
  e.preventDefault();
  $('home-join-err').textContent = '';
  let net = HOME_NET;
  if (net.hidden) {
    net = { ssid: $('home-ssid').value.trim(), encryption: $('home-enc').value };
    if (!net.ssid) { $('home-join-err').textContent = 'Enter the name of the network.'; return; }
  }
  // An empty field would silently use the saved password that was just refused
  if (net.encryption !== 'none' && !$('home-pass').value) $('home-join-err').textContent = 'Enter the Wi-Fi password.';
  else withBusy(e.submitter || $('home-join').querySelector('[type=submit]'), 'Connecting...', async () => {
    const hidden = HOME_NET;
    await joinFromHome({ ...net, password: net.encryption === 'none' ? '' : $('home-pass').value });
    if (HOME_ASK) HOME_NET = hidden; // it did not start: the form still asks the same
  });
};
$('home-enc').onchange = () => $('home-pass-box').classList.toggle('hidden', $('home-enc').value === 'none');
$('home-join-cancel').onclick = () => { HOME_ASK = false; renderHome(); };
$('home-scan-btn').onclick = () => runWifiScan();

// Write only what changed: the page refreshes every 5 seconds and must not lose focus
// The buttons get the new data every time: it can change without changing the text, like a line's gateway
function homeDraw(id, html, wire) {
  if (HOME_DRAWN[id] !== html) {
    HOME_DRAWN[id] = html;
    $(id).innerHTML = html;
  }
  $(id).querySelectorAll('[data-forget]').forEach(b => { b.onclick = () => forgetNet(b.dataset.forget); });
  $(id).querySelectorAll('[data-i]').forEach(b => { b.onclick = () => wire(Number(b.dataset.i)); });
}

// more: what only a wide screen adds to the second line
const homeRow = (title, sub, end, i, more) => {
  const body = `<span class="home-row-txt"><strong>${esc(title)}</strong>${sub ? `<span class="home-sub">${esc(sub)}${more ? `<span class="wide-only">, ${esc(more)}</span>` : ''}</span>` : ''}</span>${end || ''}`;
  return i === undefined ? `<div class="home-row">${body}</div>`
    : `<button type="button" class="home-row" data-i="${i}">${body}<span class="home-chev" aria-hidden="true">›</span></button>`;
};

function homeNets() {
  const rep = LAST_STATE.rep || {};
  const near = PoaHome.groupNetworks(LAST_SCAN_APS);
  const away = savedNets().filter(n => !near.some(ap => ap.ssid === n.ssid && (PoaHome.joinType(ap) === 'none') === (n.encryption === 'none')));
  const all = near.map(ap => ({ ssid: ap.ssid, channel: ap.channel, encryption: PoaHome.joinType(ap), signal: ap.signal, count: ap.count })).concat(away);
  const radio = (n) => n.signal === undefined ? '' : [`${n.signal} dBm`, n.channel && `channel ${n.channel}`, n.count > 1 && `${n.count} access points`].filter(Boolean).join(', ');
  const row = (n, i) => {
    const open = n.encryption === 'none', saved = isSavedNet(n.ssid, open);
    if (rep.connected && rep.ssid === n.ssid && (saved || !isSavedNet(n.ssid))) return homeRow(n.ssid, 'Connected', wifiBarsSvg(n.signal ?? rep.signal), undefined, radio(n));
    if (n.signal === undefined) return homeRow(n.ssid, near.length ? 'Not seen now. Joins by itself when it is in range.' : 'Saved', '', i);
    if (!n.encryption) return homeRow(n.ssid, 'Needs a user name or is too old. This router cannot join it.', wifiBarsSvg(n.signal));
    return homeRow(n.ssid, saved ? 'Saved' : (open ? (isSavedNet(n.ssid) ? 'Open, not the network you saved' : 'Open') : 'Needs a password'), wifiBarsSvg(n.signal), i, radio(n));
  };
  // Settings also offers to forget a network
  const full = (n, i) => ACTIVE_TAB === 'wifi' && isSavedNet(n.ssid, n.encryption === 'none')
    ? `<div class="set-net">${row(n, i)}<button type="button" class="btn ghost" data-forget="${esc(n.ssid)}" aria-label="Forget ${esc(n.ssid)}">Forget</button></div>` : row(n, i);
  const list = (title, from, to) => to > from ? `<h4>${title}</h4><div class="home-list">${all.slice(from, to).map((n, k) => full(n, from + k)).join('')}</div>` : '';
  const empty = near.length ? '' : `<p class="home-sub">${SCAN_IN_FLIGHT ? 'Looking for networks...' : (HOME_SCANNED ? 'No networks found.' : '')}</p>`;
  homeDraw('home-nets-list', list('Nearby', 0, near.length) + empty + list('Your networks', near.length, all.length), i => {
    const n = all[i];
    if (n.encryption === 'none' || isSavedNet(n.ssid, false)) joinFromHome(n);
    else askPassword(n);
  });
  $('home-scan-btn').disabled = SCAN_IN_FLIGHT;
  $('home-scan-btn').textContent = SCAN_IN_FLIGHT ? 'Looking...' : (near.length || HOME_SCANNED ? 'Look again' : 'Look for networks');
}

function homeRows(kind, exit) {
  const ov = LAST_STATE.ov, fm = LAST_STATE.fm || {}, n = (ov.clients || []).length;
  const vpn = ['VPN', PoaHome.vpnText(LAST_STATE.ts, ov.wg_status, exit), PoaHome.vpnTrouble(LAST_STATE.ts) === 'signin' ? '<span class="home-link">Sign in</span>' : '', () => switchTab('vpn')];
  const lines = (fm.profiles || []).length;
  const rows = [];
  if (kind.startsWith('line')) {
    // Only an address the router really has: after a conflict it has none
    if (/^\d/.test(ov.eth1_ip || '')) rows.push(['Router address on the line', '', `<span class="mono">${esc(ov.eth1_ip.split('/')[0])}</span>`]);
    const ssid = PoaHome.wifiUplink(LAST_STATE);
    rows.push(['Internet', ssid && (ov.wan_up || ov.internet_ok) ? `Through Wi-Fi '${ssid}', not tested on a line` : 'No Wi-Fi. Choose one', '', () => openSetting('set-wifi')]);
    rows.push(vpn);
  } else {
    if (kind === 'online') {
      const ssid = PoaHome.wifiUplink(LAST_STATE);
      const sig = Number((LAST_STATE.rep || {}).signal);
      const good = !sig ? '' : sig >= -68 ? ', good signal' : sig >= -78 ? ', fair signal' : ', weak signal';
      const lock = (LAST_STATE.rep || {}).locked_bssid ? ', one access point only' : '';
      rows.push(ssid ? ['Wi-Fi', ssid + good + lock, '<span class="home-link">Change</span>', HOME_ACTS.pick[1]]
        : ['WAN cable', 'Internet comes through the cable', '<span class="home-link">Use Wi-Fi</span>', HOME_ACTS.pick[1]]);
      rows.push(vpn);
    }
    rows.push(['Devices on this router', (ov.clients || []).slice(0, 3).map(c => c.host || c.ip).join(', ') + (n > 3 ? '...' : ''), String(n), () => openSetting('tool-clients')]);
    rows.push(['Going to a machine?', lines ? 'Connect with an address or a saved line' : 'Set up a line', '', () => switchTab('krones')]);
  }
  homeDraw('home-rows', rows.map((r, i) => homeRow(r[0], r[1], r[2], r[3] ? i : undefined)).join(''), i => rows[i][3]());
}

// Laptops show this instead of the rows above; style.css decides which one is on screen
const HOME_LINKS = { pick: () => HOME_ACTS.pick[1](), wifi: () => openSetting('set-wifi'), vpn: () => switchTab('vpn'), exit: () => openSetting('set-exit'), ap: () => openSetting('set-ap') };
function homeWide(kind, exit) {
  const online = kind === 'online', wide = online || kind.startsWith('line_');
  document.querySelector('#tab-overview .home').classList.toggle('wide', wide);
  $('home-path').classList.toggle('hidden', !wide);
  $('home-more').classList.toggle('hidden', !online);
  if (!wide) return;
  const { ov, rep, ts } = LAST_STATE, fm = LAST_STATE.fm || {};
  const cells = PoaHome.pathCells({ ov, rep, ts, ap: LAST_AP, mode: fm.mode, otIp: fm.ot_ip, exit, tested: LINE_TESTED });
  homeDraw('home-path', cells.map((c, i) => `<div class="path-cell"><span class="home-sub path-name ${c.color}"><span class="home-dot"></span>${esc(c.name)}</span>
    <strong>${esc(c.value)}</strong>${c.note ? `<span class="home-sub">${esc(c.note)}</span>` : ''}${c.act ? `<button type="button" class="path-link" data-i="${i}">${esc(c.act[0])}</button>` : ''}</div>`).join(''),
  i => HOME_LINKS[cells[i].act[1]]());
  if (!online) return;

  const devs = ov.clients || [], lines = fm.profiles || [];
  setText('home-devs-title', `Devices on this router, ${devs.length}`);
  homeDraw('home-devs', devs.slice(0, 5).map(c => `<div class="home-row home-dev"><strong>${esc(c.host || c.ip)}</strong><span class="home-sub mono">${esc(c.ip)}</span>
    <span class="home-sub">${c.conn === 'wifi' ? 'Wi-Fi' + (Number(c.signal) ? `, ${esc(c.signal)} dBm` : '') : (c.state === 'active' ? 'Cable' : 'Cable, idle')}</span></div>`).join('') +
    homeRow(devs.length > 5 ? 'Show all' : 'Details', '', '', 0), () => openSetting('tool-clients'));
  homeDraw('home-lines', lines.slice(0, 4).map((p, i) => `<div class="home-row"><span class="home-row-txt"><strong>${esc(p.name)}</strong><span class="home-sub mono">${esc(p.ot_ip || '')}</span></span>
    <button type="button" class="btn ghost" data-i="${i + 1}" aria-label="Connect to ${esc(p.name)}">Connect</button></div>`).join('') +
    homeRow(lines.length > 4 ? `All ${lines.length} lines` : (lines.length ? 'Edit or add a line' : 'Set up a line'), '', '', 0), i => {
    switchTab('krones');
    if (i) connectProfile(lines[i - 1]);
  });
}

// The exit node that is chosen, also while it does not work; '' while Tailscale is off
function chosenExit() {
  const state = ((LAST_STATE.ts || {}).data || {}).BackendState || '';
  return state && state !== 'Stopped' ? (PoaSettings.exitNode(LAST_STATE.ts) || {}).name || '' : '';
}

function renderHome() {
  const ov = LAST_STATE.ov;
  if ((!ov || ov.uptime_sec === undefined) && !isOffline()) return;
  renderSettings();
  const fm = LAST_STATE.fm || {};
  // The router takes a moment to test the internet after joining
  if (HOME_JOIN && HOME_JOIN.phase === 'checking' && Date.now() - HOME_JOIN.at > 20000) HOME_JOIN = null;
  if (HOME_JOIN && HOME_JOIN.phase !== 'busy' && ov.internet_ok && PoaHome.wifiUplink(LAST_STATE) === HOME_JOIN.ssid) HOME_JOIN = null;
  if (!ov.captive_portal) HOME_PORTAL_AT = 0;
  const exit = CURRENT_EXIT ? CURRENT_EXIT_NAME : '';
  const exitSet = chosenExit();
  const mode = fm.mode || '';
  // A guided step that failed counts here too: Home must not look better than the Line page
  const onLine = LINE && LINE.kind === 'bad' ? { ...PoaLine.runState(LINE), kind: 'failed', acts: ['line'], main: true }
    : PoaLine.lineState({ ov, fm, profile: lineProfile(), tested: LINE_TESTED });
  const st = PoaHome.homeState({ ov, rep: LAST_STATE.rep, offline: offlineInfo(), mode, onLine, exit, exitSet, vpn: PoaHome.vpnTrouble(LAST_STATE.ts),
    join: HOME_JOIN, picking: HOME_PICK, portalTried: HOME_PORTAL_AT && Date.now() - HOME_PORTAL_AT > 20000 });

  $('home-state').className = 'home-state ' + st.color;
  [['home-label', st.label], ['home-title', st.title], ['home-msg', st.msg]].forEach(([id, txt]) => {
    if ($(id).textContent !== txt) $(id).textContent = txt;
  });
  const ask = HOME_ASK && mode === 'travel' && st.kind !== 'joining';
  [$('home-btn'), $('home-btn2')].forEach((btn, i) => {
    const act = HOME_ACTS[st.acts[i]];
    btn.classList.toggle('hidden', !act);
    if (!act) return;
    if (btn.textContent !== act[0]) btn.textContent = act[0];
    btn.onclick = act[1];
  });
  $('home-btn').classList.toggle('primary', st.main);
  $('home-btn').classList.toggle('ghost', !st.main);
  $('home-acts').classList.toggle('hidden', !st.acts.length || ask);
  $('home-steps').classList.toggle('hidden', st.kind !== 'portal' || ask);
  if (ACTIVE_TAB !== 'wifi') {
    $('home-join').classList.toggle('hidden', !ask);
    $('home-nets').classList.toggle('hidden', !st.nets || ask);
    if (st.nets) homeNets();
  }
  const known = !['loading', 'offline'].includes(st.kind);
  $('home-rows').classList.toggle('hidden', !known);
  if (known) homeRows(st.kind, exit);
  homeWide(st.kind, exit);

  const fresh = ov.update_version || '';
  $('home-update').classList.toggle('hidden', !fresh || isOffline());
  $('home-update-txt').textContent = fresh ? `Version ${fresh} is available.` : '';

  // Another place: the networks seen before are from the last one
  if (st.kind !== HOME_KIND && ['none', 'missing'].includes(st.kind) && LAST_SCAN_AT && Date.now() - LAST_SCAN_AT > 120000) {
    HOME_SCANNED = false;
    LAST_SCAN_APS = [];
  }
  HOME_KIND = st.kind;
  // Look for networks once by itself; every scan briefly disturbs the router's own Wi-Fi
  if (!HOME_SCANNED && (st.kind === 'none' || st.kind === 'missing') && LAST_STATE.rep && ACTIVE_TAB === 'overview' && !ov.setup_pending && !ov.transition_in_progress) {
    HOME_SCANNED = true;
    runWifiScan();
  }
}

// --- Saved networks -------------------------------------------------------
const savedNets = () => (LAST_STATE.rep && LAST_STATE.rep.saved) || [];
// open: true or false asks for a saved network of that kind; left out, the name is enough
function isSavedNet(ssid, open) {
  return savedNets().some(n => n.ssid === ssid && (open === undefined || (n.encryption === 'none') === open));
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
$('home-update-btn').onclick = () => { openSetting('set-update'); $('upd-check-btn').click(); };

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
  if (((LAST_STATE.fm || {}).mode || 'travel') !== 'travel') return setBanner('upd-msg', 'Disconnect from the line first. Nothing was installed.', 'warn');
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
