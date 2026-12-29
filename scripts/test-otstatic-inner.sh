#!/bin/sh
# Runs inside the OpenWrt rootfs containers started by test-otstatic.sh.
# Usage: test-otstatic-inner.sh ot|l2|lan|lan-many|profinet-TAGS
die() { echo "FAIL: $1"; ip -4 addr show; ip rule; exit 1; }

if [ "$1" = ot ]; then
mkdir -p /var/lock /var/run /tmp/run /usr/lib/poa
cp /repo/files/usr/lib/poa/control.sh /usr/lib/poa/
cp /repo/files/lib/netifd/proto/otstatic.sh /lib/netifd/proto/
chmod +x /lib/netifd/proto/otstatic.sh

# arping stub: duplicate-detection result comes from /tmp/arc
cat > /usr/bin/arping <<'S'
#!/bin/sh
case "$*" in *-D*) echo DAD >> /tmp/arplog; exit "$(cat /tmp/arc)" ;; esac
S
chmod +x /usr/bin/arping

ip link add wlan9 type veth peer name wpeer
ip link set wpeer up
ip link add eth1 type veth
PEER=""
for d in /sys/class/net/veth*; do PEER="${d##*/}"; done
[ -e "/sys/class/net/$PEER" ] || { echo "FAIL: no veth peer"; exit 1; }
ip link set "$PEER" up

cat > /etc/config/network <<'S'
config interface 'loopback'
	option device 'lo'
	option proto 'static'
	option ipaddr '127.0.0.1/8'
config interface 'trm_wwan'
	option device 'wlan9'
	option proto 'static'
	option ipaddr '10.50.10.57'
	option netmask '255.255.255.0'
	option metric '20'
config interface 'ot'
	option device 'eth1'
	option proto 'otstatic'
	option ipaddr '10.50.10.240'
	option netmask '255.255.255.0'
	option metric 'OT_METRIC'
	option arp_check '1'
config route 'ot_route_0'
	option interface 'ot'
	option target '10.50.0.0/16'
	option gateway '10.50.10.1'
config rule 'ot_rule_0'
	option dest '10.50.0.0/16'
	option lookup 'main'
	option suppress_prefixlength '0'
	option priority '5200'
config rule 'ot_rule_1'
	option dest '10.50.0.0/16'
	option action 'unreachable'
	option priority '5201'
S
# The metric that field-mode.sh really sets; the highest one if they differ
metric="$(sed -n "s/.*network\.ot\.metric='\([0-9]*\)'.*/\1/p" /repo/luci-app-fieldmode/usr/sbin/field-mode.sh | sort -rn | head -n 1)"
[ -n "$metric" ] || { echo "FAIL: no OT metric in field-mode.sh"; exit 1; }
sed -i "s/OT_METRIC/$metric/" /etc/config/network

has_ip() { ip -4 -o addr show eth1 | grep -q "10.50.10.240/24"; }
wait_ip() { # $1=1 present, 0 absent; up to 12 s
	i=0
	while [ "$i" -lt 12 ]; do
		if has_ip; then [ "$1" = 1 ] && return 0; else [ "$1" = 0 ] && return 0; fi
		sleep 1
		i=$((i + 1))
	done
	return 1
}
err_is() { ubus call network.interface.ot status | grep -q "\"code\": \"$1\""; }
wait_err() { i=0; while [ "$i" -lt 12 ]; do err_is "$1" && return 0; sleep 1; i=$((i + 1)); done; return 1; }

echo 1 > /tmp/arc
/sbin/ubusd &
sleep 1
OTSTATIC_RETRY=1 /sbin/netifd >/dev/null 2>&1 &

wait_err IP_CONFLICT || die "conflict was not reported"
has_ip && die "address claimed despite a conflict"
echo 2 > /tmp/arc
wait_err ARP_CHECK_FAILED || die "failed ARP check was not reported"
has_ip && die "address claimed although the ARP check failed"
echo "[PASS] otstatic does not claim the address on conflict or failed check"

echo 0 > /tmp/arc
wait_ip 1 || die "address not claimed once it is free"
ip route | grep -q "^10.50.0.0/16 via 10.50.10.1 dev eth1" || die "OT route missing"
ip rule | grep -q "^5200:.*10.50.0.0/16 lookup main suppress_prefixlength 0" || die "OT rule 5200 missing"
ip rule | grep -q "^5201:.*10.50.0.0/16.*unreachable" || die "OT rule 5201 missing"
echo "[PASS] otstatic claims a free address and installs OT routes and rules"
ip route | grep -q "^10.50.10.0/24 dev wlan9" || die "test is blind: the Wi-Fi with the same subnet is not up"
ip route get 10.50.10.2 | grep -q "dev eth1" || die "PLC traffic leaves through the Wi-Fi uplink"
echo "[PASS] a Wi-Fi uplink with the same subnet does not take the PLC traffic"

ip link set "$PEER" down
wait_ip 0 || die "address kept after the cable was unplugged"
ip route get 10.50.1.1 >/dev/null 2>&1 && die "OT traffic still routable without the OT link"
n=$(wc -l < /tmp/arplog)
echo 1 > /tmp/arc
ip link set "$PEER" up
i=0
while [ "$(wc -l < /tmp/arplog)" -le "$n" ] && [ "$i" -lt 12 ]; do sleep 1; i=$((i + 1)); done
[ "$(wc -l < /tmp/arplog)" -gt "$n" ] || die "no duplicate detection after replug"
sleep 1
has_ip && die "address claimed after replug despite a conflict"
echo 0 > /tmp/arc
wait_ip 1 || die "address not restored after replug"
echo "[PASS] otstatic checks again on replug, and OT traffic is unreachable meanwhile"
exit 0
fi

# --- L2 filter and LAN port guard on a real bridge ---
in_ns() { n="$1"; shift; eval "/helpers/bin/busybox nsenter -t \$pid_$n -n \"\$@\""; }
mkport() { # $1 port name; its far end lives in its own network namespace
	ip link add "$1" type veth
	far=""
	for d in /sys/class/net/veth*; do far="${d##*/}"; done
	/helpers/bin/busybox unshare -n sleep 300 &
	eval "pid_$1=$!"
	sleep 1
	ip link set "$far" netns "$!" || die "network namespaces unavailable"
	in_ns "$1" ip link set "$far" name p0
	in_ns "$1" ip link set p0 address "$2"
	in_ns "$1" ip addr add "$3/24" dev p0
	in_ns "$1" ip link set p0 up
	ip link set "$1" master br-t up
}
ip link add br-t type bridge
ip link set br-t up
ip addr add 10.9.0.1/24 dev br-t
mkport eth0 02:00:00:00:00:10 10.9.0.10
mkport eth1 02:00:00:00:00:20 10.9.0.20
mkport ap0 02:00:00:00:00:30 10.9.0.30
from() { in_ns "$1" ping -c 1 -W 1 "$2" >/dev/null 2>&1; }
# For "must work" checks only: one lost ping on a busy computer is not a broken filter
reach() {
	for _ in 1 2 3 4 5; do from "$1" "$2" && return 0; done
	return 1
}

if [ "$1" = l2 ]; then
for n in 1 2; do
	nft -f /repo/files/usr/share/poa/l2-guard.nft || die "l2-guard.nft load $n failed"
done
nft list table bridge poa_l2 | grep -q 'iifname != "eth1" accept' || die "l2-guard rules missing"
echo "[PASS] L2 bridge filter loads and reloads"

from eth0 10.9.0.20 && die "line reachable although no laptop was chosen"
nft add element bridge poa_l2 l2_client "{ 02:00:00:00:00:10 }"
reach eth0 10.9.0.20 || die "chosen laptop cannot reach the line"
reach eth1 10.9.0.10 || die "line cannot reach the chosen laptop"
from ap0 10.9.0.20 && die "another client reached the line"
from eth1 10.9.0.30 && die "line reached another client"
reach ap0 10.9.0.10 || die "LAN clients cannot reach each other"
from eth1 10.9.0.1 && die "line reached the router"
ping -c 3 -W 1 10.9.0.20 >/dev/null 2>&1 || die "the router gets no answer from the line"
echo "[PASS] L2: only the chosen laptop exchanges traffic with the line"

# Priority-tagged frames (VLAN ID 0) end in the router's IP stack like untagged ones
br_mac="$(cat /sys/class/net/br-t/address)"
echos() { # pings that arrived in the IP stack
	awk '$1 == "Icmp:" { if (!col) { for (i = 1; i <= NF; i++) if ($i == "InEchos") col = i } else print $col }' /proc/net/snmp
}
line_echo() { # $1 number of tags
	was="$(echos)"
	in_ns eth1 /helpers/tmp/sendpn -tags "$1" p0 ping "$br_mac" 10.9.0.20 10.9.0.1 || die "cannot send test frame"
	sleep 1
	[ "$(echos)" -gt "$was" ]
}
nft delete table bridge poa_l2
for t in 1 2; do
	line_echo "$t" || die "test is blind: without the filter a ping with $t VLAN tags does not arrive"
done
nft -f /repo/files/usr/share/poa/l2-guard.nft
for t in 0 1 2; do
	line_echo "$t" && die "line reached the router with $t VLAN tags"
done
echo "[PASS] L2: VLAN tags do not get the line past the filter"

# A DHCP server that did not stop in time, or an old one still running
l2_out_drops() { nft list chain bridge poa_l2 output 2>/dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "packets") s += $(i + 1) } END { print s + 0 }'; }
for what in dhcp4 dhcp6 ra; do
	was="$(l2_out_drops)"
	/helpers/tmp/sendpn br-t "$what" || die "cannot send test frame"
	[ "$(l2_out_drops)" -gt "$was" ] || die "$what of the router left through the line port"
done
echo "[PASS] L2: no DHCP or router advertisement of the router reaches the line"

exit 0
fi

echo 0 > /tmp/lanlink
POA_LAN_LINK_FILE=/tmp/lanlink POA_LAN_GUARD_NFT=/repo/files/usr/share/poa/lan-guard.nft \
	POA_LAN_GUARD_LISTEN=4 sh /repo/files/usr/sbin/poa-lan-guard &
GUARD=$!
lan_is() { grep -q "\"state\":\"$1\"" /tmp/poa-lan-guard.json 2>/dev/null; }
wait_lan() { i=0; while [ "$i" -lt 12 ]; do lan_is "$1" && return 0; sleep 1; i=$((i + 1)); done; cat /tmp/poa-lan-guard.json; return 1; }
dhcp_drops() { nft list chain bridge poa_lan gate_out | awk '/udp sport/ { for (i = 1; i < NF; i++) if ($i == "packets") print $(i + 1) }'; }

wait_lan down || die "LAN guard did not arm while the port was empty"

case "$1" in
lan)
echo x | /helpers/bin/busybox nc -u -w 1 -p 67 10.9.0.10 68 >/dev/null 2>&1
[ "$(dhcp_drops)" -gt 0 ] || die "DHCP reply left the LAN port before it was checked"
echo 1 > /tmp/lanlink
wait_lan listening || die "LAN guard does not listen on link-up"
from eth0 10.9.0.1
wait_lan open || die "a single laptop was not accepted"
reach eth0 10.9.0.1 || die "accepted laptop has no connection"
[ -z "$(dhcp_drops)" ] || die "DHCP still blocked for an accepted laptop"
echo "[PASS] LAN guard: DHCP held back until the port was checked, single laptop accepted"

echo 0 > /tmp/lanlink
wait_lan down || die "unplug not noticed"
echo 1 > /tmp/lanlink
wait_lan listening || die "LAN guard does not listen on replug"
;;
lan-many)
echo 1 > /tmp/lanlink
wait_lan listening || die "LAN guard does not listen on link-up"
for k in 1 2 3; do
	in_ns eth0 ip link set p0 address "02:00:00:00:01:0$k"
	from eth0 10.9.0.1
done
wait_lan isolated || die "several devices were not isolated"
from eth0 10.9.0.1 && die "isolated port still has a connection"
echo "[PASS] LAN guard: port with several devices is isolated"
;;
profinet-*)
tags="${1#profinet-}"
echo 1 > /tmp/lanlink
wait_lan open || die "port not opened"
in_ns eth0 /helpers/tmp/sendpn -tags "$tags" p0 fefe || die "cannot send test frame"
sleep 5
lan_is open || die "a TIA Portal search was mistaken for a line"
in_ns eth0 /helpers/tmp/sendpn -tags "$tags" p0 c000 || die "cannot send test frame"
wait_lan isolated || die "PROFINET traffic with $tags priority tags was not isolated"
echo "[PASS] LAN guard: PROFINET device traffic with $tags priority tags isolates the port, a TIA search does not"
;;
*) die "unknown part $1" ;;
esac
kill "$GUARD"
