# Track files created by this install. Refuse to overwrite foreign code.
created=''
modified=0
saved=0
committed=0
cleanup() {
    rc=$?
    trap - EXIT HUP INT TERM
    set +e
    if [ "$committed" = 0 ] && [ "$modified" = 1 ]; then
        echo 'Installation interrupted. Attempting to restore the previous state.' >&2
        if [ "$saved" = 1 ]; then
            if cmp -s "$t/next" "$cron"; then
                crontab -c /etc/crontabs "$t/before" || echo 'Inspect crontab -l' >&2
            else
                echo 'Concurrent cron change. Inspect crontab -l.' >&2
            fi
        fi
        while read -r id path modebits; do
            if [ "$mode" = install ]; then
                case " $created " in
                    *" $id "*) if cmp -s "$t/$id" "$path"; then rm -f "$path"; fi ;;
                esac
            elif [ -f "$t/old-$id" ] && [ ! -e "$path" ]; then
                cp "$t/old-$id" "$path" && chmod "$modebits" "$path"
            fi
        done < "$t/list"
        # Only move aside a collector this particular run created, never prior history.
        if [ -f "$d/.$marker" ] && ! grep -Fq "$job" "$cron"; then
            mv "$d" "/root/.$marker" && echo "Retained staged sample at /root/.$marker" >&2
        fi
        /etc/init.d/rpcd reload >/dev/null 2>&1
    fi
    if [ -n "$stage" ]; then rm -rf "$stage"; fi
    rm -rf "$t"
    exit "$rc"
}
marker="netdiag-staged-${t##*/}"
trap cleanup EXIT
if [ "$mode" = install ] && [ "$newcollector" = 1 ]; then
    stage=$(mktemp -d /root/.netdiag.XXXXXX)
    cp "$t/collect.sh" "$t/lookup.uc" "$t/compute.uc" "$t/state.json" "$t/status.json" "$stage/"
    chmod 700 "$stage/collect.sh"
    mkdir "$stage/history"
    cp "$t/history/"*.jsonl "$stage/history/"
    touch "$stage/.managed-v1" "$stage/.$marker"
    printf '%s\n' @ND_PROFILE@ > "$stage/.profile-sha256"
    [ ! -e "$d" ] || fail "Collector path changed"
    modified=1
    mv "$stage" "$d"
    stage=''
fi
modified=1
while read -r id path modebits; do
    if [ "$mode" = install ]; then
        if [ ! -e "$path" ]; then
            created="$created $id"
            cp "$t/$id" "$path"
            chmod "$modebits" "$path"
        fi
        cmp -s "$t/$id" "$path" || fail "Installed file mismatch at $path"
    elif [ -f "$path" ]; then
        cmp -s "$t/$id" "$path" || fail "File changed during uninstall"
        cp "$path" "$t/old-$id"
        rm "$path"
    fi
done < "$t/list"
if [ "$mode" = install ]; then
    echo 'Building the chart cache in RAM from retained history.'
    sh "$d/luci-refresh.sh"
    ucode "$t/check-charts.uc" "$cache"
fi
if ! cmp -s "$t/next" "$t/before"; then
    cmp -s "$t/before" "$cron" || fail "Another process edited the crontab"
    saved=1
    crontab -c /etc/crontabs "$t/next" || fail "crontab rejected update"
    cmp -s "$t/next" "$cron" || fail "Crontab changed during verification"
fi
# LuCI rebuilds the menu on the next request. HUP refreshes session permissions.
rm -f /tmp/luci-indexcache.*.json
/etc/init.d/rpcd reload || fail "rpcd reload failed"
ok=0
for i in 1 2 3 4 5 6 7 8; do
    if ubus -t 3 list file 2>/dev/null | grep -qx file; then ok=1; break; fi
    sleep 1
done
[ "$ok" = 1 ] || fail "rpcd file object has not come back"
committed=1
if [ "$mode" = install ]; then
    if [ "$newcollector" = 1 ]; then rm -f "$d/.$marker"; fi
    echo 'PASS: LuCI files, chart data, cron and rpcd verified. Sign in again if needed.'
else
    if [ -d "$cache" ] && [ ! -L "$cache" ]; then
        for f in day week month index; do rm -f "$cache/$f.json"; done
        rmdir "$cache" 2>/dev/null || :
    fi
    echo 'Removed the LuCI extension and chart job. Collector and history retained.'
fi
