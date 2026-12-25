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
		push(out, maskMacs(line));
	}
	return join('\n', out);
}

export { redactUci, redactLog };
