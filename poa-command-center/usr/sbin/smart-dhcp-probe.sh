#!/bin/sh
# Read-only udhcpc probe callback for POA-WRT Smart Auto-Mode.
# NEVER configures IP addresses, routes, or DNS on the interface!
# Outputs strictly validated JSON (never shell assignments).
. /usr/share/libubox/jshn.sh

OUT="${POA_SMART_DHCP_OUT:-/tmp/.poa_smart_dhcp}"

valid_ipv4() {
	printf '%s' "$1" | awk -F. '
		NF != 4 { exit 1 }
		{
			for (i = 1; i <= 4; i++) {
				if ($i !~ /^[0-9]+$/ || length($i) > 3 || $i + 0 < 0 || $i + 0 > 255) exit 1
			}
		}
		END { if (NR != 1) exit 1 }
	'
}

case "$1" in
bound|renew)
	v_ip=""
	v_subnet=""
	v_router=""
	v_dns=""

	[ -n "${ip:-}" ] && valid_ipv4 "$ip" && v_ip="$ip"
	[ -n "${subnet:-}" ] && valid_ipv4 "$subnet" && v_subnet="$subnet"

	set -f
	for r in ${router:-}; do
		if valid_ipv4 "$r"; then
			v_router="$r"
			break
		fi
	done
	for d in ${dns:-}; do
		if valid_ipv4 "$d"; then
			v_dns="${v_dns:+$v_dns }$d"
		fi
	done
	set +f

	json_init
	json_add_string ip "$v_ip"
	json_add_string subnet "$v_subnet"
	json_add_string router "$v_router"
	json_add_string dns "$v_dns"

	tmp="${OUT}.tmp.$$"
	json_dump > "$tmp" && chmod 0600 "$tmp" && mv "$tmp" "$OUT"
	;;
esac
exit 0
