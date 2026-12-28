// Decision logic for poa-uplinkd: keeps the router's own Wi-Fi up when the uplink Wi-Fi is
// gone, and picks which saved network to join. No I/O here, so it can be tested offline.
//
// Why it exists: on a single radio, hostapd keeps the access point off for as long as
// wpa_supplicant is searching. A saved network that is out of range would hide the router.
'use strict';

const GRACE_SEC = 25;       // searching this long takes the access point down; then give up
const TRY_SEC = 35;
const SCAN_MIN_SEC = 30;
const SCAN_MAX_SEC = 300;
const BLIND_SEC = 600;      // a hidden network never shows up in a scan
const QUIET_SEC = 600;      // somebody works on a line over the router's Wi-Fi: leave them alone this long
const QUIET_SCAN_SEC = 300; // and search only this often afterwards
const BLOCK_MAX_SEC = 1800;
const BLOCK_FOREVER = 1000000000;
const NO_ADDRESS_SEC = 20;  // connected, but DHCP gets no answer: some access points swallow the requests
const MOVE_SEC = 10;        // time for a new scan before looking for another access point again
const MOVE_SLOW_SEC = 300;  // the whole network gives no addresses: leave the radio alone
const TRIED_SEC = 1800;
const MIN_SIGNAL = -85;
const STAY_SIGNAL = -75;
const MAX_KNOWN = 12;

function newState(now) {
	return {
		phase: 'idle', since: now, target: '', reason: '', cfg_id: '',
		next_scan: 0, backoff: SCAN_MIN_SEC, last_blind: now, fails: {},
		ap: '', next_move: 0, moves: 0, tried: {}, joined: false,
		down_since: now, last_scan: null
	};
}

function enter(st, phase, now) {
	st.phase = phase;
	st.since = now;
}

function block(st, ssid, now, forever) {
	const n = (st.fails[ssid]?.n ?? 0) + 1;
	let wait = 120;
	for (let i = 1; i < n && wait < BLOCK_MAX_SEC; i++) wait *= 2;
	if (wait > BLOCK_MAX_SEC) wait = BLOCK_MAX_SEC;
	st.fails[ssid] = { n: n, until: now + (forever ? BLOCK_FOREVER : wait) };
}

function isBlocked(st, ssid, now) {
	return (st.fails[ssid]?.until ?? 0) > now;
}

// Connected: does this access point also give us an address? If not, another one of the same network may.
function checkAddress(st, o, now) {
	if (o.has_ip || !o.bssid) {
		st.ap = '';
		st.reason = '';
		delete st.tried[o.bssid];
		return null;
	}
	if (o.bssid != st.ap) {
		st.ap = o.bssid;
		st.moves = 0;
		st.next_move = now + NO_ADDRESS_SEC;
	}
	if (now < st.next_move) return null;
	st.reason = o.pinned ? 'no_address_locked' : 'no_address';
	st.tried[o.bssid] = now + TRIED_SEC;
	if (o.pinned || o.quiet) return null;
	st.next_move = now + (st.moves++ < 2 ? MOVE_SEC : MOVE_SLOW_SEC);
	return 'move';
}

// Returns the action to take now: null, 'rescue' (stop searching so the access point
// comes back), 'scan' (look for saved networks) or 'move' (same network, other access point).
function step(st, o, now) {
	if (o.hold) return null;
	if (!o.enabled) {
		if (st.phase != 'idle') enter(st, 'idle', now);
		st.target = '';
		st.reason = '';
		st.cfg_id = '';
		return null;
	}
	if (o.cfg_id != st.cfg_id) {
		// Boot, or somebody chose a network by hand: always give it a fresh chance
		st.cfg_id = o.cfg_id;
		st.target = o.ssid;
		st.reason = '';
		st.ap = '';
		st.tried = {};
		st.joined = false;
		delete st.fails[o.ssid];
		if (st.phase == 'ok' || st.phase == 'idle') st.down_since = now;
		enter(st, 'lost', now);
	}
	if (o.wpa_state == 'COMPLETED') {
		if (st.phase != 'ok') {
			enter(st, 'ok', now);
			st.reason = '';
			st.backoff = SCAN_MIN_SEC;
			delete st.fails[o.ssid];
		}
		st.target = o.ssid;
		st.joined = true;
		return checkAddress(st, o, now);
	}
	if (!o.wpa_state) {
		// The radio is reloading or off
		if (st.phase == 'lost' || st.phase == 'trying') st.since = now;
		return null;
	}
	if (st.phase == 'ok' || st.phase == 'idle') {
		st.target = o.ssid;
		st.down_since = now;
		enter(st, 'lost', now);
	}

	if (st.phase == 'lost' || st.phase == 'trying') {
		const refused = !!o.temp_disabled;
		// A password that worked once is right; some access points just break off the handshake
		const wrongKey = refused && !o.verified && !st.joined;
		const limit = wrongKey ? 0 : (st.phase == 'trying' ? TRY_SEC : GRACE_SEC);
		if (now - st.since < limit) return null;
		st.reason = refused ? 'refused' : (st.phase == 'trying' ? 'no_answer' : 'out_of_range');
		if (refused || st.phase == 'trying') block(st, st.target, now, wrongKey);
		enter(st, 'rescue', now);
		st.next_scan = now + 8;
		st.backoff = SCAN_MIN_SEC;
		return 'rescue';
	}

	// rescue: the access point is up and the uplink is parked
	if (o.wpa_state in [ 'SCANNING', 'AUTHENTICATING', 'ASSOCIATING', 'ASSOCIATED', '4WAY_HANDSHAKE', 'GROUP_HANDSHAKE' ]) {
		// Something else (a wifi reload) started the search again
		enter(st, 'lost', now);
		return null;
	}
	if (now < st.next_scan) return null;
	if (o.quiet && (now - st.down_since < QUIET_SEC ||
		(st.last_scan !== null && now - st.last_scan < QUIET_SCAN_SEC))) return null;
	st.last_scan = now;
	return 'scan';
}

function sameSecurity(net, seen) {
	const wantsKey = net.encryption != 'none';
	return wantsKey == !!seen.encryption?.enabled;
}

// After a scan: returns the saved network to join, or null and schedules the next scan.
function choose(st, known, current, results, clients, now) {
	const seen = {};
	for (let ap in (results || [])) {
		if (!ap.ssid) continue;
		if (!seen[ap.ssid] || (ap.signal ?? -100) > (seen[ap.ssid].signal ?? -100)) seen[ap.ssid] = ap;
	}

	let list = [];
	if (current?.ssid) push(list, current);
	for (let n in (known || [])) if (n.ssid != current?.ssid) push(list, n);

	let best = null;
	let bestSignal = -1000;
	for (let n in list) {
		const ap = seen[n.ssid];
		if (!ap || !sameSecurity(n, ap) || isBlocked(st, n.ssid, now)) continue;
		const sig = int(ap.signal ?? -100);
		if (sig < MIN_SIGNAL) continue;
		if (n.ssid == current?.ssid && sig >= STAY_SIGNAL) {
			best = n;
			break;
		}
		if (sig > bestSignal) {
			best = n;
			bestSignal = sig;
		}
	}

	if (!best && current?.ssid && !clients && !isBlocked(st, current.ssid, now) &&
		now - st.last_blind >= BLIND_SEC) {
		st.last_blind = now;
		best = current;
	}

	if (best) {
		st.target = best.ssid;
		enter(st, 'trying', now);
		return best;
	}
	st.next_scan = now + st.backoff;
	st.backoff = st.backoff * 2 > SCAN_MAX_SEC ? SCAN_MAX_SEC : st.backoff * 2;
	return null;
}

// For 'move': the strongest access point with the name and security of the current one that was not
// tried lately. scan: answer of wpa_supplicant to SCAN_RESULTS.
function otherAp(st, bssid, scan, now) {
	const list = [];
	let cur = null;
	for (let line in split(scan ?? '', '\n')) {
		const f = split(line, '\t', 5);
		if (length(f) < 5 || !match(f[0], /^[0-9a-f:]{17}$/)) continue;
		const ap = { bssid: f[0], signal: int(f[2]), secured: !!match(f[3], /PSK|SAE|EAP|WEP/), ssid: f[4] };
		if (ap.bssid == bssid) cur = ap;
		else push(list, ap);
	}
	if (!cur?.ssid) return '';
	let best = null;
	for (let ap in list) {
		if (ap.ssid != cur.ssid || ap.secured != cur.secured || ap.signal < MIN_SIGNAL) continue;
		if ((st.tried[ap.bssid] ?? 0) > now) continue;
		if (!best || ap.signal > best.signal) best = ap;
	}
	if (!best) return '';
	st.tried[best.bssid] = now + TRIED_SEC;
	return best.bssid;
}

// Where a captive portal wants the browser to go: Location header, or a meta refresh.
function portalUrl(resp) {
	const raw = `${resp ?? ''}`;
	if (index(raw, 'HTTP/') != 0) return '';
	const sep = index(raw, '\r\n\r\n');
	const head = sep >= 0 ? substr(raw, 0, sep) : raw;
	const body = sep >= 0 ? substr(raw, sep + 4) : '';
	let url = '';
	for (let line in split(head, '\r\n')) {
		if (index(lc(line), 'location:') == 0) url = trim(substr(line, 9));
	}
	if (!url) {
		const m = match(body, /[uU][rR][lL]=['"]?(https?:\/\/[^'"> ]+)/);
		if (m) url = m[1];
	}
	return match(url, /^https?:\/\/[A-Za-z0-9.-]+(:[0-9]+)?([\/?][!-~]*)?$/) && length(url) <= 1024 ? url : '';
}

// The real 1.1.1.1 redirects to its own start page. Any other address there is a sign-in page.
function isProbeHome(url) {
	return !!match(url ?? '', /^https:\/\/(1\.1\.1\.1|one\.one\.one\.one)\/?$/i);
}

// The sign-in page is no longer watched: signed in, or a mode switch, or the network is gone
function portalGone(guard) {
	return guard?.internet_ok ? 'The sign-in page is gone; you are online' : 'No longer waiting for a sign-in page';
}

// Before saving a network: ids of its old entries and, if there is no room, of the oldest others
function obsolete(list, ssid) {
	const out = map(filter(list, (n) => n.ssid == ssid), (n) => n.id);
	const others = filter(list, (n) => n.ssid != ssid);
	for (let i = 0; i <= length(others) - MAX_KNOWN; i++) push(out, others[i].id);
	return out;
}

// Names the hotel may answer with a private address, which dnsmasq would otherwise drop.
function portalDomains(url) {
	const out = [ 'captive.apple.com', 'connectivitycheck.gstatic.com', 'msftconnecttest.com', 'neverssl.com' ];
	const m = match(url || '', /^https?:\/\/([A-Za-z0-9.-]+)/);
	if (!m) return out;
	const host = lc(m[1]);
	if (match(host, /^[0-9.]+$/) || !match(host, /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/) || index(host, '..') >= 0) return out;
	push(out, host);
	const labels = split(host, '.');
	if (length(labels) >= 3) push(out, join('.', slice(labels, 1)));
	return out;
}

export {
	MAX_KNOWN,
	newState,
	step,
	choose,
	otherAp,
	isBlocked,
	portalUrl,
	portalDomains,
	portalGone,
	isProbeHome,
	obsolete
};
