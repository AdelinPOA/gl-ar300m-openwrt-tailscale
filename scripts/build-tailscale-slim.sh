#!/usr/bin/env bash
set -euo pipefail
VERSION="${1:-v1.106.6}"
OUT_DIR="${2:-$(pwd)/out}"
mkdir -p "$OUT_DIR"

TAGS="ts_include_cli,ts_omit_ace,ts_omit_acme,ts_omit_androidbin,ts_omit_androiddns,ts_omit_appconnectors,ts_omit_aws,ts_omit_bakedroots,ts_omit_bird,ts_omit_c2n,ts_omit_captiveportal,ts_omit_capture,ts_omit_cliconndiag,ts_omit_clientmetrics,ts_omit_clientupdate,ts_omit_cloud,ts_omit_colorable,ts_omit_completion,ts_omit_completion_scripts,ts_omit_dbus,ts_omit_debug,ts_omit_debugeventbus,ts_omit_debugportmapper,ts_omit_desktop_sessions,ts_omit_doctor,ts_omit_drive,ts_omit_favorites,ts_omit_flashappliance,ts_omit_hujsonconf,ts_omit_identityfederation,ts_omit_kube,ts_omit_logtail,ts_omit_netlog,ts_omit_networkmanager,ts_omit_oauthkey,ts_omit_outboundproxy,ts_omit_portlist,ts_omit_posture,ts_omit_qrcodes,ts_omit_relayserver,ts_omit_remoteconfig,ts_omit_resolved,ts_omit_runtimemetrics,ts_omit_sdnotify,ts_omit_serve,ts_omit_serviceclientprefs,ts_omit_synology,ts_omit_syspolicy,ts_omit_systray,ts_omit_taildrop,ts_omit_tailnetlock,ts_omit_tap,ts_omit_tpm,ts_omit_usermetrics,ts_omit_wakeonlan,ts_omit_webbrowser,ts_omit_webclient"

docker run --rm \
  -v "$OUT_DIR:/out" \
  -e GOTOOLCHAIN=auto \
  -e CGO_ENABLED=0 \
  -e GOOS=linux \
  -e GOARCH=mips \
  -e GOMIPS=softfloat \
  golang:alpine sh -c "
    apk add --no-cache git ca-certificates && \
    git clone --depth 1 --branch ${VERSION} https://github.com/tailscale/tailscale.git /src && \
    cd /src && \
    go build -trimpath -tags '${TAGS}' \
      -ldflags='-s -w -X tailscale.com/version.longStamp=${VERSION#v}-openwrt-slim -X tailscale.com/version.shortStamp=${VERSION#v}' \
      -o /out/tailscale.combined ./cmd/tailscaled
  "
ls -lh "$OUT_DIR/tailscale.combined"
