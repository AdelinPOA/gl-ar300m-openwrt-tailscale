#!/usr/bin/env bash
# Runs the otstatic protocol handler, the OT policy rules and the L2 bridge filter
# on a real OpenWrt netifd (x86-64 rootfs container, veth pair instead of eth1).
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ROOTFS_IMAGE="openwrt/rootfs@sha256:3701c47b037306375f9ef3c3276bf99e6200b1fbb8dba58c393605482191543c" # x86-64-v25.12.7

timeout 90 docker run --rm --privileged --network none -v "$REPO_ROOT:/repo:ro" "$ROOTFS_IMAGE" sh /repo/scripts/test-otstatic-inner.sh
