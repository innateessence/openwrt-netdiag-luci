#!/bin/sh
# Offline network and clock commands for exercising the rendered collector.
set -eu
case "${0##*/}" in
    ip)
        printf 'default via 192.0.2.1 dev eth0\n'
        ;;
    sleep)
        read -r clock _ < uptime
        extra=0
        # Simulate one late wakeup. Subsequent slots should stay on schedule.
        if [ "$clock" = 100.00 ]; then extra=1; fi
        echo "$((${clock%.*} + $1 + extra)).00 0" > uptime
        ;;
    ping)
        echo "$*" >> ping.log
        while [ "$1" != -c ]; do shift; done
        echo "64 bytes from 192.0.2.1: seq=0 ttl=57 time=2.14 ms"
        echo "$2 packets transmitted, $2 packets received"
        ;;
    nslookup)
        read -r clock _ < uptime
        echo "$clock $*" >> dns.log
        echo 'Server: 127.0.0.1'
        echo 'Address: 127.0.0.1:53'
        echo 'Name: test'
        case "$1" in
            -type=A) echo 'Address: 192.0.2.1' ;;
            -type=AAAA) echo 'Address: 2001:db8::1' ;;
            *) exit 1 ;;
        esac
        ;;
    *) exit 1 ;;
esac
