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
