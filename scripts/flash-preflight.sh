#!/bin/sh
# Read-only hardware & image pre-flight gate before flashing GL-AR300M (NOR or NAND).
# NEVER writes to or modifies the router.
# Usage: ./scripts/flash-preflight.sh <nor|nand> <firmware-file> [router-host]
set -eu

if [ $# -lt 2 ]; then
	echo "Usage: $0 <nor|nand> <firmware-file> [router-host]" >&2
	exit 1
fi

TARGET="$1"
FW_FILE="$2"
ROUTER_HOST="${3:-root@192.168.8.1}"
NOR_FW_LIMIT=16384000 # 0xfa0000 bytes (16,000 KiB)

case "$TARGET" in
	nor|nand) ;;
	*) echo "ERROR: Target must be 'nor' or 'nand' (got '$TARGET')" >&2; exit 1 ;;
esac

if [ ! -f "$FW_FILE" ]; then
	echo "ERROR: Firmware file not found: $FW_FILE" >&2
	exit 1
fi

FW_DIR="$(CDPATH='' cd -- "$(dirname -- "$FW_FILE")" && pwd)"
FW_BASE="$(basename -- "$FW_FILE")"
FW_SIZE="$(wc -c < "$FW_FILE" | tr -d ' ')"

echo "==> Checking local firmware: ${FW_FILE} (${FW_SIZE} bytes)"

# 1. Verify SHA256SUMS if present next to the firmware image
SUM_OK=0
for sumfile in "${FW_DIR}/SHA256SUMS.${TARGET}" "${FW_DIR}/SHA256SUMS"; do
	if [ -f "$sumfile" ] && grep -q -- " ${FW_BASE}$" "$sumfile"; then
		echo "==> Verifying checksum against $(basename "$sumfile")..."
		(cd "$FW_DIR" && grep -- " ${FW_BASE}$" "$sumfile" | sha256sum -c -)
		SUM_OK=1
		break
	fi
done
[ "$SUM_OK" = "1" ] || echo "WARNING: no SHA256SUMS entry for ${FW_BASE}; image integrity NOT verified" >&2

# 2. Enforce NOR partition size limit & display estimated overlay headroom
if [ "$TARGET" = "nor" ]; then
	if [ "$FW_SIZE" -gt "$NOR_FW_LIMIT" ]; then
		echo "BLOCKED: NOR image (${FW_SIZE} B) exceeds firmware partition (${NOR_FW_LIMIT} B)!" >&2
		exit 1
	fi
	REM=$((NOR_FW_LIMIT - FW_SIZE))
	REM_MIB="$(awk -v b="$REM" 'BEGIN{printf "%.2f", b/1048576}')"
	echo "==> NOR size OK: ${REM} bytes (~${REM_MIB} MiB) raw /overlay remaining (subtract ~0.31 MiB JFFS2 GC)"
fi

# 3. Read-only SSH hardware probe
echo "==> Running read-only SSH probe against ${ROUTER_HOST}..."
SSH_OPTS="${FLASH_SSH_OPTS:--o ConnectTimeout=5}"
if [ "${FLASH_SSH_BATCH:-0}" = "1" ] && ! printf '%s' "$SSH_OPTS" | grep -q 'BatchMode='; then
	SSH_OPTS="${SSH_OPTS} -o BatchMode=yes"
fi
case "$SSH_OPTS" in
	*StrictHostKeyChecking=no*|*StrictHostKeyChecking=off*|*"StrictHostKeyChecking no"*|*"StrictHostKeyChecking off"*)
		echo "BLOCKED: FLASH_SSH_OPTS must not disable StrictHostKeyChecking!" >&2
		exit 1
		;;
esac
# shellcheck disable=SC2086
PROBE="$(ssh $SSH_OPTS "$ROUTER_HOST" '
	echo "===BOARD==="
	cat /tmp/sysinfo/board_name 2>/dev/null || echo "unknown"
	echo "===MTD==="
	cat /proc/mtd 2>/dev/null || echo "none"
	echo "===BOOT_DEV==="
	fw_printenv -n boot_dev 2>/dev/null || echo "unset"
')"

BOARD="$(printf '%s\n' "$PROBE" | awk '/^===BOARD===$/{f=1;next} /^===/{f=0} f')"
MTD="$(printf '%s\n' "$PROBE" | awk '/^===MTD===$/{f=1;next} /^===/{f=0} f')"
BOOT_DEV="$(printf '%s\n' "$PROBE" | awk '/^===BOOT_DEV===$/{f=1;next} /^===/{f=0} f')"

echo "    board_name : ${BOARD}"
echo "    boot_dev   : ${BOOT_DEV}"
printf '%s\n' "$MTD" | sed 's/^/    mtd        : /'

case "$BOARD" in
	glinet,gl-ar300m-nor|glinet,gl-ar300m-nand|glinet,gl-ar300m) ;;
	*)
		echo "BLOCKED: Unexpected board_name '${BOARD}' (expected GL-AR300M)!" >&2
		exit 1
		;;
esac

# 4. Hard safety gates for NAND (prevents glinet.sh bootcount=0 hazard on NOR-only units)
if [ "$TARGET" = "nand" ]; then
	if ! printf '%s\n' "$MTD" | grep -q '"nand_kernel"' || ! printf '%s\n' "$MTD" | grep -q '"nand_ubi"'; then
		echo "BLOCKED: Router does NOT expose nand_kernel/nand_ubi in /proc/mtd (NOR-only GL-AR300M16)." >&2
		echo "         Flashing NAND would abort after glinet.sh flips bootcount=0." >&2
		exit 1
	fi
	if [ "$BOOT_DEV" = "on" ]; then
		echo "BLOCKED: U-Boot boot_dev=on — physical slide switch controls NOR/NAND boot and conflicts with Field Mode BTN_0/BTN_1." >&2
		exit 1
	fi
	echo "OK: Dual-flash NAND hardware confirmed and boot_dev != on. Safe to proceed with NAND sysupgrade."
else
	if ! printf '%s\n' "$MTD" | grep -q '"firmware"'; then
		echo "BLOCKED: Router /proc/mtd does not contain 'firmware' partition!" >&2
		exit 1
	fi
	echo "OK: NOR hardware & image size checks passed. Safe to proceed with NOR sysupgrade."
fi
