#!/bin/sh
# Runs the real poa-uplinkd in an OpenWrt rootfs container against a simulated hotel (run by test-rootfs.sh).
# The strongest access point accepts the Wi-Fi password but lets no DHCP request through.
# Usage: test-uplinkd-inner.sh move|locked
set -u
die() { echo "FAIL: poa-uplinkd: $*"; cat /tmp/wpa.log /tmp/daemon.log 2>/dev/null; exit 1; }

mkdir -p /usr/share/ucode/poa /var/run/ubus /tmp/run /var/lock
cp /repo/files/usr/share/ucode/poa/*.uc /usr/share/ucode/poa/
echo "const c = {}; function request() { return []; } export { c as 'const', request };" > /usr/share/ucode/nl80211.uc
cat > /etc/config/wireless <<'S'
config wifi-device 'radio0'
config wifi-iface 'rep_sta'
	option ssid 'Beach'
	option encryption 'psk2'
	option key 'password'
	option disabled '0'
S
[ "$1" != locked ] || uci set wireless.rep_sta.bssid=c0:00:00:00:00:01
uci commit wireless
rm -f /etc/config/uplinks

ubusd &
sleep 1
cat > /tmp/hotel.uc <<'S'
import * as uloop from 'uloop';
import { connect } from 'ubus';
import { open } from 'fs';
uloop.init();
const u = connect();
let ap = 'c0:00:00:00:00:01';
const list = join('\n', [ 'bssid / frequency / signal level / flags / ssid',
	'c0:00:00:00:00:01\t2437\t-50\t[WPA2-PSK-CCMP][ESS]\tBeach',
	'c0:00:00:00:00:02\t2412\t-60\t[WPA2-PSK-CCMP][ESS]\tBeach',
	'c0:00:00:00:00:03\t2437\t-40\t[ESS]\tBeach' ]);
u.publish('wpa_supplicant.phy0-sta0', { control: { args: { command: '' }, call: function(req) {
	const c = req.args.command;
	if (c == 'STATUS') return { result: `bssid=${ap}\nssid=Beach\nwpa_state=COMPLETED\naddress=02:00:00:00:00:01` };
	if (c == 'SCAN_RESULTS') return { result: list };
	const f = open('/tmp/wpa.log', 'a'); f.write(c + '\n'); f.close();
	const m = match(c, /^ROAM (.*)$/);
	if (m) ap = m[1];
	return { result: 'OK' };
} } });
u.publish('network.interface.trm_wwan', { status: { args: {}, call: function() {
	return ap == 'c0:00:00:00:00:02' ? { up: true, 'ipv4-address': [ { address: '192.0.2.10', mask: 24 } ] } : { up: false };
} } });
uloop.run();
S
ucode /tmp/hotel.uc > /tmp/hotel.log 2>&1 &
sleep 1
ucode /repo/files/usr/sbin/poa-uplinkd > /tmp/daemon.log 2>&1 &
D=$!
reason() { jsonfilter -i /tmp/run/poa-uplink.json -e '@.reason' 2>/dev/null; }

sleep 15
[ ! -s /tmp/wpa.log ] || die "acts before DHCP had time to answer"
[ ! -s /etc/config/uplinks ] || die "saved a network that gave no address"
if [ "$1" = move ]; then
	for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -s /etc/config/uplinks ] && break; sleep 1; done
	[ "$(cat /tmp/wpa.log 2>/dev/null)" = "ROAM c0:00:00:00:00:02" ] || die "did not move to the other access point"
	[ "$(uci -q get uplinks.@network[0].ssid)" = Beach ] || die "network not saved once it gave an address"
	[ -z "$(reason)" ] || die "still reports '$(reason)' although there is an address"
	[ -z "$(uci -q get wireless.rep_sta.bssid)" ] || die "changed the settings"
	msg="moves to another access point when one gives no address"
else
	for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -n "$(reason)" ] && break; sleep 1; done
	[ "$(reason)" = no_address_locked ] || die "does not report the locked access point: '$(reason)'"
	[ ! -s /tmp/wpa.log ] || die "left the locked access point"
	msg="keeps a locked access point and reports that it gives no address"
fi
kill -0 "$D" 2>/dev/null || die "stopped by itself"
echo "[PASS] poa-uplinkd $msg"
