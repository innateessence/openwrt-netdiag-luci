sh -n "$t/refresh.sh"
newcollector=0
mkdir "$t/preview" "$t/preview/input" "$t/preview/out"
if [ -e "$d" ]; then
    [ -f "$d/.managed-v1" ] && [ -s "$d/status.json" ] && [ -d "$d/history" ] &&
        [ -x "$d/collect.sh" ] || fail "Unrecognized existing /root/netdiag. No replacement attempted"
    [ "$hasjob" = 1 ] || fail "Collector schedule is missing or disabled. Re-enable the original collector first"
    [ -f "$d/.profile-sha256" ] && [ "$(cat "$d/.profile-sha256")" = @ND_PROFILE@ ] ||
        fail "Existing collector has another or unknown configuration; preserved unchanged"
    cmp -s "$d/collect.sh" "$t/collect.sh" && cmp -s "$d/compute.uc" "$t/compute.uc" &&
        cmp -s "$d/lookup.uc" "$t/lookup.uc" ||
        fail "Existing collector uses different probes. Back it up and migrate it before installing this dashboard."
    src=$d
    echo 'Found your existing collector. Preserving files and history.'
else
    [ "$hasjob" = 0 ] || fail "Collector cron entry exists with missing files"
    if grep -Fq '/root/netdiag/collect.sh' "$t/before"; then fail "Unrecognized collector schedule"; fi
    echo 'No collector yet. Testing the bundled collector in RAM.'
    mkdir "$t/history"
    chmod 700 "$t/collect.sh"
    sh -n "$t/collect.sh"
    sh "$t/collect.sh" "$t" "$t/preview-compute.uc" >/dev/null || fail "RAM sample failed"
    [ -s "$t/status.json" ] || fail "No data from sample"
    ucode "$t/check-sample.uc" "$t/status.json"
    set -- "$t/history/"*.jsonl
    [ -s "$1" ] || fail "Preview did not create a history sample"
    newcollector=1
    src=$t
    printf '%s\n' "$job" >> "$t/next"
fi
printf '%s\n' "$graphjob" >> "$t/next"
ucode "$t/preview-report.uc" "$src/status.json" "$t/preview/input"
ucode "$t/rollup.uc" "$t/preview/input/" "$t/preview/out/"
for f in day week month; do
    [ -s "$t/preview/out/$f.json" ] || fail "No preview for $f"
done
echo 'PASS: Report schema and all three chart summaries.'
