cache=/tmp/netdiag-luci
graphjob='*/2 * * * * /root/netdiag/luci-refresh.sh # netdiag-charts'
[ ! -L "$d" ] && [ ! -L "$cache" ] || fail "Unexpected monitoring symlink"
if [ -e "$cache" ]; then
    ucode "$t/check-cache.uc" "$cache" || fail "Unexpected chart cache ownership"
fi
cp "$cron" "$t/before"
: > "$t/next"
hasjob=0
while IFS= read -r line || [ -n "$line" ]; do
    if [ "$line" = "$graphjob" ]; then continue; fi
    if [ "$line" = "$job" ]; then hasjob=1; fi
    case "$line" in *'/root/netdiag/luci-refresh.sh'*) fail "Unrecognized chart schedule. Left it untouched";; esac
    printf '%s\n' "$line" >> "$t/next"
done < "$t/before"
