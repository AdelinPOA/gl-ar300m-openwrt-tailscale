#!/bin/sh
# Static IPv4 for the OT port that is only claimed after RFC 5227 duplicate detection.
# netifd runs setup on every link-up (boot, replug, mode switch) and removes the
# address on link loss, so the IP is never on the wire before it has been checked.

[ -n "$INCLUDE_ONLY" ] || {
	. /lib/functions.sh
	. ../netifd-proto.sh
	init_proto "$@"
}

OTSTATIC_RETRY="${OTSTATIC_RETRY:-10}"

proto_otstatic_init_config() {
	proto_config_add_string "ipaddr"
	proto_config_add_string "netmask"
	proto_config_add_boolean "arp_check"
}

otstatic_report() {
	[ -n "$2" ] && logger -t otstatic "$2"
	(
		# shellcheck source=/usr/lib/poa/control.sh
		. /usr/lib/poa/control.sh
		poa_guard_notify_transition "$1" "" "otstatic" "-1" "" "$2"
	) >/dev/null 2>&1 || true
}

proto_otstatic_setup() {
	local config="$1" iface="$2"
	local ipaddr netmask arp_check rc
	json_get_vars ipaddr netmask arp_check

	if [ -z "$ipaddr" ] || [ -z "$netmask" ]; then
		proto_notify_error "$config" "MISSING_ADDRESS"
		proto_block_restart "$config"
		return 1
	fi

	if [ "${arp_check:-1}" != "0" ]; then
		rc=0
		arping -D -I "$iface" -c 3 -w 3 -- "$ipaddr" >/dev/null 2>&1 || rc=$?
		# Only rc=0 proves that nobody answered
		if [ "$rc" -ne 0 ]; then
			if [ "$rc" -eq 1 ]; then
				proto_notify_error "$config" "IP_CONFLICT"
				otstatic_report ot_error "CONFLICT: IP $ipaddr is already in use on $iface; address not claimed"
			else
				proto_notify_error "$config" "ARP_CHECK_FAILED"
				otstatic_report ot_error "ARP check for $ipaddr failed on $iface (rc=$rc); address not claimed"
			fi
			sleep "$OTSTATIC_RETRY"
			proto_setup_failed "$config"
			return 1
		fi
	fi

	proto_init_update "$iface" 1
	proto_add_ipv4_address "$ipaddr" "$netmask"
	proto_send_update "$config"
	otstatic_report ot_ok ""
	arping -U -I "$iface" -c 1 -w 1 -- "$ipaddr" >/dev/null 2>&1 || true
}

proto_otstatic_teardown() {
	proto_init_update "$2" 0
	proto_send_update "$1"
}

[ -n "$INCLUDE_ONLY" ] || {
	add_protocol otstatic
}
