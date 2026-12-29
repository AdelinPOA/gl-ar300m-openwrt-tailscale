// Finds out whether a newer release exists and whether it really comes from this project.
// latest.json carries the image's checksum, so its signature covers the image too.
'use strict';

import { readfile, writefile, rename, mkdir, dirname, access, unlink } from 'fs';
import { cursor } from 'uci';
import * as rpc from 'poa.rpc';

const MAX_IMAGE = 16384000; // firmware partition on NOR
const DEFAULT_URL = 'https://github.com/AdelinPOA/gl-ar300m-openwrt-tailscale/releases/latest/download';
const TEXT = {
	offline: 'Could not reach the download page. Check the internet connection and try again.',
	unsigned: 'This release is not signed. Nothing was installed.',
	bad_signature: 'The signature of this release is wrong. Do not install it, and tell the person who maintains this firmware.',
	unreadable: 'The release information is not readable.'
};

function current() { return rpc.rf(getenv('POA_VERSION_FILE') || '/etc/poa-version', '0.0.0'); }

function updateUrl() {
	const u = cursor();
	u.load('poaui');
	const url = u.get('poaui', 'update', 'url') || DEFAULT_URL;
	return match(url, /^https:\/\/[A-Za-z0-9._\/-]+$/) ? url : DEFAULT_URL;
}

function newer(a, b) {
	const x = split(a, '.'), y = split(b, '.');
	for (let i = 0; i < 3; i++) {
		if (int(x[i]) != int(y[i])) return int(x[i]) > int(y[i]);
	}
	return false;
}

function parseLatest(raw) {
	let o = null;
	try { o = json(raw || ''); } catch (e) {}
	if (type(o) != 'object' || !match(`${o.version}`, /^[0-9]+\.[0-9]+\.[0-9]+$/) ||
		!match(`${o.file}`, /^[A-Za-z0-9][A-Za-z0-9._-]*\.bin$/) || !match(`${o.sha256}`, /^[0-9a-f]{64}$/) ||
		type(o.size) != 'int' || o.size < 4000000 || o.size > MAX_IMAGE) return null;
	const notes = [];
	for (let n in (type(o.notes) == 'array' ? o.notes : [])) if (length(notes) < 10) push(notes, substr(`${n}`, 0, 200));
	return { version: o.version, file: o.file, sha256: o.sha256, size: o.size, notes: notes };
}

// Exit code of uclient-fetch: 0 = saved, 8 = the server refused (no such file), others = no connection
function fetch(url, path, timeoutMs) {
	unlink(path);
	return rpc.execTaskCmd([ 'uclient-fetch', '-q', '-T', '20', '-O', path, url ], timeoutMs, null).rc;
}

function download(url, path, timeoutMs) { return fetch(url, path, timeoutMs) == 0; }

function verify(path, sigPath) {
	const keys = getenv('POA_KEYS_DIR') || '/usr/share/poa/keys';
	return rpc.execTaskCmd([ 'usign', '-V', '-q', '-m', path, '-P', keys, '-x', sigPath ], 10000, null).rc == 0;
}

// Blocks for up to a minute: call it only inside a job or task. `tag` keeps two checks at the same time apart.
function check(tag) {
	const file = `/tmp/poa-latest-${tag}.json`, sig = `${file}.sig`;
	let error = '', latest = null, rc = 0;
	// The signature comes first: unsigned content is never parsed
	if (!download(`${updateUrl()}/latest.json`, file, 30000)) error = 'offline';
	else if ((rc = fetch(`${updateUrl()}/latest.json.sig`, sig, 30000)) != 0) error = rc == 8 ? 'unsigned' : 'offline';
	else if (!verify(file, sig)) error = 'bad_signature';
	else {
		latest = parseLatest(readfile(file));
		if (!latest) error = 'unreadable';
	}
	unlink(file);
	unlink(sig);
	return {
		rc: error ? 1 : 0, error: error, output: TEXT[error] || '',
		current: current(), newer: latest ? newer(latest.version, current()) : false, latest: latest
	};
}

// --- Daily check: the result is kept in flash, so a restart does not cause another one ---

function savedPath() { return getenv('POA_UPDATE_FILE') || '/etc/poa/update.json'; }

function readSaved() {
	try {
		const o = json(readfile(savedPath()) || '{}');
		if (type(o) == 'object') return o;
	} catch (e) {}
	return {};
}

// A date in the future means that the clock was wrong when it was saved
function due(saved, now) {
	return type(saved.checked) != 'int' || saved.checked > now || now - saved.checked >= 86400;
}

// Returns false if the check has to be repeated soon; nothing is written then
function record(result, now) {
	if (result.error == 'offline') return false;
	const path = savedPath();
	if (!access(dirname(path))) mkdir(dirname(path), 0755);
	writefile(`${path}.tmp`, sprintf('%J\n', { checked: now, latest: result.latest }));
	rename(`${path}.tmp`, path);
	return true;
}

// The newer version to tell people about, or ''
function available() {
	const v = `${readSaved().latest?.version ?? ''}`;
	return match(v, /^[0-9]+\.[0-9]+\.[0-9]+$/) && newer(v, current()) ? v : '';
}

export { current, newer, parseLatest, updateUrl, download, verify, check, readSaved, due, record, available };
