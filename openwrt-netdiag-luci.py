#!/usr/bin/env python3
"""Network Diagnostics for LuCI. Run on macOS or Linux.
Default --check validates files and runs a RAM-only test. --install creates
the collector if absent. --remove leaves the collector and all history intact.
The optional n8n workflow and keys are independent of this installer.
"""
import argparse
import hashlib
import ipaddress
import json
import re
from pathlib import Path
import subprocess
import sys

BASE = r"""
set -eu
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
fail() { echo "STOP: $*" >&2; exit 1; }
[ "$(cat /proc/sys/kernel/hostname)" = @ND_HOST@ ] || fail "Unexpected hostname"
[ "$(uname -m)" = @ND_ARCH@ ] || fail "Unexpected architecture"
d=/root/netdiag
job='* * * * * /root/netdiag/collect.sh # openwrt-netdiag'
cron=/etc/crontabs/root
"""
VERIFY = r"""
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
"""
TEMP = r"""
t=$(mktemp -d /tmp/nd-setup.XXXXXX)
stage=''
trap 'rm -rf "$t"; if [ -n "$stage" ]; then rm -rf "$stage"; fi' EXIT
trap 'exit 1' HUP INT TERM
"""
SAMPLE = r"""
mkdir "$t/history"
cat >"$t/collect.sh" <<'END_COLLECT'
#!/bin/sh
set -eu
umask 077
cd "${0%/*}"
exec 9>.lock
flock -n 9 || exit 0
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
if grep -q '^default .*dev @ND_WAN@ ' "$t/r6" || grep -q '^default .*dev @ND_WAN@$' "$t/r6"; then
    probe cf6 6 @ND_WAN@ 2606:4700:4700::1111 &
    probe google6 6 @ND_WAN@ 2001:4860:4860::8888 &
fi
dns dns1 example.com &
dns dns2 openwrt.org &
wait
# A failed echo probe alone cannot identify an ISP outage.
if ! grep -q 'bytes from' "$t/cf" "$t/google" && command -v uclient-fetch >/dev/null; then
    if uclient-fetch -4 -q -T 5 --no-proxy -O - https://example.com/ >/dev/null 2>&1; then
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
ucode ./compute.uc "$t"
END_COLLECT
cat >"$t/compute.uc" <<'END_COMPUTE'
// OpenWrt 25.12. Traffic probes are made by collect.sh. No raw replies are retained.
import * as fs from 'fs';
const tmp = ARGV[0] + '/';
function text(p) { return trim(fs.readfile(p) ?? ''); }
function num(s) {
    return match(s ?? '', /^-?[0-9]+([.][0-9]+)?$/) ? +s : null;
}
function value(p) { return num(text(p)); }
function round(n) { return +sprintf('%.2f', n); }
function write(path, data, append) {
    let f = fs.open(append ? path : path + '.tmp', append ? 'a' : 'w');
    assert(f, 'Cannot open ' + path);
    let n = f.write(data);
    assert(f.close() && n == length(data), 'Cannot write ' + path);
    if (!append) assert(fs.rename(path + '.tmp', path), 'Cannot replace ' + path);
}
function date(t) {
    let d = gmtime(t);
    return sprintf('%04d-%02d-%02d', d.year, d.mon, d.mday);
}
let now = time(), day = date(now);
let prev = fs.access('state.json') ? json(text('state.json')) : {};
let boot = text('/proc/sys/kernel/random/boot_id');
let fresh = boot && prev.boot == boot && now - prev.ts >= 30 && now - prev.ts <= 150;
let events = prev.events ?? [], seq = prev.seq ?? 0, active = prev.active ?? {};
let streaks = {}, changes = [], alerts = [];
function event(key, action, msg, started) {
    let e = { seq: ++seq, ts: now, key, action, message: msg, since: started };
    push(events, e);
    push(alerts, e);
    if (length(events) > 40) shift(events);
}
function watch(key, bad, msg, limit, good) {
    let n = fresh ? (prev.streaks?.[key] ?? 0) : 0;
    if (bad == null) { streaks[key] = 0; return; }
    n = bad ? min(1000, max(n,0)+1) : max(-1000,min(n,0)-1);
    streaks[key] = n;
    if (n >= limit && !active[key]) {
        active[key] = { since: now, message: msg };
        event(key, 'open', msg, now);
    } else if (n <= -(good ?? 2) && active[key]) {
        event(key, 'recovered', active[key].message, active[key].since);
        delete active[key];
    }
}
function ping(name) {
    let data = text(tmp+name), sum=0.0, diffs=0.0, last=null, samples=0;
    let summary=match(data,/([0-9]+) packets transmitted, ([0-9]+) (packets )?received/);
    for (let line in split(data,'\n')) {
        let m = match(line, /time[=<]([0-9.]+) ms/);
        if (!m || index(line, 'DUP') >= 0) continue;
        let rtt=+m[1];
        if (last != null) diffs += max(rtt-last,last-rtt);
        sum+=rtt;
        last=rtt;
        samples++;
    }
    let sent=summary ? +summary[1] : 0, received=summary ? +summary[2] : samples;
    return {sent, received, loss_pct: sent ? round(100.0*(sent-received)/sent) : null,
            avg_ms: samples ? round(sum/samples) : null,
            jitter_ms: samples>1 ? round(diffs/(samples-1)) : null};
}
function dns(name) {
    let p = split(text(tmp+name),' ');
    let found=false, seen=false;
    for (let line in split(text(tmp+name+'.txt'),'\n')) {
        if (match(line,/^Name[ \t]*:/)) seen=true;
        if (seen && match(line,/^Address([ 0-9]*)?:[ \t]*[0-9]+[.]/)) found=true;
    }
    return {ok: !!(p[0]=='0' && found), elapsed_ms: length(p)==3 ? round((+p[2] - +p[1])*1000) : null};
}
function route(name) {
    for (let line in split(text(tmp+name),'\n'))
        if (match(line,/^default .*dev @ND_WAN@( |$)/)) return true;
    return false;
}
let route4=route('r4'), route6=route('r6');
let probes={ap:ping('ap'), cf:ping('cf'), google:ping('google')};
if (route6) { probes.cf6=ping('cf6'); probes.google6=ping('google6'); }
let dnsA=dns('dns1'), dnsB=dns('dns2');
let busy=fs.access(tmp+'busy');
let ports={}, totals={};
let errors=['rx_errors','tx_errors','rx_crc_errors','rx_dropped','tx_dropped','rx_missed_errors'];
for (let label in @ND_PORTS@) {
    let base='/sys/class/net/'+label+'/', up=value(base+'carrier');
    let speed=up==1 ? value(base+'speed') : null;
    let link={up:up==1, mbps:speed>0 ? speed : null, duplex:up==1 ? text(base+'duplex') : null, delta:{}};
    let old=prev.ports?.[label], total={};
    for (let k in [...errors,'carrier_changes','rx_bytes','tx_bytes']) {
        let v=value(base+(k=='carrier_changes' ? k : 'statistics/'+k));
        let before=prev.totals?.[label]?.[k];
        total[k]=v;
        link.delta[k]=fresh && v!=null && before!=null && v>=before ? v-before : null;
    }
    for (let side in ['rx','tx']) {
        let bytes=link.delta[side+'_bytes'];
        link[side+'_mbps']=bytes!=null ? round(bytes/125000.0/(now-prev.ts)) : null;
        delete link.delta[side+'_bytes'];
    }
    if (old && (old.up!=link.up || old.mbps!=link.mbps || old.duplex!=link.duplex))
        push(changes, label+' '+(old.mbps ?? 'down')+' -> '+(link.mbps ?? 'down'));
    let d=link.delta;
    let bad=max(d.rx_errors ?? 0,d.rx_crc_errors ?? 0,d.rx_missed_errors ?? 0)+(d.tx_errors ?? 0);
    let drops=(d.rx_dropped ?? 0)+(d.tx_dropped ?? 0);
    watch(label+'_errors',fresh ? bad>=3 : null,label+' errors increasing (RX '+d.rx_errors+', CRC '+d.rx_crc_errors+', TX '+d.tx_errors+', missed '+d.rx_missed_errors+')',2,3);
    watch(label+'_drops',fresh ? drops>=100 : null,label+' dropping packets ('+drops+' in last interval)',3,3);
    watch(label+'_flaps',fresh ? d.carrier_changes>=4 : null,label+' repeated carrier changes ('+d.carrier_changes+')',1,3);
    ports[label]=link;
    totals[label]=total;
}
for (let key in ['@ND_WAN@','@ND_LAN@']) {
    let p=ports[key], rate=key=='@ND_WAN@' ? @ND_WAN_RATE@ : @ND_LAN_RATE@;
    let role=key=='@ND_WAN@' ? 'WAN' : 'LAN uplink';
    watch(key+'_link', !p.up || ((rate>0 && p.mbps!=rate) || p.duplex!='full'),
          role+' '+key+' expected '+(rate>0 ? rate+' Mbps' : 'a link')+' full duplex, observed '+(p.up ? (p.mbps ?? 'unknown')+' '+p.duplex : 'down'),2);
}
let a=probes.cf, b=probes.google, any4=a.received+b.received>0;
let any6=(probes.cf6?.received ?? 0)+(probes.google6?.received ?? 0)>0;
let v6seen=!!(prev.v6seen || any6);
let testable=ports['@ND_WAN@'].up && route4;
let https=value(tmp+'https');
let noPing=https==1 ? 'Both IPv4 ping targets failed but HTTPS worked. Check ICMP filtering.' :
           (https==0 ? 'Both WAN IPv4 ping targets and a fallback HTTPS request failed.' :
                       'Neither WAN IPv4 ping target replied.');
watch('wan_route', ports['@ND_WAN@'].up ? !route4 : null, 'No IPv4 default route on @ND_WAN@',2);
watch('wan_v4', testable ? !any4 : null,noPing,2);
watch('wan_v6', v6seen && testable && any4 ? !any6 : null, 'IPv6 previously worked. Check route and both IPv6 probe targets.',5);
watch('ap', @ND_AP_ENABLED@ && ports['@ND_LAN@'].up ? !probes.ap.received : null, 'Access point management address unreachable over @ND_BRIDGE@',3);
let both=testable && any4 && !busy;
watch('loss',both ? (a.loss_pct>=20 && b.loss_pct>=20) : null,'Both IPv4 targets losing at least 20% of probes',3);
watch('latency',both ? (a.avg_ms>50 && b.avg_ms>50) : null,'Both IPv4 targets averaging over 50 ms',3);
watch('jitter',both ? (a.jitter_ms>20 && b.jitter_ms>20) : null,'Both IPv4 targets have over 20 ms jitter',3);
watch('dns',any4 ? !dnsA.ok && !dnsB.ok : null, 'Both local DNS checks failed while IPv4 ping works',3);
watch('slow_dns',any4 && dnsA.ok && dnsB.ok ? dnsA.elapsed_ms>=500 && dnsB.elapsed_ms>=500 : null,'Both local DNS checks taking at least 500 ms',3);
let cpu=null, nvme=null;
function celsius(f) {
    let n=value(f);
    return n!=null && n>0 && n<160000 ? round(n/1000.0) : null;
}
for (let hw in fs.glob('/sys/class/hwmon/hwmon*')) {
    let name=text(hw+'/name');
    if (name=='coretemp') {
        for (let f in fs.glob(hw+'/temp*_label'))
            if (match(text(f),/^Package id/)) cpu=celsius(replace(f,'_label','_input'));
    }
    if (name=='nvme' && (!'@ND_NVME@' || index(fs.realpath(hw) ?? '', '/@ND_NVME@/')>=0))
        nvme=celsius(hw+'/temp1_input');
}
if (cpu==null)
    for (let zone in fs.glob('/sys/class/thermal/thermal_zone*'))
        if (text(zone+'/type')=='x86_pkg_temp') cpu=celsius(zone+'/temp');
let ct=value('/proc/sys/net/netfilter/nf_conntrack_count');
let cap=value('/proc/sys/net/netfilter/nf_conntrack_max');
let ct_pct=cap && ct!=null ? round(100.0*ct/cap) : null;
let disk=fs.statvfs('/root');
let free=disk ? int(disk.freesize/1048576) : null;
let mem=match(text('/proc/meminfo'),/MemAvailable:[ \t]*([0-9]+)/);
let available=mem ? int(+mem[1]/1024) : null;
let ticks=split(split(text('/proc/stat'),'\n')[0],/[ \t]+/);
let running=null, cpu_pct=null;
if (ticks[0]=='cpu' && length(ticks)>=9) {
    let total=0;
    for (let i=1;i<=8;i++) total+=+ticks[i];
    running={total,idle:+ticks[4]+ +ticks[5]};
    if (fresh && prev.running && total>prev.running.total && running.idle>=prev.running.idle)
        cpu_pct=round(max(0,100.0-100.0*(running.idle-prev.running.idle)/(total-prev.running.total)));
}
let sys={cpu_busy_pct:cpu_pct,cpu_c:cpu,nvme_c:nvme,ram_available_mib:available,disk_free_mib:free,conntrack:ct,conntrack_max:cap,conntrack_pct:ct_pct};
watch('cpu_load',cpu_pct==null ? null : cpu_pct>=90,'CPU busy at least 90% across all cores',5);
watch('cpu',cpu==null ? null : cpu>=90,'CPU package at or above 90 C',5);
watch('nvme',nvme==null ? null : nvme>=75,'NVMe at or above 75 C',5);
watch('conntrack',ct_pct==null ? null : ct_pct>=80,'Connection tracking at or above 80%',3);
watch('memory',available==null ? null : available<256,'Under 256 MiB RAM available',5);
watch('disk',free==null ? null : free<@ND_MIN_DISK_MIB@,'Low free space on root storage',3);
// Correlate a CSV row only with a raw result matching both time and speeds.
// Never store server names, addresses, device identifiers, result URLs or raw JSON.
function stamp(s) {
    let m=match(s,/^([0-9]{4})-([0-9]{2})-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2})$/);
    return m ? timegm({year:+m[1],mon:+m[2],mday:+m[3],hour:+m[4],min:+m[5],sec:+m[6]}) : null;
}
let speed=prev.speed, speedNew=false;
let lastSuccess=prev.lastSuccess ?? now;
for (let line in reverse(split(text(tmp+'csv'),'\n'))) {
    let row=split(line,',');
    if (length(row)!=8 || !stamp(row[0])) continue;
    if (speed?.local_time == row[0] && speed?.download_mbps==num(row[5]) && speed?.upload_mbps==num(row[6])) break;
    if (busy) break;
    if (num(row[5])==null || num(row[6])==null) continue;
    speed={local_time:row[0], ok:+row[5]>0 && +row[6]>0, idle_ms:num(row[2]), jitter_ms:num(row[3]),
           loss_pct:num(row[4]), download_mbps:+row[5], upload_mbps:+row[6], down_added_ms:null, up_added_ms:null};
    speedNew=true;
    if (speed.ok) {
        lastSuccess=now;
        for (let log in reverse(split(text(tmp+'tests'),'\n'))) {
            let i=index(log,' raw={');
            if (i<0) continue;
            let at=stamp(substr(log,0,19)), lag=stamp(row[0])-at;
            if (!at || lag< -1 || lag>3) continue;
            let j;
            try { j=json(substr(log,i+5)); } catch (err) { continue; }
            if (j?.type!='result' || j?.ping?.latency==null || !j?.download?.bandwidth || !j?.upload?.bandwidth) continue;
            let dd=j.download.bandwidth/125000.0-speed.download_mbps;
            let du=j.upload.bandwidth/125000.0-speed.upload_mbps;
            if (max(dd,-dd,du,-du)>0.02) continue;
            if (j.download.latency?.iqm!=null) speed.down_added_ms=round(j.download.latency.iqm-j.ping.latency);
            if (j.upload.latency?.iqm!=null) speed.up_added_ms=round(j.upload.latency.iqm-j.ping.latency);
            break;
        }
    }
    break;
}
if (lastSuccess>now) lastSuccess=now;
watch('speedtest',@ND_SPEEDTEST@ ? now-lastSuccess>=27*3600 : null,'No new successful daily speed test recorded in 27 hours',2);
let sample={ts:now, route4, route6, https_fallback:https, speedtest_running:!!busy, ports, changes, probes, dns:{example:dnsA,openwrt:dnsB}, system:sys};
if (speedNew) sample.speedtest=speed;
if (length(alerts)) sample.events=alerts;
let report={schema:1,host:'@ND_HOST@',ts:now,seq,active,events,latest_speedtest:speed,sample};
let state={ts:now,boot,running,totals,ports,seq,events,active,streaks,v6seen,speed,lastSuccess,day};
if (prev.day!=day) {
    for (let f in fs.lsdir('history')) {
        if (match(f,/^[0-9]{4}-[0-9]{2}-[0-9]{2}[.]jsonl$/) && substr(f,0,10)<date(now-29*86400))
            fs.unlink('history/'+f);
    }
}
write('history/'+day+'.jsonl', sprintf('%J\n',sample), true);
write('state.json', sprintf('%J\n',state), false);
write('status.json', sprintf('%J\n',report), false);
for (let e in alerts) printf('netdiag %s %s %s\n',e.action,e.key,e.message);
END_COMPUTE
chmod 700 "$t/collect.sh"
sh -n "$t/collect.sh"
sh "$t/collect.sh" >/dev/null || fail "RAM sample failed"
[ -s "$t/status.json" ] || fail "No data from sample"
ucode -e '
import * as fs from "fs";
let r=json(fs.readfile(ARGV[0])), s=r.sample;
assert(r.schema==1 && r.host=="@ND_HOST@" && length(s.ports)==length(@ND_PORTS@) && s.dns.example.elapsed_ms!=null, "Incomplete sample");
assert(s.system.disk_free_mib!=null, "No storage reading");
assert(s.probes.ap.sent || s.probes.cf.sent || s.probes.google.sent, "No ICMP probes sent. Check ping and interface binding.");
' "$t/status.json"
"""
ASSETS = {
    "view": ("/www/luci-static/resources/view/status/netdiag.js", "644", r"""'use strict';
'require view';
'require fs';
'require poll';

const CSS = "#nd {\n --paper:var(--background-color-high,#fff);--ink:var(--text-color-highest,#16263c);\n --muted:#596c80;--line:#dce3ea;--soft:#f5f8fb;--blue:#1b65dc;--teal:#008673;--violet:#815bcd;\n --green:#087557;--healthy:#e8f8ef;--amber:#99560e;--warning:#fff4de;--red:#b2393f;\n color:var(--ink);font:14px/1.48 -apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif;\n font-variant-numeric:tabular-nums;letter-spacing:0; text-align:left;\n margin:6px auto 32px;max-width:1320px;min-width:0;\n}\n#nd.nd-dark{--paper:#1f2936;--ink:#f0f5fd;--muted:#afbed1;--line:#39475a;--soft:#263447;--blue:#79b2ff;--teal:#52d5b9;--violet:#b89bff;--green:#73dcb1;--healthy:#153f34;--amber:#ffce87;--warning:#4f3921;--red:#ff938f}\n#nd *,#nd *:before,#nd *:after{box-sizing:border-box}\n#nd .rowx,#nd .spread,#nd .tag,#nd button,#nd .headrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap}\n#nd .spread,#nd .headrow{justify-content:space-between}\n#nd .headrow{margin-bottom:18px;gap:12px}\n#nd .textmuted,#nd .caption,#nd .meta{color:var(--muted);font-size:12px}\n#nd .meta{display:flex;align-items:center;gap:7px;margin-top:4px}\n#nd .panel{border-radius:12px;background:var(--paper);border:1px solid var(--line);min-width:0;box-shadow:0 2px 3px #142e4c05}\n#nd .section{margin-top:16px}\n#nd .inset{padding:18px 20px}\n#nd .head{font-size:24px;font-weight:680;line-height:1.24;letter-spacing:-.65px}\n#nd .title{font-size:16px;font-weight:650;line-height:1.4;letter-spacing:-.26px}\n#nd .labelx{font-weight:550;font-size:13px}\n#nd .tag{border-radius:20px;font-size:12px;font-weight:600;line-height:1.3;padding:4px 10px;gap:6px;white-space:nowrap;display:inline-flex;color:var(--muted);background:var(--soft)}\n#nd .tag.ok{color:var(--green);background:var(--healthy)}\n#nd .tag.warn{color:var(--amber);background:var(--warning)}\n#nd .dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}\n#nd .iconx{width:17px;height:17px;display:block;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}\n#nd .tileicon{color:var(--blue);background:color-mix(in srgb,var(--blue) 9%,var(--paper));padding:7px;border-radius:8px;display:inline-flex}\n#nd .tileicon.alt{color:var(--teal);background:color-mix(in srgb,var(--teal) 10%,var(--paper))}\n#nd button{font:inherit;font-size:13px;font-weight:550;color:var(--muted);appearance:none;box-shadow:none;text-shadow:none;min-height:0;min-width:0;border:1px solid transparent;line-height:1.45;border-radius:7px;padding:5px 10px;cursor:pointer;white-space:nowrap;background:transparent;margin:0;text-transform:none;transition:color .15s,background .15s}\n#nd button:focus-visible,#nd .plot:focus-visible{outline:2px solid var(--blue);outline-offset:3px}\n#nd button:disabled{opacity:.55;cursor:wait}\n#nd button:hover{background:var(--soft);color:var(--ink)}\n#nd .refresh{border:1px solid var(--line);color:var(--ink);padding:7px 12px;background:var(--paper)}\n#nd .tag + .title{margin-left:6px}\n#nd .tiles{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}\n#nd .tile{padding:14px 16px 15px}\n#nd .metric{font-weight:660;font-size:29px;line-height:1.25;letter-spacing:-1px;margin:12px 0 4px}\n#nd .metric .unitx{font-size:15px;font-weight:500;letter-spacing:0;color:var(--muted);margin-left:5px}\n#nd .good{color:var(--green)}#nd .bad{color:var(--red)}#nd .faded{color:var(--muted)}\n#nd .segments{display:flex;gap:2px;align-items:center;background:var(--soft);border-radius:8px;padding:3px}\n#nd .segments button[aria-pressed=true]{background:var(--paper);box-shadow:0 1px 4px #182b4921;color:var(--ink);border-color:var(--line)}\n#nd .tabsx{display:flex;flex-wrap:wrap;gap:4px 17px;border-bottom:1px solid var(--line);margin:12px 0 15px}\n#nd .tabsx button{padding:8px 0 9px;border:0;border-radius:0;border-bottom:2px solid transparent;margin-bottom:-1px;font-size:13px}\n#nd .tabsx button:hover{background:transparent;color:var(--blue)}\n#nd .tabsx button[aria-pressed=true]{color:var(--blue);border-color:currentColor;font-weight:650}\n#nd .legend{display:flex;gap:6px 18px;flex-wrap:wrap;align-items:center}\n#nd .legend button{padding:3px 0;gap:6px;color:var(--ink);font-size:12px;border:0}\n#nd .legend button[aria-pressed=false]{opacity:.5;text-decoration:line-through}\n#nd .plot{position:relative;min-width:0;touch-action:pan-y;outline:none;cursor:crosshair;margin:10px 0 12px;min-height:190px}\n#nd .plot svg{width:100%;height:208px;display:block;overflow:visible}\n#nd .plot svg text{fill:var(--muted);font:11px -apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif}\n#nd .tip{pointer-events:none;position:absolute;z-index:3;padding:10px 12px;background:#172538;color:#fff;font-size:12px;box-shadow:0 4px 12px #0002;border-radius:8px;min-width:155px;max-width:245px;top:5px}\n#nd .tip .caption{color:#c8d5e9;margin-bottom:5px}\n#nd .tip .spread{gap:14px;margin-top:3px}\n#nd .empty{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;min-height:146px;gap:8px;color:var(--muted);padding:20px}\n#nd .cols{display:grid;grid-template-columns:1fr 1fr;gap:16px}\n#nd .pair{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin:18px 0 12px}\n#nd .pair .metric{margin:3px 0;font-size:24px}\n#nd .pair .unitx{font-size:13px}\n#nd .pair>div+div{border-left:1px solid var(--line);padding-left:18px}\n#nd .listx{display:flex;flex-direction:column;gap:10px;margin-top:14px}\n#nd .listx .spread{font-size:13px}\n#nd .bar{width:100%;border-radius:5px;height:5px;background:var(--soft);overflow:hidden;margin-top:5px}\n#nd .bar span{display:block;background:var(--blue);height:100%;border-radius:inherit}\n#nd .tblwrap{overflow-x:auto;border-radius:0 0 12px 12px}\n#nd table{display:table;width:100%;border-spacing:0;border-collapse:collapse;box-shadow:none;border:0;border-radius:0;background:transparent;color:inherit;font:inherit;margin:0;white-space:nowrap;table-layout:auto}\n#nd table tr{display:table-row;background:none;border:none}\n#nd table td,#nd table th{display:table-cell;text-align:right;padding:10px 13px;line-height:1.45;vertical-align:middle;border:0;border-top:1px solid var(--line);background:transparent;color:inherit;font-size:13px;word-break:normal}\n#nd table th{font-size:12px;font-weight:550;background:var(--soft);color:var(--muted)}\n#nd table td:first-child,#nd table th:first-child{padding-left:20px;text-align:left}\n#nd table td:last-child,#nd table th:last-child{padding-right:20px}\n#nd table td::before{display:none}\n#nd table tbody tr:hover td{background:var(--soft)}\n#nd .event{padding:12px 20px;display:flex;align-items:baseline;gap:12px;border-top:1px solid var(--line);font-size:13px}\n#nd .event .msg{flex:1;overflow-wrap:anywhere}\n#nd .notice{padding:12px 15px;border-radius:9px;background:var(--warning);color:var(--amber);font-size:13px;margin:12px 0;overflow-wrap:anywhere}\n#nd .notice .labelx{margin-bottom:3px}\n#nd .vsep{margin:0 3px}\n#nd .foot{padding-top:12px;border-top:1px solid var(--line);margin-top:10px}\n#nd .nosep{margin-top:0}\n#nd .caption strong{font-weight:600;color:var(--ink)}\n@media(max-width:940px){#nd .tile{padding:12px}#nd .tiles{gap:8px}#nd .tile .caption{font-size:11px}#nd .inset{padding:15px}#nd .cols{gap:12px}}\n@media(max-width:760px){#nd .tiles{grid-template-columns:1fr 1fr}#nd .cols{grid-template-columns:1fr}#nd .metric{font-size:25px;margin:7px 0 4px}#nd .tabsx{gap:1px 14px}#nd .head{font-size:21px}#nd .event{display:grid;grid-template-columns:auto auto;padding:12px 14px;gap:5px;justify-content:space-between}#nd .event .msg{grid-column:1/-1;grid-row:2}#nd .event .caption{text-align:right}#nd .tag{font-size:11px}#nd .tileicon{padding:5px}}\n@media(max-width:510px){#nd .headrow{gap:9px}#nd .headrow .stamp{order:3;display:none}#nd .tile .labelx{font-size:12px}#nd .tile .rowx{gap:5px}#nd .tile{padding:10px}#nd .inset{padding:13px}#nd .tile .caption{line-height:1.35}#nd .refresh{font-size:0;gap:0;padding:8px}#nd .headrow .tag{padding:4px 6px}#nd .pair .metric{font-size:21px}#nd .plot svg{height:190px}#nd .legend{gap:4px 10px}#nd .segments button{padding:5px 8px}#nd .metric .unitx{font-size:13px}#nd .segments{padding:2px}#nd .tabsx button{font-size:12px}#nd .title{font-size:15px}#nd .section{margin-top:12px}}\n#nd table td:first-child .rowx{flex-wrap:nowrap}\n#nd .event .tag{justify-self:start}\n@media(max-width:510px){#nd .refresh .btntext{display:none}#nd .headrow{flex-wrap:nowrap}#nd .headrow .head{font-size:20px}#nd .tabsx button{font-size:13px!important}}\n";
const statusFile='/root/netdiag/status.json';
const periods={day:'24h',week:'7d',month:'30d'};
const files={day:'/tmp/netdiag-luci/day.json',week:'/tmp/netdiag-luci/week.json',month:'/tmp/netdiag-luci/month.json'};
const charts={
  Latency:['ms',4,'Cloudflare','Google','AP'],
  Jitter:['ms',7,'Cloudflare','Google','AP'],
  Loss:['%',10,'Cloudflare','Google','AP'],
  DNS:['ms',13,'example.com','openwrt.org'],
  Traffic:['Mbps',15,'WAN download','WAN upload'],
  Temperature:['°C',17,'CPU','NVMe'],
  Utilization:['%',19,'CPU','Conntrack'],
  IPv6:['ms',21,'Cloudflare','Google']
};
const icons={
 net:'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0M3 12h18M12 3c-5 4-5 14 0 18 5-4 5-14 0-18',
 wifi:'M2 8a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 20h.01',
 pulse:'M2 12h5l3-9 4 18 3-9h5',
 loss:'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14l6 6m0-6-6 6',
 refresh:'M21 4v6h-6M3 20v-6h6M4 9a8.6 8.6 0 0 1 15-3l2 4M3 14l2 4a8.6 8.6 0 0 0 15-3',
 down:'M12 3v17m-7-7 7 7 7-7', up:'M12 21V4m-7 7 7-7 7 7'
};
const colors=['var(--blue)','var(--teal)','var(--violet)'];
function el(tag,cls,...parts) {
 const n=document.createElement(tag);
 if(cls) n.className=cls;
 for(const child of parts.flat()) if(child!=null) n.append(child);
 return n;
}
function svg(tag,attrs,text) {
 const n=document.createElementNS('http://www.w3.org/2000/svg',tag);
 for(const key in attrs)n.setAttribute(key,attrs[key]);
 if(text!=null)n.textContent=text;
 return n;
}
function ico(name) {
 const v=svg('svg',{viewBox:'0 0 24 24','aria-hidden':true,'class':'iconx'});
 v.append(svg('path',{d:icons[name]}));return v;
}
function dot(color) {
 const d=el('span','dot'); if(color)d.style.background=color;
 return d;
}
const div=(cls,...p)=>el('div',cls,...p);
const sp=(cls,...p)=>el('span',cls,...p);
const cap=(...p)=>div('caption',...p);
const title=t=>div('title',t);
const tag=(s,c)=>sp('tag '+c,dot(),s);
const row=(a,b)=>div('spread',a,b);
const val=(x,d=1,u='')=>Number.isFinite(x)?x.toLocaleString('en-US',{maximumFractionDigits:d})+u:'—';
const ms=x=>val(x,2,' ms');
const pct=x=>val(x,1,'%');
const stamp=(ts,detail=false)=>new Date(ts*1000).toLocaleString('en-US',detail?
 {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}:{hour:'numeric',minute:'2-digit',second:'2-digit'});
const ago=s=>s<60?'under 1 min':s<3600?Math.floor(s/60)+' min':s<86400?Math.floor(s/3600)+'h '+Math.floor(s%3600/60)+'m':Math.floor(s/86400)+'d '+Math.floor(s%86400/3600)+'h';
function button(cls,label,on,selected) {
 const b=el('button',cls,label);b.type='button';b.addEventListener('click',on);
 if(selected!=null)b.setAttribute('aria-pressed',String(selected));
 return b;
}
function metric(x,unit) {return div('metric',x,unit?sp('unitx',unit):null);}
function tile(name,key,v,unit,sub,alt=false) {
 return div('panel tile',div('rowx',sp('tileicon'+(alt?' alt':''),ico(key)),sp('labelx',name)),metric(v,unit),cap(sub));
}
function portTile(p,name,key,expected,port) {
 const rate=p.up?p.mbps:null, good=p.up && (expected===0||rate===expected) && p.duplex==='full';
 return tile(name,key,!p.up?'Down':rate==null?'Unknown':val(rate>=1000?rate/1000:rate,2),rate?(rate>=1000?'Gbps':'Mbps'):'',
  sp(good?'good':'bad',port+' · '+(good?'Full duplex':p.up?'Check speed / duplex':'No carrier')),key==='wifi');
}
function table(labels,rows) {
 const head=el('thead','',el('tr','',labels.map(x=>el('th','',x))));
 return div('tblwrap',el('table','',head,el('tbody','',rows.map(r=>el('tr','',r.map(x=>el('td','',x)))))));
}
function panel(name,aside,...body) {
 return div('panel section',div('inset',row(title(name),cap(aside))),...body);
}
function portList(ports) {
 const names={['@ND_LAN@']:'LAN uplink',['@ND_WAN@']:'WAN'};
 const rows=@ND_PORTS@.filter(k=>ports[k]).map(k=>{
  const p=ports[k],d=p.delta||{},rate=p.mbps;
  const expected=k==='@ND_WAN@'?@ND_WAN_RATE@:k==='@ND_LAN@'?@ND_LAN_RATE@:0;
  const warn=(names[k]&&!p.up)||(p.up&&(p.duplex!=='full'||(expected>0&&rate!==expected)));
  const count=n=>sp(n>0?'bad':'',val(n,0));
  return [sp('rowx',dot(warn?'var(--amber)':p.up?'var(--green)':'var(--line)'),el('strong','',k),sp('caption',names[k]||'')),
    sp(warn?'bad':!p.up?'faded':'',p.up?(rate>=1000?val(rate/1000,2,' Gbps'):val(rate,0,' Mbps')):'Down'),
    p.up?val(p.rx_mbps,2):'—',p.up?val(p.tx_mbps,2):'—',count(d.rx_crc_errors),
    sp('',count(d.rx_errors),' / ',count(d.tx_errors)),sp('',count(d.rx_dropped),' / ',count(d.tx_dropped)),count(d.carrier_changes)];
 });
 return panel('Ethernet ports','Rates and counter changes since the previous sample',
 table(['Interface','Link','RX Mbps','TX Mbps','CRC','Errors RX / TX','Drops RX / TX','Carrier Δ'],rows));
}
function probes(s) {
 const names={cf:'Cloudflare · IPv4',google:'Google · IPv4',ap:'AP · LAN',cf6:'Cloudflare · IPv6',google6:'Google · IPv6'};
 let rows=Object.entries(names).filter(([k])=>s.probes[k]&&(k!=='ap'||@ND_AP_ENABLED@)).map(([k,name])=>{
  const p=s.probes[k];
  return [sp('rowx',dot(!p.received?'var(--red)':p.loss_pct?'var(--amber)':'var(--green)'),name),p.received+' / '+p.sent,ms(p.avg_ms),ms(p.jitter_ms),pct(p.loss_pct)];
 });
 const dns=Object.entries(s.dns).map(([k,v])=>sp(v.ok?'':'bad',(k==='example'?'example.com':'openwrt.org')+' · '+(v.ok?ms(v.elapsed_ms):'Failed')));
 let note=s.https_fallback==null?null:cap('IPv4 HTTPS fallback '+(s.https_fallback?'succeeded':'failed'));
 return panel('Reachability','IPv4 route '+(s.route4?'present':'missing')+'  /  IPv6 route '+(s.route6?'present':'missing'),
   table(['Target','Replies','Mean latency','Jitter','Loss'],rows),div('inset',div('rowx',sp('labelx','Local DNS'),...dns),note));
}
function gauge(label,num,desc) {
 const bar=div('bar'), fill=sp('');
 fill.style.width=Math.max(0,Math.min(num||0,100))+'%';
 fill.style.background=num>=80?'var(--amber)':'var(--blue)';
 bar.append(fill);
 return div('',row(label,el('strong','',desc)),num==null?null:bar);
}
function systemPanel(s) {
 const chips=div('rowx',sp('caption','CPU '+val(s.cpu_c,1,' °C')),sp('caption','NVMe '+val(s.nvme_c,1,' °C')));
 const ct=s.conntrack!=null&&s.conntrack_max?val(s.conntrack,0)+' / '+val(s.conntrack_max,0)+' · '+pct(s.conntrack_pct):'—';
 const gib=n=>n==null?'—':val(n/1024,1,' GiB');
 return div('panel inset',row(title('Router health'),chips),div('listx',
  gauge('CPU busy',s.cpu_busy_pct,pct(s.cpu_busy_pct)),gauge('Conntrack',s.conntrack_pct,ct),
  row('Available RAM',el('strong','',gib(s.ram_available_mib))),row('Free root storage',el('strong','',gib(s.disk_free_mib)))));
}
function speedPanel(t,busy) {
 const box=div('panel inset',row(title('Speed test'),cap(busy?'Running':t?.local_time||'')));
 if(!t?.ok){box.append(div('empty',t?'Last speed test failed':'Waiting for the first speed test'));return box;}
 function half(name,key,v,cls) {
  return div('',sp('rowx '+cls,ico(key),sp('labelx',name)),metric(val(v,1),'Mbps'));
 }
 const delta=n=>n==null?'—':(n>0?'+':'')+ms(n);
 box.append(div('pair',half('Download','down',t.download_mbps,'good'),half('Upload','up',t.upload_mbps,'faded')),
   div('listx foot',row('Idle latency',el('strong','',ms(t.idle_ms))),row('Added latency ↓ / ↑',el('strong','',delta(t.down_added_ms)+' / '+delta(t.up_added_ms)))));
 return box;
}
function events(r) {
 const log=[...r.events].reverse();
 return panel('Incident history','Last '+log.length+' transitions',
  ...(log.length?log.map(e=>div('event',tag(e.action==='open'?'Opened':'Recovered',e.action==='open'?'warn':'ok'),
   sp('msg',e.message+(e.action==='recovered'?' · '+ago(e.ts-e.since):'')),sp('caption',stamp(e.ts,true)))):[div('event faded','No incidents recorded.')]));
}
function ticks(x) {
 const v=Math.pow(10,Math.floor(Math.log10(x||1)));
 return [1,2,2.5,5,10].find(m=>m*v>=x)*v||x;
}
function draw(node,h,metricName,hidden) {
 const [unit,start,...labels]=charts[metricName], all=labels.map((_,i)=>i).filter(i=>!hidden.has(i));
 const rows=h.rows, count=h.slots;
 const at=t=>Math.round((t-h.start)/h.step);
 const timed=new Map(rows.map(r=>[at(r[0]),r]));
 const vals=rows.flatMap(r=>all.map(i=>r[start+i])).filter(Number.isFinite);
 node.replaceChildren();
 if(!vals.length){node.append(div('empty','No measurements in this window.'));return;}
 const W=Math.floor(node.getBoundingClientRect().width)||820,H=W<460?190:208;
 const left=W<460?38:50, right=W-9, top=12, bottom=H-30;
 const scale=4*ticks(Math.max(Math.max(...vals),1)/4);
 const x=i=>left+i/(count-1)*(right-left), y=v=>bottom-v/scale*(bottom-top);
 const g=svg('svg',{viewBox:'0 0 '+W+' '+H,role:'img','aria-label':metricName+' bucket means in '+unit});
 const label=(v)=>v>=1000?val(v/1000,1)+'k':val(v,2);
 for(let i=0;i<=4;i++){
   const v=i/4*scale;
   g.append(svg('line',{x1:left,x2:right,y1:y(v),y2:y(v),stroke:'var(--line)','stroke-dasharray':i?'3 4':'0'}),
    svg('text',{x:left-9,y:y(v)+4,'text-anchor':'end'},label(v)));
 }
 const nt=W<480?3:W<740?5:7;
 for(let i=0;i<nt;i++){
  const k=Math.round(i/(nt-1)*(count-1));
  const date=new Date(1000*(h.start+k*h.step));
  const text=h.step===300?date.toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit'}):date.toLocaleDateString('en-US',{month:'short',day:'numeric'});
  g.append(svg('text',{x:x(k),y:H-6,'text-anchor':i===0?'start':i===nt-1?'end':'middle'},text));
 }
 for(const i of all) {
   let path='',last=-2,only=null;
   const point=(idx,v)=>svg('circle',{cx:x(idx),cy:y(v),r:3.1,fill:colors[i],stroke:'var(--paper)','stroke-width':1});
   for(const r of rows) {
    const k=at(r[0]),v=r[start+i];
    if(!Number.isFinite(v))continue;
    if(k!==last+1 && only)g.append(point(...only));
    only=k===last+1?null:[k,v];
    path+=(k===last+1?'L':'M')+x(k).toFixed(1)+' '+y(v).toFixed(1);last=k;
   }
   if(path) g.append(svg('path',{d:path,stroke:colors[i],'stroke-width':1.9,'stroke-linejoin':'round','stroke-linecap':'round',fill:'none'}));
   if(only)g.append(point(...only));
 }
 const mark=svg('g',{}), tip=div('tip');tip.hidden=true;
 g.append(mark);node.append(g,tip);
 let pos=count-1;
 const hide=()=>{tip.hidden=true;mark.replaceChildren();};
 function show(i) {
   pos=Math.max(0,Math.min(count-1,i)); const xx=x(pos),r=timed.get(pos);
   mark.replaceChildren(svg('line',{x1:xx,x2:xx,y1:top,y2:bottom,stroke:'var(--muted)','stroke-dasharray':'3 3'}));
   tip.replaceChildren(cap(stamp(h.start+pos*h.step,true)));
   if(!r)tip.append('No sample');
   else for(const i of all) {
     const v=r[start+i];
     if(Number.isFinite(v))mark.append(svg('circle',{cx:xx,cy:y(v),r:4,stroke:'var(--paper)','stroke-width':1.5,fill:colors[i]}));
     tip.append(row(sp('rowx',dot(colors[i]),labels[i]),el('strong','',val(v,2,' '+unit))));
   }
   if(r)tip.append(cap(r[1]+' sample'+(r[1]===1?'':'s')));
   tip.hidden=false;
   tip.style.left=Math.max(0,Math.min(W-tip.offsetWidth,xx>W/2?xx-tip.offsetWidth-12:xx+12))+'px';
 }
 function find(e){show(Math.round((e.clientX-node.getBoundingClientRect().left-left)/(right-left)*(count-1)));}
 node.onpointermove=find; node.onpointerdown=find;node.onpointerleave=hide;node.onblur=hide;
 node.onkeydown=e=>{
   if(e.key==='Escape')hide();
   if(['ArrowLeft','ArrowRight','End','Home'].includes(e.key)){
     e.preventDefault(); show(e.key==='Home'?0:e.key==='End'?count-1:pos+(e.key==='ArrowRight'?1:-1));
   }
 };
}
return view.extend({
 handleSave:null, handleSaveApply:null, handleReset:null,
 render() {
  const root=div('');root.id='nd';
  const bg=getComputedStyle(document.body).backgroundColor.match(/[0-9]+/g);
  if(bg&&+bg[0]+ +bg[1]+ +bg[2]<340&&bg[3]!=='0')root.classList.add('nd-dark');
  const styles=el('style','',CSS);
  let current=null,history=null,period='day',mode='Latency',busy=false,missed=false,requestID=0;
  let hidden=new Set(), lastKey='', chartError=false;
  const refresh=button('refresh',[ico('refresh'),sp('btntext','Refresh')],()=>update(true));
  refresh.setAttribute('aria-label','Refresh readings');
  const state=sp(''), meta=div('meta'), alertbox=div(''),tiles=div('tiles'), detail=div('');
  const top=div('headrow',div('',div('rowx',div('head','Network Diagnostics'),state),meta),refresh);
  state.setAttribute('role','status');
  const tabs=div('tabsx'),ranges=div('segments'),legend=div('legend'),plot=div('plot'),note=div(''),units=sp('caption');
  plot.tabIndex=0;
  plot.setAttribute('aria-label','Historical chart. Use the arrow keys to inspect readings.');
  const main=div('panel section inset',row(title('Performance'),ranges),tabs,row(legend,units),plot,note);
  root.append(styles,top,alertbox,tiles,main,detail);
  function paint() {
    if(!history){plot.replaceChildren(div('empty',chartError?'Chart data unavailable. Check the history job and LuCI access.':'Reading history…'));return;}
    draw(plot,history,mode,hidden);
  }
  function controls() {
    for(const b of ranges.children) b.setAttribute('aria-pressed',String(b.dataset.id===period));
    for(const b of tabs.children) b.setAttribute('aria-pressed',String(b.textContent===mode));
    let [unit,start,...names]=charts[mode];
    legend.replaceChildren(...names.map((n,i)=>{
      const b=button('',[dot(colors[i]),n],()=>{
        if(hidden.has(i))hidden.delete(i);
        else if(hidden.size<names.length-1)hidden.add(i);
        b.setAttribute('aria-pressed',String(!hidden.has(i)));paint();
      },!hidden.has(i));
      return b;
    }));
    const step=history?.step||{day:300,week:3600,month:10800}[period];
    units.textContent=(step<3600?step/60+' min':step/3600+' hr')+' mean · '+unit;
    note.replaceChildren();
    if(history){
      const sums=history.rows.reduce((a,r)=>a.map((x,i)=>x+r[i+1]),[0,0,0]);
      const foot=row(cap(el('strong','',val(sums[0],0)),' samples · Local time'),cap('Both IPv4 probes failed: ',el('strong','',val(sums[1],0)),' · Both DNS checks failed: ',el('strong','',val(sums[2],0))));
      note.append(foot);
      if(history.rows.length<2)note.append(cap('Collecting history. The first measurements appear at the right edge.'));
      if(chartError || Date.now()/1000-history.at>360)note.append(div('notice','Chart updates delayed. Last summary '+stamp(history.at,true)+'.'));
      if(history.skipped)note.append(cap(val(history.skipped,0)+' malformed history rows skipped.'));
    }
    paint();
  }
  async function getChart(){
    const id=++requestID, key=period;
    try {
      const obj=JSON.parse(await fs.read(files[key]));
      if(id!==requestID)return;
      if(obj.version!==1||!Array.isArray(obj.rows)||!obj.slots||!obj.step)throw Error();
      history=obj;chartError=false;
    }catch(err){if(id!==requestID)return;chartError=true;}
    controls();
  }
  for(const [id,label] of Object.entries(periods)) {
    const b=button('',label,()=>{
      if(period!==id){period=id;history=null;chartError=false;controls();getChart();}
    },id===period);
    b.dataset.id=id;ranges.append(b);
  }
  for(const m in charts) tabs.append(button('',m,()=>{
    if(mode!==m){mode=m;hidden.clear();controls();}
  },mode===m));
  const sync=()=>{
    const r=current;
    alertbox.replaceChildren();
    if(!r){
      state.replaceChildren(tag('Unavailable','warn'));meta.textContent='@ND_HOST@';
      alertbox.append(div('notice','Cannot read the status report. Sign in again, then check the collector and the LuCI read permission.'));
      return;
    }
    let age=Date.now()/1000-r.ts, stale=age>180||age< -120;
    const active=Object.values(r.active),s=r.sample,wan=s.ports['@ND_WAN@'],ap=s.ports['@ND_LAN@'];
    let suspect=!s.route4||!wan.up||(@ND_WAN_RATE@>0&&wan.mbps!==@ND_WAN_RATE@)||!ap.up||(@ND_LAN_RATE@>0&&ap.mbps!==@ND_LAN_RATE@)||(@ND_AP_ENABLED@&&!s.probes.ap.received)||
      (!s.probes.cf.received&&!s.probes.google.received)||(!s.dns.example.ok&&!s.dns.openwrt.ok);
    const status=missed?'Refresh failed':stale?'Stale data':active.length?active.length+' active incident'+(active.length>1?'s':''):suspect?'Check readings':'Operational';
    state.replaceChildren(tag(status,missed||stale||active.length||suspect?'warn':'ok'));
    meta.textContent=r.host+'  ·  Updated '+stamp(r.ts)+'  ·  1 min samples';
    if(missed)alertbox.append(div('notice','Refresh failed. Showing the last successful report. Check your session.'));
    if(stale)alertbox.append(div('notice',age>180?'The last sample is '+ago(age)+' old. Check the collector and cron.':'The router clock is ahead of this device. Check time synchronization.'));
    if(suspect&&!active.length&&!missed&&!stale)alertbox.append(div('notice','At least one link, route or probe needs attention. Waiting for confirmation from the collector.'));
    for(const i of active)alertbox.append(div('notice',div('labelx',i.message),'Open since '+stamp(i.since,true)));
    if(lastKey===r.ts)return;
    lastKey=r.ts;
    const a=s.probes.cf,b=s.probes.google,recv=a.received+b.received,sent=a.sent+b.sent;
    const l=[a.avg_ms,b.avg_ms].filter(Number.isFinite);
    const loss=sent?100*(sent-recv)/sent:null;
    tiles.replaceChildren(portTile(wan,'WAN link','net',@ND_WAN_RATE@,'@ND_WAN@'),portTile(ap,'LAN uplink','wifi',@ND_LAN_RATE@,'@ND_LAN@'),
     tile('WAN latency','pulse',l.length?val(l.reduce((x,y)=>x+y,0)/l.length,2):'—','ms','IPv4 target mean'),
     tile('Packet loss','loss',val(loss,1),'%',sent?recv+' of '+sent+' WAN replies':'No IPv4 probes sent',true));
    detail.replaceChildren(div('cols section',systemPanel(s.system),@ND_SPEEDTEST@ ? speedPanel(r.latest_speedtest,s.speedtest_running) : null),portList(s.ports),probes(s),events(r));
  };
  async function update(force) {
    if(busy)return;
    busy=true; refresh.disabled=true;
    try {
      try {
        const next=JSON.parse(await fs.read(statusFile));
        if(next.schema!==1||next.host!=='@ND_HOST@'||!next.ts||!next.sample?.ports?.['@ND_WAN@']||!next.sample?.ports?.['@ND_LAN@']||
           !next.sample?.probes?.ap||!next.sample.dns||!next.sample.system||!next.active||!Array.isArray(next.events))throw Error();
        current=next;missed=false;
      }catch(err){missed=true;}
      sync();
      if(force||!history||chartError||Date.now()/1000-history.at>=120)await getChart();
    } finally {busy=false;refresh.disabled=false;}
  }
  let width=0;
  if(window.ResizeObserver){
    const obs=new ResizeObserver(entries=>{
      const w=entries[0].contentRect.width;
      if(w&&Math.abs(width-w)>1){width=w;paint();}
    });
    obs.observe(plot);
  }
  controls();
  poll.add(()=>update(false),30);
  return update(true).then(()=>root);
 }
});
"""),
    "acl": ("/usr/share/rpcd/acl.d/luci-app-netdiag.json", "644", r"""{
 "luci-app-netdiag": {
  "description":"Read network diagnostics snapshots and chart summaries",
  "read": {
   "ubus": {"file":["read"]},
   "file": {
    "/root/netdiag/status.json":["read"],
    "/tmp/netdiag-luci/day.json":["read"],
    "/tmp/netdiag-luci/week.json":["read"],
    "/tmp/netdiag-luci/month.json":["read"]
   }
  }
 }
}
"""),
    "rollup": ("/root/netdiag/luci-rollup.uc", "600", r"""// Rolling, fixed-size history for LuCI. Only the collector writes the source.
import * as fs from 'fs';
const history = '/root/netdiag/history/';
const dir = '/tmp/netdiag-luci/';
const now=time();
const spans={ day:[300,288], week:[3600,168], month:[10800,240] };
function stamp(sec) {
    let d=gmtime(sec);
    return sprintf('%04d-%02d-%02d',d.year,d.mon,d.mday);
}
function write(name, obj) {
    let s=sprintf('%J\n',obj);
    if (name!='index') assert(length(s)<248000, 'Chart response exceeds budget');
    let p=dir+name+'.json';
    assert(fs.writefile(p+'.tmp',s)==length(s) && fs.rename(p+'.tmp',p),'Could not write '+name);
}
let root=fs.lstat(dir);
assert(root?.type=='directory' && root.uid==0 && root.mode==448,'Unsafe chart directory');
let cache;
try { cache=json(fs.readfile(dir+'index.json') ?? '{}'); } catch(e) { cache={}; }
if (cache?.version!=1 || cache.at>now+120 || now-cache.at>31*86400)
    cache={version:1,files:{},series:{day:{},week:{},month:{}},skipped:0};
let edges={};
for (let name, spec in spans) {
    let t=int(now/spec[0])*spec[0];
    edges[name]=t-spec[0]*(spec[1]-1);
    for (let k in keys(cache.series[name]))
        if (+k<edges[name] || +k>t) delete cache.series[name][k];
}
function accumulate(row) {
    let t=row.ts, p=row.probes, s=row.system, w=row.ports ? row.ports['@ND_WAN@'] : null;
    if (type(t)!='int' || t>now+120 || t<edges.month || !p?.cf || !p.google || !s) return;
    let v=[p.cf.avg_ms,p.google.avg_ms,p.ap?.avg_ms,
           p.cf.jitter_ms,p.google.jitter_ms,p.ap?.jitter_ms,
           p.cf.loss_pct,p.google.loss_pct,p.ap?.loss_pct,
           row.dns?.example?.ok ? row.dns.example.elapsed_ms : null,
           row.dns?.openwrt?.ok ? row.dns.openwrt.elapsed_ms : null,
           w?.rx_mbps,w?.tx_mbps,s.cpu_c,s.nvme_c,s.cpu_busy_pct,s.conntrack_pct,
           p.cf6?.avg_ms,p.google6?.avg_ms];
    for (let name,spec in spans) {
        if (t<edges[name]) continue;
        let key=''+(int(t/spec[0])*spec[0]);
        let b=cache.series[name][key];
        if (!b) b=cache.series[name][key]={n:0,sums:[],counts:[],failed:0,dns:0};
        b.n++;
        if (!p.cf.received && !p.google.received) b.failed++;
        if (!row.dns?.example?.ok && !row.dns?.openwrt?.ok) b.dns++;
        for (let i=0; i<length(v); i++) {
            if (v[i]==null) continue;
            b.sums[i]=(b.sums[i] ?? 0)+v[i];
            b.counts[i]=(b.counts[i] ?? 0)+1;
        }
    }
}
let files=sort(filter(fs.lsdir(history) ?? [], f=>match(f,/^[0-9]{4}-[0-9]{2}-[0-9]{2}[.]jsonl$/) && substr(f,0,10)>=stamp(edges.month) && substr(f,0,10)<=stamp(now)));
for (let old in keys(cache.files))
    if (index(files,old)<0) delete cache.files[old];
// Detect replacement or truncation before applying incremental updates.
for (let name in files) {
    let st=fs.lstat(history+name), info=cache.files[name];
    if (info && st && (info.inode!=st.inode || info.pos>st.size)) {
        cache.files={}; cache.series={day:{},week:{},month:{}}; cache.skipped=0;
        break;
    }
}
for (let name in files) {
    let st=fs.lstat(history+name), info=cache.files[name];
    if (!st || st.type!='file' || info?.pos==st.size) continue;
    let f=fs.open(history+name,'r');
    if (!f) continue;
    let pos=info?.pos ?? 0;
    if (pos) assert(f.seek(pos),'Cannot seek '+name);
    while (pos<st.size) {
        let line=f.read('line');
        if (!line || substr(line,-1)!='\n') break;
        pos=f.tell();
        try { accumulate(json(line)); } catch (err) { cache.skipped++; }
    }
    f.close();
    cache.files[name]={inode:st.inode,pos};
}
for (let name, spec in spans) {
    let rows=[];
    for (let i=0; i<spec[1]; i++) {
        let t=edges[name]+i*spec[0], x=cache.series[name][''+t];
        if (!x) continue;
        let out=[t,x.n,x.failed,x.dns];
        for (let j=0; j<19; j++)
            push(out,x.counts[j] ? +sprintf('%.2f',x.sums[j]*1.0/x.counts[j]) : null);
        push(rows,out);
    }
    write(name,{version:1,at:now,start:edges[name],step:spec[0],slots:spec[1],rows,skipped:cache.skipped});
}
cache.at=now;
write('index',cache);
"""),
    "wrapper": ("/root/netdiag/luci-refresh.sh", "700", r"""#!/bin/sh
set -eu
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
cd /root/netdiag
exec 9>.luci-lock
flock -n 9 || exit 0
[ ! -L /tmp/netdiag-luci ] || exit 1
[ -d /tmp/netdiag-luci ] || mkdir -m 700 /tmp/netdiag-luci
ucode ./luci-rollup.uc
"""),
    "menu": ("/usr/share/luci/menu.d/luci-app-netdiag.json", "644", r"""{
 "admin/status/netdiag": {
  "title": "Network Diagnostics",
  "order": 9,
  "action": {"type":"view","path":"status/netdiag"},
  "depends": {"acl":["luci-app-netdiag"]}
 }
}
"""),
}
CHECK = r"""
[ -d /usr/share/luci/menu.d ] && [ -d /usr/share/rpcd/acl.d ] || fail "LuCI menu or ACL directory missing"
[ -e /www/luci-static/resources/fs.js ] && [ -d /www/luci-static/resources/view/status ] || fail "Install the standard LuCI status module first"
[ -f /usr/lib/rpcd/file.so ] && [ -x /etc/init.d/rpcd ] || fail "rpcd file module missing"
[ -f "$cron" ] && [ ! -L "$cron" ] || fail "No regular root crontab"
command -v sha256sum >/dev/null || fail "sha256sum missing"
command -v ucode >/dev/null || fail "ucode missing"
printf '%s\n' 'PASS: @ND_HOST@, LuCI and rpcd file module.'
"""
BEFORE = r"""
cache=/tmp/netdiag-luci
graphjob='*/2 * * * * /root/netdiag/luci-refresh.sh # netdiag-charts'
[ ! -L "$d" ] && [ ! -L "$cache" ] || fail "Unexpected monitoring symlink"
if [ -e "$cache" ]; then
    ucode -e 'import * as fs from "fs";let dir=fs.lstat(ARGV[0]);assert(dir.type=="directory" && dir.mode==448 && dir.uid==0);' "$cache" || fail "Unexpected chart cache ownership"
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
"""
PREVIEW = r"""
sh -n "$t/wrapper"
newcollector=0
mkdir "$t/preview" "$t/preview/input" "$t/preview/out"
if [ -e "$d" ]; then
    [ -f "$d/.managed-v1" ] && [ -s "$d/status.json" ] && [ -d "$d/history" ] &&
        [ -x "$d/collect.sh" ] || fail "Unrecognized existing /root/netdiag. No replacement attempted"
    [ "$hasjob" = 1 ] || fail "Collector schedule is missing or disabled. Re-enable the original collector first"
    [ -f "$d/.profile-sha256" ] && [ "$(cat "$d/.profile-sha256")" = @ND_PROFILE@ ] ||
        fail "Existing collector has another or unknown configuration; preserved unchanged"
    src=$d
    echo 'Found your existing collector. Preserving files and history.'
else
    [ "$hasjob" = 0 ] || fail "Collector cron entry exists with missing files"
    if grep -Fq '/root/netdiag/collect.sh' "$t/before"; then fail "Unrecognized collector schedule"; fi
    echo 'No collector yet. Testing the bundled collector in RAM.'
@SAMPLE@
    newcollector=1
    src=$t
    printf '%s\n' "$job" >> "$t/next"
fi
printf '%s\n' "$graphjob" >> "$t/next"
ucode -e '
import * as fs from "fs";
let s=json(fs.readfile(ARGV[0]));
assert(s.schema==1 && s.host=="@ND_HOST@" && s.ts && s.sample.ports["@ND_WAN@"] && s.sample.ports["@ND_LAN@"] && s.sample.probes.ap && s.active && s.events,"Unsupported report");
let d=gmtime(s.ts), f=sprintf("%04d-%02d-%02d.jsonl",d.year,d.mon,d.mday);
assert(fs.writefile(ARGV[1]+"/"+f,sprintf("%J\n",s.sample)));
if (time()-s.ts>180) print("WARNING: Current sample is older than three minutes. Check the collector.\n");
' "$src/status.json" "$t/preview/input"
sed -e "s|/tmp/netdiag-luci/|$t/preview/out/|g" -e "s|/root/netdiag/history/|$t/preview/input/|g" "$t/rollup" > "$t/verify.uc"
ucode "$t/verify.uc"
for f in day week month; do
    [ -s "$t/preview/out/$f.json" ] || fail "No preview for $f"
done
echo 'PASS: Report schema and all three chart summaries.'
"""
APPLY = r"""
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
    cp "$t/collect.sh" "$t/compute.uc" "$t/state.json" "$t/status.json" "$stage/"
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
    ucode -e '
        import * as fs from "fs";
        for (let name in ["day","week","month"]) {
            let r=json(fs.readfile(ARGV[0]+"/"+name+".json"));
            assert(r.version==1 && type(r.rows)=="array" && r.at>=time()-180,"Missing or stale chart output");
            printf("%s: %d populated chart intervals\n",name,length(r.rows));
        }
    ' "$cache"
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
    echo 'Removed the LuCI extension and chart job. Collector and retained history retained.'
fi
"""

def load_config(path):
    config = json.loads(Path(path).read_text(encoding='utf-8'))
    required = {'target','hostname','architecture','root_device','root_filesystem',
                'wan_interface','lan_bridge','lan_uplink','monitored_interfaces',
                'wan_expected_mbps','lan_expected_mbps','access_point_ipv4',
                'min_free_mib','nvme_controller','speedtest_enabled'}
    if not isinstance(config, dict) or set(config) != required:
        raise ValueError('Config must contain exactly the keys in config.example.json')
    def safe(key, pattern):
        v = config[key]
        if not isinstance(v,str) or not re.fullmatch(pattern,v):
            raise ValueError('Invalid '+key)
    ident = r'[A-Za-z0-9_][A-Za-z0-9_-]{0,14}'
    safe('target',r'root@[A-Za-z0-9][A-Za-z0-9.-]{0,252}')
    safe('hostname',r'[A-Za-z0-9][A-Za-z0-9_-]{0,62}')
    safe('architecture',r'[A-Za-z0-9_]{1,32}')
    safe('root_device',r'[A-Za-z0-9_]{1,32}')
    safe('root_filesystem',r'(ext4|f2fs|btrfs)')
    for key in ('wan_interface','lan_bridge','lan_uplink'):
        safe(key,ident)
    ports = config['monitored_interfaces']
    if not isinstance(ports,list) or not (2<=len(ports)<=32) or not all(
        isinstance(p,str) and re.fullmatch(ident,p) for p in ports):
        raise ValueError('Invalid monitored_interfaces (2–32 interface names)')
    if len(set(ports))!=len(ports) or config['wan_interface']==config['lan_uplink'] or not {
        config['wan_interface'],config['lan_uplink']}.issubset(ports):
        raise ValueError('Use unique interfaces including distinct WAN and LAN uplink')
    for key in ('wan_expected_mbps','lan_expected_mbps'):
        if type(config[key]) is not int or not 0<=config[key]<=400000:
            raise ValueError('Invalid '+key)
    if type(config['min_free_mib']) is not int or not 512<=config['min_free_mib']<=1048576:
        raise ValueError('min_free_mib must be at least 512')
    if config['access_point_ipv4'] is not None:
        if not isinstance(config['access_point_ipv4'],str):
            raise ValueError('access_point_ipv4 must be an IPv4 address or null')
        ipaddress.IPv4Address(config['access_point_ipv4'])
    safe('nvme_controller',r'(nvme[0-9]+)?')
    if type(config['speedtest_enabled']) is not bool:
        raise ValueError('speedtest_enabled must be a boolean')
    return config


def renderer(config):
    profile = {k:v for k,v in config.items() if k!='target'}
    markers = {
        'HOST':config['hostname'], 'ARCH':config['architecture'],
        'ROOT_DEVICE':config['root_device'], 'ROOT_FS':config['root_filesystem'],
        'WAN':config['wan_interface'], 'LAN':config['lan_uplink'], 'BRIDGE':config['lan_bridge'],
        'PORTS':json.dumps(config['monitored_interfaces']), 'PORTS_SH':' '.join(config['monitored_interfaces']),
        'WAN_RATE':str(config['wan_expected_mbps']), 'LAN_RATE':str(config['lan_expected_mbps']),
        'AP_IP':config['access_point_ipv4'] or '', 'AP_ENABLED':json.dumps(config['access_point_ipv4'] is not None),
        'SPEEDTEST':json.dumps(config['speedtest_enabled']), 'SPEEDTEST_SH':'yes' if config['speedtest_enabled'] else 'no',
        'NVME':config['nvme_controller'], 'MIN_DISK_MIB':str(config['min_free_mib']),
        'MIN_DISK_KIB':str(config['min_free_mib']*1024),
        'PROFILE':hashlib.sha256(json.dumps(profile,sort_keys=True).encode()).hexdigest(),
    }
    return lambda text: re.sub(r'@ND_([A-Z_]+)@',lambda m: markers[m[1]],text)


def payload(mode, config):
    assert mode in ('check','install','remove')
    render=renderer(config)
    chunks=[BASE,"mode="+mode+"\n",CHECK,TEMP,BEFORE]
    if mode!='remove':
        chunks.append(VERIFY)
    else:
        chunks.append(r"""
if [ -e "$d" ]; then
    [ -f "$d/.profile-sha256" ] && [ "$(cat "$d/.profile-sha256")" = @ND_PROFILE@ ] ||
        fail "Use the original installation configuration; existing collector was preserved"
fi
""")
    manifest=[]
    for key,(path,modebits,body) in ASSETS.items():
        body=render(body)
        assert body.endswith('\n') and '\n__FILE_END__\n' not in body
        chunks.append('cat >"$t/'+key+'" <<\'__FILE_END__\'\n'+body+'__FILE_END__\n')
        chunks.append('echo "' + hashlib.sha256(body.encode()).hexdigest() + '  $t/' + key + '" | sha256sum -c - >/dev/null || fail "Transfer error for '+key+'"\n')
        manifest.append(' '.join([key,path,modebits]))
    chunks.append('cat >"$t/list" <<\'__MANIFEST__\'\n'+'\n'.join(manifest)+'\n__MANIFEST__\n')
    chunks.append(r"""
while read -r id path modebits; do
    [ ! -L "$path" ] || fail "Unexpected symbolic link: $path"
    if [ -e "$path" ]; then
        [ -f "$path" ] && cmp -s "$t/$id" "$path" || fail "Existing file differs. Preserved $path"
    fi
done < "$t/list"
ucode -e 'import * as fs from "fs";for (let f in ARGV) assert(type(json(fs.readfile(f)))=="object");' "$t/menu" "$t/acl"
""")
    if mode!='remove':
        chunks.append(PREVIEW.replace('@SAMPLE@',SAMPLE))
    if mode=='check':
        chunks.append("echo 'Preview passed. No saved changes.'\n")
    else:
        chunks.append(APPLY)
    return render('\n'.join(chunks)+'\n')

def main():
    p=argparse.ArgumentParser(description=__doc__)
    g=p.add_mutually_exclusive_group()
    for cmd in ('check','install','remove'):
        g.add_argument('--'+cmd,action='store_true')
    p.add_argument('--config',required=True,help='JSON router profile (copy config.example.json)')
    a=p.parse_args()
    try:
        config=load_config(a.config)
    except (OSError, ValueError) as e:
        p.error(str(e))
    target=config['target']
    link='https://'+target.split('@',1)[1]+'/cgi-bin/luci/admin/status/netdiag'
    mode='install' if a.install else 'remove' if a.remove else 'check'
    print('OpenWrt Network Diagnostics | '+target+' | '+mode,flush=True)
    if mode=='install':
        print('Reuses or installs the collector. Adds a read-only LuCI page, a two-minute chart job and reloads rpcd.',flush=True)
    if mode=='remove':
        print('Removes only this dashboard and chart job, and reloads rpcd.',flush=True)
    result=subprocess.run(['ssh','-T','-o','ConnectTimeout=10',target,'sh -s'],input=payload(mode,config).encode(),timeout=210)
    if result.returncode:
        sys.exit('STOP: SSH or setup exited with code '+str(result.returncode)+'. Review the output above.')
    if mode=='install':
        print('Open Status > Network Diagnostics\n'+link)

if __name__=='__main__':
    try:
        main()
    except (OSError,subprocess.TimeoutExpired) as e:
        sys.exit('SSH interrupted. Verify the installation before retrying. '+str(e))
