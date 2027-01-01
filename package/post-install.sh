#!/bin/sh
set -e
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
/usr/sbin/netdiagctl init
/etc/init.d/netdiag enable
/etc/init.d/netdiag restart
rm -f /tmp/luci-indexcache.*.json
/etc/init.d/rpcd reload || true
