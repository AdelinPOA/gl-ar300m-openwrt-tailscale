import * as up from 'poa.uplink';
let fails = 0;
function ok(c, m) { if (!c) { fails++; warn(`[FAIL] ${m}\n`); } }
const home = { ssid: 'Home', encryption: 'psk2', key: 'k1' };
const hotel = { ssid: 'Hotel', encryption: 'none', key: '' };
const enc = { enabled: true }, open = { enabled: false };
function obs(x) { return { enabled: true, hold: false, cfg_id: 'A', ssid: 'Home', wpa_state: 'SCANNING', temp_disabled: false, verified: true, quiet: false, ...x }; }

// Saved network out of range: rescue after 25 s, never before
let s = up.newState(0);
ok(up.step(s, obs({}), 0) === null && s.phase == 'lost', 'boot starts searching');
ok(up.step(s, obs({}), 20) === null, 'no rescue at 20 s');
ok(up.step(s, obs({}), 25) == 'rescue' && s.reason == 'out_of_range', 'rescue at 25 s');
ok(up.step(s, obs({ wpa_state: 'INACTIVE' }), 26) === null, 'waits before the first scan');
ok(up.step(s, obs({ wpa_state: 'INACTIVE' }), 40) == 'scan', 'scans');
ok(up.step(s, obs({ wpa_state: 'INACTIVE', quiet: true }), 40) === null, 'no scan while somebody works on a line');
// Nothing in range: back off up to 5 minutes
ok(up.choose(s, [ home, hotel ], home, [ { ssid: 'X', signal: -40, encryption: enc } ], 1, 40) === null && s.next_scan == 70, 'retry in 30 s');
for (let i = 0; i < 6; i++) up.choose(s, [], home, [], 1, 100);
ok(s.backoff == 300, 'backoff capped');
// Known hotel appears
let n = up.choose(s, [ home, hotel ], home, [ { ssid: 'Hotel', signal: -60, encryption: open } ], 1, 200);
ok(n?.ssid == 'Hotel' && s.phase == 'trying' && s.target == 'Hotel', 'joins a known network');
// Open network posing as the WPA one is ignored
s.phase = 'rescue';
ok(up.choose(s, [ home ], home, [ { ssid: 'Home', signal: -40, encryption: open } ], 1, 201) === null, 'evil twin ignored');
// Current network preferred while strong, otherwise strongest wins
ok(up.choose(s, [ hotel ], home, [ { ssid: 'Home', signal: -70, encryption: enc }, { ssid: 'Hotel', signal: -40, encryption: open } ], 1, 202).ssid == 'Home', 'keeps current if good');
ok(up.choose(s, [ hotel ], home, [ { ssid: 'Home', signal: -82, encryption: enc }, { ssid: 'Hotel', signal: -40, encryption: open } ], 1, 203).ssid == 'Hotel', 'strongest if current weak');
// Failing to join blocks for growing periods
s = up.newState(0); up.step(s, obs({}), 0); up.step(s, obs({}), 25);
up.choose(s, [], home, [ { ssid: 'Home', signal: -50, encryption: enc } ], 0, 40);
ok(up.step(s, obs({ wpa_state: 'AUTHENTICATING' }), 74) === null, 'gives a join 35 s');
ok(up.step(s, obs({ wpa_state: 'AUTHENTICATING' }), 75) == 'rescue' && s.reason == 'no_answer', 'gives up');
ok(up.isBlocked(s, 'Home', 190) && !up.isBlocked(s, 'Home', 196), 'blocked for 2 min');
// Wrong password on a new network: immediate rescue, no retries until it is changed
s = up.newState(0); up.step(s, obs({ verified: false }), 0);
ok(up.step(s, obs({ verified: false, temp_disabled: true, wpa_state: 'DISCONNECTED' }), 5) == 'rescue' && s.reason == 'refused', 'wrong password noticed at once');
ok(up.isBlocked(s, 'Home', 100000), 'no retry with a wrong password');
ok(up.step(s, obs({ cfg_id: 'B', verified: false }), 60) === null && s.phase == 'lost' && !up.isBlocked(s, 'Home', 60), 'new password gets a new chance');
// Success resets; a drop starts over
up.step(s, obs({ cfg_id: 'B', wpa_state: 'COMPLETED' }), 65); ok(s.phase == 'ok', 'connected');
up.step(s, obs({ cfg_id: 'B' }), 70); ok(s.phase == 'lost' && s.since == 70, 'drop detected');
// Radio reload does not count, disabled uplink is left alone, transitions hold
up.step(s, obs({ cfg_id: 'B', wpa_state: '' }), 90); ok(s.since == 90, 'reload restarts the clock');
ok(up.step(s, obs({ cfg_id: 'B', hold: true }), 500) === null, 'holds during a mode switch');
ok(up.step(s, obs({ enabled: false }), 501) === null && s.phase == 'idle', 'disabled');
// wifi reload during rescue
s = up.newState(0); up.step(s, obs({}), 0); up.step(s, obs({}), 25); up.step(s, obs({ wpa_state: 'SCANNING' }), 30);
ok(s.phase == 'lost' && s.since == 30, 'search restarted by a reload is caught again');
// Hidden network: blind try only with nobody connected
s.phase = 'rescue';
ok(up.choose(s, [], home, [], 1, 700) === null, 'no blind try with clients');
ok(up.choose(s, [], home, [], 0, 700)?.ssid == 'Home', 'blind try');
ok(up.choose(s, [], home, [], 0, 710) === null, 'one blind try per 10 min');
// Line mode with somebody on the router's Wi-Fi: left alone for 10 minutes, then a search every 5
s = up.newState(0); up.step(s, obs({ wpa_state: 'COMPLETED' }), 0); up.step(s, obs({}), 100);
ok(up.step(s, obs({}), 125) == 'rescue', 'line mode: rescue');
const busy = obs({ wpa_state: 'INACTIVE', quiet: true });
ok(up.step(s, busy, 699) === null, 'line mode: quiet for 10 min');
ok(up.step(s, busy, 700) == 'scan', 'line mode: then searches');
ok(up.step(s, busy, 999) === null, 'line mode: at most every 5 min');
ok(up.step(s, busy, 1000) == 'scan', 'line mode: searches again');
// A new outage starts a new quiet time, a failed join in between does not
up.choose(s, [], home, [ { ssid: 'Home', signal: -50, encryption: enc } ], 1, 1001);
ok(up.step(s, { ...busy, wpa_state: 'AUTHENTICATING' }, 1036) == 'rescue', 'line mode: failed join');
ok(up.step(s, busy, 1300) == 'scan', 'line mode: a failed join does not restart the 10 min');
up.step(s, { ...busy, wpa_state: 'COMPLETED' }, 1310); up.step(s, { ...busy, wpa_state: 'SCANNING' }, 2000);
up.step(s, { ...busy, wpa_state: 'SCANNING' }, 2025);
ok(up.step(s, busy, 2599) === null && up.step(s, busy, 2600) == 'scan', 'line mode: a new outage is quiet again');
// Portal parsing
ok(up.portalUrl('HTTP/1.1 302 Found\r\nServer: x\r\nLocation: http://login.hotel.example/p?a=1&b=2\r\n\r\n') == 'http://login.hotel.example/p?a=1&b=2', 'Location');
ok(up.portalUrl('HTTP/1.0 200 OK\r\n\r\n<meta http-equiv="refresh" content="0; url=http://10.0.0.1/login">') == 'http://10.0.0.1/login', 'meta refresh');
ok(up.portalUrl('HTTP/1.1 302 F\r\nLocation: javascript:alert(1)\r\n\r\n') == '', 'bad scheme');
ok(up.portalUrl('HTTP/1.1 302 F\r\nLocation: http://a b/\r\n\r\n') == '', 'spaces');
ok(up.portalUrl('garbage') == '', 'garbage');
let d = up.portalDomains('http://login.hotel.example/x');
ok('login.hotel.example' in d && 'hotel.example' in d && 'captive.apple.com' in d, 'domains');
ok(length(up.portalDomains('http://10.0.0.1/')) == 4 && length(up.portalDomains('')) == 4, 'ip portal needs no domain');
// The real 1.1.1.1 answers with a redirect to its own start page; some hotels put their sign-in page there
for (let u in [ 'https://1.1.1.1', 'https://1.1.1.1/', 'https://one.one.one.one/' ]) ok(up.isProbeHome(u), `${u} is no sign-in page`);
for (let u in [ 'https://1.1.1.1/login.html', 'https://1.1.1.1/?mac=1', 'https://1.1.1.10/', 'https://1.1.1.1:8443/', 'http://1.1.1.1/', 'https://one.one.one.one.hotel.example/', '' ])
	ok(!up.isProbeHome(u), `'${u}' is not the start page of 1.1.1.1`);
// Saved networks: the oldest one goes only when there is no room for the new one
const saved = (n) => map(filter([ 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14 ], (i) => i <= n), (i) => ({ id: `n${i}`, ssid: `Net${i}` }));
const gone = (list, ssid) => join(' ', up.obsolete(list, ssid));
ok(gone(saved(11), 'New') == '', 'room for a 12th network');
ok(gone(saved(12), 'New') == 'n1', 'a 13th network replaces the oldest');
ok(gone(saved(14), 'New') == 'n1 n2 n3', 'too many saved networks');
ok(gone(saved(12), 'Net5') == 'n5', `a new password costs no other network: ${gone(saved(12), 'Net5')}`);
ok(gone(saved(12), 'Net1') == 'n1', 'a new password for the oldest network');
// What the log says when the sign-in page is gone
ok(index(up.portalGone({ mode: 'travel', internet_ok: true }), 'you are online') >= 0, 'signed in');
for (let g in [ { mode: 'travel', internet_ok: false }, { mode: 'krones_line', internet_ok: false }, null ])
	ok(index(up.portalGone(g), 'online') < 0, `claims to be online: ${g}`);
// Connected, but no address: some access points swallow DHCP requests; another one of the same network may not
const B1 = 'c0:00:00:00:00:01', B2 = 'c0:00:00:00:00:02', B3 = 'c0:00:00:00:00:03';
const joined = (x) => obs({ wpa_state: 'COMPLETED', bssid: B1, has_ip: false, pinned: false, ...x });
s = up.newState(0); up.step(s, joined({}), 0);
ok(up.step(s, joined({}), 19) === null && s.reason == '', 'DHCP gets 20 s');
ok(up.step(s, joined({}), 20) == 'move' && s.reason == 'no_address' && s.phase == 'ok', `no address after 20 s: ${s}`);
ok(up.step(s, joined({}), 25) === null, 'does not move at every tick');
ok(up.step(s, joined({}), 30) == 'move' && up.step(s, joined({}), 40) == 'move', 'a second and a third chance after new scans');
ok(up.step(s, joined({}), 60) === null && up.step(s, joined({}), 339) === null && up.step(s, joined({}), 340) == 'move', 'then only every 5 minutes');
ok(up.step(s, joined({ bssid: B2 }), 341) === null && up.step(s, joined({ bssid: B2 }), 360) === null, 'the next access point gets its own 20 s');
ok(up.step(s, joined({ bssid: B2, has_ip: true }), 361) === null && s.reason == '', 'an address ends it');
ok(up.step(s, joined({ bssid: B2 }), 400) === null && up.step(s, joined({ bssid: B2 }), 420) == 'move', 'a lost address counts from its loss');
s = up.newState(0); up.step(s, joined({ pinned: true }), 0);
ok(up.step(s, joined({ pinned: true }), 20) === null && s.reason == 'no_address_locked', 'a locked access point is kept, but reported');
s = up.newState(0); up.step(s, joined({ quiet: true }), 0);
ok(up.step(s, joined({ quiet: true }), 20) === null && s.reason == 'no_address', 'never interrupts somebody working on a line');
s = up.newState(0); up.step(s, joined({ hold: true }), 0);
ok(up.step(s, joined({ hold: true }), 50) === null, 'no move during a mode switch');
// The password worked on the first access point. A handshake error on the next one is no wrong password.
s = up.newState(0); up.step(s, joined({ verified: false }), 0); up.step(s, joined({ verified: false }), 20);
const shaky = obs({ wpa_state: 'DISCONNECTED', temp_disabled: true, verified: false });
ok(up.step(s, shaky, 25) === null && s.reason != 'refused', 'handshake error after a move is not a refused password');
ok(up.step(s, joined({ verified: false, bssid: B2, has_ip: true }), 30) === null && s.phase == 'ok', 'and the next attempt counts');
up.step(s, obs({ cfg_id: 'B', wpa_state: 'SCANNING', verified: false }), 40);
ok(up.step(s, { ...shaky, cfg_id: 'B' }, 45) == 'rescue' && s.reason == 'refused', 'a new password has to prove itself again');
// Which access point next
const row = (b, sig, flags, ssid) => join('\t', [ b, '2437', sig, flags, ssid ]);
const wpa2 = '[WPA2-PSK-CCMP][ESS]';
const air = join('\n', [ 'bssid / frequency / signal level / flags / ssid', row(B1, -50, wpa2, 'Beach'), row(B2, -64, wpa2, 'Beach'), row(B3, -57, wpa2, 'Beach'),
	row('c0:00:00:00:00:04', -40, '[ESS]', 'Beach'), row('c0:00:00:00:00:05', -40, wpa2, 'Beach-EXT'), row('c0:00:00:00:00:06', -90, wpa2, 'Beach') ]);
s = up.newState(0); up.step(s, joined({}), 0); up.step(s, joined({}), 20);
ok(up.otherAp(s, B1, air, 20) == B3, 'strongest other access point with the same name and security');
ok(up.otherAp(s, B3, air, 45) == B2, 'then the next one, not back to the first');
ok(up.otherAp(s, B2, air, 70) == '', 'all tried');
ok(up.otherAp(s, B2, air, 1821) == B1, 'and again after half an hour');
ok(up.otherAp(up.newState(0), B1, '', 0) == '' && up.otherAp(up.newState(0), B1, null, 0) == '', 'no scan result');
ok(up.otherAp(up.newState(0), 'c0:00:00:00:00:09', air, 0) == '', 'own access point not in the list: name unknown');
s = up.newState(0); up.step(s, joined({}), 0); up.step(s, joined({}), 20);
ok(up.otherAp(s, B3, air, 21) == B2, 'an access point without an address is not tried again');
up.step(s, joined({ cfg_id: 'B' }), 30);
ok(up.otherAp(s, B3, air, 31) == B1, 'pressing Connect starts over');
print(fails ? 'FAILED\n' : '[PASS] uplink decisions\n');
exit(fails ? 1 : 0);
