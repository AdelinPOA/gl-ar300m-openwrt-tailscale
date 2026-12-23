#!/bin/sh
# POA-WRT Smart Auto-Mode Detection & Safe Switching Engine
# Safely classifies eth1 (WAN/OT):
#   1. no_cable          -> travel (optional auto-revert when unplugged)
#   2. wan_dhcp          -> travel (DHCP server responded; zero rogue DHCP)
#   3. krones_line       -> matching saved krones_line profile (RFC 5227 arping -D)
#   4. krones_machine    -> krones_machine (PROFINET PLC .2 / HMI .250 replied)
#   5. unknown_ot_silent -> advisory ONLY (suggests krones_l2; NEVER auto-applies!)

STATE_FILE="/tmp/poa_smart_state.json"
LOCK_FILE="/var/lock/poa-smart.lock"
LOCK_DIR="/tmp/poa-smart.lock"
MANUAL_FLAG="/tmp/poa_manual_override"
USE_LOCKDIR=0
DHCP_OUT=""

cleanup() {
	[ -n "$DHCP_OUT" ] && rm -f "$DHCP_OUT" "${DHCP_OUT}.tmp."*
	[ "$USE_LOCKDIR" = "1" ] && rm -rf "$LOCK_DIR"
}
trap cleanup EXIT

# Acquire mutual-exclusion lock (prefer flock; BusyBox-safe PID-dir fallback)
if command -v flock >/dev/null 2>&1; then
	mkdir -p /var/lock
	exec 9>"$LOCK_FILE"
	flock -n 9 || exit 0
else
	USE_LOCKDIR=1
	if ! mkdir "$LOCK_DIR" 2>/dev/null; then
		old_pid="$(cat "$LOCK_DIR/pid" 2>/dev/null || echo "")"
		if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
			exit 0
		fi
		rm -rf "$LOCK_DIR"
		mkdir "$LOCK_DIR" 2>/dev/null || exit 0
	fi
	printf '%s\n' "$$" > "$LOCK_DIR/pid"
fi

valid_ipv4() {
	printf '%s' "$1" | awk -F. '
		NF != 4 { exit 1 }
		{
			for (i = 1; i <= 4; i++) {
				if ($i !~ /^[0-9]+$/ || length($i) > 3 || $i + 0 < 0 || $i + 0 > 255) exit 1
			}
			if ($1 + 0 == 0 && $2 + 0 == 0 && $3 + 0 == 0 && $4 + 0 == 0) exit 1
			if ($1 + 0 == 255 && $2 + 0 == 255 && $3 + 0 == 255 && $4 + 0 == 255) exit 1
		}
		END { if (NR != 1) exit 1 }
	'
}

arp_alive() {
	ip_t="$1"
	valid_ipv4 "$ip_t" || return 1
	command -v arping >/dev/null 2>&1 || return 1
	out=$(arping -D -I eth1 -c 1 -w 1 -- "$ip_t" 2>&1 || true)
	printf '%s' "$out" | grep -qiE "Unicast reply|Received [1-9]"
}

# Echoes a free IP and returns 0, or returns 1 if every candidate is busy
find_free_ip() {
	pfx="$1"
	pref="$2"
	if [ -n "$pref" ] && valid_ipv4 "$pref" && ! arp_alive "$pref"; then
		printf '%s' "$pref"
		return 0
	fi
	for h in 240 241 245 249 235; do
		cand="${pfx}.${h}"
		if valid_ipv4 "$cand" && ! arp_alive "$cand"; then
			printf '%s' "$cand"
			return 0
		fi
	done
	return 1
}

write_state() {
	# Args passed via env vars to guarantee 100% valid JSON encoding via ucode
	export SM_TS="$(date +%s)"
	export SM_CARRIER="$1"
	export SM_TYPE="$2"
	export SM_REC="$3"
	export SM_PROF="$4"
	export SM_CONF="$5"
	export SM_EVID="$6"
	export SM_ACT="$7"
	export SM_IP="$8"
	export SM_MASK="$9"
	shift 9
	export SM_GW="$1"
	export SM_ROUTES="$2"
	export SM_CURMODE="$3"
	ucode -e '
		import { readfile, writefile, rename } from "fs";
		let hist = [];
		try {
			const prev = json(readfile("/tmp/poa_smart_state.json") || "{}");
			if (type(prev.history) == "array") hist = prev.history;
		} catch (e) {}
		const ev = {
			ts: int(getenv("SM_TS")),
			type: getenv("SM_TYPE"),
			recommended: getenv("SM_REC"),
			action: getenv("SM_ACT"),
			evidence: getenv("SM_EVID")
		};
		if (!length(hist) || hist[0].type != ev.type || hist[0].action != ev.action || (ev.ts - hist[0].ts) > 60) {
			hist = [ev, ...hist];
			if (length(hist) > 8) hist = slice(hist, 0, 8);
		}
		const obj = {
			timestamp: ev.ts,
			eth1_carrier: int(getenv("SM_CARRIER")),
			current_mode: getenv("SM_CURMODE"),
			detected_type: ev.type,
			recommended_mode: ev.recommended,
			matched_profile: getenv("SM_PROF"),
			confidence: getenv("SM_CONF"),
			evidence: ev.evidence,
			action_taken: ev.action,
			suggested_ip: getenv("SM_IP"),
			suggested_mask: getenv("SM_MASK"),
			suggested_gw: getenv("SM_GW"),
			suggested_routes: getenv("SM_ROUTES"),
			history: hist
		};
		writefile("/tmp/.poa_smart_state.tmp", sprintf("%J\n", obj));
		rename("/tmp/.poa_smart_state.tmp", "/tmp/poa_smart_state.json");
	'
}

ACTION="${1:-detect}"
MODE_FLAG="${2:-}"

POLICY=$(uci -q get poaui.smart.policy || echo "auto")
REVERT=$(uci -q get poaui.smart.revert_unplug || echo "1")
DO_APPLY=0
if [ "$MODE_FLAG" = "--apply" ]; then
	DO_APPLY=1
elif [ "$MODE_FLAG" = "--suggest" ]; then
	DO_APPLY=0
elif [ "$POLICY" = "auto" ]; then
	DO_APPLY=1
fi

CUR_MODE=$(uci -q get fieldmode.global.mode || echo "travel")
CUR_GW=$(uci -q get fieldmode.global.ot_gateway || echo "")

# Do not override a manual slide-switch selection into L2 Bridge
if [ "$CUR_MODE" = "krones_l2" ] && [ -f "$MANUAL_FLAG" ] && [ "$MODE_FLAG" != "--apply" ]; then
	DO_APPLY=0
fi

if [ "$CUR_MODE" != "krones_l2" ]; then
	ip link set eth1 up 2>/dev/null || true
fi
CARRIER=$(cat /sys/class/net/eth1/carrier 2>/dev/null || echo 0)

# 1. No Ethernet cable on eth1
if [ "$CARRIER" != "1" ]; then
	ACT="Already in Travel Mode"
	if [ "$DO_APPLY" = "1" ] && [ "$REVERT" = "1" ] && [ "$CUR_MODE" != "travel" ]; then
		if [ -f "$MANUAL_FLAG" ] && [ "$MODE_FLAG" != "--apply" ]; then
			ACT="Kept manual mode ($CUR_MODE); no cable on eth1"
		else
			logger -t poa-smart "eth1 unplugged — auto-reverting to Travel Mode"
			fm_out="$(/usr/sbin/field-mode.sh switch_travel 2>&1 9>&-)"
			fm_rc=$?
			if [ "$fm_rc" -eq 0 ]; then
				CUR_MODE="travel"
				ACT="Auto-switched to Travel Mode (cable unplugged)"
			else
				logger -t poa-smart "Auto-revert failed: $fm_out"
				ACT="Auto-revert failed: $fm_out"
			fi
		fi
	elif [ "$CUR_MODE" != "travel" ]; then
		ACT="Suggested Travel Mode (no cable)"
	fi
	write_state "0" "no_cable" "travel" "" "high" "No Ethernet cable on eth1 (Wi-Fi Repeater / Travel Ready)" "$ACT" "" "" "" "" "$CUR_MODE"
	exit 0
fi

# Never run DHCP probe on eth1 while it is bridged to br-lan in L2 mode
if [ "$CUR_MODE" = "krones_l2" ]; then
	write_state "1" "unknown_ot_silent" "krones_l2" "" "advisory" "eth1 is currently bridged to br-lan (L2 PROFINET mode); active probes skipped." "Keeping L2 Bridge" "" "" "" "" "$CUR_MODE"
	exit 0
fi

# 2. Check for DHCP server on eth1 (non-disruptive read-only JSON probe)
ETH1_IP=$(ip -4 addr show eth1 2>/dev/null | awk '/inet /{print $2; exit}')
if [ "$CUR_MODE" = "travel" ] && [ -n "$ETH1_IP" ]; then
	write_state "1" "wan_dhcp" "travel" "" "high" "Active DHCP WAN lease on eth1 ($ETH1_IP)" "Already in Travel Mode" "" "" "" "" "$CUR_MODE"
	exit 0
fi

DHCP_OUT="$(mktemp /tmp/.poa_smart_dhcp.XXXXXX)"
POA_SMART_DHCP_OUT="$DHCP_OUT" udhcpc -i eth1 -n -q -t 2 -T 1 -s /usr/sbin/smart-dhcp-probe.sh >/dev/null 2>&1 9>&- || true
if [ -s "$DHCP_OUT" ]; then
	DHCP_IP="$(jsonfilter -i "$DHCP_OUT" -e '@.ip' 2>/dev/null || echo "")"
	DHCP_ROUTER="$(jsonfilter -i "$DHCP_OUT" -e '@.router' 2>/dev/null || echo "")"
	if [ -n "$DHCP_IP" ] && valid_ipv4 "$DHCP_IP"; then
		if [ -n "$DHCP_ROUTER" ] && ! valid_ipv4 "$DHCP_ROUTER"; then
			DHCP_ROUTER=""
		fi
		EVID="DHCP server responded on eth1 (Offer: $DHCP_IP${DHCP_ROUTER:+, GW: $DHCP_ROUTER})"
		ACT="Already in Travel Mode"
		if [ "$DO_APPLY" = "1" ] && [ "$CUR_MODE" != "travel" ]; then
			logger -t poa-smart "$EVID — auto-switching to Travel Mode"
			fm_out="$(/usr/sbin/field-mode.sh switch_travel 2>&1 9>&-)"
			fm_rc=$?
			if [ "$fm_rc" -eq 0 ]; then
				CUR_MODE="travel"
				ACT="Auto-switched to Travel Mode (DHCP WAN)"
			else
				logger -t poa-smart "Auto-switch to Travel failed: $fm_out"
				ACT="Auto-switch failed: $fm_out"
			fi
		elif [ "$CUR_MODE" != "travel" ]; then
			ACT="Suggested Travel Mode"
		fi
		write_state "1" "wan_dhcp" "travel" "" "high" "$EVID" "$ACT" "" "" "" "" "$CUR_MODE"
		exit 0
	fi
fi

# 3A. No DHCP -> Check saved Krones Line profiles via RFC 5227 arping -D (zero-IP!)
for sec in $(uci show fieldmode 2>/dev/null | awk -F'[.=]' '/=profile$/{print $2}'); do
	pmode=$(uci -q get "fieldmode.${sec}.mode" || echo "")
	[ "$pmode" = "krones_line" ] || continue
	pgw=$(uci -q get "fieldmode.${sec}.ot_gateway" || echo "")
	[ -n "$pgw" ] && valid_ipv4 "$pgw" || continue
	if arp_alive "$pgw"; then
		pname=$(uci -q get "fieldmode.${sec}.name" || echo "$sec")
		pip=$(uci -q get "fieldmode.${sec}.ot_ip" || echo "")
		pmask=$(uci -q get "fieldmode.${sec}.ot_netmask" || echo "255.255.255.0")
		proutes=$(uci -q get "fieldmode.${sec}.ot_routes" || echo "")
		pfx=$(printf '%s' "$pgw" | awk -F. '{print $1"."$2"."$3}')
		if ! free_ip="$(find_free_ip "$pfx" "$pip")"; then
			EVID="No DHCP; Krones Line GW $pgw responded (Profile: $pname), but all candidate technician IPs are in use!"
			write_state "1" "krones_line" "krones_line" "$pname" "advisory" "$EVID" "Conflict: choose a free IP manually" "" "$pmask" "$pgw" "$proutes" "$CUR_MODE"
			exit 0
		fi
		EVID="No DHCP; Krones Line GW $pgw responded (Profile: $pname). Free IP: $free_ip"
		ACT="Already in matching Krones Line profile"
		if [ "$DO_APPLY" = "1" ] && { [ "$CUR_MODE" != "krones_line" ] || [ "$CUR_GW" != "$pgw" ]; }; then
			logger -t poa-smart "$EVID — auto-switching to Krones Line ($pname)"
			fm_out="$(/usr/sbin/field-mode.sh apply krones_line "$free_ip" "$pmask" "$pgw" "$proutes" "1" 2>&1 9>&-)"
			fm_rc=$?
			if [ "$fm_rc" -eq 0 ]; then
				CUR_MODE="krones_line"
				ACT="Auto-switched to Krones Line ($pname)"
			else
				logger -t poa-smart "Auto-switch to Krones Line failed: $fm_out"
				ACT="Auto-switch failed: $fm_out"
			fi
		elif [ "$CUR_MODE" != "krones_line" ] || [ "$CUR_GW" != "$pgw" ]; then
			ACT="Suggested Krones Line ($pname)"
		fi
		write_state "1" "krones_line" "krones_line" "$pname" "high" "$EVID" "$ACT" "$free_ip" "$pmask" "$pgw" "$proutes" "$CUR_MODE"
		exit 0
	fi
done

# 3B. No DHCP -> Check standard Krones Machine PROFINET (192.168.0.2 PLC / .250 HMI)
HITS=""
arp_alive "192.168.0.2" && HITS="PLC 192.168.0.2"
if arp_alive "192.168.0.250"; then
	[ -n "$HITS" ] && HITS="$HITS + HMI 192.168.0.250" || HITS="HMI 192.168.0.250"
fi
if [ -n "$HITS" ]; then
	if ! free_ip="$(find_free_ip "192.168.0" "192.168.0.240")"; then
		EVID="No DHCP; PROFINET machine detected ($HITS), but all candidate technician IPs (.240/.241/.245/.249/.235) are in use!"
		write_state "1" "krones_machine" "krones_machine" "Krones Machine PROFINET" "advisory" "$EVID" "Conflict: choose a free IP manually" "" "255.255.255.0" "" "" "$CUR_MODE"
		exit 0
	fi
	EVID="No DHCP; PROFINET machine detected ($HITS). Free technician IP: $free_ip"
	ACT="Already in Krones Machine Mode"
	if [ "$DO_APPLY" = "1" ] && [ "$CUR_MODE" != "krones_machine" ]; then
		logger -t poa-smart "$EVID — auto-switching to Krones Machine"
		fm_out="$(/usr/sbin/field-mode.sh apply krones_machine "$free_ip" "255.255.255.0" "" "" "1" 2>&1 9>&-)"
		fm_rc=$?
		if [ "$fm_rc" -eq 0 ]; then
			CUR_MODE="krones_machine"
			ACT="Auto-switched to Krones Machine ($free_ip)"
		else
			logger -t poa-smart "Auto-switch to Krones Machine failed: $fm_out"
			ACT="Auto-switch failed: $fm_out"
		fi
	elif [ "$CUR_MODE" != "krones_machine" ]; then
		ACT="Suggested Krones Machine ($free_ip)"
	fi
	write_state "1" "krones_machine" "krones_machine" "Krones Machine PROFINET" "high" "$EVID" "$ACT" "$free_ip" "255.255.255.0" "" "" "$CUR_MODE"
	exit 0
fi

# 3C. Unknown / Silent OT Switch (HARD SAFETY: NEVER auto-apply L2 Bridge!)
EVID="Ethernet link UP on eth1, no DHCP and no known .2/.250 PLC/HMI or saved Line GW responded. Likely silent PROFINET / unconfigured device — L2 Bridge recommended manually (never auto-applied to prevent DHCP lockout)."
write_state "1" "unknown_ot_silent" "krones_l2" "" "advisory" "$EVID" "Advisory only (manual approval required)" "192.168.0.240" "255.255.255.0" "" "" "$CUR_MODE"
exit 0
