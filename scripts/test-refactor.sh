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
UCTEST_DIR="$(mktemp -d /tmp/ar300m-ucode-test.XXXXXX)"
trap 'rm -rf "$TMP_BIN" "$STUB_DIR" "$MIPS_BIN" "$UCTEST_DIR"' EXIT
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

# Detections asked for during a mode switch: run the real handlers with a fake smart-mode.sh
GT="$STUB_DIR/guard-test"
mkdir -p "$GT/leds"
# shellcheck disable=SC2016 # the written script expands these
printf '#!/bin/sh\nprintf "%%s;" "$*" >> "$POA_TEST_LOG"\n' > "$GT/smart-mode.sh"
chmod +x "$GT/smart-mode.sh"
if gcc -O2 -Wall -Wextra -Werror -DAR300M_USE_UBUS=1 -I"$STUB_DIR" scripts/testdata/test-guard-detect.c -o "$GT/run" &&
  env POA_TEST_LOG="$GT/log" POA_SMARTMODE_BIN="$GT/smart-mode.sh" POA_FIELDMODE_BIN=/bin/false POA_DNSMASQ_INIT=/bin/true \
    POA_CONTROL_LOCK="$GT/control.lock" POA_STATE_LOCK="$GT/state.lock" POA_STATE_FILE="$GT/state.json" POA_LED_BASE="$GT/leds/x" \
    POA_CARRIER_FILE="$GT/none" POA_ROUTE_FILE="$GT/none" POA_FIELDMODE_CFG="$GT/none" POA_POAUI_CFG="$GT/none" \
    POA_TS_STOP_FLAG="$GT/none" POA_SPLIT_DNS_FILE="$GT/split" POA_DNSMASQ_PID_DIR="$GT" "$GT/run"; then
  pass "Guard: a detection asked for during a switch waits for the lock; after a failed switch it only suggests"
  pass "Guard: online after the sign-in, also where the hotel keeps 1.1.1.1 for itself"
else
  fail "Guard mishandles detections asked for during a switch, or the internet check"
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
  files/etc/init.d/poa-split-dns \
  files/etc/init.d/poa-l2-guard \
  files/etc/init.d/poa-uplink \
  files/usr/sbin/poa-uplinkd \
  files/etc/init.d/poa-lan-guard \
  files/usr/sbin/poa-lan-guard \
  files/etc/init.d/poa-restarts \
  files/usr/sbin/poa-restarts \
  files/lib/netifd/proto/otstatic.sh \
  files/etc/uci-defaults/99-ar300m-ultimate \
  package/ar300m-guard/files/ar300m-guard.init \
  luci-app-fieldmode/etc/rc.button/BTN_0 \
  luci-app-fieldmode/etc/rc.button/BTN_1 \
  luci-app-fieldmode/usr/sbin/field-mode.sh \
  poa-command-center/etc/init.d/poa-smartmode \
  poa-command-center/usr/sbin/poa-smartd \
  poa-command-center/usr/sbin/smart-mode.sh \
  poa-command-center/usr/sbin/smart-dhcp-probe.sh \
  scripts/stage-rootfs-files.sh \
  scripts/make-release.sh \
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
  poa-command-center/www/poa/ndc.js \
  poa-command-center/www/poa/app.js \
  poa-command-center/www/poa/home-state.js \
  poa-command-center/www/poa/home.js \
  poa-command-center/www/poa/line-state.js \
  poa-command-center/www/poa/line.js \
  poa-command-center/www/poa/settings-state.js \
  poa-command-center/www/poa/settings.js \
  poa-command-center/www/poa/tools-state.js \
  poa-command-center/www/poa/tools.js \
  poa-command-center/www/poa/setup.js \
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

if node scripts/test-home-state.js; then
  pass "Home page: every situation shows the right status and next step"
else
  fail "Home page status test failed"
fi

if node scripts/test-line-state.js; then
  pass "Line page: every situation shows the right status and next step"
else
  fail "Line page status test failed"
fi

if node scripts/test-settings-state.js; then
  pass "Settings page: every situation is described right, and saves send only what they should"
else
  fail "Settings page test failed"
fi

if node scripts/test-tools-state.js; then
  pass "Tools page: health, services, test results and the log are described right"
else
  fail "Tools page test failed"
fi

# 3b. Krones NDC parser unit tests (EN /25 xlsx, DE /24 xlsx, CSV, non-false-match on "filling tech.")
if python3 - "$UCTEST_DIR" <<'PY'
import os, sys, zipfile
tmp = sys.argv[1]

def write_xlsx(path, shared_strings, rows_data):
    ss_xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    for s in shared_strings:
        esc = s.replace("&","&amp;").replace("<","&lt;").replace(">","&gt;")
        ss_xml += f"<si><t>{esc}</t></si>"
    ss_xml += "</sst>"
    s_idx = {s: i for i, s in enumerate(shared_strings)}
    sh_xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    for r_num, vals in rows_data:
        sh_xml += f'<row r="{r_num}">'
        for c_i, v in enumerate(vals):
            if v == "":
                continue
            col = chr(ord("A") + c_i)
            idx = s_idx[v]
            sh_xml += f'<c r="{col}{r_num}" t="s"><v>{idx}</v></c>'
        sh_xml += "</row>"
    sh_xml += "</sheetData></worksheet>"
    wb_xml = '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Export" sheetId="1" r:id="rId1"/></sheets></workbook>'
    rels_xml = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("xl/workbook.xml", wb_xml)
        z.writestr("xl/_rels/workbook.xml.rels", rels_xml)
        z.writestr("xl/sharedStrings.xml", ss_xml)
        z.writestr("xl/worksheets/sheet1.xml", sh_xml)

en_rows = [
    (1, ["Customername", "PJSC TEST BREWERY", "", ""]),
    (2, ["Location", "Kyiv", "", ""]),
    (3, ["Plant nr", "C123456", "", ""]),
    (4, ["Description", "Can Line 1", "", ""]),
    (6, ["Subnet ID", "10.245.16.128", "", ""]),
    (7, ["Subnet mask", "255.255.255.128", "", ""]),
    (8, ["Default gateway", "10.245.16.129", "", ""]),
    (9, ["VLAN ID", "16", "", ""]),
    (11, ["Virtual IP", "Real IP", "Equipment", "Machine description", "Description", "Hostname"]),
    (12, ["10.245.16.129", "10.245.16.129", "K1", "Cisco IE3300", "Switch - Ethernet", "K1-SWI01"]),
    (13, ["10.245.16.130", "10.245.16.130", "K1", "Cisco R1111", "VPN-Router", "K1-ROU01"]),
    (14, ["10.245.16.143", "10.245.16.143", "K2", "Can filler", "main control", "K2-PLC01"]),
    (15, ["10.245.16.144", "10.245.16.144", "K2", "Can filler", "Touch-PC", "K2-HMI01"]),
    (16, ["10.245.16.156", "10.245.16.156", "K3", "Special machine filling tech. (secondary) OEM", "main control", ""]),
    (17, ["10.245.16.230", "10.245.16.230", "", "", "OEM10-CIP-Plant", ""]),
    (18, ["10.245.16.245", "10.245.16.245", "", "", "Service technician", ""]),
    (19, ["10.245.16.246", "10.245.16.246", "", "", "Service technician", ""]),
]
en_ss = sorted({v for _, vals in en_rows for v in vals if v != ""})
write_xlsx(os.path.join(tmp, "ndc_en.xlsx"), en_ss, en_rows)

de_rows = [
    (1, ["Kundenname", "Brauerei Test GmbH"]),
    (2, ["Werk", "W999"]),
    (3, ["Subnetz ID", "10.50.20.0/24"]),
    (4, ["Standardgateway", "10.50.20.1"]),
    (5, ["VLAN", "20"]),
    (7, ["IP-Adresse", "Maschine", "Beschreibung", "Hostname"]),
    (8, ["10.50.20.10", "Fueller", "Hauptsteuerung", "F1-PLC01"]),
    (9, ["10.50.20.11", "Fueller", "Panel-PC", "F1-HMI01"]),
    (10, ["10.50.20.240", "", "Servicetechniker", ""]),
    (11, ["10.50.20.241", "", "Inbetriebnahme", ""]),
]
de_ss = sorted({v for _, vals in de_rows for v in vals if v != ""})
write_xlsx(os.path.join(tmp, "ndc_de.xlsx"), de_ss, de_rows)

with open(os.path.join(tmp, "ndc_test.csv"), "w", encoding="utf-8") as f:
    f.write("Customername;Demo CSV\nSubnet ID;10.60.0.0\nSubnet mask;/24\nDefault gateway;10.60.0.1\n\n")
    f.write("Real IP;Equipment;Machine description;Description;Hostname\n")
    f.write("10.60.0.10;K9;Packer;main control;K9-PLC01\n")
    f.write("10.60.0.250;;;Service technician;\n")
PY
then
  if node - "$UCTEST_DIR" <<'NODE'
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const ndc = require('./poa-command-center/www/poa/ndc.js');
const tmp = process.argv[2];
const opts = { inflateRaw: (c) => zlib.inflateRawSync(c) };

(async () => {
  const en = await ndc.parseFile(fs.readFileSync(path.join(tmp, 'ndc_en.xlsx')), 'ndc_en.xlsx', opts);
  const es = en.sheets[0];
  assert.strictEqual(es.meta.customer, 'PJSC TEST BREWERY');
  assert.strictEqual(es.meta.plant_nr, 'C123456');
  assert.strictEqual(es.subnet_id, '10.245.16.128');
  assert.strictEqual(es.netmask, '255.255.255.128');
  assert.strictEqual(es.gateway, '10.245.16.129');
  assert.strictEqual(es.vlan_id, '16');
  assert.deepStrictEqual(es.tech_ips, ['10.245.16.245', '10.245.16.246']);
  assert.ok(es.devices.some(d => d.ip === '10.245.16.156' && d.role === 'plc'), 'filling tech. must stay PLC device');
  assert.ok(es.devices.some(d => d.ip === '10.245.16.230' && d.role === 'oem'), 'OEM10 must classify as oem');
  assert.ok(es.probe_ips.includes('10.245.16.129') && es.probe_ips.includes('10.245.16.143'));

  const de = await ndc.parseFile(fs.readFileSync(path.join(tmp, 'ndc_de.xlsx')), 'ndc_de.xlsx', opts);
  const ds = de.sheets[0];
  assert.strictEqual(ds.subnet_id, '10.50.20.0');
  assert.strictEqual(ds.netmask, '255.255.255.0');
  assert.strictEqual(ds.gateway, '10.50.20.1');
  assert.strictEqual(ds.vlan_id, '20');
  assert.deepStrictEqual(ds.tech_ips, ['10.50.20.240', '10.50.20.241']);
  assert.ok(ds.devices.some(d => d.ip === '10.50.20.10' && d.role === 'plc'));
  assert.ok(ds.devices.some(d => d.ip === '10.50.20.11' && d.role === 'hmi'));

  const cv = await ndc.parseFile(fs.readFileSync(path.join(tmp, 'ndc_test.csv')), 'ndc_test.csv', opts);
  const cs = cv.sheets[0];
  assert.strictEqual(cs.subnet_id, '10.60.0.0');
  assert.strictEqual(cs.netmask, '255.255.255.0');
  assert.deepStrictEqual(cs.tech_ips, ['10.60.0.250']);
})().catch(e => { console.error(e); process.exit(1); });
NODE
  then
    pass "Krones NDC parser tests passed (EN /25 xlsx, DE /24 xlsx, CSV)"
  else
    fail "Krones NDC parser Node.js unit test failed"
  fi
else
  fail "Failed to generate synthetic Krones NDC test fixtures"
fi

# 3c. Classic LuCI Tailscale page: LuCI turns every option of E() that is not null into an attribute,
# and a browser ticks a checkbox for any value of "checked", also "false"
if node - <<'NODE'
const assert = require('assert');
const fs = require('fs');
const boxes = {};
function E(tag, attr, data) {
  const el = { tag, attrs: {}, appendChild() {} };
  if (attr && typeof attr === 'object' && !Array.isArray(attr)) {
    for (const k in attr) if (attr[k] != null && typeof attr[k] !== 'function') el.attrs[k] = String(attr[k]);
  }
  if (el.attrs.type === 'checkbox') boxes[el.attrs.id] = 'checked' in el.attrs;
  return el;
}
const src = fs.readFileSync('luci-app-tailscale/www/luci-static/resources/view/tailscale/status.js', 'utf8');
const page = new Function('view', 'rpc', '_', 'E', 'window', src)({ extend: (o) => o }, { declare: () => () => {} }, (s) => s, E, {});
const ids = ['ts-accept-routes', 'ts-ssh', 'ts-adv-exit', 'ts-accept-dns'];
const shown = (prefs) => { page.render({ running: 1, data: {}, prefs }); return ids.map((id) => boxes[id]); };
assert.deepStrictEqual(shown({ RouteAll: false, RunSSH: false, CorpDNS: false, AdvertiseRoutes: null }), [false, false, false, false], 'all off');
assert.deepStrictEqual(shown({ RouteAll: true, RunSSH: true, CorpDNS: true, AdvertiseRoutes: ['0.0.0.0/0', '::/0'] }), [true, true, true, true], 'all on');
assert.deepStrictEqual(shown({}), [true, true, false, false], 'nothing known yet');
NODE
then
  pass "Classic Tailscale page ticks only what is switched on"
else
  fail "Classic Tailscale page shows wrong checkboxes"
fi

# 3d. The log download: the browser reads the file after the click, so its address must still be valid then
if node - <<'NODE'
const assert = require('assert');
const fs = require('fs');
const app = fs.readFileSync('poa-command-center/www/poa/tools.js', 'utf8').match(/^\$\('logs-dl-btn'\)\.onclick = [\s\S]*?^\};/m)[0];
const save = fs.readFileSync('poa-command-center/www/poa/home.js', 'utf8').match(/^function saveFile[\s\S]*?^\}/m)[0];
const btn = {}, link = { click() { this.clicked = true; } }, valid = new Set();
const URL = { createObjectURL(b) { valid.add('blob:1'); URL.blob = b; return 'blob:1'; }, revokeObjectURL(u) { valid.delete(u); } };
const later = [];
new Function('$', 'document', 'URL', 'LAST_LOGS_RAW', 'toast', 'setTimeout', save + '\n' + app)(
  () => btn, { createElement: () => link }, URL, 'line 1\nline 2\n', () => {}, (f) => later.push(f));
btn.onclick();
assert(link.clicked && link.download === 'poa-wrt-system.log', 'no download started');
assert(valid.has(link.href), 'the address is taken back before the browser could read the file');
later.forEach((f) => f());
assert.strictEqual(valid.size, 0, 'the file stays in memory');
URL.blob.text().then((t) => assert.strictEqual(t, 'line 1\nline 2\n'));
NODE
then
  pass "Log download keeps the file until the browser has read it"
else
  fail "Log download is broken"
fi

# 3e. Connecting to a hotel: poa-uplinkd needs up to a minute to find an access point that gives an address
if node - <<'NODE'
const assert = require('assert');
const fs = require('fs');
const read = (f) => fs.readFileSync('poa-command-center/www/poa/' + f, 'utf8');
const fn = (src, name) => src.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^\\}', 'm'))[0];
const app = read('app.js');

// Follows an attempt to join with a clock of its own; steps: [from second, status]
async function connect(steps) {
  let now = 0, next = null, phase = '';
  const quiet = () => {};
  const make = new Function('ubus', 'Date', 'setTimeout', 'clearTimeout', 'env',
    'const { homeJoin, toast, setLinkHealth, refreshFast, refreshSecondary, LAST_STATE } = env;' +
    app.match(/^let REP_CONNECT = .*$/m)[0] + fn(app, 'stopRepeaterMonitor') + fn(app, 'startRepeaterMonitor') + '; return startRepeaterMonitor;');
  make(async () => steps.filter((s) => s[0] <= now / 1000).pop()[1], { now: () => now }, (f, ms) => { next = { f, at: now + ms }; return 1; }, quiet,
    { homeJoin: (p) => { phase = p; }, toast: quiet, setLinkHealth: quiet, refreshFast: quiet, refreshSecondary: quiet, LAST_STATE: {} })('Beach');
  while (next && now < 300000 && phase === 'busy') {
    const n = next;
    next = null;
    now = n.at;
    await n.f();
  }
  return { phase, sec: Math.round(now / 1000) };
}
const scanning = { state: 'scanning' }, dhcp = { state: 'dhcp', uplink_reason: 'no_address' }, up = { state: 'connected', connected: true, ssid: 'Beach', ip: '192.0.2.10/24' };
// What the first page says meanwhile
function home(uplink, join) {
  const ov = { guard_running: true, uplink };
  const st = require('./poa-command-center/www/poa/home-state.js').homeState({ ov, rep: {}, mode: 'travel', join });
  return [st.title, st.msg];
}
(async () => {
  let r = await connect([[0, scanning], [8, dhcp], [33, { state: 'authenticating' }], [40, dhcp], [55, up]]);
  assert.strictEqual(r.phase, 'checking', `gave up after ${r.sec} s although another access point was found`);
  r = await connect([[0, scanning]]);
  assert(r.phase === 'timeout' && r.sec <= 33, `network not found: ${JSON.stringify(r)}`);
  r = await connect([[0, scanning], [8, dhcp]]);
  assert(r.phase === 'no_address' && r.sec >= 75 && r.sec <= 100 && /no address/.test(home({}, { phase: r.phase, ssid: 'Beach' }).join(' ')), `no address at all: ${JSON.stringify(r)}`);
  assert(/no address/.test(home({ phase: 'ok', ssid: 'Beach', reason: 'no_address' }).join(' ')), 'first page says nothing about the missing address');
  assert(/Only this access point/.test(home({ phase: 'ok', ssid: 'Beach', reason: 'no_address_locked' }).join(' ')), 'first page does not mention the lock');
  assert(!/no address/.test(home({ phase: 'ok', ssid: 'Beach', reason: '' }).join(' ')), 'false alarm on the first page');
})().catch((e) => { console.error(e.message); process.exit(1); });
NODE
then
  pass "Joining a Wi-Fi waits while the router looks for an access point that gives an address"
else
  fail "Joining a Wi-Fi gives up too early or hides the missing address"
fi

# 4. JSON validation
while IFS= read -r jf; do
  if jq empty "$jf" >/dev/null 2>&1; then
    pass "JSON valid: $jf"
  else
    fail "JSON invalid: $jf"
  fi
done < <(find . -not -path './.git/*' -not -path './out/*' -type f -name '*.json' | sort)

# 5. Bash syntax checks for bash scripts
for bs in scripts/bench-test.sh scripts/test-rootfs.sh scripts/make-release.sh scripts/test-otstatic.sh scripts/build-tailscale-slim.sh scripts/test-refactor.sh scripts/build-firmware.sh; do
  [ -f "$bs" ] || continue
  if bash -n "$bs"; then
    pass "bash -n OK: $bs"
  else
    fail "bash -n ERROR: $bs"
  fi
done

# 5b. make-release.sh refuses an image that leaves less than 3 MiB for settings, before it touches firmware/
# shellcheck disable=SC2016 # sed and the written script get the $ signs
run_release_tests() {
  local dir="$UCTEST_DIR/release" img size gate
  gate="$(sed -n 's/.*test "$SZ" -le \([0-9]*\)$/\1/p' .github/workflows/release.yml)"
  mkdir -p "$dir/scripts" "$dir/firmware" "$dir/out/firmware" "$dir/out/openwrt-work-nor-v1.2.3/openwrt/build_dir/target/root-ath79/etc"
  cp scripts/make-release.sh "$dir/scripts/"
  printf '#!/bin/sh\n: > "$1.sig"\n' > "$dir/scripts/sign-latest.sh"
  chmod +x "$dir/scripts/sign-latest.sh"
  echo 9.9.9 | tee "$dir/VERSION" > "$dir/out/openwrt-work-nor-v1.2.3/openwrt/build_dir/target/root-ath79/etc/poa-version"
  img="$dir/out/firmware/openwrt-ath79-nand-glinet_gl-ar300m-nor"
  : > "$img.manifest"
  for size in $((gate + 1)) "$gate"; do
    truncate -s "$size" "$img-squashfs-sysupgrade.bin"
    if "$dir/scripts/make-release.sh" "Note" > "$dir/log" 2>&1; then echo "$size accepted"; else echo "$size refused"; fi
    find "$dir/firmware" -type f | wc -l
  done > "$dir/result"
  if [ "$gate" = 12976128 ] && [ "$(xargs < "$dir/result")" = "$((gate + 1)) refused 0 $gate accepted 5" ]; then
    pass "make-release.sh keeps 3 MiB free for settings, like the cloud build"
  else
    fail "make-release.sh size gate (gate '$gate'): $(xargs < "$dir/result"); $(cat "$dir/log")"
  fi
  return "$FAIL"
}

# 5c. build-firmware.sh reuses the Tailscale binary only if version and build tags are the wanted ones.
# Docker is a stub that "builds" a file with Go's build information; staging stops the script afterwards.
run_tailscale_tests() {
  local dir="$UCTEST_DIR/tsbuild" tags old
  tags="$(sed -n 's/^TAGS="\(.*\)"$/\1/p' scripts/build-tailscale-slim.sh)"
  mkdir -p "$dir/scripts" "$dir/bin" "$dir/out"
  cp scripts/build-firmware.sh scripts/build-tailscale-slim.sh "$dir/scripts/"
  printf '#!/bin/sh\necho staged >> "%s/log"\nexit 9\n' "$dir" > "$dir/scripts/stage-rootfs-files.sh"
  cat > "$dir/bin/docker" <<'EOF'
#!/bin/sh
[ "$1" = run ] || exit 0
for a; do case "$a" in *:/out) out="${a%:/out}" ;; VERSION=*) v="${a#VERSION=v}" ;; TAGS=*) t="${a#TAGS=}" ;; esac; done
echo built >> "$out/../log"
printf 'x\0%s-openwrt-slim\0y\nbuild\t-compiler=gc\nbuild\t-tags=%s\nbuild\tCGO_ENABLED=0\n' "$v" "$t$EXTRA" > "$out/tailscale.combined"
EOF
  chmod +x "$dir/bin/docker" "$dir/scripts/stage-rootfs-files.sh"
  ts_build() { # $1 what is tested, $2 expected steps, rest: options
    local what="$1" want="$2" got
    shift 2
    : > "$dir/log"
    PATH="$dir/bin:$PATH" "$dir/scripts/build-firmware.sh" "$@" > "$dir/output" 2>&1 || true # stops at the staging stub
    got="$(xargs < "$dir/log")"
    [ "$got" = "$want" ] || fail "Tailscale build, $what: did '$got', expected '$want'"
  }
  ts_build "nothing there" "built staged"
  ts_build "same version and tags" "staged"
  ts_build "other version" "built staged" --tailscale-version v1.106.7
  ts_build "back to the first version" "built staged"
  for old in "${tags%,*}" "$tags,ts_omit_more" "${tags#*,}"; do
    sed -i "s/^\(build.-tags=\).*/\1$old/" "$dir/out/tailscale.combined"
    ts_build "other tags" "built staged"
  done
  EXTRA=,oops ts_build "wrong tags after the build" "built" --tailscale-version v1.106.7
  case ",$tags," in *,ts_omit_iptables,*) ;; *) fail "Tailscale still contains iptables support" ;; esac
  [ "$FAIL" -ne 0 ] || pass "build-firmware.sh rebuilds Tailscale when its version or build tags change"
  return "$FAIL"
}

# 6. BusyBox ash syntax + mocked functional security/regression tests in Alpine container
SH_FILES=(
  files/etc/init.d/tailscale
  files/etc/init.d/poa-split-dns
  files/etc/init.d/poa-l2-guard
  files/etc/init.d/poa-uplink
  files/etc/init.d/poa-lan-guard
  files/usr/sbin/poa-lan-guard
  files/etc/init.d/poa-restarts
  files/usr/sbin/poa-restarts
  files/etc/hotplug.d/ntp/50-poa-restarts
  files/lib/netifd/proto/otstatic.sh
  scripts/test-otstatic-inner.sh
  scripts/test-rootfs-inner.sh
  scripts/test-uplinkd-inner.sh
  scripts/find-usign.sh
  scripts/make-keys.sh
  scripts/sign-latest.sh
  files/etc/uci-defaults/99-ar300m-ultimate
  files/usr/lib/poa/control.sh
  package/ar300m-guard/files/ar300m-guard.init
  luci-app-fieldmode/etc/rc.button/BTN_0
  luci-app-fieldmode/etc/rc.button/BTN_1
  luci-app-fieldmode/usr/sbin/field-mode.sh
  poa-command-center/etc/init.d/poa-smartmode
  poa-command-center/usr/sbin/smart-mode.sh
  poa-command-center/usr/sbin/smart-dhcp-probe.sh
  scripts/stage-rootfs-files.sh
)
[ -f scripts/flash-preflight.sh ] && SH_FILES+=(scripts/flash-preflight.sh)

run_otstatic_tests() {
  if "$SCRIPT_DIR/test-otstatic.sh"; then
    pass "otstatic, OT rules and L2 filter work on a real OpenWrt netifd"
  else
    fail "otstatic / L2 filter container test failed"
  fi
  return "$FAIL"
}

# Bench test script: frame classifier, case list, and clean-up when it is stopped halfway
run_bench_tests() {
  if python3 -I scripts/testdata/line-peer.py self-test; then
    pass "line-peer.py recognises DHCP and RA frames"
  else
    fail "line-peer.py self-test failed"
  fi
  local want="conflict replug l2-filter l2-silent l2-unplug lan-guard switch assistant power uplink portal first-install"
  if [ "$(./scripts/bench-test.sh --list 2>/dev/null | xargs)" = "$want" ]; then
    pass "bench-test.sh --list names all cases"
  else
    fail "bench-test.sh --list does not name the expected cases"
  fi
  if python3 -I scripts/testdata/test-bench-interrupt.py; then
    pass "bench-test.sh puts the router and the laptop back when it is stopped"
  else
    fail "bench-test.sh leaves something behind when it is stopped"
  fi
  return "$FAIL"
}

run_rootfs_tests() {
  if "$SCRIPT_DIR/test-rootfs.sh"; then
    pass "release signatures work in a real OpenWrt userland"
  else
    fail "OpenWrt userland test failed"
  fi
  return "$FAIL"
}

run_ash_tests() {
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
      for f in "$DB"/network_ot_rule_[0-9] "$DB"/network_ot_route_[0-9]; do
        [ -f "$f" ] && { n="${f##*/network_}"; echo "network.${n}=$(cat "$f")"; }
      done
    elif [ "$1" = "fieldmode" ] && [ -f /tmp/mockdb/fieldmode_show ]; then
      cat /tmp/mockdb/fieldmode_show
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
if [ -f /tmp/mockdb/arping_busy_ips ]; then
  last=""
  for a in "$@"; do last="$a"; done
  if grep -Fxq "$last" /tmp/mockdb/arping_busy_ips; then
    echo "Received 1 response(s)"
    exit 1
  fi
fi
[ -f /tmp/mockdb/arping_rc ] && exit "$(cat /tmp/mockdb/arping_rc)"
exit 0
EOF
  chmod +x /tmp/mockbin/arping
  cat > /tmp/mockbin/nft <<'"'"'EOF'"'"'
#!/bin/sh
echo "NFT:$*" >> /tmp/mockdb/calls.log
[ ! -f /tmp/mockdb/nft_fail ]
EOF
  chmod +x /tmp/mockbin/nft
  cat > /tmp/mockbin/logger <<'"'"'EOF'"'"'
#!/bin/sh
echo "LOG:$*" >> /tmp/mockdb/calls.log
exit 0
EOF
  chmod +x /tmp/mockbin/logger
  cat > /tmp/mockbin/ip <<'"'"'EOF'"'"'
#!/bin/sh
echo "IP:$*" >> /tmp/mockdb/calls.log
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
  export POA_SMART_WAN_WAIT=0 # no netifd here; test-rootfs-inner.sh covers the waiting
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

  export POA_CARRIER_FILE=/tmp/mockdb/carrier
  printf "1\n" > /tmp/mockdb/carrier

  # TEST 2: field-mode.sh rejects 999.999.999.999
  if /usr/sbin/field-mode.sh apply krones_machine 999.999.999.999 255.255.255.0 "" "" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode accepted 999.999.999.999"; exit 1
  fi
  echo "[PASS] field-mode.sh rejects invalid IPv4 999.999.999.999"

  # TEST 3: field-mode.sh rejects /16 overlap with 192.168.8.1/24
  if /usr/sbin/field-mode.sh apply krones_line 192.168.0.240 255.255.0.0 192.168.0.1 "" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode missed /16 LAN overlap"; exit 1
  fi
  echo "[PASS] field-mode.sh rejects /16 subnet overlap with router LAN"
  printf "10.0.0.1/16" > /tmp/mockdb/uci/network_lan_ipaddr
  rm -f /tmp/mockdb/uci/network_lan_netmask
  if /usr/sbin/field-mode.sh apply krones_machine 10.0.5.240 255.255.255.0 "" "" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode missed the overlap with a LAN written as address/16"; exit 1
  fi
  printf "192.168.8.1" > /tmp/mockdb/uci/network_lan_ipaddr
  printf "255.255.255.0" > /tmp/mockdb/uci/network_lan_netmask
  echo "[PASS] field-mode.sh reads the netmask from a LAN address with a prefix"

  # TEST 4: field-mode.sh rejects invalid CIDR in ot_routes
  if /usr/sbin/field-mode.sh apply krones_line 10.50.10.240 255.255.255.0 10.50.10.1 "10.50.0.0/99" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode accepted invalid CIDR /99"; exit 1
  fi
  echo "[PASS] field-mode.sh rejects invalid CIDR /99"

  # TEST 5: krones_line does NOT set network.ot.gateway and preserves gw/routes across switch_travel
  : > /tmp/mockdb/calls.log
  /usr/sbin/field-mode.sh apply krones_line 10.50.10.240 255.255.255.0 10.50.10.1 "10.50.0.0/16" 1 >/dev/null
  ! grep -q "UCI_SET:network.ot.gateway=" /tmp/mockdb/calls.log || { echo "FAIL: network.ot.gateway was set!"; exit 1; }
  grep -q "UCI_SET:network.ot_route_0.target=10.50.0.0/16" /tmp/mockdb/calls.log || { echo "FAIL: ot_route_0 missing"; exit 1; }
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  [ "$(uci get fieldmode.global.ot_gateway)" = "10.50.10.1" ] || { echo "FAIL: ot_gateway wiped on switch_travel"; exit 1; }
  [ "$(uci get fieldmode.global.ot_routes)" = "10.50.0.0/16" ] || { echo "FAIL: ot_routes wiped on switch_travel"; exit 1; }
  echo "[PASS] field-mode.sh omits network.ot.gateway and preserves ot_gateway/ot_routes across switch_travel"

  # TEST 6: Entering krones_l2 stops dnsmasq + odhcpd BEFORE network reload; leaving reverses order
  : > /tmp/mockdb/calls.log
  /usr/sbin/field-mode.sh apply krones_l2 "" "" "" "" 1 "" 02:00:00:00:00:10 >/dev/null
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

  # TEST 7: Concurrent field-mode.sh serialization (zero interleaved network reloads)
  : > /tmp/mockdb/calls.log
  : > /tmp/mockdb/slow_net
  rm -f /tmp/run/poa-state.json /var/lock/poa-control.lock.owner
  /usr/sbin/field-mode.sh apply krones_machine 192.168.0.240 255.255.255.0 "" "" 1 >/dev/null &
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

  # A person does not wait for a detection that only looks; the slide switch must not be lost to it
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  POA_SMART_WAN_WAIT=8 /usr/sbin/smart-mode.sh detect >/dev/null 2>&1 &
  det=$!
  sleep 1
  [ "$(cat /var/lock/poa-control.lock.owner)" = "$det" ] || { echo "FAIL: test is blind: no detection is running"; exit 1; }
  POA_SOURCE=button POA_LOCK_TIMEOUT=3 /usr/sbin/field-mode.sh switch_krones >/dev/null || { echo "FAIL: a running detection blocked the slide switch"; exit 1; }
  rc=0; wait "$det" || rc=$?
  [ "$rc" = 143 ] || { echo "FAIL: the detection was not ended (rc=$rc)"; exit 1; }
  [ "$(uci get fieldmode.global.mode)" = "krones_machine" ] && [ ! -e /var/lock/poa-control.lock.owner ] || { echo "FAIL: wrong mode or a lock left behind"; exit 1; }
  echo "[PASS] a switch by a person ends a running detection"

  # A fixed WAN address survives a line job; anything else becomes DHCP
  printf "static" > /tmp/mockdb/uci/network_wan_proto
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  [ "$(uci get network.wan.proto)" = "static" ] || { echo "FAIL: fixed WAN address lost"; exit 1; }
  printf "none" > /tmp/mockdb/uci/network_wan_proto
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  [ "$(uci get network.wan.proto)" = "dhcp" ] || { echo "FAIL: WAN not set to DHCP"; exit 1; }
  echo "[PASS] field-mode.sh keeps a fixed WAN address"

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
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect --manual >/dev/null 2>&1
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

  # TEST 14: field-mode.sh host/gateway/route validation (network, broadcast, out-of-subnet GW, self-GW, LAN route)
  if /usr/sbin/field-mode.sh apply krones_machine 192.168.0.0 255.255.255.0 "" "" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode accepted network address 192.168.0.0/24"; exit 1
  fi
  if /usr/sbin/field-mode.sh apply krones_machine 192.168.0.255 255.255.255.0 "" "" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode accepted broadcast address 192.168.0.255/24"; exit 1
  fi
  if /usr/sbin/field-mode.sh apply krones_line 10.50.10.240 255.255.255.0 10.50.20.1 "10.50.0.0/16" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode accepted out-of-subnet gateway 10.50.20.1"; exit 1
  fi
  if /usr/sbin/field-mode.sh apply krones_line 10.50.10.240 255.255.255.0 10.50.10.240 "10.50.0.0/16" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode accepted self-gateway"; exit 1
  fi
  if /usr/sbin/field-mode.sh apply krones_line 10.50.10.240 255.255.255.0 10.50.10.1 "192.168.8.0/24" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode accepted LAN-conflicting ot_route 192.168.8.0/24"; exit 1
  fi
  echo "[PASS] field-mode.sh rejects network/broadcast IP, out-of-subnet/self GW, and LAN-conflicting routes"

  # TEST 15: krones_line -> krones_machine -> switch_travel preserves ot_gateway/ot_routes, sets ipv6=0, and L2 sets stp/igmp/ndp safely
  : > /tmp/mockdb/calls.log
  /usr/sbin/field-mode.sh apply krones_line 10.50.10.240 255.255.255.0 10.50.10.1 "10.50.0.0/16" 1 >/dev/null
  grep -q "UCI_SET:network.ot.ipv6=0" /tmp/mockdb/calls.log || { echo "FAIL: network.ot.ipv6=0 missing in krones_line"; exit 1; }
  : > /tmp/mockdb/calls.log
  /usr/sbin/field-mode.sh apply krones_machine 192.168.0.240 255.255.255.0 "" "" 1 >/dev/null
  grep -q "UCI_SET:network.ot.ipv6=0" /tmp/mockdb/calls.log || { echo "FAIL: network.ot.ipv6=0 missing in krones_machine"; exit 1; }
  [ "$(uci get fieldmode.global.ot_gateway)" = "10.50.10.1" ] || { echo "FAIL: ot_gateway wiped on krones_machine switch"; exit 1; }
  [ "$(uci get fieldmode.global.ot_routes)" = "10.50.0.0/16" ] || { echo "FAIL: ot_routes wiped on krones_machine switch"; exit 1; }
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  [ "$(uci get fieldmode.global.ot_gateway)" = "10.50.10.1" ] || { echo "FAIL: ot_gateway wiped on switch_travel"; exit 1; }
  [ "$(uci get fieldmode.global.ot_routes)" = "10.50.0.0/16" ] || { echo "FAIL: ot_routes wiped on switch_travel"; exit 1; }
  : > /tmp/mockdb/calls.log
  /usr/sbin/field-mode.sh apply krones_l2 "" "" "" "" 1 "" 02:00:00:00:00:10 >/dev/null
  [ "$(uci get network.cfgbrlan.stp)" = "0" ] || { echo "FAIL: stp=0 not set in krones_l2"; exit 1; }
  [ "$(uci get network.cfgbrlan.igmp_snooping)" = "0" ] || { echo "FAIL: igmp_snooping=0 not set in krones_l2"; exit 1; }
  [ "$(uci get dhcp.lan.ndp)" = "disabled" ] || { echo "FAIL: dhcp.lan.ndp=disabled not set in krones_l2"; exit 1; }
  : > /tmp/mockdb/calls.log
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  grep -q "UCI_DEL:dhcp.lan.ndp" /tmp/mockdb/calls.log || { echo "FAIL: dhcp.lan.ndp not cleaned on L2 exit"; exit 1; }
  echo "[PASS] field-mode.sh preserves krones_line GW/routes, sets ot.ipv6=0, and hardens krones_l2 bridge/NDP"

  # TEST 16: ARP conflict abort on krones_machine, restoring eth1 master br-lan when aborting out of krones_l2, and LAN IP DAD entering krones_l2
  printf "1\n" > /tmp/mockdb/carrier
  printf "192.168.0.240\n" > /tmp/mockdb/arping_busy_ips
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  : > /tmp/mockdb/calls.log
  if POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/field-mode.sh apply krones_machine 192.168.0.240 255.255.255.0 "" "" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode ignored ARP conflict on krones_machine"; exit 1
  fi
  [ "$(uci get fieldmode.global.mode)" = "travel" ] || { echo "FAIL: mode mutated on ARP conflict"; exit 1; }
  mkdir -p /tmp/mockdb/sys/br-lan /tmp/mockdb/sys/eth1
  ln -sf /tmp/mockdb/sys/br-lan /tmp/mockdb/sys/eth1/master
  printf "krones_l2" > /tmp/mockdb/uci/fieldmode_global_mode
  : > /tmp/mockdb/calls.log
  if POA_CARRIER_FILE=/tmp/mockdb/carrier POA_ETH1_MASTER=/tmp/mockdb/sys/eth1/master \
     /usr/sbin/field-mode.sh apply krones_machine 192.168.0.240 255.255.255.0 "" "" 1 >/dev/null 2>&1; then
    echo "FAIL: field-mode ignored ARP conflict leaving krones_l2"; exit 1
  fi
  grep -q "^IP:link set eth1 master br-lan$" /tmp/mockdb/calls.log || {
    echo "FAIL: eth1 was not restored to br-lan after conflict abort:"; cat /tmp/mockdb/calls.log; exit 1;
  }
  rm -rf /tmp/mockdb/sys
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "192.168.8.1\n" > /tmp/mockdb/arping_busy_ips
  : > /tmp/mockdb/calls.log
  if POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/field-mode.sh apply krones_l2 "" "" "" "" 1 "" 02:00:00:00:00:10 >/dev/null 2>&1; then
    echo "FAIL: field-mode bridged into krones_l2 despite 192.168.8.1 LAN IP conflict"; exit 1
  fi
  grep -q "ARPING:-D -I eth1 -c 2 -w 2 -- 192.168.8.1" /tmp/mockdb/calls.log || {
    echo "FAIL: missing LAN IP DAD check before krones_l2:"; cat /tmp/mockdb/calls.log; exit 1;
  }
  rm -f /tmp/mockdb/arping_busy_ips /tmp/mockdb/carrier
  echo "[PASS] field-mode.sh handles ARP conflict abort, restores br-lan master, and runs LAN IP DAD for L2"

  # TEST 17: switch_krones sanitizes corrupted last_krones_mode=travel back to krones_machine
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_last_krones_mode
  printf "192.168.0.240" > /tmp/mockdb/uci/fieldmode_global_ot_ip
  printf "255.255.255.0" > /tmp/mockdb/uci/fieldmode_global_ot_netmask
  printf "0\n" > /tmp/mockdb/carrier
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/field-mode.sh switch_krones >/dev/null
  [ "$(uci get fieldmode.global.mode)" = "krones_machine" ] || { echo "FAIL: switch_krones did not sanitize last_krones_mode=travel"; exit 1; }
  echo "[PASS] field-mode.sh switch_krones sanitizes corrupted last_krones_mode"

  # TEST 18: smart-mode.sh Krones Machine, custom machine profile, silent OT advisory-only, L2 skip, and Line IP conflict
  printf "1\n" > /tmp/mockdb/carrier
  printf "auto" > /tmp/mockdb/uci/poaui_smart_policy
  printf "{\"schema_version\":1,\"mode\":\"travel\",\"manual_override\":false}\n" > /tmp/run/poa-state.json
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "192.168.0.2\n" > /tmp/mockdb/arping_busy_ips
  rm -f /tmp/mockdb/fieldmode_show /tmp/mockdb/dhcp_offer
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  [ "$(uci get fieldmode.global.mode)" = "krones_machine" ] || { echo "FAIL: smart-mode did not auto-switch on PLC 192.168.0.2"; exit 1; }

  # Custom saved krones_machine profile on 192.168.10.x
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "fieldmode.mach10=profile\n" > /tmp/mockdb/fieldmode_show
  printf "krones_machine" > /tmp/mockdb/uci/fieldmode_mach10_mode
  printf "Custom Machine 10" > /tmp/mockdb/uci/fieldmode_mach10_name
  printf "192.168.10.240" > /tmp/mockdb/uci/fieldmode_mach10_ot_ip
  printf "255.255.255.0" > /tmp/mockdb/uci/fieldmode_mach10_ot_netmask
  printf "192.168.10.2\n" > /tmp/mockdb/arping_busy_ips
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  [ "$(uci get fieldmode.global.mode)" = "krones_machine" ] || { echo "FAIL: smart-mode did not detect custom machine profile 192.168.10.2"; exit 1; }
  [ "$(uci get fieldmode.global.ot_ip)" = "192.168.10.240" ] || { echo "FAIL: smart-mode did not use custom profile ot_ip"; exit 1; }

  # Silent OT must NEVER auto-apply krones_l2
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  rm -f /tmp/mockdb/arping_busy_ips /tmp/mockdb/fieldmode_show
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  [ "$(uci get fieldmode.global.mode)" = "travel" ] || { echo "FAIL: smart-mode auto-applied krones_l2 on silent OT!"; exit 1; }
  grep -q "\"detected_type\":\"unknown_ot_silent\"" /tmp/run/poa-state.json || { echo "FAIL: missing unknown_ot_silent state"; exit 1; }
  grep -q "\"recommended_mode\":\"krones_l2\"" /tmp/run/poa-state.json || { echo "FAIL: missing krones_l2 recommendation"; exit 1; }

  # Active krones_l2 skips DHCP & ARP probes
  printf "krones_l2" > /tmp/mockdb/uci/fieldmode_global_mode
  : > /tmp/mockdb/calls.log
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  ! grep -q "^ARPING:" /tmp/mockdb/calls.log || { echo "FAIL: smart-mode ran ARPING during krones_l2!"; exit 1; }

  # krones_line conflict when all candidate IPs reply leaves suggested_ip="" and does not apply
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "fieldmode.line1=profile\n" > /tmp/mockdb/fieldmode_show
  printf "krones_line" > /tmp/mockdb/uci/fieldmode_line1_mode
  printf "Line 1" > /tmp/mockdb/uci/fieldmode_line1_name
  printf "10.50.10.240" > /tmp/mockdb/uci/fieldmode_line1_ot_ip
  printf "255.255.255.0" > /tmp/mockdb/uci/fieldmode_line1_ot_netmask
  printf "10.50.10.1" > /tmp/mockdb/uci/fieldmode_line1_ot_gateway
  printf "10.50.0.0/16" > /tmp/mockdb/uci/fieldmode_line1_ot_routes
  printf "10.50.10.1\n10.50.10.240\n10.50.10.241\n10.50.10.245\n10.50.10.249\n10.50.10.235\n" > /tmp/mockdb/arping_busy_ips
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  [ "$(uci get fieldmode.global.mode)" = "travel" ] || { echo "FAIL: smart-mode switched to krones_line despite all IPs busy"; exit 1; }
  grep -q "\"suggested_ip\":\"\"" /tmp/run/poa-state.json || { echo "FAIL: expected empty suggested_ip on conflict: $(cat /tmp/run/poa-state.json)"; exit 1; }

  # NDC /25 strict tech_ips: .245 busy -> MUST choose .246 (never .240/.241 outside pool), and BOTH busy -> refuse!
  rm -f /tmp/mockdb/uci/fieldmode_line1_*
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "fieldmode.ndc1=profile\n" > /tmp/mockdb/fieldmode_show
  printf "krones_line" > /tmp/mockdb/uci/fieldmode_ndc1_mode
  printf "NDC Line 25" > /tmp/mockdb/uci/fieldmode_ndc1_name
  printf "10.245.16.245" > /tmp/mockdb/uci/fieldmode_ndc1_ot_ip
  printf "255.255.255.128" > /tmp/mockdb/uci/fieldmode_ndc1_ot_netmask
  printf "10.245.16.129" > /tmp/mockdb/uci/fieldmode_ndc1_ot_gateway
  printf "10.245.16.245 10.245.16.246" > /tmp/mockdb/uci/fieldmode_ndc1_tech_ips
  printf "10.245.16.129 10.245.16.143" > /tmp/mockdb/uci/fieldmode_ndc1_probe_ips
  printf "10.245.16.129\n10.245.16.245\n" > /tmp/mockdb/arping_busy_ips
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  [ "$(uci get fieldmode.global.mode)" = "krones_line" ] || { echo "FAIL: smart-mode did not switch on NDC /25 line"; exit 1; }
  [ "$(uci get fieldmode.global.ot_ip)" = "10.245.16.246" ] || { echo "FAIL: expected strict NDC tech IP .246, got $(uci get fieldmode.global.ot_ip)"; exit 1; }
  [ "$(uci get fieldmode.global.active_profile)" = "ndc1" ] || { echo "FAIL: active_profile not set to ndc1"; exit 1; }

  # Both NDC tech IPs busy -> refuse switch (never fall back to .240/.241!)
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "10.245.16.129\n10.245.16.245\n10.245.16.246\n" > /tmp/mockdb/arping_busy_ips
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  [ "$(uci get fieldmode.global.mode)" = "travel" ] || { echo "FAIL: smart-mode switched despite all NDC tech IPs busy!"; exit 1; }
  grep -q "\"suggested_ip\":\"\"" /tmp/run/poa-state.json || { echo "FAIL: expected empty suggested_ip on NDC pool exhaustion"; exit 1; }

  # Disambiguation when two line profiles share the same gateway via probe_ips
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "fieldmode.ndcA=profile\nfieldmode.ndcB=profile\n" > /tmp/mockdb/fieldmode_show
  printf "krones_line" > /tmp/mockdb/uci/fieldmode_ndcA_mode
  printf "Line A" > /tmp/mockdb/uci/fieldmode_ndcA_name
  printf "10.50.10.245" > /tmp/mockdb/uci/fieldmode_ndcA_ot_ip
  printf "255.255.255.0" > /tmp/mockdb/uci/fieldmode_ndcA_ot_netmask
  printf "10.50.10.1" > /tmp/mockdb/uci/fieldmode_ndcA_ot_gateway
  printf "10.50.10.245" > /tmp/mockdb/uci/fieldmode_ndcA_tech_ips
  printf "10.50.10.1 10.50.10.11 10.50.10.12" > /tmp/mockdb/uci/fieldmode_ndcA_probe_ips
  printf "krones_line" > /tmp/mockdb/uci/fieldmode_ndcB_mode
  printf "Line B" > /tmp/mockdb/uci/fieldmode_ndcB_name
  printf "10.50.10.250" > /tmp/mockdb/uci/fieldmode_ndcB_ot_ip
  printf "255.255.255.0" > /tmp/mockdb/uci/fieldmode_ndcB_ot_netmask
  printf "10.50.10.1" > /tmp/mockdb/uci/fieldmode_ndcB_ot_gateway
  printf "10.50.10.250" > /tmp/mockdb/uci/fieldmode_ndcB_tech_ips
  printf "10.50.10.1 10.50.10.21 10.50.10.22" > /tmp/mockdb/uci/fieldmode_ndcB_probe_ips
  printf "10.50.10.1\n10.50.10.21\n10.50.10.22\n" > /tmp/mockdb/arping_busy_ips
  POA_CARRIER_FILE=/tmp/mockdb/carrier /usr/sbin/smart-mode.sh detect >/dev/null 2>&1
  [ "$(uci get fieldmode.global.active_profile)" = "ndcB" ] || { echo "FAIL: disambiguation picked $(uci get fieldmode.global.active_profile) instead of ndcB"; exit 1; }
  [ "$(uci get fieldmode.global.ot_ip)" = "10.50.10.250" ] || { echo "FAIL: disambiguation picked wrong IP $(uci get fieldmode.global.ot_ip)"; exit 1; }

  # field-mode.sh removes /tmp/hosts/poa-krones-line on travel; content generation verified with real ucode below
  mkdir -p /tmp/mockdb/lines
  printf "{\"schema_version\":1,\"id\":\"ndcB\",\"devices\":[{\"ip\":\"10.50.10.21\",\"host\":\"K1-PLC01\"},{\"ip\":\"10.50.10.22\",\"host\":\"bad host!\"}]}\n" > /tmp/mockdb/lines/ndcB.json
  printf "10.50.10.21 K1-PLC01\n" > /tmp/mockdb/poa-krones-line
  if command -v ucode >/dev/null 2>&1; then
    POA_LINES_DIR=/tmp/mockdb/lines POA_LINE_HOSTS_FILE=/tmp/mockdb/poa-krones-line POA_CARRIER_FILE=/tmp/mockdb/carrier \
      /usr/sbin/field-mode.sh apply krones_line 10.50.10.250 255.255.255.0 10.50.10.1 "" 1 ndcB >/dev/null
    grep -qx "10.50.10.21 K1-PLC01" /tmp/mockdb/poa-krones-line || { echo "FAIL: line hosts missing valid entry"; exit 1; }
    ! grep -q "bad host" /tmp/mockdb/poa-krones-line || { echo "FAIL: line hosts accepted invalid hostname"; exit 1; }
  fi
  POA_LINES_DIR=/tmp/mockdb/lines POA_LINE_HOSTS_FILE=/tmp/mockdb/poa-krones-line POA_CARRIER_FILE=/tmp/mockdb/carrier \
    /usr/sbin/field-mode.sh switch_travel >/dev/null
  [ ! -f /tmp/mockdb/poa-krones-line ] || { echo "FAIL: switch_travel did not remove line hosts"; exit 1; }
  rm -rf /tmp/mockdb/lines /tmp/mockdb/poa-krones-line /tmp/mockdb/uci/fieldmode_ndc* /tmp/mockdb/arping_busy_ips /tmp/mockdb/fieldmode_show /tmp/mockdb/carrier
  echo "[PASS] smart-mode.sh & field-mode.sh handle NDC /25 strict tech_ips, disambiguation, and line DNS hosts safely"

  # TEST 19: ARP check errors, unplugged apply, OT rules, saved override and L2 filter
  rm -rf /tmp/mockdb/uci; mkdir -p /tmp/mockdb/uci
  printf "travel" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "1\n" > /tmp/mockdb/carrier
  export POA_CARRIER_FILE=/tmp/mockdb/carrier
  for rc in 2 127; do
    printf "%s" "$rc" > /tmp/mockdb/arping_rc
    if /usr/sbin/field-mode.sh apply krones_machine 192.168.0.240 255.255.255.0 "" "" 1 > /tmp/mockdb/out 2>&1; then
      echo "FAIL: field-mode applied an unchecked IP (arping rc=$rc)"; exit 1
    fi
    grep -q "ARP check for 192.168.0.240 failed" /tmp/mockdb/out || { echo "FAIL: missing ARP check error"; cat /tmp/mockdb/out; exit 1; }
    [ "$(uci get fieldmode.global.mode)" = "travel" ] || { echo "FAIL: mode changed after a failed ARP check"; exit 1; }
  done
  rm -f /tmp/mockdb/arping_rc
  POA_MANUAL_OVERRIDE=1 /usr/sbin/field-mode.sh apply krones_line 10.50.10.240 255.255.255.128 10.50.10.129 "10.50.0.0/16" 1 >/dev/null
  [ "$(uci get network.ot.proto)" = "otstatic" ] || { echo "FAIL: OT interface does not use otstatic"; exit 1; }
  [ "$(uci get network.ot_rule_0.dest)" = "10.50.10.128/25" ] || { echo "FAIL: wrong OT subnet rule: $(uci get network.ot_rule_0.dest)"; exit 1; }
  [ "$(uci get network.ot_rule_2.dest)" = "10.50.0.0/16" ] && [ "$(uci get network.ot_rule_2.priority)" = "5200" ] || { echo "FAIL: OT route rule missing"; exit 1; }
  [ "$(uci get network.ot_rule_3.action)" = "unreachable" ] || { echo "FAIL: unreachable OT rule missing"; exit 1; }
  [ "$(uci get fieldmode.global.manual_override)" = "1" ] || { echo "FAIL: manual override not saved"; exit 1; }
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  ! uci get network.ot_rule_0 >/dev/null 2>&1 || { echo "FAIL: OT rules left behind in travel"; exit 1; }
  [ "$(uci get fieldmode.global.manual_override)" = "0" ] || { echo "FAIL: travel kept the manual override"; exit 1; }
  touch /tmp/mockdb/nft_fail
  if /usr/sbin/field-mode.sh apply krones_l2 "" "" "" "" 1 "" 02:00:00:00:00:10 >/dev/null 2>&1; then echo "FAIL: L2 enabled without its filter"; exit 1; fi
  [ "$(uci get fieldmode.global.mode)" = "travel" ] || { echo "FAIL: mode changed without the L2 filter"; exit 1; }
  rm -f /tmp/mockdb/nft_fail
  printf "0\n" > /tmp/mockdb/carrier
  /usr/sbin/field-mode.sh apply krones_machine 192.168.0.240 255.255.255.0 "" "" 1 | grep -q "could not be checked" || { echo "FAIL: no warning when the cable is out"; exit 1; }
  echo "[PASS] ARP check errors block, OT rules and manual override are saved, L2 needs its filter"

  # TEST 19b: guards against operator mistakes
  printf "1\n" > /tmp/mockdb/carrier
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  if /usr/sbin/field-mode.sh apply krones_machine 192.168.0.240 255.255.255.0 "" "" 0 > /tmp/mockdb/out 2>&1; then echo "FAIL: IP check could be skipped"; exit 1; fi
  grep -q "cannot be disabled" /tmp/mockdb/out || { echo "FAIL: missing IP check refusal"; exit 1; }
  for mac in "" junk ff:ff:ff:ff:ff:ff 01:00:5e:00:00:01 00:00:00:00:00:00; do
    if /usr/sbin/field-mode.sh apply krones_l2 "" "" "" "" 1 "" "$mac" > /tmp/mockdb/out 2>&1; then echo "FAIL: L2 accepted client <$mac>"; exit 1; fi
    grep -q "MAC address" /tmp/mockdb/out || { echo "FAIL: wrong error for client <$mac>"; exit 1; }
  done
  printf "0\n" > /tmp/mockdb/carrier
  if /usr/sbin/field-mode.sh apply krones_l2 "" "" "" "" 1 "" 02:00:00:00:00:10 > /tmp/mockdb/out 2>&1; then echo "FAIL: L2 started without a cable"; exit 1; fi
  grep -q "needs the line cable" /tmp/mockdb/out || { echo "FAIL: wrong error without a cable"; exit 1; }
  [ "$(uci get fieldmode.global.mode)" = "travel" ] || { echo "FAIL: mode changed by a refused L2"; exit 1; }
  printf "1\n" > /tmp/mockdb/carrier
  /usr/sbin/field-mode.sh apply krones_machine 192.168.0.240 255.255.255.0 "" "" 1 >/dev/null
  /usr/sbin/field-mode.sh apply krones_l2 "" "" "" "" 1 "" 02:00:00:00:00:AA >/dev/null
  [ "$(uci get fieldmode.global.l2_client)" = "02:00:00:00:00:aa" ] || { echo "FAIL: L2 laptop not saved"; exit 1; }
  [ "$(uci get fieldmode.global.last_krones_mode)" = "krones_machine" ] || { echo "FAIL: L2 remembered for the slide switch"; exit 1; }
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  printf "krones_l2" > /tmp/mockdb/uci/fieldmode_global_last_krones_mode
  /usr/sbin/field-mode.sh switch_krones >/dev/null
  [ "$(uci get fieldmode.global.mode)" = "krones_machine" ] || { echo "FAIL: slide switch started $(uci get fieldmode.global.mode)"; exit 1; }
  /usr/sbin/field-mode.sh switch_travel >/dev/null
  echo "[PASS] IP check cannot be skipped, L2 needs one laptop and a cable, slide switch never starts L2"

  # TEST 20: a DHCP server inside a saved line is advisory only, even with policy auto
  printf "1\n" > /tmp/mockdb/carrier
  printf "auto" > /tmp/mockdb/uci/poaui_smart_policy
  printf "fieldmode.line1=profile\n" > /tmp/mockdb/fieldmode_show
  printf "krones_line" > /tmp/mockdb/uci/fieldmode_line1_mode
  printf "Line 1" > /tmp/mockdb/uci/fieldmode_line1_name
  printf "10.50.10.240" > /tmp/mockdb/uci/fieldmode_line1_ot_ip
  printf "255.255.255.0" > /tmp/mockdb/uci/fieldmode_line1_ot_netmask
  printf "10.50.10.1" > /tmp/mockdb/uci/fieldmode_line1_ot_gateway
  printf "{\"ip\":\"10.50.10.77\",\"subnet\":\"255.255.255.0\",\"router\":\"10.50.10.1\",\"dns\":\"\"}\n" > /tmp/mockdb/dhcp_offer
  printf "krones_machine" > /tmp/mockdb/uci/fieldmode_global_mode
  printf "{\"schema_version\":1,\"mode\":\"krones_machine\",\"manual_override\":false}\n" > /tmp/run/poa-state.json
  /usr/sbin/smart-mode.sh detect --manual >/dev/null 2>&1
  [ "$(uci get fieldmode.global.mode)" = "krones_machine" ] || { echo "FAIL: plant DHCP switched to $(uci get fieldmode.global.mode)"; exit 1; }
  grep -q "inside saved line Line 1" /tmp/run/poa-state.json || { echo "FAIL: no plant DHCP advice: $(cat /tmp/run/poa-state.json)"; exit 1; }
  rm -f /tmp/mockdb/dhcp_offer /tmp/mockdb/fieldmode_show /tmp/mockdb/carrier
  unset POA_CARRIER_FILE
  echo "[PASS] DHCP inside a saved line never switches modes automatically"

  # TEST 12: 99-ar300m-ultimate preserves custom sysupgrade config while initializing stock defaults
  rm -rf /tmp/mockdb/uci
  mkdir -p /tmp/mockdb/uci
  cp /repo/files/usr/sbin/poa-restarts /usr/sbin/poa-restarts
  chmod +x /usr/sbin/poa-restarts
  printf "odhcpd" > /tmp/mockdb/uci/dhcp_odhcpd
  printf "4" > /tmp/mockdb/uci/dhcp_odhcpd_loglevel
  printf "OpenWrt" > /tmp/mockdb/uci/system_@system[0]_hostname
  printf "UTC" > /tmp/mockdb/uci/system_@system[0]_zonename
  printf "64" > /tmp/mockdb/uci/system_@system[0]_log_size
  printf "lz4" > /tmp/mockdb/uci/system_@system[0]_zram_comp_algo
  printf "192.168.1.1/24" > /tmp/mockdb/uci/network_lan_ipaddr
  printf "3" > /tmp/mockdb/uci/uhttpd_main_max_requests
  printf "0" > /tmp/mockdb/uci/uhttpd_main_redirect_https
  printf "wifi-device" > /tmp/mockdb/uci/wireless_radio0
  printf "HT40" > /tmp/mockdb/uci/wireless_radio0_htmode
  printf "wifi-iface" > /tmp/mockdb/uci/wireless_default_radio0
  printf "0" > /tmp/mockdb/uci/wireless_rep_sta_disabled
  sh /repo/files/etc/uci-defaults/99-ar300m-ultimate
  uci get system.@system[0].hostname | grep -Eq "^AR300M-[0-9A-F]{4}$" || { echo "FAIL: fresh hostname not initialized"; exit 1; }
  [ "$(uci get system.@system[0].log_size)" = "256" ] || { echo "FAIL: log_size not raised to 256"; exit 1; }
  [ "$(uci get system.@system[0].zram_comp_algo)" = "lzo-rle" ] || { echo "FAIL: lz4 not migrated to lzo-rle"; exit 1; }
  [ "$(uci get network.lan.ipaddr)" = "192.168.8.1" ] || { echo "FAIL: fresh LAN IP not set to 192.168.8.1"; exit 1; }
  [ "$(uci get uhttpd.main.max_requests)" = "6" ] || { echo "FAIL: max_requests not raised to 6"; exit 1; }
  [ "$(uci get uhttpd.main.redirect_https)" = "1" ] || { echo "FAIL: a blank router does not redirect to HTTPS"; exit 1; }
  [ "$(uci get dhcp.@dnsmasq[0].serversfile)" = "/tmp/poa-dns/split.servers" ] || { echo "FAIL: split.servers not set"; exit 1; }
  [ "$(uci get poaui.split_dns.enabled)" = "1" ] || { echo "FAIL: poaui.split_dns.enabled not initialized"; exit 1; }
  ! uci get poaui.site1 >/dev/null 2>&1 || { echo "FAIL: private split-DNS default present"; exit 1; }
  [ "$(uci get firewall.wireguard.mtu_fix)" = "1" ] || { echo "FAIL: firewall.wireguard.mtu_fix not set"; exit 1; }
  [ "$(uci get firewall.wireguard.masq)" = "1" ] || { echo "FAIL: firewall.wireguard.masq not set"; exit 1; }
  [ "$(uci get firewall.lan_to_wg.dest)" = "wireguard" ] || { echo "FAIL: firewall.lan_to_wg not set"; exit 1; }
  [ "$(uci get wireless.radio0.htmode)" = "HT20" ] || { echo "FAIL: AP+STA htmode not migrated to HT20"; exit 1; }
  [ "$(uci get wireless.default_radio0.uapsd)" = "0" ] || { echo "FAIL: default_radio0.uapsd not set to 0"; exit 1; }
  [ "$(uci get wireless.default_radio0.wpa_group_rekey)" = "86400" ] || { echo "FAIL: default_radio0.wpa_group_rekey not set to 86400"; exit 1; }
  [ "$(uci get wireless.default_radio0.disassoc_low_ack)" = "1" ] || { echo "FAIL: default_radio0.disassoc_low_ack not set to 1"; exit 1; }
  [ "$(uci get dhcp.odhcpd.loglevel)" = "3" ] || { echo "FAIL: odhcpd still fills the log"; exit 1; }
  [ -f /etc/poa/clean-shutdown ] || { echo "FAIL: the start after an update would count as unexpected"; exit 1; }
  # Now simulate config-preserving sysupgrade with custom user overrides + WireGuard wg0
  printf "7" > /tmp/mockdb/uci/dhcp_odhcpd_loglevel
  printf "Krones-Field-07" > /tmp/mockdb/uci/system_@system[0]_hostname
  printf "512" > /tmp/mockdb/uci/system_@system[0]_log_size
  printf "192.168.50.1" > /tmp/mockdb/uci/network_lan_ipaddr
  printf "interface" > /tmp/mockdb/uci/network_wg0
  printf "wireguard" > /tmp/mockdb/uci/network_wg0_proto
  printf "interface" > /tmp/mockdb/uci/network_ot
  printf "30" > /tmp/mockdb/uci/network_ot_metric
  printf "12" > /tmp/mockdb/uci/uhttpd_main_max_requests
  printf "0" > /tmp/mockdb/uci/uhttpd_main_redirect_https
  printf "/etc/custom.servers" > /tmp/mockdb/uci/dhcp_@dnsmasq[0]_serversfile
  printf "two.example.net" > /tmp/mockdb/uci/poaui_split_dns_brato_domain
  printf "10.12.50.11" > /tmp/mockdb/uci/poaui_split_dns_brato_dns
  printf "0" > /tmp/mockdb/uci/firewall_wireguard_masq
  printf "1" > /tmp/mockdb/uci/wireless_rep_sta_disabled
  printf "HT40" > /tmp/mockdb/uci/wireless_radio0_htmode
  printf "1" > /tmp/mockdb/uci/wireless_default_radio0_uapsd
  printf "3600" > /tmp/mockdb/uci/wireless_default_radio0_wpa_group_rekey
  printf "0" > /tmp/mockdb/uci/wireless_default_radio0_disassoc_low_ack
  sh /repo/files/etc/uci-defaults/99-ar300m-ultimate
  [ "$(uci get system.@system[0].hostname)" = "Krones-Field-07" ] || { echo "FAIL: custom hostname clobbered!"; exit 1; }
  [ "$(uci get system.@system[0].log_size)" = "512" ] || { echo "FAIL: custom log_size lowered!"; exit 1; }
  [ "$(uci get network.lan.ipaddr)" = "192.168.50.1" ] || { echo "FAIL: custom LAN IP clobbered!"; exit 1; }
  [ "$(uci get network.wg0.proto)" = "wireguard" ] || { echo "FAIL: WireGuard wg0 config clobbered!"; exit 1; }
  [ "$(uci get network.ot.metric)" = "1" ] || { echo "FAIL: an updated router keeps the line port behind the Wi-Fi"; exit 1; }
  [ "$(uci get uhttpd.main.max_requests)" = "12" ] || { echo "FAIL: custom max_requests lowered!"; exit 1; }
  [ "$(uci get uhttpd.main.redirect_https)" = "0" ] || { echo "FAIL: custom redirect_https clobbered!"; exit 1; }
  [ "$(uci get dhcp.@dnsmasq[0].serversfile)" = "/etc/custom.servers" ] || { echo "FAIL: custom serversfile clobbered!"; exit 1; }
  [ "$(uci get dhcp.odhcpd.loglevel)" = "7" ] || { echo "FAIL: custom odhcpd loglevel clobbered!"; exit 1; }
  [ "$(uci get poaui.site1.server)" = "10.12.50.11" ] && [ "$(uci get poaui.site1.domain)" = "two.example.net" ] || { echo "FAIL: v3 split-DNS site not migrated!"; exit 1; }
  [ "$(uci get firewall.wireguard.masq)" = "0" ] || { echo "FAIL: custom firewall.wireguard.masq clobbered!"; exit 1; }
  [ "$(uci get wireless.radio0.htmode)" = "HT40" ] || { echo "FAIL: custom AP-only htmode clobbered!"; exit 1; }
  [ "$(uci get wireless.default_radio0.uapsd)" = "1" ] || { echo "FAIL: custom uapsd clobbered!"; exit 1; }
  [ "$(uci get wireless.default_radio0.wpa_group_rekey)" = "3600" ] || { echo "FAIL: custom wpa_group_rekey clobbered!"; exit 1; }
  [ "$(uci get wireless.default_radio0.disassoc_low_ack)" = "0" ] || { echo "FAIL: custom disassoc_low_ack clobbered!"; exit 1; }
  echo "[PASS] 99-ar300m-ultimate initializes stock defaults and preserves user sysupgrade overrides"
' sh "${SH_FILES[@]}"; then
  :
else
  fail "BusyBox ash syntax/functional test suite failed"
fi
return "$FAIL"
}

run_ucode_tests() {

# 6b. Real ucode -c -S compilation + VM mock runtime tests + 1:1 ACL/frontend schema parity
UCODE_TEST_IMAGE="poa-ucode-test:alpine"
if ! docker image inspect "$UCODE_TEST_IMAGE" >/dev/null 2>&1; then
  echo "==> Building cached ucode test image (${UCODE_TEST_IMAGE})..."
  docker build -t "$UCODE_TEST_IMAGE" - <<EOF >/dev/null
FROM ${ALPINE_IMAGE}
RUN for i in 1 2 3; do apk add --no-cache ucode && break; sleep 2; done; command -v ucode
EOF
fi

mkdir -p "$UCTEST_DIR/mocks" "$UCTEST_DIR/mockbin"

cat > "$UCTEST_DIR/mocks/uci.uc" <<'EOF'
'use strict';
import { readfile, writefile } from 'fs';

const DB_PATH = '/tmp/ucmock/uci.json';

function loadDb() {
	const raw = readfile(DB_PATH);
	if (!raw) return {};
	try {
		const o = json(raw);
		return type(o) == 'object' ? o : {};
	} catch (e) {
		return {};
	}
}

function saveDb(db) {
	writefile(DB_PATH, sprintf('%J', db));
}

function cursor() {
	let db = loadDb();
	return {
		load: function(pkg) {
			if (type(db[pkg]) != 'object') db[pkg] = {};
			return true;
		},
		get: function(pkg, sec, opt) {
			if (type(db[pkg]) != 'object' || type(db[pkg][sec]) != 'object') return null;
			if (opt == null) return db[pkg][sec]['.type'] || null;
			return exists(db[pkg][sec], opt) ? db[pkg][sec][opt] : null;
		},
		set: function(pkg, sec, optOrType, val) {
			if (type(db[pkg]) != 'object') db[pkg] = {};
			if (val === null) {
				if (type(db[pkg][sec]) != 'object') db[pkg][sec] = {};
				db[pkg][sec]['.type'] = optOrType;
				return true;
			}
			if (type(db[pkg][sec]) != 'object') db[pkg][sec] = {};
			db[pkg][sec][optOrType] = type(val) == 'array' ? val : `${val}`;
			return true;
		},
		delete: function(pkg, sec, opt) {
			if (type(db[pkg]) != 'object') return false;
			if (opt == null) {
				delete db[pkg][sec];
				return true;
			}
			if (type(db[pkg][sec]) == 'object') delete db[pkg][sec][opt];
			return true;
		},
		foreach: function(pkg, stype, cb) {
			if (type(db[pkg]) != 'object') return;
			for (let name, sec in db[pkg]) {
				if (type(sec) != 'object') continue;
				if (!stype || sec['.type'] == stype) {
					const copy = { '.name': name };
					for (let k, v in sec) copy[k] = v;
					cb(copy);
				}
			}
		},
		commit: function() {
			saveDb(db);
			return true;
		}
	};
}

export { cursor };
EOF

cat > "$UCTEST_DIR/mocks/ubus.uc" <<'EOF'
'use strict';

function connect() {
	return {
		call: function(obj, method, params) {
			if (obj == 'poa.guard' && method == 'status') {
				return {
					schema_version: 1,
					epoch: 3,
					mode: 'travel',
					last_krones_mode: 'krones_machine',
					source: 'init',
					manual_override: false,
					switch_pos: 'left',
					transition_in_progress: false,
					led_pattern: 'ts_up',
					led_trigger: 'none',
					led_brightness: 1,
					smart: {
						timestamp: 1700000000,
						eth1_carrier: 0,
						detected_type: 'no_cable',
						recommended_mode: 'travel',
						confidence: 'high',
						evidence: 'Mock cable unplugged',
						action_taken: 'Already in Travel Mode',
						history: []
					}
				};
			}
			if (obj == 'network.interface' && method == 'dump') {
				return {
					interface: [
						{ interface: 'lan', l3_device: 'br-lan', 'ipv4-address': [ { address: '192.168.8.1', mask: 24 } ] },
						{ interface: 'trm_wwan', l3_device: 'phy0-sta0', 'ipv4-address': [ { address: '172.20.10.2', mask: 28 } ], route: [ { target: '0.0.0.0', mask: 0, metric: 20, nexthop: '172.20.10.1' } ] }
					]
				};
			}
			if (obj == 'network.interface.trm_wwan' && method == 'status' && access('/tmp/ucmock/no-wwan')) return { up: false, pending: true };
			if (obj == 'network.interface.trm_wwan' && method == 'status') {
				return {
					uptime: 42,
					'ipv4-address': [ { address: '172.20.10.2', mask: 28 } ],
					route: [ { target: '0.0.0.0', nexthop: '172.20.10.1' } ]
				};
			}
			if (obj == 'wpa_supplicant.phy0-sta0' && method == 'control') {
				return { result: 'wpa_state=COMPLETED\nbssid=aa:bb:cc:dd:ee:ff\nkey_mgmt=WPA2-PSK\nssid=Hotel "VIP" 2.4G\nfreq=2437\n' };
			}
			if (obj == 'iwinfo' && method == 'scan') {
				return {
					results: [
						{ ssid: 'Hotel "VIP" 2.4G', channel: 6, signal: -55, encryption: { enabled: true } }
					]
				};
			}
			if (obj == 'iwinfo' && method == 'info') {
				warn('[FAIL] synchronous iwinfo.info ubus call would deadlock rpcd!\n');
				exit(1);
			}
			if (obj == 'system' && method == 'info') {
				return {
					uptime: 1234,
					load: [ 1024, 2048, 512 ],
					memory: { total: 120000000, available: 50000000 },
					swap: { total: 60000000, free: 60000000 },
					root: { total: 3400, used: 300, avail: 3100 }
				};
			}
			if (obj == 'network.wireless' && method == 'status') {
				return {};
			}
			return null;
		},
		disconnect: function() {}
	};
}

export { connect };
EOF

cat > "$UCTEST_DIR/mocks/nl80211.uc" <<'EOF'
'use strict';

const _const = {
	NL80211_CMD_GET_INTERFACE: 5,
	NL80211_CMD_GET_STATION: 17,
	NL80211_CMD_GET_SURVEY: 50,
	NL80211_CMD_GET_REG: 31,
	NL80211_CMD_GET_WIPHY: 1,
	NLM_F_DUMP: 768
};

function request(cmd, flags, attrs) {
	if (cmd == _const.NL80211_CMD_GET_INTERFACE) {
		return [
			{ ifname: 'phy0-ap0', wiphy: 0, wiphy_freq: 2437, channel_width: 1, wiphy_tx_power_level: 2000 },
			{ ifname: 'phy0-sta0', wiphy: 0, wiphy_freq: 2437 }
		];
	}
	if (cmd == _const.NL80211_CMD_GET_STATION) {
		if (attrs && attrs.dev == 'phy0-sta0') {
			return [ { mac: 'aa:bb:cc:dd:ee:ff', sta_info: { signal: -58, tx_bitrate: { bitrate: 722 }, rx_bitrate: { bitrate: 650 } } } ];
		}
		return [];
	}
	if (cmd == _const.NL80211_CMD_GET_SURVEY) {
		return [ { survey_info: { in_use: true, frequency: 2437, noise: -94 } } ];
	}
	if (cmd == _const.NL80211_CMD_GET_REG) {
		return { reg_alpha2: 'TH' };
	}
	if (cmd == _const.NL80211_CMD_GET_WIPHY) {
		return [ { wiphy: 0, wiphy_bands: { '0': { freqs: [ { freq: 2412, max_tx_power: 2000 }, { freq: 2472, max_tx_power: 2000 } ] } } } ];
	}
	return [];
}

export { _const as 'const', request };
EOF

cat > "$UCTEST_DIR/mocks/rtnl.uc" <<'EOF'
'use strict';

const _const = {
	RTM_GETADDR: 22,
	RTM_GETNEIGH: 30,
	NLM_F_DUMP: 768,
	AF_INET: 2,
	NUD_INCOMPLETE: 1,
	NUD_REACHABLE: 2,
	NUD_DELAY: 8,
	NUD_PROBE: 16,
	NUD_FAILED: 32,
	NUD_PERMANENT: 128
};

function request(cmd) {
	if (cmd == _const.RTM_GETADDR) {
		return [
			{ dev: 'br-lan', local: '192.168.8.1', prefixlen: 24 },
			{ dev: 'eth1', local: '10.10.20.30', prefixlen: 24 }
		];
	}
	if (cmd == _const.RTM_GETNEIGH) {
		return [
			{ dev: 'br-lan', dst: '192.168.8.100', lladdr: '11:22:33:44:55:66', state: _const.NUD_REACHABLE },
			{ dev: 'eth1', dst: '192.168.0.2', lladdr: 'aa:bb:cc:11:22:33', state: _const.NUD_REACHABLE }
		];
	}
	return [];
}

export { _const as 'const', request };
EOF

cat > "$UCTEST_DIR/mockbin/tailscale" <<'EOF'
#!/bin/sh
printf 'TS:%s\n' "$*" >> /tmp/ucmock/calls.log
exit 0
EOF
cat > "$UCTEST_DIR/mockbin/field-mode.sh" <<'EOF'
#!/bin/sh
printf 'FM:%s|%s\n' "${POA_SOURCE:-}" "$*" >> /tmp/ucmock/calls.log
echo "OK: mock switched"
exit 0
EOF
cat > "$UCTEST_DIR/mockbin/smart-mode.sh" <<'EOF'
#!/bin/sh
printf 'SM:%s\n' "$*" >> /tmp/ucmock/calls.log
exit 0
EOF
cat > "$UCTEST_DIR/mockbin/ping" <<'EOF'
#!/bin/sh
printf 'PING:%s\n' "$*" >> /tmp/ucmock/calls.log
exit 0
EOF
cat > "$UCTEST_DIR/mockbin/nc" <<'EOF'
#!/bin/sh
printf 'NC:%s\n' "$*" >> /tmp/ucmock/calls.log
exit 0
EOF
cat > "$UCTEST_DIR/mockbin/arping" <<'EOF'
#!/bin/sh
printf 'ARPING:%s\n' "$*" >> /tmp/ucmock/calls.log
if [ -f /tmp/ucmock/arping_busy_ips ]; then
  last=""
  for a in "$@"; do last="$a"; done
  if grep -Fxq "$last" /tmp/ucmock/arping_busy_ips; then
    echo "Received 1 response(s)"
    exit 1
  fi
fi
exit 0
EOF
cat > "$UCTEST_DIR/mockbin/ip" <<'EOF'
#!/bin/sh
exit 0
EOF
cat > "$UCTEST_DIR/mockbin/ts-init" <<'EOF'
#!/bin/sh
printf 'TSINIT:%s\n' "$*" >> /tmp/ucmock/calls.log
exit 0
EOF
printf '#!/bin/sh\ncat /tmp/ucmock/logread 2>/dev/null\n' > "$UCTEST_DIR/mockbin/logread"
chmod +x "$UCTEST_DIR/mockbin/"*

cat > "$UCTEST_DIR/test-plugins.uc" <<'EOF'
'use strict';
import { readfile, writefile, access, unlink } from 'fs';
import * as uloop from 'uloop';
import * as socket from 'socket';
import * as rpc from 'poa.rpc';
import * as report from 'poa.report';

function assert(cond, msg) {
	if (!cond) {
		warn('[FAIL] ucode runtime: ' + msg + '\n');
		exit(1);
	}
}

function loadPlugin(path) {
	const fn = loadfile(path, { raw_mode: true });
	assert(type(fn) == 'function', 'loadfile failed for ' + path);
	const out = fn();
	assert(type(out) == 'object', 'plugin must return object map: ' + path);
	return out;
}

function runJobToDone(obj, method, args) {
	const initRes = obj[method].call({ args: { ...(args || {}), async: true } });
	assert(initRes && initRes.job_id && initRes.pending === true, method + ' async must return pending job_id');
	let st = null;
	for (let i = 0; i < 60; i++) {
		uloop.run(100);
		st = obj.job_status.call({ args: { job_id: initRes.job_id } });
		if (st && st.status != 'running') break;
	}
	assert(st && st.status == 'done' && st.pending === false, method + ' job did not finish: ' + sprintf('%J', st));
	return st.result;
}

// Seed mock UCI database
writefile('/tmp/ucmock/uci.json', sprintf('%J', {
	fieldmode: {
		global: { '.type': 'global', mode: 'travel', last_krones_mode: 'krones_machine', ot_ip: '192.168.0.240', ot_netmask: '255.255.255.0', arp_check: '1' }
	},
	dhcp: { lan: { '.type': 'dhcp', ignore: '0' } },
	wireless: {
		radio0: { '.type': 'wifi-device', country: 'TH', channel: '6', htmode: 'HT20' },
		default_radio0: { '.type': 'wifi-iface', ssid: 'POA-WRT', encryption: 'psk2', disabled: '0' },
		rep_sta: { '.type': 'wifi-iface', ssid: 'Hotel "VIP" 2.4G', disabled: '0' }
	},
	poaui: {
		smart: { '.type': 'smart', policy: 'auto', revert_unplug: '1' },
		rf: { '.type': 'rf', turbo: '0' },
		split_dns: { '.type': 'split_dns', enabled: '1', ts_domain: 'example-tailnet.ts.net', ts_dns: '100.100.100.100' },
		site1: { '.type': 'dns_site', domain: 'one.example.net', server: '10.0.50.11' }
	},
	dhcp: {
		cfg01: { '.type': 'dnsmasq', rebind_domain: [ 'ts.net', 'one.example.net', 'keep.example.org' ] }
	},
	system: {
		cfg01: { '.type': 'system', hostname: 'AR300M-0001', zonename: 'UTC' }
	},
	uplinks: {
		net1: { '.type': 'network', ssid: 'Saved Net', encryption: 'psk2', key: 'saved-secret-1' }
	},
	firewall: {
		wireguard: { '.type': 'zone', name: 'wireguard', mtu_fix: '1', masq: '1' }
	},
	network: {
		wg0: { '.type': 'interface', proto: 'wireguard' }
	}
}));
writefile('/tmp/ucmock/wg.dump', sprintf('wg0\tSUPER_SECRET_PRIVKEY\tPUBKEY_IFACE\t51820\toff\nwg0\tPUBKEY_PEER\tSUPER_SECRET_PSK\t203.0.113.18:13231\t10.0.0.0/24,10.10.10.0/24\t%d\t1024\t2048\t25\n', time() - 10));
writefile('/tmp/ucmock/carrier', '0\n');
writefile('/tmp/ucmock/calls.log', '');

uloop.init();

const allPlugins = {};
const pluginFiles = [
	'/repo/luci-app-fieldmode/usr/share/rpcd/ucode/luci.fieldmode',
	'/repo/luci-app-repeater/usr/share/rpcd/ucode/luci.repeater',
	'/repo/luci-app-tailscale/usr/share/rpcd/ucode/luci.tailscale',
	'/repo/poa-command-center/usr/share/rpcd/ucode/luci.poaui-diag',
	'/repo/poa-command-center/usr/share/rpcd/ucode/luci.poaui-sys',
	'/repo/poa-command-center/usr/share/rpcd/ucode/luci.poaui'
];
for (let pf in pluginFiles) {
	const exp = loadPlugin(pf);
	for (let objName, methods in exp) {
		allPlugins[objName] = methods;
	}
}

// 1. Export signature manifest for 1:1 ACL & frontend parity verification
const sig = {};
for (let objName, methods in allPlugins) {
	sig[objName] = {};
	for (let mName, mDef in methods) {
		assert(type(mDef.call) == 'function', `${objName}.${mName} missing call()`);
		sig[objName][mName] = mDef.args ? keys(mDef.args) : [];
	}
}
writefile('/tmp/ucmock/signatures.json', sprintf('%J\n', sig));

// 2. luci.repeater tests (validation + hostile SSID + rich status + async scan)
const rep = allPlugins['luci.repeater'];
assert(rep.connect.call({ args: { ssid: 'bad\tssid', encryption: 'none' } }).rc == 1, 'repeater must reject control char SSID');
assert(rep.connect.call({ args: { ssid: '123456789012345678901234567890123', encryption: 'none' } }).rc == 1, 'repeater must reject 33-byte SSID');
assert(rep.connect.call({ args: { ssid: 'Hotel', encryption: 'none', channel: '99' } }).rc == 1, 'repeater must reject channel 99');
assert(rep.connect.call({ args: { ssid: 'Hotel', encryption: 'wep' } }).rc == 1, 'repeater must reject wep');
assert(rep.connect.call({ args: { ssid: 'Hotel', encryption: 'none', macaddr: 'not-a-mac' } }).rc == 1, 'repeater must reject invalid MAC');
assert(rep.connect.call({ args: { ssid: 'Hotel', encryption: 'psk2', password: 'short' } }).rc == 1, 'repeater must reject short password');
const hostileSsid = 'Hotel "VIP" $(touch /tmp/pwned)';
assert(length(hostileSsid) <= 32, 'hostile SSID must fit 32 bytes');
// Seed HT40 before connect to verify single-radio AP+STA enforces HT20 + safe AP defaults
const preRepUci = json(readfile('/tmp/ucmock/uci.json'));
preRepUci.wireless.radio0.htmode = 'HT40';
delete preRepUci.wireless.default_radio0.uapsd;
delete preRepUci.wireless.default_radio0.wpa_group_rekey;
writefile('/tmp/ucmock/uci.json', sprintf('%J', preRepUci));
assert(rep.connect.call({ args: { ssid: hostileSsid, encryption: 'psk2', password: 'validpass123', channel: '6' } }).rc == 0, 'repeater must accept hostile printable SSID safely');
assert(!access('/tmp/pwned'), 'hostile SSID triggered command execution!');
const postRepUci = json(readfile('/tmp/ucmock/uci.json'));
assert(postRepUci.wireless.radio0.htmode == 'HT20', 'repeater.connect must force HT20 for AP+STA');
assert(postRepUci.wireless.default_radio0.uapsd == '0', 'repeater.connect must default uapsd=0');
assert(postRepUci.wireless.default_radio0.wpa_group_rekey == '86400', 'repeater.connect must default wpa_group_rekey=86400');
const repSt = rep.status.call({ args: {} });
for (let f in [ 'connected', 'ssid', 'target_ssid', 'ip', 'gateway', 'channel', 'signal', 'tx_rate', 'rx_rate', 'bssid', 'key_mgmt', 'uptime', 'state', 'wpa_state', 'last_event', 'error_hint', 'enabled', 'scan_running' ]) {
	assert(exists(repSt, f), 'repeater.status missing field: ' + f);
}
assert(repSt.ssid == 'Hotel "VIP" 2.4G' && repSt.channel == '6', 'repeater.status failed to recover quoted SSID/channel via wpa_supplicant: ' + sprintf('%J', repSt));
// Wi-Fi connected, but no address: say what is going on instead of just waiting
writefile('/tmp/ucmock/no-wwan', '1');
for (let t in [ [ 'no_address', 'another access point' ], [ 'no_address_locked', 'Lock BSSID' ], [ '', '' ] ]) {
	writefile('/tmp/run/poa-uplink.json', sprintf('%J', { phase: 'ok', reason: t[0] }));
	const st = rep.status.call({ args: {} });
	assert(st.state == 'dhcp' && st.uplink_reason == t[0], `no address: ${st}`);
	assert(t[1] ? index(st.error_hint, t[1]) >= 0 : st.error_hint == '', `hint for '${t[0]}': ${st.error_hint}`);
}
// A handshake that breaks off means a wrong password only if the password never worked in this attempt
const broken = 'daemon.notice wpa_supplicant[1]: phy0-sta0: CTRL-EVENT-DISCONNECTED bssid=c0:00:00:00:00:01 reason=15\n';
const joinedOnce = 'daemon.notice wpa_supplicant[1]: phy0-sta0: WPA: Key negotiation completed with c0:00:00:00:00:02 [PTK=CCMP GTK=CCMP]\n';
const attempt = 'daemon.info poa-repeater[1]: connect-attempt\n';
for (let t in [ [ attempt + broken, 'auth_failed' ], [ attempt + joinedOnce + broken, 'dhcp' ], [ joinedOnce + attempt + broken, 'auth_failed' ] ]) {
	writefile('/tmp/ucmock/logread', t[0]);
	let answer = null;
	rep.status.call({ args: {}, defer: () => ({}), reply: (r) => { answer = r; } });
	for (let i = 0; i < 20 && !answer; i++) uloop.run(50);
	assert(answer?.state == t[1], `broken handshake: ${answer?.state}, expected ${t[1]}`);
}
unlink('/tmp/ucmock/logread');
unlink('/tmp/ucmock/no-wwan');
unlink('/tmp/run/poa-uplink.json');
const scanRes = runJobToDone(rep, 'scan', {});
assert(type(scanRes.results) == 'array' && length(scanRes.results) == 1, 'repeater.scan async result invalid');
assert(rep.connect.call({ args: { ssid: 'Hotel', encryption: 'psk2', password: '' } }).rc == 1, 'repeater must not fall back to an open network');

// 3. luci.fieldmode tests (validation + status + async apply/probe + flock check)
const fm = allPlugins['luci.fieldmode'];
const fmSt = fm.status.call({ args: {} });
for (let f in [ 'mode', 'ot_ip', 'ot_netmask', 'ot_gateway', 'ot_routes', 'l2_client', 'eth1_link', 'eth1_ip', 'lan_ip', 'dhcp_off', 'manual_override', 'switch_pos', 'transition_in_progress', 'led_pattern', 'profiles' ]) {
	assert(exists(fmSt, f), 'fieldmode.status missing field: ' + f);
}
assert(fm.probe.call({ args: { ot_ip: '300.0.0.1' } }).error == 'Invalid IP', 'fieldmode.probe accepted 300.0.0.1');
assert(fm.save_profile.call({ args: { name: 'Bad', mode: 'krones_line', ot_ip: '10.0.0.2', ot_netmask: '255.0.255.0' } }).rc == 1, 'fieldmode.save_profile accepted non-contiguous netmask');
assert(fm.save_profile.call({ args: { name: 'Bad2', mode: 'krones_line', ot_ip: '10.0.0.2', ot_netmask: '255.255.255.0', ot_routes: '10.0.0.0/99' } }).rc == 1, 'fieldmode.save_profile accepted /99 CIDR');
assert(fm.save_profile.call({ args: { name: 'BadNet', mode: 'krones_machine', ot_ip: '192.168.0.0', ot_netmask: '255.255.255.0' } }).rc == 1, 'fieldmode.save_profile accepted network address .0');
assert(fm.save_profile.call({ args: { name: 'BadBcast', mode: 'krones_machine', ot_ip: '192.168.0.255', ot_netmask: '255.255.255.0' } }).rc == 1, 'fieldmode.save_profile accepted broadcast address .255');
assert(fm.save_profile.call({ args: { name: 'BadGw', mode: 'krones_line', ot_ip: '10.50.10.240', ot_netmask: '255.255.255.0', ot_gateway: '10.50.20.1' } }).rc == 1, 'fieldmode.save_profile accepted out-of-subnet gateway');
assert(fm.save_profile.call({ args: { name: 'SelfGw', mode: 'krones_line', ot_ip: '10.50.10.240', ot_netmask: '255.255.255.0', ot_gateway: '10.50.10.240' } }).rc == 1, 'fieldmode.save_profile accepted self gateway');
const spOk = fm.save_profile.call({ args: { name: 'LineA', mode: 'krones_line', ot_ip: '10.50.0.240', ot_netmask: '255.255.255.0', ot_gateway: '10.50.0.1', ot_routes: '10.50.0.0/16' } });
assert(spOk.rc == 0 && spOk.id, 'fieldmode.save_profile failed on valid profile: ' + sprintf('%J', spOk));
assert(fm.delete_profile.call({ args: { id: spOk.id } }).rc == 0, 'fieldmode.delete_profile failed');
// NDC catalog save_profile validation + get_line_catalog + delete cleanup
assert(fm.save_profile.call({ args: { name: 'BadTech', mode: 'krones_line', ot_ip: '10.245.16.245', ot_netmask: '255.255.255.128', ot_gateway: '10.245.16.129', tech_ips: '10.245.16.10' } }).rc == 1, 'save_profile accepted out-of-subnet tech_ip');
assert(fm.save_profile.call({ args: { name: 'GwTech', mode: 'krones_line', ot_ip: '10.245.16.245', ot_netmask: '255.255.255.128', ot_gateway: '10.245.16.129', tech_ips: '10.245.16.129' } }).rc == 1, 'save_profile accepted gateway as tech_ip');
const ndcCatJson = sprintf('%J', { meta: { customer: 'Carlsberg', vlan_id: '16' }, devices: [ { ip: '10.245.16.143', eq: 'K1', machine: 'Filler', desc: 'main control', host: 'K1-PLC01', role: 'plc' } ] });
const spNdc = fm.save_profile.call({ args: { name: 'NDC Test', mode: 'krones_line', ot_ip: '10.245.16.245', ot_netmask: '255.255.255.128', ot_gateway: '10.245.16.129', tech_ips: '10.245.16.245 10.245.16.246', probe_ips: '10.245.16.129 10.245.16.143', customer: 'Carlsberg', vlan_id: '16', subnet_id: '10.245.16.128', line_json: ndcCatJson } });
assert(spNdc.rc == 0 && spNdc.devices_count == 1 && spNdc.tech_ips_count == 2, 'save_profile NDC failed: ' + sprintf('%J', spNdc));
const gotCat = fm.get_line_catalog.call({ args: { id: spNdc.id } });
assert(gotCat.ok === true && gotCat.catalog.devices[0].host == 'K1-PLC01', 'get_line_catalog failed: ' + sprintf('%J', gotCat));
assert(fm.delete_profile.call({ args: { id: spNdc.id } }).rc == 0, 'delete_profile NDC failed');
assert(fm.get_line_catalog.call({ args: { id: spNdc.id } }).ok === false, 'delete_profile did not remove catalog file');
assert(fm.apply.call({ args: { mode: 'bogus' } }).rc == 1, 'fieldmode.apply accepted bogus mode');
const apRes = runJobToDone(fm, 'apply', { mode: 'krones_machine', ot_ip: '192.168.0.240', ot_netmask: '255.255.255.0', ot_gateway: '', ot_routes: '' });
assert(apRes.rc == 0, 'fieldmode.apply async failed: ' + sprintf('%J', apRes));
const apNoArp = fm.apply.call({ args: { mode: 'krones_machine', ot_ip: '192.168.0.240', arp_check: false } });
assert(apNoArp.rc === 1 && index(apNoArp.output, 'cannot be disabled') >= 0, 'apply must refuse to skip the duplicate-IP check: ' + sprintf('%J', apNoArp));
for (let badMac in [ '', 'junk', 'ff:ff:ff:ff:ff:ff', '01:00:5e:00:00:01' ]) {
	const apBad = fm.apply.call({ args: { mode: 'krones_l2', l2_client: badMac } });
	assert(apBad.rc === 1 && index(apBad.output, 'MAC address') >= 0, 'apply must refuse L2 without one laptop: ' + sprintf('%J', apBad));
}
const prResTravel = runJobToDone(fm, 'probe', { ot_ip: '192.168.0.240' });
assert(prResTravel.plc_ip == '192.168.0.2' && prResTravel.hmi_ip == '192.168.0.250' && prResTravel.plc_ping == 1, 'fieldmode.probe async failed');
assert(prResTravel.ot_active === false && length(prResTravel.warning) > 0, 'fieldmode.probe missing travel warning: ' + sprintf('%J', prResTravel));
{
	const udb = json(readfile('/tmp/ucmock/uci.json'));
	udb.fieldmode.global.mode = 'krones_machine';
	writefile('/tmp/ucmock/uci.json', sprintf('%J', udb));
	const prResOt = runJobToDone(fm, 'probe', { ot_ip: '192.168.0.240' });
	assert(prResOt.ot_active === true && prResOt.warning == '', 'fieldmode.probe unexpected warning in krones_machine: ' + sprintf('%J', prResOt));
	udb.fieldmode.global.mode = 'travel';
	writefile('/tmp/ucmock/uci.json', sprintf('%J', udb));
}

// 4. luci.tailscale tests (validation + no --reset/--timeout + async apply/action)
const ts = allPlugins['luci.tailscale'];
const tsSt = ts.status.call({ args: {} });
for (let f in [ 'running', 'version', 'user_stopped', 'data', 'prefs', 'job' ]) {
	assert(exists(tsSt, f), 'tailscale.status missing field: ' + f);
}
assert(ts.apply.call({ args: { exit_node: '-bad;id' } }).rc == 1, 'tailscale.apply accepted hostile exit_node');
assert(ts.action.call({ args: { cmd: 'rm -rf /' } }).rc == 1, 'tailscale.action accepted unknown cmd');
const tsAp = runJobToDone(ts, 'apply', { exit_node: '100.64.0.10', accept_routes: true, ssh: true, advertise_exit: false, accept_dns: false });
assert(tsAp.rc == 0, 'tailscale.apply async failed: ' + sprintf('%J', tsAp));
const tsDown = runJobToDone(ts, 'action', { cmd: 'down' });
assert(tsDown.rc == 0 && access('/tmp/ucmock/ts_user_stopped'), 'tailscale.action down did not set user_stopped');
const calls = readfile('/tmp/ucmock/calls.log') || '';
assert(index(calls, 'FM:ui|apply krones_machine') >= 0, 'fieldmode.apply missing POA_SOURCE=ui');
assert(index(calls, '--reset') < 0, 'tailscale must never call --reset');
assert(index(calls, '--timeout') < 0, 'tailscale must never call --timeout');
assert(index(calls, '--exit-node=100.64.0.10') >= 0, 'tailscale set missing --exit-node');

// 5. luci.poaui-diag tests (leading dash, injection host, bad port, bad subnet, real TCP socket probe, carrier/L2 ot_scan)
const diag = allPlugins['luci.poaui-diag'];
assert(diag.tool_test.call({ args: { host: '-c1', port: '', mode: 'ping' } }).rc == 1, 'tool_test accepted leading dash');
assert(diag.tool_test.call({ args: { host: '1.1.1.1;touch /tmp/pwned', port: '', mode: 'ping' } }).rc == 1, 'tool_test accepted shell metachar host');
assert(diag.tool_test.call({ args: { host: '1.1.1.1', port: '99999', mode: 'tcp' } }).rc == 1, 'tool_test accepted port 99999');
assert(diag.ot_scan.call({ args: { subnet: '999.0.0' } }).error == 'Invalid subnet prefix', 'ot_scan accepted 999.0.0');

// Real loopback TCP probe tests (rpc.tcpProbe + tool_test TCP open/closed)
const srv = socket.listen('127.0.0.1', 0, { family: socket.AF_INET, socktype: socket.SOCK_STREAM });
assert(srv != null, 'failed to bind loopback test listener');
const openPort = srv.sockname().port;
assert(rpc.tcpProbe('127.0.0.1', openPort, 1000) === true, 'rpc.tcpProbe must return true for open port');
const openTool = runJobToDone(diag, 'tool_test', { host: '127.0.0.1', port: `${openPort}`, mode: 'tcp' });
assert(openTool.rc == 0 && index(openTool.output, '-> OPEN') >= 0, 'tool_test TCP open mismatch: ' + sprintf('%J', openTool));
srv.close();
assert(rpc.tcpProbe('127.0.0.1', openPort, 500) === false, 'rpc.tcpProbe must return false for closed port');
const closedTool = runJobToDone(diag, 'tool_test', { host: '127.0.0.1', port: `${openPort}`, mode: 'tcp' });
assert(closedTool.rc == 0 && index(closedTool.output, '-> CLOSED / TIMEOUT') >= 0, 'tool_test TCP closed mismatch: ' + sprintf('%J', closedTool));
assert(rpc.tcpProbe('192.0.2.1', 102, 200) === false, 'rpc.tcpProbe must time out cleanly on unreachable IP');

// ot_scan: carrier=0 returns empty suggested_free
writefile('/tmp/ucmock/carrier', '0\n');
const otNoCable = runJobToDone(diag, 'ot_scan', { subnet: '192.168.0' });
assert(otNoCable.prefix == '192.168.0' && otNoCable.carrier === 0 && length(otNoCable.suggested_free) == 0, 'ot_scan no-cable must return empty suggested_free: ' + sprintf('%J', otNoCable));

// ot_scan: carrier=1 in krones_machine probes -I eth1 and excludes busy IP 192.168.0.240
{
	const udb = json(readfile('/tmp/ucmock/uci.json'));
	udb.fieldmode.global.mode = 'krones_machine';
	writefile('/tmp/ucmock/uci.json', sprintf('%J', udb));
	writefile('/tmp/ucmock/carrier', '1\n');
	writefile('/tmp/ucmock/arping_busy_ips', '192.168.0.240\n');
	writefile('/tmp/ucmock/calls.log', '');
	const otMach = runJobToDone(diag, 'ot_scan', { subnet: '192.168.0' });
	const logMach = readfile('/tmp/ucmock/calls.log') || '';
	assert(otMach.carrier === 1 && otMach.probe_dev == 'eth1', 'ot_scan krones_machine wrong probe_dev: ' + sprintf('%J', otMach));
	assert(index(logMach, 'ARPING:-D -I eth1 -c 1 -w 1 -- 192.168.0.240') >= 0, 'ot_scan krones_machine did not probe eth1');
	assert(!('192.168.0.240' in otMach.suggested_free) && ('192.168.0.241' in otMach.suggested_free) && length(otMach.suggested_free) == 4, 'ot_scan did not filter busy IP: ' + sprintf('%J', otMach));

	// ot_scan: carrier=1 in krones_l2 probes -I br-lan and returns br-lan neighbor
	udb.fieldmode.global.mode = 'krones_l2';
	writefile('/tmp/ucmock/uci.json', sprintf('%J', udb));
	writefile('/tmp/ucmock/arping_busy_ips', '');
	writefile('/tmp/ucmock/calls.log', '');
	const otL2 = runJobToDone(diag, 'ot_scan', { subnet: '192.168.8' });
	const logL2 = readfile('/tmp/ucmock/calls.log') || '';
	assert(otL2.carrier === 1 && otL2.probe_dev == 'br-lan', 'ot_scan krones_l2 wrong probe_dev: ' + sprintf('%J', otL2));
	assert(index(logL2, 'ARPING:-D -I br-lan -c 1 -w 1 -- 192.168.8.240') >= 0, 'ot_scan krones_l2 did not probe br-lan');
	assert(length(otL2.neighbors) == 1 && otL2.neighbors[0].ip == '192.168.8.100', 'ot_scan krones_l2 missing br-lan neighbor: ' + sprintf('%J', otL2));

	udb.fieldmode.global.mode = 'travel';
	writefile('/tmp/ucmock/uci.json', sprintf('%J', udb));
	writefile('/tmp/ucmock/carrier', '0\n');
}

// ot_scan explicit ips list & device_probe tests
{
	writefile('/tmp/ucmock/carrier', '1\n');
	writefile('/tmp/ucmock/arping_busy_ips', '10.245.16.245\n');
	const otExp = runJobToDone(diag, 'ot_scan', { subnet: '10.245.16', ips: '10.245.16.245 10.245.16.246' });
	assert(length(otExp.results) == 2 && otExp.results[0].free === false && otExp.results[1].free === true, 'ot_scan explicit ips failed: ' + sprintf('%J', otExp));
	assert(length(otExp.suggested_free) == 1 && otExp.suggested_free[0] == '10.245.16.246', 'ot_scan explicit suggested_free mismatch');
	writefile('/tmp/ucmock/carrier', '0\n');

	assert(diag.device_probe.call({ args: { ip: '999.0.0.1', ports: '80' } }).error == 'Invalid IP', 'device_probe accepted invalid IP');
	const srv2 = socket.listen('127.0.0.1', 0, { family: socket.AF_INET, socktype: socket.SOCK_STREAM });
	const dpPort = srv2.sockname().port;
	const dpRes = runJobToDone(diag, 'device_probe', { ip: '127.0.0.1', ports: `${dpPort}` });
	srv2.close();
	assert(dpRes.ip == '127.0.0.1' && dpRes.ping == 1 && dpRes.ports[`${dpPort}`] == 1, 'device_probe failed: ' + sprintf('%J', dpRes));
}

const smRes = runJobToDone(diag, 'smart_detect', { apply: false });
assert(smRes.rc == 0 && type(smRes.state) == 'object', 'smart_detect async failed');
assert(index(readfile('/tmp/ucmock/calls.log'), 'SM:detect --suggest --wait --manual\n') >= 0, 'smart_detect does not say that a person asked');
assert(!access('/tmp/pwned'), 'diagnostics triggered command execution!');

// 6. luci.poaui tests (including zero-secret WireGuard dump parser & Split-DNS RPC)
const poa = allPlugins['luci.poaui'];
const ov = poa.overview.call({ args: {} });
assert(ov.sta_ssid == hostileSsid && ov.wifi_noise == '-94' && ov.led_pattern == 'ts_up', 'poaui.overview telemetry mismatch: ' + sprintf('%J', ov));
assert(ov.wg_status && ov.wg_status.connected === true && ov.wg_status.mss_clamp === 1380 && ov.wg_status.zone_ready === true, 'wg_status mismatch: ' + sprintf('%J', ov.wg_status));
const ovJson = sprintf('%J', ov);
assert(index(ovJson, 'SUPER_SECRET_PRIVKEY') < 0 && index(ovJson, 'SUPER_SECRET_PSK') < 0, 'WireGuard secret leaked in overview JSON!');
assert(index(ovJson, '203.0.113.18:13231') >= 0, 'WireGuard peer endpoint missing from overview JSON');
assert(poa.split_dns_set.call({ args: { enabled: true, sites: [ { domain: 'one.example.net/1.2.3.4', server: '10.0.50.11' } ] } }).rc == 1, 'split_dns_set accepted malicious domain');
assert(poa.split_dns_set.call({ args: { enabled: true, sites: [ { domain: 'one.example.net', server: '999.1.1.1' } ] } }).rc == 1, 'split_dns_set accepted invalid IP');
assert(poa.split_dns_set.call({ args: { enabled: true, sites: [ { domain: 'one.example.net', server: '' } ] } }).rc == 1, 'split_dns_set accepted a site without server');
const sdOk = poa.split_dns_set.call({ args: { enabled: true, sites: [ { domain: 'Two.example.net', server: '10.12.50.11' } ], ts_domain: 'example-tailnet.ts.net', ts_dns: '100.100.100.100' } });
assert(sdOk.rc == 0 && length(sdOk.split_dns.sites) == 1 && sdOk.split_dns.sites[0].domain == 'two.example.net', 'split_dns_set failed on valid update: ' + sprintf('%J', sdOk));
assert(poa.overview.call({ args: {} }).split_dns.sites[0].server == '10.12.50.11', 'overview did not reflect the new site');
assert(join(' ', json(readfile('/tmp/ucmock/uci.json')).dhcp.cfg01.rebind_domain) == 'ts.net keep.example.org two.example.net', 'rebind_domain not kept in step with the sites');

assert(poa.ap_set.call({ args: { ssid: 'bad\x01name' } }).rc == 1, 'ap_set accepted control char SSID');
assert(poa.ap_set.call({ args: { channel: '6' } }).rc == 0, 'ap_set partial channel update failed');
assert(poa.ap_set.call({ args: { encryption: 'psk2' } }).rc == 1, 'ap_set accepted WPA without any key');
assert(poa.ap_set.call({ args: { encryption: 'psk2', key: 'validpass123' } }).rc == 0, 'ap_set rejected WPA with a key');
assert(poa.smart_config.call({ args: { policy: 'suggest', revert_unplug: false } }).rc == 0, 'smart_config failed');
assert(poa.smart_status.call({ args: {} }).policy == 'suggest', 'smart_status did not reflect updated policy');

// First setup: only while pending, only with a router password
const goodSetup = { ssid: 'My Router', key: 'long-enough', country: 'DE', zonename: 'Europe/Berlin', hostname: 'AR300M-0001' };
assert(poa.setup_apply.call({ args: goodSetup }).rc == 1, 'setup_apply ran without a pending setup');
writefile('/tmp/ucmock/setup.json', '{"setup":true}');
writefile('/tmp/ucmock/zoneinfo.uc', "export default {\n\t'Europe/Berlin': 'CET-1CEST,M3.5.0,M10.5.0/3',\n};\n");
writefile('/tmp/ucmock/shadow', 'daemon:*:0\nroot::0:0:99999:7:::\n');
assert(poa.setup_apply.call({ args: goodSetup }).rc == 1, 'setup_apply ran without a router password');
writefile('/tmp/ucmock/shadow', 'root:$5$x:0:0:99999:7:::\n');
assert(poa.setup_apply.call({ args: { ...goodSetup, key: 'short' } }).rc == 1, 'setup_apply accepted a short key');
assert(poa.setup_apply.call({ args: { ...goodSetup, country: 'Germany' } }).rc == 1, 'setup_apply accepted a bad country');
assert(poa.setup_apply.call({ args: { ...goodSetup, hostname: 'a b' } }).rc == 1, 'setup_apply accepted a bad host name');
assert(poa.overview.call({ args: {} }).setup_pending === true, 'overview must report the pending setup');
assert(poa.overview.call({ args: {} }).update_version === '', 'overview announced an update without a check');
writefile('/tmp/ucmock/update.json', '{"checked":1,"latest":{"version":"9.9.9"}}');
assert(poa.overview.call({ args: {} }).update_version == '9.9.9', 'overview did not announce the saved version');
assert(poa.setup_apply.call({ args: goodSetup }).rc == 0 && !access('/tmp/ucmock/setup.json'), 'setup_apply failed');
{
	const w = json(readfile('/tmp/ucmock/uci.json')).wireless;
	assert(json(readfile('/tmp/ucmock/uci.json')).system.cfg01.timezone == 'CET-1CEST,M3.5.0,M10.5.0/3', 'setup_apply did not set the time zone');
	assert(w.default_radio0.ssid == 'My Router' && w.default_radio0.key == 'long-enough' && w.radio0.country == 'DE', 'setup_apply did not save the Wi-Fi');
}

// Saved networks: listed without keys, joined without a password, forgotten on request
const st1 = rep.status.call({ args: {} });
assert(length(st1.saved) == 1 && st1.saved[0].ssid == 'Saved Net' && index(sprintf('%J', st1), 'saved-secret-1') < 0, 'saved networks wrong or key leaked: ' + sprintf('%J', st1.saved));
assert(rep.connect.call({ args: { ssid: 'Saved Net', password: '', encryption: 'psk2' } }).rc == 0, 'connect to a saved network asked for a password');
assert(json(readfile('/tmp/ucmock/uci.json')).wireless.rep_sta.key == 'saved-secret-1', 'saved key not used');
assert(rep.connect.call({ args: { ssid: 'Unknown Net', password: '', encryption: 'psk2' } }).rc != 0, 'unknown WPA network joined without a password');
assert(rep.forget.call({ args: { ssid: 'Nope' } }).rc == 1, 'forget accepted an unknown network');
assert(rep.forget.call({ args: { ssid: 'Saved Net' } }).rc == 0 && length(rep.status.call({ args: {} }).saved) == 0, 'forget failed');

// Updates need a check first; the support report hides secrets
const sys = allPlugins['luci.poaui-sys'];
assert(sys.update_install.call({ args: { version: '9.9.9' } }).rc == 1, 'update_install ran without a check');
assert(report.redactUci("wireless.a.key='se cret'\nwireless.a.ssid='x'\nfieldmode.p.customer='ACME\nCorp'\nfieldmode.p.ot_ip='1.2.3.4'") ==
	"wireless.a.key='***'\nwireless.a.ssid='x'\nfieldmode.p.customer='***'\nfieldmode.p.ot_ip='1.2.3.4'", 'redactUci mismatch');
assert(index(report.redactLog('psk=hunter22 at AA:BB:CC:DD:EE:FF https://login.tailscale.com/a/123'), 'hunter22') < 0 &&
	index(report.redactLog('x AA:BB:CC:DD:EE:FF'), 'DD:EE:FF') < 0, 'redactLog mismatch');
const STARTS = '== Unexpected starts (power pulled, crash or reset; ? = time unknown) ==\n';
assert(index(sys.support_report.call({ args: {} }).text, STARTS + 'none\n') >= 0, 'support report without unexpected starts');
writefile('/tmp/ucmock/restarts.log', '?\n2026-01-02T03:04Z\n');
assert(index(sys.support_report.call({ args: {} }).text, STARTS + '?\n2026-01-02T03:04Z\n') >= 0, 'support report does not list unexpected starts');

print('[PASS] ucode VM mock runtime tests passed for all 6 plugins\n');
EOF

cat > "$UCTEST_DIR/run.sh" <<'EOF'
#!/bin/sh
set -eu
mkdir -p /usr/share/ucode/poa /tmp/ucmock /var/lock /tmp/run /etc/config
: > /etc/config/uplinks
cp /repo/files/usr/share/ucode/poa/*.uc /usr/share/ucode/poa/
cp /uctest/mocks/*.uc /usr/share/ucode/
export PATH="/uctest/mockbin:$PATH"

ucode -S -e "import * as rpc from 'poa.rpc'; if (type(rpc.createJobManager) != 'function') exit(1);"
echo "[PASS] ucode -S module compile OK: files/usr/share/ucode/poa/rpc.uc"
ucode -S /repo/scripts/testdata/test-uplink.uc

for uf in \
  /repo/poa-command-center/usr/share/rpcd/ucode/luci.poaui \
  /repo/poa-command-center/usr/share/rpcd/ucode/luci.poaui-diag \
  /repo/poa-command-center/usr/share/rpcd/ucode/luci.poaui-sys \
  /repo/files/usr/sbin/poa-uplinkd \
  /repo/luci-app-fieldmode/usr/share/rpcd/ucode/luci.fieldmode \
  /repo/luci-app-repeater/usr/share/rpcd/ucode/luci.repeater \
  /repo/luci-app-tailscale/usr/share/rpcd/ucode/luci.tailscale \
  /repo/poa-command-center/usr/sbin/poa-smartd; do
  ucode -c -S -o /dev/null "$uf"
  echo "[PASS] ucode -c -S OK: ${uf#/repo/}"
done

POA_TEST_NO_SPAWN=1 \
POA_LINES_DIR=/tmp/ucmock/lines \
POA_CARRIER_FILE=/tmp/ucmock/carrier \
POA_ETH1_MASTER=/tmp/ucmock/eth1_master \
POA_FIELDMODE_BIN=/uctest/mockbin/field-mode.sh \
POA_SETUP_FLAG=/tmp/ucmock/setup.json \
POA_UPDATE_FILE=/tmp/ucmock/update.json \
POA_RESTART_DIR=/tmp/ucmock \
POA_SHADOW=/tmp/ucmock/shadow \
POA_ZONES=/tmp/ucmock/zoneinfo.uc \
POA_SMARTMODE_BIN=/uctest/mockbin/smart-mode.sh \
POA_TS_BIN=/uctest/mockbin/tailscale \
POA_TS_INIT=/uctest/mockbin/ts-init \
POA_TS_SOCK=/tmp/ucmock/nonexistent.sock \
POA_TS_STOP_FLAG=/tmp/ucmock/ts_user_stopped \
POA_CONTROL_LOCK=/var/lock/poa-control.lock \
POA_WG_DUMP_FILE=/tmp/ucmock/wg.dump \
  ucode /uctest/test-plugins.uc

# Tier-1 flock contention test for ucode luci.fieldmode.save_profile
(
  exec 9>/var/lock/poa-control.lock
  flock -x 9
  sleep 2
) &
hpid=$!
sleep 0.1
POA_LOCK_TIMEOUT=0 POA_CONTROL_LOCK=/var/lock/poa-control.lock ucode -e '
  const fm = loadfile("/repo/luci-app-fieldmode/usr/share/rpcd/ucode/luci.fieldmode", { raw_mode: true })()["luci.fieldmode"];
  const r = fm.save_profile.call({ args: { name: "Blocked", mode: "krones_machine", ot_ip: "10.90.0.240", ot_netmask: "255.255.255.0" } });
  if (!r || r.rc != 1) { warn("save_profile ignored held lock: " + sprintf("%J\n", r)); exit(1); }
  print("[PASS] ucode luci.fieldmode.save_profile fails cleanly when control lock is held\n");
'
wait "$hpid"

cp /tmp/ucmock/signatures.json /out/signatures.json

# Test field-mode.sh sync_line_hosts ucode generator directly with real ucode
mkdir -p /tmp/ucmock/synctest
printf '{"schema_version":1,"id":"ndcB","devices":[{"ip":"10.50.10.21","host":"K1-PLC01"},{"ip":"10.50.10.22","host":"bad host!"},{"ip":"10.50.10.23","host":"k1-plc01"}]}' > /tmp/ucmock/synctest/ndcB.json
POA_SYNC_CAT=/tmp/ucmock/synctest/ndcB.json POA_SYNC_OUT=/tmp/ucmock/synctest/hosts \
  ucode -e "$(sed -n '/POA_SYNC_CAT=.*ucode -e '\''/{n;:a;/'\'' 7>&-/!{p;n;ba;}}' /repo/luci-app-fieldmode/usr/sbin/field-mode.sh)"
grep -qx "10.50.10.21 K1-PLC01" /tmp/ucmock/synctest/hosts || { echo "FAIL: real ucode sync_line_hosts missing K1-PLC01"; exit 1; }
! grep -q "bad host" /tmp/ucmock/synctest/hosts || { echo "FAIL: real ucode sync_line_hosts accepted invalid hostname"; exit 1; }
! grep -q "10.50.10.23" /tmp/ucmock/synctest/hosts || { echo "FAIL: real ucode sync_line_hosts failed case-insensitive dedup"; exit 1; }
echo "[PASS] real ucode sync_line_hosts generated validated, deduplicated hosts file"
EOF
chmod +x "$UCTEST_DIR/run.sh"
mkdir -p "$UCTEST_DIR/out"

if docker run --rm -v "$REPO_ROOT:/repo:ro" -v "$UCTEST_DIR:/uctest:ro" -v "$UCTEST_DIR/out:/out" "$UCODE_TEST_IMAGE" sh /uctest/run.sh; then
  pass "ucode -c -S compilation & VM mock runtime tests passed"
else
  fail "ucode -c -S compilation or VM mock runtime tests failed"
fi

# 6c. Verify 1:1 ACL & frontend call/arg schema parity against exported ucode signatures
if python3 - "$UCTEST_DIR/out/signatures.json" <<'PY'
import json, os, re, sys

sig_path = sys.argv[1]
if not os.path.isfile(sig_path):
    print("[FAIL] missing signatures.json from ucode test runner", file=sys.stderr)
    sys.exit(1)

sig = json.load(open(sig_path, "r", encoding="utf-8"))
errors = []

# 1. Every ACL method for our 5 luci.* objects must exist in exported ucode signatures
acl_files = [
    "luci-app-fieldmode/usr/share/rpcd/acl.d/luci-app-fieldmode.json",
    "luci-app-repeater/usr/share/rpcd/acl.d/luci-app-repeater.json",
    "luci-app-tailscale/usr/share/rpcd/acl.d/luci-app-tailscale.json",
    "poa-command-center/usr/share/rpcd/acl.d/luci-app-poaui.json",
]
for af in acl_files:
    data = json.load(open(af, "r", encoding="utf-8"))
    for role, rdef in data.items():
        for perm in ("read", "write"):
            ub = rdef.get(perm, {}).get("ubus", {})
            for obj, methods in ub.items():
                if not obj.startswith("luci."):
                    continue
                if obj not in sig:
                    errors.append(f"{af}: ACL object '{obj}' missing from ucode plugins")
                    continue
                for m in methods:
                    if m not in sig[obj]:
                        errors.append(f"{af}: ACL method '{obj}.{m}' missing from ucode plugin")

# 2. Classic LuCI rpc.declare() calls must match object, method, and declared params
luci_views = [
    "luci-app-fieldmode/www/luci-static/resources/view/fieldmode/index.js",
    "luci-app-repeater/www/luci-static/resources/view/repeater/index.js",
    "luci-app-tailscale/www/luci-static/resources/view/tailscale/status.js",
]
for vf in luci_views:
    txt = open(vf, "r", encoding="utf-8").read()
    for m in re.finditer(r"rpc\.declare\(\{([^}]+)\}\)", txt, re.S):
        blk = m.group(1)
        om = re.search(r"object:\s*'([^']+)'", blk)
        mm = re.search(r"method:\s*'([^']+)'", blk)
        if not om or not mm:
            continue
        obj, meth = om.group(1), mm.group(1)
        if obj not in sig or meth not in sig[obj]:
            errors.append(f"{vf}: rpc.declare targets missing method '{obj}.{meth}'")
            continue
        pm = re.search(r"params:\s*\[([^\]]+)\]", blk)
        if pm:
            allowed = set(sig[obj][meth])
            for p in re.findall(r"'([^']+)'", pm.group(1)):
                if p not in allowed:
                    errors.append(f"{vf}: param '{p}' not declared in ucode args for '{obj}.{meth}' (allowed: {sorted(allowed)})")

# 3. POA Command Center app.js ubus()/ubusPollJob() calls must match object, method, and arg keys
app_txt = "\n".join(open(f"poa-command-center/www/poa/{f}.js", "r", encoding="utf-8").read() for f in ("app", "home", "line", "settings", "tools", "setup"))
sig["luci"] = {"setPassword": ["username", "password"]}
for m in re.finditer(r"ubus(?:PollJob)?\(\s*'(luci(?:\.[^']+)?)'\s*,\s*'([^']+)'(?:\s*,\s*\{([^}]*)\})?", app_txt, re.S):
    obj, meth, argblk = m.group(1), m.group(2), m.group(3)
    if obj not in sig or meth not in sig[obj]:
        errors.append(f"app.js: call targets missing method '{obj}.{meth}'")
        continue
    if argblk:
        allowed = set(sig[obj][meth])
        for k in re.findall(r"(?:^|,)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(?=:|\s*,|\s*$)", argblk):
            if k not in allowed:
                errors.append(f"app.js: arg '{k}' not declared in ucode args for '{obj}.{meth}' (allowed: {sorted(allowed)})")

if errors:
    for e in errors:
        print("[FAIL]", e, file=sys.stderr)
    sys.exit(1)
print("[PASS] 1:1 ACL & frontend call/arg schema parity verified across all 6 ucode plugins")
PY
then
  :
else
  fail "ACL/frontend schema parity check failed"
fi
return "$FAIL"
}

# Independent sections run at the same time; their output is printed at the end
SECTION_PIDS=""
start_section() {
  "$1" > "$UCTEST_DIR/$1.log" 2>&1 &
  SECTION_PIDS="$SECTION_PIDS $!:$1"
}
start_section run_ash_tests
start_section run_release_tests
start_section run_tailscale_tests
start_section run_bench_tests
start_section run_rootfs_tests
start_section run_ucode_tests
start_section run_otstatic_tests

# 7. Static invariants for ucode scripts and deduplication
if python3 - <<'PY'
import os, sys, re

errors = []
ucode_files = [
    "files/usr/share/ucode/poa/rpc.uc",
    "files/usr/share/ucode/poa/uplink.uc",
    "files/usr/share/ucode/poa/report.uc",
    "files/usr/share/ucode/poa/update.uc",
    "files/usr/sbin/poa-uplinkd",
    "poa-command-center/usr/share/rpcd/ucode/luci.poaui-sys",
    "poa-command-center/usr/sbin/poa-smartd",
    "poa-command-center/usr/share/rpcd/ucode/luci.poaui",
    "poa-command-center/usr/share/rpcd/ucode/luci.poaui-diag",
    "luci-app-fieldmode/usr/share/rpcd/ucode/luci.fieldmode",
    "luci-app-repeater/usr/share/rpcd/ucode/luci.repeater",
    "luci-app-tailscale/usr/share/rpcd/ucode/luci.tailscale",
]

# Verify ALL legacy exec/duplicate rpcd files are gone
for forbidden in [
    "poa-command-center/usr/libexec/rpcd/luci.poaui",
    "poa-command-center/usr/libexec/rpcd/luci.poaui-diag",
    "poa-command-center/usr/libexec/rpcd/luci.fieldmode",
    "poa-command-center/usr/sbin/field-mode.sh",
    "poa-command-center/usr/libexec/rpcd/luci.tailscale",
    "luci-app-fieldmode/usr/libexec/rpcd/luci.fieldmode",
    "luci-app-repeater/usr/libexec/rpcd/luci.repeater",
    "luci-app-tailscale/usr/libexec/rpcd/luci.tailscale",
]:
    if os.path.exists(forbidden):
        errors.append(f"Forbidden legacy/duplicate file still exists: {forbidden}")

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
    if re.search(r"\bfinally\s*\{", code_no_comments):
        errors.append(f"{path}: uses unsupported 'finally' block")
    # Zero-shell invariant for all rpcd plugins and poa.rpc
    if not path.endswith(("poa-smartd", "poa-uplinkd")):
        if "popen(" in code_no_comments:
            errors.append(f"{path}: forbidden popen() shell call")
        if "shellquote(" in code_no_comments:
            errors.append(f"{path}: forbidden shellquote() helper")
        if re.search(r"\bsystem\(\s*['\"`]", code_no_comments):
            errors.append(f"{path}: forbidden shell-string system() call (use argv array)")
        if re.search(r"\[\s*['\"]nc['\"]\s*,", code_no_comments):
            errors.append(f"{path}: forbidden 'nc' call (OpenWrt BusyBox nc lacks -z/-w; use rpc.tcpProbe)")
        # Guard against rpcd single-threaded self-deadlock (iwinfo/file/luci/luci-rpc/session live inside rpcd)
        if re.search(r"ubCall\(\s*['\"](iwinfo|file|luci|luci-rpc|session)['\"]\s*,\s*['\"]info['\"]", code_no_comments):
            errors.append(f"{path}: forbidden synchronous ubCall to in-process rpcd object (causes deadlock)")
        if not path.endswith("luci.repeater"):
            if re.search(r"ubCall\(\s*['\"](iwinfo|file|luci|luci-rpc|session)['\"]", code_no_comments):
                errors.append(f"{path}: forbidden ubCall to in-process rpcd object (causes deadlock)")
        else:
            iw_calls = re.findall(r"ubCall\(\s*['\"](iwinfo|file|luci|luci-rpc|session)['\"]\s*,\s*['\"]([^'\"]+)['\"]", code_no_comments)
            for obj_n, meth_n in iw_calls:
                if not (obj_n == "iwinfo" and meth_n == "scan"):
                    errors.append(f"{path}: forbidden ubCall('{obj_n}', '{meth_n}') (only iwinfo.scan inside uloop.task is allowed)")
    if path.endswith("luci.tailscale"):
        if "tailscale up --timeout" in code_no_comments or "'--timeout'" in code_no_comments:
            errors.append(f"{path}: must not invoke tailscale up --timeout (breaks simpleUp)")
        if "'--reset'" in code_no_comments or "--reset" in code_no_comments:
            errors.append(f"{path}: must not invoke tailscale --reset")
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

for req in ["/etc/tailscale/", "/etc/config/fieldmode", "/etc/config/poaui", "/etc/poa/", "/etc/wireguard/"]:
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
  if [ -d "$STAGE_TMP/usr/libexec/rpcd" ] && [ -n "$(ls -A "$STAGE_TMP/usr/libexec/rpcd" 2>/dev/null)" ]; then
    fail "stage-rootfs-files.sh staged legacy files under usr/libexec/rpcd/"
  elif [ -f "$STAGE_TMP/usr/share/ucode/poa/rpc.uc" ] && \
       [ -f "$STAGE_TMP/usr/share/rpcd/ucode/luci.poaui" ] && \
       [ -f "$STAGE_TMP/usr/share/rpcd/ucode/luci.poaui-diag" ] && \
       [ -f "$STAGE_TMP/usr/share/rpcd/ucode/luci.fieldmode" ] && \
       [ -f "$STAGE_TMP/usr/share/rpcd/ucode/luci.repeater" ] && \
       [ -f "$STAGE_TMP/usr/share/rpcd/ucode/luci.tailscale" ] && \
       [ -x "$STAGE_TMP/etc/init.d/poa-split-dns" ] && \
       [ -x "$STAGE_TMP/etc/init.d/poa-l2-guard" ] && \
       [ -x "$STAGE_TMP/lib/netifd/proto/otstatic.sh" ] && \
       [ -f "$STAGE_TMP/usr/share/poa/l2-guard.nft" ] && \
       [ -f "$STAGE_TMP/usr/share/nftables.d/chain-post/mangle_forward/90-wireguard-mss.nft" ] && \
       [ -f "$STAGE_TMP/usr/share/nftables.d/chain-post/mangle_postrouting/90-wireguard-mss.nft" ] && \
       [ -f "$STAGE_TMP/usr/lib/poa/control.sh" ] && \
       [ -f "$STAGE_TMP/lib/upgrade/keep.d/tailscale" ] && \
       [ -f "$STAGE_TMP/lib/upgrade/keep.d/poa-control" ]; then
    pass "stage-rootfs-files.sh staged pure ucode RPC layer & v4 control plane with zero collisions"
  else
    fail "stage-rootfs-files.sh missing expected ucode rpcd modules, poa/rpc.uc, control.sh, or keep.d files"
  fi
else
  fail "stage-rootfs-files.sh failed"
fi
rm -rf "$STAGE_TMP"

for section in $SECTION_PIDS; do
  wait "${section%%:*}" || FAIL=1
  cat "$UCTEST_DIR/${section##*:}.log"
done

if [ "$FAIL" -ne 0 ]; then
  echo "=== TEST SUITE FAILED ===" >&2
  exit 1
fi
echo "=== ALL REFACTOR CHECKS PASSED ==="
