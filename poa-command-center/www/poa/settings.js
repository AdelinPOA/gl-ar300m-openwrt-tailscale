'use strict';
// The Settings page. Loaded after line.js. What each row says is decided in settings-state.js.
// Two rules: a refresh never touches a field being edited, and a save sends only what changed.

const SET_FORMS = {
  'ap-form': { ssid: 'ap-ssid', key: 'ap-key', encryption: 'ap-enc' },
  'country-form': { country: 'ap-country' },
  'radio-form': { channel: 'ap-chan', htmode: 'ap-ht', txpower: 'ap-txpower', distance: 'ap-distance', hidden: 'ap-hidden', isolate: 'ap-isolate', disabled: 'ap-dis' },
  'exit-form': { exit_node: 'ts-exit-sel' },
  'tsopt-form': { accept_routes: 'ts-routes', ssh: 'ts-ssh', advertise_exit: 'ts-adv-exit', accept_dns: 'ts-dns' }
};
const NO_ANSWER = 'The router did not answer, so it is not certain that this was saved. Wait a moment and look again.';

// --- Fields ---------------------------------------------------------------
const fieldValue = (el) => el.type === 'checkbox' ? el.checked : (el.id === 'ap-ssid' ? el.value.trim() : el.value);
const isEdited = (el) => el.dataset.was !== undefined && String(fieldValue(el)) !== el.dataset.was;

function writeField(el, v) {
  if (el.type === 'checkbox') { el.checked = v === true || v === 'true'; return; }
  if (el.tagName === 'SELECT' && !Array.from(el.options).some(o => o.value === v)) el.add(new Option(v, v));
  if (el.value !== v) el.value = v;
}

// Shows what the router has, unless the person is changing this field
function setField(id, v) {
  const el = $(id);
  if (isEdited(el)) return;
  writeField(el, typeof v === 'boolean' ? v : String(v));
  el.dataset.was = String(fieldValue(el));
}

function formChanges(form) {
  const out = {};
  Object.entries(SET_FORMS[form]).forEach(([k, id]) => { if (isEdited($(id))) out[k] = fieldValue($(id)); });
  return out;
}

function undoForm(form) {
  Object.values(SET_FORMS[form]).forEach(id => { if ($(id).dataset.was !== undefined) writeField($(id), $(id).dataset.was); });
  showEdits();
}

function formSaved(form) {
  Object.values(SET_FORMS[form]).forEach(id => { if (id === 'ap-key') $(id).value = ''; $(id).dataset.was = String(fieldValue($(id))); });
  showEdits();
}

function showEdits() {
  Object.keys(SET_FORMS).forEach(form => {
    const edited = Object.keys(formChanges(form)).length > 0;
    const save = $(form).querySelector('.btn.primary');
    if (!save.classList.contains('is-busy')) save.disabled = !edited;
    $(form).querySelector('[data-undo]').classList.toggle('hidden', !edited);
    $(form).closest('.set-row').classList.toggle('edited', edited);
  });
}

// Typed passwords must not stay behind for the next person
function resetSettings() {
  Object.keys(SET_FORMS).forEach(undoForm);
  $('pass-form').reset();
  ['home-pass', 'home-ssid', 'rep-chan', 'rep-bssid', 'rep-mac'].forEach(id => { $(id).value = ''; });
  document.querySelectorAll('#tab-wifi .action-banner, #tab-vpn .action-banner, #tab-system .action-banner').forEach(el => el.classList.add('hidden'));
}

document.querySelectorAll('[data-undo]').forEach(b => { b.onclick = () => undoForm(b.dataset.undo); });
Object.keys(SET_FORMS).forEach(f => ['input', 'change'].forEach(ev => $(f).addEventListener(ev, showEdits)));
wireEye('ap-key-eye', 'ap-key');
wireEye('pass-new-eye', 'pass-new');

// --- Rows -----------------------------------------------------------------
document.querySelectorAll('.set-row').forEach(row => {
  row.addEventListener('toggle', () => {
    if (!row.open) return;
    // A laptop has room for several, such as a test beside the log
    if (!matchMedia('(min-width: 1100px)').matches) document.querySelectorAll('.set-row[open]').forEach(o => { if (o !== row) o.open = false; });
    // Look once by itself, but not while connected: a scan briefly disturbs the Wi-Fi
    if (row.id === 'set-wifi' && !HOME_SCANNED && LAST_STATE.rep && !LAST_STATE.rep.connected && !HOME_JOIN) {
      HOME_SCANNED = true;
      runWifiScan();
    }
  });
});

// Opens the page a row is on, and the row
function openSetting(id) {
  switchTab($(id).closest('.tab-panel').id.slice(4));
  $(id).open = true;
  $(id).scrollIntoView({ block: 'start' });
}

const setText = (id, txt) => { if ($(id).textContent !== txt) $(id).textContent = txt; };

function busySwitching(banner) {
  if (!(LAST_STATE.ov || {}).transition_in_progress) return false;
  setBanner(banner, 'The router is changing its mode. Try again in a moment.', 'warn');
  return true;
}

function renderSettings() {
  const ov = LAST_STATE.ov || {};
  if (ov.uptime_sec === undefined) return;
  renderSetWifi(ov);
  renderSetAp(LAST_AP);
  renderSetVpn(LAST_STATE.ts);
  showEdits();
}

// --- Internet Wi-Fi -------------------------------------------------------
function renderSetWifi(ov) {
  const rep = LAST_STATE.rep || {};
  const st = PoaSettings.wifiState({ ov, rep: LAST_STATE.rep, mode: (LAST_STATE.fm || {}).mode || '', join: HOME_JOIN, exitSet: chosenExit(), vpn: PoaHome.vpnTrouble(LAST_STATE.ts) });
  setText('sv-wifi', st.value);
  setText('set-wifi-title', st.title);
  setText('set-wifi-msg', st.msg);
  const joining = st.kind === 'joining';
  $('set-wifi-acts').classList.toggle('hidden', !st.acts.length || HOME_ASK);
  homeDraw('set-wifi-acts', st.acts.map((a, i) => `<button type="button" class="btn primary" data-i="${i}">${esc(HOME_ACTS[a][0])}</button>`).join(''), i => HOME_ACTS[st.acts[i]][1]());
  $('set-lock').classList.toggle('hidden', !rep.locked_bssid || st.acts.includes('unlock') || joining);
  $('rep-disc-btn').classList.toggle('hidden', !rep.enabled && !joining);
  $('set-hidden-btn').classList.toggle('hidden', HOME_ASK || joining);
  if (ACTIVE_TAB !== 'wifi') return;
  $('home-join').classList.toggle('hidden', !HOME_ASK || joining);
  $('home-nets').classList.toggle('hidden', HOME_ASK || joining);
  homeNets();
}

$('set-unlock-btn').onclick = () => unlockWifi();
$('set-hidden-btn').onclick = () => askPassword({ ssid: '', encryption: 'psk2', hidden: true });

async function forgetNet(ssid) {
  const rep = LAST_STATE.rep || {};
  const inUse = rep.connected && rep.ssid === ssid;
  if (!await showConfirm(`Forget '${ssid}'?`, inUse ? 'The router disconnects from it now.' : 'You will need its password to connect again.', 'Forget')) return;
  try {
    const r = await ubus('luci.repeater', 'forget', { ssid });
    toast(r.output || 'Done', r.rc === 0 ? 'success' : 'error');
  } catch (e) { toast(NO_ANSWER, 'error', 6000); }
  refreshSecondary();
}

// --- Own Wi-Fi, country, radio --------------------------------------------
function renderSetAp(ap) {
  const st = PoaSettings.apState(ap);
  setText('sv-ap', st.value);
  if (ap.ssid === undefined) return;
  setText('set-ap-msg', st.msg);
  setField('ap-ssid', ap.ssid);
  setField('ap-key', '');
  setField('ap-enc', ap.encryption);
  setField('ap-country', ap.country || '00');
  setField('ap-chan', ap.channel || 'auto');
  setField('ap-ht', ap.htmode || 'HT20');
  setField('ap-distance', ap.distance || 0);
  setField('ap-hidden', !!ap.hidden);
  setField('ap-isolate', !!ap.isolate);
  setField('ap-dis', !!ap.disabled);
  const powers = '<option value="auto">Automatic</option>' + (ap.txpower_list || []).slice().reverse()
    .map(x => `<option value="${esc(x.dbm)}">${esc(x.dbm)} dBm (${esc(x.mw)} mW)</option>`).join('');
  if (HOME_DRAWN['ap-txpower'] !== powers && !isEdited($('ap-txpower'))) {
    HOME_DRAWN['ap-txpower'] = powers;
    $('ap-txpower').innerHTML = powers;
    delete $('ap-txpower').dataset.was;
  }
  setField('ap-txpower', ap.txpower || 'auto');
  ['ap-form', 'radio-form'].forEach(f => { $(f).disabled = false; });

  const turbo = !!ap.turbo;
  const name = (cc) => cc && cc !== '00' ? countryName(cc) : 'World default';
  setText('sv-country', turbo ? 'Replaced by TURBO RF' : name(ap.country));
  setText('set-country-msg', turbo ? `TURBO RF uses the rules of Panama. When you turn it off, ${name(ap.prev_country)} comes back.` : 'Sets the channels and the power that are legal where you are.');
  $('country-form').disabled = turbo;
  $('set-turbo-note').classList.toggle('hidden', !turbo);
}

async function saveAp(form, banner) {
  const change = formChanges(form), ap = LAST_AP;
  if (busySwitching(banner)) return;
  const err = PoaSettings.apError(ap, change);
  if (err) return setBanner(banner, err, 'error');
  const ask = PoaSettings.apWarning(change);
  if (ask && !await showConfirm(...ask)) return;
  hideBanner(banner);
  await withBusy($(form).querySelector('.btn.primary'), 'Saving...', async () => {
    try {
      const r = await ubus('luci.poaui', 'ap_set', change);
      if (r.rc !== 0) return setBanner(banner, r.output || 'The router refused this.', 'error');
    } catch (e) { return setBanner(banner, NO_ANSWER, 'error'); }
    const { key, ...shown } = change;
    LAST_AP = { ...ap, ...shown };
    setBanner(banner, PoaSettings.apSaved(ap, change), 'warn');
    formSaved(form);
    renderSetAp(LAST_AP);
    if (!change.disabled) followAp(banner, Date.now() + 120000);
  });
  showEdits();
}

// This device may have dropped off the Wi-Fi: say so until the router answers again
function followAp(banner, until) {
  setTimeout(async () => {
    try {
      const ap = await ubus('luci.poaui', 'ap_get');
      LAST_AP = ap;
      renderRadio(ap);
      renderSettings();
      setBanner(banner, 'Saved. The router answers again.', 'success');
      refreshFast();
    } catch (e) { if (SID && Date.now() < until) followAp(banner, until); }
  }, 4000);
}
$('ap-save-btn').onclick = () => saveAp('ap-form', 'ap-status-msg');
$('country-save-btn').onclick = () => saveAp('country-form', 'country-msg');
$('radio-save-btn').onclick = () => saveAp('radio-form', 'radio-msg');
$('set-turbo-off').onclick = () => $('wifi-turbo-btn').click();

// --- VPN ------------------------------------------------------------------
function renderSetVpn(ts) {
  const st = PoaSettings.vpnState(ts), exit = PoaSettings.exitState(ts);
  setText('sv-ts', st.value);
  setText('set-ts-msg', st.msg);
  const btn = $('ts-power-btn');
  btn.classList.toggle('hidden', !st.act);
  btn.dataset.act = st.act;
  if (!btn.classList.contains('is-busy')) {
    setText('ts-power-btn', st.act === 'down' ? 'Turn off' : (st.kind === 'signin' ? 'Sign in' : 'Turn on'));
    btn.classList.toggle('primary', st.act === 'up');
    btn.classList.toggle('ghost', st.act !== 'up');
  }
  let url = '';
  try {
    const u = new URL(st.kind === 'signin' ? ts.data.AuthURL : '');
    if (u.protocol === 'https:') url = u.href;
  } catch (e) {}
  $('ts-auth-link').classList.toggle('hidden', !url);
  if (url) $('ts-auth-link').href = url;

  setText('sv-exit', exit.value);
  setText('set-exit-msg', exit.msg);
  $('sv-exit').classList.toggle('bad', !!exit.bad);
  $('exit-form').disabled = !exit.usable;
  const choices = '<option value="">Direct</option>' + PoaSettings.exitChoices(ts)
    .map(x => `<option value="${esc(x.ip)}">${esc(x.name)}${x.online ? '' : ' (offline)'}</option>`).join('');
  const sel = $('ts-exit-sel');
  if (HOME_DRAWN['ts-exit-sel'] !== choices) {
    HOME_DRAWN['ts-exit-sel'] = choices;
    const chosen = sel.value;
    sel.innerHTML = choices;
    writeField(sel, chosen);
  }
  if (exit.usable) setField('ts-exit-sel', (PoaSettings.exitNode(ts) || {}).ip || '');

  const known = st.kind === 'on' && PoaSettings.tsKnown(ts);
  $('tsopt-form').disabled = !known;
  setText('sv-tsopt', !known ? '' : (((ts || {}).prefs || {}).RouteAll ? 'On' : 'Off'));
  setText('set-tsopt-msg', known ? '' : 'Turn Tailscale on to change these. Your choices are kept while it is off.');
  if (known) {
    const a = PoaSettings.tsArgs(ts, {});
    Object.entries(SET_FORMS['tsopt-form']).forEach(([k, id]) => setField(id, a[k]));
  }
}

// Changes some Tailscale options and keeps the rest. Returns '' or what went wrong.
async function tsApply(change) {
  const args = PoaSettings.tsArgs(LAST_STATE.ts, change);
  if (!args) return 'Turn Tailscale on first.';
  try {
    const r = await ubusPollJob('luci.tailscale', 'apply', args);
    if (r.pending) return NO_ANSWER;
    if (r.rc !== 0) return r.output || 'Tailscale refused this.';
  } catch (e) { return NO_ANSWER; }
  if (change.exit_node) localStorage.setItem('poa_exit', change.exit_node);
  return '';
}

async function saveTs(form, banner) {
  if (busySwitching(banner)) return;
  await withBusy($(form).querySelector('.btn.primary'), 'Saving...', async () => {
    hideBanner(banner);
    const err = await tsApply(formChanges(form));
    if (err) return setBanner(banner, err, 'error');
    formSaved(form);
    setBanner(banner, 'Saved.', 'success');
    refreshSecondary();
  });
  showEdits();
}
$('exit-save-btn').onclick = () => saveTs('exit-form', 'exit-msg');
$('ts-apply-btn').onclick = () => saveTs('tsopt-form', 'tsopt-msg');

async function applyTailscaleWithExit(next) {
  toast(next ? 'Sending traffic through the exit node...' : 'Switching to direct internet...', 'info');
  const err = await tsApply({ exit_node: next });
  if (err) toast(err, 'error', 6000);
  refreshSecondary();
}

async function tsAction(cmd, btn, banner, ends) {
  if (busySwitching(banner)) return;
  await withBusy(btn, 'One moment...', async () => {
    setBanner(banner, cmd === 'down' ? 'Turning Tailscale off...' : 'Starting Tailscale...', 'info');
    try {
      const r = await ubusPollJob('luci.tailscale', 'action', { cmd });
      if (r.rc !== 0) return setBanner(banner, r.output || 'Tailscale did not do this.', 'error');
      for (let i = 0; i < 12; i++) {
        const ts = LAST_STATE.ts = await ubus('luci.tailscale', 'status');
        const st = PoaSettings.vpnState(ts);
        if (ends(st, ts)) return hideBanner(banner);
        await new Promise(res => setTimeout(res, 1500));
      }
      setBanner(banner, 'This takes longer than usual. The status above follows by itself.', 'warn');
    } catch (e) { setBanner(banner, NO_ANSWER, 'error'); }
  });
  renderTailscaleSummary(LAST_STATE.ts);
  renderVpn(LAST_STATE.ts);
  renderSettings();
}
const tsUp = (st, ts) => ['on', 'approve'].includes(st.kind) || (st.kind === 'signin' && !!ts.data.AuthURL);

$('ts-power-btn').onclick = async () => {
  const down = $('ts-power-btn').dataset.act === 'down';
  if (down && !await showConfirm('Turn Tailscale off?', PoaSettings.viaTailnet(location.hostname)
    ? 'You opened this page through Tailscale, so you lose it. To turn Tailscale on again you must be near the router.'
    : 'Devices that reach this router through Tailscale lose it until you turn it on again.', 'Turn off')) return;
  await tsAction(down ? 'down' : 'up', $('ts-power-btn'), 'ts-status-msg', down ? (st) => st.kind === 'off' : tsUp);
};
$('ts-restart-btn').onclick = () => tsAction('restart', $('ts-restart-btn'), 'tsopt-msg', tsUp);

// Coming back from a sign-in page, or to a phone that slept
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !SID) return;
  refreshFast();
  if (ROW_PAGES.includes(ACTIVE_TAB)) refreshSecondary();
});

// --- Router password ------------------------------------------------------
$('pass-form').onsubmit = (e) => {
  e.preventDefault();
  const pass = $('pass-new').value;
  const err = PoaSettings.passwordError(pass, $('pass-new2').value);
  if (err) return setBanner('pass-msg', err, 'error');
  withBusy($('pass-save-btn'), 'Saving...', async () => {
    try {
      const r = await ubus('luci', 'setPassword', { username: 'root', password: pass });
      if (!r.result) return setBanner('pass-msg', 'The router did not accept this password. The old one still works.', 'error');
      $('pass-form').reset();
      setBanner('pass-msg', 'Changed. Use the new password the next time you sign in.', 'success');
    } catch (ex) { setBanner('pass-msg', 'The router did not answer. Try the new password first, then the old one.', 'error'); }
  });
};
