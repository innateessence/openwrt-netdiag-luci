#!/usr/bin/env bash
set -euo pipefail

# Match the ucode commit packaged by OpenWrt 25.12.7.
revision=b885dd0fe1e974551fb1233ca5f3aa74d80b74d9
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git init --quiet "$work/source"
git -C "$work/source" fetch --quiet --depth=1 https://github.com/ucode-lang/ucode "$revision"
git -C "$work/source" checkout --quiet --detach "$revision"

cmake -S "$work/source" -B "$work/build" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr/local -DCMAKE_INSTALL_LIBDIR=lib \
  -DFS_SUPPORT=ON -DDEBUG_SUPPORT=OFF -DIO_SUPPORT=OFF -DMATH_SUPPORT=OFF \
  -DUBUS_SUPPORT=OFF -DUCI_SUPPORT=OFF -DRTNL_SUPPORT=OFF -DNL80211_SUPPORT=OFF \
  -DRESOLV_SUPPORT=OFF -DSTRUCT_SUPPORT=OFF -DULOOP_SUPPORT=OFF -DLOG_SUPPORT=OFF \
  -DSOCKET_SUPPORT=OFF -DZLIB_SUPPORT=OFF -DDIGEST_SUPPORT=OFF
cmake --build "$work/build" --parallel
sudo -n cmake --install "$work/build"
sudo -n ldconfig
test -x /usr/local/bin/ucode
test -f /usr/local/lib/ucode/fs.so
