if [ -e "$d" ]; then
    [ -f "$d/.profile-sha256" ] && [ "$(cat "$d/.profile-sha256")" = @ND_PROFILE@ ] ||
        fail "Use the original installation configuration; existing collector was preserved"
fi
