#!/bin/sh
set -eu
umask 077
data=${1:-${0%/*}}
compute=${2:-"$data/compute.uc"}
cd "$data"
exec 9>.lock
flock -n 9 || exit 75
t=$(mktemp -d /tmp/netdiag.XXXXXX)
trap 'rm -rf "$t"' EXIT
trap 'exit 1' HUP INT TERM
export LC_ALL=C
test @ND_SPEEDTEST_SH@ = yes && test -f /tmp/speedtest.lock && : > "$t/busy"
ip -4 route show >"$t/r4"
ip -6 route show >"$t/r6" 2>/dev/null || :

# Startup and legacy invocations take a quick snapshot. A scheduled native
# cycle samples for one minute at the independently configured intervals.
ping_step=1
ping_count=5
ping_deadline=7
dns_step=60
read_clock() {
    read -r uptime _ < /proc/uptime
    # Linux reports two decimal places. Prefix a 1 to avoid octal parsing.
    now_cs=$((${uptime%.*} * 100 + 1${uptime#*.} - 100))
}
wait_until() {
    read_clock
    # Stock OpenWrt sleep takes whole seconds. Anchor each slot to the start
    # of the cycle so time spent waiting on DNS never accumulates as drift.
    delay=$(((start_cs + $1 * 100 - now_cs + 50) / 100))
    if [ "$delay" -gt 0 ]; then sleep "$delay"; fi
}
if [ "${5:-}" = startup ]; then
    # A five-ping scheduled batch is valid too. Mark the quick reading by
    # origin, never by inferring it from a packet count.
    : > "$t/startup"
elif [ "$#" -ge 5 ]; then
    case "$5" in 1|2|5|12) ping_step=$5 ;; *) exit 2 ;; esac
    case "${6:-}" in 5|10|30|60) dns_step=$6 ;; *) exit 2 ;; esac
    ping_count=$((60 / ping_step))
    ping_deadline=60
fi
read_clock
start_cs=$now_cs
probe_dir=$t
# A native worker owns the spool. Rotate under the collector lock and keep
# the previous batch available for a reader racing the minute boundary.
if [ "$ping_deadline" -eq 60 ] && [ -n "${7:-}" ]; then
    live=$7
    if mkdir -p "$live" &&
       rm -rf "$live/previous" &&
       { [ ! -d "$live/current" ] || mv "$live/current" "$live/previous"; } &&
       mkdir "$live/current" &&
       epoch=$(date +%s) &&
       printf '%s|%s|%s|%s|%s|%s|%s|%s\n' "$epoch" "$start_cs" "$ping_step" "$dns_step" \
           '@ND_WAN@' '@ND_BRIDGE@' '@ND_AP_IP@' '@ND_AP_IPV6@' >"$live/current/batch"; then
        probe_dir="$live/current"
    fi
fi
carrier_start=
if [ "$probe_dir" != "$t" ]; then
    if read -r carrier < '/sys/class/net/@ND_WAN@/carrier' && [ "$carrier" = 1 ]; then
        read -r carrier_start < '/sys/class/net/@ND_WAN@/carrier_changes' || carrier_start=
    fi
fi
probe() {
    if [ "$probe_dir" != "$t" ]; then
        read_clock
        printf '%s\n' "$now_cs" >"$probe_dir/$1.start" || :
    fi
    ping "-$2" -I "$3" -i "$ping_step" -c "$ping_count" -w "$ping_deadline" -W 2 "$4" >"$probe_dir/$1" 2>&1 || :
}
dns() {
    # Both record types go through the same local resolver, including cache hits.
    # AAAA queries are useful even when the WAN has no IPv6 default route.
    # The clock is monotonic and has 10 ms resolution on Linux.
    file="$probe_dir/$1$suffix"
    read -r a _ < /proc/uptime
    rc=0
    nslookup -type="$3" -retry=1 -timeout=2 "$2" 127.0.0.1 >"$file.txt" 2>&1 || rc=$?
    read -r b _ < /proc/uptime
    printf '%s %s %s\n' "$rc" "$a" "$b" >"$file"
}
dns_rounds() {
    round=0
    suffix=
    while [ "$round" -lt "$((60 / dns_step))" ]; do
        wait_until "$((round * dns_step))"
        read_clock
        # A stalled system must not send a burst of missed checks.
        if [ "$now_cs" -lt "$((start_cs + (round + 1) * dns_step * 100))" ]; then
            dns openwrt openwrt.org A &
            dns google_dns google.com A &
            dns cloudflare cloudflare.com A &
            dns openwrt6 openwrt.org AAAA &
            dns google_dns6 google.com AAAA &
            dns cloudflare6 cloudflare.com AAAA &
            wait
        fi
        round=$((round + 1))
        suffix=".$round"
    done
    echo "$round" > "$t/dns_count"
}
if [ -n '@ND_AP_IP@' ]; then probe ap 4 @ND_BRIDGE@ @ND_AP_IP@ & fi
# LAN reachability does not depend on a WAN IPv6 default route.
if [ -n '@ND_AP_IPV6@' ]; then probe ap6 6 @ND_BRIDGE@ @ND_AP_IPV6@ & fi
probe cf 4 @ND_WAN@ 1.1.1.1 &
probe google 4 @ND_WAN@ 8.8.8.8 &
if grep -q '^default .*dev @ND_WAN_PATTERN@ ' "$t/r6" || grep -q '^default .*dev @ND_WAN_PATTERN@$' "$t/r6"; then
    probe cf6 6 @ND_WAN@ 2606:4700:4700::1111 &
    probe google6 6 @ND_WAN@ 2001:4860:4860::8888 &
fi
dns_rounds &
wait
# A failed echo probe alone cannot identify an ISP outage.
if ! grep -q 'bytes from' "$probe_dir/cf" "$probe_dir/google" && command -v uclient-fetch >/dev/null; then
    if uclient-fetch -4 -q -T 5 --no-proxy -O - https://www.gstatic.com/generate_204 >/dev/null 2>&1; then
        echo 1 >"$t/https"
    else
        echo 0 >"$t/https"
    fi
fi
if [ "$ping_deadline" -eq 60 ]; then wait_until 60; fi
if [ -n "$carrier_start" ] &&
   read -r carrier < '/sys/class/net/@ND_WAN@/carrier' && [ "$carrier" = 1 ] &&
   read -r carrier_end < '/sys/class/net/@ND_WAN@/carrier_changes' && [ "$carrier_start" = "$carrier_end" ]; then
    ip -4 route show >"$t/r4.end" || rm -f "$t/r4.end"
    ip -6 route show >"$t/r6.end" 2>/dev/null || rm -f "$t/r6.end"
    read_clock
    printf '%s %s\n' "$now_cs" "$carrier_end" >"$t/batch.end"
fi
test @ND_SPEEDTEST_SH@ = yes && test -f /tmp/speedtest.lock && : > "$t/busy"
if [ @ND_SPEEDTEST_SH@ = yes ] && [ -r /root/website/speedtest-results.csv ]; then
    tail -n 4 /root/website/speedtest-results.csv > "$t/csv"
fi
if [ @ND_SPEEDTEST_SH@ = yes ] && [ -r /tmp/speedtest-cgi.log ]; then
    tail -n 45 /tmp/speedtest-cgi.log > "$t/tests" || :
fi
ucode "$compute" "$t" "${3:-history}" "${4:-0}" "$probe_dir" "${compute%/*}/alert-rules.json"
