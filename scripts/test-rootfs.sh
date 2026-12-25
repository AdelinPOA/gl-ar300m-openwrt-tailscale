#!/usr/bin/env bash
# Runs scripts/test-rootfs-inner.sh in a real OpenWrt userland (ucode, usign, uci), without network.
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE="$(sed -n 's/^ROOTFS_IMAGE="\([^"]*\)".*/\1/p' scripts/test-otstatic.sh)"
timeout 100 docker run --rm --network none -v "$PWD:/repo:ro" "$IMAGE" sh /repo/scripts/test-rootfs-inner.sh
