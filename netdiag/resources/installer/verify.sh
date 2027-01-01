for cmd in ip nslookup ping ucode flock crontab mktemp tail grep cmp; do
    command -v "$cmd" >/dev/null || fail "Missing $cmd"
done
[ "$(uci -q get network.wan.device)" = @ND_WAN@ ] || fail "WAN is no longer @ND_WAN@"
[ -d /sys/class/net/@ND_BRIDGE@/brif/@ND_LAN@ ] || fail "@ND_LAN@ is no longer a LAN port"
[ -r /sys/class/net/@ND_WAN@/carrier ] || fail "Missing @ND_WAN@"
for iface in @ND_PORTS_SH@; do
    [ -d "/sys/class/net/$iface" ] || fail "Missing monitored port $iface"
done
dev=$(cat /sys/class/block/@ND_ROOT_DEVICE@/dev)
grep -F " $dev / / " /proc/self/mountinfo | grep -q " - @ND_ROOT_FS@ " || fail "Unexpected root filesystem"
df -k /root | tail -1 | grep -qE '[[:space:]]/$' || fail "Unexpected /root mount"
[ "$(df -k /root | tail -1 | awk '{print $4}')" -ge @ND_MIN_DISK_KIB@ ] || fail "Too little free root storage"
grep -q ' /tmp tmpfs ' /proc/mounts || fail "Expected RAM-backed /tmp"
[ -f "$cron" ] && [ ! -L "$cron" ] || fail "Expected regular root crontab"
pidof crond >/dev/null && /etc/init.d/cron enabled || fail "cron must already be enabled and running"
