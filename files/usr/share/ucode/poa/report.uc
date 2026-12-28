// Removes secrets and customer data from the support report.
'use strict';

const SECRET = /(^key[0-9]?$|_key$|psk|password|passwd|secret|token|username|identity)/i;
const PRIVATE = [ 'customer', 'location', 'plant_nr', 'name' ];

function maskMacs(s) {
	return replace(s, /([0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}):[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}:[0-9A-Fa-f]{2}/g, '$1:xx:xx:xx');
}

// Lines of `uci show`: pkg.section.option='value'
function redactUci(text) {
	const out = [];
	let hidden = false;
	for (let line in split(text ?? '', '\n')) {
		const m = match(line, /^([a-z0-9_-]+)\.([^.=]+)\.([A-Za-z0-9_-]+)=/);
		if (!m && !match(line, /^[a-z0-9_-]+\.[^.=]+=/)) {
			// Rest of a value that contains a line break
			if (!hidden) push(out, maskMacs(line));
			continue;
		}
		hidden = !!m && (!!match(m[3], SECRET) || (m[1] == 'fieldmode' && m[3] in PRIVATE));
		push(out, hidden ? `${m[1]}.${m[2]}.${m[3]}='***'` : maskMacs(line));
	}
	return join('\n', out);
}

function redactLog(text) {
	const out = [];
	for (let line in split(text ?? '', '\n')) {
		line = replace(line, /((key|psk|password|passwd|secret|token)[A-Za-z_-]*["']?[=:] *)[^ ,;]+/ig, '$1***');
		line = replace(line, /https:\/\/login\.tailscale\.com\/[^ ]+/g, 'https://login.tailscale.com/***');
		// Sign-in pages get the device's address and tokens in the query
		line = replace(line, /(https?:\/\/[^ "'?#]+)[?#][^ "']*/g, '$1?***');
		push(out, maskMacs(line));
	}
	return join('\n', out);
}

// State file of poa-uplinkd. Of the sign-in page only the host is needed to help somebody.
function redactUplink(text) {
	return redactLog(replace(text ?? '', /("portal_url": *"https?:\/\/[^"\/?#]*)[^"]*"/g, '$1/***"'));
}

// What people typed into the line profiles, and the line the last detection found (it may be renamed by now)
function privateNames(u, guard) {
	const out = [];
	u.load('fieldmode');
	u.foreach('fieldmode', 'profile', function(s) {
		for (let k in PRIVATE) if (s[k]) push(out, `${s[k]}`);
	});
	if (guard?.smart?.matched_profile) push(out, `${guard.smart.matched_profile}`);
	return out;
}

function isWordChar(s, pos) {
	const c = pos >= 0 && pos < length(s) ? ord(s, pos) : 0;
	return c >= 0x80 || c == 0x5f || (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

// Removes the names from the finished report, whatever wrote them there: state, settings or a log line.
// Names of up to three letters only count as whole words; a single letter or a number below 1000 would
// blank out addresses all over the report.
function hideNames(text, names) {
	const seen = {};
	for (let n in names) {
		if (length(n) < 2 || match(n, /^[0-9]{1,3}$/)) continue;
		const quoted = sprintf('%J', n);
		// As typed, as in JSON, and as in the output of `uci show`
		for (let form in [ n, substr(quoted, 1, length(quoted) - 2), replace(n, /'/g, "'\\''") ]) seen[lc(form)] = true;
	}
	// Longest first, so that a short name does not leave the rest of a longer one behind
	let low = lc(text);
	for (let name in sort(keys(seen), (a, b) => length(b) - length(a))) {
		const parts = split(low, name);
		if (length(parts) < 2) continue;
		let out = '', from = 0, pos = 0;
		for (let i = 0; i < length(parts) - 1; i++) {
			const start = pos + length(parts[i]), end = start + length(name);
			pos = end;
			if (length(name) < 4 && (isWordChar(text, start - 1) || isWordChar(text, end))) continue;
			out += substr(text, from, start - from) + '***';
			from = end;
		}
		text = out + substr(text, from);
		low = lc(text);
	}
	return text;
}

export { redactUci, redactLog, redactUplink, privateNames, hideNames };
