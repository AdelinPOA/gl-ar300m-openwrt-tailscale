#!/bin/sh
# Signs latest.json for a release and checks the signature against the keys in the image.
# Usage: ./scripts/sign-latest.sh firmware/latest.json
set -eu
[ $# -eq 1 ] && [ -f "$1" ] || { echo "Usage: $0 <latest.json>" >&2; exit 1; }
ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
KEY="${POA_SIGN_KEY:-${POA_KEY_HOME:-$HOME/.config/poa-wrt}/release.sec}"
PUB_DIR="${POA_PUB_DIR:-$ROOT/files/usr/share/poa/keys}"
# shellcheck source=scripts/find-usign.sh
. "$ROOT/scripts/find-usign.sh"

if [ ! -r "$KEY" ]; then
	echo "ERROR: no signing key at $KEY. If it is lost, use the spare: POA_SIGN_KEY=/path/to/spare.sec" >&2
	exit 1
fi
"$USIGN" -S -m "$1" -s "$KEY" -x "$1.sig"
if ! "$USIGN" -V -q -m "$1" -P "$PUB_DIR" -x "$1.sig"; then
	rm -f "$1.sig"
	echo "ERROR: the signing key does not match the keys in the image" >&2
	exit 1
fi
echo "OK: signed $1"
