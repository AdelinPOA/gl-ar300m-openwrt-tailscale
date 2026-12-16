# GL-AR300M (NOR / 16 MiB) — Ultimate OpenWrt 25.12.6 + Native Tailscale

Custom, source-compiled **OpenWrt 25.12.6** firmware engineered specifically for the **GL.iNet GL-AR300M16 (NOR-only, QCA9533 MIPS 24Kc, 128 MB RAM, 16 MiB SPI-NOR flash)**.

## Highlights

- **OpenWrt 25.12.6 / Linux 6.12.112** compiled from source with `-O2 -mips32r2 -mtune=24kc`, stripped of `DEBUG_FS`, `KALLSYMS`, `DEBUG_KERNEL`, and `CRASHLOG`.
- **1 MiB SquashFS XZ** (`CONFIG_TARGET_SQUASHFS_BLOCK_SIZE=1024`) — packs everything into `/rom` (~11.0 MiB) leaving **~2.5 MiB (91%) free in `/overlay`**.
- **Native Tailscale `v1.106.6` Ultra-Slim** (`tailscale.combined` multicall binary, `ts_omit_*` feature pruning, ~4.76 MB in XZ vs 10.90 MB stock, no UPX RAM penalty) with **Tailscale SSH**, **Exit Node**, **Subnet Router**, `nftables` mode, and `GOGC=10` / `GOMEMLIMIT=48MiB`.
- **Custom LuCI Tailscale GUI (`Services → Tailscale`)** (`luci-app-tailscale/`) — live status, 1-click Exit Node selector, toggles, and Tailnet peers table (~12 KB).
- **Level 3 Native C Daemon (`ar300m-guard`)** (`package/ar300m-guard/`, **8.1 KB** compiled with `-O3 -march=24kc -flto`, ~200 KB RAM, 0% CPU):
  - Hardware `green:status` LED telemetry via kernel timer trigger (slow blink = offline, heartbeat = online/logged out, **solid green** = Tailscale tunnel UP).
  - Automatic Tailscale daemon watchdog + Low-RAM (<12 MiB) safe pagecache reclamation.
- **Network Acceleration:** **TCP BBR** + `fq_codel`, **Kernel WireGuard** (`kmod-wireguard` + `luci-proto-wireguard`), Software Flow Offloading (`fw4`), `zram-swap` (`lzo-rle` + `lz4` module), and **Travelmate**.
- **Modern Web UI:** **LuCI HTTPS** with **Argon v3.2.2** theme baked into `/rom`.

## Flashing

> **Warning:** Only for **GL-AR300M (NOR)** (`glinet,gl-ar300m-nor`). Always back up `mtd0` (`u-boot`), `mtd1` (`u-boot-env`), and `mtd6` (`art`) first.

Verify checksum:
```bash
cd firmware && sha256sum -c SHA256SUMS
```

Flash from OpenWrt / GL.iNet stock (use `-n` when migrating from GL.iNet stock 22.03):
```bash
scp -O firmware/openwrt-25.12.6-gl-ar300m-nor-ultimate-tailscale-sysupgrade.bin root@192.168.8.1:/tmp/firmware.bin
ssh root@192.168.8.1 "sysupgrade -n /tmp/firmware.bin"
```

Default LAN IP after clean flash: **`https://192.168.8.1`** (`192.168.8.0/24`).
Recovery: GL.iNet U-Boot Web Recovery at `http://192.168.8.1` (hold Reset on power-on).

## Recommended Tailscale Travel-Router Join

Avoid advertising `192.168.8.0/24` to prevent collisions with standard LANs:
```bash
tailscale up --ssh --accept-routes
```

## Field Modes (Travel & Krones OT) — `Services → Field Modes`

- **LAN IP:** `192.168.8.1/24` (matches physical GL-AR300M label; collision-free with Krones `192.168.0.x`, `192.168.1.x`, and Homelab `10.10.x.0/24`).
- **Modes:**
  1. **Travel / Hotel Mode:** `eth1` DHCP WAN + Tailscale.
  2. **Krones Line Mode (Multi-Machine OT NAT):** Static technician IP + Netmask + Line Gateway + extra line CIDRs, strict IT/OT firewall isolation, zero Rogue DHCP, ARP duplicate-IP guard (`iputils-arping`).
  3. **Krones Machine Mode (PROFINET `192.168.0.x` NAT):** Direct machine access with 1-click PLC (`.2`: Ping/S7-102/HTTP-80) and HMI (`.250`: Ping/VNC-5900) diagnostics.
  4. **Krones L2 PROFINET Bridge:** Transparent bridge for TIA Portal DCP (*Accessible Devices*) with DHCP/RA guaranteed disabled.
- **Physical Slide Switch:** `LEFT (BTN_1)` = Travel Mode · `RIGHT (BTN_0)` = Last Krones OT Mode.
- **Saved Profiles:** Save, load, and delete client/line presets directly in LuCI.
