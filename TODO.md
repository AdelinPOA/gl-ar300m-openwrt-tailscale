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

- [ ] `[P0]` Replace `. "$DHCP_OUT"` shell sourcing (`poa-command-center/usr/sbin/smart-dhcp-probe.sh:6-13`, `smart-mode.sh:143`) with strict IPv4 validation + JSON output written to a `mktemp` file.
- [ ] `[P0]` Add strict validation in `luci-app-repeater/usr/libexec/rpcd/luci.repeater:35-84` and `poa-command-center/usr/share/rpcd/ucode/luci.poaui:421-490` (`ap_set`):
  - `ssid`: 1–32 UTF-8 bytes, no control chars or newlines
  - `key`: 8–63 printable ASCII for WPA2-PSK
  - `encryption`: allowlist (`none`, `psk2`, `sae-mixed`)
  - `channel`: `auto` or `1–13`
  - `bssid` / `macaddr`: strict MAC regex
  - Fix `luci.repeater:14` ESSID parsing when an SSID contains `"` (use `iwinfo` JSON/ubus or `iw`).
- [ ] `[P0]` Reject leading-`-` hosts (`^[a-zA-Z0-9][a-zA-Z0-9._:-]*$`) and pass `--` before positional host/IP arguments in `tool_test` (`ucode/luci.poaui:759-783`) and `arping` (`smart-mode.sh:164`, `field-mode.sh:57`).
- [ ] `[P0]` Validate all `save_profile` fields (`luci.fieldmode:95-119`), enforce real `0–255` IPv4/CIDR and true subnet-overlap math (catching `/16` collisions) in `field-mode.sh:7-13,89-93`, and disable globbing (`set -f`) around `for cidr in $ot_routes` (`field-mode.sh:160`).
- [ ] `[P2]` Validate `https://` scheme on `d.AuthURL` (`app.js:814`) and check `res.ok` before `res.json()` (`app.js:152`).

### Field Mode & Smart Auto-Mode Races

- [ ] `[P0]` Reorder `krones_l2` teardown in `field-mode.sh:185-203`: stop/reload `dnsmasq` **and** `odhcpd` *before* bridging `eth1` into `br-lan`; restore `dhcpv6`/`ra` and reload `odhcpd` when leaving `krones_l2`.
- [ ] `[P0]` Add mutual-exclusion locking (`flock`/atomic lock) to `field-mode.sh`, debounce `BTN_0`/`BTN_1`, and coordinate manual slide-switch overrides with `poa-smartd`.
- [ ] `[P1]` Fix `field-mode.sh` structural bugs:
  - Locate `br-lan` by device name instead of hardcoded `network.@device[0]` (`:41-44,185`).
  - Auto-initialize `/etc/config/fieldmode` if missing (prevent `set -e` abort).
  - Preserve `ot_gateway` and `ot_routes` during `switch_travel` (`:104-105`).
  - Stop setting a default route via `network.ot.gateway` in `krones_line` (`:155`) so non-OT traffic never leaks onto OT.
  - Unbridge `eth1` and wait for 100BASE-TX auto-negotiation before `arping` in `check_arp_conflict` (`:49-53`).
- [ ] `[P1]` Fix `smart-mode.sh` & UI trigger:
  - Check `field-mode.sh` exit code (never record `"Auto-switched"` if ARP conflict aborted).
  - Return explicit error/busy state when all 5 candidates in `find_free_ip()` (`:33-47`) respond.
  - Replace GNU `date -r "$LOCK_DIR"` (`:16`) with BusyBox-safe stale-lock handling.
  - Default `app.js:1089` ("Detect Connected Network") to `--suggest` preview instead of auto-applying under `policy=auto`.

### Live `rpcd` / `ucode` Performance & Telemetry Bugs

- [ ] `[P0]` Offload blocking ops (`smart_detect`, `ot_scan`, `tool_test`) out of in-process `rpcd-mod-ucode` (async job + poll, or forked exec helper) so single-threaded `rpcd` never stalls.
- [ ] `[P1]` Fix blank `sta_ssid` (`ucode/luci.poaui:153,161`): parse `iw dev phy0-sta0 link` or query `ucode-mod-nl80211`.
- [ ] `[P1]` Fix `wifi_noise: "—"` (`ucode/luci.poaui:193`): replace unsupported non-greedy `*?` regex with line-by-line parsing or `nl80211` survey.
- [ ] `[P1]` Fix wired client `state` (`ucode/luci.poaui:298`, distinguish ARP `REACHABLE`/`DELAY` vs `STALE`) and replace `popen('iw ...')`/`iwinfo` forks in `overview` (397 ms) and `ap_get` (1,024 ms) with `ucode-mod-nl80211` / `ucode-mod-rtnl`.

### Tailscale & `ar300m-guard`

- [ ] `[P1]` Harden `luci.tailscale`: migrate LocalAPI queries to `ucode-mod-socket` (valid JSON, zero `curl` forks), preserve `AdvertiseRoutes` instead of destructive `tailscale up --reset` (`:36-46`), and load Classic LuCI `status.js:62-65` checkbox defaults from `res.prefs`.
- [ ] `[P1]` Fix `files/etc/init.d/tailscale`: move `--cleanup` from `stop_service()` to `service_stopped()`, drop synchronous double-spawn `--cleanup` in `start_service()`, tune `GOGC=25` / `GOMEMLIMIT=44MiB`, and eliminate 60 s `no-derp-connection` log spam when `BackendState == Stopped`.
- [ ] `[P1]` Fix `package/ar300m-guard/src/ar300m-guard.c` & `Makefile`: switch `time(NULL)` to `CLOCK_MONOTONIC`, respect manual Tailscale stop and Krones OT modes (suppress external `1.1.1.1`/`8.8.8.8` SYNs on OT), remove `drop_caches` SquashFS-thrashing block (`:180-184`), set safe LED state on `SIGTERM` (`:191`), and honor OpenWrt `TARGET_CFLAGS`.

**Exit Gate:** Malicious-input & `/16`-collision tests pass; `rpcd` remains responsive during `traceroute`/`smart_detect`; `overview` latency < 50 ms; `sta_ssid` and `wifi_noise` report live values.

---

## Phase 3 — Flash Optimization (~0.68+ MiB), Reproducibility & Runtime Tuning

- [ ] `[P1]` Fix ZRAM mismatch: set `zram_comp_algo='lzo-rle'` in `files/etc/uci-defaults/99-ar300m-ultimate:8` and drop dead `kmod-lib-lz4` + `kmod-lib-lz4-decompress` (**14 KiB**).
- [ ] `[P1]` Disable `CONFIG_KERNEL_DEBUG_FS` and `CONFIG_KERNEL_CRASHLOG` in `config/diffconfig` to clear the 844 B overflow past `0x2c0000` and reclaim the wasted **64 KiB** kernel eraseblock gap.
- [ ] `[P1]` Replace `curl` with `ucode-mod-socket` (~15 KiB) and remove `curl`, `libcurl4`, and `libnghttp2-14` (**~310 KiB net**); keep `zlib` (`apk-mbedtls`) and **explicitly add `CONFIG_PACKAGE_ca-bundle=y`** (required by `ts_omit_bakedroots`).
- [ ] `[P1]` Resolve untracked Argon theme: drop `luci-theme-argon` (**271 KiB** saved; keep `luci-theme-bootstrap` + POA UI) *or* formally track it stripped of `176 KiB` `bg1.webp` + `.woff2` fonts, and align `99-ar300m-ultimate:71-72`.
- [ ] `[P1]` Remove disabled `travelmate` + `luci-app-travelmate` (**31 KiB**) and orphan `luci-proto-ppp` (**2 KiB**).
- [ ] `[P2]` Decide optional Tier 2/3 cuts: USB stack (**100 KiB**), IPv6 userland (**72 KiB**), `ts_omit_iptables` / `ts_omit_portmapper` (~**50–150 KiB**), `ts_omit_ssh` (~**300–450 KiB**).
- [ ] `[P1]` Pin `golang` tag/digest and fix `${VERSION}` quoting in `scripts/build-tailscale-slim.sh:11-22`; add reproducible `scripts/build-firmware.sh` orchestrator using `docker/Dockerfile`.
- [ ] `[P2]` Tune `files/etc/sysctl.d/99-tailscale.conf` socket/conntrack limits for 128 MiB RAM, replace hardcoded `firewall.@zone[1]` in `99-ar300m-ultimate:34`, evaluate `flow_offloading=0` with `fq_codel`/Tailscale, and set `uhttpd` `max_requests=6` + `redirect_https=1`.

**Exit Gate:** Clean-room build succeeds with zero untracked overlays; `sysupgrade.bin` ≤ `12.2 MiB` and usable `/overlay` ≥ `3.0 MiB`.

---

## Phase 4 — Dual NOR + NAND Target Split (Dual-Flash Units Only)

- [ ] `[P2]` Split `config/diffconfig` into `diffconfig.common` + `diffconfig.nor` (`1024 KiB` SquashFS) + `diffconfig.nand` (`glinet_gl-ar300m-nand`, `256 KiB` SquashFS).
- [ ] `[P0]` Gate NAND flashing strictly on `/proc/mtd` exposing `nand_kernel`/`nand_ubi` and `fw_printenv boot_dev != on` (**do not flash NAND onto this NOR-only `GL-AR300M16`**).

**Exit Gate:** Both profiles build cleanly; NAND hardware pre-flight check documented and enforced.

---

## Phase 5 — Hardware Regression Verification Matrix

- [ ] `[P0]` Capture packets (`tcpdump`/Wireshark) on `eth1` in `krones_l2` and verify **zero** DHCPv4/DHCPv6/RA frames leak onto the OT segment.
- [ ] `[P0]` Verify Travel, Krones Machine, Krones Line, physical slide switch (`BTN_0`/`BTN_1`), and Smart Auto-Mode unplug/replug transitions (confirm `ot_gateway`/`ot_routes` survive Travel round-trip).
- [ ] `[P1]` Verify Wi-Fi Repeater with special-character and `"` SSID (non-empty `sta_ssid`, working `wifi_noise`, clear UCI vs live channel indicator).
- [ ] `[P1]` Verify Tailscale Exit Node, Subnet Router (`AdvertiseRoutes` preserved across UI Apply), Tailscale SSH, clean 64 KiB syslog ring buffer, and `ar300m-guard` LED/watchdog behavior.
- [ ] `[P1]` Verify Classic LuCI (`/cgi-bin/luci/`) and POA Command Center (`/poa/`) under concurrent polling and active diagnostics (`traceroute`, `ot_scan`, `smart_detect`).

**Exit Gate:** All 4 Field Modes, Repeater, Tailscale, Classic LuCI, and POA UI pass with zero `rpcd` stalls or `drop_caches` thrashing.
