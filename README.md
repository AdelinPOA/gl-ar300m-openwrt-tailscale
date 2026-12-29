# GL-AR300M (16 MiB NOR / Optional 128 MiB NAND) — OpenWrt 25.12.7 + Native Tailscale

Custom, source-compiled **OpenWrt 25.12.7** firmware engineered for the **GL.iNet GL-AR300M** (`QCA9533` MIPS 24Kc, 128 MiB RAM).

> **Hardware Note:** The live reference unit (`192.168.8.1`) is a **NOR-only `GL-AR300M16`** (`spi-nand spi0.1` probe failed `-122`). A separate `nand` diffconfig (`config/diffconfig.nand`, 256 KiB SquashFS) is provided **only** for dual-flash NAND+NOR GL-AR300M units — always run `./scripts/flash-preflight.sh` before flashing.

**New here? Read the [Quick start](docs/QUICKSTART.md).**

## What v4 adds

- **You can always reach the router.** It has one radio, and OpenWrt keeps the router's own Wi-Fi off while it
  searches for a saved network. `poa-uplinkd` stops the search after 25 s, brings the Wi-Fi back, and joins a saved
  network as soon as one is in range. Wrong passwords are noticed at once.
- **First setup from a phone**: a setup Wi-Fi and one form. Each router gets its own name; there are no personal defaults.
- **Plain status** on the first page, with the next step as a button, including hotel sign-in pages.
- **Updates** from the browser, **backup**, and a **support report** without passwords or customer names.
- **Share line profiles** with colleagues as a file.
- **Split-DNS** for up to 6 domains of your own; the tailnet name is filled in by itself.

## What v4.1 adds

- **Signed updates.** The Command Center installs only releases signed with one of the two project keys. SSH, Classic
  LuCI and the recovery page still accept any image, as a way back in. The step from 4.0.0 is checksum only.
- **A notice on the first page** when a newer version exists. The router looks once a day, only when it is online in
  Travel mode. Installing stays a decision of the person, with a backup offered first.
- **Line modes stay online:** the saved Wi-Fi is searched for again after 10 minutes even with devices connected, and
  Tailscale is restarted when it is gone.
- **Unexpected starts** (power pulled, crash, reset) are listed with their time in the support report.
- **A guided bench test** with real cables: `./scripts/bench-test.sh`.

## Highlights

- **OpenWrt 25.12.7 / Linux 6.12.122** compiled with `-O2 -mips32r2 -mtune=24kc`, with `MAC80211_DEBUGFS`, `DEBUG_FS`, `DEBUG_KERNEL`, `ELF_CORE`, and `KALLSYMS` disabled to reclaim the wasted 64 KiB kernel eraseblock padding (`12.31 MiB` NOR image, `3.0 MiB` free `/overlay`).
- **Tier 1 Flash Cleanup (~0.68 MiB saved, zero feature loss):**
  - `curl`/`libcurl4`/`libnghttp2-14` replaced by `ucode-mod-socket` (with `CONFIG_PACKAGE_ca-bundle=y` explicitly pinned for Tailscale's `ts_omit_bakedroots` and `zlib` retained for `apk-mbedtls`).
  - Untracked Argon overlay replaced by tracked **Bootstrap** for Classic LuCI (`/cgi-bin/luci/`).
  - Disabled `travelmate`/`luci-app-travelmate`, orphan `luci-proto-ppp`, and dead `kmod-lib-lz4*` removed.
  - ZRAM aligned to `lzo-rle` (`CONFIG_KERNEL_ZRAM_BACKEND_FORCE_LZO=y`).
- **POA-WRT Command Center (`https://192.168.8.1`):**
  - Single native in-process `rpcd-mod-ucode` plugin (`luci.poaui`) using zero-fork `nl80211`/`rtnl` telemetry (fixes blank `sta_ssid`, `wifi_noise`, and wired-client states).
  - Blocking diagnostics (`ot_scan`, `tool_test`, `smart_detect`) isolated in forked exec plugin `luci.poaui-diag` so single-threaded `rpcd` never stalls.
  - Smart Auto-Mode (`poa-smartd` + JSON-validated DHCP probe — zero shell sourcing), pages by subject: **Wi-Fi** (internet network, the router's own network, devices, channel and power), **VPN** (Tailscale, home network, WireGuard), **Line** and **Router** (updates, backup, tests, health, map, log), whose refresh never touches a field being edited, interactive 2.4 GHz spectrum analyzer (hover tooltips, legend, single-radio Repeater-lock indicator), fixed desktop sidebar, Turbo RF consent modal, Dark/Light UI, and `uhttpd` `max_requests=6` + HTTPS redirect.
- **Native Tailscale `v1.106.6` Ultra-Slim:** `GOGC=25` / `GOMEMLIMIT=44MiB`, `nftables` mode, `service_stopped()` cleanup, `tailscale set` (preserves `AdvertiseRoutes`), manual stop flag (`/etc/tailscale/user_stopped`), and `ucode-mod-socket` LocalAPI queries.
- **Hardened `ar300m-guard` (`package/ar300m-guard/`):** Native C daemon with `CLOCK_MONOTONIC` timers, zero unsolicited external SYNs during Krones OT modes, manual-stop awareness, `fork`/`execl` restarts, clean shutdown LED, and no `drop_caches` SquashFS thrashing.
- **Network Stack:** **TCP BBR** + `fq_codel`, Kernel **WireGuard**, `flow_offloading=0` (preserves `fq_codel` & Tailscale/WG nftables accuracy), `zram-swap` (`lzo-rle`), and built-in `iputils-arping`.

## Field Modes (Travel & Krones OT)

- **LAN IP:** `192.168.8.1/24` (collision-free with `192.168.0.x`, `192.168.1.x` and most `10.x` networks).
- **Modes:**
  1. **Travel / Hotel Mode:** `eth1` DHCP WAN + Tailscale + Wi-Fi Repeater (preserves saved `ot_gateway`/`ot_routes`).
  2. **Krones Line Mode (Multi-Machine OT NAT):** Static technician IP + Netmask + explicit CIDR routes (no default route leak into OT), true bitwise overlap check, strict IT/OT firewall isolation, ARP duplicate-IP guard on every link-up.
  3. **Krones Machine Mode (PROFINET `192.168.0.x` NAT):** Direct machine access with PLC (`.2`: Ping/S7-102/HTTP-80) and HMI (`.250`: Ping/VNC-5900) diagnostics + Free Technician IP ARP Finder.
  4. **Krones L2 PROFINET Bridge:** Transparent bridge for TIA Portal DCP — `dnsmasq` **and** `odhcpd` are stopped *before* bridging `eth1` (and restored only *after* unbridging). A bridge filter keeps devices behind `eth1` away from the router itself, the WAN and the tailnet.
- **OT address protection:** `network.ot` uses the `otstatic` protocol (`files/lib/netifd/proto/otstatic.sh`). The IP is claimed only after duplicate detection passes on each cable connect or boot; a conflict or a failed check leaves the port without an address and retries every 10 s. The Command Center shows the error on every page.
- **OT routing:** rules 5200/5201 keep OT subnets on the local port, ahead of Tailscale routes and of a Wi-Fi uplink with the same subnet (metric 1). While the cable is out they are unreachable, unless that Wi-Fi has the same subnet.
- **Smart mode** only suggests by default (`poaui.smart.policy`). DHCP inside a saved line never switches modes. In the line modes a DHCP request goes out on the WAN port only when you press *Detect Connected Network*.
- **Physical Slide Switch (2 s debounced):** `LEFT (BTN_1)` = Travel Mode · `RIGHT (BTN_0)` = last Line or Machine mode, never L2 (sets manual override flag).
- **Guards against mistakes:**
  - **Connect** on the Line page takes a saved line or just a typed address. It sets the address, asks for the cable if it is not in, waits for the address check and tests the gateway and PLC. A PLC that stays silent is reported, not treated as a failed connection. **Disconnect** goes back to Travel in the right order.
  - The duplicate-IP check cannot be turned off.
  - L2 needs the cable in WAN and one chosen laptop (by MAC); all other clients are blocked from the line. It returns to Travel 30 s after the cable is unplugged.
  - LAN port: no DHCP/RA for about 8 s after a cable is plugged in. The port is isolated if more than 2 devices show up in that time, or whenever PROFINET device traffic is seen. Unplugging resets it. A line that stays silent during those seconds is not detected.

## Prebuilt Releases

Prebuilt `.bin` firmware images are published under [GitHub Releases](https://github.com/AdelinPOA/gl-ar300m-openwrt-tailscale/releases) rather than committed to git (`firmware/*.bin` is gitignored). Lightweight `.manifest` and `SHA256SUMS` files remain tracked in `firmware/` for verification.

## Reproducible Build

```bash
# Default: GL-AR300M (16 MiB NOR, 1024 KiB SquashFS)
./scripts/build-firmware.sh --target nor --openwrt-tag v25.12.7 --tailscale-version v1.106.6

# Dual-flash GL-AR300M (128 MiB NAND, 256 KiB SquashFS) — dual-flash units ONLY
./scripts/build-firmware.sh --target nand --openwrt-tag v25.12.7 --tailscale-version v1.106.6
```

To publish a version: raise `VERSION`, build, then collect the release files (image, manifest, checksums, the
`latest.json` that routers read when they look for updates, and its signature):
```bash
./scripts/make-release.sh "First change" "Second change"
```
Upload all five files from `firmware/`. Without `latest.json.sig` routers refuse the release.

Signing needs the secret key in `~/.config/poa-wrt/release.sec`. `./scripts/make-keys.sh` creates it once, together
with a spare; the public halves are in `files/usr/share/poa/keys/`. Keep the spare somewhere else, and never commit or
upload a `.sec` file. If the first key is lost, sign with `POA_SIGN_KEY=/path/to/spare.sec`: new keys would not help,
because routers in use do not trust them. A fork deletes the public keys here, makes its own, and sets its own download
address (`poaui.update.url`).

Run the offline verification suite anytime (no live router touched):
```bash
./scripts/test-refactor.sh
```

The line protection also needs a test with real cables. The laptop's network port plays the machine, and the script
says what to plug where, puts the router's settings back and writes the results to `out/bench/`. It needs `sudo` and
Wi-Fi to the router. **Never run it on a production line.**
```bash
./scripts/bench-test.sh --list
./scripts/bench-test.sh --only conflict,replug
```

## Flashing & Safety Pre-Flight

Always back up `mtd0` (`u-boot`), `mtd1` (`u-boot-env`), and `mtd6` (`art`) first, then run the read-only pre-flight gate:

```bash
./scripts/flash-preflight.sh nor out/firmware/openwrt-ath79-nand-glinet_gl-ar300m-nor-squashfs-sysupgrade.bin root@192.168.8.1
```

`flash-preflight.sh` verifies SHA-256 checksums, NOR partition headroom, `board_name`, and **hard-blocks NAND flashing** if `/proc/mtd` lacks `nand_kernel`/`nand_ubi` or if U-Boot `boot_dev=on` conflicts with Field Mode's slide switch.

```bash
# Config-preserving upgrade (recommended over Wi-Fi — keeps wireless, Dropbear SSH keys, and /etc/tailscale/)
scp -O <image-sysupgrade.bin> root@192.168.8.1:/tmp/firmware.bin
ssh root@192.168.8.1 "sysupgrade /tmp/firmware.bin"
```

> **Note:** `sysupgrade -n` erases all settings. The router then starts with the setup Wi-Fi `AR300M-xxxx` (password `goodlife`).
