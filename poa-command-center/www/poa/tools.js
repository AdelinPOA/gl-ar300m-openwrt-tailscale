'use strict';
// The Tools page. Loaded after settings.js. What it says is decided in tools-state.js.

let LAST_CPU = null;
let INSPECT_ERR = '';
let LOG_ERR = '';
let LOG_PROBLEMS = false;
let LOG_BUSY = false;

function showTool(id) {
  switchTab('system');
  $(id).open = true;
  $(id).scrollIntoView({ block: 'start' });
}

const toolValue = (id, v) => { setText(id, v.value); $(id).classList.toggle('bad', !!v.bad); };
const kvRows = (list) => list.filter(r => r[1]).map(([k, v]) => `<div><span class="muted">${esc(k)}</span><span>${esc(v)}</span></div>`).join('');

// --- Router health, devices, traffic: from the status the page reads every 5 seconds ---
function renderTools(ov) {
  const cpu = computeCpuPct(ov.cpu_ticks);
  if (cpu !== null) LAST_CPU = cpu;
  const h = PoaTools.health(ov, LAST_CPU);
  toolValue('tv-health', h);
  setText('side-cpu', LAST_CPU === null ? '...' : LAST_CPU + '%');
  setText('side-ram', h.bars[1].pct === null ? '...' : h.bars[1].pct + '%');
  homeDraw('health-bars', h.bars.map(b => `<div class="tool-bar"><span><strong>${esc(b.name)}</strong><span class="${b.bad ? 'bad' : ''}">${esc(b.text)}</span></span>
    <div class="bar"><div class="bar-fill ${b.bad ? 'red' : 'blue'}" style="width:${b.pct || 0}%"></div></div></div>`).join(''));
  const swap = ov.swap_total_kb ? `${Math.round((ov.swap_total_kb - (ov.swap_free_kb || 0)) / 1024)} of ${Math.round(ov.swap_total_kb / 1024)} MB used` : 'Off';
  homeDraw('health-info', kvRows([
    ['Running for', fmtUptime(ov.uptime_sec || 0)], ['Model', ov.hw_model], ['Version', ov.poa_version], ['OpenWrt', ov.fw_version],
    ['Kernel', ov.kernel], ['Load, last 1, 5 and 15 minutes', ov.load], ['Compressed memory (ZRAM)', swap],
    ['TCP congestion control', String(ov.tcp_cc || '').toUpperCase()], ['LAN port', ov.lan_link_speed], ['WAN port', ov.wan_link_speed],
    ['Light on the router', PoaTools.LEDS[ov.led_pattern]], ['Control service', ov.guard_running ? 'Running' : 'Not running']
  ]));
  LAST_CLIENTS = ov.clients || [];
  setText('tv-clients', String(LAST_CLIENTS.length));
  renderClients();
  renderTraffic(ov);
}

function renderClients() {
  const q = $('client-filter').value.trim().toLowerCase();
  const list = LAST_CLIENTS.filter(c => !q || [c.host, c.ip, c.mac].join(' ').toLowerCase().includes(q));
  $('client-find').classList.toggle('hidden', LAST_CLIENTS.length < 6 && !q);
  homeDraw('clients-list', list.map(c => {
    const traffic = c.conn === 'wifi' && (Number(c.rx_bytes) || Number(c.tx_bytes))
      ? `Received ${fmtBytes(c.tx_bytes)}, sent ${fmtBytes(c.rx_bytes)}, here for ${fmtUptime(c.connected_sec)}` : '';
    return homeRowRaw(`<strong>${esc(c.host || c.ip)}</strong><span class="home-sub">${esc(PoaTools.clientText(c))}</span>
      <span class="home-sub mono">${esc(c.ip)} &nbsp; ${esc(c.mac)}</span>${traffic ? `<span class="home-sub">${esc(traffic)}</span>` : ''}`, c.conn === 'wifi' ? wifiBarsSvg(c.signal) : '');
  }).join('') || `<p class="home-row home-sub">${q ? 'No device matches.' : 'No device is connected to this router now.'}</p>`);
}
const homeRowRaw = (txt, end) => `<div class="home-row"><span class="home-row-txt">${txt}</span>${end}</div>`;
$('client-filter').oninput = renderClients;

function renderTraffic(ov) {
  const rx = Number(ov.rx_bytes) || 0, tx = Number(ov.tx_bytes) || 0, now = Date.now(), dev = ov.traffic_dev || '';
  let down = 0, up = 0;
  if (BW.prevDev === dev && BW.prevTs !== null && rx >= BW.prevRx && tx >= BW.prevTx) {
    const sec = (now - BW.prevTs) / 1000;
    if (sec >= 0.5) {
      down = Math.min(300, (rx - BW.prevRx) * 8 / (sec * 1e6));
      up = Math.min(300, (tx - BW.prevTx) * 8 / (sec * 1e6));
    }
  }
  Object.assign(BW, { prevDev: dev, prevRx: rx, prevTx: tx, prevTs: now, peak: Math.max(BW.peak, down, up) });
  LAST_STATE.bw = { rx: down, tx: up };
  BW.rxHist.push(down); BW.rxHist.shift();
  BW.txHist.push(up); BW.txHist.shift();
  const mbps = (v) => (v >= 10 ? Math.round(v) : v.toFixed(1)) + ' Mbps';
  setText('tv-traffic', `↓ ${mbps(down)}, ↑ ${mbps(up)}`);
  setText('tr-rx', mbps(down));
  setText('tr-tx', mbps(up));
  const top = Math.max(1, ...BW.rxHist, ...BW.txHist) * 1.15;
  setText('chart-y-max', mbps(top));
  setText('chart-y-mid', mbps(top / 2));
  const path = (arr) => arr.map((v, i) => `${i ? 'L' : 'M'}${(i / (arr.length - 1) * 400).toFixed(1)},${(100 - v / top * 96).toFixed(1)}`).join(' ');
  [['rx', BW.rxHist], ['tx', BW.txHist]].forEach(([id, hist]) => {
    const d = path(hist);
    $('path-' + id).setAttribute('d', d);
    $(`path-${id}-area`).setAttribute('d', d + ' L400,100 L0,100 Z');
  });
  homeDraw('traffic-info', kvRows([
    ['Highest since you opened this page', mbps(BW.peak)], ['Internet, since the router started', `↓ ${fmtBytes(rx)}, ↑ ${fmtBytes(tx)}`],
    ['Through Tailscale', `↓ ${fmtBytes(ov.ts_rx_bytes)}, ↑ ${fmtBytes(ov.ts_tx_bytes)}`], ['Measured on', dev]
  ]));
}

function renderMap() {
  if ($('tool-map').open && window.PoaTopo) PoaTopo.renderLiveTopology($('unifi-topo-wrap'), LAST_STATE);
}

// --- Connection test ------------------------------------------------------
function setDiagMode(mode) {
  ACTIVE_DIAG_MODE = mode;
  $('diag-mode-ctrl').querySelectorAll('.seg-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.dmode === mode);
    b.setAttribute('aria-pressed', String(b.dataset.dmode === mode));
  });
  $('tool-port-wrap').classList.toggle('hidden', mode !== 'tcp');
}
$('diag-mode-ctrl').querySelectorAll('.seg-btn').forEach(b => { b.onclick = () => setDiagMode(b.dataset.dmode); });
setDiagMode('ping');

document.querySelectorAll('[data-tool]').forEach(b => {
  b.onclick = () => {
    const [host, port, mode] = b.dataset.tool.split('|');
    setDiagMode(mode);
    $('tool-host').value = host;
    $('tool-port').value = port;
    runTest();
  };
});

async function runTest() {
  if ($('tool-run-btn').disabled) return;
  const mode = ACTIVE_DIAG_MODE, host = $('tool-host').value.trim(), port = $('tool-port').value.trim();
  const err = PoaTools.testError(mode, host, port);
  $('tool-err').textContent = err;
  if (err) return;
  const show = (kind, title, msg, out) => {
    $('tool-result').className = '';
    $('tool-state').className = 'home-state ' + { good: 'green', warn: 'amber', bad: 'red', busy: 'gray' }[kind];
    setText('tool-title', title);
    setText('tool-msg', msg);
    $('tool-full').classList.toggle('hidden', !out);
    setText('tool-out', out);
    setText('tv-test', { good: 'Works', warn: 'Look at the result', bad: 'Failed', busy: 'Testing...' }[kind]);
  };
  show('busy', `Testing ${host}...`, mode === 'traceroute' ? 'This can take half a minute.' : 'This takes a few seconds.', '');
  await withBusy($('tool-run-btn'), 'Testing...', async () => {
    try {
      const r = await ubusPollJob('luci.poaui-diag', 'tool_test', { host, port: mode === 'tcp' ? port : '', mode });
      const v = PoaTools.testResult(mode, host, port, r);
      show(v.kind, v.title, v.msg, (r && r.output) || '');
    } catch (e) { show('bad', 'The test did not run', e.message, ''); }
  });
}
$('tool-form').onsubmit = (e) => { e.preventDefault(); runTest(); };
$('tool-copy-btn').onclick = () => copyText($('tool-out').textContent, 'Copied');

// --- Services, addresses, routes ------------------------------------------
function renderInspector() {
  const i = LAST_INSPECT, tab = ACTIVE_INSP_TAB;
  $('insp-tab-ctrl').querySelectorAll('.seg-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.itab === tab);
    b.setAttribute('aria-pressed', String(b.dataset.itab === tab));
  });
  const sv = PoaTools.services(i && i.services);
  toolValue('tv-inspect', INSPECT_ERR && !i ? { value: 'Not read', bad: true } : sv);
  setText('insp-err', INSPECT_ERR ? `${INSPECT_ERR}${i ? ' This is what it said before.' : ''}` : '');
  $('insp-err').classList.toggle('hidden', !INSPECT_ERR);
  $('insp-services').classList.toggle('hidden', tab !== 'services' || !i);
  $('insp-pre').classList.toggle('hidden', tab === 'services' && !!i);
  homeDraw('insp-services', sv.rows.map(r => homeRowRaw(`<strong>${esc(r.name)}</strong><span class="home-sub mono">${esc(r.id)}${r.pid ? ', process ' + esc(r.pid) : ''}</span>`,
    `<span class="set-val${r.bad ? ' bad' : ''}">${r.text}</span>`)).join(''));
  const text = !i ? (INSPECT_ERR ? 'Nothing was read.' : 'Reading...') : {
    services: '', interfaces: [i.interfaces, i.switch_ports && 'Ports\n' + i.switch_ports].filter(Boolean).join('\n\n'), routes: i.routes, arp: i.arp
  }[tab] || 'The list is empty.';
  setText('insp-pre', text);
}
async function refreshInspector() {
  try {
    LAST_INSPECT = await ubus('luci.poaui', 'net_inspect', {}, 20000);
    INSPECT_ERR = '';
  } catch (e) { INSPECT_ERR = e.message; }
  renderInspector();
}
$('insp-refresh-btn').onclick = () => withBusy($('insp-refresh-btn'), 'Reading...', refreshInspector);
$('insp-tab-ctrl').querySelectorAll('.seg-btn').forEach(b => { b.onclick = () => { ACTIVE_INSP_TAB = b.dataset.itab; renderInspector(); }; });

// --- System log -----------------------------------------------------------
function renderLogs() {
  const all = PoaTools.logLines(LAST_LOGS_RAW, '', false);
  const list = PoaTools.logLines(LAST_LOGS_RAW, $('logs-filter').value, LOG_PROBLEMS);
  const n = all.filter(l => l.level === 'err').length;
  if (all.length) setText('tv-logs', n ? `${n} ${n === 1 ? 'error' : 'errors'} in the last ${all.length} lines` : 'No errors');
  $('logs-err').classList.toggle('hidden', !LOG_ERR);
  setText('logs-err', LOG_ERR ? `${LOG_ERR}${all.length ? ' These are the lines from before.' : ''}` : '');
  $('logs-dl-btn').disabled = !LAST_LOGS_RAW;
  const box = $('logs-out'), end = box.scrollTop + box.clientHeight >= box.scrollHeight - 8;
  homeDraw('logs-out', list.map(l => `<div class="log-line ${l.level ? 'log-' + l.level : ''}">${esc(l.text)}</div>`).join('')
    || `<p class="muted">${all.length ? 'No line matches.' : (LOG_BUSY ? 'Reading the log...' : (LOG_ERR ? 'Nothing was read.' : 'The log is empty.'))}</p>`);
  if (end) box.scrollTop = box.scrollHeight; // the newest line is the last one
}
async function fetchLogs() {
  if (LOG_BUSY) return;
  LOG_BUSY = true;
  if (!LAST_LOGS_RAW) renderLogs();
  try {
    const r = await ubus('luci.poaui', 'logs', { lines: Number($('logs-lines').value) || 100 }, 20000);
    LAST_LOGS_RAW = r.output || '';
    LOG_ERR = '';
  } catch (e) { LOG_ERR = e.message; }
  LOG_BUSY = false;
  renderLogs();
}
$('logs-refresh-btn').onclick = () => withBusy($('logs-refresh-btn'), 'Reading...', fetchLogs);
$('logs-lines').onchange = fetchLogs;
$('logs-filter').oninput = renderLogs;
$('logs-problems-btn').onclick = () => {
  LOG_PROBLEMS = !LOG_PROBLEMS;
  $('logs-problems-btn').classList.toggle('active', LOG_PROBLEMS);
  $('logs-problems-btn').setAttribute('aria-pressed', String(LOG_PROBLEMS));
  renderLogs();
};
function followLog(on) {
  clearInterval(LOG_AUTO_TIMER);
  LOG_AUTO_TIMER = on ? setInterval(() => { if (!document.hidden && ACTIVE_TAB === 'system' && $('tool-logs').open) fetchLogs(); }, 5000) : null;
  $('logs-auto-btn').classList.toggle('active', on);
  $('logs-auto-btn').setAttribute('aria-pressed', String(on));
  if (on) fetchLogs();
}
$('logs-auto-btn').onclick = () => followLog(!LOG_AUTO_TIMER);
$('logs-dl-btn').onclick = () => {
  if (!LAST_LOGS_RAW) return toast('Load logs first', 'warn');
  saveFile('poa-wrt-system.log', LAST_LOGS_RAW, 'text/plain');
};

// A row reads its data when it is opened
$('tool-logs').addEventListener('toggle', () => { if ($('tool-logs').open) fetchLogs(); });
$('tool-inspect').addEventListener('toggle', () => { if ($('tool-inspect').open) refreshInspector(); });
$('tool-map').addEventListener('toggle', renderMap);

// Nothing read by one person stays for the next
function resetTools() {
  followLog(false);
  LAST_INSPECT = null;
  LAST_LOGS_RAW = INSPECT_ERR = LOG_ERR = '';
  $('tool-form').reset();
  $('tool-result').className = 'hidden';
  setText('tv-test', '');
  setText('tv-logs', '');
  renderInspector();
  renderLogs();
}
