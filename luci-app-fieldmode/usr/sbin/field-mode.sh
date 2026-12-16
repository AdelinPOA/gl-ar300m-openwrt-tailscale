#!/bin/sh
# GL-AR300M Field Mode Engine v2 (Travel / Krones Line / Krones Machine PROFINET / L2 Bridge)
set -e

ACTION="$1"

valid_ipv4() {
	echo "$1" | grep -qE '^([0-9]{1,3}\.){3}[0-9]{1,3}$'
}

valid_cidr() {
	echo "$1" | grep -qE '^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$'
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
		uci -q delete network."$sec" || true
	done
}

restore_lan_bridge_eth0_only() {
	uci -q del_list network.@device[0].ports='eth1' || true
	if ! uci -q get network.@device[0].ports | grep -qw eth0; then
		uci add_list network.@device[0].ports='eth0'
	fi
}

check_arp_conflict() {
	local ip="$1"
	ip link set eth1 up 2>/dev/null || true
	sleep 1
	local carrier
	carrier=$(cat /sys/class/net/eth1/carrier 2>/dev/null || echo 0)
	[ "$carrier" = "1" ] || return 0

	if command -v arping >/dev/null 2>&1; then
		local out
		out=$(arping -D -I eth1 -c 2 -w 2 "$ip" 2>&1 || true)
		if echo "$out" | grep -qiE "Unicast reply|Received [1-9]"; then
			echo "CONFLICT: IP $ip is already in use on eth1! Aborted to protect line."
			return 1
		fi
	fi
	return 0
}

apply_mode() {
	local mode="$1"
	local ot_ip="$2"
	local ot_mask="${3:-255.255.255.0}"
	local ot_gw="$4"
	local ot_routes="$5"
	local arp_chk="${6:-1}"

	ensure_ot_firewall

	if [ "$mode" = "krones_line" ] || [ "$mode" = "krones_machine" ]; then
		if ! valid_ipv4 "$ot_ip"; then
			echo "ERROR: Invalid OT IPv4 address '$ot_ip'"
			return 1
		fi
		if ! valid_ipv4 "$ot_mask"; then
			echo "ERROR: Invalid Netmask '$ot_mask'"
			return 1
		fi
		if [ -n "$ot_gw" ] && ! valid_ipv4 "$ot_gw"; then
			echo "ERROR: Invalid Line Gateway '$ot_gw'"
			return 1
		fi
		# Guard against colliding with internal router LAN 192.168.8.x
		lan_pfx=$(uci -q get network.lan.ipaddr | awk -F. '{print $1"."$2"."$3}')
		ot_pfx=$(echo "$ot_ip" | awk -F. '{print $1"."$2"."$3}')
		if [ "$lan_pfx" = "$ot_pfx" ]; then
			echo "ERROR: OT subnet ($ot_pfx.x) collides with router LAN ($lan_pfx.x)!"
			return 1
		fi
		if [ "$arp_chk" = "1" ]; then
			check_arp_conflict "$ot_ip" || return 1
		fi
	fi

	uci set fieldmode.global.mode="$mode"
	[ "$mode" != "travel" ] && uci set fieldmode.global.last_krones_mode="$mode"
	[ -n "$ot_ip" ] && uci set fieldmode.global.ot_ip="$ot_ip"
	[ -n "$ot_mask" ] && uci set fieldmode.global.ot_netmask="$ot_mask"
	uci set fieldmode.global.ot_gateway="$ot_gw"
	uci set fieldmode.global.ot_routes="$ot_routes"
	uci set fieldmode.global.arp_check="$arp_chk"
	uci commit fieldmode

	clear_ot_routes
	restore_lan_bridge_eth0_only

	case "$mode" in
	travel)
		uci -q delete network.ot || true
		uci set network.wan.disabled='0'
		uci set network.wan.device='eth1'
		uci set network.wan.proto='dhcp'
		uci set network.wan.metric='10'
		uci set network.wan6.disabled='0'

		uci set dhcp.lan.ignore='0'
		uci set dhcp.lan.dhcpv4='server'
		uci set dhcp.lan.dhcpv6='server'
		uci set dhcp.lan.ra='server'
		uci -q delete dhcp.ot || true
		;;

	krones_machine)
		uci set network.wan.disabled='1'
		uci set network.wan6.disabled='1'

		uci -q delete network.ot || true
		uci set network.ot=interface
		uci set network.ot.device='eth1'
		uci set network.ot.proto='static'
		uci set network.ot.ipaddr="$ot_ip"
		uci set network.ot.netmask="$ot_mask"
		uci set network.ot.metric='30'

		uci set dhcp.lan.ignore='0'
		uci set dhcp.lan.dhcpv4='server'
		uci set dhcp.ot=dhcp
		uci set dhcp.ot.interface='ot'
		uci set dhcp.ot.ignore='1'
		;;

	krones_line)
		uci set network.wan.disabled='1'
		uci set network.wan6.disabled='1'

		uci -q delete network.ot || true
		uci set network.ot=interface
		uci set network.ot.device='eth1'
		uci set network.ot.proto='static'
		uci set network.ot.ipaddr="$ot_ip"
		uci set network.ot.netmask="$ot_mask"
		[ -n "$ot_gw" ] && uci set network.ot.gateway="$ot_gw"
		uci set network.ot.metric='30'

		if [ -n "$ot_gw" ] && [ -n "$ot_routes" ]; then
			idx=0
			for cidr in $ot_routes; do
				valid_cidr "$cidr" || continue
				uci set network."ot_route_${idx}"=route
				uci set network."ot_route_${idx}".interface='ot'
				uci set network."ot_route_${idx}".target="$cidr"
				uci set network."ot_route_${idx}".gateway="$ot_gw"
				idx=$((idx + 1))
			done
		fi

		uci set dhcp.lan.ignore='0'
		uci set dhcp.lan.dhcpv4='server'
		uci set dhcp.ot=dhcp
		uci set dhcp.ot.interface='ot'
		uci set dhcp.ot.ignore='1'
		;;

	krones_l2)
		uci set network.wan.disabled='1'
		uci set network.wan6.disabled='1'
		uci -q delete network.ot || true

		uci add_list network.@device[0].ports='eth1'
		uci set dhcp.lan.ignore='1'
		uci set dhcp.lan.dhcpv4='disabled'
		uci set dhcp.lan.dhcpv6='disabled'
		uci set dhcp.lan.ra='disabled'
		uci -q delete dhcp.ot || true
		;;

	*)
		echo "ERROR: Unknown mode '$mode'"
		return 1
		;;
	esac

	uci commit network
	uci commit dhcp

	/etc/init.d/network reload
	/etc/init.d/firewall reload
	/etc/init.d/dnsmasq restart

	echo "OK: Active mode is now '$mode'"
}

case "$ACTION" in
apply)
	apply_mode "$2" "$3" "$4" "$5" "$6" "$7"
	;;
switch_travel)
	apply_mode "travel" "" "" "" "" "0"
	;;
switch_krones)
	lmode=$(uci -q get fieldmode.global.last_krones_mode || echo "krones_machine")
	oip=$(uci -q get fieldmode.global.ot_ip || echo "192.168.0.240")
	omask=$(uci -q get fieldmode.global.ot_netmask || echo "255.255.255.0")
	ogw=$(uci -q get fieldmode.global.ot_gateway || echo "")
	oroutes=$(uci -q get fieldmode.global.ot_routes || echo "")
	apply_mode "$lmode" "$oip" "$omask" "$ogw" "$oroutes" "1"
	;;
esac
