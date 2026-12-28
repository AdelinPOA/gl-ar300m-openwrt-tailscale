#!/usr/bin/env bash
# Reproducible Docker-based OpenWrt firmware build orchestrator for GL-AR300M (NOR / NAND).
# Usage: ./scripts/build-firmware.sh [--target nor|nand] [--openwrt-tag v25.12.7] [--tailscale-version v1.106.6] [--jobs N]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

TARGET="nor"
OPENWRT_TAG="v25.12.7"
TS_VERSION="v1.106.6"
JOBS="$(nproc 2>/dev/null || echo 4)"
BUILDER_IMAGE="openwrt-builder:25.12"
NOR_FW_LIMIT=16384000         # 0xfa0000 bytes
NOR_MIN_HEADROOM=2621440      # 2.5 MiB minimum free overlay headroom

while [ $# -gt 0 ]; do
  case "$1" in
    --target)
      [ $# -ge 2 ] || { echo "ERROR: --target requires nor or nand" >&2; exit 1; }
      TARGET="$2"; shift 2 ;;
    --openwrt-tag)
      [ $# -ge 2 ] || { echo "ERROR: --openwrt-tag requires a value" >&2; exit 1; }
      OPENWRT_TAG="$2"; shift 2 ;;
    --tailscale-version)
      [ $# -ge 2 ] || { echo "ERROR: --tailscale-version requires a value" >&2; exit 1; }
      TS_VERSION="$2"; shift 2 ;;
    --jobs|-j)
      [ $# -ge 2 ] || { echo "ERROR: --jobs requires a number" >&2; exit 1; }
      JOBS="$2"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--target nor|nand] [--openwrt-tag v25.12.7] [--tailscale-version v1.106.6] [--jobs N]"
      exit 0 ;;
    *)
      echo "ERROR: Unknown option: $1" >&2; exit 1 ;;
  esac
done

case "$TARGET" in
  nor|nand) ;;
  *) echo "ERROR: --target must be 'nor' or 'nand' (got '$TARGET')" >&2; exit 1 ;;
esac

if ! [[ "$OPENWRT_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "ERROR: Invalid OpenWrt tag '${OPENWRT_TAG}'" >&2; exit 1
fi
if ! [[ "$TS_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "ERROR: Invalid Tailscale version '${TS_VERSION}'" >&2; exit 1
fi
if ! [[ "$JOBS" =~ ^[0-9]+$ ]] || [ "$JOBS" -lt 1 ]; then
  echo "ERROR: Invalid --jobs value '${JOBS}'" >&2; exit 1
fi

OUT_DIR="${REPO_ROOT}/out"
# One tree per release, so an old checkout can never be rebuilt under a new tag
BUILD_WORK="${OUT_DIR}/openwrt-work-${TARGET}-${OPENWRT_TAG}"
FW_OUT="${OUT_DIR}/firmware"
mkdir -p "$OUT_DIR" "$FW_OUT"

# 1. Ensure OpenWrt Docker builder image exists
if ! docker image inspect "$BUILDER_IMAGE" >/dev/null 2>&1; then
  echo "==> Building Docker image ${BUILDER_IMAGE}..."
  docker build \
    --build-arg "UID=$(id -u)" \
    --build-arg "GID=$(id -g)" \
    -t "$BUILDER_IMAGE" \
    "${REPO_ROOT}/docker"
fi

# 2. Build (or reuse) ultra-slim Tailscale binary
TS_BIN="${OUT_DIR}/tailscale.combined"
if [ ! -f "$TS_BIN" ] || ! "${SCRIPT_DIR}/build-tailscale-slim.sh" --check "$TS_BIN" "$TS_VERSION"; then
  echo "==> Building Tailscale ${TS_VERSION} (ultra-slim MIPS)..."
  "${SCRIPT_DIR}/build-tailscale-slim.sh" "$TS_VERSION" "$OUT_DIR"
else
  echo "==> Reusing existing ${TS_BIN} (${TS_VERSION})"
fi
"${SCRIPT_DIR}/build-tailscale-slim.sh" --check "$TS_BIN" "$TS_VERSION" || {
  echo "ERROR: ${TS_BIN} is not Tailscale ${TS_VERSION} with the wanted build tags" >&2; exit 1
}

# 3. Stage collision-free rootfs files/ overlay
STAGED_FILES="${OUT_DIR}/files"
echo "==> Staging rootfs overlay..."
"${SCRIPT_DIR}/stage-rootfs-files.sh" "$STAGED_FILES" --tailscale-bin "$TS_BIN"

# 4. Assemble target diffconfig
MERGED_CFG="${OUT_DIR}/diffconfig.${TARGET}.merged"
if [ -f "${REPO_ROOT}/config/diffconfig.common" ] && [ -f "${REPO_ROOT}/config/diffconfig.${TARGET}" ]; then
  cat "${REPO_ROOT}/config/diffconfig.common" "${REPO_ROOT}/config/diffconfig.${TARGET}" > "$MERGED_CFG"
elif [ "$TARGET" = "nor" ] && [ -f "${REPO_ROOT}/config/diffconfig" ]; then
  cp "${REPO_ROOT}/config/diffconfig" "$MERGED_CFG"
else
  echo "ERROR: Missing config/diffconfig.${TARGET} (and config/diffconfig.common)" >&2
  exit 1
fi

# 5. Build OpenWrt firmware inside container
mkdir -p "$BUILD_WORK"
echo "==> Building OpenWrt ${OPENWRT_TAG} for target '${TARGET}' with -j${JOBS}..."
docker run --rm \
  -v "${BUILD_WORK}:/build" \
  -v "${STAGED_FILES}:/in/files:ro" \
  -v "${REPO_ROOT}/package/ar300m-guard:/in/ar300m-guard:ro" \
  -v "${MERGED_CFG}:/in/diffconfig:ro" \
  -e "OPENWRT_TAG=${OPENWRT_TAG}" \
  -e "JOBS=${JOBS}" \
  "$BUILDER_IMAGE" bash -euo pipefail -c '
    if [ ! -d /build/openwrt/.git ]; then
      git clone --depth 1 --branch "${OPENWRT_TAG}" https://git.openwrt.org/openwrt/openwrt.git /build/openwrt
    fi
    cd /build/openwrt
    if [ "$(git describe --tags --exact-match 2>/dev/null)" != "${OPENWRT_TAG}" ]; then
      echo "ERROR: /build/openwrt is not checked out at ${OPENWRT_TAG}" >&2
      exit 1
    fi
    ./scripts/feeds update -a
    ./scripts/feeds install -a
    rm -rf files package/ar300m-guard
    cp -a /in/files files
    cp -a /in/ar300m-guard package/ar300m-guard
    cp /in/diffconfig .config
    make defconfig
    for sym in \
      CONFIG_PACKAGE_ucode-mod-socket=y \
      CONFIG_PACKAGE_ca-bundle=y \
      CONFIG_PACKAGE_ar300m-guard=y \
      CONFIG_PACKAGE_iputils-arping=y \
      CONFIG_PACKAGE_kmod-nft-bridge=y \
      CONFIG_PACKAGE_zram-swap=y \
      CONFIG_PACKAGE_luci-ssl=y; do
      if ! grep -qx "$sym" .config; then
        echo "ERROR: Required symbol dropped by make defconfig: $sym" >&2
        exit 1
      fi
    done
    if grep -qx "CONFIG_KERNEL_DEBUG_FS=y" .config; then
      echo "ERROR: CONFIG_KERNEL_DEBUG_FS=y remained enabled after make defconfig!" >&2
      exit 1
    fi
    if ! make -j"${JOBS}" > /build/build.log 2>&1; then
      echo "ERROR: Parallel build failed; re-running -j1 V=s (last 80 lines of build.log follow):" >&2
      tail -n 80 /build/build.log >&2
      make -j1 V=s
    fi
  '

# 6. Collect artifacts + SHA256SUMS
BIN_DIR="${BUILD_WORK}/openwrt/bin/targets/ath79/nand"
if [ ! -d "$BIN_DIR" ]; then
  echo "ERROR: Expected build output directory missing: $BIN_DIR" >&2
  exit 1
fi

cp -f "${BIN_DIR}"/*gl-ar300m-"${TARGET}"* "$FW_OUT/"
(cd "$FW_OUT" && sha256sum -- *gl-ar300m-"${TARGET}"*sysupgrade* > "SHA256SUMS.${TARGET}")

# 7. Enforce NOR flash size + overlay headroom gate
if [ "$TARGET" = "nor" ]; then
  SYSUPG="$(find "${FW_OUT}" -maxdepth 1 -type f -name '*gl-ar300m-nor*sysupgrade.bin' | sort | head -n 1)"
  SZ="$(wc -c < "$SYSUPG" | tr -d ' ')"
  HEADROOM=$((NOR_FW_LIMIT - SZ))
  echo "==> NOR sysupgrade image: ${SZ} bytes (headroom: ${HEADROOM} bytes)"
  if [ "$SZ" -gt "$NOR_FW_LIMIT" ]; then
    echo "ERROR: Image exceeds NOR firmware partition (${NOR_FW_LIMIT} bytes)!" >&2
    exit 1
  fi
  if [ "$HEADROOM" -lt "$NOR_MIN_HEADROOM" ]; then
    echo "WARNING: Overlay headroom (${HEADROOM} bytes) is below 2.5 MiB target (${NOR_MIN_HEADROOM} bytes)" >&2
  fi
fi

echo "OK: Build complete. Artifacts written to ${FW_OUT}/"
