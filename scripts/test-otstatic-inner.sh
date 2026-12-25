#!/bin/sh
# Runs inside the OpenWrt rootfs container started by test-otstatic.sh.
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
config interface 'ot'
	option device 'eth1'
	option proto 'otstatic'
	option ipaddr '10.50.10.240'
	option netmask '255.255.255.0'
	option metric '30'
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
die() { echo "FAIL: $1"; ip -4 addr show eth1; ip rule; exit 1; }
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

nft -f /repo/files/usr/share/poa/l2-guard.nft && nft -f /repo/files/usr/share/poa/l2-guard.nft || die "l2-guard.nft does not load twice"
nft list table bridge poa_l2 | grep -q 'iifname != "eth1" accept' || die "l2-guard rules missing"
echo "[PASS] L2 bridge filter loads and reloads"
