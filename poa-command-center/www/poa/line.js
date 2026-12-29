'use strict';
// The Line page: connect, disconnect, the devices of a line, saved lines and adding one.
// Loaded after home.js. What the page says is decided in line-state.js.

let LINE_RUN = 0;        // bumped to cancel whatever the page is currently waiting for
let LINE = null;         // the guided step on screen: { step, msg, kind, buttons, name }
let LINE_NAME = '';
let LINE_CHOSEN = '';    // the profile connected from this page, '-' for a typed address; the router does not remember machines
let LINE_TESTED = null;  // { ip, at, text, silent } after a test; silent says what did not answer
let LINE_SWITCH = '';    // where the slide switch was when the guided steps began
let LINE_CHECKS = {};    // ip -> { ok, text } from the Check buttons
let LINE_SHOWN = '';     // profile whose devices are shown while not connected
let LINE_ALL = false;     // all devices, or only the first few
let LINE_EDIT = null;    // the profile in the address form

const clock = () => new Date().toTimeString().slice(0, 5);
const lineProfile = () => PoaLine.activeProfile(LAST_STATE.fm, LINE_CHOSEN);

function lineView(step, msg, kind, buttons) {
  LINE = { step, msg, kind: kind || 'info', buttons: buttons || [], name: LINE_NAME };
  renderLine();
}

// Leaves the guided view. What the router has done so far stays, and the page shows it.
async function lineDone(run) {
  try {
    const ov = await ubus('luci.poaui', 'overview');
    const fm = await ubus('luci.fieldmode', 'status');
    if (run !== LINE_RUN) return;
    LAST_STATE.ov = ov;
    LAST_STATE.fm = fm;
    renderModeBadges(fm);
    renderKrones(fm);
  } catch (e) {}
  if (run !== LINE_RUN) return;
  LINE = null;
  renderLine();
  renderHome();
}
const STOP = [['Stop and go back', 'ghost', () => lineDone(++LINE_RUN)]];

// Polls fn every 1.5 s until it returns something truthy; null on timeout or cancel
async function lineWait(run, seconds, fn) {
  const end = Date.now() + seconds * 1000;
  let last = false;
  while (run === LINE_RUN && !last) {
    last = Date.now() >= end; // look once more: the phone may have slept through the whole wait
    try {
      const v = await fn();
      if (run !== LINE_RUN) return null;
      if (v) return v;
    } catch (e) {}
    if (!last) await new Promise(res => setTimeout(res, 1500));
  }
  return null;
}
// The slide switch changes the mode behind the page's back: then the steps on screen are wrong
async function lineStatus() {
  const run = LINE_RUN, o = await ubus('luci.poaui', 'overview');
  if (LINE && run === LINE_RUN && LINE_SWITCH && o.switch_pos && o.switch_pos !== 'unknown' && o.switch_pos !== LINE_SWITCH) {
    toast('The slide switch on the router was moved, so the steps stopped here. Unplug the cable until this page shows where the router is.', 'warn', 9000);
    lineDone(++LINE_RUN);
  }
  return o;
}
const noteSwitch = () => { LINE_SWITCH = ((LAST_STATE.ov || {}).switch_pos || '').replace('unknown', ''); };
const cableIs = (v) => async () => { const o = await lineStatus(); return Number(o.eth1_link) === v; };

// Before anything changed there is nothing to disconnect from, only a way back
function lineFail(step, reason, p, again) {
  lineView(step, reason, 'bad', [
    again && again[0] ? again : ['Try again', 'primary', again || (() => runLineWizard(p))],
    step < 2 ? ['Go back', 'ghost', () => lineDone(++LINE_RUN)] : ['Disconnect', 'ghost', () => disconnectLine()]
  ]);
}

// The address is taken. The router did not use it, and never picks one that is not on the person's own list
async function lineTaken(run, step, p, ip) {
  // On a customer's network, or with a list of own addresses, a guess could take somebody else's
  if (p.mode !== 'krones_machine' || String(p.tech_ips || '').split(/\s+/).some(x => x && x !== ip)) {
    return lineFail(step, `${ip} is already in use, and so is every other address saved for this line. The router did not take any. Ask the line's owner for a free one.`, p);
  }
  lineView(step, `${ip} is already in use. Looking for another address...`, 'warn', []);
  let scan = null;
  try {
    scan = await ubusPollJob('luci.poaui-diag', 'ot_scan', { subnet: ip.split('.').slice(0, 3).join('.') });
  } catch (e) {}
  if (run !== LINE_RUN) return;
  const o = PoaLine.otherAddress(ip, p.ot_netmask, p.ot_gateway, scan);
  const who = `${ip} is already in use${o.mac ? ` by the device ${o.mac}` : ''}. The router did not take it.`;
  if (!o.free) return lineFail(step, `${who} Try an address that is reserved for you.`, p);
  lineFail(step, `${who} Nobody answered on ${o.free}. Use it only if that address may be yours: a device that is switched off does not answer.`, p,
    [`Use ${o.free}`, 'primary', () => runLineWizard({ ...p, ot_ip: o.free, tech_ips: '' }, true)]);
}

// Line and Machine profiles go through the guided steps; L2 asks for the one laptop first
function connectProfile(p) {
  SELECTED_PROFILE_ID = p.id;
  if (PoaLine.isGuided(p)) return runLineWizard(p);
  SELECTED_MODE = p.mode;
  SELECTED_PROFILE_ID = '';
  updateOtFormVisibility();
  $('fm-apply-btn').click();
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

// Waits until the router owns ip on the line, or reports why it does not.
// The network restarts when the address is set, so the link may drop for a few seconds
async function waitLineAddress(run, ip) {
  let out = 0;
  return await lineWait(run, 35, async () => {
    const o = await lineStatus();
    out = Number(o.eth1_link) === 1 ? 0 : out + 1;
    if (out > 4) return { err: 'The cable is out.' };
    if (!out && String(o.eth1_ip || '').split('/')[0] === ip) return { ok: true };
    if (/^CONFLICT/.test(o.last_error || '') && o.last_error.includes(ip + ' ')) return { conflict: true };
    return null;
  }) || { err: `The router could not take ${ip}.` };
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

// The last step, also behind "Test now". The router is on the line already: silence is worth knowing, but no failure
async function testLine(run, p, ip) {
  lineView(4, 'Testing the connection to the line...', 'info', []);
  const gw = p.mode === 'krones_line' ? p.ot_gateway : '';
  const gwOk = !!gw && await lineAnswers(run, gw);
  const plcs = await linePlcTargets(p);
  let plc = '';
  for (const x of plcs) {
    if (run !== LINE_RUN) return;
    if (await lineAnswers(run, x)) { plc = x; break; }
  }
  if (run !== LINE_RUN) return;
  const o = await lineStatus();
  if (run !== LINE_RUN) return;
  LINE_TESTED = null;
  if (Number(o.eth1_link) === 1) {
    const at = clock(), noGw = gw && !gwOk, noPlc = plcs.length && !plc;
    const silent = noGw && noPlc ? 'nothing answers' : noGw ? 'the gateway does not answer' : noPlc ? 'the PLC does not answer' : !gw && !plcs.length ? 'there is nothing to test' : '';
    const text = [`The router is ${ip} here.`,
      gwOk && `The gateway ${gw} answers.`, noGw && `The gateway ${gw} does not answer. This can be the wrong switch port, VLAN or line.`,
      plc && `The PLC ${plc} answers.`, noPlc && `No answer from ${plcs.join(', ')}. The PLC may be off or have another address. You can go on working.`,
      silent === 'there is nothing to test' && 'No gateway or PLC address is known for it.',
      `Tested at ${at}.`].filter(Boolean).join(' ');
    LINE_TESTED = { ip, at, text, silent };
  }
  await lineDone(run);
}

async function testNow() {
  const fm = LAST_STATE.fm || {}, ip = String((LAST_STATE.ov || {}).eth1_ip || '').split('/')[0];
  const p = lineProfile() || { name: '', mode: fm.mode, ot_ip: fm.ot_ip || ip, ot_gateway: fm.ot_gateway || '', probe_ips: '' };
  const run = ++LINE_RUN;
  LINE_NAME = p.name;
  noteSwitch();
  try {
    await testLine(run, p, ip);
  } catch (e) {
    if (run === LINE_RUN) lineFail(4, 'Lost contact with the router: ' + e.message, p, testNow);
  }
}

// p: a saved line, or typed addresses without an id. moved: the cable is known to be in the right machine
async function runLineWizard(p, moved) {
  if (!p) return;
  const run = ++LINE_RUN;
  const live = () => run === LINE_RUN;
  noteSwitch();
  switchTab('krones');
  try {
    lineView(1, 'Looking at the cable...', 'info', []);
    const before = await lineStatus();
    if (!live()) return;
    let cable = Number(before.eth1_link) === 1;
    const mode = (LAST_STATE.fm || {}).mode || 'travel';
    if (cable && mode === 'travel' && !moved && /^eth/.test(before.default_dev || '') && (before.internet_ok || before.captive_portal)) {
      if (!await showConfirm('Is this the line cable?', 'The cable in the WAN port brings internet to the router now. If it is a hotel or office cable, cancel and unplug it first.', 'It is the line cable', 'primary')) {
        if (live()) await lineDone(run);
        return;
      }
      if (!live()) return;
    }
    LINE_NAME = p.name;
    // Many machines use the same addresses: a test through the old cable would praise the wrong machine
    if (cable && mode !== 'travel' && !moved) {
      lineView(0, `Unplug the cable from the machine you were at, then connect ${p.name}.`, 'info',
        [['The cable is already moved', 'primary', () => runLineWizard(p, true)], STOP[0]]);
      if (!await lineWait(run, 300, cableIs(0))) {
        if (live()) lineFail(0, 'The WAN cable is still plugged in.', p);
        return;
      }
      cable = false;
    }
    LINE_CHOSEN = p.id || '-';
    LINE_TESTED = null;

    let ip = p.ot_ip;
    const pool = String(p.tech_ips || '').split(/\s+/).filter(x => validIpv4(x) && x !== p.ot_ip);
    // Tries the other technician addresses of this line, which all belong to the person
    const nextOwn = async (step) => {
      if (!pool.length) return '';
      lineView(step, `${ip} is already in use. Looking for a free technician address...`, 'warn', []);
      const sr = await ubusPollJob('luci.poaui-diag', 'ot_scan', { subnet: ip.split('.').slice(0, 3).join('.'), profile_id: p.id, ips: pool.join(' ') });
      return ((sr && sr.suggested_free) || []).find(x => x !== ip) || '';
    };
    const set = async () => {
      lineView(1, `Setting the router to ${ip}...${cable ? ' It first checks that nobody else uses this address.' : ''}`, 'info', []);
      return await applyLineProfile(p, ip);
    };

    let r = await set();
    if (!live()) return;
    // With the cable in, the router finds a taken address before it changes anything
    if (r.rc !== 0 && /CONFLICT/.test(r.output || '')) {
      const next = await nextOwn(1);
      if (!live()) return;
      if (!next) return lineTaken(run, 1, p, ip);
      ip = next;
      r = await set();
      if (!live()) return;
    }
    if (r.rc !== 0) return lineFail(1, r.output || 'The mode change failed.', p);
    LAST_STATE.fm = { ...LAST_STATE.fm, mode: p.mode, ot_ip: ip };

    if (!cable) {
      lineView(2, 'The router notices the cable by itself. Before it uses its address, it checks that nobody else on the line has it. The LAN port is for your laptop, never for the line.', 'info', STOP);
      if (!await lineWait(run, 300, cableIs(1))) {
        if (live()) lineFail(2, 'No cable detected in the WAN port.', p);
        return;
      }
    }

    lineView(3, `Checking that nobody else uses ${ip}...`, 'info', []);
    let a = await waitLineAddress(run, ip);
    if (!live()) return;
    if (a.conflict) {
      const next = await nextOwn(3);
      if (!live()) return;
      if (!next) return lineTaken(run, 3, p, ip);
      ip = next;
      cable = true;
      r = await set();
      if (!live()) return;
      if (r.rc !== 0) return lineFail(3, r.output || 'The mode change failed.', p);
      a = await waitLineAddress(run, ip);
      if (!live()) return;
    }
    if (!a.ok) return lineFail(3, a.err || `${ip} is in use as well. The router did not take it.`, p);

    await testLine(run, p, ip);
  } catch (e) {
    if (live()) lineFail(3, 'Unplug the cable. Lost contact with the router: ' + e.message, p);
  }
}

async function disconnectLine() {
  const run = ++LINE_RUN;
  noteSwitch();
  LINE_NAME = '';
  LINE_TESTED = null;
  switchTab('krones');
  lineView(-1, 'Unplug the cable from the router\'s WAN port. The router then returns to Travel mode.', 'info', STOP);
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
  if (r && r.rc === 0) {
    toast('Disconnected. The router is in Travel mode.', 'success', 5000);
    await lineDone(run);
  } else lineView(-1, 'Leave the cable unplugged. ' + ((r && r.output) || 'The mode change failed.'), 'bad', [['Try again', 'primary', disconnectLine]]);
}
// --- Page -------------------------------------------------------------------
const LINE_ACTS = { disconnect: ['Disconnect from line', disconnectLine], travel: ['Back to Travel', disconnectLine], test: ['Test now', testNow] };

// Only the WAN port: the order of the ports differs between pictures of this router
function linePort(out) {
  return `<svg viewBox="0 0 300 130" role="img" aria-label="${out ? 'Pull the cable out of the port marked WAN' : 'Plug the cable into the port marked WAN'}">
    <rect x="196" y="14" width="92" height="102" rx="10" fill="var(--surface)" stroke="var(--blue-light)" stroke-width="3"/>
    <path d="M214 92V56h14V46h28v10h14v36z" fill="none" stroke="var(--blue-light)" stroke-width="3"/>
    <text x="242" y="36" text-anchor="middle" fill="var(--blue-light)" font-size="17" font-weight="700">WAN</text>
    <path d="M6 74h52" stroke="var(--muted)" stroke-width="10"/><rect x="58" y="54" width="46" height="40" rx="5" fill="var(--muted)"/>
    <path d="M${out ? '178 74h-52m14-13l-14 13 14 13' : '126 74h52m-14-13l14 13-14 13'}" fill="none" stroke="var(--blue-light)" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

function lineButtons(list) {
  [$('line-btn'), $('line-btn2')].forEach((btn, i) => {
    const b = list[i];
    btn.classList.toggle('hidden', !b);
    if (!b) return;
    if (btn.textContent !== b[0]) btn.textContent = b[0];
    btn.className = 'btn ' + b[1];
    btn.onclick = b[2];
  });
  $('line-acts').classList.toggle('hidden', !list.length);
}

function renderLine() {
  const ov = LAST_STATE.ov || {}, fm = LAST_STATE.fm || {};
  // A test counts only while the cable stays in
  if (Number(ov.eth1_link) === 0 || PoaHome.lineProblem(ov, fm.ot_ip) || fm.mode === 'travel') { if (!LINE) LINE_TESTED = null; }
  if (fm.mode === 'travel' && !LINE) LINE_CHECKS = {};
  const profile = lineProfile();
  const st = LINE ? PoaLine.runState(LINE) : PoaLine.lineState({ ov, fm, profile, offline: offlineInfo(), tested: LINE_TESTED });
  $('line-state').className = 'home-state ' + st.color;
  [['line-label', st.label], ['line-title', st.title], ['line-msg', st.msg]].forEach(([id, txt]) => {
    if ($(id).textContent !== txt) $(id).textContent = txt;
  });
  lineButtons(LINE ? LINE.buttons : st.acts.map((a, i) => [LINE_ACTS[a][0], i || !st.main ? 'ghost' : 'primary', LINE_ACTS[a][1]]));

  const step = LINE ? LINE.step : 0, bad = !!LINE && LINE.kind === 'bad';
  const out = !!LINE && LINE.kind !== 'good' && (step <= 0 || (bad && /^Unplug the cable\./.test(LINE.msg)));
  const pic = out || (!!LINE && step === 2);
  $('line-pic').classList.toggle('hidden', !pic);
  if (pic) homeDraw('line-pic', linePort(out));
  $('line-steps').classList.toggle('hidden', !LINE || step <= 0);
  if (LINE && step > 0) {
    homeDraw('line-steps', PoaLine.STEPS.map((s, i) => {
      const c = i < step ? 'done' : (i === step ? (bad ? 'bad' : 'now') : '');
      return `<li class="${c}"${i === step ? ' aria-current="step"' : ''}><span class="line-num">${i < step ? '✓' : (i === step && bad ? '!' : i + 1)}</span>${esc(s)}</li>`;
    }).join(''));
  }
  const choose = !LINE && !!st.choose;
  $('line-choose').classList.toggle('hidden', !choose);
  // While on a line the same list waits below the devices
  const saved = !LINE && !!st.saved;
  $('line-saved').classList.toggle('hidden', !saved);
  const home = saved ? $('line-saved') : $('tab-krones');
  if ($('line-choose').parentNode !== home) home.insertBefore($('line-choose'), saved ? null : $('ndc-dir-card'));
  if (saved) $('line-choose').classList.remove('hidden');
  if (choose || saved) renderSavedLines(fm, saved && profile ? profile.id : '');
  else LINE_SHOWN = '';
  $('line-switch').classList.toggle('hidden', !choose || !fm.ot_ip);
  if (choose) setText('line-switch-ip', fm.ot_ip || '');
  $('line-keep').classList.toggle('hidden', !!LINE || !st.devices || !!profile || !PoaLine.isGuided(fm));
  const q = $('lq-ip');
  if (!q.value && q !== document.activeElement && fm.ot_ip && !q.dataset.touched) q.value = fm.ot_ip;
  // One way at a time: no direct mode switch while the guided steps run
  ['line-l2', 'line-expert'].forEach(id => $(id).classList.toggle('hidden', !!LINE));
  renderLineDevices(!LINE && !!st.devices, profile);
}

// onId: the line in use. It cannot be connected again or deleted from under itself
function renderSavedLines(fm, onId) {
  const profs = fm.profiles || [];
  homeDraw('line-list', profs.map((p, i) => {
    const kind = p.mode === 'krones_line' ? 'Whole line' : (p.mode === 'krones_machine' ? 'Single machine' : (MODE_NAMES[p.mode] || p.mode));
    const sub = [kind, p.customer, p.location, p.plant_nr].filter(Boolean).join(', ');
    return `<div class="home-list line-card"><div class="line-card-main"><div class="home-row-txt"><strong>${esc(p.name)}</strong><span class="home-sub">${esc(sub)}</span><span class="home-sub mono">${esc(p.ot_ip || '')}</span></div>
      ${p.id === onId ? '<span class="mode-live-tag">In use now</span>' : `<button type="button" class="btn ${fm.mode === 'travel' ? 'primary' : 'ghost'}" data-i="${i * 5}" aria-label="Connect to ${esc(p.name)}">Connect</button>`}</div>
      <details><summary>${[p.has_catalog && 'Devices', PoaLine.isGuided(p) && 'edit', 'share', p.id !== onId && 'delete'].filter(Boolean).join(', ').replace(/^./, c => c.toUpperCase())}<span class="sr-only"> ${esc(p.name)}</span></summary><div class="home-acts">
      ${p.has_catalog ? `<button type="button" class="btn ghost" data-i="${i * 5 + 1}">Devices</button>` : ''}
      ${PoaLine.isGuided(p) ? `<button type="button" class="btn ghost" data-i="${i * 5 + 2}">Edit</button>` : ''}
      <button type="button" class="btn ghost" data-i="${i * 5 + 3}">Share</button>
      ${p.id === onId ? '' : `<button type="button" class="btn danger ghost" data-i="${i * 5 + 4}">Delete</button>`}</div></details></div>`;
  }).join(''), n => {
    const p = profs[Math.floor(n / 5)];
    [() => connectProfile(p), () => showLineDevices(p), () => openLineForm(p),
      () => shareProfile(p).catch(e => toast('Share error: ' + e.message, 'error')), () => delProfile(p.id)][n % 5]();
  });
}

// --- Devices ------------------------------------------------------------------
async function loadLineCatalog(p) {
  try {
    const r = await ubus('luci.fieldmode', 'get_line_catalog', { id: p.id });
    if (!r || !r.ok || !r.catalog) throw new Error((r && r.error) || 'not found');
    NDC_DIR_PROFILE_ID = p.id;
    NDC_DIR_CATALOG = r.catalog;
    renderLine();
  } catch (e) { toast('Could not read the device list: ' + e.message, 'error'); }
}

async function showLineDevices(p) {
  LINE_SHOWN = p.id;
  $('ndc-dir-search').value = '';
  LINE_ALL = false;
  if (NDC_DIR_PROFILE_ID !== p.id || !NDC_DIR_CATALOG) await loadLineCatalog(p);
  renderLine();
  $('ndc-dir-card').scrollIntoView({ block: 'start' });
}

function rolePorts(role) {
  if (role === 'plc') return '102,80';
  if (role === 'hmi') return '5900,80';
  if (role === 'ipc') return '5900,3389,80';
  if (role === 'switch' || role === 'router') return '80,443,22';
  return '80';
}

const LINE_FEW = 8;
function renderLineDevices(live, profile) {
  const fm = LAST_STATE.fm || {};
  if (LINE_SHOWN) live = live && !!profile && profile.id === LINE_SHOWN; // another line was opened from the list
  const p = live ? profile : (fm.profiles || []).find(x => x.id === LINE_SHOWN);
  $('ndc-dir-card').classList.toggle('hidden', !live && !p);
  if (!live && !p) return;
  const cat = p && NDC_DIR_PROFILE_ID === p.id ? NDC_DIR_CATALOG : null;
  if (live && p && p.has_catalog && !cat && NDC_LAST_LOADED_CAT_ID !== p.id) {
    NDC_LAST_LOADED_CAT_ID = p.id; // once: a broken file must not be asked for every 5 seconds
    loadLineCatalog(p);
  }
  const all = PoaLine.lineDevices(live ? fm : { mode: '' }, p, cat);
  const list = PoaLine.filterDevices(all, NDC_DIR_ROLE, $('ndc-dir-search').value);
  const title = `${live ? 'Devices' : `Devices of ${p.name}`}, ${list.length === all.length ? '' : list.length + ' of '}${all.length}`;
  if ($('ndc-dir-title').textContent !== title) $('ndc-dir-title').textContent = title;
  $('ndc-dir-close').classList.toggle('hidden', live);
  const open = live || fm.mode === 'krones_l2'; // in L2 the laptop reaches the line itself, the router cannot check for it
  $('ndc-dir-find').classList.toggle('hidden', all.length < 8);

  const m = (cat && cat.meta) || {}, tech = (cat && cat.tech_ips) || [];
  $('ndc-dir-file').classList.toggle('hidden', !cat);
  $('ndc-dir-meta').textContent = [
    m.customer, m.plant_nr && 'Plant ' + m.plant_nr, m.description, m.subnet_id && `${m.subnet_id} / ${m.netmask || ''}`,
    m.gateway && 'Gateway ' + m.gateway, m.vlan_id && 'VLAN ' + m.vlan_id,
    tech.length && `Technician addresses ${tech[0]} to ${tech[tech.length - 1]} (${tech.length})`,
    fm.mode === 'krones_line' && p && fm.active_profile === p.id && 'Host names work on this router'
  ].filter(Boolean).join(' • ');

  const shown = LINE_ALL ? list : list.slice(0, LINE_FEW);
  $('ndc-dir-all').classList.toggle('hidden', shown.length === list.length);
  if (shown.length < list.length) $('ndc-dir-all').textContent = `Show all ${list.length}`;
  homeDraw('ndc-dir-list', shown.map((d, i) => {
    const c = live && LINE_CHECKS[d.ip];
    const name = d.machine || d.eq || d.desc || d.host || d.ip;
    const sub = [(d.role || 'device').toUpperCase(), d.eq !== name && d.eq, d.desc !== name && d.desc, d.host !== name && d.host].filter(Boolean).join(' • ');
    const vnc = d.role === 'hmi' || d.role === 'ipc';
    return `<div class="home-row line-dev"><span class="home-row-txt"><strong>${esc(name)}</strong><span class="home-sub">${esc(sub)}</span>
      <span class="home-sub mono line-ip">${esc(d.ip)}${d.real_ip ? ` (real ${esc(d.real_ip)})` : ''}</span></span>
      ${c ? `<span class="line-check ${c.ok ? 'ok' : 'no'}">${esc(c.text)}</span>` : ''}
      ${open ? `<span class="line-dev-acts">${live ? `<button type="button" class="btn ghost" data-i="${i * 3}" aria-label="Check ${esc(name)}">Check</button>` : ''}
        <a class="btn ghost" href="http://${esc(d.ip)}" target="_blank" rel="noopener noreferrer" aria-label="Web page of ${esc(name)}">Web</a>
        ${vnc ? `<a class="btn ghost" href="vnc://${esc(d.ip)}:5900" aria-label="VNC to ${esc(name)}">VNC</a><button type="button" class="btn ghost" data-i="${i * 3 + 1}" aria-label="VNC file for ${esc(name)}">File</button><button type="button" class="btn ghost" data-i="${i * 3 + 2}" aria-label="Copy the VNC address of ${esc(name)}">Copy</button>` : ''}</span>` : ''}</div>`;
  }).join('') || '<div class="home-row"><span class="home-sub">No matching devices.</span></div>', n => {
    const d = list[Math.floor(n / 3)];
    [() => checkDevice(d), () => downloadVncFile(d.ip, d.host || d.machine || d.eq || d.ip), () => {
      copyText(d.ip + ':5900', 'Copied ' + d.ip + ':5900');
    }][n % 3]();
  });
}

async function checkDevice(d) {
  if ((LINE_CHECKS[d.ip] || {}).busy) return;
  LINE_CHECKS[d.ip] = { busy: true, text: 'Checking...' };
  renderLine();
  try {
    const r = await ubusPollJob('luci.poaui-diag', 'device_probe', { ip: d.ip, ports: rolePorts(d.role) });
    if (!r || r.error || r.pending) throw new Error((r && r.error) || 'no result');
    const names = { 102: 'S7', 80: 'web', 443: 'web (https)', 5900: 'VNC', 3389: 'remote desktop', 22: 'SSH' };
    const open = Object.keys(r.ports || {}).filter(x => r.ports[x]).map(x => names[x] || x);
    const ok = !!r.ping || open.length > 0;
    LINE_CHECKS[d.ip] = { ok, text: `${ok ? 'Answers' + (open.length ? ': ' + open.join(', ') : '') : 'No answer'}, ${clock()}` };
  } catch (e) { LINE_CHECKS[d.ip] = { ok: false, text: `Check failed: ${e.message}` }; }
  renderLine();
}

$('ndc-dir-close').onclick = () => { LINE_SHOWN = ''; NDC_LAST_LOADED_CAT_ID = ''; renderLine(); };
$('ndc-dir-all').onclick = () => { LINE_ALL = true; renderLine(); };
$('ndc-dir-search').oninput = () => renderLine();
document.querySelectorAll('#ndc-role-chips .chip').forEach(btn => {
  btn.onclick = () => {
    NDC_DIR_ROLE = btn.dataset.nrole;
    document.querySelectorAll('#ndc-role-chips .chip').forEach(x => { x.classList.toggle('active', x === btn); x.setAttribute('aria-pressed', String(x === btn)); });
    renderLine();
  };
});

// --- Add a line -----------------------------------------------------------------
function openLinePanel(id) {
  ['line-ndc', 'line-form'].forEach(x => $(x).classList.toggle('hidden', x !== id));
  if (id) $(id).scrollIntoView({ block: 'start' });
}
$('line-add-ndc').onclick = () => openLinePanel('line-ndc');
$('line-add-form').onclick = () => openLineForm(null);
document.querySelectorAll('[data-line-close]').forEach(b => { b.onclick = () => openLinePanel(''); });

const LINE_FIELDS = { name: 'lf-name', ot_ip: 'lf-ip', ot_netmask: 'lf-mask', ot_gateway: 'lf-gw', ot_routes: 'lf-routes', probe_ips: 'lf-plc' };
function lineFormKind() {
  $('lf-line').classList.toggle('hidden', $('lf-mode').value !== 'krones_line');
}
$('lf-mode').onchange = lineFormKind;

// start: addresses to begin a new line with
function openLineForm(p, start) {
  LINE_EDIT = p;
  if ($('line-saved').contains($('line-choose'))) $('line-saved').open = true;
  $('line-form-title').textContent = p ? `Edit ${p.name}` : (start ? 'Save this connection' : 'Type the addresses');
  p = p || start;
  $('lf-mode').value = p ? p.mode : 'krones_machine';
  Object.keys(LINE_FIELDS).forEach(k => { $(LINE_FIELDS[k]).value = p ? (p[k] || '') : (k === 'ot_netmask' ? '255.255.255.0' : ''); });
  $('lf-err').textContent = '';
  lineFormKind();
  openLinePanel('line-form');
  $('lf-name').focus();
}

$('line-form').onsubmit = async (e) => {
  e.preventDefault();
  const mode = $('lf-mode').value, isLine = mode === 'krones_line';
  const v = {};
  Object.keys(LINE_FIELDS).forEach(k => { v[k] = $(LINE_FIELDS[k]).value.trim(); });
  if (!isLine) v.ot_gateway = v.ot_routes = v.probe_ips = ''; // the router keeps these for lines only
  const err = !v.name ? 'Enter a name.' : otInputError(mode, v.ot_ip, v.ot_netmask, v.ot_gateway, v.ot_routes) ||
    (v.probe_ips.split(/\s+/).filter(Boolean).some(ip => !validIpv4(ip)) ? 'The PLC address is not valid.' : '') ||
    (isLine && !v.ot_gateway && !v.probe_ips ? 'Enter the gateway or a PLC. Without one the connection cannot be tested.' : '');
  $('lf-err').textContent = err;
  if (err) return;
  const old = LINE_EDIT || {};
  // A new own address must be among the technician addresses, or a conflict would skip it
  const pool = String(old.tech_ips || '').split(/\s+/).filter(Boolean);
  const args = {};
  PROFILE_KEYS.forEach(k => { args[k] = String(old[k] ?? ''); });
  Object.assign(args, v, { mode });
  if (pool.length && !pool.includes(v.ot_ip)) args.tech_ips = [v.ot_ip].concat(pool).join(' ');
  if (old.id) args.overwrite_id = old.id;
  await withBusy($('line-form').querySelector('[type=submit]'), 'Saving...', async () => {
    try {
      const r = await ubus('luci.fieldmode', 'save_profile', args);
      if (!r || r.rc !== 0) { $('lf-err').textContent = (r && r.output) || 'Saving failed.'; return; }
      openLinePanel('');
      toast(`Saved '${v.name}'`, 'success');
      await lineDone(LINE_RUN);
    } catch (e2) { $('lf-err').textContent = e2.message; }
  });
};

// --- Connect with an address, nothing saved -------------------------------------
$('lq-ip').oninput = () => { $('lq-ip').dataset.touched = '1'; };
$('line-quick').onsubmit = (e) => {
  e.preventDefault();
  const v = (id) => $(id).value.trim();
  const ip = v('lq-ip'), mask = v('lq-mask') || '255.255.255.0', gw = v('lq-gw'), routes = v('lq-routes');
  const mode = gw ? 'krones_line' : 'krones_machine';
  const err = routes && !gw ? 'Other networks need the gateway of the line.' : otInputError(mode, ip, mask, gw, routes);
  $('lq-err').textContent = err || '';
  if (err) return;
  runLineWizard({ id: '', name: ip, mode, ot_ip: ip, ot_netmask: mask, ot_gateway: gw, ot_routes: routes, tech_ips: '', probe_ips: '' });
};
$('line-keep').onclick = () => {
  const fm = LAST_STATE.fm || {}, line = fm.mode === 'krones_line';
  openLineForm(null, { mode: fm.mode, name: '', ot_ip: fm.ot_ip, ot_netmask: fm.ot_netmask, ot_gateway: line ? fm.ot_gateway : '', ot_routes: line ? fm.ot_routes : '', probe_ips: '' });
};

function openExpert(id) {
  switchTab('krones');
  if (LINE) return toast('Finish or stop the guided steps first', 'warn');
  $('line-expert').open = true;
  const row = id ? $(id).closest('.set-row') : $('exp-mode');
  row.open = true;
  if (id) $(id).click();
  row.scrollIntoView({ block: 'start' });
}
$('line-l2-link').onclick = () => { openExpert(); document.querySelector('.mode-card[data-mode=krones_l2]').click(); };
