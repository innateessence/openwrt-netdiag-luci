#!/bin/sh

set -eu
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
fail() { echo "STOP: $*" >&2; exit 1; }
[ "$(cat /proc/sys/kernel/hostname)" = @ND_HOST@ ] || fail "Unexpected hostname"
[ "$(uname -m)" = @ND_ARCH@ ] || fail "Unexpected architecture"
d=/root/netdiag
job='* * * * * /root/netdiag/collect.sh # openwrt-netdiag'
cron=/etc/crontabs/root
t=$1
mode=$2
stage=''
case "$mode" in check|install|remove) ;; *) fail "Invalid mode";; esac
. "$t/check.sh"
. "$t/before.sh"
if [ "$mode" = remove ]; then
    . "$t/check-remove.sh"
else
    . "$t/verify.sh"
fi
. "$t/check-assets.sh"
if [ "$mode" != remove ]; then
    . "$t/preview.sh"
fi
if [ "$mode" = check ]; then
    echo 'Preview passed. No saved changes.'
else
    . "$t/apply.sh"
fi
