#!/bin/sh
# POA-WRT Smart Auto-Mode Detection & Safe Switching Engine
# Safely classifies eth1 (WAN/OT):
#   1. no_cable          -> travel (optional auto-revert when unplugged)
#   2. wan_dhcp          -> travel (DHCP server responded; advisory only if it belongs to a saved line)
#      Travel reads the address netifd got. In the line modes a DHCP request goes out only when a
#      person asked for the check (--manual), never on its own after a restart or a replugged cable.
#   3. krones_line       -> matching saved krones_line profile (RFC 5227 arping -D)
#   4. krones_machine    -> krones_machine (PROFINET PLC .2 / HMI .250 replied)
#   5. unknown_ot_silent -> advisory ONLY (suggests krones_l2; NEVER auto-applies!)
# Coordinates with ar300m-guard via shared Tier-1 control lock and poa.guard ubus IPC.

# shellcheck source=/usr/lib/poa/control.sh
. "${POA_CONTROL_LIB:-/usr/lib/poa/control.sh}"

DHCP_OUT=""
MODE_FLAG=""
LOCK_WAIT=0
MANUAL=0
[ "${1:-}" = "detect" ] && shift || true
for arg in "$@"; do
	case "$arg" in
		--apply|--suggest) MODE_FLAG="$arg" ;;
		--wait) LOCK_WAIT=15 ;;
		--manual) MANUAL=1 ;;
	esac
done

# shellcheck disable=SC2329
cleanup() {
	[ -n "$DHCP_OUT" ] && rm -f "$DHCP_OUT" "${DHCP_OUT}.tmp."*
	poa_lock_release || true
}
trap cleanup EXIT
# field-mode.sh ends a detection when a person switches the mode
trap 'exit 143' TERM

# Acquire shared Tier-1 control-plane lock (non-blocking by default; --wait waits up to 15s)
if ! poa_lock_acquire "$LOCK_WAIT"; then
	exit 0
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

valid_netmask() {
	printf '%s' "$1" | awk -F. '
		NF != 4 { exit 1 }
		{
			val = 0
			for (i = 1; i <= 4; i++) {
				if ($i !~ /^[0-9]+$/ || length($i) > 3 || $i + 0 < 0 || $i + 0 > 255) exit 1
				val = val * 256 + ($i + 0)
			}
			seen_zero = 0
			ones = 0
			for (b = 31; b >= 0; b--) {
				pow2 = 2 ^ b
				bit = int(val / pow2) % 2
				if (bit == 1) {
					if (seen_zero) exit 1
					ones++
				} else {
					seen_zero = 1
				}
			}
			if (ones < 1 || ones > 30) exit 1
		}
		END { if (NR != 1) exit 1 }
	'
}

valid_host_in_subnet() {
	awk -v ip="$1" -v m="$2" '
		function to_int(s,   a, n, v, i) {
			n = split(s, a, ".")
			if (n != 4) return -1
			v = 0
			for (i = 1; i <= 4; i++) v = v * 256 + (a[i] + 0)
			return v
		}
		function prefix_len(ms,   v, b, pow2, bit, ones) {
			v = to_int(ms)
			ones = 0
			for (b = 31; b >= 0; b--) {
				pow2 = 2 ^ b
				bit = int(v / pow2) % 2
				if (bit == 1) ones++
				else break
			}
			return ones
		}
		BEGIN {
			a = to_int(ip)
			p = prefix_len(m)
			if (a < 0 || p < 1 || p > 30) exit 1
			block = 2 ^ (32 - p)
			host = a - int(a / block) * block
			if (host > 0 && host < block - 1) exit 0
			exit 1
		}
	'
}

same_subnet() {
	awk -v ip1="$1" -v ip2="$2" -v m="$3" '
		function to_int(s,   a, n, v, i) {
			n = split(s, a, ".")
			if (n != 4) return -1
			v = 0
			for (i = 1; i <= 4; i++) v = v * 256 + (a[i] + 0)
			return v
		}
		function prefix_len(ms,   v, b, pow2, bit, ones) {
			v = to_int(ms)
			ones = 0
			for (b = 31; b >= 0; b--) {
				pow2 = 2 ^ b
				bit = int(v / pow2) % 2
				if (bit == 1) ones++
				else break
			}
			return ones
		}
		BEGIN {
			a1 = to_int(ip1); a2 = to_int(ip2)
			p = prefix_len(m)
			if (a1 < 0 || a2 < 0 || p < 1 || p > 30) exit 1
			block = 2 ^ (32 - p)
			if (int(a1 / block) == int(a2 / block)) exit 0
			exit 1
		}
	'
}

arp_alive() {
	ip_t="$1"
	valid_ipv4 "$ip_t" || return 1
	command -v arping >/dev/null 2>&1 || return 1
	out=""
	rc=0
	out=$(poa_run_nolock arping -D -I eth1 -c 1 -w 1 -- "$ip_t" 2>&1) || rc=$?
	[ "$rc" -eq 1 ] && return 0
	printf '%s' "$out" | grep -qiE "Unicast reply|Broadcast reply|Broadcast request|Received [1-9]"
}

# True only when the probe itself worked and nobody answered (arping errors are not "free").
arp_free() {
	local _out="" _rc=0
	valid_ipv4 "$1" || return 1
	_out=$(poa_run_nolock arping -D -I eth1 -c 1 -w 1 -- "$1" 2>&1) || _rc=$?
	[ "$_rc" -eq 0 ] || return 1
	! printf '%s' "$_out" | grep -qiE "Unicast reply|Broadcast reply|Broadcast request|Received [1-9]"
}

# Prints the saved Krones Line profile whose subnet contains a DHCP address ($1).
line_profile_for_ip() {
	local _sec="" _gw="" _mask=""
	for _sec in $(uci show fieldmode 2>/dev/null | awk -F'[.=]' '/^fieldmode\.[^.=]+=profile$/{print $2}'); do
		[ "$(uci -q get "fieldmode.${_sec}.mode" || echo "")" = "krones_line" ] || continue
		_gw=$(uci -q get "fieldmode.${_sec}.ot_gateway" || echo "")
		_mask=$(uci -q get "fieldmode.${_sec}.ot_netmask" || echo "255.255.255.0")
		valid_ipv4 "$_gw" || continue
		valid_netmask "$_mask" || continue
		if same_subnet "$1" "$_gw" "$_mask"; then
			printf '%s' "$_sec"
			return 0
		fi
	done
	return 1
}

# A plant network can run its own DHCP server. If the lease belongs to a saved line,
# only advise: switching either way without the technician could be wrong.
report_dhcp_on_line() {
	local _sec="$1" _ip="$2" _name="" _act=""
	_name=$(uci -q get "fieldmode.${_sec}.name" || echo "$_sec")
	if [ "$CUR_MODE" = "krones_line" ]; then
		_act="Keeping Krones Line"
	else
		_act="Select profile $_name manually"
	fi
	write_state "1" "krones_line" "krones_line" "$_name" "advisory" \
		"DHCP on eth1 ($_ip) is inside saved line $_name: plant network, not an internet uplink" "$_act" \
		"$(uci -q get "fieldmode.${_sec}.ot_ip" || echo "")" \
		"$(uci -q get "fieldmode.${_sec}.ot_netmask" || echo "255.255.255.0")" \
		"$(uci -q get "fieldmode.${_sec}.ot_gateway" || echo "")" \
		"$(uci -q get "fieldmode.${_sec}.ot_routes" || echo "")" "$CUR_MODE"
}

# Echoes a free technician IP and returns 0, or returns 1 if every candidate is busy.
# Strict NDC mode: when $4 (tech_ips) is non-empty, ONLY IPs listed in tech_ips are ever tried.
find_free_tech_ip() {
	local _mask="$1"
	local _gw="$2"
	local _pref="$3"
	local _tech_ips="$4"
	local _cand="" _anchor="" _pfx="" _h="" _ordered="" _seen=" "

	valid_netmask "$_mask" || _mask="255.255.255.0"

	if [ -n "$_tech_ips" ]; then
		if [ -n "$_pref" ]; then
			case " ${_tech_ips} " in
				*" ${_pref} "*)
					_ordered="$_pref"
					_seen=" ${_pref} "
					;;
			esac
		fi
		for _cand in $_tech_ips; do
			case "$_seen" in
				*" ${_cand} "*) continue ;;
			esac
			_seen="${_seen}${_cand} "
			_ordered="${_ordered}${_ordered:+ }${_cand}"
		done
		for _cand in $_ordered; do
			valid_ipv4 "$_cand" || continue
			valid_host_in_subnet "$_cand" "$_mask" || continue
			if valid_ipv4 "$_gw"; then
				[ "$_cand" = "$_gw" ] && continue
				same_subnet "$_cand" "$_gw" "$_mask" || continue
			fi
			if arp_free "$_cand"; then
				printf '%s' "$_cand"
				return 0
			fi
		done
		return 1
	fi

	# Legacy manual profile mode (no NDC tech_ips list)
	_anchor="$_gw"
	valid_ipv4 "$_anchor" || _anchor="$_pref"
	if [ -n "$_pref" ] && valid_ipv4 "$_pref" && valid_host_in_subnet "$_pref" "$_mask"; then
		if ! valid_ipv4 "$_gw" || { [ "$_pref" != "$_gw" ] && same_subnet "$_pref" "$_gw" "$_mask"; }; then
			if arp_free "$_pref"; then
				printf '%s' "$_pref"
				return 0
			fi
		fi
	fi
	valid_ipv4 "$_anchor" || return 1
	_pfx=$(printf '%s' "$_anchor" | awk -F. '{print $1"."$2"."$3}')
	for _h in 240 241 245 249 235; do
		_cand="${_pfx}.${_h}"
		valid_ipv4 "$_cand" || continue
		valid_host_in_subnet "$_cand" "$_mask" || continue
		same_subnet "$_cand" "$_anchor" "$_mask" || continue
		if valid_ipv4 "$_gw" && [ "$_cand" = "$_gw" ]; then
			continue
		fi
		if arp_free "$_cand"; then
			printf '%s' "$_cand"
			return 0
		fi
	done
	return 1
}

write_state() {
	# Args passed via env vars -> reported natively to poa.guard (with atomic file fallback)
	SM_TS="$(date +%s)"
	export SM_TS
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
	poa_guard_report_smart || true
}

FIELDMODE_BIN="${POA_FIELDMODE_BIN:-/usr/sbin/field-mode.sh}"
CARRIER_FILE="${POA_CARRIER_FILE:-/sys/class/net/eth1/carrier}"

POLICY=$(uci -q get poaui.smart.policy || echo "suggest")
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
MANUAL_OVR="$(poa_state_get_manual_override)"

# Respect manual slide-switch / UI OT override across ALL detection branches
if [ "$MANUAL_OVR" = "1" ] && [ "$MODE_FLAG" != "--apply" ]; then
	DO_APPLY=0
fi

if [ "$CUR_MODE" != "krones_l2" ]; then
	ip link set eth1 up 2>/dev/null || true
fi
CARRIER=$(cat "$CARRIER_FILE" 2>/dev/null || echo 0)

# 1. No Ethernet cable on eth1
if [ "$CARRIER" != "1" ]; then
	ACT="Already in Travel Mode"
	if [ "$DO_APPLY" = "1" ] && [ "$REVERT" = "1" ] && [ "$CUR_MODE" != "travel" ]; then
		logger -t poa-smart "eth1 unplugged — auto-reverting to Travel Mode"
		fm_out="$(POA_SOURCE=smart POA_MANUAL_OVERRIDE=0 "$FIELDMODE_BIN" switch_travel 2>&1)"
		fm_rc=$?
		if [ "$fm_rc" -eq 0 ]; then
			CUR_MODE="travel"
			ACT="Auto-switched to Travel Mode (cable unplugged)"
		else
			logger -t poa-smart "Auto-revert failed: $fm_out"
			ACT="Auto-revert failed: $fm_out"
		fi
	elif [ "$MANUAL_OVR" = "1" ] && [ "$CUR_MODE" != "travel" ]; then
		ACT="Kept manual mode ($CUR_MODE); no cable on eth1"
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

# 2. Is there a DHCP server on eth1?
wan_ip() {
	poa_run_nolock ubus -t 2 call network.interface.wan status 2>/dev/null |
		jsonfilter -e '@["ipv4-address"][0].address' 2>/dev/null
}

DHCP_NOTE="No DHCP"
if [ "$CUR_MODE" = "travel" ]; then
	# netifd is already asking on this port; a second client would compete with it
	WAN_IP="$(wan_ip)"
	waited=0
	while [ -z "$WAN_IP" ] && [ "$waited" -lt "${POA_SMART_WAN_WAIT:-6}" ]; do
		sleep 1
		waited=$((waited + 1))
		WAN_IP="$(wan_ip)"
	done
	if [ -n "$WAN_IP" ]; then
		if line_sec="$(line_profile_for_ip "$WAN_IP")"; then
			report_dhcp_on_line "$line_sec" "$WAN_IP"
			exit 0
		fi
		write_state "1" "wan_dhcp" "travel" "" "high" "Active DHCP WAN lease on eth1 ($WAN_IP)" "Already in Travel Mode" "" "" "" "" "$CUR_MODE"
		exit 0
	fi
elif [ "$MANUAL" = "1" ]; then
	DHCP_OUT="$(mktemp /tmp/.poa_smart_dhcp.XXXXXX)"
	POA_SMART_DHCP_OUT="$DHCP_OUT" poa_run_nolock udhcpc -i eth1 -n -q -R -t 2 -T 1 -s /usr/sbin/smart-dhcp-probe.sh >/dev/null 2>&1 || true
else
	DHCP_NOTE="DHCP is not checked automatically in line modes"
fi
if [ -n "$DHCP_OUT" ] && [ -s "$DHCP_OUT" ]; then
	if command -v jsonfilter >/dev/null 2>&1; then
		DHCP_IP="$(jsonfilter -i "$DHCP_OUT" -e '@.ip' 2>/dev/null || echo "")"
		DHCP_ROUTER="$(jsonfilter -i "$DHCP_OUT" -e '@.router' 2>/dev/null || echo "")"
	else
		DHCP_IP="$(_poa_read_file_str "$DHCP_OUT" "ip" "")"
		DHCP_ROUTER="$(_poa_read_file_str "$DHCP_OUT" "router" "")"
	fi
	if [ -n "$DHCP_IP" ] && valid_ipv4 "$DHCP_IP"; then
		if [ -n "$DHCP_ROUTER" ] && ! valid_ipv4 "$DHCP_ROUTER"; then
			DHCP_ROUTER=""
		fi
		if line_sec="$(line_profile_for_ip "$DHCP_IP")"; then
			report_dhcp_on_line "$line_sec" "$DHCP_IP"
			exit 0
		fi
		EVID="DHCP server responded on eth1 (Offer: $DHCP_IP${DHCP_ROUTER:+, GW: $DHCP_ROUTER})"
		if [ "$DO_APPLY" = "1" ]; then
			logger -t poa-smart "$EVID — auto-switching to Travel Mode"
			fm_out="$(POA_SOURCE=smart POA_MANUAL_OVERRIDE=0 "$FIELDMODE_BIN" switch_travel 2>&1)"
			fm_rc=$?
			if [ "$fm_rc" -eq 0 ]; then
				CUR_MODE="travel"
				ACT="Auto-switched to Travel Mode (DHCP WAN)"
			else
				logger -t poa-smart "Auto-switch to Travel failed: $fm_out"
				ACT="Auto-switch failed: $fm_out"
			fi
		elif [ "$MANUAL_OVR" = "1" ]; then
			ACT="Kept manual mode ($CUR_MODE); suggested Travel Mode"
		else
			ACT="Suggested Travel Mode"
		fi
		write_state "1" "wan_dhcp" "travel" "" "high" "$EVID" "$ACT" "" "" "" "" "$CUR_MODE"
		exit 0
	fi
fi

# 3A. Check saved Krones Line profiles via RFC 5227 arping -D (zero-IP!)
MATCHED_PROFS=""
MATCHED_COUNT=0
FIRST_HIT=""
for sec in $(uci show fieldmode 2>/dev/null | awk -F'[.=]' '/^fieldmode\.[^.=]+=profile$/{print $2}'); do
	pmode=$(uci -q get "fieldmode.${sec}.mode" || echo "")
	[ "$pmode" = "krones_line" ] || continue
	pgw=$(uci -q get "fieldmode.${sec}.ot_gateway" || echo "")
	pprobes=$(uci -q get "fieldmode.${sec}.probe_ips" || echo "")
	hit=""
	if [ -n "$pgw" ] && valid_ipv4 "$pgw" && arp_alive "$pgw"; then
		hit="$pgw"
	elif [ -n "$pprobes" ]; then
		pcnt=0
		for pip_c in $pprobes; do
			[ "$pip_c" = "$pgw" ] && continue
			valid_ipv4 "$pip_c" || continue
			pcnt=$((pcnt + 1))
			if arp_alive "$pip_c"; then
				hit="$pip_c"
				break
			fi
			[ "$pcnt" -ge 2 ] && break
		done
	fi
	if [ -n "$hit" ]; then
		MATCHED_PROFS="${MATCHED_PROFS}${MATCHED_PROFS:+ }${sec}"
		MATCHED_COUNT=$((MATCHED_COUNT + 1))
		[ -z "$FIRST_HIT" ] && FIRST_HIT="$hit"
	fi
done

if [ "$MATCHED_COUNT" -gt 0 ]; then
	WIN_SEC=""
	WIN_HIT="$FIRST_HIT"
	if [ "$MATCHED_COUNT" -eq 1 ]; then
		WIN_SEC="$MATCHED_PROFS"
	else
		# Disambiguate multiple line profiles sharing a gateway via up to 2 non-GW probe_ips
		BEST_SCORE=-1
		for sec in $MATCHED_PROFS; do
			pgw=$(uci -q get "fieldmode.${sec}.ot_gateway" || echo "")
			pprobes=$(uci -q get "fieldmode.${sec}.probe_ips" || echo "")
			score=0
			last_hit="$pgw"
			pcnt=0
			for pip_c in $pprobes; do
				[ "$pip_c" = "$pgw" ] && continue
				valid_ipv4 "$pip_c" || continue
				pcnt=$((pcnt + 1))
				if arp_alive "$pip_c"; then
					score=$((score + 1))
					last_hit="$pip_c"
				fi
				[ "$pcnt" -ge 2 ] && break
			done
			if [ "$score" -gt "$BEST_SCORE" ]; then
				BEST_SCORE="$score"
				WIN_SEC="$sec"
				[ -n "$last_hit" ] && WIN_HIT="$last_hit"
			fi
		done
	fi

	pname=$(uci -q get "fieldmode.${WIN_SEC}.name" || echo "$WIN_SEC")
	pip=$(uci -q get "fieldmode.${WIN_SEC}.ot_ip" || echo "")
	pmask=$(uci -q get "fieldmode.${WIN_SEC}.ot_netmask" || echo "255.255.255.0")
	pgw=$(uci -q get "fieldmode.${WIN_SEC}.ot_gateway" || echo "")
	proutes=$(uci -q get "fieldmode.${WIN_SEC}.ot_routes" || echo "")
	ptech=$(uci -q get "fieldmode.${WIN_SEC}.tech_ips" || echo "")

	CUR_ETH1_IP=$(ip -4 addr show eth1 2>/dev/null | awk '/inet /{sub(/\/.*/,"",$2); print $2; exit}')
	KEEP_CUR=0
	if [ "$CUR_MODE" = "krones_line" ] && [ "$CUR_GW" = "$pgw" ] && [ -n "$CUR_ETH1_IP" ]; then
		if [ -z "$ptech" ]; then
			KEEP_CUR=1
		else
			case " ${ptech} " in
				*" ${CUR_ETH1_IP} "*) KEEP_CUR=1 ;;
			esac
		fi
	fi

	if [ "$KEEP_CUR" = "1" ]; then
		EVID="$DHCP_NOTE; Krones Line responded (${WIN_HIT:-$pgw}, Profile: $pname). Keeping active Technician IP: $CUR_ETH1_IP"
		write_state "1" "krones_line" "krones_line" "$pname" "high" "$EVID" "Already in matching Krones Line profile" "$CUR_ETH1_IP" "$pmask" "$pgw" "$proutes" "$CUR_MODE"
		exit 0
	fi

	if ! free_ip="$(find_free_tech_ip "$pmask" "$pgw" "$pip" "$ptech")"; then
		if [ -n "$ptech" ]; then
			EVID="$DHCP_NOTE; Krones Line responded (${WIN_HIT:-$pgw}, Profile: $pname), but all NDC technician IPs are in use!"
		else
			EVID="$DHCP_NOTE; Krones Line GW $pgw responded (Profile: $pname), but all candidate technician IPs are in use!"
		fi
		write_state "1" "krones_line" "krones_line" "$pname" "advisory" "$EVID" "Conflict: all technician IPs in use!" "" "$pmask" "$pgw" "$proutes" "$CUR_MODE"
		exit 0
	fi

	EVID="$DHCP_NOTE; Krones Line responded (${WIN_HIT:-$pgw}, Profile: $pname). Free Technician IP: $free_ip"
	ACT="Already in matching Krones Line profile"
	if [ "$DO_APPLY" = "1" ] && { [ "$CUR_MODE" != "krones_line" ] || [ "$CUR_GW" != "$pgw" ]; }; then
		logger -t poa-smart "$EVID — auto-switching to Krones Line ($pname)"
		fm_out="$(POA_SOURCE=smart POA_MANUAL_OVERRIDE=0 "$FIELDMODE_BIN" apply krones_line "$free_ip" "$pmask" "$pgw" "$proutes" "1" "$WIN_SEC" 2>&1)"
		fm_rc=$?
		if [ "$fm_rc" -eq 0 ]; then
			CUR_MODE="krones_line"
			ACT="Auto-switched to Krones Line ($pname • $free_ip)"
		else
			logger -t poa-smart "Auto-switch to Krones Line failed: $fm_out"
			ACT="Auto-switch failed: $fm_out"
		fi
	elif [ "$CUR_MODE" != "krones_line" ] || [ "$CUR_GW" != "$pgw" ]; then
		if [ "$MANUAL_OVR" = "1" ]; then
			ACT="Kept manual mode ($CUR_MODE); suggested Krones Line ($pname)"
		else
			ACT="Suggested Krones Line ($pname)"
		fi
	fi
	write_state "1" "krones_line" "krones_line" "$pname" "high" "$EVID" "$ACT" "$free_ip" "$pmask" "$pgw" "$proutes" "$CUR_MODE"
	exit 0
fi

# 3B. Check standard Krones Machine PROFINET (192.168.0.x) then up to 4 saved machine profile /24 prefixes
probe_machine_prefix() {
	_pfx="$1"
	_pref_ip="$2"
	_pmask="$3"
	_pname="$4"
	_hits=""
	arp_alive "${_pfx}.2" && _hits="PLC ${_pfx}.2"
	if arp_alive "${_pfx}.250"; then
		[ -n "$_hits" ] && _hits="$_hits + HMI ${_pfx}.250" || _hits="HMI ${_pfx}.250"
	fi
	[ -n "$_hits" ] || return 1

	if ! free_ip="$(find_free_tech_ip "$_pmask" "" "$_pref_ip" "")"; then
		EVID="$DHCP_NOTE; PROFINET machine detected ($_hits), but all candidate technician IPs (.240/.241/.245/.249/.235) are in use!"
		write_state "1" "krones_machine" "krones_machine" "$_pname" "advisory" "$EVID" "Conflict: choose a free IP manually" "" "$_pmask" "" "" "$CUR_MODE"
		return 0
	fi
	EVID="$DHCP_NOTE; PROFINET machine detected ($_hits). Free technician IP: $free_ip"
	ACT="Already in Krones Machine Mode"
	if [ "$DO_APPLY" = "1" ] && [ "$CUR_MODE" != "krones_machine" ]; then
		logger -t poa-smart "$EVID — auto-switching to Krones Machine ($_pname)"
		fm_out="$(POA_SOURCE=smart POA_MANUAL_OVERRIDE=0 "$FIELDMODE_BIN" apply krones_machine "$free_ip" "$_pmask" "" "" "1" 2>&1)"
		fm_rc=$?
		if [ "$fm_rc" -eq 0 ]; then
			CUR_MODE="krones_machine"
			ACT="Auto-switched to Krones Machine ($free_ip)"
		else
			logger -t poa-smart "Auto-switch to Krones Machine failed: $fm_out"
			ACT="Auto-switch failed: $fm_out"
		fi
	elif [ "$CUR_MODE" != "krones_machine" ]; then
		if [ "$MANUAL_OVR" = "1" ]; then
			ACT="Kept manual mode ($CUR_MODE); suggested Krones Machine ($free_ip)"
		else
			ACT="Suggested Krones Machine ($free_ip)"
		fi
	fi
	write_state "1" "krones_machine" "krones_machine" "$_pname" "high" "$EVID" "$ACT" "$free_ip" "$_pmask" "" "" "$CUR_MODE"
	return 0
}

if probe_machine_prefix "192.168.0" "192.168.0.240" "255.255.255.0" "Krones Machine PROFINET"; then
	exit 0
fi

SEEN_PFX=" 192.168.0 "
EXTRA_PFX_COUNT=0
for sec in $(uci show fieldmode 2>/dev/null | awk -F'[.=]' '/^fieldmode\.[^.=]+=profile$/{print $2}'); do
	[ "$EXTRA_PFX_COUNT" -ge 4 ] && break
	pmode=$(uci -q get "fieldmode.${sec}.mode" || echo "")
	[ "$pmode" = "krones_machine" ] || continue
	pip=$(uci -q get "fieldmode.${sec}.ot_ip" || echo "")
	valid_ipv4 "$pip" || continue
	pfx=$(printf '%s' "$pip" | awk -F. '{print $1"."$2"."$3}')
	case "$SEEN_PFX" in
		*" ${pfx} "*) continue ;;
	esac
	SEEN_PFX="${SEEN_PFX}${pfx} "
	EXTRA_PFX_COUNT=$((EXTRA_PFX_COUNT + 1))
	pname=$(uci -q get "fieldmode.${sec}.name" || echo "$sec")
	pmask=$(uci -q get "fieldmode.${sec}.ot_netmask" || echo "255.255.255.0")
	if probe_machine_prefix "$pfx" "$pip" "$pmask" "$pname"; then
		exit 0
	fi
done

# 3C. Unknown / Silent OT Switch (HARD SAFETY: NEVER auto-apply L2 Bridge!)
EVID="Ethernet link UP on eth1. $DHCP_NOTE; no known .2/.250 PLC/HMI or saved Line GW responded. Likely silent PROFINET / unconfigured device — L2 Bridge recommended manually (never auto-applied to prevent DHCP lockout)."
write_state "1" "unknown_ot_silent" "krones_l2" "" "advisory" "$EVID" "Advisory only (manual approval required)" "192.168.0.240" "255.255.255.0" "" "" "$CUR_MODE"
exit 0
