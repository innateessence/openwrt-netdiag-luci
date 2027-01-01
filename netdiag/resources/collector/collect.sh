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
probe() {
    ping "-$2" -I "$3" -c 5 -w 7 -W 2 "$4" >"$t/$1" 2>&1 || :
}
dns() {
    # Measure a normal A query against the local resolver, including cache hits.
    # The clock is monotonic and has 10 ms resolution on Linux.
    read -r a _ < /proc/uptime
    rc=0
    nslookup -type=A "$2" 127.0.0.1 >"$t/$1.txt" 2>&1 || rc=$?
    read -r b _ < /proc/uptime
    printf '%s %s %s\n' "$rc" "$a" "$b" >"$t/$1"
}
if [ -n '@ND_AP_IP@' ]; then probe ap 4 @ND_BRIDGE@ @ND_AP_IP@ & fi
probe cf 4 @ND_WAN@ 1.1.1.1 &
probe google 4 @ND_WAN@ 8.8.8.8 &
if grep -q '^default .*dev @ND_WAN_PATTERN@ ' "$t/r6" || grep -q '^default .*dev @ND_WAN_PATTERN@$' "$t/r6"; then
    probe cf6 6 @ND_WAN@ 2606:4700:4700::1111 &
    probe google6 6 @ND_WAN@ 2001:4860:4860::8888 &
fi
dns openwrt openwrt.org &
dns google_dns google.com &
dns cloudflare cloudflare.com &
wait
# A failed echo probe alone cannot identify an ISP outage.
if ! grep -q 'bytes from' "$t/cf" "$t/google" && command -v uclient-fetch >/dev/null; then
    if uclient-fetch -4 -q -T 5 --no-proxy -O - https://www.gstatic.com/generate_204 >/dev/null 2>&1; then
        echo 1 >"$t/https"
    else
        echo 0 >"$t/https"
    fi
fi
test @ND_SPEEDTEST_SH@ = yes && test -f /tmp/speedtest.lock && : > "$t/busy"
if [ @ND_SPEEDTEST_SH@ = yes ] && [ -r /root/website/speedtest-results.csv ]; then
    tail -n 4 /root/website/speedtest-results.csv > "$t/csv"
fi
if [ @ND_SPEEDTEST_SH@ = yes ] && [ -r /tmp/speedtest-cgi.log ]; then
    tail -n 45 /tmp/speedtest-cgi.log > "$t/tests" || :
fi
ucode "$compute" "$t" "${3:-history}" "${4:-0}"
