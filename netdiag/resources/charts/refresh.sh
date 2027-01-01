#!/bin/sh
set -eu
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd /root/netdiag
exec 9>.luci-lock
flock -n 9 || exit 0
[ ! -L /tmp/netdiag-luci ] || exit 1
[ -d /tmp/netdiag-luci ] || mkdir -m 700 /tmp/netdiag-luci
ucode ./luci-rollup.uc
