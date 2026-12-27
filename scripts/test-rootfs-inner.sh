#!/bin/sh
# Runs inside the OpenWrt rootfs container started by test-rootfs.sh.
# shellcheck disable=SC2012 # ls shows the file modes; the names are ours
# shellcheck disable=SC2016 # ucode template literals, not shell
die() { echo "FAIL: $1"; exit 1; }
mkdir -p /usr/share/ucode/poa /tmp/run /tmp/site /tmp/stub /var/lock
cp /repo/files/usr/share/ucode/poa/*.uc /usr/share/ucode/poa/

# --- Release keys and signatures ------------------------------------------
export POA_KEY_HOME=/tmp/home POA_PUB_DIR=/tmp/keys
sh /repo/scripts/make-keys.sh >/dev/null || die "make-keys.sh failed"
[ "$(ls /tmp/keys | wc -l)" = 2 ] || die "make-keys.sh did not write two public keys"
[ "$(ls -ld /tmp/home | cut -c1-10)" = "drwx------" ] || die "the key folder is readable by others"
for k in release spare; do
	[ "$(ls -l "/tmp/home/$k.sec" | cut -c1-10)" = "-rw-------" ] || die "$k.sec is readable by others"
done
sum="$(cat /tmp/home/*.sec | sha256sum)"
sh /repo/scripts/make-keys.sh >/dev/null 2>&1 && die "make-keys.sh ran again over existing keys"
[ "$(cat /tmp/home/*.sec | sha256sum)" = "$sum" ] || die "make-keys.sh changed existing keys"
# A new laptop has no secret keys yet, but the routers in use already trust the public ones
POA_KEY_HOME=/tmp/newhome sh /repo/scripts/make-keys.sh >/dev/null 2>/tmp/err &&
	die "make-keys.sh made keys that no router in use trusts"
grep -q "spare.sec" /tmp/err || die "make-keys.sh does not point to the spare key: $(cat /tmp/err)"
[ "$(ls /tmp/keys | wc -l)" = 2 ] && [ ! -e /tmp/newhome/release.sec ] || die "make-keys.sh left new keys behind"
usign -G -s /tmp/stranger.sec -p /tmp/stranger.pub

echo '{}' > /tmp/m.json
sh /repo/scripts/sign-latest.sh /tmp/m.json >/dev/null || die "sign-latest.sh failed with the release key"
POA_KEY_HOME=/tmp/newhome sh /repo/scripts/sign-latest.sh /tmp/m.json >/dev/null 2>/tmp/err && die "signed without a key"
grep -q "POA_SIGN_KEY=.*spare.sec" /tmp/err || die "sign-latest.sh does not point to the spare key: $(cat /tmp/err)"
POA_SIGN_KEY=/tmp/home/spare.sec sh /repo/scripts/sign-latest.sh /tmp/m.json >/dev/null || die "the spare key does not sign"
POA_SIGN_KEY=/tmp/stranger.sec sh /repo/scripts/sign-latest.sh /tmp/m.json >/dev/null 2>/tmp/err &&
	die "sign-latest.sh accepted a key that is not in the image"
grep -q "does not match the keys in the image" /tmp/err || die "wrong message for a foreign key"
[ ! -e /tmp/m.json.sig ] || die "a useless signature was left behind"
echo "[PASS] release keys are private, never overwritten, and must match the image"

# The download tool copies from /tmp/site; a missing file fails like a 404 (8), /tmp/drop like a lost connection (4)
cat > /tmp/stub/uclient-fetch <<'S'
#!/bin/sh
while [ $# -gt 1 ]; do [ "$1" = -O ] && out="$2"; shift; done
[ "$(cat /tmp/drop 2>/dev/null)" != "${1##*/}" ] || exit 4
cp "/tmp/site/${1##*/}" "$out" 2>/dev/null || exit 8
S
chmod +x /tmp/stub/uclient-fetch
export PATH="/tmp/stub:$PATH" POA_KEYS_DIR=/tmp/keys POA_VERSION_FILE=/tmp/version
echo 4.1.0 > /tmp/version

publish() { # VERSION [SECRET KEY]
	rm -f /tmp/site/*
	printf '{"version":"%s","file":"fw.bin","sha256":"%064d","size":12900000,"notes":["One"]}\n' "$1" 0 > /tmp/site/latest.json
	usign -S -m /tmp/site/latest.json -s "${2:-/tmp/home/release.sec}" -x /tmp/site/latest.json.sig
}
check() { # WANTED: "rc error newer version"
	rm -f /tmp/result
	ucode -e '
		import { writefile } from "fs";
		import * as update from "poa.update";
		const r = update.check("test");
		writefile("/tmp/result", `${r.rc} ${r.error || "-"} ${r.newer} ${r.latest?.version ?? "-"}|${r.output ?? ""}\n`);
	' 2>/tmp/err || die "check() crashed: $(cat /tmp/err)"
	[ "$(cut -d'|' -f1 /tmp/result)" = "$1" ] || die "$2: got '$(cat /tmp/result)', wanted '$1'"
	[ -z "$(ls /tmp/poa-latest* 2>/dev/null)" ] || die "$2: temporary files left"
}
publish 9.9.9
check "0 - true 9.9.9" "signed release"
publish 9.9.9 /tmp/home/spare.sec
check "0 - true 9.9.9" "release signed with the spare key"
publish 4.1.0
check "0 - false 4.1.0" "same version"
publish 4.0.9
check "0 - false 4.0.9" "older version"
publish 9.9.9 /tmp/stranger.sec
check "1 bad_signature false -" "foreign key"
publish 9.9.9
sed -i 's/9\.9\.9/9.9.8/' /tmp/site/latest.json
check "1 bad_signature false -" "changed after signing"
grep -q "Do not install it" /tmp/result || die "no warning for a wrong signature"
publish 9.9.9
rm /tmp/site/latest.json.sig
check "1 unsigned false -" "no signature"
grep -q "This release is not signed. Nothing was installed." /tmp/result || die "wrong text for an unsigned release"
publish 9.9.9
echo latest.json.sig > /tmp/drop
check "1 offline false -" "connection lost before the signature"
rm /tmp/drop /tmp/site/latest.json
check "1 offline false -" "no connection"
echo '{}' > /tmp/site/latest.json
usign -S -m /tmp/site/latest.json -s /tmp/home/release.sec -x /tmp/site/latest.json.sig
check "1 unreadable false -" "signed nonsense"
echo "[PASS] only releases signed with one of the two keys are offered"

# --- Daily check and the notice on the first page --------------------------
export POA_UPDATE_FILE=/tmp/etc-poa/update.json
cat > /tmp/notice.uc <<'S'
import { readfile, writefile, access, mkdir, unlink } from 'fs';
import * as update from 'poa.update';
const FILE = getenv('POA_UPDATE_FILE'), t = 1800000000;
let fails = 0;
function ok(c, m) { if (!c) { fails++; warn(`FAIL: ${m}\n`); } }
function saved(text) { if (!access('/tmp/etc-poa')) mkdir('/tmp/etc-poa', 0755); writefile(FILE, text); }
const good = { version: '9.9.9', file: 'fw.bin', sha256: 'x', size: 1, notes: [] };

ok(update.due({}, t), 'never checked');
ok(!update.due({ checked: t - 86399 }, t), 'checked less than a day ago');
ok(update.due({ checked: t - 86400 }, t), 'checked a day ago');
ok(update.due({ checked: t + 1 }, t), 'checked in the future: the clock was wrong');
ok(update.due({ checked: 'x' }, t), 'broken date');

ok(update.available() === '', 'no notice before the first check');
ok(!update.record({ rc: 1, error: 'offline', latest: null }, t) && !access(FILE), 'no connection writes nothing');
ok(update.record({ rc: 0, error: '', latest: good }, t) && update.available() == '9.9.9', 'new version is announced');
ok(update.readSaved().checked == t, 'time of the check is saved');
ok(update.record({ rc: 1, error: 'bad_signature', latest: null }, t + 1) && update.available() === '' &&
	update.readSaved().checked == t + 1, 'a badly signed release is never announced');
saved(sprintf('%J', { checked: t, latest: { ...good, version: '4.1.0' } }));
ok(update.available() === '', 'no notice right after the update');
for (let text in [ '', '{', '[]', '{"latest":5}', '{"latest":{"version":"<b>"}}' ]) {
	saved(text);
	ok(update.available() === '', `broken file: ${text}`);
}
exit(fails ? 1 : 0);
S
ucode /tmp/notice.uc || die "update notice"
echo "[PASS] one update check a day; only a newer, signed version is announced"

# --- Unexpected restarts ---------------------------------------------------
export POA_RESTART_DIR=/tmp/restarts
LOG="$POA_RESTART_DIR/restarts.log"
R=/repo/files/usr/sbin/poa-restarts
started() { date -u -d "@$(($(date +%s) - $(cut -d. -f1 /proc/uptime)))" +%Y-%m-%dT%H:%MZ; }
{ sh $R clean && sh $R boot; } || die "poa-restarts failed"
[ ! -e "$LOG" ] || die "a normal restart was recorded: $(cat "$LOG")"
[ ! -e /tmp/poa-restart-untimed ] || die "a normal restart waits for the time"
sh $R time && [ ! -e "$LOG" ] || die "the time was recorded without an unexpected restart"
sh $R boot
[ "$(cat "$LOG")" = "?" ] || die "one unexpected restart: $(cat "$LOG")"
sh $R boot
before="$(started)"
sh $R time
after="$(started)"
[ "$(cat "$LOG")" = "$(printf '?\n%s' "$before")" ] || [ "$(cat "$LOG")" = "$(printf '?\n%s' "$after")" ] ||
	die "two unexpected restarts: $(cat "$LOG"), wanted ? and $before"
sum="$(cat "$LOG")"
sh $R time
[ "$(cat "$LOG")" = "$sum" ] || die "a second time signal changed the log"
sh $R clean && sh $R boot && sh $R time
[ "$(cat "$LOG")" = "$sum" ] || die "a normal restart changed the log"
i=0
while [ $i -lt 25 ]; do sh $R boot; i=$((i + 1)); done
[ "$(wc -l < "$LOG")" -eq 20 ] || die "the log has $(wc -l < "$LOG") lines, wanted 20"
sh $R nonsense 2>/dev/null && die "an unknown command was accepted"

# The hotplug script and the init script call it at the right moments
cat > /tmp/stub/poa-restarts <<'S'
#!/bin/sh
echo "$1" >> /tmp/called
S
chmod +x /tmp/stub/poa-restarts
hotplug() { (export ACTION="$1"; . /repo/files/etc/hotplug.d/ntp/50-poa-restarts); }
hotplug periodic; hotplug unsync
[ ! -e /tmp/called ] || die "the time was taken before it was known"
hotplug step; hotplug stratum
[ "$(cat /tmp/called)" = "$(printf 'time\ntime')" ] || die "hotplug: $(cat /tmp/called)"
rm /tmp/called
for action in boot start shutdown; do sh /etc/rc.common /repo/files/etc/init.d/poa-restarts $action; done
[ "$(cat /tmp/called)" = "$(printf 'boot\nclean')" ] || die "init script: $(cat /tmp/called)"
stop="$(sed -n 's/^STOP=//p' /repo/files/etc/init.d/poa-restarts)"
[ "$stop" -lt "$(sed -n 's/^STOP=//p' /etc/init.d/umount)" ] || die "the mark is written after the flash is unmounted"
echo "[PASS] only restarts without a shutdown are recorded, with their time"

# --- Smart mode: when it may ask for a DHCP server -------------------------
mkdir -p /usr/lib/poa /tmp/sm
cp /repo/files/usr/lib/poa/control.sh /usr/lib/poa/
SM=/repo/poa-command-center/usr/sbin/smart-mode.sh
for t in ip logger; do printf '#!/bin/sh\nexit 0\n' > "/tmp/stub/$t"; done
cat > /tmp/stub/udhcpc <<'S'
#!/bin/sh
echo "$*" >> /tmp/sm/udhcpc
[ ! -f /tmp/sm/offer ] || cp /tmp/sm/offer "$POA_SMART_DHCP_OUT"
S
cat > /tmp/stub/arping <<'S'
#!/bin/sh
for a in "$@"; do ip="$a"; done
echo "$ip" >> /tmp/sm/arping
! grep -qx "$ip" /tmp/sm/alive 2>/dev/null
S
# netifd: wan has no address for the first /tmp/sm/late questions, then the one in /tmp/sm/wan
cat > /tmp/stub/ubus <<'S'
#!/bin/sh
case "$*" in *network.interface.wan*) ;; *) exit 4 ;; esac
echo x >> /tmp/sm/asked
if [ -f /tmp/sm/wan ] && [ "$(wc -l < /tmp/sm/asked)" -gt "$(cat /tmp/sm/late 2>/dev/null || echo 0)" ]; then
	printf '{ "up": true, "ipv4-address": [ { "address": "%s", "mask": 24 } ] }\n' "$(cat /tmp/sm/wan)"
else
	echo '{ "up": false, "pending": true }'
fi
S
cat > /tmp/stub/field-mode.sh <<'S'
#!/bin/sh
echo "$*" >> /tmp/sm/switched
S
chmod +x /tmp/stub/*
export POA_FIELDMODE_BIN=/tmp/stub/field-mode.sh POA_CARRIER_FILE=/tmp/sm/carrier POA_STATE_FILE=/tmp/sm/state.json
cat > /etc/config/fieldmode <<'S'
config global 'global'
	option mode 'travel'
config profile 'line1'
	option name 'Line 1'
	option mode 'krones_line'
	option ot_ip '10.50.10.240'
	option ot_netmask '255.255.255.0'
	option ot_gateway '10.50.10.1'
S
cat > /etc/config/poaui <<'S'
config smart 'smart'
	option policy 'auto'
S
smart() { # MODE [ARGUMENTS]; keeps offer, wan, late, alive as they are
	rm -f /tmp/sm/udhcpc /tmp/sm/arping /tmp/sm/asked /tmp/sm/switched /tmp/sm/state.json
	uci set fieldmode.global.mode="$1" && uci commit fieldmode
	shift
	sh $SM detect "$@" >/dev/null 2>/tmp/err || die "smart-mode.sh failed: $(cat /tmp/err)"
}
seen() { jsonfilter -i /tmp/sm/state.json -e "@.smart.$1"; }
echo 1 > /tmp/sm/carrier
echo '{"ip":"10.20.30.40","subnet":"255.255.255.0","router":"10.20.30.1","dns":""}' > /tmp/sm/offer

for m in krones_machine krones_line; do
	for flag in "" --suggest --wait; do
		# shellcheck disable=SC2086 # no flag at all is one of the cases
		smart $m $flag
		[ ! -e /tmp/sm/udhcpc ] || die "asked for a DHCP server on the line by itself ($m $flag)"
		[ -s /tmp/sm/arping ] || die "saved lines were not looked for ($m $flag)"
		case "$(seen evidence)" in *"No DHCP"*|*"no DHCP"*) die "claims that there is no DHCP server without asking ($m $flag)" ;; esac
	done
	smart $m --suggest --manual
	grep -q -- "-R" /tmp/sm/udhcpc || die "no DHCP check although a person asked ($m)"
	[ "$(seen detected_type)" = wan_dhcp ] || die "DHCP server not reported ($m): $(cat /tmp/sm/state.json)"
done
echo 0 > /tmp/sm/carrier
smart krones_line
[ "$(cat /tmp/sm/switched)" = switch_travel ] || die "no return to Travel after the cable was unplugged"
echo 1 > /tmp/sm/carrier
echo "[PASS] smart mode: no DHCP request on a line unless a person asks; unplugging still returns to Travel"

# Travel: netifd already asks for an address, a second client would only disturb it
echo 10.20.30.40 > /tmp/sm/wan
echo 2 > /tmp/sm/late
smart travel
[ ! -e /tmp/sm/udhcpc ] || die "started a second DHCP client in Travel"
[ "$(seen detected_type)" = wan_dhcp ] && [ ! -e /tmp/sm/arping ] || die "did not wait for the address of the WAN port: $(cat /tmp/sm/state.json)"
smart travel --suggest --manual
[ ! -e /tmp/sm/udhcpc ] || die "started a second DHCP client in Travel on request"
echo 10.50.10.77 > /tmp/sm/wan
smart travel
grep -q "inside saved line Line 1" /tmp/sm/state.json && [ ! -e /tmp/sm/switched ] || die "DHCP of a saved line: $(cat /tmp/sm/state.json)"
rm /tmp/sm/wan
echo 10.50.10.1 > /tmp/sm/alive
POA_SMART_WAN_WAIT=1 smart travel
[ "$(wc -l < /tmp/sm/asked)" -eq 2 ] || die "asked $(wc -l < /tmp/sm/asked) times in 1 s, wanted 2"
grep -q "^apply krones_line 10.50.10.240 " /tmp/sm/switched || die "no line found without DHCP: $(cat /tmp/sm/state.json)"
echo "[PASS] smart mode: Travel waits for the WAN port's own address"

# --- Support report: no names, keys or sign-in tokens ----------------------
LONG="A line name with exactly 64 letters, the most a profile can hold"
[ ${#LONG} -eq 64 ] || die "test name has ${#LONG} letters"
cat > /etc/config/fieldmode <<S
config global 'global'
	option mode 'krones_line'
config profile 'p1'
	option name 'Filler "K2" East'
	option mode 'krones_line'
	option customer 'O'\\''Brien Brewery'
	option location 'Köln'
	option plant_nr 'C123456'
	option ot_ip '10.50.10.240'
config profile 'p2'
	option name '$LONG'
	option customer 'GE'
	option location 'x'
	option plant_nr '10'
S
cat > /etc/config/wireless <<'S'
config wifi-iface 'rep_sta'
	option ssid 'o'\''brien brewery guest'
	option key 'wifi-secret'
S
printf '%s\n' '{"mode":"krones_line","last_error":"","smart":{"matched_profile":"Renamed Line","evidence":"Krones Line responded (10.50.10.1, Profile: Filler \"K2\" East)","action_taken":"Suggested Krones Line (Renamed Line)","history":[{"ts":1,"action":"Select profile Filler \"K2\" East manually","evidence":"DHCP on eth1 is inside saved line '"$LONG"': plant network"}]}}' > /tmp/sm/state.json
mkdir -p /tmp/run
echo '{"phase":"ok","ssid":"Hotel","reason":"","portal_url":"http://login.hotel.example:8080/room/4711?mac=00-11-22-33-44-55&token=abc#s"}' > /tmp/run/poa-uplink.json
cat > /tmp/stub/logread <<'S'
#!/bin/sh
echo 'user.notice poa-smart: Krones Line responded (Profile: Filler "K2" East) - auto-switching to Krones Line (Renamed Line)'
echo "user.notice test: visit to O'Brien Brewery in Köln, plant C123456, by GE; GENERAL and TABLE stay"
echo 'user.notice test: GET http://portal.example/login?user=me&pw=1 done'
S
chmod +x /tmp/stub/logread
cat > /tmp/report.uc <<'S'
import { writefile } from 'fs';
const p = loadfile('/repo/poa-command-center/usr/share/rpcd/ucode/luci.poaui-sys', { raw_mode: true })()['luci.poaui-sys'];
writefile('/tmp/report.txt', p.support_report.call({ args: {} }).text);
S
ucode /tmp/report.uc 2>/tmp/err || die "support report: $(cat /tmp/err)"
for t in 'K2' 'Brien' 'Köln' '123456' 'A line name' 'Renamed' 'by GE' 'wifi-secret' '4711' '00-11-22' 'token=' 'user=me'; do
	! grep -qiF -- "$t" /tmp/report.txt || die "support report shows <$t>: $(grep -iF -- "$t" /tmp/report.txt | head -n 3)"
done
for t in 'krones_line' '10.50.10.1' '10.50.10.240' 'login.hotel.example:8080' '"phase"' 'GENERAL and TABLE stay' 'http://portal.example/login' "ot_ip='10.50.10.240'"; do
	grep -qF -- "$t" /tmp/report.txt || die "support report lost <$t>"
done
echo "[PASS] support report hides line names, customers, keys and sign-in addresses, and stays readable"

# --- Installing an update: a failed download must not block the next try ---
printf 'MemAvailable: 60000 kB\n' > /tmp/meminfo
publish 9.9.9
rm -f "$POA_UPDATE_FILE"
cat > /tmp/install.uc <<'S'
import { readfile, writefile, access } from 'fs';
import * as uloop from 'uloop';
uloop.init();
const p = loadfile('/repo/poa-command-center/usr/share/rpcd/ucode/luci.poaui-sys', { raw_mode: true })()['luci.poaui-sys'];
const IMAGE = '/tmp/poa-update.bin';
let fails = '';
// Running a command redirects stderr, so the answers go into a file
function ok(c, m) { if (!c) fails += `${m}\n`; }
function memory(kb) { writefile('/tmp/meminfo', `MemAvailable: ${kb} kB\n`); }

const c = p.update_check.call({ args: {} });
ok(c.rc == 0 && c.newer, `update_check: ${c}`);
ok(json(readfile(getenv('POA_UPDATE_FILE')) || '{}').latest?.version == '9.9.9', 'a check by hand is not remembered for the notice on the first page');

function install() {
	const r = p.update_install.call({ args: { version: '9.9.9' } });
	for (let i = 0; i < 50 && r.job_id; i++) {
		uloop.run(100);
		const st = p.job_status.call({ args: { job_id: r.job_id } });
		if (st.status != 'running') return st.result;
	}
	return r;
}
ok(index(install().output, 'The download failed') == 0, 'wrong answer after a failed download');
ok(!access(IMAGE), 'half a download stays in memory');

// Left over from an earlier try: it counts as used memory until it is deleted
writefile(IMAGE, 'old');
memory(1000);
ok(index(install().output, 'Not enough free memory') == 0, 'no memory check');
ok(!access(IMAGE), 'the memory check ran before the old download was deleted');

// Pressed twice: the second call must not delete what the first one is downloading
memory(60000);
writefile('/tmp/slow', '1');
const first = p.update_install.call({ args: { version: '9.9.9' } });
for (let i = 0; i < 30 && !access(IMAGE); i++) uloop.run(100);
ok(access(IMAGE), 'test is blind: no download in progress');
memory(1000);
const second = p.update_install.call({ args: { version: '9.9.9' } });
ok(access(IMAGE) && second.job_id == first.job_id, 'a second call disturbs the running download');
writefile('/tmp/result', fails || 'ok');
S
cat > /tmp/stub/uclient-fetch <<'S'
#!/bin/sh
while [ $# -gt 1 ]; do [ "$1" = -O ] && out="$2"; shift; done
case "$1" in
*.bin)
	echo half > "$out"
	[ ! -e /tmp/slow ] || sleep 3
	exit 4 ;;
esac
cp "/tmp/site/${1##*/}" "$out" 2>/dev/null || exit 8
S
uci set fieldmode.global.mode=travel && uci commit fieldmode
rm -f /tmp/result
POA_MEMINFO=/tmp/meminfo ucode /tmp/install.uc 2>/tmp/err
[ "$(cat /tmp/result)" = ok ] || die "update by hand: $(cat /tmp/result /tmp/err)"
echo "[PASS] a failed update leaves nothing in memory; a check by hand updates the notice"
