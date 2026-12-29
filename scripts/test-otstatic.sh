#!/usr/bin/env bash
# Runs the otstatic protocol handler, the OT policy rules, the L2 bridge filter and the
# LAN port guard on a real OpenWrt netifd (x86-64 rootfs container, veth pairs as ports).
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ROOTFS_IMAGE="openwrt/rootfs@sha256:3701c47b037306375f9ef3c3276bf99e6200b1fbb8dba58c393605482191543c" # x86-64-v25.12.7
HELPER_IMAGE="golang@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d" # same as test-refactor.sh

# OpenWrt's busybox has no unshare/nsenter and no raw socket tool; borrow them
HELPERS="$(mktemp -d)"
trap 'rm -rf "$HELPERS"' EXIT
docker run --rm --network none -v "$REPO_ROOT/scripts/testdata:/src:ro" "$HELPER_IMAGE" \
  sh -c 'CGO_ENABLED=0 go build -o /tmp/sendpn /src/sendpn.go && tar -C / -cf - bin/busybox tmp/sendpn' | tar -C "$HELPERS" -xf -

run_part() {
  timeout 150 docker run --rm --privileged --network none -v "$REPO_ROOT:/repo:ro" -v "$HELPERS:/helpers:ro" \
    "$ROOTFS_IMAGE" sh /repo/scripts/test-otstatic-inner.sh "$1"
}

# One container per part, all at the same time: no part needs another one
PARTS="ot l2 lan lan-many profinet-0 profinet-1"
PIDS=""
for part in $PARTS; do
  run_part "$part" > "$HELPERS/$part.log" 2>&1 &
  PIDS="$PIDS $!"
done
RC=0
for pid in $PIDS; do wait "$pid" || RC=1; done
for part in $PARTS; do cat "$HELPERS/$part.log"; done
exit "$RC"
