# GL-AR300M OpenWrt Firmware Refactoring TODO

- **Source Audit:** [UPGRADE_AUDIT.md](UPGRADE_AUDIT.md) (based on `HEAD b916c9f` + uncommitted v3 changes + live read-only check on `192.168.8.1`).
- **Target Hardware:** `GL-AR300M16` (**NOR-only confirmed live** — `spi-nand spi0.1` absent, `-122`). Optional 128 MB NAND build target applies **only** to dual-flash GL-AR300M NAND+NOR units.
- **Priority Legend:** `[P0]` Security / data-loss / production-OT safety · `[P1]` Functional bugs / races / flash & build integrity · `[P2]` Optional / tuning

---

## Phase 0 — Snapshot, Hygiene & Live-State Sync

- [ ] `[P0]` Rotate the live router `root` password and back up `mtd0` (`u-boot`), `mtd1` (`u-boot-env`), `mtd6` (`art`), `fw_printenv`, and `/etc/config/*`. *(Deferred — do not touch live `192.168.8.1`; note `/home/poa/gl-ar300m-backup-PRIVATE` already contains `mtd0`, `mtd1`, `mtd6`.)*
- [x] `[P0]` Create a refactor branch and checkpoint the uncommitted Command Center v3 working-tree changes under `poa-command-center/`.
- [x] `[P0]` Fix git executable modes to `0755` on:
  - `poa-command-center/etc/init.d/poa-smartmode`
  - `poa-command-center/usr/sbin/poa-smartd`
  - `poa-command-center/usr/sbin/smart-mode.sh`
  - `poa-command-center/usr/sbin/smart-dhcp-probe.sh`
- [x] `[P1]` Add default `etc/config/poaui` (currently missing on live router, `rc=6`) and enable `/etc/init.d/poa-smartmode` in `files/etc/uci-defaults/99-ar300m-ultimate`.
- [x] `[P1]` Remove hardcoded personal Tailscale IP `100.100.10.10` from `poa-command-center/www/poa/app.js:7` and `poa-command-center/www/poa/index.html:784`.

**Exit Gate:** Clean refactor branch created; all init/sbin scripts tracked as `0755`; full NOR partition & config backup verified offline.

---

## Phase 1 — Deduplicate & Single Source of Truth

- [x] `[P1]` Consolidate `luci-app-fieldmode`, `luci-app-repeater`, `luci-app-tailscale`, and `poa-command-center` into clean OpenWrt packages (or a single canonical source tree + assembly script). *(Implemented via collision-checked `scripts/stage-rootfs-files.sh`.)*
- [x] `[P1]` Delete byte-identical duplicate copies of `luci.fieldmode`, `field-mode.sh`, and `luci.tailscale` from `poa-command-center/`.
- [x] `[P0]` Delete legacy shell `poa-command-center/usr/libexec/rpcd/luci.poaui` so `usr/share/rpcd/ucode/luci.poaui` is the sole owner of `luci.poaui` (matching live router).

**Exit Gate:** Zero duplicate `rpcd`/`sbin` files in the repo; `ubus list luci.*` shows exactly one owner per object.

---

## Phase 2 — Security, Locking, Races & Live Bugs

### Security & Input Validation

- [x] `[P0]` Replace `. "$DHCP_OUT"` shell sourcing (`poa-command-center/usr/sbin/smart-dhcp-probe.sh:6-13`, `smart-mode.sh:143`) with strict IPv4 validation + JSON output written to a `mktemp` file.
- [x] `[P0]` Add strict validation in `luci-app-repeater/usr/libexec/rpcd/luci.repeater:35-84` and `poa-command-center/usr/share/rpcd/ucode/luci.poaui:421-490` (`ap_set`):
  - `ssid`: 1–32 UTF-8 bytes, no control chars or newlines
  - `key`: 8–63 printable ASCII for WPA2-PSK
  - `encryption`: allowlist (`none`, `psk2`, `sae-mixed`)
  - `channel`: `auto` or `1–13`
  - `bssid` / `macaddr`: strict MAC regex
  - Fix `luci.repeater:14` ESSID parsing when an SSID contains `"` (use `iwinfo` JSON/ubus or `iw`).
- [x] `[P0]` Reject leading-`-` hosts (`^[a-zA-Z0-9][a-zA-Z0-9._:-]*$`) and pass `--` before positional host/IP arguments in `tool_test` (`luci.poaui-diag`) and `arping` (`smart-mode.sh`, `field-mode.sh`).
- [x] `[P0]` Validate all `save_profile` fields (`luci.fieldmode`), enforce real `0–255` IPv4/CIDR and true subnet-overlap math (catching `/16` collisions) in `field-mode.sh`, and disable globbing (`set -f`) around `for cidr in $ot_routes`.
- [x] `[P2]` Validate `https://` scheme on `d.AuthURL` (`app.js`) and check `res.ok` before `res.json()` (`app.js`).

### Field Mode & Smart Auto-Mode Races

- [x] `[P0]` Reorder `krones_l2` teardown in `field-mode.sh`: stop/reload `dnsmasq` **and** `odhcpd` *before* bridging `eth1` into `br-lan`; restore `dhcpv6`/`ra` and reload `odhcpd` when leaving `krones_l2`.
- [x] `[P0]` Add mutual-exclusion locking (`flock`/atomic lock) to `field-mode.sh`, debounce `BTN_0`/`BTN_1`, and coordinate manual slide-switch overrides with `poa-smartd`.
- [x] `[P1]` Fix `field-mode.sh` structural bugs:
  - Locate `br-lan` by device name instead of hardcoded `network.@device[0]`.
  - Auto-initialize `/etc/config/fieldmode` if missing (prevent `set -e` abort).
  - Preserve `ot_gateway` and `ot_routes` during `switch_travel`.
  - Stop setting a default route via `network.ot.gateway` in `krones_line` so non-OT traffic never leaks onto OT.
  - Unbridge `eth1` and wait for 100BASE-TX auto-negotiation before `arping` in `check_arp_conflict`.
- [x] `[P1]` Fix `smart-mode.sh` & UI trigger:
  - Check `field-mode.sh` exit code (never record `"Auto-switched"` if ARP conflict aborted).
  - Return explicit error/busy state when all 5 candidates in `find_free_ip()` respond.
  - Replace GNU `date -r "$LOCK_DIR"` with BusyBox-safe stale-lock handling (`flock` + PID fallback).
  - Default `app.js` ("Detect Connected Network") to `--suggest` preview instead of auto-applying under `policy=auto`.

### Live `rpcd` / `ucode` Performance & Telemetry Bugs

- [x] `[P0]` Offload blocking ops (`smart_detect`, `ot_scan`, `tool_test`) out of in-process `rpcd-mod-ucode` (forked exec plugin `usr/libexec/rpcd/luci.poaui-diag`) so single-threaded `rpcd` never stalls.
- [x] `[P1]` Fix blank `sta_ssid` (`ucode/luci.poaui`): query `nl80211` STA iface, `network.wireless` status, and UCI `rep_sta` fallback.
- [x] `[P1]` Fix `wifi_noise: "—"` (`ucode/luci.poaui`): replace unsupported non-greedy `*?` regex with native `nl80211` survey dump.
- [x] `[P1]` Fix wired client `state` (`ucode/luci.poaui`, distinguish ARP `REACHABLE`/`DELAY`/`PROBE` vs idle) and replace `popen('iw ...')`/`iwinfo` forks in `overview` and `ap_get` with `nl80211` / `rtnl`.

### Tailscale & `ar300m-guard`

- [x] `[P1]` Harden `luci.tailscale`: migrate LocalAPI queries to `ucode-mod-socket` (valid JSON, `curl` fallback), preserve `AdvertiseRoutes` via `tailscale set` instead of destructive `tailscale up --reset`, and load Classic LuCI `status.js` checkbox defaults from `res.prefs`. (The checkboxes were always ticked until v4.1: LuCI writes `checked="false"`, which a browser shows as ticked.)
- [x] `[P1]` Fix `files/etc/init.d/tailscale`: move `--cleanup` from `stop_service()` to `service_stopped()`, drop synchronous double-spawn `--cleanup` in `start_service()`, tune `GOGC=25` / `GOMEMLIMIT=44MiB`, and eliminate 60 s `no-derp-connection` log spam when `BackendState == Stopped` (via `user_stopped` flag + daemon stop).
- [x] `[P1]` Fix `package/ar300m-guard/src/ar300m-guard.c` & `Makefile`: switch `time(NULL)` to `CLOCK_MONOTONIC`, respect manual Tailscale stop and Krones OT modes (suppress external `1.1.1.1`/`8.8.8.8` SYNs on OT), remove `drop_caches` SquashFS-thrashing block, set safe LED state on `SIGTERM`, and honor OpenWrt `TARGET_CFLAGS`.

**Exit Gate:** Malicious-input & `/16`-collision tests pass; `rpcd` remains responsive during `traceroute`/`smart_detect`; `overview` latency < 50 ms; `sta_ssid` and `wifi_noise` report live values.

---

## Phase 3 — Flash Optimization (~0.68+ MiB), Reproducibility & Runtime Tuning

- [x] `[P1]` Fix ZRAM mismatch: set `zram_comp_algo='lzo-rle'` in `files/etc/uci-defaults/99-ar300m-ultimate` and drop dead `kmod-lib-lz4` + `kmod-lib-lz4-decompress` (**14 KiB**).
- [x] `[P1]` Disable `CONFIG_KERNEL_DEBUG_FS`, `CONFIG_KERNEL_DEBUG_KERNEL`, and `CONFIG_KERNEL_CRASHLOG` in `config/diffconfig` to clear the 844 B overflow past `0x2c0000` and reclaim the wasted **64 KiB** kernel eraseblock gap.
- [x] `[P1]` Replace `curl` with `ucode-mod-socket` (~15 KiB) and remove `curl`, `libcurl4`, and `libnghttp2-14` (**~310 KiB net**); keep `zlib` (`apk-mbedtls`) and **explicitly add `CONFIG_PACKAGE_ca-bundle=y`** (required by `ts_omit_bakedroots`).
- [x] `[P1]` Resolve untracked Argon theme: drop `luci-theme-argon` (**271 KiB** saved; keep `luci-theme-bootstrap` + POA UI) and align `99-ar300m-ultimate`.
- [x] `[P1]` Remove disabled `travelmate` + `luci-app-travelmate` (**31 KiB**). `luci-proto-ppp` (2 KiB) stays in the image: `luci-ssl` needs `luci-light`, which needs it.
- [ ] `[P2]` Decide optional Tier 2/3 cuts: USB stack (**100 KiB**), IPv6 userland (**72 KiB**), `ts_omit_portmapper`, `ts_omit_ssh` (~**300–450 KiB**). *(Kept intact for zero feature loss; opt in later if needed.)*
- [x] `[P1]` Pin `golang` tag/digest and fix `${VERSION}` quoting in `scripts/build-tailscale-slim.sh`; add reproducible `scripts/build-firmware.sh` orchestrator using `docker/Dockerfile`.
- [x] `[P2]` Tune `files/etc/sysctl.d/99-tailscale.conf` socket/conntrack limits for 128 MiB RAM, replace hardcoded `firewall.@zone[1]` in `99-ar300m-ultimate`, disable `flow_offloading` (`0`) for `fq_codel`/Tailscale, and set `uhttpd` `max_requests=6` + `redirect_https=1`.

**Exit Gate:** Clean-room build succeeds with zero untracked overlays; `sysupgrade.bin` ≤ `12.2 MiB` and usable `/overlay` ≥ `3.0 MiB`.

---

## Phase 4 — Dual NOR + NAND Target Split (Dual-Flash Units Only)

- [x] `[P2]` Split `config/diffconfig` into `diffconfig.common` + `diffconfig.nor` (`1024 KiB` SquashFS) + `diffconfig.nand` (`glinet_gl-ar300m-nand`, `256 KiB` SquashFS).
- [x] `[P0]` Gate NAND flashing strictly on `/proc/mtd` exposing `nand_kernel`/`nand_ubi` and `fw_printenv boot_dev != on` (**do not flash NAND onto this NOR-only `GL-AR300M16`**). *(Implemented in `scripts/flash-preflight.sh`.)*

**Exit Gate:** Both profiles build cleanly; NAND hardware pre-flight check documented and enforced.

---

## Phase 5 — Hardware Regression Verification Matrix

*(Final ROM-baked NOR image `12,779,834 B` / `12.19 MiB`, SHA256 `b5ec01ac4078b825ba3b3f97dbfde225c9c47e08bdf0c7edf98851f810680121`, flashed config-preserving to `GL-AR300M16`: `mtd3` kernel `0x2c0000`, `mtd5` `rootfs_data` `0x370000` / `3.4M` total, `3.1M` free `/overlay`, `[lzo-rle]` ZRAM, `debugfs` absent, `curl` absent, `ucode-mod-socket` + `ca-bundle` + `keep.d/tailscale` + `luci.tailscale` fix all verified in ROM.)*

- [ ] `[P0]` Capture packets (`tcpdump`/Wireshark) on `eth1` in `krones_l2` and verify **zero** DHCPv4/DHCPv6/RA frames leak onto the OT segment. *(Software sequencing verified live: `dhcp.lan.ignore=1`, `odhcpd` stopped, `eth1` bridged; physical cable packet capture remains.)*
- [ ] `[P0]` Verify Travel, Krones Machine, Krones Line, physical slide switch (`BTN_0`/`BTN_1`), and Smart Auto-Mode unplug/replug transitions (confirm `ot_gateway`/`ot_routes` survive Travel round-trip). *(CLI/UCI `krones_line` → `krones_l2` → `switch_travel` round-trip verified live: zero `network.ot.gateway` leak, `ot_route_0` set, default route stayed on `phy0-sta0`, `ot_gateway`/`ot_routes` preserved, `dhcp.lan.ignore=0`/`odhcpd` restored, `eth1` unbridged; physical slide-switch & cable unplug/replug remain.)*
- [ ] `[P1]` Verify Wi-Fi Repeater with special-character and `"` SSID (non-empty `sta_ssid`, working `wifi_noise`, clear UCI vs live channel indicator). *(Live `overview`/`ap_get` verified non-empty `sta_ssid`, `wifi_noise=-94`, live channel `1`, `HT40`, `txpower=20`, `live_country=TH`; special-char `"` SSID association test remains.)*
- [x] `[P1]` Verify Tailscale Exit Node, Subnet Router (`AdvertiseRoutes` preserved across UI Apply), Tailscale SSH, clean 64 KiB syslog ring buffer, and `ar300m-guard` LED/watchdog behavior. *(Verified live via native `ucode-mod-socket` with zero `curl`: `up`, `apply` after fixing `undefined` in `asBool()`, `down` + `user_stopped` respected 10s by `ar300m-guard`, LED solid ON when `Running`, direct peer connection, clean 64 KiB syslog.)*
- [x] `[P1]` Verify Classic LuCI (`/cgi-bin/luci/`) and POA Command Center (`/poa/`) under concurrent polling and active diagnostics (`traceroute`, `ot_scan`, `smart_detect`). *(Verified live: HTTP→HTTPS redirect `307`, `https://192.168.8.1/poa/` `200`, `https://192.168.8.1/cgi-bin/luci/` Bootstrap login form `403`, 5 concurrent `overview` calls succeeded during background `tool_test` ping, leading-dash `-c1` and `/16` overlap rejected with `rc: 1`.)*

**Exit Gate:** All automated software/runtime checks passed on `GL-AR300M16` with the final `luci.tailscale` fix baked into SquashFS ROM. Remaining manual items: rotate `root` password directly (`ssh root@192.168.8.1 passwd`) and run the 3 physical-cable/hand checks above.

---

## Phase 6 — Control-Plane Hardening (Zero Split-Brain & Native `poa.guard` ubus)

- [x] `[P0]` Unify control-plane locking & atomic runtime state via `files/usr/lib/poa/control.sh` (two-tier deadlock-free lock hierarchy `/var/lock/poa-control.lock` FD 9 + `/var/lock/poa-state.lock` FD 7, verified lock inheritance for `smart-mode.sh` → `field-mode.sh`, `poa_run_nolock` preventing FD 9 leaks to daemons/probes, single atomic `/tmp/run/poa-state.json`).
- [x] `[P0]` Upgrade `package/ar300m-guard/src/ar300m-guard.c` (`v2.0.0`) and `Makefile` to expose native `poa.guard` ubus object via `libubus` + `uloop` (`status`, `notify_transition`, `button_event`, `report_smart`, `request_detect`, `probe_now`, `set_override`), emit `poa.state_changed`, subscribe to `network.interface`, and run non-blocking async TCP + HTTP captive-portal probes (skipped on OT modes).
- [x] `[P1]` Enforce deterministic `green:status` LED priority table (solely owned by `ar300m-guard`) and debounced 400 ms `BTN_0`/`BTN_1` slide-switch reconciliation with rapid-reversal convergence + fallback worker.
- [x] `[P1]` Wire `poa-smartd`, `luci.poaui`, `luci.poaui-diag`, `luci.fieldmode`, `luci-app-poaui.json`, and `app.js` to consume `poa.guard` natively (with `/tmp/run/poa-state.json` fallback and `state_epoch`-triggered UI refresh).
- [x] `[P1]` Add non-duplicating `files/lib/upgrade/keep.d/poa-control` (`/etc/config/fieldmode`, `/etc/config/poaui`, `/etc/wireguard/`, `/etc/ethers`, `/etc/iproute2/rt_tables`) and harden `files/etc/uci-defaults/99-ar300m-ultimate` to preserve custom user/WireGuard/network overrides across sysupgrade.
- [x] `[P1]` Expand `scripts/test-refactor.sh` and `.github/workflows/ci.yml` with `ar300m-guard --self-test`, `AR300M_USE_UBUS=1` stub + OpenWrt MIPS cross-compile checks, concurrency/lock-contention/inheritance/FD-9-leak/manual-override/button-reversal/sysupgrade-preservation tests, and `keep.d` deduplication checks.

---

## Phase 7 — Pure OpenWrt 25.12 `ucode` RPC Layer

- [x] `[P0]` Add shared `files/usr/share/ucode/poa/rpc.uc` (`poa.rpc`) providing strict input validators, native `fs.file.lock()` Tier-1 control-lock helper, `poa.guard` state access, zero-shell parameterized `execTaskCmd` / `scheduleProcess` argv helpers, and a bounded `req.defer()` + `uloop.task` async job manager (`job_status` polling).
- [x] `[P0]` Port `luci.fieldmode`, `luci.repeater`, `luci.tailscale`, and `luci.poaui-diag` from legacy `usr/libexec/rpcd/*` shell/exec scripts to native `usr/share/rpcd/ucode/*` modules (preserving 1:1 method names, argument schemas, return shapes, and ACLs) and delete all legacy `usr/libexec/rpcd/` files.
- [x] `[P0]` Eliminate all remaining `popen()`, `shellquote()`, and shell-string `system(...)` calls from `luci.poaui` and the 4 ported plugins; switch `getLanLinkSpeed`, `net_inspect`, `logs`, `scan`, `probe`, `apply`, `action`, `ot_scan`, `tool_test`, and `smart_detect` to non-blocking `uloop.task` + bounded `req.defer()` jobs with `job_status` polling in `app.js`.
- [x] `[P1]` Update `scripts/stage-rootfs-files.sh`, `.github/workflows/ci.yml`, and `scripts/test-refactor.sh` with strict `ucode -c -S` syntax checks, zero-shell static invariants, cached Alpine `ucode` VM mock runtime tests (including hostile SSID injection and Tier-1 lock contention), and 1:1 ACL/frontend schema parity verification.

---

## Phase 8 — Homelab Split-DNS & Break-Glass WireGuard Readiness

- [x] `[P1]` Add dynamic, `procd-ujail`-safe Split-DNS & MagicDNS forwarding (`files/etc/init.d/poa-split-dns`, `poaui.split_dns`, `dhcp.@dnsmasq[0].serversfile='/tmp/poa-dns/split.servers'`, `addnmount='/tmp/poa-dns'`, and in-place inode-preserving updates + `SIGHUP` reload in `ar300m-guard.c` with `poa.guard.sync_dns` and `luci.poaui.split_dns_set`). Auto-activates only when Tailscale is `Running` in Travel mode without a captive portal; auto-clears in Krones OT modes, captive portals, transitions, or manual stop.
- [x] `[P1]` Add break-glass WireGuard (`WG-Mikrotik-Rov`, `10.0.0.x`, `UDP/13231`, `MTU 1420`) readiness: idempotent `firewall.wireguard` zone (`wg+`, `masq=1`, `mtu_fix=1`) + `lan_to_wg`/`wg_to_lan` forwardings in `99-ar300m-ultimate`, automatic `fw4` `1380` TCP MSS ceiling drop-ins under `files/usr/share/nftables.d/`, and zero-secret read-only `wg show all dump` telemetry + Split-DNS controls in POA Command Center.
- [x] `[P1]` Expand `ar300m-guard --self-test`, `99-ar300m-ultimate` sysupgrade-preservation tests, `ucode` VM mock runtime tests (zero-secret WireGuard leak check + Split-DNS validation), `stage-rootfs-files.sh`, and `.github/workflows/ci.yml`.

---

## Phase 9 — Audit 2026-12-25 (fixed; released as v3.2.0)

### P0
- [x] `[P0]` Upgrade to OpenWrt `v25.12.7`: live `uhttpd 2026.08.24~373145f7` is affected by GHSA-788h-w5m4-j5xv (unauthenticated `/ubus` `list` heap corruption, root RCE). Bump the tag in `build-firmware.sh`, `release.yml`, README; replace the v3.1.0 release.
- [x] `[P0]` `build-firmware.sh`: an existing `/build/openwrt/.git` is reused without checking out `OPENWRT_TAG`, and an existing `out/tailscale.combined` is reused whatever `--tailscale-version` says. Verify both, or fail.
- [x] `[P0]` `field-mode.sh` `check_arp_conflict`: fails open when `arping` errors (rc=2) or is missing. Only rc=0 may mean "free". Same for `arp_alive` in `smart-mode.sh`.
- [x] `[P0]` `check_arp_conflict` skips the check with no carrier, and nothing re-checks on link-up. Hold the OT IP until DAD passes after link-up.
- [ ] `[P0]` Rotate the `root` password (see Phase 0), then set dropbear `PasswordAuth`/`RootPasswordAuth` to `off`.

### P1
- [x] `[P1]` OT modes: Tailscale table 52 (rule 5270) wins over `main`, so an accepted subnet route overlapping the OT subnet sends PLC traffic to the tailnet. Add an `ip rule` below 5200 for OT CIDRs, or refuse on overlap.
- [x] `[P1]` `krones_l2` puts OT devices in the `lan` zone (router admin, WAN and tailnet access). Restrict traffic entering through `eth1`.
- [x] `[P1]` Default `poaui.smart.policy` to `suggest`; `auto` claims an OT IP after a few ARP probes with no confirmation.
- [x] `[P1]` `smart-mode.sh`: any DHCP offer means Travel, before line profiles are checked. A plant with DHCP becomes the default route (metric 10 beats Wi-Fi 20).
- [x] `[P1]` `ar300m-guard`: `manual_override` and `switch_pos` are lost on reboot (live: `switch_pos=unknown`), so unplugging can auto-revert a manual OT mode.
- [x] `[P1]` `ar300m-guard`: queued detects run `dispatch_detect(NULL)`, so a queued `--suggest` becomes a policy run that may apply. Keep the flag.
- [x] `[P1]` `ap_set`: open → `psk2` with no key is accepted; netifd rejects it (`INVALID_WPA_PSK`) and the AP goes down. Require a key.
- [x] `[P1]` `luci.repeater connect`: WPA with an empty password silently becomes an open network. Return an error.
- [x] `[P1]` Commit the 14 modified files + `ndc.js`: the router already runs them, but they are in no commit or release.

### P2
- [x] `[P2]` Tailscale `CorpDNS=true` rewrites `/etc/resolv.conf` in flash; set `--accept-dns=false` (split-DNS already covers dnsmasq clients).
- [x] `[P2]` `ar300m-guard` captive check runs only if TCP 443 and 53 both fail; portals that accept any TCP look online.
- [x] `[P2]` `/poa/` has no CSP or frame protection.
- [x] `[P2]` `withControlLock` in `save_profile`/`delete_profile` can block `rpcd` for up to 10 s.
- [x] `[P2]` `luci.repeater` scan sets `_lastScanResults` in the forked child, so the parent cache stays empty. `ot_scan` dedup key uses only the candidate count.
- [x] `[P2]` Public defaults contain the tailnet name, homelab domains and internal DNS IP.
- [x] `[P2]` Pin the Docker base image and GitHub Actions by digest; `flash-preflight.sh` should warn when no checksum file is found.
- [x] `[P2]` Tests to add: `arping` rc=2, no carrier then link-up, `ap_set` without key, repeater without password.

### Notes on the fixes
- `switch_pos` still reads `unknown` until the switch is moved: the button driver only reports changes. The saved `manual_override` covers the reboot case.
- L2 mode no longer starts with the cable out (Phase 11), so the router's LAN IP is always checked first.
- Live router: Smart Mode set to `suggest`, Tailscale `--accept-dns=false`.
- [ ] Test on real OT hardware: `otstatic` with a cable, a real IP conflict, and L2 mode. So far only tested in a container.
- Git history still contains the old homelab domains and DNS IP.
- `scripts/test-otstatic.sh` runs the OT address handler on a real netifd (needs Docker `--privileged`).

## Phase 10 — UI/UX retrofit (Command Center)
- [x] Login: missing space between password field and button.
- [x] OT port errors (IP conflict, failed ARP check) shown on every page; they were visible nowhere before.
- [x] Krones tab: modes, OT form and profiles first; Smart Auto-Mode, NDC import and diagram below.
- [x] Phone: two-column KPIs and modes, status before the topology diagram, 40 px buttons, no iOS input zoom, safe areas.
- [x] Keyboard focus, labels tied to inputs, mode cards usable from the keyboard, reduced motion.
- [x] ARP guard box starts ticked each time; an old "off" choice was silently kept.
- [ ] Phone: topology diagram still scrolls sideways; needs a vertical layout.

## Phase 11 — Guards against operator mistakes (v3.3.0, on the router since 2026-12-25)
- [x] Slide switch never starts L2; L2 is not saved as the last mode.
- [x] L2 refused without a cable; `ar300m-guard` returns to Travel after 30 s unplugged (also with manual override).
- [x] L2: only the chosen laptop MAC passes the bridge (`l2-guard.nft`, set `l2_client`, empty = nobody).
- [x] Duplicate-IP check cannot be skipped (UI, RPC, `field-mode.sh`, `otstatic`).
- [x] LAN port guard: `poa-lan-guard` + `lan-guard.nft`. Link state comes from `swconfig` port 1; `eth0` always has carrier.
- [x] "Connect to line" and "Disconnect" assistant; NDC re-import updates the matching profile.
- [ ] Try all of it on a bench with real hardware. Bridge filters and LAN guard were tested on real OpenWrt in a container, the assistant against a simulated router.

## Phase 12 — Easy and shareable (v4.0.0)
- [x] `poa-uplinkd`: own Wi-Fi survives a missing or refusing uplink, saved networks, sign-in pages. Tested on the router.
- [x] First setup form, setup Wi-Fi (off after 15 min; shared key `goodlife`, accepted so that a phone is enough), unique host name, no personal defaults.
- [x] Plain status card, saved networks, Retry after a reload, country list.
- [x] Updates (`luci.poaui-sys`, `latest.json`), backup, support report, version shown in the UI.
- [x] Share and import line profiles; the import picks another technician address than the sender's.
- [x] Split-DNS as a list of `dns_site` sections; old settings are migrated.
- [x] Blank router on real hardware: setup Wi-Fi, form, HTTPS, sign-in, scan. Found the `192.168.1.1/24` default.
- [x] Update from the browser on real hardware: check, download, SHA-256, install (download address redirected to a laptop).
- [ ] First install from the original GL.iNet firmware on a second router (`docs/QUICKSTART.md` step 1).
- [ ] A real hotel sign-in page: address detection and the button.

## Phase 13 — Updates you can trust, bench test (v4.1, on the router since 2026-12-28, bench test open)
Design: [v4.1](docs/superpowers/specs/2026-12-26-v4.1-trust-design.md)
- [x] Signed releases, update notice with a backup first, unexpected starts in the support report, quieter log.
- [x] Line modes: search for the saved Wi-Fi even with devices connected; restart Tailscale when it is gone.
- [x] Guided bench test script (`scripts/bench-test.sh`).
- [x] Fixes from the review of 2026-12-27: VLAN-tagged frames no longer pass the line guards; no automatic DHCP request on
  a line; no names or sign-in addresses in the support report; a failed update can be repeated. Tailscale without iptables
  support saves only about 15 KiB compressed; the next build makes a new binary by itself (about 3 minutes).
- [x] Hotel access point that accepts the Wi-Fi but swallows DHCP requests (seen 2026-12-28): `poa-uplinkd` moves to the
  next access point of the same network after 20 s without an address; the Wi-Fi page and the first page say what is wrong.
- [x] Hotel that uses 1.1.1.1 for its own sign-in page (seen 2026-12-29): the router kept asking for a sign-in after it was
  done. A sign-in page on 1.1.1.1 now only counts if 1.0.0.1 does not give its real answer. `poa-uplinkd` also crashed
  every few seconds while a sign-in page was open, which also kept the own Wi-Fi off after a reload. On the router: works.
- [ ] Move the spare signing key (`~/.config/poa-wrt/spare.sec`) to a safe place away from the laptop.
- [x] Install 4.1.0 on the router (since 2026-12-29: commit 121ece2).
- [ ] Run the whole bench test; write down here what it showed.
- [ ] Update path on the router: a wrongly signed release is refused, a signed one is offered.
- [ ] Publish 4.1.0 (five files, with `latest.json.sig`).

## Phase 14 — Leave the router on a line (v4.2, planned)
Design: [v4.2](docs/superpowers/specs/2026-12-26-v4.2-leave-on-line-design.md)
- [ ] First: TIA Portal over Tailscale on a bench PLC, directly and behind a second AR300M.
- [ ] Open the line from the hotel for 2 or 8 hours; self-repair; Wi-Fi and LAN blocked from the line.

### Ideas, best first
1. Phone view of the topology diagram (still scrolls sideways).
2. Line library: a shared folder of profiles instead of files sent around.
3. USB tethering as a second uplink; the driver packages cost flash space.
4. Romanian and German UI.
5. Speed test and signal meter to find the best place for the router in a room.
