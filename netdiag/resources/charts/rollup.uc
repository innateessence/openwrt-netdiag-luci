// Rolling, fixed-size history for LuCI. Only the collector writes the source.
import * as fs from 'fs';
const history = replace(ARGV[0] ?? '@ND_HISTORY_DIR@', /\/+$/, '');
const dir = replace(ARGV[1] ?? '@ND_CHART_DIR@', /\/+$/, '');
const profile = '@ND_PROFILE@';
const now=time();
const spans={ day:[300,288], week:[3600,168], month:[10800,240] };
const historyName=/^[0-9]{4}-[0-9]{2}-[0-9]{2}[.]jsonl$/;
const indexes=20;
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
const source={path:history,metrics:2,profile,identity:historyList ? identity(historyRoot) : null};
function counter(n) { return type(n)=='int' && n>=0; }
function number(n) { return (type(n)=='int' || type(n)=='double') && n>=-1e30 && n<=1e30; }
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
        if (type(series)!='object' || length(keys(series))>spec[1]+1) return false;
        for (let key, b in series) {
            if (!match(key,/^[0-9]+$/) || +key%spec[0] || type(b)!='object' || !counter(b.n) || !b.n ||
                !counter(b.failed) || b.failed>b.n || !counter(b.dns) || b.dns>b.n ||
                type(b.sums)!='array' || type(b.counts)!='array' ||
                length(b.sums)!=length(b.counts) || length(b.sums)>indexes)
                return false;
            for (let i=0; i<length(b.counts); i++)
                if (b.counts[i]==null ? b.sums[i]!=null :
                    (!counter(b.counts[i]) || !b.counts[i] || b.counts[i]>b.n || !number(b.sums[i])))
                    return false;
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
    for (let name in keys(spans)) fs.unlink(dir+'/'+name+'.json');
    return {version:3,source,files:{},series:{day:{},week:{},month:{}},
            recoveredAt:cache?.recoveredAt ?? recoveredAt};
}
if (!cache || cache.version!=3 || cache.source.path!=source.path || cache.source.identity!=source.identity ||
    cache.source.metrics!=source.metrics || cache.source.profile!=profile || cache.at>now || now-cache.at>31*86400)
    cache=rebuild();

let edges={};
for (let name, spec in spans) {
    let t=int(now/spec[0])*spec[0];
    edges[name]=t-spec[0]*(spec[1]-1);
    for (let k in keys(cache.series[name]))
        if (+k<edges[name] || +k>t) delete cache.series[name][k];
}
function accumulate(row, start) {
    let t=row.ts, p=row.probes, s=row.system, w=row.ports ? row.ports[row.wan_interface ?? '@ND_WAN@'] : null;
    if (!counter(t) || t<start || t>=start+86400 || type(p?.cf)!='object' ||
        type(p.google)!='object' || type(s)!='object')
        return false;
    if (t>now) return t; // Revisit this date when the earliest pending row is due.
    if (t<edges.month) return true;
    let v=[p.cf.avg_ms,p.google.avg_ms,p.ap?.avg_ms,
           p.cf.jitter_ms,p.google.jitter_ms,p.ap?.jitter_ms,
           p.cf.loss_pct,p.google.loss_pct,p.ap?.loss_pct,
           row.dns?.openwrt?.ok ? row.dns.openwrt.elapsed_ms : null,
           row.dns?.google?.ok ? row.dns.google.elapsed_ms : null,
           row.dns?.cloudflare?.ok ? row.dns.cloudflare.elapsed_ms : null,
           w?.rx_mbps,w?.tx_mbps,s.cpu_c,s.nvme_c,s.cpu_busy_pct,s.conntrack_pct,
           p.cf6?.avg_ms,p.google6?.avg_ms];
    for (let name,spec in spans) {
        if (t<edges[name]) continue;
        let key=''+(int(t/spec[0])*spec[0]);
        let b=cache.series[name][key];
        if (!b) b=cache.series[name][key]={n:0,sums:[],counts:[],failed:0,dns:0};
        b.n++;
        if (!p.cf.received && !p.google.received) b.failed++;
        // Earlier releases probed a different pair. Only count confirmed
        // three-target failures and never reassign old timings to a new host.
        if (row.dns?.openwrt?.ok===false && row.dns?.google?.ok===false &&
            row.dns?.cloudflare?.ok===false) b.dns++;
        for (let i=0; i<length(v); i++) {
            if (!number(v[i]) || v[i]<-1e15 || v[i]>1e15) continue;
            b.sums[i]=(b.sums[i] ?? 0)+v[i];
            b.counts[i]=(b.counts[i] ?? 0)+1;
        }
    }
    return true;
}
const earliest=stamp(edges.month), latest=stamp(now);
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
        (info.revisit==null || info.revisit>now);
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
for (let name, spec in spans) {
    let rows=[];
    for (let i=0; i<spec[1]; i++) {
        let t=edges[name]+i*spec[0], x=cache.series[name][''+t];
        if (!x) continue;
        let out=[t,x.n,x.failed,x.dns];
        for (let j=0; j<indexes; j++)
            push(out,x.counts[j] ? +sprintf((j==12 || j==13) ? '%.6f' : '%.2f',x.sums[j]*1.0/x.counts[j]) : null);
        push(rows,out);
    }
    write(name,{version:2,profile:ARGV[2] ? json(ARGV[2]) : null,at:now,start:edges[name],step:spec[0],slots:spec[1],rows,skipped,
                index_recovered_at:cache.recoveredAt,history_available:!!historyList});
}
cache.at=now;
write('index',cache);
