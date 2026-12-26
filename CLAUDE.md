# GL-AR300M firmware (POA-WRT)

OpenWrt 25.12.7 + slim Tailscale for the GL-AR300M16 (NOR only, 16 MB flash, 128 MB RAM). Shared with colleagues,
and the GitHub repo is **public**: no personal domains, IPs, names or keys in the code.

## Commands
- Tests (offline, ~1 min, needs Docker): `./scripts/test-refactor.sh`
- Build: `./scripts/build-firmware.sh` (a few minutes with the cached tree in `out/`)
- Release files: raise `VERSION`, build, then `./scripts/make-release.sh "note" ...`. Upload all five, including
  `latest.json.sig`: routers refuse unsigned releases
- Bench test with real cables, never on a customer line: `./scripts/bench-test.sh` (`--list`, `--only a,b`)
- Before flashing: `./scripts/flash-preflight.sh nor <image>`

## Layout
- `files/`: base system (uci-defaults, sysctl, init scripts, `poa-uplinkd`, shared ucode in `usr/share/ucode/poa/`)
- `poa-command-center/`: web UI (`www/poa`) and RPC plugins (`luci.poaui`, `-diag`, `-sys`)
- `luci-app-*`: field mode, repeater, Tailscale. `package/ar300m-guard`: C daemon that owns the state (`poa.guard`)
- `usr/share/ucode/poa/update.uc`: finds and verifies releases, for the web UI and the daily check in `poa-uplinkd`
- `scripts/stage-rootfs-files.sh` merges all layers; two layers must never ship the same file

## Rules learned the hard way
- One radio: hostapd keeps the AP off while wpa_supplicant searches. Only `poa-uplinkd` handles that.
- rpcd is single-threaded: anything slow runs in a job (`rpc.createJobManager`); no shell strings, only argv.
- ucode: no `finally`, no `undefined`, no non-greedy regex; ES-module default exports cannot be `require`d.
- UI scripts are classic scripts under a strict CSP: no inline JS. New RPC methods also go in the ACL JSON.
- Stock defaults change format between releases (LAN is now `192.168.1.1/24`). After an OpenWrt bump, test a blank boot.
- On first boot the wireless config appears asynchronously; `99-ar300m-ultimate` waits for it.
- Signing keys: secret ones only in `~/.config/poa-wrt` (`make-keys.sh`), public ones in `files/usr/share/poa/keys`.
  Never replace the public ones: routers in use trust them.
- OT safety is not optional: the duplicate-IP check cannot be skipped, and L2 never starts by itself.
- The live router (192.168.8.1) is often the laptop's only uplink. Test risky things from RAM with a timed reboot.
