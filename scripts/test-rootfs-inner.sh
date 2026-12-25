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
usign -G -s /tmp/stranger.sec -p /tmp/stranger.pub

echo '{}' > /tmp/m.json
sh /repo/scripts/sign-latest.sh /tmp/m.json >/dev/null || die "sign-latest.sh failed with the release key"
POA_SIGN_KEY=/tmp/stranger.sec sh /repo/scripts/sign-latest.sh /tmp/m.json >/dev/null 2>/tmp/err &&
	die "sign-latest.sh accepted a key that is not in the image"
grep -q "does not match the keys in the image" /tmp/err || die "wrong message for a foreign key"
[ ! -e /tmp/m.json.sig ] || die "a useless signature was left behind"
echo "[PASS] release keys are private, never overwritten, and must match the image"

# The download tool copies from /tmp/site; a missing file fails like a 404
cat > /tmp/stub/uclient-fetch <<'S'
#!/bin/sh
while [ $# -gt 1 ]; do [ "$1" = -O ] && out="$2"; shift; done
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
rm /tmp/site/latest.json
check "1 offline false -" "no connection"
echo '{}' > /tmp/site/latest.json
usign -S -m /tmp/site/latest.json -s /tmp/home/release.sec -x /tmp/site/latest.json.sig
check "1 unreadable false -" "signed nonsense"
echo "[PASS] only releases signed with one of the two keys are offered"
