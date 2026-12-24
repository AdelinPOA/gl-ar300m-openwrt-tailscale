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

# 1. Compile ar300m-guard.c with strict warnings as errors + run self-test + UBUS compile-check
TMP_BIN="$(mktemp /tmp/ar300m-guard-test.XXXXXX)"
STUB_DIR="$(mktemp -d /tmp/ar300m-ubus-stubs.XXXXXX)"
MIPS_BIN="$(mktemp /tmp/ar300m-guard-mips.XXXXXX)"
trap 'rm -rf "$TMP_BIN" "$STUB_DIR" "$MIPS_BIN"' EXIT
if gcc -O2 -Wall -Wextra -Werror package/ar300m-guard/src/ar300m-guard.c -o "$TMP_BIN"; then
  pass "ar300m-guard.c compiles cleanly with -Wall -Wextra -Werror (standalone)"
  if "$TMP_BIN" --self-test >/dev/null; then
    pass "ar300m-guard --self-test passed (LED priority, captive portal, button reversal, JSON escaping)"
  else
    fail "ar300m-guard --self-test failed"
  fi
else
  fail "ar300m-guard.c failed strict standalone compilation"
fi

# 1b. Compile-check AR300M_USE_UBUS=1 code path with strict -Wall -Wextra -Werror against stub headers (CI-safe)
mkdir -p "$STUB_DIR/libubox"
cat > "$STUB_DIR/libubox/utils.h" <<'EOF'
#ifndef _STUB_UTILS_H
#define _STUB_UTILS_H
#define ARRAY_SIZE(x) (sizeof(x) / sizeof((x)[0]))
#endif
EOF
cat > "$STUB_DIR/libubox/blobmsg.h" <<'EOF'
#ifndef _STUB_BLOBMSG_H
#define _STUB_BLOBMSG_H
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
enum blobmsg_type {
  BLOBMSG_TYPE_UNSPEC,
  BLOBMSG_TYPE_ARRAY,
  BLOBMSG_TYPE_TABLE,
  BLOBMSG_TYPE_STRING,
  BLOBMSG_TYPE_INT64,
  BLOBMSG_TYPE_INT32,
  BLOBMSG_TYPE_INT16,
  BLOBMSG_TYPE_INT8,
  BLOBMSG_TYPE_BOOL = BLOBMSG_TYPE_INT8,
  BLOBMSG_TYPE_DOUBLE
};
struct blob_attr { uint32_t id_len; char data[]; };
struct blob_buf { struct blob_attr *head; int buflen; void *buf; };
struct blobmsg_policy { const char *name; enum blobmsg_type type; };
static inline void *blob_data(const struct blob_attr *a) { return (void *)a->data; }
static inline size_t blob_len(const struct blob_attr *a) { return (size_t)a->id_len; }
int blob_buf_init(struct blob_buf *buf, int id);
void blob_buf_free(struct blob_buf *buf);
int blobmsg_type(const struct blob_attr *attr);
int blobmsg_parse(const struct blobmsg_policy *policy, int policy_len, struct blob_attr **tb, void *data, unsigned int len);
int blobmsg_add_u8(struct blob_buf *buf, const char *name, uint8_t val);
int blobmsg_add_u32(struct blob_buf *buf, const char *name, uint32_t val);
int blobmsg_add_u64(struct blob_buf *buf, const char *name, uint64_t val);
int blobmsg_add_string(struct blob_buf *buf, const char *name, const char *string);
void *blobmsg_open_table(struct blob_buf *buf, const char *name);
void blobmsg_close_table(struct blob_buf *buf, void *cookie);
void *blobmsg_open_array(struct blob_buf *buf, const char *name);
void blobmsg_close_array(struct blob_buf *buf, void *cookie);
bool blobmsg_get_bool(struct blob_attr *attr);
char *blobmsg_get_string(struct blob_attr *attr);
int64_t blobmsg_cast_s64(struct blob_attr *attr);
#endif
EOF
cat > "$STUB_DIR/libubox/uloop.h" <<'EOF'
#ifndef _STUB_ULOOP_H
#define _STUB_ULOOP_H
#include <sys/types.h>
#include <stdbool.h>
#include <stdint.h>
#define ULOOP_READ (1 << 0)
#define ULOOP_WRITE (1 << 1)
struct uloop_fd;
struct uloop_timeout;
struct uloop_process;
typedef void (*uloop_fd_handler)(struct uloop_fd *u, unsigned int events);
typedef void (*uloop_timeout_handler)(struct uloop_timeout *t);
typedef void (*uloop_process_handler)(struct uloop_process *c, int ret);
struct uloop_fd { uloop_fd_handler cb; int fd; bool eof; bool error; bool registered; uint8_t flags; };
struct uloop_timeout { bool pending; uloop_timeout_handler cb; };
struct uloop_process { bool pending; uloop_process_handler cb; pid_t pid; };
int uloop_init(void);
int uloop_run(void);
void uloop_done(void);
void uloop_end(void);
int uloop_fd_add(struct uloop_fd *sock, unsigned int flags);
int uloop_fd_delete(struct uloop_fd *sock);
int uloop_timeout_set(struct uloop_timeout *timeout, int msecs);
int uloop_timeout_cancel(struct uloop_timeout *timeout);
int uloop_process_add(struct uloop_process *p);
#endif
EOF
cat > "$STUB_DIR/libubus.h" <<'EOF'
#ifndef _STUB_LIBUBUS_H
#define _STUB_LIBUBUS_H
#include <libubox/blobmsg.h>
#include <libubox/uloop.h>
#include <libubox/utils.h>
#include <stdint.h>
#define UBUS_STATUS_OK 0
struct ubus_context;
struct ubus_object;
struct ubus_request_data;
struct ubus_event_handler;
typedef int (*ubus_handler_t)(struct ubus_context *ctx, struct ubus_object *obj, struct ubus_request_data *req, const char *method, struct blob_attr *msg);
typedef void (*ubus_event_handler_t)(struct ubus_context *ctx, struct ubus_event_handler *ev, const char *type, struct blob_attr *msg);
typedef void (*ubus_connect_handler_t)(struct ubus_context *ctx);
struct ubus_method { const char *name; ubus_handler_t handler; unsigned long mask; unsigned long tags; const struct blobmsg_policy *policy; int n_policy; };
struct ubus_object_type { const char *name; uint32_t id; const struct ubus_method *methods; int n_methods; };
struct ubus_object { const char *name; uint32_t id; const char *path; struct ubus_object_type *type; const struct ubus_method *methods; int n_methods; };
struct ubus_event_handler { struct ubus_object obj; ubus_event_handler_t cb; };
struct ubus_context { int dummy; };
struct ubus_auto_conn { struct ubus_context ctx; struct uloop_timeout timer; const char *path; ubus_connect_handler_t cb; };
#define UBUS_OBJECT_TYPE(_name, _methods) { .name = _name, .id = 0, .methods = _methods, .n_methods = ARRAY_SIZE(_methods) }
#define UBUS_METHOD(_name, _handler, _policy) { .name = _name, .handler = _handler, .mask = 0, .tags = 0, .policy = _policy, .n_policy = ARRAY_SIZE(_policy) }
#define UBUS_METHOD_NOARG(_name, _handler) { .name = _name, .handler = _handler, .mask = 0, .tags = 0, .policy = NULL, .n_policy = 0 }
void ubus_auto_connect(struct ubus_auto_conn *conn);
void ubus_auto_shutdown(struct ubus_auto_conn *conn);
int ubus_add_object(struct ubus_context *ctx, struct ubus_object *obj);
int ubus_remove_object(struct ubus_context *ctx, struct ubus_object *obj);
int ubus_send_reply(struct ubus_context *ctx, struct ubus_request_data *req, struct blob_attr *msg);
int ubus_send_event(struct ubus_context *ctx, const char *id, struct blob_attr *data);
int ubus_register_event_handler(struct ubus_context *ctx, struct ubus_event_handler *ev, const char *pattern);
int ubus_unregister_event_handler(struct ubus_context *ctx, struct ubus_event_handler *ev);
const char *ubus_strerror(int error);
#endif
EOF
if gcc -O2 -Wall -Wextra -Werror -DAR300M_USE_UBUS=1 -I"$STUB_DIR" -c package/ar300m-guard/src/ar300m-guard.c -o "$STUB_DIR/ar300m-guard.o"; then
  pass "ar300m-guard.c compiles cleanly with -Wall -Wextra -Werror -DAR300M_USE_UBUS=1 (stub headers)"
else
  fail "ar300m-guard.c failed AR300M_USE_UBUS=1 stub compile-check"
fi

# 1c. When OpenWrt MIPS toolchain + staging_dir exist locally, cross-compile & link against real libubus + libubox
MIPS_CC="$(find out/openwrt-work-nor/openwrt/staging_dir/toolchain-mips_24kc_gcc-*/bin -maxdepth 1 -name 'mips-openwrt-linux-musl-gcc' 2>/dev/null | head -n 1 || true)"
MIPS_INC="out/openwrt-work-nor/openwrt/staging_dir/target-mips_24kc_musl/usr/include"
MIPS_LIB="out/openwrt-work-nor/openwrt/staging_dir/target-mips_24kc_musl/usr/lib"
if [ -n "$MIPS_CC" ] && [ -f "$MIPS_INC/libubus.h" ] && [ -d "$MIPS_LIB" ]; then
  if STAGING_DIR="$REPO_ROOT/out/openwrt-work-nor/openwrt/staging_dir" \
    "$MIPS_CC" -Os -flto -Wall -Wextra -Werror -DAR300M_USE_UBUS=1 \
      -I"$REPO_ROOT/$MIPS_INC" -L"$REPO_ROOT/$MIPS_LIB" -Wl,-rpath-link,"$REPO_ROOT/$MIPS_LIB" \
      package/ar300m-guard/src/ar300m-guard.c -o "$MIPS_BIN" -lubus -lubox; then
    pass "ar300m-guard.c cross-compiles & links cleanly against OpenWrt libubus+libubox (MIPS)"
  else
    fail "ar300m-guard.c failed OpenWrt MIPS libubus+libubox cross-compile"
  fi
else
  pass "Skipping local MIPS cross-compile (OpenWrt staging_dir not present)"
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
  files/usr/lib/poa/control.sh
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
  mkdir -p /usr/share/libubox /usr/lib/poa /etc/config /etc/init.d /usr/sbin /var/lock /tmp/run /tmp/mockdb /tmp/mockbin
  cp /repo/files/usr/lib/poa/control.sh /usr/lib/poa/control.sh
  chmod 0644 /usr/lib/poa/control.sh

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

  for s in network firewall dnsmasq odhcpd travelmate tailscale ar300m-guard poa-smartmode; do
    cat > "/etc/init.d/$s" <<EOF
#!/bin/sh
if [ "$s" = "network" ]; then
  echo "NET_START:\$\$" >> /tmp/mockdb/calls.log
  if [ -e /proc/self/fd/9 ]; then
    echo "FD9_LEAKED" >> /tmp/mockdb/calls.log
  else
    echo "FD9_CLOSED" >> /tmp/mockdb/calls.log
  fi
  if [ -f /tmp/mockdb/slow_net ]; then
    sleep 0.3
  fi
  echo "NET_END:\$\$" >> /tmp/mockdb/calls.log
fi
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
  cat > /tmp/mockbin/arping <<'"'"'EOF'"'"'
#!/bin/sh
echo "ARPING:$*" >> /tmp/mockdb/calls.log
exit 0
EOF
  chmod +x /tmp/mockbin/arping
  cat > /tmp/mockbin/logger <<'"'"'EOF'"'"'
#!/bin/sh
echo "LOG:$*" >> /tmp/mockdb/calls.log
exit 0
EOF
  chmod +x /tmp/mockbin/logger
  cat > /tmp/mockbin/ip <<'"'"'EOF'"'"'
#!/bin/sh
exit 0
EOF
  chmod +x /tmp/mockbin/ip
  cat > /tmp/mockbin/udhcpc <<'"'"'EOF'"'"'
#!/bin/sh
if [ -f /tmp/mockdb/dhcp_offer ] && [ -n "${POA_SMART_DHCP_OUT:-}" ]; then
  cp /tmp/mockdb/dhcp_offer "$POA_SMART_DHCP_OUT"
fi
exit 0
EOF
  chmod +x /tmp/mockbin/udhcpc
  export PATH="/tmp/mockbin:/usr/sbin:$PATH"
  cp /repo/luci-app-fieldmode/usr/sbin/field-mode.sh /usr/sbin/field-mode.sh
  chmod +x /usr/sbin/field-mode.sh
  cp /repo/poa-command-center/usr/sbin/smart-mode.sh /usr/sbin/smart-mode.sh
  chmod +x /usr/sbin/smart-mode.sh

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

  # TEST 9: Concurrent field-mode.sh serialization (zero interleaved network reloads)
  : > /tmp/mockdb/calls.log
  : > /tmp/mockdb/slow_net
  rm -f /tmp/run/poa-state.json /var/lock/poa-control.lock.owner
  /usr/sbin/field-mode.sh apply krones_machine 192.168.0.240 255.255.255.0 "" "" 0 >/dev/null &
  p1=$!
  /usr/sbin/field-mode.sh switch_travel >/dev/null &
  p2=$!
  wait "$p1"
  wait "$p2"
  rm -f /tmp/mockdb/slow_net
  # Check that NET_START lines alternate strictly with NET_END lines
  seq_ok="$(grep -E "^NET_(START|END):" /tmp/mockdb/calls.log | awk -F: "
    NR % 2 == 1 { if (\$1 != \"NET_START\") bad=1; pid=\$2 }
    NR % 2 == 0 { if (\$1 != \"NET_END\" || \$2 != pid) bad=1 }
    END { if (NR != 4 || bad) print \"BAD\"; else print \"OK\" }
  ")"
  [ "$seq_ok" = "OK" ] || { echo "FAIL: concurrent field-mode.sh interleaved:"; cat /tmp/mockdb/calls.log; exit 1; }
  [ ! -e /var/lock/poa-control.lock.owner ] || { echo "FAIL: stale control lock owner left behind"; exit 1; }
  echo "[PASS] concurrent field-mode.sh calls serialize with zero interleaving and clean lock release"

  # TEST 10: Lock contention timeout (field-mode rc=1, smart-mode non-blocking exit without mutating state)
  : > /tmp/mockdb/calls.log
  printf "{\"schema_version\":1,\"mode\":\"krones_machine\",\"manual_override\":true}\n" > /tmp/run/poa-state.json
  printf "krones_machine" > /tmp/mockdb/uci/fieldmode_global_mode
  (
    exec 9>/var/lock/poa-control.lock
    flock -x 9
    sleep 2
  ) &
  holder_pid=$!
  sleep 0.1
  if POA_LOCK_TIMEOUT=0 /usr/sbin/field-mode.sh switch_travel >/dev/null 2>&1; then
    echo "FAIL: field-mode.sh ignored held control lock"; wait "$holder_pid"; exit 1
  fi
  /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  wait "$holder_pid"
  [ "$(uci get fieldmode.global.mode)" = "krones_machine" ] || { echo "FAIL: mode mutated under held lock"; exit 1; }
  [ ! -s /tmp/mockdb/calls.log ] || { echo "FAIL: side effects ran under held lock:"; cat /tmp/mockdb/calls.log; exit 1; }
  echo "[PASS] lock contention blocks field-mode.sh (rc=1) and skips smart-mode.sh without mutation"

  # TEST 11: Lock inheritance (smart-mode -> field-mode) without deadlock + FD 9 closed in service daemons
  : > /tmp/mockdb/calls.log
  printf "krones_machine" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "auto" > /tmp/mockdb/uci/poaui_smart_policy
  printf "1" > /tmp/mockdb/uci/poaui_smart_revert_unplug
  printf "{\"schema_version\":1,\"mode\":\"krones_machine\",\"manual_override\":false}\n" > /tmp/run/poa-state.json
  printf "0\n" > /tmp/mockdb/carrier
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  [ "$(uci get fieldmode.global.mode)" = "travel" ] || { echo "FAIL: smart-mode did not revert with manual_override=false"; cat /tmp/mockdb/calls.log; exit 1; }
  grep -q "^FD9_CLOSED$" /tmp/mockdb/calls.log || { echo "FAIL: FD 9 leaked into /etc/init.d/network!"; cat /tmp/mockdb/calls.log; exit 1; }
  ! grep -q "^FD9_LEAKED$" /tmp/mockdb/calls.log || { echo "FAIL: FD 9 leaked into child daemon!"; exit 1; }
  echo "[PASS] smart-mode.sh -> field-mode.sh inherits lock cleanly and closes FD 9 for daemons"

  # TEST 12: Manual override immunity (unplug AND DHCP offer under policy=auto keep OT mode)
  printf "krones_machine" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "{\"schema_version\":1,\"mode\":\"krones_machine\",\"manual_override\":true,\"switch_pos\":\"right\"}\n" > /tmp/run/poa-state.json
  printf "0\n" > /tmp/mockdb/carrier
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  [ "$(uci get fieldmode.global.mode)" = "krones_machine" ] || { echo "FAIL: manual_override violated on unplug"; exit 1; }
  grep -q "\"manual_override\":true" /tmp/run/poa-state.json || { echo "FAIL: manual_override lost after report_smart: $(cat /tmp/run/poa-state.json)"; exit 1; }
  grep -q "Kept manual mode" /tmp/run/poa-state.json || { echo "FAIL: missing kept-manual advisory on unplug: $(cat /tmp/run/poa-state.json)"; exit 1; }
  printf "1\n" > /tmp/mockdb/carrier
  printf "{\"ip\":\"10.20.30.40\",\"subnet\":\"255.255.255.0\",\"router\":\"10.20.30.1\",\"dns\":\"1.1.1.1\"}\n" > /tmp/mockdb/dhcp_offer
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  rm -f /tmp/mockdb/dhcp_offer
  [ "$(uci get fieldmode.global.mode)" = "krones_machine" ] || { echo "FAIL: manual_override violated on DHCP offer"; exit 1; }
  grep -q "Kept manual mode" /tmp/run/poa-state.json || { echo "FAIL: missing kept-manual advisory on DHCP: $(cat /tmp/run/poa-state.json)"; exit 1; }
  echo "[PASS] manual_override blocks smart-mode auto-revert on both unplug and DHCP WAN offer"

  # TEST 13: BTN_0/BTN_1 ubus fast-path + ignored released + fallback rapid-reversal convergence
  : > /tmp/mockdb/calls.log
  cat > /tmp/mockbin/ubus <<'"'"'EOF'"'"'
#!/bin/sh
echo "UBUS:$*" >> /tmp/mockdb/calls.log
exit 0
EOF
  chmod +x /tmp/mockbin/ubus
  ACTION=released sh /repo/luci-app-fieldmode/etc/rc.button/BTN_0
  [ ! -s /tmp/mockdb/calls.log ] || { echo "FAIL: BTN_0 reacted to released action"; exit 1; }
  ACTION=pressed sh /repo/luci-app-fieldmode/etc/rc.button/BTN_0
  grep -q "poa.guard button_event {\"button\":\"BTN_0\",\"action\":\"pressed\"}" /tmp/mockdb/calls.log || {
    echo "FAIL: BTN_0 did not call poa.guard button_event:"; cat /tmp/mockdb/calls.log; exit 1;
  }
  # Now simulate poa.guard unavailable -> debounced fallback rapid reversal (BTN_0 then BTN_1)
  cat > /tmp/mockbin/ubus <<'"'"'EOF'"'"'
#!/bin/sh
exit 1
EOF
  chmod +x /tmp/mockbin/ubus
  rm -f /tmp/run/poa-btn-desired /tmp/run/poa-state.json /var/lock/poa-btn-worker.lock
  printf "krones_machine" > /tmp/mockdb/uci/fieldmode_global_mode
  POA_BTN_DEBOUNCE_US=200000 ACTION=pressed sh /repo/luci-app-fieldmode/etc/rc.button/BTN_0
  sleep 0.05
  POA_BTN_DEBOUNCE_US=200000 ACTION=pressed sh /repo/luci-app-fieldmode/etc/rc.button/BTN_1
  # Wait up to 3s for debounced worker to converge to travel
  w=0
  while [ "$w" -lt 30 ]; do
    if [ "$(uci get fieldmode.global.mode)" = "travel" ] && [ -s /tmp/run/poa-state.json ] && grep -q "\"manual_override\":false" /tmp/run/poa-state.json; then
      break
    fi
    sleep 0.1
    w=$((w + 1))
  done
  [ "$(uci get fieldmode.global.mode)" = "travel" ] || { echo "FAIL: button fallback did not converge to travel (got $(uci get fieldmode.global.mode))"; exit 1; }
  grep -q "\"manual_override\":false" /tmp/run/poa-state.json || { echo "FAIL: button fallback did not clear manual_override: $(cat /tmp/run/poa-state.json)"; exit 1; }
  rm -f /tmp/mockbin/ubus
  echo "[PASS] BTN_0/BTN_1 use poa.guard ubus fast-path, ignore released, and converge on rapid fallback reversal"

  # TEST 14: luci.fieldmode save_profile respects Tier-1 control lock
  (
    exec 9>/var/lock/poa-control.lock
    flock -x 9
    sleep 2
  ) &
  holder_pid=$!
  sleep 0.1
  out_lk="$(POA_LOCK_TIMEOUT=0 sh /repo/luci-app-fieldmode/usr/libexec/rpcd/luci.fieldmode call save_profile <<'"'"'EOF'"'"'
{"name":"LockTest","mode":"krones_machine","ot_ip":"10.90.0.240","ot_netmask":"255.255.255.0"}
EOF
)"
  wait "$holder_pid"
  printf "%s" "$out_lk" | grep -q "\"rc\":1" || { echo "FAIL: save_profile ignored held control lock: $out_lk"; exit 1; }
  echo "[PASS] luci.fieldmode save_profile fails cleanly when control lock is held"

  # TEST 15: 99-ar300m-ultimate preserves custom sysupgrade config while initializing stock defaults
  rm -rf /tmp/mockdb/uci
  mkdir -p /tmp/mockdb/uci
  printf "OpenWrt" > /tmp/mockdb/uci/system_@system[0]_hostname
  printf "UTC" > /tmp/mockdb/uci/system_@system[0]_zonename
  printf "lz4" > /tmp/mockdb/uci/system_@system[0]_zram_comp_algo
  printf "192.168.1.1" > /tmp/mockdb/uci/network_lan_ipaddr
  printf "3" > /tmp/mockdb/uci/uhttpd_main_max_requests
  sh /repo/files/etc/uci-defaults/99-ar300m-ultimate
  [ "$(uci get system.@system[0].hostname)" = "GL-AR300M" ] || { echo "FAIL: fresh hostname not initialized"; exit 1; }
  [ "$(uci get system.@system[0].zram_comp_algo)" = "lzo-rle" ] || { echo "FAIL: lz4 not migrated to lzo-rle"; exit 1; }
  [ "$(uci get network.lan.ipaddr)" = "192.168.8.1" ] || { echo "FAIL: fresh LAN IP not set to 192.168.8.1"; exit 1; }
  [ "$(uci get uhttpd.main.max_requests)" = "6" ] || { echo "FAIL: max_requests not raised to 6"; exit 1; }
  # Now simulate config-preserving sysupgrade with custom user overrides + WireGuard wg0
  printf "Krones-Field-07" > /tmp/mockdb/uci/system_@system[0]_hostname
  printf "192.168.50.1" > /tmp/mockdb/uci/network_lan_ipaddr
  printf "interface" > /tmp/mockdb/uci/network_wg0
  printf "wireguard" > /tmp/mockdb/uci/network_wg0_proto
  printf "12" > /tmp/mockdb/uci/uhttpd_main_max_requests
  printf "0" > /tmp/mockdb/uci/uhttpd_main_redirect_https
  sh /repo/files/etc/uci-defaults/99-ar300m-ultimate
  [ "$(uci get system.@system[0].hostname)" = "Krones-Field-07" ] || { echo "FAIL: custom hostname clobbered!"; exit 1; }
  [ "$(uci get network.lan.ipaddr)" = "192.168.50.1" ] || { echo "FAIL: custom LAN IP clobbered!"; exit 1; }
  [ "$(uci get network.wg0.proto)" = "wireguard" ] || { echo "FAIL: WireGuard wg0 config clobbered!"; exit 1; }
  [ "$(uci get uhttpd.main.max_requests)" = "12" ] || { echo "FAIL: custom max_requests lowered!"; exit 1; }
  [ "$(uci get uhttpd.main.redirect_https)" = "0" ] || { echo "FAIL: custom redirect_https clobbered!"; exit 1; }
  echo "[PASS] 99-ar300m-ultimate initializes stock defaults and preserves user sysupgrade overrides"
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

# Verify keep.d preserves all custom configs without duplicating stock OpenWrt keep.d entries
keep_dir = "files/lib/upgrade/keep.d"
keep_entries = []
for fn in sorted(os.listdir(keep_dir)):
    fp = os.path.join(keep_dir, fn)
    if not os.path.isfile(fp):
        continue
    for line in open(fp, "r", encoding="utf-8"):
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        keep_entries.append(s)

for req in ["/etc/tailscale/", "/etc/config/fieldmode", "/etc/config/poaui", "/etc/wireguard/"]:
    if req not in keep_entries:
        errors.append(f"keep.d missing required preservation path: {req}")

stock_dups = {
    "/etc/config/",
    "/etc/config/network",
    "/etc/config/system",
    "/etc/dropbear/",
    "/etc/hosts",
    "/etc/passwd",
    "/etc/shadow",
    "/etc/nftables.d/",
    "/etc/dnsmasq.d/",
    "/etc/uhttpd.crt",
    "/etc/uhttpd.key",
    "/etc/sysctl.conf",
    "/etc/rc.local",
}
for entry in keep_entries:
    if entry in stock_dups:
        errors.append(f"keep.d duplicates stock OpenWrt path: {entry}")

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
  elif [ -x "$STAGE_TMP/usr/libexec/rpcd/luci.poaui-diag" ] && \
       [ -f "$STAGE_TMP/usr/share/rpcd/ucode/luci.poaui" ] && \
       [ -f "$STAGE_TMP/usr/lib/poa/control.sh" ] && \
       [ -f "$STAGE_TMP/lib/upgrade/keep.d/tailscale" ] && \
       [ -f "$STAGE_TMP/lib/upgrade/keep.d/poa-control" ]; then
    pass "stage-rootfs-files.sh staged clean v3/v4 tree with zero collisions"
  else
    fail "stage-rootfs-files.sh missing expected luci.poaui, luci.poaui-diag, control.sh, or keep.d files"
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
