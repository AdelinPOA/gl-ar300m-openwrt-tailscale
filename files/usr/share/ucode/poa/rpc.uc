// POA-WRT Shared OpenWrt 25.12 ucode RPC Helpers
// Zero-shell parameterized execution, strict validators, Tier-1 flock helper,
// poa.guard state access, and bounded async job manager (req.defer + uloop.task).
'use strict';

import * as fs from 'fs';
import { connect } from 'ubus';
import * as uloop from 'uloop';

const readfile = fs.readfile;
const open = fs.open;
const mkstemp = fs.mkstemp;
const unlink = fs.unlink;
let _cmdSeq = 0;

function rf(path, fallback) {
	const s = readfile(path);
	return s != null ? trim(s) : (fallback ?? '');
}

function ubCall(obj, method, params) {
	const c = connect();
	if (!c) return null;
	let res = null;
	try {
		res = c.call(obj, method, params || {});
	} catch (e) {
		res = null;
	}
	c.disconnect();
	return res;
}

function readGuardState() {
	const live = ubCall('poa.guard', 'status', {});
	if (live && type(live) == 'object') {
		return { live: true, state: live };
	}
	const path = getenv('POA_STATE_FILE') || '/tmp/run/poa-state.json';
	const raw = readfile(path);
	if (raw) {
		try {
			const parsed = json(raw);
			if (type(parsed) == 'object') return { live: false, state: parsed };
		} catch (e) {}
	}
	return { live: false, state: null };
}

function readSmartState(guardState) {
	if (guardState && type(guardState.smart) == 'object') return guardState.smart;
	const statePath = getenv('POA_STATE_FILE') || '/tmp/run/poa-state.json';
	const runRaw = readfile(statePath);
	if (runRaw) {
		try {
			const parsed = json(runRaw);
			if (type(parsed) == 'object' && type(parsed.smart) == 'object') return parsed.smart;
		} catch (e) {}
	}
	const legacyRaw = readfile('/tmp/poa_smart_state.json');
	if (legacyRaw) {
		try {
			const parsed = json(legacyRaw);
			if (type(parsed) == 'object') return parsed;
		} catch (e) {}
	}
	return {
		timestamp: 0,
		eth1_carrier: int(rf('/sys/class/net/eth1/carrier', '0')),
		detected_type: 'idle',
		recommended_mode: '',
		matched_profile: '',
		confidence: 'none',
		evidence: 'Not yet scanned. Plug a cable into eth1 or click Detect Now.',
		action_taken: 'none',
		suggested_ip: '',
		history: []
	};
}

function hasCtrl(s) {
	const str = `${s ?? ''}`;
	for (let i = 0; i < length(str); i++) {
		const c = ord(str, i);
		if (c < 0x20 || c == 0x7f) return true;
	}
	return false;
}

function isPrintableAscii(s) {
	const str = `${s ?? ''}`;
	for (let i = 0; i < length(str); i++) {
		const c = ord(str, i);
		if (c < 0x20 || c > 0x7e) return false;
	}
	return true;
}

function validOctet(s) {
	if (!match(s, /^[0-9]+$/) || length(s) > 3) return false;
	const n = int(s);
	return n >= 0 && n <= 255;
}

function validIpv4(s) {
	if (type(s) != 'string' || !s) return false;
	const p = split(s, '.');
	if (length(p) != 4) return false;
	let allZero = true;
	let all255 = true;
	for (let i = 0; i < 4; i++) {
		if (!validOctet(p[i])) return false;
		const n = int(p[i]);
		if (n != 0) allZero = false;
		if (n != 255) all255 = false;
	}
	return !allZero && !all255;
}

function validNetmask(s) {
	if (type(s) != 'string' || !s) return false;
	const p = split(s, '.');
	if (length(p) != 4) return false;
	let seenZero = false;
	let ones = 0;
	for (let i = 0; i < 4; i++) {
		if (!validOctet(p[i])) return false;
		const oct = int(p[i]);
		for (let b = 7; b >= 0; b--) {
			const bit = (oct >> b) & 1;
			if (bit == 1) {
				if (seenZero) return false;
				ones++;
			} else {
				seenZero = true;
			}
		}
	}
	return ones >= 1 && ones <= 30;
}

function ipv4ToInt(s) {
	if (!validIpv4(s)) return null;
	const p = split(s, '.');
	return int(p[0]) * 16777216 + int(p[1]) * 65536 + int(p[2]) * 256 + int(p[3]);
}

function netmaskPrefixLen(mask) {
	if (!validNetmask(mask)) return 0;
	const p = split(mask, '.');
	let ones = 0;
	for (let i = 0; i < 4; i++) {
		const oct = int(p[i]);
		for (let b = 7; b >= 0; b--) {
			if ((oct >> b) & 1) ones++;
			else return ones;
		}
	}
	return ones;
}

function subnetBlockSize(pfx) {
	let block = 1;
	for (let i = 0; i < (32 - pfx); i++) block *= 2;
	return block;
}

function validHostInSubnet(ip, mask) {
	const ipVal = ipv4ToInt(ip);
	const pfx = netmaskPrefixLen(mask);
	if (ipVal === null || pfx < 1 || pfx > 30) return false;
	const block = subnetBlockSize(pfx);
	const hostPart = ipVal % block;
	return hostPart > 0 && hostPart < (block - 1);
}

function sameSubnet(ip1, ip2, mask) {
	const v1 = ipv4ToInt(ip1);
	const v2 = ipv4ToInt(ip2);
	const pfx = netmaskPrefixLen(mask);
	if (v1 === null || v2 === null || pfx < 1 || pfx > 30) return false;
	const block = subnetBlockSize(pfx);
	return int(v1 / block) == int(v2 / block);
}

function tcpProbe(host, port, timeoutMs) {
	if (type(host) != 'string' || !host) return false;
	const p = int(port);
	if (p < 1 || p > 65535) return false;

	let sockMod = null;
	try {
		sockMod = require('socket');
	} catch (e) {
		return false;
	}
	if (!sockMod) return false;

	const hints = { socktype: sockMod.SOCK_STREAM };
	if (validIpv4(host) && sockMod.AI_NUMERICHOST != null) {
		hints.flags = sockMod.AI_NUMERICHOST;
	}

	let conn = null;
	try {
		conn = sockMod.connect(host, p, hints, int(timeoutMs || 1500));
	} catch (e) {
		return false;
	}
	if (!conn) return false;

	let soErr = 0;
	let peer = null;
	try {
		soErr = conn.getopt(sockMod.SOL_SOCKET, sockMod.SO_ERROR);
		peer = conn.peername();
	} catch (e) {
		soErr = 1;
	}
	try { conn.close(); } catch (e) {}
	return (soErr === 0 || soErr == null) && peer != null;
}

function validCidr(s) {
	if (type(s) != 'string' || !s) return false;
	const parts = split(s, '/');
	if (length(parts) != 2) return false;
	if (!match(parts[1], /^[0-9]+$/) || length(parts[1]) > 2) return false;
	const pfx = int(parts[1]);
	if (pfx < 1 || pfx > 32) return false;
	const o = split(parts[0], '.');
	if (length(o) != 4) return false;
	return validOctet(o[0]) && validOctet(o[1]) && validOctet(o[2]) && validOctet(o[3]);
}

function validPrefix3(s) {
	if (type(s) != 'string' || !s) return false;
	const p = split(s, '.');
	return length(p) == 3 && validOctet(p[0]) && validOctet(p[1]) && validOctet(p[2]);
}

function validMac(s) {
	return type(s) == 'string' && !!match(s, /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$/);
}

function validHost(s) {
	return type(s) == 'string' && length(s) >= 1 && length(s) <= 253 && !!match(s, /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/);
}

function asBool(v, defVal) {
	if (v === null) return defVal;
	return v === true || v === 1 || v === '1' || v === 'true';
}

function buildArgv(argv, envMap) {
	const full = [];
	if (envMap && type(envMap) == 'object') {
		const ks = keys(envMap);
		if (length(ks) > 0) {
			push(full, 'env');
			for (let k in ks) {
				push(full, `${k}=${envMap[k]}`);
			}
		}
	}
	for (let a in argv) {
		push(full, `${a}`);
	}
	return full;
}

// Execute an argv array directly via execvp (NO shell), capturing stdout+stderr.
// Call ONLY inside a forked uloop.task child process because it redirects fd 1/2.
function execTaskCmd(argv, timeoutMs, envMap) {
	if (type(argv) != 'array' || length(argv) == 0) {
		return { rc: 1, out: 'Empty command' };
	}
	const full = buildArgv(argv, envMap);
	if (type(fs.dup2) == 'function') {
		const tmp = mkstemp('/tmp/.poa_cmd_XXXXXX');
		if (!tmp) {
			return { rc: system(full, timeoutMs || 0), out: '' };
		}
		const fd = tmp.fileno();
		fs.dup2(fd, 1);
		fs.dup2(fd, 2);
		let rc = -1;
		try {
			rc = system(full, timeoutMs || 0);
		} catch (e) {
			rc = -1;
		}
		tmp.seek(0);
		const out = trim(tmp.read('all') ?? '');
		tmp.close();
		return { rc: rc, out: out };
	}

	// Fallback for ucode builds lacking fs.dup2 (passes argv strictly via "$@", zero interpolation)
	_cmdSeq++;
	const tmpPath = `/tmp/.poa_cmd_${time()}_${_cmdSeq}`;
	const guardFile = open(tmpPath, 'wx', 0600);
	if (!guardFile) {
		return { rc: system(full, timeoutMs || 0), out: '' };
	}
	guardFile.close();
	const shArgv = [ '/bin/sh', '-c', 'out="$1"; shift; exec "$@" >"$out" 2>&1', '_', tmpPath ];
	for (let a in full) push(shArgv, a);
	let rc = -1;
	try {
		rc = system(shArgv, timeoutMs || 0);
	} catch (e) {
		rc = -1;
	}
	const out = trim(readfile(tmpPath) ?? '');
	unlink(tmpPath);
	return { rc: rc, out: out };
}

function devNullSetup() {
	if (type(fs.dup2) != 'function') return;
	const dn = open('/dev/null', 'r+');
	if (dn) {
		const fd = dn.fileno();
		fs.dup2(fd, 0);
		fs.dup2(fd, 1);
		fs.dup2(fd, 2);
		dn.close();
	}
}

// Fire-and-forget parameterized process launch without invoking /bin/sh.
function scheduleProcess(delayMs, argv, envMap) {
	if (getenv('POA_TEST_NO_SPAWN') == '1') return true;
	if (type(argv) != 'array' || length(argv) == 0) return false;
	const full = buildArgv(argv, envMap);
	const exe = full[0];
	const args = slice(full, 1);
	const launch = function() {
		uloop.process(exe, args, null, function() {}, devNullSetup);
	};
	if (delayMs > 0) {
		uloop.timer(delayMs, launch);
	} else {
		launch();
	}
	return true;
}

// Tier-1 control-plane flock helper (matches /usr/lib/poa/control.sh).
function withControlLock(timeoutMs, fn) {
	const lockPath = getenv('POA_CONTROL_LOCK') || '/var/lock/poa-control.lock';
	const envT = getenv('POA_LOCK_TIMEOUT');
	let maxMs = timeoutMs ?? 1000;
	if (envT != null && match(envT, /^[0-9]+$/)) {
		maxMs = int(envT) * 1000;
	}

	const f = open(lockPath, 'a+e', 0644);
	if (!f) {
		return { locked: false, ok: false, error: 'Unable to open control lock' };
	}

	let got = false;
	let waited = 0;
	while (true) {
		if (f.lock('xn')) {
			got = true;
			break;
		}
		if (waited >= maxMs) break;
		sleep(200);
		waited += 200;
	}

	if (!got) {
		f.close();
		return { locked: false, ok: false, error: 'Control plane busy' };
	}

	let ok = true;
	let value = null;
	let err = '';
	try {
		value = fn();
	} catch (e) {
		ok = false;
		err = `${e}`;
	}
	f.lock('u');
	f.close();
	return { locked: true, ok: ok, value: value, error: err };
}

function mergePayload(base, extra) {
	const out = {};
	if (base && type(base) == 'object') {
		for (let k, v in base) out[k] = v;
	}
	if (extra && type(extra) == 'object') {
		for (let k, v in extra) out[k] = v;
	}
	return out;
}

// Bounded async job manager backed by uloop.task + rpcd req.defer().
function createJobManager(prefix) {
	let seq = 0;
	const jobs = {};
	const order = [];
	const activeByKey = {};

	function prune() {
		while (length(order) > 8) {
			let idx = -1;
			for (let i = 0; i < length(order); i++) {
				const j = jobs[order[i]];
				if (!j || j.status != 'running') {
					idx = i;
					break;
				}
			}
			if (idx < 0) break;
			const oldId = order[idx];
			splice(order, idx, 1);
			delete jobs[oldId];
		}
	}

	function notifyWaiters(job, payload) {
		const list = job.waiters;
		job.waiters = [];
		for (let w in list) {
			if (w.done) continue;
			w.done = true;
			if (w.timer) {
				try { w.timer.cancel(); } catch (e) {}
				w.timer = null;
			}
			try {
				w.req.reply(payload);
			} catch (e) {}
		}
	}

	function makePending(job, customFn) {
		const base = customFn ? customFn(job) : { rc: 0, output: 'Running in background...' };
		return mergePayload(base, {
			job_id: job.job_id,
			status: 'running',
			pending: true
		});
	}

	function finishJob(job, msg) {
		if (job.status != 'running') return;
		job.finished_at = time();
		if (job.dedupKey && activeByKey[job.dedupKey] == job.job_id) {
			delete activeByKey[job.dedupKey];
		}
		if (msg && msg.ok) {
			job.status = 'done';
			job.result = (msg.result && type(msg.result) == 'object') ? msg.result : { rc: 0 };
			if (job.onResult) {
				try { job.onResult(job.result); } catch (e) {}
			}
			const replyObj = mergePayload(job.result, {
				job_id: job.job_id,
				status: 'done',
				pending: false
			});
			notifyWaiters(job, replyObj);
		} else {
			job.status = 'error';
			job.error = (msg && msg.error) ? `${msg.error}` : 'Background task failed';
			const errObj = {
				rc: 1,
				error: job.error,
				output: job.error,
				job_id: job.job_id,
				status: 'error',
				pending: false
			};
			notifyWaiters(job, errObj);
		}
		job.task = null;
	}

	function status(jobId) {
		if (!jobId) {
			return { status: 'not_found', pending: false, error: 'Missing job_id' };
		}
		const job = jobs[jobId];
		if (!job) {
			return { job_id: jobId, status: 'not_found', pending: false, error: 'Job not found or expired' };
		}
		const out = {
			job_id: job.job_id,
			kind: job.kind,
			status: job.status,
			pending: job.status == 'running',
			started_at: job.started_at,
			finished_at: job.finished_at
		};
		if (job.status == 'done' && job.result) out.result = job.result;
		if (job.status == 'error') out.error = job.error;
		return out;
	}

	function latestSummary() {
		if (length(order) == 0) return null;
		const lastId = order[length(order) - 1];
		const job = jobs[lastId];
		if (!job) return null;
		return {
			job_id: job.job_id,
			kind: job.kind,
			status: job.status,
			pending: job.status == 'running',
			started_at: job.started_at,
			finished_at: job.finished_at
		};
	}

	function isBusy(dedupKey) {
		const id = activeByKey[dedupKey];
		return !!(id && jobs[id] && jobs[id].status == 'running');
	}

	function run(req, kind, taskFn, opts) {
		const o = opts || {};
		const asyncOnly = !!o.asyncOnly;
		const waitMs = o.waitMs ?? 12000;
		const dedupKey = o.dedupKey || '';
		const canDefer = !!(req && type(req.defer) == 'function');

		let job = null;
		if (dedupKey && activeByKey[dedupKey]) {
			const existing = jobs[activeByKey[dedupKey]];
			if (existing && existing.status == 'running') job = existing;
		}

		if (!job) {
			seq++;
			const id = `${prefix}_${seq}_${time()}`;
			job = {
				job_id: id,
				kind: kind,
				dedupKey: dedupKey,
				status: 'running',
				started_at: time(),
				finished_at: 0,
				result: null,
				error: '',
				waiters: [],
				onResult: o.onResult,
				task: null
			};
			jobs[id] = job;
			push(order, id);
			if (dedupKey) activeByKey[dedupKey] = id;
			prune();

			// Spawn inside uloop.task when defer is supported or asyncOnly is requested
			if (canDefer || asyncOnly) {
				let gotResult = false;
				job.task = uloop.task(
					function() {
						try {
							return { ok: true, result: taskFn() };
						} catch (e) {
							return { ok: false, error: `${e}` };
						}
					},
					function(msg) {
						gotResult = true;
						finishJob(job, msg);
					}
				);
				if (!job.task) {
					finishJob(job, { ok: false, error: 'Failed to fork background task' });
				}
			} else {
				// Direct fallback only when called outside rpcd without asyncOnly
				try {
					finishJob(job, { ok: true, result: taskFn() });
				} catch (e) {
					finishJob(job, { ok: false, error: `${e}` });
				}
				if (job.status == 'done') {
					return mergePayload(job.result, { job_id: job.job_id, status: 'done', pending: false });
				}
				return { rc: 1, error: job.error, output: job.error, job_id: job.job_id, status: 'error', pending: false };
			}
		}

		if (asyncOnly || !canDefer) {
			if (job.status == 'done') {
				return mergePayload(job.result, { job_id: job.job_id, status: 'done', pending: false });
			}
			if (job.status == 'error') {
				return { rc: 1, error: job.error, output: job.error, job_id: job.job_id, status: 'error', pending: false };
			}
			return mergePayload(makePending(job, o.pendingPayload), { async: true });
		}

		const def = req.defer();
		const waiter = { req: req, done: false, timer: null };
		waiter.timer = uloop.timer(waitMs, function() {
			if (waiter.done) return;
			waiter.done = true;
			waiter.timer = null;
			try {
				waiter.req.reply(makePending(job, o.pendingPayload));
			} catch (e) {}
		});
		push(job.waiters, waiter);
		return def;
	}

	return {
		run: run,
		status: status,
		latestSummary: latestSummary,
		isBusy: isBusy
	};
}

export {
	rf,
	ubCall,
	readGuardState,
	readSmartState,
	hasCtrl,
	isPrintableAscii,
	validIpv4,
	validNetmask,
	validHostInSubnet,
	sameSubnet,
	tcpProbe,
	validCidr,
	validPrefix3,
	validMac,
	validHost,
	asBool,
	buildArgv,
	execTaskCmd,
	scheduleProcess,
	withControlLock,
	createJobManager
};
