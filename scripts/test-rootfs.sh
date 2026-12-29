#!/usr/bin/env bash
# Runs tests in a real OpenWrt userland (ucode, usign, uci, ubusd), without network, side by side.
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE="$(sed -n 's/^ROOTFS_IMAGE="\([^"]*\)".*/\1/p' scripts/test-otstatic.sh)"
LOGS="$(mktemp -d /tmp/test-rootfs.XXXXXX)"
trap 'rm -rf "$LOGS"' EXIT
in_rootfs() { timeout 100 docker run --rm --network none -v "$PWD:/repo:ro" "$IMAGE" sh "$@"; }
in_rootfs /repo/scripts/test-rootfs-inner.sh > "$LOGS/1" 2>&1 & P1=$!
in_rootfs /repo/scripts/test-uplinkd-inner.sh move > "$LOGS/2" 2>&1 & P2=$!
in_rootfs /repo/scripts/test-uplinkd-inner.sh locked > "$LOGS/3" 2>&1 & P3=$!
in_rootfs /repo/scripts/test-uplinkd-inner.sh portal > "$LOGS/4" 2>&1 & P4=$!
RC=0
for p in "$P1" "$P2" "$P3" "$P4"; do wait "$p" || RC=1; done
cat "$LOGS"/[1234]
exit "$RC"
