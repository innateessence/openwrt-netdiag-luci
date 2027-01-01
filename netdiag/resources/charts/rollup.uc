// Rolling, fixed-size history for LuCI. Only the collector writes the source.
import * as fs from 'fs';
const history = replace(ARGV[0] ?? '@ND_HISTORY_DIR@', /\/+$/, '');
const dir = replace(ARGV[1] ?? '@ND_CHART_DIR@', /\/+$/, '');
const profile = '@ND_PROFILE@';
const native = @ND_NATIVE@;
const interfaces = @ND_PORTS@;
const now=time();
// A slow rollup can cross a minute boundary. Anchor the graph to the
// completed collector sample, as the live summaries do.
const through=native && match(ARGV[3] ?? '',/^[0-9]{1,12}$/) ? int(ARGV[3],10) : now;
const spans={ day:[300,288], week:[3600,168], month:[10800,240] };
if (native) spans.hour=[60,60];
const historyName=/^[0-9]{4}-[0-9]{2}-[0-9]{2}[.]jsonl$/;
// Row columns 4–23 retain the v2 layout. The next seven are IPv6 jitter,
// loss and AAAA query times. Columns 31–35 hold failures and sample counts.
// Native charts append AP IPv6 latency, jitter and loss at 36–38 and the
// IPv4 sample count at 39 so subranges can use their own denominator.
// 40 contains sent/reply pairs in Cloudflare, Google, AP order (IPv4 then
// IPv6). 41 counts measured batches for each family’s latency, jitter, loss
// and DNS, followed by traffic, temperature and utilization.
const indexes=native ? 30 : 27;
const lossSlots=[6,7,8,22,23,29]; // Offsets in sums/counts, before the row prefix.
const metricGroups=11;
function stamp(sec) {
    let d=gmtime(sec);
    return sprintf('%04d-%02d-%02d',d.year,d.mon,d.mday);
}
function dateStart(name) {
    let day=substr(name,0,10), parts=split(day,'-');
    let start=timegm({year:+parts[0],mon:+parts[1],mday:+parts[2]});
    return start!=null && stamp(start)==day ? start : null;
}
function write(name, obj) {
    let s=sprintf('%J\n',obj);
    if (name!='index') assert(length(s)<248000, 'Chart response exceeds budget');
    let p=dir+'/'+name+'.json', f=fs.open(p+'.tmp','w');
    assert(f,'Could not open '+name);
    let count=f.write(s);
    assert(f.close() && count==length(s) && fs.rename(p+'.tmp',p),'Could not write '+name);
}
let root=fs.lstat(dir);
assert(root?.type=='directory' && root.uid==0 && root.mode==448,'Unsafe chart directory');
let historyRoot=fs.lstat(history);
let historyList=historyRoot?.type=='directory' ? fs.lsdir(history) : null;
function identity(st) { return sprintf('%d:%d:%d',st.dev.major,st.dev.minor,st.inode); }
// Versions 5 (legacy) and 6 (native) use weighted denominators. Rebuild
// older caches from raw rows, even when all source files are unchanged.
const source={path:history,metrics:native ? 6 : 5,profile,identity:historyList ? identity(historyRoot) : null};
function counter(n) { return type(n)=='int' && n>=0; }
function number(n) { return (type(n)=='int' || type(n)=='double') && n>=-1e30 && n<=1e30; }
function validPorts(links, minute) {
    if (type(links)!='object' || length(keys(links))>128) return false;
    for (let port, point in links) {
        if (!match(port,/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$/) ||
            type(point)!='array' || length(point)!=11 || point[0]!=minute)
            return false;
        for (let v in point)
            if (v!=null && (!number(v) || v<0)) return false;
    }
    return true;
}
function validIndex(c) {
    if (type(c)!='object' || type(c.version)!='int' || c.version<1 || c.version>3 ||
        !counter(c.at) || (c.version<3 && !counter(c.skipped)) ||
        (c.recoveredAt!=null && !counter(c.recoveredAt)) || type(c.series)!='object' ||
        type(c.files)!='object' || length(keys(c.files))>32)
        return false;
    if (c.version>=2 && (type(c.source)!='object' || type(c.source.path)!='string' ||
        type(c.source.profile)!='string' || (c.source.identity!=null && type(c.source.identity)!='string')))
        return false;
    for (let name, info in c.files) {
        if (!match(name,historyName) || type(info)!='object') return false;
        if (c.version==3) {
            let start=dateStart(name);
            if (start==null || type(info.identity)!='string' || !counter(info.size) ||
                !counter(info.mtime) || !counter(info.ctime) || !counter(info.skipped) ||
                (info.revisit!=null && (!counter(info.revisit) || info.revisit<start || info.revisit>=start+86400)))
                return false;
            continue;
        }
        if (!counter(info.pos)) return false;
        if (c.version==1 && type(info.inode)!='int') return false;
        if (c.version==2 && (type(info.identity)!='string' || !counter(info.size) || info.pos>info.size ||
            !counter(info.mtime) || !counter(info.ctime) || type(info.checkpoint)!='array' ||
            length(info.checkpoint)!=3 || length(filter(info.checkpoint,s=>type(s)=='string' && length(s)<=96))!=3))
            return false;
    }
    for (let name, spec in spans) {
        let series=c.series[name];
        if (name=='hour' && c.source?.metrics!=4 && c.source?.metrics!=6) continue;
        if (type(series)!='object' || length(keys(series))>spec[1]+1) return false;
        for (let key, b in series) {
            if (!match(key,/^[0-9]+$/) || +key%spec[0] || type(b)!='object' || !counter(b.n) || !b.n ||
                !counter(b.failed) || b.failed>b.n || !counter(b.dns) || b.dns>b.n ||
                type(b.sums)!='array' || type(b.counts)!='array' ||
                length(b.sums)!=length(b.counts) || length(b.sums)>indexes)
                return false;
            if (name=='hour' && b.links!=null && !validPorts(b.links,+key)) return false;
            if (b.trimmed!=null && type(b.trimmed)!='bool') return false;
            if (c.source?.metrics>=3 &&
                (!counter(b.probes4) || b.probes4>b.n || b.failed>b.probes4 ||
                 !counter(b.probes6) || b.probes6>b.n || !counter(b.failed6) || b.failed6>b.probes6 ||
                 !counter(b.queries6) || b.queries6>b.n || !counter(b.dns6) || b.dns6>b.queries6 ||
                 !counter(b.queries4) || b.queries4>b.n || b.dns>b.queries4))
                return false;
            let weighted=c.source?.metrics>=5;
            if (weighted) {
                if (type(b.coverage)!='array' || length(b.coverage)!=metricGroups) return false;
                for (let n in b.coverage)
                    if (!counter(n) || n>b.n) return false;
            }
            for (let i=0; i<length(b.counts); i++) {
                let count=b.counts[i], total=b.sums[i];
                if (count==null ? total!=null :
                    (!counter(count) || !count || count>b.n*(weighted ? 60 : 1) || !number(total)))
                    return false;
                if (weighted && count!=null && index(lossSlots,i)>=0 &&
                    (!counter(total) || total>count)) return false;
            }
        }
    }
    return true;
}
let indexPath=dir+'/index.json', indexStat=fs.lstat(indexPath), cache, recoveredAt;
if (indexStat?.type=='file' && indexStat.size<=1048576) {
    try { cache=json(fs.readfile(indexPath,1048576)); } catch (err) {}
}
// Versions 1 and 2 used byte cursors and rebuild on upgrade.
if (!validIndex(cache)) {
    if (indexStat) {
        recoveredAt=now;
        if (fs.rename(indexPath,indexPath+'.invalid'))
            warn('netdiag quarantined invalid or unreadable chart index');
        else
            warn('netdiag could not quarantine chart index: '+fs.error());
    }
    cache=null;
}
function rebuild() {
    let series={};
    for (let name in keys(spans)) {
        fs.unlink(dir+'/'+name+'.json');
        series[name]={};
    }
    return {version:3,source,files:{},series,
            recoveredAt:cache?.recoveredAt ?? recoveredAt};
}
if (!cache || cache.version!=3 || cache.source.path!=source.path || cache.source.identity!=source.identity ||
    cache.source.metrics!=source.metrics || cache.source.profile!=profile || cache.at>through || through-cache.at>31*86400)
    cache=rebuild();

let edges={};
for (let name, spec in spans) {
    let t=int(through/spec[0])*spec[0];
    edges[name]=t-spec[0]*(spec[1]-1);
    for (let k in keys(cache.series[name]))
        if (+k<edges[name] || +k>t) delete cache.series[name][k];
}
function measured(probe) {
    return counter(probe?.sent) && probe.sent>0 && probe.sent<=60 &&
           counter(probe.received) && probe.received<=probe.sent;
}
// Build weighted numerators once per record, then add them to each span.
// Loss keeps integer counts until rendering so the chart and its totals
// agree even across changes in the probe interval.
function point(batch, group, slot, value, weight) {
    if (!number(value) || value<0 || value>1e15 || !weight) return;
    batch.sums[slot]=value*weight;
    batch.counts[slot]=weight;
    batch.seen[group]=true;
}
function ping(batch, p, group, latency, jitter, loss) {
    if (!p) return;
    if (measured(p)) {
        batch.sums[loss]=p.sent-p.received;
        batch.counts[loss]=p.sent;
        batch.seen[group+2]=true;
    } else if (native && p.sent!=null) {
        return; // Malformed counts or a probe which never ran.
    }
    // Expiring the loss metric removes sent and received. Timings with
    // no original RTT count still represent one valid batch mean.
    let n=p.rtt_samples ?? p.received;
    let weighted=counter(n) && n<=60 && n>0;
    if (native && n!=null && !weighted) return;
    if (p.received!=null && n>p.received) return;
    point(batch,group,latency,p.avg_ms,weighted ? n : 1);
    point(batch,group+1,jitter,p.jitter_ms,weighted ? n-1 : 1);
}
function dns(batch, checks, group, start) {
    let attempts=0, successes=0, i=start;
    for (let domain in ['openwrt','google','cloudflare']) {
        let item=checks?.[domain], slot=i++;
        if (type(item?.ok)!='bool') continue; // Includes AAAA NODATA.
        if (item.sent!=null && (!measured(item) || item.ok!=(item.received>0))) continue;
        batch.seen[group]=true;
        attempts++;
        if (item.ok) {
            successes++;
            point(batch,group,slot,item.elapsed_ms,item.received ?? 1);
        }
    }
    // Incomplete tests and legacy two-domain samples cannot prove an outage.
    return attempts==3 ? successes==0 : null;
}
// Port history only needs one point per minute. A quick startup sample
// should not erase deltas already measured within the same minute.
function collectPorts(bucket, ports, minute) {
    if (type(ports)!='object') return;
    if (!bucket.links) bucket.links={};
    for (let name in interfaces) {
        let p=ports[name];
        if (type(p)!='object') continue;
        let d=p.delta, point=[minute,p.rx_mbps,p.tx_mbps,d?.rx_errors,d?.tx_errors,
            d?.rx_dropped,d?.tx_dropped,d?.rx_crc_errors,d?.rx_missed_errors,
            d?.carrier_changes,p.mbps];
        let old=bucket.links[name];
        for (let i=1; i<length(point); i++) {
            let value=point[i];
            if (!number(value) || value<0) point[i]=i==10 ? null : old?.[i];
            else if (i>=3 && i<=9) point[i]+=(old?.[i] ?? 0);
        }
        bucket.links[name]=point;
    }
}
function accumulate(row, start) {
    let t=row.ts, p=row.probes, s=row.system;
    if (!counter(t) || t<start || t>=start+86400 || type(p?.cf)!='object' ||
        type(p.google)!='object' || type(s)!='object')
        return false;
    if (t>through) return t; // Revisit this date when the earliest pending row is due.
    if (t<edges.month || (native && row.startup===true)) return true;
    let batch={sums:[],counts:[],seen:[]};
    let wan=!native || row.wan_interface==null || row.wan_interface==='@ND_WAN@';
    let ping4=wan && measured(p.cf) && measured(p.google);
    let ping6=wan && measured(p.cf6) && measured(p.google6);
    if (wan) {
        ping(batch,p.cf,0,0,3,6);
        ping(batch,p.google,0,1,4,7);
        ping(batch,p.cf6,4,18,20,22);
        ping(batch,p.google6,4,19,21,23);
        let w=row.ports?.[row.wan_interface ?? '@ND_WAN@'];
        point(batch,8,12,w?.rx_mbps,1);
        point(batch,8,13,w?.tx_mbps,1);
    }
    // Legacy native rows have no AP identity. Keep the rest of each row
    // without attributing an unknown AP's readings to the current address.
    if (!native || (row.lan_bridge==='@ND_BRIDGE@' && @ND_AP_ENABLED@ && row.ap_id==='@ND_AP_IP@'))
        ping(batch,p.ap,0,2,5,8);
    if (native && row.lan_bridge==='@ND_BRIDGE@' && @ND_AP_IPV6_ENABLED@ && row.ap6_id==='@ND_AP_IPV6@')
        ping(batch,p.ap6,4,27,28,29);
    let dns4=dns(batch,row.dns,3,9), dns6=dns(batch,row.dns6,7,24);
    point(batch,9,14,s.cpu_c,1);
    point(batch,9,15,s.nvme_c,1);
    point(batch,10,16,s.cpu_busy_pct,1);
    point(batch,10,17,s.conntrack_pct,1);
    for (let name,spec in spans) {
        if (t<edges[name]) continue;
        let key=''+(int(t/spec[0])*spec[0]);
        let b=cache.series[name][key];
        if (!b) b=cache.series[name][key]={n:0,sums:[],counts:[],coverage:[0,0,0,0,0,0,0,0,0,0,0],failed:0,dns:0,
                                           failed6:0,dns6:0,probes4:0,probes6:0,queries6:0,queries4:0};
        b.n++;
        if (name=='hour') collectPorts(b,row.ports,+key);
        if (ping4) {
            b.probes4++;
            if (!p.cf.received && !p.google.received) b.failed++;
        }
        if (ping6) {
            b.probes6++;
            if (!p.cf6.received && !p.google6.received) b.failed6++;
        }
        if (dns4!=null) b.queries4++;
        if (dns6!=null) b.queries6++;
        if (dns4) b.dns++;
        if (dns6) b.dns6++;
        for (let i=0; i<length(batch.seen); i++)
            if (batch.seen[i]) b.coverage[i]++;
        for (let i=0; i<length(batch.counts); i++) {
            if (!batch.counts[i]) continue;
            b.sums[i]=(b.sums[i] ?? 0)+batch.sums[i];
            b.counts[i]=(b.counts[i] ?? 0)+batch.counts[i];
        }
    }
    return true;
}
const earliest=stamp(edges.month), latest=stamp(through);
let files=sort(filter(historyList ?? [], f=>match(f,historyName) && substr(f,0,10)>=earliest &&
                      substr(f,0,10)<=latest && dateStart(f)!=null));
let stats={};
for (let name in files) {
    let st=fs.lstat(history+'/'+name);
    if (st?.type=='file') stats[name]=st;
}
function unchanged(st, info) {
    // ucode exposes timestamps in whole seconds. Recheck if the file changed
    // in or after the second when the last rollup began.
    return info && info.identity==identity(st) && info.size==st.size &&
        info.mtime==st.mtime && info.ctime==st.ctime && info.ctime<cache.at &&
        (info.revisit==null || info.revisit>through);
}
function discardDate(name) {
    let start=dateStart(name);
    // Every bucket width divides 86400, so a bucket belongs to one UTC date.
    for (let span in keys(spans)) {
        let series=cache.series[span];
        for (let k in keys(series))
            if (+k>=start && +k<start+86400) delete series[k];
    }
    delete cache.files[name];
}
for (let name in keys(cache.files)) {
    if (substr(name,0,10)<earliest) delete cache.files[name];
    else if (!stats[name]) discardDate(name);
}
for (let name in files) {
    let st=stats[name], info=cache.files[name];
    if (!st || unchanged(st,info)) continue;
    if (info) discardDate(name);
    let f=fs.open(history+'/'+name,'r');
    if (!f) continue;
    let start=dateStart(name), pos=0, skipped=0, revisit=null;
    while (pos<st.size) {
        let line=f.read('line');
        if (!line || substr(line,-1)!='\n' || f.tell()>st.size) break;
        pos=f.tell();
        try {
            let result=accumulate(json(line),start);
            if (type(result)=='int') revisit=min(revisit ?? result,result);
            else if (!result) skipped++;
        } catch (err) { skipped++; }
    }
    f.close();
    cache.files[name]={identity:identity(st),size:st.size,mtime:st.mtime,ctime:st.ctime,skipped,revisit};
}
let skipped=0;
for (let info in values(cache.files)) skipped+=info.skipped;
// The rpcd file reader has a fixed response budget. Keep whole minutes,
// newest first, and give every port the same cutoff. The raw history and
// the other hourly curves are untouched, even on a 128-interface router.
function attachPorts(chart) {
    chart.ports={};
    chart.port_slots=60;
    let budget=246000-length(sprintf('%J',chart));
    for (let i=59; i>=0; i--) {
        let bucket=cache.series.hour[''+(edges.hour+i*60)];
        if (!bucket) continue;
        if (bucket.trimmed) budget=-1;
        else if (!bucket.links) continue;
        else budget-=length(sprintf('%J',bucket.links));
        if (budget<0) {
            delete bucket.links;
            bucket.trimmed=true;
            chart.port_slots=min(chart.port_slots,59-i);
            continue;
        }
        for (let name, point in bucket.links) {
            if (!chart.ports[name]) chart.ports[name]=[];
            unshift(chart.ports[name],point);
        }
    }
}
function mean(bucket, slot) {
    let n=bucket.counts[slot];
    if (!n) return null;
    let scale=index(lossSlots,slot)>=0 ? 100.0 : 1.0;
    let format=(slot==12 || slot==13) ? '%.6f' : '%.2f';
    return +sprintf(format,bucket.sums[slot]*scale/n);
}
function packets(bucket) {
    let totals=[];
    for (let slot in lossSlots) {
        let sent=bucket.counts[slot] ?? 0;
        push(totals,sent,sent-(bucket.sums[slot] ?? 0));
    }
    return totals;
}
for (let name, spec in spans) {
    let rows=[], probes4=0;
    for (let i=0; i<spec[1]; i++) {
        let t=edges[name]+i*spec[0], x=cache.series[name][''+t];
        if (!x) continue;
        probes4+=x.probes4;
        let out=[t,x.n,x.failed,x.dns];
        for (let j=0; j<27; j++) push(out,mean(x,j));
        push(out,x.failed6,x.dns6,x.probes6,x.queries6,x.queries4);
        for (let j=27; j<indexes; j++) push(out,mean(x,j));
        if (native) push(out,x.probes4,packets(x),x.coverage);
        push(rows,out);
    }
    let chart={version:3,profile:ARGV[2] ? json(ARGV[2]) : null,at:through,start:edges[name],step:spec[0],slots:spec[1],rows,skipped,probes4,
               index_recovered_at:cache.recoveredAt,history_available:!!historyList};
    if (name=='hour') attachPorts(chart);
    write(name,chart);
}
cache.at=through;
write('index',cache);
