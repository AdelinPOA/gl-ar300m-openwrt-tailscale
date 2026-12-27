#!/usr/bin/env bash
# Turns the last NOR build into release files in firmware/ (image, manifest, SHA256SUMS, latest.json
# and its signature). All five belong to the GitHub release; without the signature routers refuse it.
# latest.json is what routers read when somebody presses "Check for updates".
# Usage: ./scripts/make-release.sh "First change" "Second change"
set -euo pipefail

cd "$(dirname "$0")/.."
VERSION="$(cat VERSION)"
BUILT="out/firmware/openwrt-ath79-nand-glinet_gl-ar300m-nor"
TREE="$(find out -maxdepth 1 -type d -name 'openwrt-work-nor-v*' | sort -V | tail -n 1)"
TAG="${TREE##*-v}"
NAME="openwrt-${TAG}-gl-ar300m-nor-ultimate-tailscale"
LIMIT=12976128 # the NOR partition (16384000) holds the settings too: they need 3 MiB. Same as in release.yml

[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "ERROR: bad VERSION '$VERSION'" >&2; exit 1; }
[ $# -ge 1 ] || { echo "ERROR: give at least one line of notes" >&2; exit 1; }
[ -f "${BUILT}-squashfs-sysupgrade.bin" ] || { echo "ERROR: run scripts/build-firmware.sh first" >&2; exit 1; }

# The version inside the image must be the one we announce
inside="$(find "$TREE/openwrt/build_dir" -maxdepth 4 -path '*/root-ath79/etc/poa-version' -exec cat {} \; | head -n 1)"
[ "$inside" = "$VERSION" ] || { echo "ERROR: the build contains version '${inside}', not ${VERSION}" >&2; exit 1; }

SIZE="$(wc -c < "${BUILT}-squashfs-sysupgrade.bin" | tr -d ' ')"
[ "$SIZE" -le "$LIMIT" ] || { echo "ERROR: the image has ${SIZE} bytes, the limit is ${LIMIT}" >&2; exit 1; }

cp "${BUILT}-squashfs-sysupgrade.bin" "firmware/${NAME}-sysupgrade.bin"
cp "${BUILT}.manifest" "firmware/${NAME}.manifest"
SUM="$(sha256sum "firmware/${NAME}-sysupgrade.bin" | cut -d' ' -f1)"
jq -n --arg v "$VERSION" --arg f "${NAME}-sysupgrade.bin" --arg s "$SUM" --argjson n "$SIZE" \
  '{version: $v, file: $f, sha256: $s, size: $n, notes: $ARGS.positional}' --args "$@" > firmware/latest.json
(cd firmware && sha256sum "${NAME}-sysupgrade.bin" "${NAME}.manifest" > SHA256SUMS && sha256sum -c SHA256SUMS)
./scripts/sign-latest.sh firmware/latest.json
echo "OK: ${VERSION} is ready in firmware/ (${SIZE} bytes)"
