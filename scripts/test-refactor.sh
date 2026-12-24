#!/usr/bin/env bash
# Automated offline verification suite for GL-AR300M OpenWrt firmware refactoring.
# Runs C compile check, BusyBox ash syntax + security/regression tests, JS/JSON checks,
# and static ucode invariants without touching any live router.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ALPINE_IMAGE="golang@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d"

cd "$REPO_ROOT"
FAIL=0

pass() { printf '[PASS] %s\n' "$1"; }
fail() { printf '[FAIL] %s\n' "$1" >&2; FAIL=1; }

# 1. Compile ar300m-guard.c with strict warnings as errors
TMP_BIN="$(mktemp /tmp/ar300m-guard-test.XXXXXX)"
trap 'rm -f "$TMP_BIN"' EXIT
if gcc -O2 -Wall -Wextra -Werror package/ar300m-guard/src/ar300m-guard.c -o "$TMP_BIN"; then
  pass "ar300m-guard.c compiles cleanly with -Wall -Wextra -Werror"
else
  fail "ar300m-guard.c failed strict compilation"
fi

# 2. Check executable bits on init/sbin/rpcd/button/script files
for f in \
  files/etc/init.d/tailscale \
  files/etc/uci-defaults/99-ar300m-ultimate \
  package/ar300m-guard/files/ar300m-guard.init \
  luci-app-fieldmode/etc/rc.button/BTN_0 \
  luci-app-fieldmode/etc/rc.button/BTN_1 \
  luci-app-fieldmode/usr/sbin/field-mode.sh \
  luci-app-fieldmode/usr/libexec/rpcd/luci.fieldmode \
  luci-app-repeater/usr/libexec/rpcd/luci.repeater \
  luci-app-tailscale/usr/libexec/rpcd/luci.tailscale \
  poa-command-center/etc/init.d/poa-smartmode \
  poa-command-center/usr/sbin/poa-smartd \
  poa-command-center/usr/sbin/smart-mode.sh \
  poa-command-center/usr/sbin/smart-dhcp-probe.sh \
  poa-command-center/usr/libexec/rpcd/luci.poaui-diag \
  scripts/stage-rootfs-files.sh \
  scripts/build-tailscale-slim.sh; do
  if [ -x "$f" ]; then
    :
  else
    fail "Expected executable bit on $f"
  fi
done
[ -f scripts/build-firmware.sh ] && { [ -x scripts/build-firmware.sh ] || fail "Expected executable bit on scripts/build-firmware.sh"; }
[ -f scripts/flash-preflight.sh ] && { [ -x scripts/flash-preflight.sh ] || fail "Expected executable bit on scripts/flash-preflight.sh"; }
[ "$FAIL" -eq 0 ] && pass "All init/sbin/rpcd/script executable bits verified"

# 3. JavaScript syntax checks
for js in \
  poa-command-center/www/poa/app.js \
  poa-command-center/www/poa/topo.js \
  luci-app-fieldmode/www/luci-static/resources/view/fieldmode/index.js \
  luci-app-repeater/www/luci-static/resources/view/repeater/index.js \
  luci-app-tailscale/www/luci-static/resources/view/tailscale/status.js; do
  if node --check "$js"; then
    pass "JS syntax OK: $js"
  else
    fail "JS syntax ERROR: $js"
  fi
done

# 4. JSON validation
while IFS= read -r jf; do
  if jq empty "$jf" >/dev/null 2>&1; then
    pass "JSON valid: $jf"
  else
    fail "JSON invalid: $jf"
  fi
done < <(find . -not -path './.git/*' -not -path './out/*' -name '*.json' | sort)

# 5. Bash syntax checks for bash scripts
for bs in scripts/build-tailscale-slim.sh scripts/test-refactor.sh scripts/build-firmware.sh; do
  [ -f "$bs" ] || continue
  if bash -n "$bs"; then
    pass "bash -n OK: $bs"
  else
    fail "bash -n ERROR: $bs"
  fi
done

# 6. BusyBox ash syntax + mocked functional security/regression tests in Alpine container
SH_FILES=(
  files/etc/init.d/tailscale
  files/etc/uci-defaults/99-ar300m-ultimate
  package/ar300m-guard/files/ar300m-guard.init
  luci-app-fieldmode/etc/rc.button/BTN_0
  luci-app-fieldmode/etc/rc.button/BTN_1
  luci-app-fieldmode/usr/sbin/field-mode.sh
  luci-app-fieldmode/usr/libexec/rpcd/luci.fieldmode
  luci-app-repeater/usr/libexec/rpcd/luci.repeater
  poa-command-center/etc/init.d/poa-smartmode
  poa-command-center/usr/sbin/smart-mode.sh
  poa-command-center/usr/sbin/smart-dhcp-probe.sh
  scripts/stage-rootfs-files.sh
)
[ -f scripts/flash-preflight.sh ] && SH_FILES+=(scripts/flash-preflight.sh)

if docker run --rm -v "$REPO_ROOT:/repo:ro" "$ALPINE_IMAGE" sh -eu -c '
  for f in "$@"; do
    sh -n "/repo/$f"
    echo "[PASS] ash -n OK: $f"
  done

  # --- Build minimal OpenWrt mocks inside ephemeral container ---
  mkdir -p /usr/share/libubox /etc/config /etc/init.d /usr/sbin /var/lock /tmp/mockdb

  cat > /usr/share/libubox/jshn.sh <<'"'"'EOF'"'"'
# Minimal mock jshn.sh for unit testing JSON generation & parsing in BusyBox ash
_J_OUT=""
_j_esc() {
  printf "%s" "$1" | sed -e "s/\\\\/\\\\\\\\/g" -e "s/\"/\\\\\"/g"
}
json_init() { _J_OUT=""; }
json_add_string() {
  k="$1"; v="$(_j_esc "$2")"
  _J_OUT="${_J_OUT:+$_J_OUT,}\"$k\":\"$v\""
}
json_add_int() {
  k="$1"; v="$2"
  _J_OUT="${_J_OUT:+$_J_OUT,}\"$k\":${v:-0}"
}
json_add_boolean() {
  k="$1"; v="$2"
  b="false"; [ "$v" = "1" ] && b="true"
  _J_OUT="${_J_OUT:+$_J_OUT,}\"$k\":$b"
}
json_add_array() { _J_OUT="${_J_OUT:+$_J_OUT,}\"$1\":["; }
json_close_array() { _J_OUT="${_J_OUT}]"; }
json_add_object() { _J_OUT="${_J_OUT}{"; }
json_close_object() { _J_OUT="${_J_OUT}}"; }
json_dump() { printf "{%s}\n" "$_J_OUT"; }
json_load() { _J_IN="$1"; }
json_get_var() {
  _var="$1"; _key="$2"; _def="${3:-}"
  _val="$(printf "%s" "$_J_IN" | sed -n "s/.*\"${_key}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" | head -n 1)"
  if [ -z "$_val" ]; then
    _val="$(printf "%s" "$_J_IN" | sed -n "s/.*\"${_key}\"[[:space:]]*:[[:space:]]*\([0-9a-zA-Z]*\).*/\1/p" | head -n 1)"
  fi
  [ -z "$_val" ] && _val="$_def"
  eval "${_var}=\"\$_val\""
}
EOF

  # Stateful file-backed uci mock
  cat > /usr/sbin/uci <<'"'"'EOF'"'"'
#!/bin/sh
DB="/tmp/mockdb/uci"
mkdir -p "$DB"
[ "$1" = "-q" ] && shift
cmd="$1"; shift || true
case "$cmd" in
  get)
    key="$1"
    f="$DB/$(printf "%s" "$key" | tr "/." "__")"
    [ -f "$f" ] && cat "$f" || exit 1
    ;;
  set)
    kv="$1"
    k="${kv%%=*}"
    v="${kv#*=}"
    printf "%s" "$v" > "$DB/$(printf "%s" "$k" | tr "/." "__")"
    echo "UCI_SET:$kv" >> /tmp/mockdb/calls.log
    ;;
  add_list)
    kv="$1"
    k="${kv%%=*}"; v="${kv#*=}"
    echo "$v" >> "$DB/$(printf "%s" "$k" | tr "/." "__")"
    echo "UCI_ADD_LIST:$kv" >> /tmp/mockdb/calls.log
    ;;
  del_list)
    kv="$1"
    k="${kv%%=*}"; v="${kv#*=}"
    f="$DB/$(printf "%s" "$k" | tr "/." "__")"
    [ -f "$f" ] && { grep -Fxv "$v" "$f" > "$f.t" || true; mv "$f.t" "$f"; }
    ;;
  delete)
    k="$1"
    rm -f "$DB/$(printf "%s" "$k" | tr "/." "__")"
    echo "UCI_DEL:$k" >> /tmp/mockdb/calls.log
    ;;
  commit)
    echo "UCI_COMMIT:$1" >> /tmp/mockdb/calls.log
    ;;
  show)
    if [ "$1" = "network" ]; then
      echo "network.cfgbrlan=device"
      echo "network.cfgbrlan.name='\''br-lan'\''"
    fi
    ;;
esac
exit 0
EOF
  chmod +x /usr/sbin/uci
  export PATH="/usr/sbin:$PATH"

  for s in network firewall dnsmasq odhcpd travelmate; do
    cat > "/etc/init.d/$s" <<EOF
#!/bin/sh
echo "INIT_${s}:\$1" >> /tmp/mockdb/calls.log
exit 0
EOF
    chmod +x "/etc/init.d/$s"
  done
  cat > /usr/sbin/wifi <<'"'"'EOF'"'"'
#!/bin/sh
echo "WIFI:$1" >> /tmp/mockdb/calls.log
EOF
  chmod +x /usr/sbin/wifi
  mkdir -p /tmp/mockbin
  cat > /tmp/mockbin/arping <<'"'"'EOF'"'"'
#!/bin/sh
echo "ARPING:$*" >> /tmp/mockdb/calls.log
exit 0
EOF
  chmod +x /tmp/mockbin/arping
  export PATH="/tmp/mockbin:/usr/sbin:$PATH"
  cp /repo/luci-app-fieldmode/usr/sbin/field-mode.sh /usr/sbin/field-mode.sh
  chmod +x /usr/sbin/field-mode.sh

  # TEST 1: smart-dhcp-probe.sh blocks shell injection and writes strict JSON
  rm -f /tmp/pwned /tmp/dhcp_probe.json
  POA_SMART_DHCP_OUT=/tmp/dhcp_probe.json \
    ip="'"'"'; touch /tmp/pwned; '"'"'" \
    subnet="255.255.255.0" \
    router="192.168.1.1;touch /tmp/pwned" \
    dns="1.1.1.1 badtoken 8.8.8.8" \
    sh /repo/poa-command-center/usr/sbin/smart-dhcp-probe.sh bound
  [ ! -e /tmp/pwned ] || { echo "FAIL: shell injection executed"; exit 1; }
  grep -q "\"ip\":\"\"" /tmp/dhcp_probe.json || { echo "FAIL: bad IP not rejected: $(cat /tmp/dhcp_probe.json)"; exit 1; }
  grep -q "\"router\":\"\"" /tmp/dhcp_probe.json || { echo "FAIL: bad router not rejected"; exit 1; }
  grep -q "\"dns\":\"1.1.1.1 8.8.8.8\"" /tmp/dhcp_probe.json || { echo "FAIL: dns filter broken: $(cat /tmp/dhcp_probe.json)"; exit 1; }
  echo "[PASS] smart-dhcp-probe.sh rejects injection and outputs validated JSON"

  # Seed UCI mock for field-mode.sh
  mkdir -p /tmp/mockdb/uci
  : > /etc/config/fieldmode
  printf "global" > /tmp/mockdb/uci/fieldmode_global
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "192.168.8.1" > /tmp/mockdb/uci/network_lan_ipaddr
  printf "255.255.255.0" > /tmp/mockdb/uci/network_lan_netmask
  printf "eth0" > /tmp/mockdb/uci/network_cfgbrlan_ports
  printf "1" > /tmp/mockdb/uci/firewall_ot
  printf "1" > /tmp/mockdb/uci/firewall_lan_to_ot

  # TEST 2: field-mode.sh rejects 999.999.999.999
  if /usr/sbin/field-mode.sh apply krones_machine 999.999.999.999 255.255.255.0 "" "" 0 >/dev/null 2>&1; then
    echo "FAIL: field-mode accepted 999.999.999.999"; exit 1
  fi
  echo "[PASS] field-mode.sh rejects invalid IPv4 999.999.999.999"

  # TEST 3: field-mode.sh rejects /16 overlap with 192.168.8.1/24
  if /usr/sbin/field-mode.sh apply krones_line 192.168.0.240 255.255.0.0 192.168.0.1 "" 0 >/dev/null 2>&1; then
    echo "FAIL: field-mode missed /16 LAN overlap"; exit 1
  fi
  echo "[PASS] field-mode.sh rejects /16 subnet overlap with router LAN"

  # TEST 4: field-mode.sh rejects invalid CIDR in ot_routes
  if /usr/sbin/field-mode.sh apply krones_line 10.50.10.240 255.255.255.0 10.50.10.1 "10.50.0.0/99" 0 >/dev/null 2>&1; then
    echo "FAIL: field-mode accepted invalid CIDR /99"; exit 1
  fi
  echo "[PASS] field-mode.sh rejects invalid CIDR /99"

  # TEST 5: krones_line does NOT set network.ot.gateway and preserves gw/routes across switch_travel
  : > /tmp/mockdb/calls.log
  /usr/sbin/field-mode.sh apply krones_line 10.50.10.240 255.255.255.0 10.50.10.1 "10.50.0.0/16" 0 >/dev/null
  ! grep -q "UCI_SET:network.ot.gateway=" /tmp/mockdb/calls.log || { echo "FAIL: network.ot.gateway was set!"; exit 1; }
  grep -q "UCI_SET:network.ot_route_0.target=10.50.0.0/16" /tmp/mockdb/calls.log || { echo "FAIL: ot_route_0 missing"; exit 1; }
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  [ "$(uci get fieldmode.global.ot_gateway)" = "10.50.10.1" ] || { echo "FAIL: ot_gateway wiped on switch_travel"; exit 1; }
  [ "$(uci get fieldmode.global.ot_routes)" = "10.50.0.0/16" ] || { echo "FAIL: ot_routes wiped on switch_travel"; exit 1; }
  echo "[PASS] field-mode.sh omits network.ot.gateway and preserves ot_gateway/ot_routes across switch_travel"

  # TEST 6: Entering krones_l2 stops dnsmasq + odhcpd BEFORE network reload; leaving reverses order
  : > /tmp/mockdb/calls.log
  /usr/sbin/field-mode.sh apply krones_l2 "" "" "" "" 0 >/dev/null
  d_ln=$(grep -n "^INIT_dnsmasq:restart$" /tmp/mockdb/calls.log | head -n1 | cut -d: -f1)
  o_ln=$(grep -n "^INIT_odhcpd:stop$" /tmp/mockdb/calls.log | head -n1 | cut -d: -f1)
  n_ln=$(grep -n "^INIT_network:reload$" /tmp/mockdb/calls.log | head -n1 | cut -d: -f1)
  [ -n "$d_ln" ] && [ -n "$o_ln" ] && [ -n "$n_ln" ] && [ "$d_ln" -lt "$n_ln" ] && [ "$o_ln" -lt "$n_ln" ] || {
    echo "FAIL: bad krones_l2 entry order:"; cat /tmp/mockdb/calls.log; exit 1;
  }
  : > /tmp/mockdb/calls.log
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  n_ln=$(grep -n "^INIT_network:reload$" /tmp/mockdb/calls.log | head -n1 | cut -d: -f1)
  d_ln=$(grep -n "^INIT_dnsmasq:restart$" /tmp/mockdb/calls.log | head -n1 | cut -d: -f1)
  o_ln=$(grep -n "^INIT_odhcpd:restart$" /tmp/mockdb/calls.log | head -n1 | cut -d: -f1)
  [ -n "$n_ln" ] && [ -n "$d_ln" ] && [ -n "$o_ln" ] && [ "$n_ln" -lt "$d_ln" ] && [ "$n_ln" -lt "$o_ln" ] || {
    echo "FAIL: bad krones_l2 exit order:"; cat /tmp/mockdb/calls.log; exit 1;
  }
  echo "[PASS] field-mode.sh enforces safe DHCPv4/v6/RA sequencing on krones_l2 enter & exit"

  # TEST 7: luci.repeater validation (reject bad inputs, accept valid SSID)
  tab_ch="$(printf "\t")"
  out_ctrl=$(printf "{\"ssid\":\"bad%sssid\",\"encryption\":\"none\"}\n" "$tab_ch" | sh /repo/luci-app-repeater/usr/libexec/rpcd/luci.repeater call connect)
  printf "%s" "$out_ctrl" | grep -q "\"rc\":1" || { echo "FAIL: repeater accepted control char in SSID: $out_ctrl"; exit 1; }
  # Check 33-byte SSID
  out33=$(printf "%s\n" "{\"ssid\":\"123456789012345678901234567890123\",\"encryption\":\"none\"}" | sh /repo/luci-app-repeater/usr/libexec/rpcd/luci.repeater call connect)
  printf "%s" "$out33" | grep -q "\"rc\":1" || { echo "FAIL: repeater accepted 33-byte SSID: $out33"; exit 1; }
  out_ch=$(printf "%s\n" "{\"ssid\":\"Hotel\",\"encryption\":\"none\",\"channel\":\"99\"}" | sh /repo/luci-app-repeater/usr/libexec/rpcd/luci.repeater call connect)
  printf "%s" "$out_ch" | grep -q "\"rc\":1" || { echo "FAIL: repeater accepted channel 99"; exit 1; }
  out_enc=$(printf "%s\n" "{\"ssid\":\"Hotel\",\"encryption\":\"wep\"}" | sh /repo/luci-app-repeater/usr/libexec/rpcd/luci.repeater call connect)
  printf "%s" "$out_enc" | grep -q "\"rc\":1" || { echo "FAIL: repeater accepted wep"; exit 1; }
  out_mac=$(printf "%s\n" "{\"ssid\":\"Hotel\",\"encryption\":\"none\",\"macaddr\":\"not-a-mac\"}" | sh /repo/luci-app-repeater/usr/libexec/rpcd/luci.repeater call connect)
  printf "%s" "$out_mac" | grep -q "\"rc\":1" || { echo "FAIL: repeater accepted bad MAC"; exit 1; }
  out_pw=$(printf "%s\n" "{\"ssid\":\"Hotel\",\"encryption\":\"psk2\",\"password\":\"short\"}" | sh /repo/luci-app-repeater/usr/libexec/rpcd/luci.repeater call connect)
  printf "%s" "$out_pw" | grep -q "\"rc\":1" || { echo "FAIL: repeater accepted short password"; exit 1; }
  out_ok=$(printf "%s\n" "{\"ssid\":\"Hotel VIP 2.4G\",\"encryption\":\"psk2\",\"password\":\"validpass123\",\"channel\":\"6\"}" | sh /repo/luci-app-repeater/usr/libexec/rpcd/luci.repeater call connect)
  printf "%s" "$out_ok" | grep -q "\"rc\":0" || { echo "FAIL: repeater rejected valid SSID: $out_ok"; exit 1; }
  out_st=$(sh /repo/luci-app-repeater/usr/libexec/rpcd/luci.repeater call status)
  for fld in state wpa_state target_ssid gateway uptime last_event error_hint bssid key_mgmt; do
    printf "%s" "$out_st" | grep -q "\"${fld}\"" || { echo "FAIL: repeater status missing ${fld}: $out_st"; exit 1; }
  done
  echo "[PASS] luci.repeater validates SSID/encryption/channel/MAC/password and returns rich status JSON"

  # TEST 8: luci.fieldmode rejects invalid save_profile & probe inputs
  out_pr=$(printf "%s\n" "{\"ot_ip\":\"300.0.0.1\"}" | sh /repo/luci-app-fieldmode/usr/libexec/rpcd/luci.fieldmode call probe)
  printf "%s" "$out_pr" | grep -q "Invalid IP" || { echo "FAIL: fieldmode probe accepted 300.0.0.1: $out_pr"; exit 1; }
  out_sp=$(printf "%s\n" "{\"name\":\"Bad\",\"mode\":\"krones_line\",\"ot_ip\":\"10.0.0.2\",\"ot_netmask\":\"255.0.255.0\"}" | sh /repo/luci-app-fieldmode/usr/libexec/rpcd/luci.fieldmode call save_profile)
  printf "%s" "$out_sp" | grep -q "\"rc\":1" || { echo "FAIL: fieldmode save_profile accepted non-contiguous netmask: $out_sp"; exit 1; }
  out_sc=$(printf "%s\n" "{\"name\":\"Bad2\",\"mode\":\"krones_line\",\"ot_ip\":\"10.0.0.2\",\"ot_netmask\":\"255.255.255.0\",\"ot_routes\":\"10.0.0.0/99\"}" | sh /repo/luci-app-fieldmode/usr/libexec/rpcd/luci.fieldmode call save_profile)
  printf "%s" "$out_sc" | grep -q "\"rc\":1" || { echo "FAIL: fieldmode save_profile accepted /99 CIDR: $out_sc"; exit 1; }
  echo "[PASS] luci.fieldmode rejects invalid probe IPs and save_profile fields"
' sh "${SH_FILES[@]}"; then
  :
else
  fail "BusyBox ash syntax/functional test suite failed"
fi

# 7. Static invariants for ucode scripts and deduplication
if python3 - <<'PY'
import os, sys, re

errors = []
ucode_files = [
    "poa-command-center/usr/sbin/poa-smartd",
    "poa-command-center/usr/share/rpcd/ucode/luci.poaui",
    "poa-command-center/usr/libexec/rpcd/luci.poaui-diag",
    "luci-app-tailscale/usr/libexec/rpcd/luci.tailscale",
]

# Verify legacy duplicate files are gone
for forbidden in [
    "poa-command-center/usr/libexec/rpcd/luci.poaui",
    "poa-command-center/usr/libexec/rpcd/luci.fieldmode",
    "poa-command-center/usr/sbin/field-mode.sh",
    "poa-command-center/usr/libexec/rpcd/luci.tailscale",
]:
    if os.path.exists(forbidden):
        errors.append(f"Forbidden duplicate still exists: {forbidden}")

for path in ucode_files:
    txt = open(path, "r", encoding="utf-8").read()
    # Check bad non-greedy regexes /...*?.../ or /...+?.../
    for m in re.finditer(r"match\([^)]*?/[^/\n]*?[*+]\?", txt):
        errors.append(f"{path}: non-greedy regex unsupported in POSIX ERE: {m.group(0)[:60]}")
    if "NL80211_CHAN_WIDTH_" in txt:
        errors.append(f"{path}: references unexported NL80211_CHAN_WIDTH_* constant")
    if "\\x00" in txt:
        errors.append(f"{path}: contains \\x00 regex escape (use ord() instead)")
    code_lines = [l for l in txt.splitlines() if not l.lstrip().startswith("//")]
    code_no_comments = "\n".join(code_lines)
    if "pgrep -f" in code_no_comments:
        errors.append(f"{path}: contains pgrep -f self-match hazard")
    if re.search(r"\bundefined\b", code_no_comments):
        errors.append(f"{path}: uses JS 'undefined' (not declared in ucode strict mode)")
    if path.endswith("luci.tailscale") and "tailscale up --timeout" in code_no_comments:
        errors.append(f"{path}: must not invoke tailscale up --timeout (breaks simpleUp)")
    # Basic brace/paren/bracket balance check ignoring // comments, strings, and regex literals
    i, n = 0, len(txt)
    stack = []
    pairs = {"{": "}", "(": ")", "[": "]"}
    closers = set(pairs.values())
    in_str = None
    in_regex = False
    in_cc = False
    prev_sig = ""
    while i < n:
        ch = txt[i]
        if in_str:
            if ch == "\\":
                i += 2
                continue
            if ch == in_str:
                in_str = None
                prev_sig = "s"
        elif in_regex:
            if ch == "\\":
                i += 2
                continue
            if ch == "[":
                in_cc = True
            elif ch == "]":
                in_cc = False
            elif ch == "/" and not in_cc:
                in_regex = False
                prev_sig = "r"
        else:
            if ch == "/" and i + 1 < n and txt[i + 1] == "/":
                nl = txt.find("\n", i)
                i = n if nl == -1 else nl + 1
                continue
            if ch == "/" and prev_sig in ("", "(", ",", "=", ":", "[", "!", "&", "|", "?", ";", "{"):
                in_regex = True
                i += 1
                continue
            if ch in ("'", '"', "`"):
                in_str = ch
            elif ch in pairs:
                stack.append((pairs[ch], i))
                prev_sig = ch
            elif ch in closers:
                if not stack or stack[-1][0] != ch:
                    ln = txt.count("\n", 0, i) + 1
                    errors.append(f"{path}:{ln}: unmatched '{ch}'")
                    break
                stack.pop()
                prev_sig = ch
            elif not ch.isspace():
                prev_sig = ch
        i += 1
    if in_str:
        errors.append(f"{path}: unclosed string literal {in_str}")
    if in_regex:
        errors.append(f"{path}: unclosed regex literal")
    if stack:
        ln = txt.count("\n", 0, stack[-1][1]) + 1
        errors.append(f"{path}:{ln}: unclosed delimiter expecting '{stack[-1][0]}'")

# Check no hardcoded personal Tailscale IP in code
for dp, _, fns in os.walk("."):
    if dp.startswith("./.git") or dp.startswith("./out"):
        continue
    for fn in fns:
        if fn in ("UPGRADE_AUDIT.md", "TODO.md", "test-refactor.sh") or fn.endswith(".bin"):
            continue
        fp = os.path.join(dp, fn)
        try:
            content = open(fp, "r", encoding="utf-8").read()
        except Exception:
            continue
        if "100.100.10.10" in content:
            errors.append(f"{fp}: still contains hardcoded 100.100.10.10")

if errors:
    for e in errors:
        print("[FAIL]", e, file=sys.stderr)
    sys.exit(1)
print("[PASS] ucode static invariants & deduplication checks passed")
PY
then
  :
else
  fail "ucode static invariants check failed"
fi

# 8. Test rootfs staging script collision-free output
STAGE_TMP="$(mktemp -d /tmp/ar300m-stage-test.XXXXXX)"
if ./scripts/stage-rootfs-files.sh "$STAGE_TMP" >/dev/null; then
  if [ -e "$STAGE_TMP/usr/libexec/rpcd/luci.poaui" ]; then
    fail "stage-rootfs-files.sh staged legacy luci.poaui"
  elif [ -x "$STAGE_TMP/usr/libexec/rpcd/luci.poaui-diag" ] && [ -f "$STAGE_TMP/usr/share/rpcd/ucode/luci.poaui" ] && [ -f "$STAGE_TMP/lib/upgrade/keep.d/tailscale" ]; then
    pass "stage-rootfs-files.sh staged clean v3 tree with zero collisions"
  else
    fail "stage-rootfs-files.sh missing expected luci.poaui, luci.poaui-diag, or keep.d/tailscale"
  fi
else
  fail "stage-rootfs-files.sh failed"
fi
rm -rf "$STAGE_TMP"

if [ "$FAIL" -ne 0 ]; then
  echo "=== TEST SUITE FAILED ===" >&2
  exit 1
fi
echo "=== ALL REFACTOR CHECKS PASSED ==="
