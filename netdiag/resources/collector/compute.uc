// OpenWrt 25.12. Traffic probes are made by collect.sh. History contains only summaries.
import * as fs from 'fs';
const tmp = ARGV[0] + '/';
const raw = (ARGV[3] ?? ARGV[0]) + '/';
const history = (ARGV[1] ?? 'history') + '/';
const persistent = @ND_DISK_ALERT@;
const native = @ND_NATIVE@;
const maxHistoryBytes = int(ARGV[2] || '0', 10);
const mib = 1048576;
const ramLimit = 8 * mib;
const historyName = /^[0-9]{4}-[0-9]{2}-[0-9]{2}[.]jsonl$/;
function text(p) { return trim(fs.readfile(p) ?? ''); }
function num(s) {
    return match(s ?? '', /^-?[0-9]+([.][0-9]+)?$/) ? +s : null;
}
function value(p) { return num(text(p)); }
function round(n) { return +sprintf('%.2f', n); }
function write(path, obj) {
    let data = sprintf('%J\n', obj);
    let f=fs.open(path+'.tmp','w');
    assert(f,'Cannot open '+path);
    let count=f.write(data);
    assert(f.close() && count==length(data) && fs.rename(path+'.tmp',path),'Cannot replace '+path);
}
function date(t) {
    let d = gmtime(t);
    return sprintf('%04d-%02d-%02d', d.year, d.mon, d.mday);
}
let now = time(), day = date(now);
function counter(n) { return type(n)=='int' && n>=0; }
function numeric(n) { return type(n)=='int' || type(n)=='double'; }
function validJournal(s) {
    if (type(s)!='object' || !counter(s.seq) || type(s.events)!='array' || length(s.events)>40)
        return false;
    let last=0;
    for (let e in s.events) {
        if (type(e)!='object' || !counter(e.seq) || e.seq<=last || e.seq>s.seq ||
            !counter(e.ts) || !counter(e.since) || type(e.key)!='string' || type(e.message)!='string' ||
            (e.action!='open' && e.action!='recovered'))
            return false;
        last=e.seq;
    }
    return true;
}
function validState(s) {
    if (!validJournal(s)) return false;
    if (length(keys(s))==2) return true; // Baselines reset after a profile change.
    if (!counter(s.ts) || type(s.boot)!='string' || type(s.ports)!='object' ||
        type(s.totals)!='object' || type(s.active)!='object' || type(s.streaks)!='object' ||
        type(s.v6seen)!='bool' || (s.lastSuccess!=null && !counter(s.lastSuccess)) ||
        (s.speedObservedSince!=null && !counter(s.speedObservedSince)) ||
        (s.recoveredAt!=null && !counter(s.recoveredAt)))
        return false;
    if (s.running!=null && (type(s.running)!='object' || !counter(s.running.total) ||
        !counter(s.running.idle) || s.running.idle>s.running.total))
        return false;
    if (s.speed!=null && (type(s.speed)!='object' || type(s.speed.local_time)!='string' ||
        type(s.speed.ok)!='bool' || !numeric(s.speed.download_mbps) || !numeric(s.speed.upload_mbps)))
        return false;
    for (let link in values(s.ports))
        if (type(link)!='object' || type(link.up)!='bool' ||
            (link.mbps!=null && !numeric(link.mbps)) || (link.duplex!=null && type(link.duplex)!='string'))
            return false;
    for (let totals in values(s.totals)) {
        if (type(totals)!='object') return false;
        for (let n in values(totals))
            if (n!=null && !counter(n)) return false;
    }
    for (let n in values(s.streaks))
        if (type(n)!='int' || n< -1000 || n>1000) return false;
    for (let incident in values(s.active))
        if (type(incident)!='object' || !counter(incident.since) || type(incident.message)!='string')
            return false;
    return true;
}
function readObject(path, st) {
    if (st?.type!='file' || st.size>262144) return null;
    try { return json(fs.readfile(path, 262144)); } catch (err) { return null; }
}
let stateStat=fs.lstat('state.json');
let prev=readObject('state.json', stateStat), recoveredAt=prev?.recoveredAt;
if (!validState(prev)) {
    if (stateStat) {
        recoveredAt=now;
        if (!fs.rename('state.json', 'state.json.invalid'))
            warn('netdiag could not quarantine state.json: '+fs.error());
        else
            warn('netdiag quarantined invalid or unreadable state.json');
    }
    if (!validJournal(prev)) prev=readObject('status.json', fs.lstat('status.json'));
    prev=validJournal(prev) ? {seq:prev.seq, events:prev.events} : {};
}
let boot = text('/proc/sys/kernel/random/boot_id');
let fresh = boot && prev.boot == boot && now - prev.ts >= 30 && now - prev.ts <= 150;
let events = prev.events ?? [], seq = prev.seq ?? 0, active = prev.active ?? {};
let streaks = {}, changes = [], alerts = [];
function event(key, action) {
    let incident = active[key];
    let e = { seq: ++seq, ts: now, key, action, message: incident.message, since: incident.since };
    for (let field in ['ap_id','lan_bridge','wan_interface'])
        if (incident[field]!=null) e[field]=incident[field];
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
        // An incident can outlive its profile. Preserve its original target
        // for the timeline without adding private addresses to alert text.
        if (native && (key=='ap' || key=='ap6')) {
            active[key].ap_id=key=='ap' ? '@ND_AP_IP@' : '@ND_AP_IPV6@';
            active[key].lan_bridge='@ND_BRIDGE@';
        } else if (native && index(['wan_v4','wan_v6','wan_route','latency','jitter','loss'],key)>=0)
            active[key].wan_interface='@ND_WAN@';
        event(key, 'open');
    } else if (n <= -(good ?? 2) && active[key]) {
        event(key, 'recovered');
        delete active[key];
    }
}
let recentReplies={};
let rttSamples={};
function ping(name) {
    let data = text(raw+name), sum=0.0, diffs=0.0, last=null, samples=0;
    let summary=match(data,/([0-9]+) packets transmitted, ([0-9]+) (packets )?received/);
    let sequences={}, highest=-1;
    for (let line in split(data,'\n')) {
        let m = match(line, /time[=<]([0-9.]+) ms/);
        if (!m || index(line, 'DUP') >= 0) continue;
        // BusyBox reports zero-based seq. iputils uses one-based icmp_seq.
        let seq=match(line, / (icmp_)?seq=([0-9]+)/);
        if (seq) {
            let id=+seq[2] - (seq[1] ? 1 : 0);
            if (id>=0) sequences[''+id]=true;
            highest=max(highest,id);
        }
        let rtt=+m[1];
        if (last != null) diffs += max(rtt-last,last-rtt);
        sum+=rtt;
        last=rtt;
        samples++;
    }
    let sent=summary ? +summary[1] : 0, received=summary ? +summary[2] : samples;
    // A malformed summary cannot establish either a loss or a recovery.
    if (summary && (sent>60 || received>sent || samples>received)) {
        rttSamples[name]=0;
        return {sent:0, received:0, loss_pct:null, avg_ms:null, jitter_ms:null};
    }
    rttSamples[name]=samples;
    // Missing sequence information cannot reconstruct a mixed success/loss
    // pattern. In that case report the counts only, without inventing replies.
    if (sent && (received==sent || (!received && !samples) ||
                 (highest<sent && length(keys(sequences))==received))) {
        let recent=[];
        for (let i=max(0,sent-10); i<sent; i++)
            push(recent,received==sent || !!sequences[''+i]);
        recentReplies[name]=recent;
    }
    return {sent, received, loss_pct: sent ? round(100.0*(sent-received)/sent) : null,
            avg_ms: samples ? round(sum/samples) : null,
            jitter_ms: samples>1 ? round(diffs/(samples-1)) : null};
}
function lookup(name, ipv6) {
    let p = split(text(raw+name),' ');
    if (length(p)!=3) return null;
    let found=false, seen=false, empty=false;
    for (let line in split(text(raw+name+'.txt'),'\n')) {
        if (match(line,/^Name[ \t]*:/)) seen=true;
        if (match(line,/: No answer$/)) empty=true;
        // Skip the resolver's own address and verify the answer family.
        if (!seen) continue;
        if (ipv6 ? match(line,/^Address([ 0-9]*)?:[ \t]*[0-9a-fA-F]*:/)
                 : match(line,/^Address([ 0-9]*)?:[ \t]*[0-9]+[.]/)) found=true;
    }
    // A resolver can successfully return no AAAA records. Distinguish this
    // from both a timed address lookup and an explicit DNS failure.
    if (ipv6 && !found && (empty || p[0]=='0')) return {ok:null};
    return {ok: !!(p[0]=='0' && found), elapsed_ms:(+p[2] - +p[1])*1000};
}
let dnsRounds=min(12,max(1,value(tmp+'dns_count') ?? 1));
function dns(name, ipv6) {
    let sent=0, received=0, nodata=0, elapsed=0;
    for (let i=0; i<dnsRounds; i++) {
        let result=lookup(i ? name+'.'+i : name, ipv6);
        if (!result) continue;
        if (result.ok==null) { nodata++; continue; }
        sent++;
        if (result.ok) {
            received++;
            elapsed+=result.elapsed_ms;
        }
    }
    return {ok:sent ? received>0 : null, sent, received, nodata,
            elapsed_ms:received ? round(elapsed/received) : null};
}
function route(name) {
    for (let line in split(text(tmp+name),'\n'))
        if (match(line,/^default .*dev @ND_WAN_PATTERN@( |$)/)) return true;
    return false;
}
let route4=route('r4'), route6=route('r6');
let probes={ap:ping('ap'), cf:ping('cf'), google:ping('google')};
if (@ND_AP_IPV6_ENABLED@) probes.ap6=ping('ap6');
if (route6) { probes.cf6=ping('cf6'); probes.google6=ping('google6'); }
let checks={openwrt:dns('openwrt'), google:dns('google_dns'), cloudflare:dns('cloudflare')};
let checks6={openwrt:dns('openwrt6',true), google:dns('google_dns6',true), cloudflare:dns('cloudflare6',true)};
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
        link[side+'_mbps']=bytes!=null ? +sprintf('%.6f',bytes/125000.0/(now-prev.ts)) : null;
        delete link.delta[side+'_bytes'];
    }
    if (old && (old.up!=link.up || old.mbps!=link.mbps || old.duplex!=link.duplex))
        push(changes, label+' '+(old.mbps ?? 'down')+' -> '+(link.mbps ?? 'down'));
    let d=link.delta;
    let bad=max(d.rx_errors ?? 0,d.rx_crc_errors ?? 0,d.rx_missed_errors ?? 0)+(d.tx_errors ?? 0);
    let drops=(d.rx_dropped ?? 0)+(d.tx_dropped ?? 0);
    watch(label+'_errors',fresh ? bad>=3 : null,label+' errors increasing (RX '+d.rx_errors+', CRC Errors '+d.rx_crc_errors+', TX '+d.tx_errors+', missed '+d.rx_missed_errors+')',2,3);
    watch(label+'_drops',fresh ? drops>=100 : null,label+' dropping packets ('+drops+' in last interval)',3,3);
    watch(label+'_flaps',fresh ? d.carrier_changes>=4 : null,label+' repeated carrier changes ('+d.carrier_changes+')',1,3);
    ports[label]=link;
    totals[label]=total;
}
for (let key in ['@ND_WAN@','@ND_LAN@']) {
    if (!key) continue;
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
// One reply disproves a two-target outage. Silence is only evidence when
// both commands actually sent packets, or a known IPv6 route disappeared.
let failed4=any4 ? false : (a.sent && b.sent ? true : null);
let failed6=!route6 ? true : (any6 ? false : (probes.cf6.sent && probes.google6.sent ? true : null));
watch('wan_v4', testable ? failed4 : null,noPing,2);
watch('wan_v6', v6seen && testable && any4 ? failed6 : null, 'IPv6 previously worked. Check route and both IPv6 probe targets.',5);
let lanAvailable=!'@ND_LAN@' || ports['@ND_LAN@']?.up;
watch('ap', @ND_AP_ENABLED@ && lanAvailable && probes.ap.sent ? !probes.ap.received : null,
      'Access point IPv4 address unreachable over @ND_BRIDGE@',3);
watch('ap6', lanAvailable && probes.ap6?.sent ? !probes.ap6.received : null,
      'Access point IPv6 address unreachable over @ND_BRIDGE@',3);
function bothBad(field, threshold, inclusive) {
    if (!testable || !any4 || busy) return null;
    let unknown=false;
    for (let v in [a[field],b[field]]) {
        if (v==null) unknown=true;
        else if (inclusive ? v<threshold : v<=threshold) return false;
    }
    return unknown ? null : true;
}
watch('loss',bothBad('loss_pct',20,true),'Both IPv4 targets losing at least 20% of probes',3);
watch('latency',bothBad('avg_ms',50,false),'Both IPv4 targets averaging over 50 ms',3);
watch('jitter',bothBad('jitter_ms',20,false),'Both IPv4 targets have over 20 ms jitter',3);
let goodDNS=filter(values(checks), result=>result.ok);
let slowDNS=filter(goodDNS, result=>result.elapsed_ms>=500);
let attemptedDNS=filter(values(checks), result=>result.sent>0);
watch('dns',any4 && length(attemptedDNS)==3 ? !length(goodDNS) : null, 'All three local DNS checks failed while IPv4 ping works',3);
watch('slow_dns',any4 && length(goodDNS)==3 ? length(slowDNS)==3 : null,
      'All three local DNS checks taking at least 500 ms',3);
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
let suspended=ARGV[1]=='-';
let disk=suspended ? null : fs.statvfs(persistent ? history : '/root');
let freeBytes=disk ? disk.bavail*disk.frsize : null;
let free=freeBytes==null ? null : int(freeBytes/mib);
let meminfo=text('/proc/meminfo');
let mem=match(meminfo,/(^|\n)MemAvailable:[ \t]*([0-9]+)/);
let memTotal=match(meminfo,/(^|\n)MemTotal:[ \t]*([0-9]+)/);
let available=mem ? int(+mem[2]/1024) : null;
let totalMemory=memTotal ? int(+memTotal[2]/1024) : null;
let memoryOverride=num(getenv('NETDIAG_MIN_RAM_MIB'));
let memoryFloor=memoryOverride>0 ? memoryOverride :
    (totalMemory>0 ? min(256, int((totalMemory+9)/10)) : null);
let ticks=split(split(text('/proc/stat'),'\n')[0],/[ \t]+/);
let running=null, cpu_pct=null;
if (ticks[0]=='cpu' && length(ticks)>=9) {
    let total=0;
    for (let i=1;i<=8;i++) total+=+ticks[i];
    running={total,idle:+ticks[4]+ +ticks[5]};
    if (fresh && prev.running && total>prev.running.total && running.idle>=prev.running.idle)
        cpu_pct=round(max(0,100.0-100.0*(running.idle-prev.running.idle)/(total-prev.running.total)));
}
let sys={cpu_busy_pct:cpu_pct,cpu_c:cpu,nvme_c:nvme,ram_available_mib:available,ram_total_mib:totalMemory,
         ram_warning_mib:memoryFloor,disk_free_mib:free,conntrack:ct,conntrack_max:cap,conntrack_pct:ct_pct};
watch('cpu_load',cpu_pct==null ? null : cpu_pct>=90,'CPU busy at least 90% across all cores',5);
watch('cpu',cpu==null ? null : cpu>=90,'CPU package at or above 90 C',5);
watch('nvme',nvme==null ? null : nvme>=75,'NVMe at or above 75 C',5);
watch('conntrack',ct_pct==null ? null : ct_pct>=80,'Connection tracking at or above 80%',3);
watch('memory',available==null || memoryFloor==null ? null : available<memoryFloor,
      'Under '+memoryFloor+' MiB RAM available',5);
watch('disk',persistent && free!=null ? free<@ND_MIN_DISK_MIB@ : null,'Low free space on history storage',3);
// Correlate a CSV row only with a raw result matching both time and speeds.
// Never store server names, addresses, device identifiers, result URLs or raw JSON.
function stamp(s) {
    let m=match(s,/^([0-9]{4})-([0-9]{2})-([0-9]{2}) ([0-9]{2}):([0-9]{2}):([0-9]{2})$/);
    if (!m || +m[1]<1970) return null;
    // The external CSV and log use the router's local wall clock.
    let t=timelocal({year:+m[1],mon:+m[2],mday:+m[3],hour:+m[4],min:+m[5],sec:+m[6],isdst:-1});
    if (t==null || t>now+120) return null;
    let d=localtime(t);
    let normalized=sprintf('%04d-%02d-%02d %02d:%02d:%02d',d.year,d.mon,d.mday,d.hour,d.min,d.sec);
    return s==normalized ? t : null;
}
let speed=prev.speed, speedNew=false, latest=stamp(speed?.local_time ?? '');
if (latest==null) speed=null;
// Older state stored the ingestion time as lastSuccess. Recover measurement time from the CSV or last result.
let lastSuccess=prev.speedObservedSince!=null && prev.lastSuccess!=null && prev.lastSuccess<=now+120 ? prev.lastSuccess : null;
if (speed?.ok) lastSuccess=max(lastSuccess ?? 0,latest);
let speedObservedSince=min(prev.speedObservedSince ?? now,now);
if (@ND_SPEEDTEST@ && !busy) {
    for (let line in reverse(split(text(tmp+'csv'),'\n'))) {
        let row=split(line,',');
        if (length(row)!=8) continue;
        let at=stamp(row[0]), down=num(row[5]), up=num(row[6]);
        if (at==null || down==null || up==null || down<0 || up<0) continue;
        let ok=down>0 && up>0;
        if (ok) lastSuccess=max(lastSuccess ?? 0,at);
        if (latest!=null && at<=latest) continue;
        speed={local_time:row[0], ok, idle_ms:num(row[2]), jitter_ms:num(row[3]),
               loss_pct:num(row[4]), download_mbps:down, upload_mbps:up, down_added_ms:null, up_added_ms:null};
        latest=at;
        speedNew=true;
    }
}
if (speedNew && speed.ok) {
    for (let log in reverse(split(text(tmp+'tests'),'\n'))) {
        let i=index(log,' raw={'), at=stamp(substr(log,0,19));
        if (i<0 || at==null || latest-at< -1 || latest-at>3) continue;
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
if (speed!=null) speed.ts=latest;
watch('speedtest',@ND_SPEEDTEST@ ? now-(lastSuccess ?? speedObservedSince)>=27*3600 : null,
      'No new successful daily speed test recorded in 27 hours',2);
let sample={wan_interface:"@ND_WAN@",ts:now, route4, route6, https_fallback:https, speedtest_running:!!busy,
            ports, changes, probes, dns:checks, dns6:checks6, system:sys};
if (native) {
    // Record the scope of the LAN probes, including the bridge for
    // link-local IPv6. A new AP must not inherit the previous one's data.
    sample.lan_bridge='@ND_BRIDGE@';
    sample.ap_id=@ND_AP_ENABLED@ ? '@ND_AP_IP@' : null;
    sample.ap6_id=@ND_AP_IPV6_ENABLED@ ? '@ND_AP_IPV6@' : null;
    sample.startup=!!fs.access(tmp+'startup');
    for (let key, count in rttSamples) probes[key].rtt_samples=count;
}
if (speedNew) sample.speedtest=speed;
if (length(alerts)) sample.events=alerts;
// Replace an oversized current date with a suffix of complete records. Leave space
// for a batch of later appends so compaction is infrequent.
function compact(path, size, keep) {
    let input=fs.open(path,'r');
    if (!input) return false;
    if (!input.seek(size-keep)) {
        input.close();
        return false;
    }
    input.read('line');
    let end=path+'.trim';
    let output=fs.open(end,'w');
    let ok=!!output;
    if (output) {
        let chunk;
        while (ok && (chunk=input.read(32768))!=null && length(chunk))
            ok=output.write(chunk)==length(chunk);
        ok=output.close() && ok && input.tell()==size;
    }
    input.close();
    if (ok && fs.rename(end,path)) return true;
    fs.unlink(end);
    return false;
}
function appendHistory(data) {
    if (suspended) return 'unavailable';
    // A record that cannot fit by itself must never displace retained samples.
    // The serialized record already includes its terminating newline.
    if (native && maxHistoryBytes>0 && length(data)>maxHistoryBytes)
        return 'sample_too_large';
    // Native retention runs under the worker lock after the sample is complete.
    let names=native ? [] : fs.lsdir(history);
    if (!names) return 'write_failed';
    let cutoff=date(now-(@ND_HISTORY_DAYS@-1)*86400);
    let today=day+'.jsonl', path=history+today, total=0, sizes={};
    for (let name in names) {
        if (match(name,/^[0-9]{4}-[0-9]{2}-[0-9]{2}[.]jsonl[.]trim$/)) {
            fs.unlink(history+name);
            continue;
        }
        if (!match(name,historyName)) continue;
        let st=fs.lstat(history+name);
        if (st?.type!='file') continue;
        if (substr(name,0,10)<cutoff && fs.unlink(history+name)) continue;
        sizes[name]=st.size;
        total+=st.size;
    }
    let needed=length(data)+1; // Include a possible newline for the preceding record.
    if (native) {
        // Do not evict on an unset limit. Suspend writes before exhausting the
        // filesystem needed by the router and the live report.
        let space=persistent ? disk : fs.statvfs(history);
        if (!space) return 'capacity_unknown';
        let reserve=(persistent ? @ND_MIN_DISK_MIB@ : 2)*mib;
        if (space.bavail*space.frsize < reserve+needed+65536) return 'storage_full';
        // Keep a quick reading in status only. Even under a one-record cap
        // restarting must never evict a scheduled sample for a preview.
        if (sample.startup) return 'recording';
    } else if (persistent) {
        if (freeBytes==null) return 'capacity_unknown';
        let block=disk.frsize;
        let reserve=(int((needed+block-1)/block)+2)*block;
        if (freeBytes-reserve<@ND_MIN_DISK_MIB@*mib) return 'disk_floor';
    } else {
        if (needed>ramLimit) return 'ram_limit';
        for (let name in sort(keys(sizes))) {
            if (total+needed<=ramLimit) break;
            if (name!=today && fs.unlink(history+name)) total-=sizes[name];
        }
        if (total+needed>ramLimit) {
            let size=sizes[today] ?? 0;
            let keep=min(int(ramLimit/2),ramLimit-needed-(total-size));
            if (keep<0 || !size) return 'ram_limit';
            if (!compact(path,size,keep)) return 'write_failed';
        }
    }
    let st=fs.lstat(path), separator='';
    if (st && st.type!='file') return 'write_failed';
    if (st?.size>0) {
        let f=fs.open(path,'r');
        if (!f) return 'write_failed';
        let last=f.seek(-1,2) ? f.read(1) : null;
        f.close();
        if (last==null) return 'write_failed';
        // Isolate a partial object, or finish a complete object missing its newline.
        if (last!='\n') separator='\n';
    }
    let f=fs.open(path,'a');
    if (!f) return 'write_failed';
    let count=f.write(separator+data);
    return f.close() && count==length(separator)+length(data) ? 'recording' : 'write_failed';
}
let historyStatus=appendHistory(sprintf('%J\n',sample));
// Individual reply outcomes are live-only. Retain timing weights natively
// so restored summaries use the same denominators as the live collector.
for (let key, replies in recentReplies) probes[key].last_replies=replies;
if (!native)
    for (let key, count in rttSamples) probes[key].rtt_samples=count;
let report={schema:1,host:'@ND_HOST@',ts:now,seq,active,events,latest_speedtest:speed,sample,
            history:{mode:persistent ? 'disk' : 'ram',status:historyStatus},state_recovered_at:recoveredAt};
let state={ts:now,boot,running,totals,ports,seq,events,active,streaks,v6seen,speed,lastSuccess,
           speedObservedSince,day,recoveredAt};
// A restart after committing the state must not strand a notification.
if (native && length(alerts))
    write('alerts.pending.json',{host:'@ND_HOST@',events:alerts});
write('state.json',state);
write('status.json',report);
for (let e in alerts) printf('netdiag %s %s %s\n',e.action,e.key,e.message);
