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
watch('disk',@ND_DISK_ALERT@ && free!=null ? free<@ND_MIN_DISK_MIB@ : null,'Low free space on root storage',3);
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
let sample={wan_interface:"@ND_WAN@",ts:now, route4, route6, https_fallback:https, speedtest_running:!!busy, ports, changes, probes, dns:{example:dnsA,openwrt:dnsB}, system:sys};
if (speedNew) sample.speedtest=speed;
if (length(alerts)) sample.events=alerts;
let report={schema:1,host:'@ND_HOST@',ts:now,seq,active,events,latest_speedtest:speed,sample};
let state={ts:now,boot,running,totals,ports,seq,events,active,streaks,v6seen,speed,lastSuccess,day};
if (prev.day!=day) {
    for (let f in fs.lsdir('history')) {
        if (match(f,/^[0-9]{4}-[0-9]{2}-[0-9]{2}[.]jsonl$/) && substr(f,0,10)<date(now-(@ND_HISTORY_DAYS@-1)*86400))
            fs.unlink('history/'+f);
    }
}
write('history/'+day+'.jsonl', sprintf('%J\n',sample), true);
write('state.json', sprintf('%J\n',state), false);
write('status.json', sprintf('%J\n',report), false);
for (let e in alerts) printf('netdiag %s %s %s\n',e.action,e.key,e.message);
