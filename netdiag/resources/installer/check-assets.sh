while read -r id path modebits; do
    [ ! -L "$path" ] || fail "Unexpected symbolic link: $path"
    if [ -e "$path" ]; then
        [ -f "$path" ] && cmp -s "$t/$id" "$path" || fail "Existing file differs. Preserved $path"
    fi
done < "$t/list"
ucode "$t/check-json.uc" "$t/menu.json" "$t/acl.json" "$t/dashboard.json"
