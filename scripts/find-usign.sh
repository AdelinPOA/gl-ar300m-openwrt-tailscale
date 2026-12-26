# shellcheck shell=sh
# Sets USIGN: from the environment, the system, or the OpenWrt build tree. Needs ROOT.
if [ -z "${USIGN:-}" ]; then
	USIGN="$(command -v usign || true)"
	for candidate in "$ROOT"/out/openwrt-work-*/openwrt/staging_dir/host/bin/usign; do
		[ -n "$USIGN" ] || [ ! -x "$candidate" ] || USIGN="$candidate"
	done
fi
[ -n "$USIGN" ] || { echo "ERROR: usign not found; run scripts/build-firmware.sh once" >&2; exit 1; }
