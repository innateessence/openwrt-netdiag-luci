// Rolling, fixed-size history for LuCI. Only the collector writes the source.
import * as fs from 'fs';
const history = ARGV[0] ?? '@ND_HISTORY_DIR@';
const dir = ARGV[1] ?? '@ND_CHART_DIR@';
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
    let t=row.ts, p=row.probes, s=row.system, w=row.ports ? row.ports[row.wan_interface ?? '@ND_WAN@'] : null;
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
