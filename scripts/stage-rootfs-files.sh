#!/bin/sh
# Deterministic OpenWrt rootfs files/ staging script with collision detection.
# Usage: ./scripts/stage-rootfs-files.sh [dest_files_dir] [--tailscale-bin <path>]
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"

DEST="${REPO_ROOT}/out/files"
TS_BIN=""

while [ $# -gt 0 ]; do
	case "$1" in
	--tailscale-bin)
		[ $# -ge 2 ] || { echo "ERROR: --tailscale-bin requires a path" >&2; exit 1; }
		TS_BIN="$2"
		shift 2
		;;
	-h|--help)
		echo "Usage: $0 [dest_files_dir] [--tailscale-bin <path>]"
		exit 0
		;;
	--*)
		echo "ERROR: Unknown option: $1" >&2
		exit 1
		;;
	*)
		DEST="$1"
		shift
		;;
	esac
done

LAYERS="files luci-app-fieldmode luci-app-repeater luci-app-tailscale poa-command-center"

SEEN_FILE="$(mktemp)"
trap 'rm -f "$SEEN_FILE" "${SEEN_FILE}.err"' EXIT

rm -rf "$DEST"
mkdir -p "$DEST"

collisions=0
count=0

for layer in $LAYERS; do
	src="${REPO_ROOT}/${layer}"
	if [ ! -d "$src" ]; then
		echo "ERROR: Missing layer directory: $src" >&2
		exit 1
	fi
	# Stage every regular file or symlink inside the layer
	find "$src" \( -type f -o -type l \) | sort | while IFS= read -r f; do
		rel="${f#"${src}"/}"
		if grep -Fxq "$rel" "$SEEN_FILE"; then
			echo "ERROR: Collision detected for '${rel}' (layer: ${layer})" >&2
			echo "COLLISION" >> "${SEEN_FILE}.err"
			continue
		fi
		printf '%s\n' "$rel" >> "$SEEN_FILE"
		dst="${DEST}/${rel}"
		mkdir -p "$(dirname "$dst")"
		cp -P "$f" "$dst"
	done
	if [ -f "${SEEN_FILE}.err" ]; then
		collisions=1
		rm -f "${SEEN_FILE}.err"
	fi
done

if [ "$collisions" -ne 0 ]; then
	echo "ERROR: Aborting due to duplicate paths across layers." >&2
	exit 1
fi

count="$(wc -l < "$SEEN_FILE" | tr -d ' ')"

# Version shown in the UI and used by the update check
cp "${REPO_ROOT}/VERSION" "${DEST}/etc/poa-version"
chmod 0644 "${DEST}/etc/poa-version"

# Normalize file modes inside staged rootfs
for d in etc/init.d etc/uci-defaults etc/rc.button lib/netifd/proto usr/sbin usr/libexec/rpcd; do
	if [ -d "${DEST}/${d}" ]; then
		find "${DEST}/${d}" -type f -exec chmod 0755 {} +
	fi
done

for d in usr/lib/poa usr/share/poa usr/share/ucode usr/share/nftables.d usr/share/rpcd/ucode usr/share/rpcd/acl.d usr/share/luci/menu.d etc/config etc/sysctl.d lib/upgrade/keep.d; do
	if [ -d "${DEST}/${d}" ]; then
		find "${DEST}/${d}" -type f -exec chmod 0644 {} +
	fi
done

# Optionally install tailscale.combined + symlinks
if [ -z "$TS_BIN" ] && [ -f "${REPO_ROOT}/out/tailscale.combined" ]; then
	TS_BIN="${REPO_ROOT}/out/tailscale.combined"
fi

if [ -n "$TS_BIN" ]; then
	if [ ! -f "$TS_BIN" ]; then
		echo "ERROR: Tailscale binary not found: $TS_BIN" >&2
		exit 1
	fi
	mkdir -p "${DEST}/usr/sbin"
	cp "$TS_BIN" "${DEST}/usr/sbin/tailscale.combined"
	chmod 0755 "${DEST}/usr/sbin/tailscale.combined"
	ln -sf tailscale.combined "${DEST}/usr/sbin/tailscale"
	ln -sf tailscale.combined "${DEST}/usr/sbin/tailscaled"
	echo "OK: Installed tailscale.combined + symlinks into ${DEST}/usr/sbin/"
fi

# Verify no legacy shell/exec rpcd plugin slipped back in
for legacy in luci.poaui luci.poaui-diag luci.fieldmode luci.repeater luci.tailscale; do
	if [ -e "${DEST}/usr/libexec/rpcd/${legacy}" ]; then
		echo "ERROR: Legacy exec plugin usr/libexec/rpcd/${legacy} must not exist!" >&2
		exit 1
	fi
done

# Verify all native ucode rpcd modules and shared poa.rpc module exist
for ucmod in \
	usr/share/ucode/poa/rpc.uc \
	usr/share/ucode/poa/uplink.uc \
	usr/share/ucode/poa/report.uc \
	usr/share/ucode/poa/update.uc \
	usr/share/rpcd/ucode/luci.poaui \
	usr/share/rpcd/ucode/luci.poaui-diag \
	usr/share/rpcd/ucode/luci.poaui-sys \
	usr/share/rpcd/ucode/luci.fieldmode \
	usr/share/rpcd/ucode/luci.repeater \
	usr/share/rpcd/ucode/luci.tailscale; do
	if [ ! -f "${DEST}/${ucmod}" ]; then
		echo "ERROR: Missing required ucode module: ${ucmod}" >&2
		exit 1
	fi
done

# Routers refuse updates that are not signed with one of these
if [ "$(find "${DEST}/usr/share/poa/keys" -type f 2>/dev/null | wc -l)" -lt 2 ]; then
	echo "ERROR: Two public release keys are needed in files/usr/share/poa/keys (scripts/make-keys.sh)" >&2
	exit 1
fi

# Verify the boot services and nftables files exist
for req in \
	etc/init.d/poa-uplink \
	usr/sbin/poa-uplinkd \
	etc/init.d/poa-split-dns \
	etc/init.d/poa-l2-guard \
	etc/init.d/poa-lan-guard \
	usr/sbin/poa-lan-guard \
	etc/init.d/poa-restarts \
	usr/sbin/poa-restarts \
	etc/hotplug.d/ntp/50-poa-restarts \
	usr/share/poa/lan-guard.nft \
	lib/netifd/proto/otstatic.sh \
	usr/share/poa/l2-guard.nft \
	usr/share/nftables.d/chain-post/mangle_forward/90-wireguard-mss.nft \
	usr/share/nftables.d/chain-post/mangle_postrouting/90-wireguard-mss.nft; do
	if [ ! -f "${DEST}/${req}" ]; then
		echo "ERROR: Missing required file: ${req}" >&2
		exit 1
	fi
done

echo "OK: Staged ${count} unique files into ${DEST} (zero collisions)."
