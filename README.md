# GL-AR300M (NOR / 16 MiB) — Ultimate OpenWrt 25.12.6 + Native Tailscale

Custom, source-compiled **OpenWrt 25.12.6** firmware engineered specifically for the **GL.iNet GL-AR300M16 (NOR-only, QCA9533 MIPS 24Kc, 128 MB RAM, 16 MiB SPI-NOR flash)**.

## Highlights

- **OpenWrt 25.12.6 / Linux 6.12.112** compiled from source with `-O2 -mips32r2 -mtune=24kc`, stripped of `DEBUG_FS`, `KALLSYMS`, `DEBUG_KERNEL`, and `CRASHLOG`.
- **1 MiB SquashFS XZ** (`CONFIG_TARGET_SQUASHFS_BLOCK_SIZE=1024`) — packs the entire stack into `/rom` (~11.0 MiB) leaving **~2.5 MiB+ free in `/overlay`**.
- **POA-WRT Command Center v2 (`https://192.168.8.1`)** (`poa-command-center/`):
  - **UniFi-Style Dynamic Interactive SVG Topology (`topo.js`)** on Overview (clients, signal RSSI, live bandwidth, WAN/Repeater, Tailscale Exit Node, Krones OT & `IT ✕ OT` isolation shield) + **Live Mode Architecture Blueprint** in the Krones OT tab.
  - **Real-Time SVG Throughput Sparkline**, `⌘K` / `Ctrl+K` Command Palette, Dark/Light Theme toggle, mobile frosted-glass bottom nav bar, and **Classic LuCI (`/cgi-bin/luci/`)** preserved 100% intact.
- **Native Tailscale `v1.106.6` Ultra-Slim** (`tailscale.combined`, `ts_omit_*` feature pruning, ~4.76 MB in XZ vs 10.90 MB stock) queried via **LocalAPI Unix socket** (0.21s vs 3–5s CLI fork), with **Tailscale SSH**, **Exit Node**, **Subnet Router**, `nftables` mode, and `GOGC=10` / `GOMEMLIMIT=48MiB`.
- **Level 3 Native C Daemon (`ar300m-guard`)** (`package/ar300m-guard/`, **8.1 KB**, `-O3 -march=24kc -flto`, ~200 KB RAM, 0% CPU): hardware `green:status` LED telemetry, Tailscale watchdog, and Low-RAM (<12 MiB) safe pagecache reclamation.
- **Network Acceleration & Safety:** **TCP BBR** + `fq_codel`, **Kernel WireGuard**, Software Flow Offloading (`fw4`), `zram-swap`, and **built-in `iputils-arping`**.

## Field Modes (Travel & Krones OT) — `Krones OT` Tab & Slide Switch

- **LAN IP:** `192.168.8.1/24` (matches physical GL-AR300M label; collision-free with Krones `192.168.0.x`, `192.168.1.x`, and Homelab `10.10.x.0/24`).
- **Modes:**
  1. **Travel / Hotel Mode:** `eth1` DHCP WAN + Tailscale + simple GL.iNet-style **Wi-Fi Repeater**.
  2. **Krones Line Mode (Multi-Machine OT NAT):** Static technician IP + Netmask + Line Gateway + extra line CIDRs, strict IT/OT firewall isolation, zero Rogue DHCP, ARP duplicate-IP guard (`iputils-arping`).
  3. **Krones Machine Mode (PROFINET `192.168.0.x` NAT):** Direct machine access with 1-click PLC (`.2`: Ping/S7-102/HTTP-80) and HMI (`.250`: Ping/VNC-5900) diagnostics + Free Technician IP ARP Finder.
  4. **Krones L2 PROFINET Bridge:** Transparent bridge for TIA Portal DCP (*Accessible Devices*) with DHCP/RA guaranteed disabled.
- **Physical Slide Switch:** `LEFT (BTN_1)` = Travel Mode · `RIGHT (BTN_0)` = Last Krones OT Mode.

## Flashing

> **Warning:** Only for **GL-AR300M (NOR)** (`glinet,gl-ar300m-nor`). Always back up `mtd0` (`u-boot`), `mtd1` (`u-boot-env`), and `mtd6` (`art`) first.

Verify checksum:
```bash
cd firmware && sha256sum -c SHA256SUMS
```

Flash (`-n` when migrating from GL.iNet stock 22.03):
```bash
scp -O firmware/openwrt-25.12.6-gl-ar300m-nor-ultimate-tailscale-sysupgrade.bin root@192.168.8.1:/tmp/firmware.bin
ssh root@192.168.8.1 "sysupgrade -n /tmp/firmware.bin"
```
