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
            (e.action!='open' && e.action!='escalated' && e.action!='recovered'))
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
let startup = native && !!fs.access(tmp+'startup');
let uptime = native ? num(split(text('/proc/uptime'),' ')[0]) : null;
let previousTraffic = prev.traffic_baseline, oldUptime = previousTraffic?.uptime;
let elapsed = numeric(uptime) && numeric(oldUptime) ? uptime-oldUptime : null;
let trafficSpan = counter(previousTraffic?.ts) ? now-previousTraffic.ts : null;
let trafficContinuous = boot && previousTraffic?.boot==boot && trafficSpan!=null &&
                        trafficSpan>=0 && trafficSpan<=150 && elapsed!=null && elapsed>=0 &&
                        elapsed>=trafficSpan-3 && elapsed<=trafficSpan+3;
let trafficFresh = !startup && trafficContinuous && trafficSpan>=30 && elapsed>0;
// Startup previews never enter history. Keep the earlier counter endpoint
// for the next scheduled sample as long as the preview confirms continuity.
let carryTraffic = startup && trafficContinuous;
let trafficPorts={}, trafficDeltas={}, wanTrafficDeltas={};
let events = prev.events ?? [], seq = prev.seq ?? 0, active = prev.active ?? {};
let streaks = {}, timing = {}, signatures = {}, changes = [], alerts = [];
let alertContext=native && ARGV[4] ? readObject(ARGV[4],fs.lstat(ARGV[4])) : null;
let rules=alertContext?.rules;
let defaultSignature=sprintf('%J',{});
function event(key, action, stamp, evidence) {
    let incident = active[key];
    let e = { seq: ++seq, ts: stamp ?? now, key, action, message: incident.message, since: incident.since };
    for (let field in ['ap_id','lan_bridge','wan_interface','severity','family','evidence'])
        if (incident[field]!=null) e[field]=incident[field];
    if (evidence!=null) e.evidence=evidence;
    push(events, e);
    push(alerts, e);
    if (length(events) > 40) shift(events);
}
function threshold(values, cutoff, comparison) {
    let unknown=false;
    for (let v in values) {
        if (v==null) unknown=true;
        else if (!comparison(v,cutoff)) return false;
    }
    return unknown ? null : true;
}
function elapsed(seconds, count, samples, start) {
    return seconds==null ? count>=samples : count>0 && now-start>=seconds;
}
function watch(key, bad, msg, limit, good, info) {
    let ruleKey=info?.rule ?? key;
    let cfg=rules?.[ruleKey] ?? {};
    if (cfg.enabled===false) { delete active[key]; return; }
    let signature=sprintf('%J',cfg), prior=prev.timing?.[key];
    let continuous=fresh && (!native || (prev.signatures?.[ruleKey] ?? defaultSignature)==signature);
    if (cfg.trigger_seconds!=null || cfg.recovery_seconds!=null) continuous=continuous && now-prev.ts<=90;
    if (signature!=defaultSignature) signatures[ruleKey]=signature;
    let n=continuous ? (prev.streaks?.[key] ?? 0) : 0;
    let severity=cfg.severity ?? info?.severity ?? 'warning';
    let evidence=info?.evidence, recovered=null;
    let critical=bad===true && severity=='critical';
    if (info?.values) {
        let warning=cfg.warning ?? info.warning;
        let low=!!info.low;
        let values=info.values;
        if (bad===true && cfg.critical!=null)
            critical=threshold(values,cfg.critical,low ? (v,t)=>v<=t : (v,t)=>v>=t)===true;
        if (bad===false && cfg.recovery!=null) {
            // For two-target metrics at least one target must reach the recovery boundary.
            let aboveRecovery=threshold(values,cfg.recovery,low ? (v,t)=>v<t : (v,t)=>v>t);
            recovered=aboveRecovery===false;
        }
        if (evidence!=null && warning!=null) {
            evidence+=' · '+(low ? 'Low' : 'High')+' warning '+warning+' '+info.unit;
            if (cfg.critical!=null) evidence+=', critical '+cfg.critical+' '+info.unit;
            if (cfg.recovery!=null) evidence+=', recovery '+cfg.recovery+' '+info.unit;
        }
    }
    if (native && active[key]) {
        if (active[key].family==null && info?.family!=null) active[key].family=info.family;
        if (active[key].severity==null) active[key].severity='warning';
        if (active[key].evidence==null && bad===true && evidence!=null) active[key].evidence=evidence;
    }
    if (bad==null || recovered===false) { streaks[key]=0; return; }
    n = bad ? min(1000, max(n,0)+1) : max(-1000,min(n,0)-1);
    streaks[key] = n;
    let start=continuous && ((bad && n>1) || (!bad && n< -1)) && counter(prior?.start) ? prior.start : now;
    let critN=critical ? min(1000,(continuous && counter(prior?.critN) ? prior.critN : 0)+1) : 0;
    let critAt=critN>1 && counter(prior?.critAt) ? prior.critAt : now;
    let severe=elapsed(cfg.trigger_seconds,critN,limit,critAt);
    if (native && (cfg.trigger_seconds!=null || cfg.recovery_seconds!=null || critical)) timing[key]={start,critN,critAt};
    if (bad && elapsed(cfg.trigger_seconds,n,limit,start) && !active[key]) {
        active[key] = { since: now, message: msg };
        if (native) {
            active[key].severity=severe ? 'critical' : 'warning';
            if (info?.family!=null) active[key].family=info.family;
            if (evidence!=null) active[key].evidence=evidence;
        }
        // An incident can outlive its profile. Preserve its original target
        // for the timeline without adding private addresses to alert text.
        if (native && (key=='ap' || key=='ap6')) {
            active[key].ap_id=key=='ap' ? '@ND_AP_IP@' : '@ND_AP_IPV6@';
            active[key].lan_bridge='@ND_BRIDGE@';
        } else if (native && (info?.wan || index(['wan_v4','wan_v6','wan_route','latency','jitter','loss'],key)>=0))
            active[key].wan_interface='@ND_WAN@';
        event(key, 'open');
    } else if (native && active[key] && active[key].severity=='warning' && severe) {
        active[key].severity='critical';
        if (evidence!=null) active[key].evidence=evidence;
        event(key,'escalated');
    } else if (!bad && elapsed(cfg.recovery_seconds,-n,good ?? 2,start) && active[key]) {
        event(key, 'recovered', null, native ? evidence : null);
        delete active[key];
    }
}
function metric(key, values, warning, unit, msg, limit, good, info) {
    let custom=rules?.[info?.rule ?? key]?.warning;
    let valid=info?.valid ?? true, low=!!info?.low, strict=!!info?.strict;
    let comparison=low ? (custom==null ? (v,t)=>v<t : (v,t)=>v<=t)
                       : (strict && custom==null ? (v,t)=>v>t : (v,t)=>v>=t);
    let cutoff=custom ?? warning;
    let bad=valid && cutoff!=null ? threshold(values,cutoff,comparison) : null;
    let observed=join(' / ',map(values,v=>v==null ? 'unavailable' : ''+v));
    let evidence=info.label + ' '+observed+' '+unit+(bad===true ? (info.context ?? '') : '');
    if (custom!=null) msg=info.label+' crossed the '+custom+' '+unit+' warning threshold';
    watch(key,bad,msg,limit,good,{ ...info,values,warning,unit,evidence });
}
let recentReplies={};
let rttSamples={};
let completeReplies={};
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
        if (rules?.short_wan?.enabled && summary && length(keys(sequences))==received) {
            let all=[];
            for (let i=0;i<sent;i++) push(all,!!sequences[''+i]);
            completeReplies[name]=all;
        }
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
    let duration=match(p[2], /^ns:([0-9]{1,15})$/);
    let elapsed=duration ? int(duration[1])/1000000.0 : (num(p[2])-num(p[1]))*1000;
    if ((!duration && (num(p[2])==null || num(p[1])==null)) ||
        elapsed<0 || (duration && elapsed==0)) return null;
    return {ok: !!(p[0]=='0' && found), elapsed_ms:elapsed};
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
let brief=[], briefState={};
function shortWAN(first, second, family, routeName) {
    let cfg=rules?.short_wan;
    let ipv4=family=='ipv4';
    if (!cfg?.enabled || busy || active[ipv4 ? 'wan_v4' : 'wan_v6'] || !route(routeName) || !route(routeName+'.end')) return;
    // Only a real scheduled batch supplies the monotonic anchors. Ignore
    // startup, unknown sequence outcomes and clocks that moved mid-batch.
    let batch=split(text(raw+'batch'),'|');
    let ending=split(text(tmp+'batch.end'),' ');
    let epoch=num(batch[0]), begin=num(batch[1]), step=num(batch[2]), end=num(ending[0]), carrier=num(ending[1]);
    let a=value(raw+first+'.start'), b=value(raw+second+'.start');
    let left=completeReplies[first], right=completeReplies[second];
    let observed=end==null || begin==null ? null : (end-begin)/100.0;
    if (length(batch)!=8 || length(ending)!=2 || batch[4]!='@ND_WAN@' || !counter(carrier) ||
        epoch==null || begin==null || observed==null ||
        observed<59 || observed>75 || max(now-epoch-observed,epoch-now+observed)>2 ||
        now-epoch<59 || now-epoch>75 || index([1,2,5,12],step)<0 ||
        a==null || b==null || min(a,b)<begin || max(a,b)>begin+100 || max(a-b,b-a)>50 ||
        !left || !right || length(left)!=60/step || length(right)!=60/step) return;
    let trigger=cfg.trigger_seconds ?? 5, recovery=cfg.recovery_seconds ?? 2;
    let signature=sprintf('%J',cfg), before=prev.brief?.[family];
    let delay=begin-(before?.begin ?? 0);
    let contiguous=fresh && before?.signature==signature && before?.step==step && before?.carrier==carrier &&
        delay>=5950 && delay<=6100 && max(epoch-before.epoch-delay/100.0,before.epoch-epoch+delay/100.0)<=1;
    let healthy=contiguous && before.healthy===true;
    let miss=healthy && counter(before.miss) ? before.miss : null;
    let good=miss!=null && counter(before.good) ? before.good : null;
    let paired=miss!=null && counter(before.paired) ? before.paired : 0;
    let confirmed=miss!=null && before.confirmed===true;
    for (let i=0;i<length(left);i++) {
        let at=epoch+i*step;
        if (left[i] || right[i]) {
            if (miss==null) { healthy=true; continue; }
            if (!confirmed) { miss=null; paired=0; continue; }
            good=good ?? at;
            if (at-good<recovery) continue;
            push(brief,{key:ipv4 ? 'short_wan_v4' : 'short_wan_v6',family,
                        since:miss,recovered:good,severity:cfg.severity ?? 'warning',
                        evidence:paired+' paired probe slots missed with '+step+' s ping interval · '
                            +'Carrier stable and default route present at batch boundaries · Replies sustained for at least '+recovery+' s'});
            miss=null; good=null; paired=0; confirmed=false;
        } else if (healthy) {
            // Keep an already qualified outage open across an interrupted
            // recovery. Short bursts need a good observation on each side.
            miss=miss ?? at;
            paired++;
            good=null;
            confirmed=confirmed || at-miss>=trigger;
        }
        if (miss!=null && (good ?? at)-miss>90) {
            healthy=false; miss=null; good=null; paired=0; confirmed=false;
        }
    }
    briefState[family]={signature,step,epoch,begin,carrier,healthy,miss,good,paired,confirmed};
}
shortWAN('cf','google','ipv4','r4');
shortWAN('cf6','google6','ipv6','r6');
let briefEvents=[];
for (let incident in brief) {
    push(briefEvents,{at:incident.since,action:'open',incident});
    push(briefEvents,{at:incident.recovered,action:'recovered',incident});
}
for (let transition in sort(briefEvents,(a,b)=>a.at-b.at)) {
    let i=transition.incident;
    active[i.key]={since:i.since,family:i.family,severity:i.severity,evidence:i.evidence,
                   wan_interface:'@ND_WAN@',message:'Brief '+(i.family=='ipv4' ? 'IPv4' : 'IPv6')+' WAN reachability loss to Cloudflare and Google'};
    event(i.key,transition.action,transition.at);
    delete active[i.key];
}
let ports={}, totals={};
let errors=['rx_errors','tx_errors','rx_crc_errors','rx_dropped','tx_dropped','rx_missed_errors'];
function subtractBytes(before, after) {
    if (length(after)<length(before)) return false;
    let delta='', borrow=0, j=length(before)-1;
    for (let i=length(after)-1; i>=0; i--, j--) {
        let digit=int(substr(after,i,1))-borrow-(j>=0 ? int(substr(before,j,1)) : 0);
        borrow=digit<0 ? 1 : 0;
        delta=(digit+10*borrow)+delta;
    }
    return borrow ? false : replace(delta,/^0+/,'') || '0';
}
function byteDelta(before, after) {
    // Linux exposes unsigned counters. Keep decimal arithmetic even above
    // the signed ucode integer and JSON's interoperable integer ranges.
    if (type(before)!='string' || !match(before,/^[0-9]{1,20}$/) ||
        type(after)!='string' || !match(after,/^[0-9]{1,20}$/)) return null;
    return subtractBytes(before,after);
}
function scaledBytes(bytes, wan, all) {
    // Round down to a whole byte, using decimal long multiplication and
    // division so even a large unsigned delta stays exact and bounded.
    if (wan=='0') return '0';
    if (wan==all) return bytes;
    let digits=[];
    for (let i=0; i<length(bytes); i++) {
        let a=int(substr(bytes,length(bytes)-1-i,1));
        for (let j=0; j<length(wan); j++) {
            let b=int(substr(wan,length(wan)-1-j,1));
            digits[i+j]=(digits[i+j] ?? 0)+a*b;
        }
    }
    let product='', carry=0;
    for (let digit in digits) {
        let sum=digit+carry;
        product=(sum%10)+product;
        carry=int(sum/10);
    }
    if (carry) product=carry+product;
    let remainder='0', result='';
    for (let i=0; i<length(product); i++) {
        let digit=0;
        remainder=(remainder=='0' ? '' : remainder)+substr(product,i,1);
        while (true) {
            let next=subtractBytes(all,remainder);
            if (next===false) break;
            remainder=next;
            digit++;
        }
        result+=digit;
    }
    return replace(result,/^0+/,'') || '0';
}
function accountingSnapshot() {
    const path='../traffic.json';
    let latest=readObject(path,fs.lstat(path)), reading=latest?.accounting;
    let profile=text('profile.sha256');
    // The independently sampled netdev counters must belong to this
    // profile and to the same endpoint on both clocks.
    if (!match(profile,/^[0-9a-f]{64}$/) || reading?.profile!=profile ||
        type(reading.ports)!='object' || !numeric(latest.ts) ||
        !numeric(latest.monotonic)) return null;
    let monotonic=clock(true);
    if (!monotonic) return null;
    let age=monotonic[0]+monotonic[1]/1000000000.0-latest.monotonic, wallAge=now-latest.ts;
    if (wallAge>2 || wallAge<=-1 || age>2 || age<0 ||
        wallAge-age>1.5 || wallAge-age< -1.5) return null;
    return reading;
}
function validSplit(row) {
    if (type(row)!='array' || length(row)!=3 || type(row[0])!='string' ||
        !match(row[0],/^[0-9a-f]{32}$/)) return false;
    for (let i=1; i<3; i++)
        if (type(row[i])!='string' || !match(row[i],/^(0|[1-9][0-9]{0,19})$/) ||
            subtractBytes(row[i],'18446744073709551615')===false) return false;
    return true;
}
function wanBytes(bytes, before, after) {
    if (bytes==null || bytes=='0') return bytes;
    if (!validSplit(before) || !validSplit(after) || before[0]!=after[0]) return null;
    let wan=subtractBytes(before[1],after[1]), all=subtractBytes(before[2],after[2]);
    if (wan===false || all===false || all=='0' || subtractBytes(wan,all)===false) return null;
    return scaledBytes(bytes,wan,all);
}
let accounting=native ? accountingSnapshot() : null;
let accountingPorts={}, aggregatePorts=[], labels=@ND_PORTS@;
for (let label in labels) {
    let base='/sys/class/net/'+label+'/', up=value(base+'carrier');
    let speed=up==1 ? value(base+'speed') : null;
    let link={up:up==1, mbps:speed>0 ? speed : null, duplex:up==1 ? text(base+'duplex') : null, delta:{}};
    if (native) link.carrier=up===1 ? true : up===0 ? false : null;
    let old=prev.ports?.[label], total={}, bytes={};
    for (let k in [...errors,'carrier_changes','rx_bytes','tx_bytes']) {
        let rawCounter=text(base+(k=='carrier_changes' ? k : 'statistics/'+k));
        let v=num(rawCounter);
        let before=prev.totals?.[label]?.[k];
        if (native && (k=='rx_bytes' || k=='tx_bytes')) bytes[k]=rawCounter;
        total[k]=v;
        link.delta[k]=fresh && v!=null && before!=null && v>=before ? v-before : null;
    }
    if (native) {
        let index=value(base+'ifindex'), prior=previousTraffic?.ports?.[label];
        let last=prior?.[4] ?? prior;
        if (label!='lo' && label!='@ND_WAN@' && type(accounting?.aggregate)=='array' &&
            accounting.aggregate[length(aggregatePorts)]===label)
            push(aggregatePorts,label);
        let split=accounting?.ports?.[label];
        split=[validSplit(split?.[0]) ? split[0] : null, validSplit(split?.[1]) ? split[1] : null];
        if (split[0] || split[1]) accountingPorts[label]=split;
        if (!carryTraffic) trafficPorts[label]=[index,bytes.rx_bytes,bytes.tx_bytes,total.carrier_changes];
        if ((carryTraffic || trafficFresh) && index>0 && prior?.[0]==index &&
            !(total.carrier_changes!=null && last[3]!=null && total.carrier_changes<last[3])) {
            let rx=byteDelta(prior[1],bytes.rx_bytes), tx=byteDelta(prior[2],bytes.tx_bytes);
            // Also reject a reset observed after the preview even when the
            // counter has already grown past the original scheduled value.
            if (rx!==false && tx!==false && (!prior[4] ||
                (byteDelta(last[1],bytes.rx_bytes)!==false && byteDelta(last[2],bytes.tx_bytes)!==false))) {
                if (carryTraffic) {
                    let observed=[index,bytes.rx_bytes || last[1],bytes.tx_bytes || last[2],total.carrier_changes ?? last[3]];
                    trafficPorts[label]=[prior[0],prior[1],prior[2],prior[3],observed];
                } else if (rx!=null || tx!=null) {
                    trafficDeltas[label]=[rx,tx];
                    let oldAccounting=previousTraffic?.accounting;
                    let before=oldAccounting?.profile==accounting?.profile ? oldAccounting?.ports?.[label] : null;
                    wanTrafficDeltas[label]=label=='@ND_WAN@' ? [rx,tx] :
                        [wanBytes(rx,before?.[0],split[0]),wanBytes(tx,before?.[1],split[1])];
                }
            }
        }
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
    metric(label+'_errors',[bad],3,'packets',label+' errors increasing (RX '+d.rx_errors+', CRC Errors '+d.rx_crc_errors+', TX '+d.tx_errors+', missed '+d.rx_missed_errors+')',2,3,
           {rule:'errors',label:label+' errors in last interval',valid:fresh});
    metric(label+'_drops',[drops],100,'packets',label+' dropping packets ('+drops+' in last interval)',3,3,
           {rule:'drops',label:label+' dropped in last interval',valid:fresh});
    metric(label+'_flaps',[d.carrier_changes ?? 0],4,'changes',label+' repeated carrier changes ('+d.carrier_changes+')',1,3,
           {rule:'flaps',label:label+' carrier changes in last interval',valid:fresh});
    ports[label]=link;
    totals[label]=total;
}
for (let key in ['@ND_WAN@','@ND_LAN@']) {
    if (!key) continue;
    let p=ports[key], rate=key=='@ND_WAN@' ? @ND_WAN_RATE@ : @ND_LAN_RATE@;
    let role=key=='@ND_WAN@' ? 'WAN' : 'LAN uplink';
    let link=p.up ? (p.mbps ?? 'unknown')+' Mbps / '+p.duplex : 'down';
    watch(key+'_link', !p.up || ((rate>0 && p.mbps!=rate) || p.duplex!='full'),
          role+' '+key+' expected '+(rate>0 ? rate+' Mbps' : 'a link')+' full duplex, observed '+link,2,null,
          {rule:'link',severity:p.up ? 'warning' : 'critical',evidence:role+' '+key+' carrier '+link});
}
let a=probes.cf, b=probes.google, any4=a.received+b.received>0;
let any6=(probes.cf6?.received ?? 0)+(probes.google6?.received ?? 0)>0;
let v6seen=!!(prev.v6seen || any6);
let testable=ports['@ND_WAN@'].up && route4;
let https=value(tmp+'https');
let noPing=https==1 ? 'Both IPv4 ping targets failed but HTTPS worked. Check ICMP filtering.' :
           (https==0 ? 'Both WAN IPv4 ping targets and a fallback HTTPS request failed.' :
                       'Neither WAN IPv4 ping target replied.');
watch('wan_route', ports['@ND_WAN@'].up ? !route4 : null, 'No IPv4 default route on @ND_WAN@',2,null,
      {family:'ipv4',severity:'critical',evidence:'WAN carrier up · IPv4 default route '+(route4 ? 'present' : 'missing')});
// One reply disproves a two-target outage. Silence is only evidence when
// both commands actually sent packets, or a known IPv6 route disappeared.
let failed4=any4 ? false : (a.sent && b.sent ? true : null);
let failed6=!route6 ? true : (any6 ? false : (probes.cf6.sent && probes.google6.sent ? true : null));
function replies(probe) { return probe ? probe.received+'/'+probe.sent : 'unavailable'; }
let lanAvailable=!'@ND_LAN@' || ports['@ND_LAN@']?.up;
function lanEvidence(probe) {
    if (!probe?.sent) return '';
    if (lanAvailable && probe.received==probe.sent)
        return ' · Local AP stayed reachable ('+replies(probe)+'), so check the WAN path';
    if (!probe.received) return ' · AP also had no replies. Check LAN uplink and AP';
    return ' · Local AP '+replies(probe)+' replies';
}
watch('wan_v4', testable ? failed4 : null,noPing,2,null,
      {family:'ipv4',severity:https==1 ? 'warning' : 'critical',
       evidence:'WAN carrier and IPv4 route present · Cloudflare '+replies(a)+', Google '+replies(b)+' replies'
                +(https==null ? '' : ' · HTTPS fallback '+(https ? 'succeeded' : 'failed'))+(failed4 ? lanEvidence(probes.ap) : '')});
watch('wan_v6', v6seen && testable && any4 ? failed6 : null, 'IPv6 previously worked. Check route and both IPv6 probe targets.',5,null,
      {family:'ipv6',severity:'critical',evidence:'IPv4 ping replied · IPv6 default route '+(route6 ? 'present' : 'missing')
        +(route6 ? ' · Cloudflare '+replies(probes.cf6)+', Google '+replies(probes.google6)+' replies' : '')
        +(failed6 ? lanEvidence(probes.ap6) : '')});
watch('ap', @ND_AP_ENABLED@ && lanAvailable && probes.ap.sent ? !probes.ap.received : null,
      'Access point IPv4 address unreachable over @ND_BRIDGE@',3,null,
      {family:'ipv4',evidence:'LAN bridge @ND_BRIDGE@ · AP '+replies(probes.ap)+' IPv4 replies'});
watch('ap6', lanAvailable && probes.ap6?.sent ? !probes.ap6.received : null,
      'Access point IPv6 address unreachable over @ND_BRIDGE@',3,null,
      {family:'ipv6',evidence:'LAN bridge @ND_BRIDGE@ · AP '+replies(probes.ap6)+' IPv6 replies'});
let wan=ports['@ND_WAN@'];
function wanLoad() {
    let loaded=[];
    for (let side in ['download','upload']) {
        let capacity=alertContext?.['wan_'+side+'_mbps'];
        let rate=wan[side=='download' ? 'rx_mbps' : 'tx_mbps'];
        if (capacity>0 && rate!=null && rate>=0.85*capacity)
            push(loaded,side+' '+int(100*rate/capacity)+'%');
    }
    return length(loaded) ? ' · WAN averaged '+join(', ',loaded)+' of plan speed. Check for congestion' : '';
}
function qualityMetrics(ipv6, a, b, ap, available) {
    let suffix=ipv6 ? '6' : '', version=ipv6 ? 'IPv6' : 'IPv4';
    let quality={family:ipv6 ? 'ipv6' : 'ipv4',wan:true,valid:available && !busy,
                 context:lanEvidence(ap)+wanLoad()};
    let targets=' (Cloudflare / Google)';
    if (!ipv6 || rules?.loss6?.enabled)
        metric('loss'+suffix,[a?.loss_pct,b?.loss_pct],20,'%','Both '+version+' targets losing at least 20% of probes',3,null,
               {...quality,label:version+' loss'+targets});
    if (!ipv6 || rules?.latency6?.enabled)
        metric('latency'+suffix,[a?.avg_ms,b?.avg_ms],50,'ms','Both '+version+' targets averaging over 50 ms',3,null,
               {...quality,strict:true,label:version+' latency'+targets});
    if (!ipv6 || rules?.jitter6?.enabled)
        metric('jitter'+suffix,[a?.jitter_ms,b?.jitter_ms],20,'ms','Both '+version+' targets have over 20 ms jitter',3,null,
               {...quality,strict:true,label:version+' jitter'+targets});
}
qualityMetrics(false,a,b,probes.ap,testable && any4);
let testable6=wan.up && route6 && any6;
qualityMetrics(true,probes.cf6,probes.google6,probes.ap6,testable6);
let goodDNS=filter(values(checks), result=>result.ok);
let attemptedDNS=filter(values(checks), result=>result.sent>0);
watch('dns',any4 && length(attemptedDNS)==3 ? !length(goodDNS) : null, 'All three local DNS checks failed while IPv4 ping works',3,null,
      {family:'ipv4',severity:'critical',evidence:'IPv4 ping replied · '+length(goodDNS)+' of 3 A lookup targets answered'});
metric('slow_dns',map(values(checks),v=>v.elapsed_ms),500,'ms','All three local DNS checks taking at least 500 ms',3,null,
       {family:'ipv4',label:'A lookup (OpenWrt / Google / Cloudflare)',valid:any4 && length(goodDNS)==3});
if (rules?.dns6?.enabled || rules?.slow_dns6?.enabled) {
    let good6=filter(values(checks6),result=>result.ok);
    let resolved6=filter(values(checks6),result=>result.ok || result.nodata>0);
    let tried6=filter(values(checks6),result=>result.sent>0 || result.nodata>0);
    if (rules?.dns6?.enabled)
        watch('dns6',testable6 && length(tried6)==3 ? !length(resolved6) : null,
              'All three local AAAA checks failed while IPv6 ping works',3,null,
              {family:'ipv6',severity:'critical',evidence:'IPv6 ping replied · '+length(resolved6)+' of 3 AAAA lookup targets answered'});
    if (rules?.slow_dns6?.enabled)
        metric('slow_dns6',map(values(checks6),v=>v.elapsed_ms),500,'ms','All three local AAAA checks taking at least 500 ms',3,null,
               {family:'ipv6',label:'AAAA lookup (OpenWrt / Google / Cloudflare)',valid:testable6 && length(good6)==3});
}
for (let key in ['loss6','latency6','jitter6','dns6','slow_dns6'])
    if (!rules?.[key]?.enabled) delete active[key];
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
metric('cpu_load',[cpu_pct],90,'%','CPU busy at least 90% across all cores',5,null,{label:'CPU across all cores'});
metric('cpu',[cpu],90,'°C','CPU package at or above 90 C',5,null,{label:'CPU package'});
metric('nvme',[nvme],75,'°C','NVMe at or above 75 C',5,null,{label:'NVMe temperature'});
metric('conntrack',[ct_pct],80,'%','Connection tracking at or above 80%',3,null,{label:'Connection tracking utilization'});
metric('memory',[available],memoryFloor,'MiB','Under '+memoryFloor+' MiB RAM available',5,null,{label:'RAM available',low:true});
metric('disk',[free],@ND_MIN_DISK_MIB@,'MiB','Low free space on history storage',3,null,
       {label:'Free space on history storage',low:true,valid:persistent});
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
let sinceTest=now-(lastSuccess ?? speedObservedSince);
watch('speedtest',@ND_SPEEDTEST@ ? sinceTest>=27*3600 : null,
      'No new successful daily speed test recorded in 27 hours',2,null,
      {evidence:lastSuccess==null ? 'No successful speed test found since monitoring began'
        : 'Last successful test '+int(sinceTest/3600)+' hours ago'});
let sample={wan_interface:"@ND_WAN@",ts:now, route4, route6, https_fallback:https, speedtest_running:!!busy,
            ports, changes, probes, dns:checks, dns6:checks6, system:sys};
if (native) {
    // Record the scope of the LAN probes, including the bridge for
    // link-local IPv6. A new AP must not inherit the previous one's data.
    sample.lan_bridge='@ND_BRIDGE@';
    sample.ap_id=@ND_AP_ENABLED@ ? '@ND_AP_IP@' : null;
    sample.ap6_id=@ND_AP_IPV6_ENABLED@ ? '@ND_AP_IPV6@' : null;
    sample.startup=startup;
    sample.port_delta_from=fresh ? prev.ts : null;
    sample.traffic_usage={v:1,from:trafficFresh ? previousTraffic.ts : null,ports:trafficDeltas,wan:wanTrafficDeltas};
    if (type(accounting?.aggregate)=='array' && length(aggregatePorts)==length(accounting.aggregate))
        sample.traffic_aggregate=aggregatePorts;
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
if (native) {
    state.timing=timing;
    state.signatures=signatures;
    state.brief=briefState;
    state.traffic_baseline=carryTraffic ? {...previousTraffic,ports:trafficPorts} :
                            {ts:now,boot,uptime,ports:trafficPorts,
                             accounting:accounting ? {profile:accounting.profile,ports:accountingPorts} : null};
}
// A restart after committing the state must not strand a notification.
if (native && length(alerts))
    write('alerts.pending.json',{host:'@ND_HOST@',events:alerts});
write('state.json',state);
write('status.json',report);
for (let e in alerts) printf('netdiag %s %s %s\n',e.action,e.key,e.message);
