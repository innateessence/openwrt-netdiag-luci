#!/bin/sh
set -eu
umask 077
work=$(mktemp -d /tmp/nd-setup.XXXXXX)
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
tar -xf - -C "$work"
(cd "$work" && sha256sum -c checksums.sha256 >/dev/null)
sh "$work/setup.sh" "$work" "$1"
