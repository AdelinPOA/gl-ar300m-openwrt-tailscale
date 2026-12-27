#!/usr/bin/env bash
# Guided bench test with real cables. The laptop's network port plays the machine on the line, in its
# own network namespace; the laptop talks to the router over the router's Wi-Fi.
# NEVER connect this to a real production line.
# Usage: ./scripts/bench-test.sh [--router root@192.168.8.1] [--port IFACE] [--only a,b] [--list]
# shellcheck disable=SC2329 # cases and checks are called by name
# shellcheck disable=SC2015 # "a && b || { failed; }" is meant that way
set -u
cd "$(dirname "$0")/.." || exit 1

CASES="conflict replug l2-filter l2-silent l2-unplug lan-guard switch assistant power uplink portal first-install"
ROUTER="root@192.168.8.1"
PORT=""
ONLY=""
NS="poa-line"
OT_IP="192.168.77.240"
PLC_IP="192.168.77.2"
PEER_TOOL="$PWD/scripts/testdata/line-peer.py"
OUT_DIR="${BENCH_OUT:-$PWD/out/bench}"

SAVE=""
NS_UP=0
WIFI=""
WHY=""
FAILED=0

usage() { sed -n 's/^# Usage: //p' "$0"; }
die() { echo "ERROR: $1" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --list) tr ' ' '\n' <<< "$CASES"; exit 0 ;;
    --router|--port|--only)
      [ $# -ge 2 ] || die "$1 needs a value"
      case "$1" in --router) ROUTER="$2" ;; --port) PORT="$2" ;; --only) ONLY="${2//,/ }" ;; esac
      shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 1 ;;
  esac
done
for name in $ONLY; do
  case " $CASES " in *" $name "*) ;; *) die "unknown case '$name'; see --list" ;; esac
done

# --- Router, laptop port and person ---------------------------------------

# A connection that died with the Wi-Fi is given up after 15 s
router() { ssh -o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=3 "$ROUTER" "$@"; }
guard() { router 'ubus call poa.guard status' 2>/dev/null | jq -r ".$1"; }
mode_is() { [ "$(guard mode)" = "$1" ]; }
router_has() { router "ip -4 -o addr show dev eth1" 2>/dev/null | grep -q "inet $1/"; }
router_lacks() { online && ! router_has "$1"; }
online() { router true 2>/dev/null; }
has_default_route() { router "ip -4 route show default" 2>/dev/null | grep -q .; }
no_default_route() { online && ! has_default_route; }
lan_state() { router "cat /tmp/poa-lan-guard.json" 2>/dev/null | jq -r .state; }
lan_is() { [ "$(lan_state)" = "$1" ]; }
wan_link() { [ "$(guard eth1_carrier)" = "$1" ]; }

peer() { sudo ip netns exec "$NS" "$@"; }
peer_tool() { peer python3 -I "$PEER_TOOL" "$@"; }
peer_mac() { peer cat "/sys/class/net/$PORT/address"; }
peer_ip() {
  peer ip addr flush dev "$PORT"
  [ -z "$1" ] || peer ip addr add "$1/24" dev "$PORT"
}

say() { printf '    %s\n' "$*"; }
enter() { printf '  > %s Then press Enter. ' "$1"; read -r _ || die "no answer"; }
yes_no() {
  local a
  printf '  > %s [y/n] ' "$1"
  read -r a || die "no answer"
  [ "$a" = y ]
}
failed() { WHY="$1"; return 1; }

# wait_for SECONDS COMMAND...: true as soon as the command succeeds
wait_for() {
  local end=$((SECONDS + $1))
  shift
  while :; do
    "$@" && return 0
    [ "$SECONDS" -lt "$end" ] || return 1
    sleep 1
  done
}

# Pulling the link down on the laptop is the same as pulling the cable for most network cards
unplug() {
  peer ip link set "$PORT" down
  wait_for 8 wan_link 0 || { enter "Unplug the cable from the router's WAN port."; wait_for 30 wan_link 0; }
}
plug() {
  peer ip link set "$PORT" up
  wait_for 12 wan_link 1 || { enter "Plug the cable from the laptop into the router's WAN port."; wait_for 30 wan_link 1; }
}
field_mode() { router "/usr/sbin/field-mode.sh $*"; }
to_travel() { mode_is travel || { field_mode switch_travel >/dev/null; wait_for 30 mode_is travel; }; }

# Machine mode without a cable, then the cable: the order the assistant uses
machine_mode() {
  unplug || return 1
  field_mode "apply krones_machine $OT_IP 255.255.255.0 '' '' 1" >/dev/null || return 1
  wait_for 20 mode_is krones_machine
}
bridge_mode() { field_mode "apply krones_l2 '' '' '' '' 1 '' $1" >/dev/null && wait_for 20 mode_is krones_l2; }
lan_peer_ip() { router "uci -q get network.lan.ipaddr" | sed 's/[ /].*//; s/[0-9]*$/250/'; }
peer_answers() { ping -c 1 -W 1 "$1" >/dev/null 2>&1; }

# --- Cases: return 0 = pass, 1 = fail, 2 = skip; the reason goes into WHY --

case_conflict() {
  machine_mode || { failed "machine mode did not start"; return 1; }
  peer_ip "$OT_IP"
  plug || { failed "the router sees no cable"; return 1; }
  say "The laptop now owns the router's address. Waiting 20 s..."
  sleep 20
  router_lacks "$OT_IP" || { failed "the router took an address that was in use"; return 1; }
  guard last_error | grep -q CONFLICT || { failed "the conflict was not reported"; return 1; }
  peer_ip "$PLC_IP"
  wait_for 30 router_has "$OT_IP" || failed "the address was not taken after it became free"
}

case_replug() {
  machine_mode && peer_ip "$PLC_IP" && plug || { failed "machine mode did not start"; return 1; }
  wait_for 30 router_has "$OT_IP" || { failed "no address to start with"; return 1; }
  enter "Unplug the cable from the WAN port by hand."
  wait_for 15 router_lacks "$OT_IP" || { failed "the address stayed without a cable"; return 1; }
  enter "Plug it back into the WAN port."
  wait_for 30 router_has "$OT_IP" || failed "the address did not come back"
}

start_bridge() { # $1 = MAC address allowed on the line
  local ip
  ip="$(lan_peer_ip)"
  [ -n "$ip" ] || return 1
  peer_ip "$ip"
  plug && bridge_mode "$1"
}

case_l2_filter() {
  local ip
  ip="$(lan_peer_ip)"
  start_bridge "$(cat "/sys/class/net/$WIFI/address")" || { failed "L2 mode did not start"; return 1; }
  wait_for 20 peer_answers "$ip" || { failed "the chosen laptop does not reach the line"; return 1; }
  bridge_mode 02:00:00:00:00:99 || { failed "L2 mode did not start for another laptop"; return 1; }
  sleep 3
  ! wait_for 6 peer_answers "$ip" || failed "a laptop that was not chosen reached the line"
}

case_l2_silent() {
  local n log
  start_bridge "$(cat "/sys/class/net/$WIFI/address")" || { failed "L2 mode did not start"; return 1; }
  log="$SAVE/sniff.json"
  say "Listening on the line for 60 s..."
  peer_tool sniff "$PORT" 60 > "$log" &
  sleep 2
  # Ask for an address: a router that still serves DHCP would answer now
  peer_tool send "$PORT" discover "$(peer_mac)"
  wait $!
  n="$(jq '.dhcp4 + .dhcp6 + .ra' "$log" 2>/dev/null)"
  [ -n "$n" ] || { failed "nothing was recorded"; return 1; }
  [ "$n" = 0 ] || failed "$n DHCP or RA frames on the line"
}

case_l2_unplug() {
  local start
  start_bridge "$(cat "/sys/class/net/$WIFI/address")" || { failed "L2 mode did not start"; return 1; }
  unplug || { failed "the router still sees a cable"; return 1; }
  start=$SECONDS
  wait_for 60 mode_is travel || { failed "still in L2 a minute after unplugging"; return 1; }
  [ $((SECONDS - start)) -ge 20 ] || failed "left L2 after only $((SECONDS - start)) s"
}

lan_replug() {
  peer ip link set "$PORT" down
  wait_for 10 lan_is down || return 1
  peer ip link set "$PORT" up
}

case_lan_guard() {
  local mac n log="$SAVE/sniff.json" i
  mac="$(peer_mac)"
  peer_ip ""
  peer ip link set "$PORT" down
  enter "Move the cable from the WAN port to the router's LAN port."
  wait_for 10 lan_is down || { failed "the LAN port does not report 'no cable'"; return 1; }
  peer ip link set "$PORT" up
  wait_for 15 lan_is listening || { failed "the LAN port was not checked first"; return 1; }
  peer_tool sniff "$PORT" 4 > "$log" &
  sleep 1
  peer_tool send "$PORT" discover "$mac"
  wait $!
  lan_is listening || { failed "the check was over too early to measure"; return 1; }
  n="$(jq '.dhcp4 + .dhcp6 + .ra' "$log" 2>/dev/null)"
  [ "$n" = 0 ] || { failed "${n:-unknown number of} DHCP or RA frames before the port was checked"; return 1; }
  wait_for 20 lan_is open || { failed "a single laptop was not accepted"; return 1; }
  peer_tool sniff "$PORT" 5 > "$log" &
  sleep 1
  peer_tool send "$PORT" discover "$mac"
  wait $!
  n="$(jq .dhcp4 "$log" 2>/dev/null)"
  [ "${n:-0}" -gt 0 ] || { failed "no DHCP answer after the port was accepted"; return 1; }

  lan_replug && wait_for 15 lan_is listening || { failed "the port is not checked again after a replug"; return 1; }
  for i in 1 2 3; do peer_tool send "$PORT" arp "02:00:00:00:00:1$i"; done
  wait_for 12 lan_is isolated || { failed "several devices were not isolated"; return 1; }

  for i in profinet profinet-tagged; do
    lan_replug && wait_for 30 lan_is open || { failed "the port did not open again"; return 1; }
    peer_tool send "$PORT" "$i" "$mac"
    wait_for 12 lan_is isolated || { failed "PROFINET traffic was not isolated ($i)"; return 1; }
  done
}

in_line_mode() { case "$(guard mode)" in krones_machine|krones_line) return 0 ;; *) return 1 ;; esac; }

case_switch() {
  say "Move the switch on the router to the RIGHT (away from it and back if it is there already)."
  wait_for 90 in_line_mode || { failed "right did not start a line mode (mode: $(guard mode))"; return 1; }
  say "Now move it to the LEFT."
  wait_for 60 mode_is travel || failed "left did not return to Travel (mode: $(guard mode))"
}

case_assistant() {
  local profile
  profile="$(jq -cn --arg ip "$OT_IP" --arg plc "$PLC_IP" \
    '{name: "Bench", mode: "krones_machine", ot_ip: $ip, ot_netmask: "255.255.255.0", probe_ips: $plc}')"
  router "ubus call luci.fieldmode save_profile '$profile'" | jq -e '.rc == 0' >/dev/null ||
    { failed "the profile could not be saved"; return 1; }
  peer ip link set "$PORT" up
  peer_ip "$PLC_IP"
  say "Open https://${ROUTER#*@} -> Krones OT -> 'Connect to line', choose the profile 'Bench' and do what it says."
  yes_no "Did it end with 'You can work'?" || { failed "the assistant did not finish"; return 1; }
  mode_is krones_machine && router_has "$OT_IP" || { failed "the page said yes, the router says no"; return 1; }
  say "Now press 'Disconnect' and follow the steps."
  yes_no "Did it end with 'Disconnected'?" || { failed "Disconnect did not finish"; return 1; }
  mode_is travel || failed "not in Travel after Disconnect"
}

unexpected_starts() { router "[ ! -x /usr/sbin/poa-restarts ] || cat /etc/poa/restarts.log 2>/dev/null | wc -l"; }

case_power() {
  local before after
  machine_mode && peer_ip "$PLC_IP" && plug && wait_for 30 router_has "$OT_IP" ||
    { failed "machine mode did not start"; return 1; }
  before="$(unexpected_starts)"
  enter "Pull the router's power, wait one minute, plug it back in, and reconnect the laptop to its Wi-Fi."
  wait_for 300 online || { failed "the router is not back after 5 minutes"; return 1; }
  wait_for 90 mode_is krones_machine || { failed "the line mode was lost (mode: $(guard mode))"; return 1; }
  wait_for 90 router_has "$OT_IP" || { failed "the address did not come back"; return 1; }
  [ -n "$before" ] || return 0
  after="$(unexpected_starts)"
  [ "$after" = $((before + 1)) ] || failed "the restart was not recorded"
}

case_uplink() {
  local start
  if [ "$(router "uci -q get wireless.rep_sta.disabled || echo 1")" != 0 ]; then
    WHY="the router has no Wi-Fi uplink"
    return 2
  fi
  machine_mode && peer_ip "$PLC_IP" && plug || { failed "machine mode did not start"; return 1; }
  has_default_route || { WHY="the router has no internet connection now"; return 2; }
  enter "Switch off the Wi-Fi the router gets its internet from (hotspot or home router). Stay on the router's Wi-Fi."
  start=$SECONDS
  wait_for 120 no_default_route || { failed "the router did not notice"; return 1; }
  say "Leave it off for 2 minutes..."
  while [ $((SECONDS - start)) -lt 120 ]; do sleep 1; done
  enter "Switch it on again. The laptop stays on the router's Wi-Fi."
  say "This takes up to 16 minutes."
  wait_for $((960 - (SECONDS - start))) has_default_route ||
    { failed "no internet 16 minutes after it was lost"; return 1; }
  say "Back after $(((SECONDS - start) / 60)) min."
}

by_hand() {
  local a
  printf '  > %s [p]assed, [f]ailed, [s]kip: ' "$1"
  read -r a || die "no answer"
  case "$a" in p) return 0 ;; f) failed "reported by the tester" ;; *) WHY="not tried"; return 2 ;; esac
}
case_portal() { by_hand "A real hotel sign-in page: address found, button works, devices online?"; }
case_first_install() { by_hand "First install over the original GL.iNet firmware (docs/QUICKSTART.md, step 1)?"; }

# --- Preparation and clean-up ---------------------------------------------

leave_line() { field_mode switch_travel >/dev/null 2>&1; mode_is travel; }

restore_router() {
  wait_for 240 online || return 1
  # Files alone do not end a line mode: the router has to say that it is in Travel
  wait_for "${BENCH_RESTORE_WAIT:-60}" leave_line || return 1
  router "cd / && tar -xzf -" < "$SAVE/config.tgz" || return 1
  router "/etc/init.d/network reload; /etc/init.d/firewall reload; /etc/init.d/dnsmasq restart; ubus call poa.guard probe_now" >/dev/null 2>&1
  return 0
}

cleanup() {
  local rc=$?
  trap '' INT TERM
  trap - EXIT
  # First the laptop: waiting for the router can take minutes
  [ "$NS_UP" = 0 ] || sudo ip netns del "$NS"
  if [ -n "$SAVE" ]; then
    if [ -s "$SAVE/config.tgz" ]; then
      echo "Putting the router's settings back..."
      if restore_router; then
        rm -rf "$SAVE"
      else
        echo "WARNING: the router does not answer or did not go back to Travel. Its settings are in $SAVE/config.tgz; restore them with:" >&2
        echo "  ssh $ROUTER 'cd / && tar -xzf - && reboot' < $SAVE/config.tgz" >&2
        [ "$rc" -ne 0 ] || rc=1
      fi
    else
      rm -rf "$SAVE"
    fi
  fi
  exit "$rc"
}

find_port() {
  local d name found=""
  for d in /sys/class/net/*/device; do
    name="${d%/device}"
    name="${name##*/}"
    [ ! -d "/sys/class/net/$name/wireless" ] || continue
    [ -z "$found" ] || die "more than one network port; choose one with --port"
    found="$name"
  done
  [ -n "$found" ] || die "no wired network port found; name it with --port"
  PORT="$found"
}

prepare() {
  local answer version
  [ -n "$PORT" ] || find_port
  [ -e "/sys/class/net/$PORT" ] || die "no network port '$PORT'"
  WIFI="$(ip -o route get "${ROUTER#*@}" 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')"
  [ -n "$WIFI" ] && [ "$WIFI" != "$PORT" ] || die "connect the laptop to the router's Wi-Fi first; the cable is for the test"
  online || die "no SSH key access to $ROUTER"
  mode_is travel || die "the router is on a line. Disconnect it first"

  echo "This test changes the router's mode many times. You lose the internet now and then."
  echo "Never connect this to a real production line. Only the laptop's port '$PORT' and the router."
  printf 'Type "bench" to go on: '
  read -r answer || answer=""
  [ "$answer" = bench ] || die "stopped"

  version="$(router "cat /etc/poa-version" 2>/dev/null)"
  mkdir -p "$OUT_DIR"
  RESULTS="$OUT_DIR/$(date +%Y%m%d-%H%M)-${version:-unknown}.txt"

  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  SAVE="$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/poa-bench.XXXXXX")"
  router "cd / && tar -czf - etc/config/fieldmode etc/config/network etc/config/dhcp etc/config/firewall" > "$SAVE/config.tgz"
  [ "$(tar -tzf "$SAVE/config.tgz" 2>/dev/null | wc -l)" = 4 ] || { rm -f "$SAVE/config.tgz"; die "could not save the router's settings"; }

  sudo ip netns add "$NS" || die "could not create the test network"
  NS_UP=1
  sudo ip link set "$PORT" netns "$NS" || die "could not move '$PORT' into the test network"
  peer ip link set lo up
}

run_case() {
  local name="$1" rc word
  echo
  echo "== $name"
  WHY=""
  "case_${name//-/_}"
  rc=$?
  case "$rc" in 0) word=PASS ;; 2) word=SKIP ;; *) word=FAIL; FAILED=1 ;; esac
  echo "$word $name${WHY:+ $WHY}" | tee -a "$RESULTS"
  to_travel || say "The router did not return to Travel."
}

prepare
echo
echo "Plug the cable: laptop port '$PORT' to the router's WAN port. Nothing else in the router's LAN port."
for name in ${ONLY:-$CASES}; do run_case "$name"; done
echo
echo "Results: $RESULTS"
exit "$FAILED"
