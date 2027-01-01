#!/bin/sh
[ -z "${IPKG_INSTROOT:-}" ] || exit 0
/etc/init.d/netdiag stop || true
/etc/init.d/netdiag disable || true
# Preserve the user's configuration and diagnostic history.
