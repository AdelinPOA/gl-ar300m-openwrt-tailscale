# GL-AR300M OpenWrt Firmware Upgrade Audit

- **Repository:** `/home/poa/gl-ar300m-openwrt-tailscale` (`https://github.com/AdelinPOA/gl-ar300m-openwrt-tailscale.git`)
  - *Note:* `/home/poa/gl-sft1200-openwrt-port` is a separate repository (`gl-sft1200-openwrt-port.git`) and was not audited here.
- **State Audited:** `HEAD b916c9f` (OpenWrt 25.12.6 / Linux 6.12.112 / Tailscale `v1.106.6`) + uncommitted Command Center v3 working-tree changes in `poa-command-center/` (6 modified files, 5 untracked Smart Mode / ucode files).
- **Mode:** Strictly read-only — no existing repository files were modified.

---

## 1. Bugs, Race Conditions, Injection Risks & Resource Bottlenecks

### 1.1 Shell, Code, Argument, UCI & JSON Injection Risks

| Severity | Location | Root Cause | Remediation |
|---|---|---|---|
| **Critical** | `poa-command-center/usr/sbin/smart-dhcp-probe.sh:6-13`, `smart-mode.sh:143` | Writes untrusted DHCP options as single-quoted shell assignments (`DHCP_IP='${ip:-}'`, etc.) to predictable `/tmp/.poa_smart_dhcp`; `smart-mode.sh` executes `. "$DHCP_OUT"` as `root`. Malformed/hostile DHCP values containing single quotes execute arbitrary shell commands. | Validate strict IPv4 format before writing, or emit JSON via `jshn`/`ucode` into a `mktemp` file and parse without `.`/`source`. |
| **High** | `luci-app-repeater/usr/libexec/rpcd/luci.repeater:14,35-84` | `ssid`, `password`, `encryption`, `channel`, `bssid`, and `macaddr` are written straight to UCI with no validation (no 1–32 byte SSID bound, no control-char/newline stripping, no `none\|psk2\|sae-mixed` allowlist, no `auto\|1-13` channel check, no MAC regex). A `"` in an SSID also breaks status parsing (`awk -F'"'` at `:14`). | Enforce strict allowlists, MAC regex, channel bounds, and 1–32 byte control-free SSID checks; read ESSID via `iwinfo` JSON/ubus or `iw` rather than quote-splitting. |
| **High** | `poa-command-center/usr/libexec/rpcd/luci.poaui:318-395`, `usr/share/rpcd/ucode/luci.poaui:421-490` | `ap_set` omits 1–32 byte and control-char/newline checks on `ssid`; `key` checks `>= 8` chars but omits the WPA2-PSK 63-char maximum and printable-ASCII constraint. | Validate UTF-8 byte length (1–32) and strip/reject control chars for `ssid`; enforce 8–63 printable ASCII for WPA2-PSK. |
| **High** | `poa-command-center/usr/libexec/rpcd/luci.poaui:572-600`, `usr/share/rpcd/ucode/luci.poaui:759-783` | `tool_test` host regex `^[a-zA-Z0-9._:-]+$` allows a leading `-`, and `ping`, `traceroute`, `nslookup`, and `nc` omit `--` before `host`. Even with ucode's `shellquote()`, leading dashes inject CLI options. | Reject hosts starting with `-` (`^[a-zA-Z0-9][a-zA-Z0-9._:-]*$`) and pass `--` before positional host arguments where supported. |
| **High** | `luci.fieldmode:95-119`, `smart-mode.sh:164`, `field-mode.sh:160` | `save_profile` persists unvalidated `mode`, `ot_ip`, `ot_netmask`, `ot_gateway`, and `ot_routes` into UCI. `smart-mode.sh` passes `pgw` straight to `arping -D -I eth1 -c 1 -w 1 "$ip_t"` without IPv4 validation or `--`. In `field-mode.sh:160`, unquoted `for cidr in $ot_routes` triggers pathname glob expansion (`*`, `?`, `[...]`) before `valid_cidr`. | Validate all profile fields on write and read; validate `pgw` and add `--` before IP args; disable globbing (`set -f`) around iterating `ot_routes`. |
| **Medium** | `luci.tailscale:21` (both copies) | Raw `printf '{"running":%d,"version":"%s","data":%s,"prefs":%s}\n'` produces malformed JSON (breaking ubus/UI) if `curl` returns truncated/error output or `$ver` contains quotes/escapes. | Build the response with `jsonfilter`/`jshn` or move to ucode `sprintf('%J', ...)` after verifying parsed objects. |
| **Medium** | `scripts/build-tailscale-slim.sh:11-22` | `${VERSION}` is expanded inside double-quoted `sh -c "..."`, and `golang:alpine` is unpinned (floating latest tag; shipped `.bin` used Go `1.27.5` / Tailscale `v1.106.6`). | Pass `VERSION` as an env var (`-e VERSION=...`) and pin `golang` to a specific version/digest. |
| **Low** | `poa-command-center/www/poa/app.js:814` | `d.AuthURL` is rendered into `<a href="...">` without verifying an `https://` scheme. | Validate `new URL(d.AuthURL).protocol === 'https:'` before rendering a clickable link. |

### 1.2 Functional & Logic Bugs

- **Critical — Non-executable Smart Mode files (`0644`):** `poa-command-center/etc/init.d/poa-smartmode`, `usr/sbin/poa-smartd`, `usr/sbin/smart-mode.sh`, and `usr/sbin/smart-dhcp-probe.sh` are all mode `0644` (and `poa-smartmode` is not enabled in `99-ar300m-ultimate`). At runtime `poa-smartmode` will not boot, `smart-mode.sh` fails with `Permission denied`, and `udhcpc -s /usr/sbin/smart-dhcp-probe.sh` fails silently.
- **Critical — Shell `luci.poaui` `ot_scan` always returns `neighbors: []` (`poa-command-center/usr/libexec/rpcd/luci.poaui:543-553`):** Piping `ip neigh show dev eth1 | while read ...` executes `jshn` calls in a BusyBox `ash` subshell, discarding all JSON mutations. Moreover, `ip neigh show dev eth1` outputs 4 fields (`<ip> lladdr <mac> <state>`), not 6 (`nip dev ll mac state rest`), shifting columns by 2.
- **High — Shell `luci.poaui` `ap_set` clobbers booleans on partial updates (`luci.poaui:306-308,369-371`):** "Apply Cleanest Ch" (`app.js:964`) sends only `{ channel }`; shell `ap_set` defaults `disabled=0`, `hidden=0`, `isolate=0` and overwrites UCI, re-enabling a disabled AP or unhiding a hidden SSID. (`ucode/luci.poaui` avoids this via `exists(a, ...)`.)
- **High — `field-mode.sh` erases `ot_gateway`/`ot_routes` on Travel switch (`field-mode.sh:102-107,212`):** `switch_travel` passes empty strings; `ot_ip`/`ot_netmask` are guarded with `[ -n ... ]`, but `ot_gateway` and `ot_routes` are unconditionally overwritten, wiping saved Krones Line config before the next `switch_krones`.
- **High — Broken IPv4/CIDR validation & `/24`-only collision check (`field-mode.sh:7-13,89-93`, `luci.fieldmode:70`):** Regex accepts out-of-range values like `999.999.999.999/99`, and the LAN collision check compares only the first 3 octets (misses e.g. `192.168.0.240/16` overlapping `192.168.8.0/24`).
- **High — `field-mode.sh` structural flaws:**
  - Hardcodes `network.@device[0]` (`:41-44,185`) instead of locating the `br-lan` device section.
  - `krones_line` sets `network.ot.gateway` (`:155`), installing a default route into OT that leaks non-OT traffic (`ar300m-guard`/Tailscale) when Wi-Fi repeater is down.
  - `set -e` aborts if `/etc/config/fieldmode` is missing.
  - `check_arp_conflict` (`:49-53`) sleeps only `1s` (often too short for 100BASE-TX auto-negotiation on industrial switches) and probes `eth1` while still bridged when transitioning out of `krones_l2`.
- **High — `luci.tailscale` `--reset` wipes Subnet Router flags (`luci.tailscale:36-46`, `luci-app-tailscale/.../status.js:62-65`):** `tailscale up --reset` clears `--advertise-routes` and any non-UI flags. Classic LuCI `status.js` also ignores `res.prefs` and hardcodes checkbox defaults.
- **High — ZRAM LZ4 config silently broken (`config/diffconfig:6-8,33-35`, `99-ar300m-ultimate:8`):** `CONFIG_KERNEL_ZRAM_BACKEND_FORCE_LZO=y` compiles `zram.ko` with **only** `lzo` and `lzo-rle` (verified in binary `zram.ko` strings). Setting `zram_comp_algo='lz4'` fails in `/etc/init.d/zram` at boot (falls back to `lzo-rle`), leaving `kmod-lib-lz4` + `kmod-lib-lz4-decompress` (14.1 KiB XZ) dead on flash.
- **High — Untracked Argon theme breaks clean rebuilds (`99-ar300m-ultimate:71-72`, `config/diffconfig`):** `mediaurlbase='/luci-static/argon'` is set unconditionally, yet `luci-theme-argon` is neither in `config/diffconfig` nor tracked in git (94 untracked files totaling 271.4 KiB XZ were overlaid ad-hoc into the `.bin`).
- **Medium — `smart-mode.sh` false success & BusyBox lock flaw (`smart-mode.sh:16,33-47,122,148,173,195`):** Ignores `field-mode.sh` exit code (`|| true`) and records `"Auto-switched..."` even when ARP conflict aborts the switch; `find_free_ip()` falls back to a known-busy IP if all 5 candidates reply; `date -r "$LOCK_DIR"` may fail on BusyBox `date`, causing stale-lock cleanup (`age > 30`) to delete active locks.
- **Medium — `ar300m-guard.c` clock, exit LED & Makefile flags (`package/ar300m-guard/src/ar300m-guard.c:155,169,181,191`, `Makefile:22`):** Uses `time(NULL)` instead of `CLOCK_MONOTONIC` (breaks across NTP jumps on RTC-less AR300M); sets LED state `2` (solid green = "Tailscale UP") on `SIGTERM`; Makefile hardcodes `-O3 -march=24kc -mtune=24kc -flto`, overriding OpenWrt optimization flags.
- **Medium — Misc config/UI defects:** `99-ar300m-ultimate:34` hardcodes `firewall.@zone[1]`; `ucode/luci.poaui:298` hardcodes wired client `state` as `'active'` (`s ? 'active' : 'active'`); `app.js:152` calls `res.json()` without checking `res.ok`; `app.js:7` & `index.html:784` hardcode personal Tailscale IP `100.100.10.10`; `app.js:1089` ("Detect Connected Network") triggers auto-apply when `policy=auto` without confirmation; `travelmate` + `luci-app-travelmate` and `luci-proto-ppp` are unused dead weight in `config/diffconfig`.

### 1.3 Race Conditions & Daemon Conflicts

- **Critical — Duplicate `luci.poaui` ubus registration:** Deploying both `poa-command-center/usr/libexec/rpcd/luci.poaui` (shell) and `poa-command-center/usr/share/rpcd/ucode/luci.poaui` (ucode) registers `luci.poaui` twice in `rpcd`.
- **Critical — Single-threaded `rpcd` event-loop stall (`ucode/luci.poaui:684-695,739,768-778`):** `rpcd-mod-ucode` executes in-process inside `rpcd`. Synchronous `system()`/`cmdOut()` calls in `smart_detect` (6–15s), `ot_scan` (5×1s `arping`), and `tool_test` (`traceroute` up to 24s, `ping` up to 8s, `nslookup` up to 10s) freeze **all** `rpcd` traffic (session auth, Classic LuCI, 5s UI polls), triggering `uhttpd` (`max_requests=3`) 504 timeouts.
- **Critical — Rogue DHCP/RA window entering `krones_l2` (`field-mode.sh:185-203`):** `/etc/init.d/network reload` bridges `eth1` into `br-lan` **before** `/etc/init.d/dnsmasq restart` stops DHCPv4, and **`odhcpd` is never stopped or reloaded**, leaving IPv6 RA/DHCPv6 active on the bridged OT port. Returning to `krones_machine`/`krones_line` also fails to restore `dhcpv6`/`ra` and reload `odhcpd`.
- **High — Concurrent unlocked `field-mode.sh` & Slide Switch vs `poa-smartd`:** `BTN_0`/`BTN_1` (background `&`, no debounce), `poa-smartd`/`smart-mode.sh`, POA UI, and Classic LuCI invoke `field-mode.sh` with zero mutual exclusion, risking partial `network`/`dhcp` commits. Under `policy=auto` + `revert_unplug=1`, `poa-smartd` overrides manual slide-switch choices on unplug/replug.
- **High — `ar300m-guard` vs manual Tailscale stop & OT isolation (`ar300m-guard.c:103-107,166-176`):** Restarts Tailscale every 60s whenever internet is up and `tailscale0` is absent (fighting manual stops). Probes `1.1.1.1:443` and `8.8.8.8:53` every 5s (blocking loop 3s when offline and leaking external SYNs onto Krones OT when a line gateway is configured).
- **Medium — `files/etc/init.d/tailscale:13,33` cleanup race:** `tailscaled --cleanup` runs in `stop_service()` before `procd` terminates `tailscaled` (belongs in `service_stopped()`). `start_service()` also runs synchronous `--cleanup`, loading the 22.7 MiB Go binary twice on every start/restart.

### 1.4 Memory & Flash Bottlenecks (128 MiB RAM / 650 MHz MIPS 24Kc / 16 MiB NOR)

- **Tailscale GC CPU pressure:** `tailscale.combined` (22.7 MiB raw) runs with `GOGC=10` / `GOMEMLIMIT=48MiB`, causing aggressive softfloat GC thrashing on 650 MHz MIPS. Raising to `GOGC=25` / `GOMEMLIMIT=44MiB` preserves the RAM ceiling with far lower CPU overhead.
- **1 MiB SquashFS XZ + `drop_caches` thrashing:** `CONFIG_TARGET_SQUASHFS_BLOCK_SIZE=1024` forces 1 MiB XZ decompression per cold block. `ar300m-guard.c:180-184` writes `1` to `/proc/sys/vm/drop_caches` whenever `MemAvailable < 12 MiB` — even though `MemAvailable` already counts reclaimable pagecache — evicting hot 1 MiB SquashFS blocks and causing MIPS/SPI-NOR thrashing.
- **Oversized sysctl/conntrack budgets (`99-tailscale.conf`):** `rmem_max`/`wmem_max=2097152` (2 MiB) + `nf_conntrack_max=8192` + `dnsmasq cachesize=1500` compete directly with Tailscale's 48 MiB heap inside 128 MiB RAM.
- **`uhttpd` `max_requests=3` & `flow_offloading=1`:** Default `max_requests=3` saturates easily during slow diagnostics. `flow_offloading=1` (`99-ar300m-ultimate:30`) bypasses `fq_codel` and can interfere with WireGuard/Tailscale nftables routing.
- **64 KiB kernel eraseblock waste:** Kernel uImage (`2,884,492 B`) overflows `0x2c0000` by **844 bytes**, wasting `64,628 B` of NOR alignment padding.
- **SPI-NOR write wear:** `/etc/tailscale/tailscaled.state` persists directly to JFFS2 `/overlay`.

---

## 2. Exact Diffs Between Duplicated Files

| File Pair | Size & SHA-256 | `diff -u` Result |
|---|---|---|
| `luci-app-fieldmode/usr/libexec/rpcd/luci.fieldmode` vs `poa-command-center/usr/libexec/rpcd/luci.fieldmode` | `4,685 B` · `fab8ffa32ffa710df86ef5ca4c2e3418bd686f2da11b653fedda9eb975b72b7a` | **0 lines — byte-for-byte identical** |
| `luci-app-fieldmode/usr/sbin/field-mode.sh` vs `poa-command-center/usr/sbin/field-mode.sh` | `6,087 B` · `52b64eefbd4d9efab45bf9fb238e56b3622d4acb6add780df4494c75c4f68bf8` | **0 lines — byte-for-byte identical** |
| `luci-app-tailscale/usr/libexec/rpcd/luci.tailscale` vs `poa-command-center/usr/libexec/rpcd/luci.tailscale` | `2,413 B` · `aade993bc03de52d4490718d721bd5eba91d44bb77de41dbbeb587396d348fc1` | **0 lines — byte-for-byte identical** |
| **Diverged (CRITICAL):** `poa-command-center/usr/libexec/rpcd/luci.poaui` (shell) vs `poa-command-center/usr/share/rpcd/ucode/luci.poaui` (ucode) | Shell: `24,175 B` (659 lines; HEAD baked copy was `8,088 B`)<br>Ucode: `29,008 B` (826 lines, untracked) | **Completely diverged implementations:**<br>• **Shell** lacks `smart_status`, `smart_config`, `smart_detect` (already declared in `acl.d/luci-app-poaui.json` and called by `app.js`), has the broken `ot_scan` subshell/column bug and `ap_set` boolean-clobber bug, and forks ~30–40 subprocesses per `overview` call.<br>• **Ucode** implements Smart Auto-Mode and zero-fork telemetry, but introduces blocking in-process `rpcd` stalls (`smart_detect`, `ot_scan`, `tool_test`) and hardcodes wired client `state: 'active'`. |

**Missing from `poa-command-center/`:** `etc/config/fieldmode`, `etc/rc.button/BTN_0`, `etc/rc.button/BTN_1`, and `usr/libexec/rpcd/luci.repeater`. It is **not** a standalone replacement for `luci-app-*`.

---

## 3. Current Flash Usage Breakdown & Exact Savings Possible

### 3.1 Binary & MTD Layout (`openwrt-25.12.6-gl-ar300m-nor-ultimate-tailscale-sysupgrade.bin`)

From the embedded kernel DTB (`glinet,gl-ar300m-nor`): `u-boot` (`0x0`, 256 KiB RO) · `u-boot-env` (`0x40000`, 64 KiB) · `firmware` (`0x50000`, **`0xfa0000` = 16,000 KiB / 15.625 MiB**) · `art` (`0xff0000`, 64 KiB RO).

| Segment | Bytes | MiB | Notes |
|---|---:|---:|---|
| Kernel uImage (LZMA Linux 6.12.112 + DTB) | `2,884,492` | `2.751` | 64 B header + `2,884,428 B` payload |
| Eraseblock alignment gap (`0x2c034c` → `0x2d0000`) | `64,628` | `0.062` | Overflowed `0x2c0000` by **844 B** |
| SquashFS v4.0 (XZ, `1024 KiB` blocks) | `10,548,948` | `10.060` | 1,030 regular files (`36.606 MiB` raw), 1,391 inodes |
| End padding (`2,348 B`) + `0xdeadc0de`/fwtool (`314 B`) | `2,662` | `0.003` | Image metadata trailer |
| **Total `sysupgrade.bin`** | **`13,500,730`** | **`12.875`** | `13.501 MB` decimal |
| Remaining JFFS2 `/overlay` (`0xce0000`..`0xfa0000`) | `2,883,584` | `2.750` | ~**`2.44 MiB`** usable after ~5×64 KiB JFFS2 GC overhead |

### 3.2 SquashFS Category Breakdown (extracted XZ estimate vs `10,301.7 KiB` actual)

| Category | Raw KiB | Est. XZ KiB | Share of SquashFS | Key Contents |
|---|---:|---:|---:|---|
| `custom:tailscale` | `22,731` | **`4,922`** | **47.7%** | `/usr/sbin/tailscale.combined` (`22,720 KiB` raw / `4,918 KiB` XZ) |
| `kmod-*` | `3,052` | `920` | 8.9% | `mac80211` (279), `cfg80211` (138), `nft-core` (93), `ath9k-common` (89), `usb-core` (71), `ath9k` (49), `wireguard` (27) |
| Wi-Fi userland | `1,494` | `599` | 5.8% | `wpad-basic-mbedtls` (478), `wifi-scripts` (56), `iw` (44), `iwinfo`/regdb |
| System daemons | `1,641` | `570` | 5.5% | `dnsmasq` (147), `dropbear` (111), `netifd` (74), `ubi-utils` (50), `odhcpd` (42), `procd` (42), `procd-ujail` (33), `odhcp6c` (28) |
| Base core | `1,457` | `546` | 5.3% | `libc` (275), `busybox` (206), `base-files` (46), `libgcc1` (31) |
| TLS + APK | `1,012` | `441` | 4.3% | `libmbedtls21` (224), `apk-mbedtls` (111), `ca-bundle` (101), `px5g`/ustream |
| Firewall4 + nftables | `1,191` | `392` | 3.8% | `nftables-json` (280), `jansson4` (47), `libnftnl` (41), `firewall4` (25) |
| `curl` stack | `805` | `360` | 3.5% | `libcurl4` (213), `curl` (68), `libnghttp2-14` (51), `zlib` (35) |
| Untracked Argon theme | `667` | `271` | 2.6% | 94 files; `175.7 KiB` is incompressible `bg1.webp` + 2 `.woff2` fonts |
| Classic LuCI packages | `1,487` | `264` | 2.6% | `luci-base` (119), `mod-network` (60), `mod-status` (36), `mod-system` (17), `theme-bootstrap` (16), `app-firewall` (15) |
| Net tools | `382` | `164` | 1.6% | `ip-tiny` (134), `wireguard-tools` (25), `iputils-arping` (7) |
| `ucode` + modules | `494` | `152` | 1.5% | Runtime + `fs`, `uci`, `ubus`, `rtnl`, `nl80211`, `math`, etc. |
| `uhttpd` + `rpcd*` + `cgi-io` | `251` | `86` | 0.8% | Web/RPC server stack |
| `travelmate` + LuCI app | `141` | `31` | 0.3% | Disabled in `99-ar300m-ultimate:78` |
| Custom POA + LuCI apps | `132` | `30` | 0.3% | `www/poa/*`, `luci.poaui`, `fieldmode`, `repeater`, `tailscale` |
| Other + APK DB + SquashFS overhead | ~`550` | ~`555` | 5.4% | `installed` (42), `scripts.tar.gz` (13), block/metadata overhead |

*(Individual-category XZ sum = `9,949.0 KiB`; actual 1 MiB-block SquashFS = `10,301.7 KiB`.)*

### 3.3 Exact Savings Possible

| Tier | Change | Est. Savings | Notes / Dependency Traps |
|---|---|---:|---|
| **Tier 1** *(Zero feature loss — **~693 KiB / 0.68 MiB**)* | Replace `curl` in `luci.tailscale` with `ucode-mod-socket` (~15 KiB XZ); drop `curl`, `libcurl4`, `libnghttp2-14` | **~310 KiB net** | **CRITICAL:** Keep `zlib` (`apk-mbedtls` depends on it). Explicitly pin `CONFIG_PACKAGE_ca-bundle=y` — it was only pulled in transitively by `libcurl4`/`travelmate` and Tailscale needs it (`ts_omit_bakedroots`). |
| **Tier 1** | Drop untracked `luci-theme-argon` (keep `bootstrap` + POA UI) | **271 KiB** | Or keep Argon and strip only `bg1.webp` + `.woff2` fonts (`176 KiB`). |
| **Tier 1** | Trim >844 B from kernel image | **64 KiB** | Reclaims wasted 64 KiB eraseblock alignment gap (`0x2c034c` → `0x2c0000`). |
| **Tier 1** | Drop disabled `travelmate` + `luci-app-travelmate` | **31 KiB** | Unused; replaced by `luci-app-repeater`. |
| **Tier 1** | Drop dead `kmod-lib-lz4` + `kmod-lib-lz4-decompress` | **14 KiB** | Zero APK reverse-deps; unused due to `ZRAM_BACKEND_FORCE_LZO=y`. |
| **Tier 1** | Drop orphan `luci-proto-ppp` | **2 KiB** | `ppp`/`kmod-ppp` are already disabled. |
| **Tier 2** *(Optional — **0.21–0.49 MiB**)* | Drop USB stack (`usb-core`, `usb2`, `usb-ehci`, `usb-common`, `phy-ath79-usb`, `nls-base`) | **100 KiB** | Only if USB port is unused. |
| **Tier 2** | Drop IPv6 userland (`odhcp6c`, `odhcpd-ipv6only`, `luci-proto-ipv6`) | **72 KiB** | Only if strictly IPv4-only. |
| **Tier 2** | Drop `procd-ujail` + `procd-seccomp` | **40 KiB** | Trades away daemon sandboxing. |
| **Tier 2** | Drop Classic LuCI (`luci-*` except `uhttpd`/`rpcd`) | **276 KiB** | Only if retiring `/cgi-bin/luci/`. |
| *Blocked* | `ubi-utils` | *(50 KiB)* | Hard dependency of `base-files`/`fstools` on `ath79/nand`. |
| **Tier 3** *(Tailscale pruning — **0.05–0.60 MiB**)* | Test `ts_omit_iptables` / `ts_omit_portmapper` (v1.106.6) | **~50–150 KiB** | Router already runs `TS_DEBUG_FIREWALL_MODE=nftables`. |
| **Tier 3** | Add `ts_omit_ssh` | **~300–450 KiB** | Only if using Dropbear SSH over `tailscale0` instead of Tailscale SSH. |
| **Do NOT use** | UPX on `tailscale.combined` | **Negative** | Defeats SquashFS XZ ratio and decompresses 22.7 MiB into anonymous RAM → OOM on 128 MiB. |

**Tier 1 Outcome:** `sysupgrade.bin` drops from **12.88 MiB → ~12.20 MiB**; usable `/overlay` grows from **~2.44 MiB → ~3.12 MiB (+28%)**.

---

## 4. 128 MB NAND Build Target Feasibility Alongside 16 MB NOR

**Verdict:**
- **Build & Software Stack:** **YES** for dual-flash GL-AR300M NAND+NOR units (via split `diffconfig.common` + `diffconfig.nor` / `diffconfig.nand`).
- **This Specific Physical Unit (`192.168.8.1`):** **NO — Confirmed NOR-only `GL-AR300M16`.** Live `/proc/mtd` exposes only `mtd0`–`mtd6` on `spi0.0` (no `nand_kernel` or `nand_ubi`), and live `dmesg` reports `spi-nand spi0.1: unknown raw ID 0000000000` (`probe with driver spi-nand failed with error -122`). Flashing a NAND image onto this unit will abort after `/lib/upgrade/glinet.sh` flips `bootcount=0`.

- **Already shared in `config/diffconfig` and DTB:**
  - `CONFIG_TARGET_ath79_nand=y` is the same subtarget for both `glinet_gl-ar300m-nor` and `glinet_gl-ar300m-nand`, and the image already ships `ubi-utils`, `uboot-envtools`, and `/lib/upgrade/glinet.sh` (`glinet_nand_nor_do_upgrade`).
  - The embedded DTB already defines `flash@1` (`spi-nand`: `nand_kernel` 4 MiB + `nand_ubi` 124 MiB) alongside `flash@0` (`jedec,spi-nor` 16 MiB).
  - All board paths (`green:status`, `eth0`/`eth1`, `switch0`, `BTN_0`/`BTN_1`, `/overlay`) are shared via `qca9531_glinet_gl-ar300m.dtsi`.
- **Recommended build split:** Split `config/diffconfig` into `diffconfig.common` + `diffconfig.nor` (`SQUASHFS_BLOCK_SIZE=1024`) + `diffconfig.nand` (`glinet_gl-ar300m-nand`, `SQUASHFS_BLOCK_SIZE=256`). Two build passes are cleaner than `CONFIG_TARGET_MULTI_PROFILE=y` because multi-profile forces a single SquashFS block size across both targets (wasting MIPS RAM/CPU decompression on NAND where 124 MiB UBI removes the space constraint).

### Mandatory Safety Gates Before Ever Flashing NAND

1. **Verify physical SKU:** `README.md` identifies this unit as **GL-AR300M16 (NOR-only)**, where the 128 MiB SPI-NAND chip on CS1 is physically absent. Run `cat /proc/mtd` and `dmesg | grep -iE 'spi|nand|mtd'` on the live router first to confirm `nand_kernel`/`nand_ubi` actually exist.
2. **Upstream `/lib/upgrade/glinet.sh` soft-brick hazard:** Both profiles declare `"supported_devices":["glinet,gl-ar300m-nor","glinet,gl-ar300m-nand","glinet,gl-ar300m"]`, so `sysupgrade` will **not** reject a NAND `.tar` on a NOR-only unit. Worse, `nand_nor_do_upgrade()` runs `set_next_boot_nand` (`fw_setenv bootcount 0`) *before* `nand_do_upgrade` verifies `nand_ubi` exists — aborting after flipping `bootcount=0` (relying on U-Boot's 3-boot fallback to NOR).
3. **Slide-switch (`boot_dev=on`) conflict:** On dual-flash NAND+NOR units, if U-Boot sets `boot_dev=on`, the physical slide switch selects NOR vs NAND at boot — directly conflicting with Field Mode's `BTN_0`/`BTN_1` handler. Verify `fw_printenv boot_dev` is not `on` before relying on Field Mode slide switching on NAND.

---

## 5. Concrete Refactoring Execution Order

| Phase | Scope | Verification Gate |
|---|---|---|
| **0. Snapshot & Hygiene** | Capture live router state (`/proc/mtd`, `dmesg`, `fw_printenv`, UCI configs); branch/checkpoint uncommitted v3 changes; `chmod 0755` on `poa-smartmode`, `poa-smartd`, `smart-mode.sh`, `smart-dhcp-probe.sh`; remove hardcoded `100.100.10.10` (`app.js:7`, `index.html:784`). | Clean checkpoint branch; executable bits verified; hardware SKU (NOR vs NAND+NOR) confirmed. |
| **1. Deduplicate** | Make single canonical sources (OpenWrt packages or one tree + assembly script); delete duplicate `luci.fieldmode`, `field-mode.sh`, `luci.tailscale` from `poa-command-center/`; retire legacy shell `usr/libexec/rpcd/luci.poaui` so only `usr/share/rpcd/ucode/luci.poaui` registers `luci.poaui`. | Zero duplicate rpcd/sbin files; `ubus list luci.*` shows exactly one owner per object. |
| **2. Security, Locking & Races** | (a) Replace `. "$DHCP_OUT"` in `smart-mode.sh`/`smart-dhcp-probe.sh` with validated JSON; enforce strict validation in `luci.repeater`, `ap_set`, `save_profile`, `field-mode.sh` (real 0–255 IPv4/CIDR + subnet overlap math), and `--`/no-leading-dash in `tool_test` & `arping`. (b) Add flock/lockdir mutual exclusion to `field-mode.sh`; stop `dnsmasq` **and** `odhcpd` *before* bridging `eth1` in `krones_l2` (and restore on exit); fix `br-lan` lookup, `switch_travel` preserving `ot_gateway`/`ot_routes`, `krones_line` default-route leak, `smart-mode.sh` exit-code handling & BusyBox lock, and `BTN_0`/`BTN_1` vs `poa-smartd` priority. (c) Offload blocking `smart_detect`, `ot_scan`, and `tool_test` out of in-process `rpcd-mod-ucode` (async job or forked exec helper). (d) Harden `luci.tailscale` (valid JSON, preserve `AdvertiseRoutes`, fix Classic LuCI `status.js` prefs). (e) Fix `ar300m-guard.c` (`CLOCK_MONOTONIC`, respect manual stop & OT modes, remove `drop_caches` thrashing, clean exit LED) and `init.d/tailscale` (`service_stopped()`, `GOGC=25`, `GOMEMLIMIT=44MiB`). | Unit/shell tests pass with malicious SSIDs, leading-dash hosts, malformed DHCP payloads, and `/16` collisions; `rpcd` remains responsive during `traceroute`/`smart_detect`. |
| **3. Flash, Reproducibility & Tuning** | Set `zram_comp_algo='lzo-rle'` and drop dead `kmod-lib-lz4*`; remove or formally track Argon theme; replace `curl` in `luci.tailscale` with `ucode-mod-socket` and **pin `CONFIG_PACKAGE_ca-bundle=y`**; drop `travelmate`, `luci-app-travelmate`, `luci-proto-ppp`; pin `golang` version/digest in `build-tailscale-slim.sh`; add reproducible `scripts/build-firmware.sh`; tune `99-tailscale.conf` buffers and `uhttpd` (`max_requests=6`, `redirect_https`). | Clean-room build reproduces image without untracked overlays; `sysupgrade.bin` ≤ `12.2 MiB` and usable `/overlay` ≥ `3.0 MiB`. |
| **4. Dual NOR + NAND Split** | Split `config/diffconfig` into `common` + `nor` (`1024 KiB` SquashFS) + `nand` (`256 KiB` SquashFS) with `/proc/mtd` pre-flight check documented in flash scripts. | Both profiles build cleanly; NAND artifact generated only behind explicit SKU gate. |
| **5. Hardware Regression Matrix** | Verify on live AR300M: Travel, Krones Machine, Krones Line, Krones L2 Bridge (tcpdump/wireshark confirms **zero** DHCPv4/DHCPv6/RA frames on `eth1`), physical slide switch, Smart Auto-Mode unplug/replug, Repeater (special-char SSID & quote), Tailscale (Exit Node + Subnet Router + SSH), Classic LuCI, and POA Command Center under concurrent polls. | All 4 Field Modes, Repeater, Tailscale, and POA UI pass with zero `rpcd` stalls or `drop_caches` thrashing. |

---

## 6. Live Router Verification (`192.168.8.1`)

Read-only telemetry collected via `/ubus` JSON-RPC (`GET /poa/` returned HTTP `200`, title `POA-WRT v3 • Command Center`). No settings or files were changed on the router.

### 6.1 Hardware, Flash & Memory Snapshot

- **Hardware / OS:** `Qualcomm Atheros QCA9533 ver 2 rev 0`, board `glinet,gl-ar300m-nor`, OpenWrt `25.12.6 r33311-981c978eff`, kernel `6.12.112`, uptime `15,686 s`, load `0.00 0.01 0.01`.
- **Live `/proc/mtd` (NOR-only confirmed):**
  - `mtd0`: `0x00040000` (256 KiB) `"u-boot"`
  - `mtd1`: `0x00010000` (64 KiB) `"u-boot-env"`
  - `mtd2`: `0x00fa0000` (16,000 KiB) `"firmware"`
  - `mtd3`: `0x002d0000` (2,880 KiB) `"kernel"`
  - `mtd4`: `0x00cd0000` (13,120 KiB) `"rootfs"`
  - `mtd5`: `0x002c0000` (2,816 KiB) `"rootfs_data"`
  - `mtd6`: `0x00010000` (64 KiB) `"art"`
  - `dmesg` confirms SPI-NAND on CS1 is physically absent: `spi-nand spi0.1: unknown raw ID 0000000000` / `probe with driver spi-nand failed with error -122`.
- **`/overlay` usage:** `440 KiB` used / `2,376 KiB` (`2.32 MiB`) free out of `2,816 KiB` (consumed by hot-patched Command Center v3 overlay, Tailscale state, and UCI configs).
- **RAM, ZRAM & conntrack:** `118,584 KiB` usable (`41,668 KiB` / `40.7 MiB` available, `47,316 KiB` / `46.2 MiB` cached, `0 / 59,388 KiB` ZRAM swap used); `nf_conntrack` `115 / 8,192`.
- **Live UCI confirmation:** `system.@system[0].zram_comp_algo='lz4'` is active (silently falling back to `lzo-rle`), `uhttpd.main.max_requests='3'`, `uhttpd.main.redirect_https='0'`, and `/etc/config/poaui` does not exist (`rc=6` — Smart Mode runs purely on hardcoded defaults).
- **Kernel config drift vs `README.md`:** `/proc/mounts` shows `debugfs` **is mounted** at `/sys/kernel/debug` (contradicting `README.md`'s claim that `DEBUG_FS` was stripped). Disabling `CONFIG_KERNEL_DEBUG_FS` and `CONFIG_KERNEL_CRASHLOG` in `config/diffconfig` will easily clear the **844 B** overflow past `0x2c0000` and reclaim the wasted **64 KiB** kernel eraseblock gap.

### 6.2 Live-Only Bugs & Drift Observed

- **Blank `sta_ssid` in `luci.poaui.overview`:** Repeater is connected (`luci.repeater.status` returns active uplink SSID, IP, Ch `1`, `-69 dBm`), yet `luci.poaui.overview` returns `"sta_ssid": ""` because `ucode/luci.poaui:153,161` parses `iw dev phy0-sta0 info` instead of `iw dev phy0-sta0 link`, leaving the UniFi Topology uplink label blank (`"Wi-Fi: "`).
- **Broken `wifi_noise` (`"—"`):** Both `overview` and `ap_get` return `"—"` because `ucode/luci.poaui:193` uses the non-greedy regex `/\[in use\][\s\S]*?noise:\s*(-?\d+)\s*dBm/`, which fails under ucode/musl POSIX ERE semantics.
- **Actual `rpcd` latencies vs claimed `~15-30ms`:** Measured live over LAN:

| RPC Method | Measured Latency | Notes |
|---|---:|---|
| `system.board` | `9.8 ms` | Native ubus |
| `system.info` | `12.8 ms` | Native ubus |
| `luci.tailscale.status` | `200.3 ms` | Shell + `curl` LocalAPI |
| `luci.fieldmode.status` | `325.3 ms` | Shell + UCI/ip/awk forks |
| `luci.poaui.overview` | **`396.8 ms`** | Still forks `iw`/`swconfig` via `popen()` |
| `luci.repeater.status` | **`808.6 ms`** | Shell + `iwinfo` forks |
| `luci.poaui.ap_get` | **`1,024.1 ms`** | Blocks single-threaded `rpcd` >1 s |

  Replacing `popen('iw ...')` with the already-installed `ucode-mod-nl80211` / `ucode-mod-rtnl` bindings will bring `overview` down near `~20 ms`.
- **`tailscaled` DERP log spam while `BackendState: "Stopped"`:** Even while stopped, `tailscaled` alternates `health(warnable=no-derp-connection): ok` / `error` every 60 s into the `64 KiB` log ring buffer, evicting earlier boot/system logs while `ar300m-guard` blinks `timer:0` (`tailscale0` present without CGNAT IP → `ts_state=1`).
- **Live overlay vs git working-tree drift:** On the live router, `/usr/libexec/rpcd/luci.poaui` was removed (overlay whiteout) leaving only `/usr/share/rpcd/ucode/luci.poaui`, and the 4 Smart Mode files (`poa-smartmode`, `poa-smartd`, `smart-mode.sh`, `smart-dhcp-probe.sh`) are mode `0755` (`33261`) — whereas the local git working tree still keeps them at `0644` and retains the legacy shell `usr/libexec/rpcd/luci.poaui`.
- **UCI vs live Wi-Fi channel mismatch:** `ap_get` shows UCI `channel: "13"` vs `live_channel: "1"` (single-radio `ath9k` locked to the repeater uplink channel).
