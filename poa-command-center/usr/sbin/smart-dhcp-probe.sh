#!/bin/sh
# Read-only udhcpc probe callback for POA-WRT Smart Auto-Mode.
# NEVER configures IP addresses, routes, or DNS on the interface!
OUT="/tmp/.poa_smart_dhcp"
case "$1" in
bound|renew)
	{
		echo "DHCP_IP='${ip:-}'"
		echo "DHCP_SUBNET='${subnet:-}'"
		echo "DHCP_ROUTER='${router:-}'"
		echo "DHCP_DNS='${dns:-}'"
	} > "$OUT"
	;;
esac
exit 0
