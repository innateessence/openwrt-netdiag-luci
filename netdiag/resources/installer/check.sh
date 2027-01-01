[ -d /usr/share/luci/menu.d ] && [ -d /usr/share/rpcd/acl.d ] || fail "LuCI menu or ACL directory missing"
[ -e /www/luci-static/resources/fs.js ] && [ -d /www/luci-static/resources/view/status ] || fail "Install the standard LuCI status module first"
[ -f /usr/lib/rpcd/file.so ] && [ -x /etc/init.d/rpcd ] || fail "rpcd file module missing"
[ -f "$cron" ] && [ ! -L "$cron" ] || fail "No regular root crontab"
command -v sha256sum >/dev/null || fail "sha256sum missing"
command -v ucode >/dev/null || fail "ucode missing"
printf '%s\n' 'PASS: @ND_HOST@, LuCI and rpcd file module.'
