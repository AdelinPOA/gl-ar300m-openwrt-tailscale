#!/bin/sh
# Creates the two key pairs that sign releases: one to use, one spare.
# The secret keys stay in ~/.config/poa-wrt. Never commit, upload or mail them.
# The public keys go into the image; routers accept updates signed with either key.
set -eu
ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
KEY_HOME="${POA_KEY_HOME:-$HOME/.config/poa-wrt}"
PUB_DIR="${POA_PUB_DIR:-$ROOT/files/usr/share/poa/keys}"
# shellcheck source=scripts/find-usign.sh
. "$ROOT/scripts/find-usign.sh"

for name in release spare; do
	if [ -e "$KEY_HOME/$name.sec" ]; then
		echo "ERROR: $KEY_HOME/$name.sec exists already. Routers in use trust it, so it is not replaced." >&2
		exit 1
	fi
done

umask 077
mkdir -p "$KEY_HOME"
chmod 700 "$KEY_HOME"
mkdir -p "$PUB_DIR"
for name in release spare; do
	"$USIGN" -G -c "POA-WRT $name key" -s "$KEY_HOME/$name.sec" -p "$KEY_HOME/$name.pub"
	target="$PUB_DIR/$("$USIGN" -F -p "$KEY_HOME/$name.pub")"
	cp "$KEY_HOME/$name.pub" "$target"
	chmod 644 "$target"
done
chmod 755 "$PUB_DIR"

echo "OK: secret keys in $KEY_HOME, public keys in $PUB_DIR"
echo "Move $KEY_HOME/spare.sec to a safe place away from this computer (USB stick, password manager)."
echo "If both keys are lost, routers refuse every later update from the Command Center."
