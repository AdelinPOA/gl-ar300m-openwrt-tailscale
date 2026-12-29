#!/bin/sh
# GL-AR300M Field Mode Engine v4 (Travel / Krones Line / Krones Machine PROFINET / L2 Bridge)
# Hardened: unified Tier-1 control-plane lock (control.sh), atomic poa.guard transitions,
# strict IPv4/CIDR/overlap math, safe L2 DHCPv4/v6/RA teardown order, zero default-route leak.
set -e

# shellcheck source=/usr/lib/poa/control.sh
. "${POA_CONTROL_LIB:-/usr/lib/poa/control.sh}"

POA_LINES_DIR="${POA_LINES_DIR:-/etc/poa/lines}"
POA_LINE_HOSTS_FILE="${POA_LINE_HOSTS_FILE:-/tmp/hosts/poa-krones-line}"
POA_L2_GUARD="${POA_L2_GUARD:-/usr/share/poa/l2-guard.nft}"
OT_RULE_IDX=0
ARP_ERR=""

ACTION="$1"
SOURCE="${POA_SOURCE:-cli}"
TRANSITION_OPEN=0
TRANSITION_PREV_MODE=""
TRANSITION_ERR=""

# shellcheck disable=SC2329
cleanup() {
	_rc=$?
	if [ "$TRANSITION_OPEN" = "1" ]; then
		TRANSITION_OPEN=0
		poa_guard_notify_transition "abort" "$TRANSITION_PREV_MODE" "$SOURCE" "-1" "" "${TRANSITION_ERR:-Field mode switch aborted (rc=$_rc)}" || true
	fi
	poa_lock_release || true
}
trap cleanup EXIT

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
			# Require contiguous leading 1-bits followed by 0-bits, prefix length 1..30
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

valid_cidr() {
	printf '%s' "$1" | awk -F/ '
		NF != 2 { exit 1 }
		{
			if ($2 !~ /^[0-9]+$/ || length($2) > 2 || $2 + 0 < 1 || $2 + 0 > 32) exit 1
			n = split($1, o, ".")
			if (n != 4) exit 1
			for (i = 1; i <= 4; i++) {
				if (o[i] !~ /^[0-9]+$/ || length(o[i]) > 3 || o[i] + 0 < 0 || o[i] + 0 > 255) exit 1
			}
		}
		END { if (NR != 1) exit 1 }
	'
}

# 16 -> 255.255.0.0
prefix_to_mask() {
	awk -v p="$1" 'BEGIN {
		for (i = 0; i < 4; i++) {
			n = p - 8 * i
			n = (n < 0) ? 0 : (n > 8) ? 8 : n
			printf "%s%d", (i ? "." : ""), 256 - 2 ^ (8 - n)
		}
	}'
}

# Returns 0 if (ip1, mask1) overlaps (ip2, mask2), 1 otherwise.
subnets_overlap() {
	awk -v ip1="$1" -v m1="$2" -v ip2="$3" -v m2="$4" '
		function to_int(s,   a, n, v, i) {
			n = split(s, a, ".")
			if (n != 4) return -1
			v = 0
			for (i = 1; i <= 4; i++) v = v * 256 + (a[i] + 0)
			return v
		}
		function prefix_len(m,   v, b, pow2, bit, ones) {
			v = to_int(m)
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
			p1 = prefix_len(m1); p2 = prefix_len(m2)
			p = (p1 < p2) ? p1 : p2
			shift = 2 ^ (32 - p)
			if (int(a1 / shift) == int(a2 / shift)) exit 0
			exit 1
		}
	'
}

# Returns 0 if ip is a valid unicast host inside mask (neither network nor broadcast address).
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

# Returns 0 if ip1 and ip2 share the same subnet under mask.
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

# Returns 0 (conflict) if CIDR has prefix >= lan_prefix and overlaps lan_ip/lan_mask.
route_conflicts_lan() {
	awk -v cidr="$1" -v lan_ip="$2" -v lan_mask="$3" '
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
			n = split(cidr, parts, "/")
			if (n != 2) exit 1
			cp = parts[2] + 0
			lp = prefix_len(lan_mask)
			if (cp < lp) exit 1
			ca = to_int(parts[1])
			la = to_int(lan_ip)
			if (ca < 0 || la < 0) exit 1
			block = 2 ^ (32 - lp)
			if (int(ca / block) == int(la / block)) exit 0
			exit 1
		}
	'
}

ensure_fieldmode_config() {
	[ -f /etc/config/fieldmode ] || : > /etc/config/fieldmode
	if ! uci -q get fieldmode.global >/dev/null 2>&1; then
		uci set fieldmode.global=global
		uci set fieldmode.global.mode='travel'
		uci set fieldmode.global.last_krones_mode='krones_machine'
		uci set fieldmode.global.ot_ip='192.168.0.240'
		uci set fieldmode.global.ot_netmask='255.255.255.0'
		uci set fieldmode.global.arp_check='1'
		uci commit fieldmode
	fi
}

find_lan_bridge_device() {
	sec=$(uci show network 2>/dev/null | awk -F'[.=]' '/\.name='\''?br-lan'\''?$/{print $2; exit}')
	if [ -n "$sec" ]; then
		printf 'network.%s' "$sec"
	else
		printf 'network.@device[0]'
	fi
}

ensure_ot_firewall() {
	if ! uci -q get firewall.ot >/dev/null 2>&1; then
		uci set firewall.ot=zone
		uci set firewall.ot.name='ot'
		uci set firewall.ot.input='REJECT'
		uci set firewall.ot.output='ACCEPT'
		uci set firewall.ot.forward='REJECT'
		uci set firewall.ot.masq='1'
		uci set firewall.ot.mtu_fix='1'
		uci add_list firewall.ot.network='ot'
	fi
	if ! uci -q get firewall.lan_to_ot >/dev/null 2>&1; then
		uci set firewall.lan_to_ot=forwarding
		uci set firewall.lan_to_ot.src='lan'
		uci set firewall.lan_to_ot.dest='ot'
	fi
	uci commit firewall
}

clear_ot_routes() {
	for sec in $(uci show network 2>/dev/null | awk -F'[.=]' '/^network\.ot_route_[0-9]+=route$/{print $2}'); do
		uci -q delete "network.${sec}" || true
	done
	for sec in $(uci show network 2>/dev/null | awk -F'[.=]' '/^network\.ot_rule_[0-9]+=rule$/{print $2}'); do
		uci -q delete "network.${sec}" || true
	done
	OT_RULE_IDX=0
}

# Echo the network CIDR of ip/mask (10.50.10.240 255.255.255.0 -> 10.50.10.0/24).
network_cidr() {
	awk -v ip="$1" -v m="$2" '
		BEGIN {
			split(ip, a, "."); split(m, b, ".")
			v = 0; p = 0
			for (i = 1; i <= 4; i++) {
				v = v * 256 + a[i]
				for (x = b[i] + 0; x > 0; x = (x * 2) % 256) p++
			}
			block = 2 ^ (32 - p)
			v = int(v / block) * block
			printf "%d.%d.%d.%d/%d", int(v / 16777216) % 256, int(v / 65536) % 256, int(v / 256) % 256, v % 256, p
		}
	'
}

# Tailscale routes accepted subnets through table 52 (rule 5270), ahead of table main.
# Pin OT destinations to main, and drop them when the OT route is missing, so PLC
# traffic can never reach another site that uses the same addresses.
add_ot_rules() {
	local cidr="$1"
	uci set "network.ot_rule_${OT_RULE_IDX}=rule"
	uci set "network.ot_rule_${OT_RULE_IDX}.dest=${cidr}"
	uci set "network.ot_rule_${OT_RULE_IDX}.lookup=main"
	uci set "network.ot_rule_${OT_RULE_IDX}.suppress_prefixlength=0"
	uci set "network.ot_rule_${OT_RULE_IDX}.priority=5200"
	OT_RULE_IDX=$((OT_RULE_IDX + 1))
	uci set "network.ot_rule_${OT_RULE_IDX}=rule"
	uci set "network.ot_rule_${OT_RULE_IDX}.dest=${cidr}"
	uci set "network.ot_rule_${OT_RULE_IDX}.action=unreachable"
	uci set "network.ot_rule_${OT_RULE_IDX}.priority=5201"
	OT_RULE_IDX=$((OT_RULE_IDX + 1))
}

# The bridge filter keeps OT devices away from the router, WAN and tailnet in L2 mode.
ensure_l2_guard() {
	command -v nft >/dev/null 2>&1 || return 1
	nft -f "$POA_L2_GUARD" >/dev/null 2>&1 || return 1
	nft add element bridge poa_l2 l2_client "{ $1 }" >/dev/null 2>&1
}

valid_client_mac() {
	# Six hex pairs, unicast, not all zero
	printf '%s' "$1" | grep -qE '^[0-9a-f][02468ace](:[0-9a-f]{2}){5}$' && [ "$1" != "00:00:00:00:00:00" ]
}

resolve_matching_line_profile() {
	local target_gw="$1"
	local target_mask="$2"
	local sec="" pmode="" pgw="" pmask=""
	[ -n "$target_gw" ] || return 0
	for sec in $(uci show fieldmode 2>/dev/null | awk -F'[.=]' '/^fieldmode\.[^.=]+=profile$/{print $2}'); do
		pmode=$(uci -q get "fieldmode.${sec}.mode" || echo "")
		[ "$pmode" = "krones_line" ] || continue
		pgw=$(uci -q get "fieldmode.${sec}.ot_gateway" || echo "")
		pmask=$(uci -q get "fieldmode.${sec}.ot_netmask" || echo "255.255.255.0")
		if [ "$pgw" = "$target_gw" ] && [ "$pmask" = "$target_mask" ]; then
			printf '%s' "$sec"
			return 0
		fi
	done
}

sync_line_hosts() {
	local mode="$1"
	local prof_id="$2"
	local cat_file="${POA_LINES_DIR}/${prof_id}.json"

	if [ "$mode" != "krones_line" ] || [ -z "$prof_id" ] || [ "$prof_id" = "global" ] || [ ! -f "$cat_file" ]; then
		rm -f "$POA_LINE_HOSTS_FILE" 2>/dev/null || true
		return 0
	fi

	case "$prof_id" in
		*[!a-zA-Z0-9_]*)
			rm -f "$POA_LINE_HOSTS_FILE" 2>/dev/null || true
			return 0
			;;
	esac

	mkdir -p "$(dirname "$POA_LINE_HOSTS_FILE")" 2>/dev/null || true
	if command -v ucode >/dev/null 2>&1; then
		# shellcheck disable=SC2016 # ucode template literals, not shell
		POA_SYNC_CAT="$cat_file" POA_SYNC_OUT="$POA_LINE_HOSTS_FILE" ucode -e '
			import { readfile, writefile, rename, chmod } from "fs";
			const catPath = getenv("POA_SYNC_CAT");
			const outPath = getenv("POA_SYNC_OUT");
			let data = null;
			try { data = json(readfile(catPath) || "{}"); } catch (e) { data = null; }
			if (type(data) != "object" || type(data.devices) != "array") exit(1);
			const seen = {};
			const lines = [ "# Auto-generated by field-mode.sh from Krones NDC line catalog" ];
			for (let d in data.devices) {
				if (type(d) != "object") continue;
				const ip = trim(`${d.ip ?? ""}`);
				const host = trim(`${d.host ?? ""}`);
				if (!ip || !host) continue;
				if (!match(ip, /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/)) continue;
				const octs = split(ip, ".");
				let badIp = false;
				for (let o in octs) { if (int(o) < 0 || int(o) > 255) badIp = true; }
				if (badIp || ip == "0.0.0.0" || ip == "255.255.255.255") continue;
				if (!match(host, /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/)) continue;
				const key = lc(host);
				if (seen[key]) continue;
				seen[key] = true;
				push(lines, `${ip} ${host}`);
			}
			const tmp = `${outPath}.tmp.${time()}`;
			writefile(tmp, join("\n", lines) + "\n");
			try { chmod(tmp, 0644); } catch (e) {}
			rename(tmp, outPath);
		' 7>&- 9>&- >/dev/null 2>&1 || rm -f "$POA_LINE_HOSTS_FILE" 2>/dev/null || true
	fi
	return 0
}

restore_lan_bridge_eth0_only() {
	lan_dev="$(find_lan_bridge_device)"
	uci -q del_list "${lan_dev}.ports=eth1" || true
	if ! uci -q get "${lan_dev}.ports" | grep -qw eth0; then
		uci add_list "${lan_dev}.ports=eth0"
	fi
}

# Allow up to 3s for 100BASE-TX auto-negotiation on industrial switches
wait_eth1_carrier() {
	local i=0
	ip link set eth1 up 2>/dev/null || true
	while [ "$i" -lt 3 ]; do
		[ "$(cat "${POA_CARRIER_FILE:-/sys/class/net/eth1/carrier}" 2>/dev/null || echo 0)" = "1" ] && return 0
		sleep 1
		i=$((i + 1))
	done
	return 1
}

check_arp_conflict() {
	local ip="$1"
	local label="${2:-eth1}"
	local eth1_master="${POA_ETH1_MASTER:-/sys/class/net/eth1/master}"
	valid_ipv4 "$ip" || { echo "ERROR: Invalid ARP probe IP '$ip'"; return 1; }

	# If transitioning from krones_l2, remember master bridge so an abort restores eth1 safely
	local prev_master=""
	if [ -e "$eth1_master" ]; then
		prev_master="$(basename "$(readlink -f "$eth1_master" 2>/dev/null || echo "")")"
		ip link set eth1 nomaster 2>/dev/null || true
	fi
	if ! wait_eth1_carrier; then
		echo "NOTE: no cable on eth1, so $ip could not be checked for conflicts yet."
		return 0
	fi

	local out=""
	local rc=0
	ARP_ERR=""
	out=$(poa_run_nolock arping -D -I eth1 -c 2 -w 2 -- "$ip" 2>&1) || rc=$?
	if [ "$rc" -eq 1 ] || printf '%s' "$out" | grep -qiE "Unicast reply|Broadcast reply|Broadcast request|Received [1-9]"; then
		ARP_ERR="CONFLICT: IP $ip is already in use on ${label}! Aborted to protect line."
	elif [ "$rc" -ne 0 ]; then
		# Only rc=0 proves the address is free; a failed or missing arping proves nothing
		ARP_ERR="ERROR: ARP check for $ip failed on ${label} (rc=$rc). Aborted to protect line."
	fi
	[ -z "$ARP_ERR" ] && return 0
	if [ -n "$prev_master" ]; then
		ip link set eth1 master "$prev_master" 2>/dev/null || true
	fi
	echo "$ARP_ERR"
	return 1
}

wait_l2_dhcp_stopped() {
	local _has_usleep=0
	local _max=2
	local _i=0
	local _busy=0
	local _comm=""
	local _cf=""
	command -v usleep >/dev/null 2>&1 && _has_usleep=1
	[ "$_has_usleep" = "1" ] && _max=10

	while [ "$_i" -lt "$_max" ]; do
		_busy=0
		for _comm in /proc/[0-9]*/comm; do
			[ -r "$_comm" ] || continue
			if [ "$(cat "$_comm" 2>/dev/null || echo "")" = "odhcpd" ]; then
				_busy=1
				break
			fi
		done
		if [ "$_busy" = "0" ]; then
			for _cf in /var/etc/dnsmasq.conf.*; do
				[ -f "$_cf" ] || continue
				if grep -qE '^[[:space:]]*dhcp-range=' "$_cf" 2>/dev/null; then
					_busy=1
					break
				fi
			done
		fi
		[ "$_busy" = "0" ] && return 0
		_i=$((_i + 1))
		if [ "$_has_usleep" = "1" ]; then
			usleep 200000 2>/dev/null || sleep 1
		else
			sleep 1
		fi
	done
	return 0
}

ensure_eth1_unbridged() {
	local eth1_master="${POA_ETH1_MASTER:-/sys/class/net/eth1/master}"
	local _has_usleep=0
	local _max=2
	local _i=0
	ip link set eth1 nomaster 2>/dev/null || true
	command -v usleep >/dev/null 2>&1 && _has_usleep=1
	[ "$_has_usleep" = "1" ] && _max=10
	while [ "$_i" -lt "$_max" ]; do
		[ ! -e "$eth1_master" ] && return 0
		_i=$((_i + 1))
		if [ "$_has_usleep" = "1" ]; then
			usleep 200000 2>/dev/null || sleep 1
		else
			sleep 1
		fi
	done
	return 0
}

set_bridge_lldp_passthrough() {
	local _mask="$1"
	local _sysfs="/sys/class/net/br-lan/bridge/group_fwd_mask"
	if [ -w "$_sysfs" ]; then
		printf '%s\n' "$_mask" > "$_sysfs" 2>/dev/null || true
	fi
}

reload_odhcpd() {
	if [ -x /etc/init.d/odhcpd ]; then
		poa_run_nolock /etc/init.d/odhcpd "$1" >/dev/null 2>&1 || true
	fi
}

apply_mode() {
	local mode="$1"
	local ot_ip="$2"
	local ot_mask="${3:-255.255.255.0}"
	local ot_gw="$4"
	local ot_routes="$5"
	local prof_id="${7:-}"
	local l2_client
	l2_client="$(printf '%s' "${8:-}" | tr 'A-F' 'a-f')"

	case "$prof_id" in
		''|global|*[!a-zA-Z0-9_]*) prof_id="" ;;
	esac

	case "$mode" in
		travel|krones_machine|krones_line|krones_l2) ;;
		*)
			echo "ERROR: Unknown mode '$mode'"
			return 1
			;;
	esac

	# The duplicate-IP check protects the line and cannot be switched off
	case "$6" in
		0|false)
			if [ "$mode" != "travel" ]; then
				echo "ERROR: The duplicate-IP check cannot be disabled"
				return 1
			fi
			;;
	esac

	local manual_ovr="0"
	if [ "${POA_MANUAL_OVERRIDE:-}" = "0" ] || [ "${POA_MANUAL_OVERRIDE:-}" = "1" ]; then
		manual_ovr="$POA_MANUAL_OVERRIDE"
	elif [ "$SOURCE" = "smart" ] || [ "$mode" = "travel" ]; then
		manual_ovr="0"
	else
		manual_ovr="1"
	fi

	local lan_ip lan_mask
	lan_ip=$(uci -q get network.lan.ipaddr || echo "192.168.8.1")
	# Newer configurations store "address/prefix", possibly several
	lan_ip="${lan_ip%% *}"
	case "$lan_ip" in
		*/*) lan_mask="$(prefix_to_mask "${lan_ip#*/}")" ;;
		*) lan_mask=$(uci -q get network.lan.netmask || echo "255.255.255.0") ;;
	esac
	lan_ip="${lan_ip%%/*}"

	# Validate all user/profile parameters BEFORE announcing transition or touching UCI
	if [ "$mode" = "krones_line" ] || [ "$mode" = "krones_machine" ]; then
		if ! valid_ipv4 "$ot_ip"; then
			echo "ERROR: Invalid OT IPv4 address '$ot_ip'"
			return 1
		fi
		if ! valid_netmask "$ot_mask"; then
			echo "ERROR: Invalid Netmask '$ot_mask'"
			return 1
		fi
		if ! valid_host_in_subnet "$ot_ip" "$ot_mask"; then
			echo "ERROR: OT IP '$ot_ip' must be a valid host address inside netmask '$ot_mask'"
			return 1
		fi
		# True bitwise subnet overlap check against router LAN (catches /16 vs /24, etc.)
		if valid_ipv4 "$lan_ip" && valid_netmask "$lan_mask"; then
			if subnets_overlap "$lan_ip" "$lan_mask" "$ot_ip" "$ot_mask"; then
				echo "ERROR: OT subnet ($ot_ip/$ot_mask) overlaps router LAN ($lan_ip/$lan_mask)!"
				return 1
			fi
		fi
	fi
	if [ "$mode" = "krones_line" ]; then
		if [ -n "$ot_gw" ]; then
			if ! valid_ipv4 "$ot_gw"; then
				echo "ERROR: Invalid Line Gateway '$ot_gw'"
				return 1
			fi
			if ! valid_host_in_subnet "$ot_gw" "$ot_mask"; then
				echo "ERROR: Line Gateway '$ot_gw' must be a valid host address inside netmask '$ot_mask'"
				return 1
			fi
			if ! same_subnet "$ot_ip" "$ot_gw" "$ot_mask"; then
				echo "ERROR: Line Gateway '$ot_gw' must be in the same subnet as OT IP '$ot_ip/$ot_mask'"
				return 1
			fi
			if [ "$ot_gw" = "$ot_ip" ]; then
				echo "ERROR: Line Gateway '$ot_gw' cannot equal OT IP '$ot_ip'"
				return 1
			fi
		fi
		if [ -n "$ot_routes" ]; then
			set -f
			for cidr in $ot_routes; do
				if ! valid_cidr "$cidr"; then
					set +f
					echo "ERROR: Invalid route CIDR '$cidr'"
					return 1
				fi
				if valid_ipv4 "$lan_ip" && valid_netmask "$lan_mask" && route_conflicts_lan "$cidr" "$lan_ip" "$lan_mask"; then
					set +f
					echo "ERROR: OT route '$cidr' conflicts with router LAN ($lan_ip/$lan_mask)!"
					return 1
				fi
			done
			set +f
		fi
	fi

	if [ "$mode" = "krones_l2" ]; then
		if ! valid_client_mac "$l2_client"; then
			echo "ERROR: L2 Bridge needs the MAC address of the one laptop allowed on the line"
			return 1
		fi
		if ! wait_eth1_carrier; then
			echo "ERROR: L2 Bridge needs the line cable in the WAN port first (no link on eth1)"
			return 1
		fi
	fi
	if [ "$mode" = "krones_l2" ] && ! ensure_l2_guard "$l2_client"; then
		echo "ERROR: L2 bridge filter could not be loaded; refusing to bridge OT devices into the LAN"
		return 1
	fi

	ensure_fieldmode_config
	ensure_ot_firewall

	local prev_mode
	prev_mode=$(uci -q get fieldmode.global.mode || echo "travel")

	TRANSITION_PREV_MODE="$prev_mode"
	TRANSITION_ERR=""
	TRANSITION_OPEN=1
	poa_guard_notify_transition "begin" "$mode" "$SOURCE" "$manual_ovr" || true

	if { [ "$mode" = "krones_line" ] || [ "$mode" = "krones_machine" ]; }; then
		if ! check_arp_conflict "$ot_ip" "eth1"; then
			TRANSITION_ERR="$ARP_ERR"
			TRANSITION_OPEN=0
			poa_guard_notify_transition "abort" "$prev_mode" "$SOURCE" "-1" "" "$TRANSITION_ERR" || true
			return 1
		fi
	elif [ "$mode" = "krones_l2" ] && [ "$prev_mode" != "krones_l2" ] && valid_ipv4 "$lan_ip"; then
		if ! check_arp_conflict "$lan_ip" "eth1 (LAN IP check for L2 Bridge)"; then
			TRANSITION_ERR="$ARP_ERR"
			TRANSITION_OPEN=0
			poa_guard_notify_transition "abort" "$prev_mode" "$SOURCE" "-1" "" "$TRANSITION_ERR" || true
			return 1
		fi
	fi

	# Persist global state; preserve saved OT settings when switching to travel/krones_l2/krones_machine
	uci set fieldmode.global.mode="$mode"
	# Read back by ar300m-guard at boot so a manual choice survives a power cycle
	uci set fieldmode.global.manual_override="$manual_ovr"
	local last_krones_val=""
	# L2 is never remembered: the slide switch may only start Line or Machine
	if [ "$mode" = "krones_line" ] || [ "$mode" = "krones_machine" ]; then
		uci set fieldmode.global.last_krones_mode="$mode"
		last_krones_val="$mode"
	fi
	if [ "$mode" = "krones_line" ] || [ "$mode" = "krones_machine" ]; then
		uci set fieldmode.global.ot_ip="$ot_ip"
		uci set fieldmode.global.ot_netmask="$ot_mask"
		uci set fieldmode.global.arp_check='1'
	fi
	[ "$mode" != "krones_l2" ] || uci set fieldmode.global.l2_client="$l2_client"
	if [ "$mode" = "krones_line" ]; then
		uci set fieldmode.global.ot_gateway="$ot_gw"
		uci set fieldmode.global.ot_routes="$ot_routes"
		if [ -z "$prof_id" ] && [ -n "$ot_gw" ]; then
			prof_id="$(resolve_matching_line_profile "$ot_gw" "$ot_mask")"
		fi
		uci set fieldmode.global.active_profile="$prof_id"
	else
		prof_id=""
		uci set fieldmode.global.active_profile=''
	fi
	uci commit fieldmode

	clear_ot_routes
	restore_lan_bridge_eth0_only
	local lan_dev
	lan_dev="$(find_lan_bridge_device)"
	uci -q get network.wan >/dev/null 2>&1 || uci set network.wan=interface

	case "$mode" in
	travel)
		uci -q delete network.ot || true
		uci set network.wan.disabled='0'
		uci set network.wan.device='eth1'
		# A fixed address that somebody set for the WAN port stays
		[ "$(uci -q get network.wan.proto || echo "")" = "static" ] || uci set network.wan.proto='dhcp'
		uci set network.wan.metric='10'
		uci -q get network.wan6 >/dev/null 2>&1 && uci set network.wan6.disabled='0' || true

		uci set dhcp.lan.ignore='0'
		uci set dhcp.lan.dhcpv4='server'
		uci set dhcp.lan.dhcpv6='server'
		uci set dhcp.lan.ra='server'
		uci -q delete dhcp.lan.ndp || true
		uci -q delete dhcp.ot || true
		;;

	krones_machine)
		uci set network.wan.disabled='1'
		uci -q get network.wan6 >/dev/null 2>&1 && uci set network.wan6.disabled='1' || true

		uci -q delete network.ot || true
		uci set network.ot=interface
		uci set network.ot.device='eth1'
		# otstatic claims the address only after duplicate detection, on every link-up
		uci set network.ot.proto='otstatic'
		uci set network.ot.ipaddr="$ot_ip"
		uci set network.ot.netmask="$ot_mask"
		add_ot_rules "$(network_cidr "$ot_ip" "$ot_mask")"
		# Ahead of the Wi-Fi uplink (20): hotels and phones often use the same subnet as a machine
		uci set network.ot.metric='1'
		uci set network.ot.ipv6='0'

		uci set dhcp.lan.ignore='0'
		uci set dhcp.lan.dhcpv4='server'
		uci set dhcp.lan.dhcpv6='server'
		uci set dhcp.lan.ra='server'
		uci -q delete dhcp.lan.ndp || true
		uci set dhcp.ot=dhcp
		uci set dhcp.ot.interface='ot'
		uci set dhcp.ot.ignore='1'
		;;

	krones_line)
		uci set network.wan.disabled='1'
		uci -q get network.wan6 >/dev/null 2>&1 && uci set network.wan6.disabled='1' || true

		uci -q delete network.ot || true
		uci set network.ot=interface
		uci set network.ot.device='eth1'
		# otstatic claims the address only after duplicate detection, on every link-up
		uci set network.ot.proto='otstatic'
		uci set network.ot.ipaddr="$ot_ip"
		uci set network.ot.netmask="$ot_mask"
		add_ot_rules "$(network_cidr "$ot_ip" "$ot_mask")"
		# Ahead of the Wi-Fi uplink (20): hotels and phones often use the same subnet as a machine
		uci set network.ot.metric='1'
		uci set network.ot.ipv6='0'
		# Do NOT set network.ot.gateway (avoids installing a 0.0.0.0/0 default route into OT)

		if [ -n "$ot_gw" ] && [ -n "$ot_routes" ]; then
			idx=0
			set -f
			for cidr in $ot_routes; do
				valid_cidr "$cidr" || continue
				uci set "network.ot_route_${idx}=route"
				uci set "network.ot_route_${idx}.interface=ot"
				uci set "network.ot_route_${idx}.target=${cidr}"
				uci set "network.ot_route_${idx}.gateway=${ot_gw}"
				add_ot_rules "$cidr"
				idx=$((idx + 1))
			done
			set +f
		elif [ -n "$ot_gw" ] && [ -z "$ot_routes" ]; then
			echo "NOTE: ot_gateway '$ot_gw' saved without ot_routes (no default route installed on OT; add target CIDRs to route via gateway)."
		fi

		uci set dhcp.lan.ignore='0'
		uci set dhcp.lan.dhcpv4='server'
		uci set dhcp.lan.dhcpv6='server'
		uci set dhcp.lan.ra='server'
		uci -q delete dhcp.lan.ndp || true
		uci set dhcp.ot=dhcp
		uci set dhcp.ot.interface='ot'
		uci set dhcp.ot.ignore='1'
		;;

	krones_l2)
		uci set network.wan.disabled='1'
		uci -q get network.wan6 >/dev/null 2>&1 && uci set network.wan6.disabled='1' || true
		uci -q delete network.ot || true

		uci add_list "${lan_dev}.ports=eth1"
		uci set "${lan_dev}.stp=0"
		uci set "${lan_dev}.igmp_snooping=0"
		uci set dhcp.lan.ignore='1'
		uci set dhcp.lan.dhcpv4='disabled'
		uci set dhcp.lan.dhcpv6='disabled'
		uci set dhcp.lan.ra='disabled'
		uci set dhcp.lan.ndp='disabled'
		uci -q delete dhcp.ot || true
		;;
	esac

	# Safe sequencing to prevent ANY rogue DHCPv4 / DHCPv6 / RA window on eth1:
	# External service daemons MUST run via poa_run_nolock so they never inherit lock FD 9.
	if [ "$mode" = "krones_l2" ]; then
		# Entering L2 Bridge: remove line hosts + stop DHCPv4 + DHCPv6/RA FIRST and confirm stopped, THEN bridge eth1!
		rm -f "$POA_LINE_HOSTS_FILE" 2>/dev/null || true
		uci commit dhcp
		poa_run_nolock /etc/init.d/dnsmasq restart >/dev/null 2>&1 || true
		reload_odhcpd stop
		wait_l2_dhcp_stopped
		uci commit network
		poa_run_nolock /etc/init.d/network reload
		set_bridge_lldp_passthrough 0x4000
		poa_run_nolock /etc/init.d/firewall reload
	elif [ "$prev_mode" = "krones_l2" ] || [ -e "${POA_ETH1_MASTER:-/sys/class/net/eth1/master}" ]; then
		# Leaving L2 Bridge: unbridge eth1 FIRST and confirm detached, THEN sync line hosts & re-enable DHCPv4 + DHCPv6/RA!
		set_bridge_lldp_passthrough 0
		uci commit network
		poa_run_nolock /etc/init.d/network reload
		ensure_eth1_unbridged
		sync_line_hosts "$mode" "$prof_id"
		uci commit dhcp
		poa_run_nolock /etc/init.d/dnsmasq restart >/dev/null 2>&1 || true
		reload_odhcpd restart
		poa_run_nolock /etc/init.d/firewall reload
	else
		sync_line_hosts "$mode" "$prof_id"
		uci commit network
		uci commit dhcp
		poa_run_nolock /etc/init.d/network reload
		poa_run_nolock /etc/init.d/firewall reload
		poa_run_nolock /etc/init.d/dnsmasq restart >/dev/null 2>&1 || true
		reload_odhcpd reload
	fi

	TRANSITION_OPEN=0
	poa_guard_notify_transition "commit" "$mode" "$SOURCE" "$manual_ovr" "$last_krones_val" || true
	echo "OK: Active mode is now '$mode'"
}

# A detection only looks, and can take longer than the wait below: a person's switch ends it.
# If it has started a switch of its own, it stops only after that.
stop_detection() {
	local _pid=""
	[ "$SOURCE" != "smart" ] || return 0
	_pid="$(cat "${POA_CONTROL_LOCK}.owner" 2>/dev/null || echo "")"
	case "$_pid" in ''|*[!0-9]*) return 0 ;; esac
	if tr '\0' ' ' 2>/dev/null < "/proc/$_pid/cmdline" | grep -q 'smart-mode\.sh'; then
		kill -TERM "$_pid" 2>/dev/null || true
	fi
	return 0
}

if ! poa_lock_acquire 0; then
	stop_detection
	if ! poa_lock_acquire; then
		echo "ERROR: Field Mode switch already in progress"
		exit 1
	fi
fi

case "$ACTION" in
apply)
	apply_mode "$2" "$3" "$4" "$5" "$6" "$7" "${8:-}" "${9:-}"
	;;
switch_travel)
	apply_mode "travel" "" "" "" "" "1" ""
	;;
switch_krones)
	ensure_fieldmode_config
	lmode=$(uci -q get fieldmode.global.last_krones_mode || echo "krones_machine")
	case "$lmode" in
		krones_machine|krones_line) ;;
		*) lmode="krones_machine" ;;
	esac
	oip=$(uci -q get fieldmode.global.ot_ip || echo "192.168.0.240")
	omask=$(uci -q get fieldmode.global.ot_netmask || echo "255.255.255.0")
	ogw=$(uci -q get fieldmode.global.ot_gateway || echo "")
	oroutes=$(uci -q get fieldmode.global.ot_routes || echo "")
	oprof=""
	[ "$lmode" = "krones_line" ] && oprof=$(uci -q get fieldmode.global.active_profile || echo "")
	apply_mode "$lmode" "$oip" "$omask" "$ogw" "$oroutes" "1" "$oprof"
	;;
*)
	echo "ERROR: Usage: $0 {apply|switch_travel|switch_krones}"
	exit 1
	;;
esac
