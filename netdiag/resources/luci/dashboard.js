'use strict';
'require view';
'require fs';
'require poll';

let cfg;
const configFile='@ND_DASHBOARD_CONFIG@';
const statusFile='@ND_STATUS_FILE@';
const native=configFile==='/etc/netdiag/config.json';
const trafficFile='/tmp/netdiag-app/traffic.json';
const serviceFile='/tmp/netdiag-app/service.json';
const periods={day:'24h',week:'7d',month:'30d'};
const files={day:'@ND_CHART_DIR@day.json',week:'@ND_CHART_DIR@week.json',month:'@ND_CHART_DIR@month.json'};
const charts={
  Latency:['ms',4,'Cloudflare','Google','AP'],
  Jitter:['ms',7,'Cloudflare','Google','AP'],
  Loss:['%',10,'Cloudflare','Google','AP'],
  DNS:['ms',13,'openwrt.org','google.com','cloudflare.com'],
  Traffic:['Mb/s',16,'WAN download','WAN upload'],
  Temperature:['°C',18,'CPU','NVMe'],
  Utilization:['%',20,'CPU','Conntrack']
};
const ipv6Charts={
  Latency:['ms',22,'Cloudflare','Google'],
  Jitter:['ms',24,'Cloudflare','Google'],
  Loss:['%',26,'Cloudflare','Google'],
  DNS:['ms',28,'openwrt.org','google.com','cloudflare.com']
};
// Counter rates, link speeds and historical measurements are stored in Mb/s.
const rateFactors={'Kb/s':1000,'KB/s':125,'Mb/s':1,'MB/s':1/8,'Gb/s':1/1000,'GB/s':1/8000};
const refreshChoices=['0','5','10','30','60'];
const unitChoices=['Auto',...Object.keys(rateFactors)];
let trafficUnit='Auto';

function unitFor(mbps) {
 if(trafficUnit!=='Auto')return trafficUnit;
 const bytes=cfg?.traffic_auto_base==='bytes';
 const amount=mbps/(bytes?8:1);
 const prefix=amount>=1000?'G':amount>=1?'M':amount>=0.001?'K':'';
 return prefix+(bytes?'B/s':'b/s');
}
function chartUnit(history) {
 // A common scale keeps simultaneous download and upload lines comparable.
 let peak=0;
 for(const r of history?.rows||[])for(const v of [r[16],r[17]])if(Number.isFinite(v))peak=Math.max(peak,v);
 return unitFor(peak);
}

function preference(key,options,fallback) {
 try {
  const value=window.localStorage.getItem('netdiag.'+key);
  if(options.includes(value))return value;
 }catch(err){ /* Storage can be disabled. The controls still work for this visit. */ }
 return fallback;
}
function remember(key,value) {
 try {window.localStorage.setItem('netdiag.'+key,value);}catch(err){}
}
function selectControl(label,values,selected,change) {
 const field=el('select','');
 field.setAttribute('aria-label',label);
 for(const [value,text] of values) {
  const option=el('option','',text);
  option.value=value;
  field.append(option);
 }
 field.value=selected;
 field.addEventListener('change',()=>change(field.value));
 return sp('selector',field,ico('chevron'));
}
function rate(mbps,unit=unitFor(mbps)) {
 if(!Number.isFinite(mbps))return null;
 return mbps*(rateFactors[unit]??(unit==='B/s'?125000:1000000));
}
function rateText(value,unit='') {
 if(!Number.isFinite(value))return '—';
 // Keep small transfers visible even in GB/s.
 const digits=value>0?Math.min(13,Math.max(2,3-Math.floor(Math.log10(value)))):0;
 return val(value,digits,unit?' '+unit:'');
}
function speedLabel(mbps) {
 return rateText(rate(mbps),unitFor(mbps));
}
function incidentText(message) {
 // Both old and new reports include a human-readable Ethernet rate.
 return String(message).replace(/(\d+) Mbps\b/g,(_,n)=>speedLabel(+n))
  .replace(/observed (\d+) (?=full|half|unknown)/g,(_,n)=>'observed '+speedLabel(+n)+' ');
}
const icons={
 chevron:'M6 9l6 6 6-6',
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
function linkCondition(port,expected) {
 if(!port) return {problem:true,text:'No link reading'};
 if(!port.up) return {problem:true,text:'No carrier'};
 if(!Number.isFinite(port.mbps)) return {problem:true,text:'Speed unavailable'};
 if((expected>0&&port.mbps!==expected)||port.duplex!=='full')
  return {problem:true,text:'Check speed / duplex'};
 return {problem:false,text:'Full duplex'};
}
function portTile(p,name,key,expected,port) {
 const speed=p?.up?rate(p.mbps):null, condition=linkCondition(p,expected);
 return tile(name,key,p&&!p.up?'Down':speed==null?'Unknown':rateText(speed),speed==null?'':unitFor(p.mbps),
  sp(condition.problem?'bad':'good',port+' · '+condition.text),key==='wifi');
}
function table(labels,rows,kind='') {
 const head=el('thead','',el('tr','',labels.map(x=>el('th','',x))));
 const body=el('tbody','',rows.map(r=>el('tr','',r.map((x,i)=>{
  const cell=el('td','',x);
  cell.setAttribute('data-label',labels[i]);
  return cell;
 }))));
 return div('tblwrap '+kind,el('table','',head,body));
}
function panel(name,aside,...body) {
 return div('panel section',div('inset',row(title(name),cap(aside))),...body);
}
function hostLabel(hosts,port) {
 if(cfg.port_names&&Object.hasOwn(cfg.port_names,port))return cfg.port_names[port];
 const names=hosts?.[port];
 if(Array.isArray(names)) {
  const known=names.filter(name=>typeof name==='string'&&name.trim());
  if(known.length)return known.join(', ');
 }
 return 'Unknown';
}

function byteCount(value) {
 if(Number.isSafeInteger(value)&&value>=0)return BigInt(value);
 if(typeof value==='string'&&/^\d{1,20}$/.test(value)) {
  const count=BigInt(value);
  if(count<=18446744073709551615n)return count;
 }
 return null;
}
function liveRates(before,after) {
 const seconds=after.ts-before.ts;
 if(seconds<=0||seconds>90)return null;
 const rates=new Map();
 for(const name of cfg.monitored_interfaces){
  const old=before.ports[name], next=after.ports[name];
  if(!old||!next)continue;
  function delta(key) {
   const first=byteCount(old[key]),last=byteCount(next[key]);
   // Only a missing baseline can fall back to a minute reading. A reset
   // invalidates this direction even if an older rate remains available.
   if(first==null||last==null)return undefined;
   return last<first?null:Number(last-first)/125000/seconds;
  }
  const rx=delta('rx_bytes'),tx=delta('tx_bytes');
  if(rx!==undefined||tx!==undefined)rates.set(name,{rx_mbps:rx,tx_mbps:tx});
 }
 return rates.size?{rates,seconds}:null;
}

function portList(ports,hosts) {
 const cells=new Map(),cadence=sp('caption');
 const rows=cfg.monitored_interfaces.map(k=>{
  const p=ports[k],d=p?.delta||{},wan=k===cfg.wan_interface;
  const role=wan?'WAN':k===cfg.lan_uplink?'LAN uplink':'';
  const expected=wan?cfg.wan_expected_mbps:cfg.lan_expected_mbps;
  const warn=role&&linkCondition(p,expected).problem;
  const count=n=>sp(n>0?'bad':'',val(n,0));
  const download=sp('flow download'),upload=sp('flow upload');
  cells.set(k,{download,upload,wan});
  const status=!p?'Unavailable':!p.up?'Down':speedLabel(p.mbps);
  const name=sp('portname',dot(warn?'var(--amber)':p?.up?'var(--green)':'var(--line)'),el('strong','',k));
  if(role)name.append(sp('portrole',role));
  return [name,div('porthost',hostLabel(hosts,k)),sp(warn?'bad':!p?.up?'faded':'',status),
    download,upload,count(d.rx_crc_errors),count(d.rx_missed_errors),sp('',count(d.rx_errors),' / ',count(d.tx_errors)),
    sp('',count(d.rx_dropped),' / ',count(d.tx_dropped)),count(d.carrier_changes)];
 });
 function showRate(node,mbps,dir) {
  if(!Number.isFinite(mbps)){node.textContent='—';return;}
  node.replaceChildren(ico(dir),sp('flow-rate',rateText(rate(mbps))),sp('flow-unit',' '+unitFor(mbps)));
 }
 function updateRates(live) {
  let fallback=false;
  for(const [name,cell] of cells) {
   const usage=live?.rates.get(name);
   function reading(key) {
    if(usage?.[key]!==undefined)return usage[key];
    const value=ports[name]?.[key];
    if(Number.isFinite(value))fallback=true;
    return value;
   }
   // A frame delivered to a LAN client is transmitted by the router.
   showRate(cell.download,reading(cell.wan?'rx_mbps':'tx_mbps'),'down');
   showRate(cell.upload,reading(cell.wan?'tx_mbps':'rx_mbps'),'up');
  }
  const span=live?'Rates over the last '+val(live.seconds,1)+' s':'Rates since the previous sample';
  cadence.textContent=span+(live&&fallback?' · Some rates use the previous sample':'')+' · Counter changes per sample';
 }
 const node=panel('Monitored interfaces',cadence,
  table(['Interface','Hostname','Link','Download','Upload','CRC','Missed RX','Errors RX / TX','Drops RX / TX','Carrier Δ'],rows,'port-table'),
  div('caption port-note','Download ↓ WAN RX / LAN TX · Upload ↑ WAN TX / LAN RX · Includes local transfers'));
 return {node,updateRates};
}

function measuredProbe(probe) {
 return Number.isInteger(probe?.sent)&&probe.sent>0&&
  Number.isInteger(probe.received)&&probe.received>=0&&probe.received<=probe.sent;
}
const percent=x=>val(x,2,'%');
const fraction=(n,total)=>val(n,0)+' / '+val(total,0);
function recentPings(sample,keys) {
 // Interleave the last five outcomes of each parallel target, by sequence.
 const pair=keys.map(key=>sample.probes?.[key]?.last_replies);
 if(!pair.every(list=>Array.isArray(list)&&list.length>=5&&list.every(x=>typeof x==='boolean')))return null;
 const recent=pair[0].slice(-5).flatMap((reply,i)=>[reply,pair[1][pair[1].length-5+i]]);
 const n=recent.filter(Boolean).length;
 const marks=div('pingmarks',recent.map(ok=>sp(ok?'reply':'lost')));
 marks.setAttribute('aria-hidden','true');
 return div('pingstrip',div('rowx','Last 10 pings',marks),
   sp(n<10?'bad':'good',n+' of 10 replies · '+(10-n)*10+'% loss'));
}
function summarize(s,window,ipv6) {
 const data=window||s, keys=ipv6?['cf6','google6']:['cf','google'];
 const pair=keys.map(k=>data.probes?.[k]).filter(measuredProbe);
 const complete=pair.length===2;
 const sent=pair.reduce((n,p)=>n+p.sent,0);
 const received=pair.reduce((n,p)=>n+p.received,0);
 function weighted(field,offset) {
  let sum=0,weights=0;
  for(const p of pair){
   if(!Number.isFinite(p[field]))continue;
   const measured=offset?p.jitter_pairs:p.rtt_samples;
   const count=measured??Math.max(0,(p.rtt_samples??p.received)-offset);
   if(!Number.isInteger(count)||count<1||count>p.received-offset)continue;
   sum+=p[field]*count;weights+=count;
  }
  return weights?sum/weights:null;
 }
 const lookups=ipv6?data.dns6:data.dns;
 let queried=0,success=0;
 const domains=['openwrt','google','cloudflare'].map(k=>{
  const record=lookups?.[k];
  const total=Number.isInteger(record?.sent)?record.sent:typeof record?.ok==='boolean'?1:0;
  const passed=Number.isInteger(record?.received)?record.received:record?.ok?1:0;
  queried+=total;success+=passed;
  return {name:k+(k==='openwrt'?'.org':'.com'),record,total,passed};
 });
 return {keys,pair,complete,sent,received,queried,success,domains,probes:data.probes,
  latency:weighted('avg_ms',0),jitter:weighted('jitter_ms',1),
  loss:complete?100*(sent-received)/sent:null};
}
function reachability(s,stats,ipv6) {
 const names={cf:'Cloudflare',google:'Google',ap:'Access point · LAN',cf6:'Cloudflare',google6:'Google'};
 const keys=[...stats.keys];
 if(!ipv6&&cfg.access_point_ipv4)keys.push('ap');
 const rows=keys.map(k=>{
  const p=stats.probes?.[k];
  const name=sp('rowx',dot(!measuredProbe(p)?'var(--muted)':!p.received?'var(--red)':p.loss_pct?'var(--amber)':'var(--green)'),names[k]);
  if(!measuredProbe(p))return [name,'Unavailable','—','—','—'];
  return [name,fraction(p.received,p.sent),ms(p.avg_ms),ms(p.jitter_ms),percent(p.loss_pct)];
 });
 const dns=stats.domains.map(({name,record,total,passed})=>{
  const unavailable=record?.nodata?'No AAAA record':'Unavailable';
  return [sp('rowx',dot(!total?'var(--muted)':passed<total?'var(--amber)':'var(--green)'),name),
   total?fraction(passed,total):unavailable,passed?ms(record?.elapsed_ms):'—',
   sp(!total?'faded':passed<total?'bad':'good',total?percent(100*passed/total):'—')];
 });
 const route='IPv4 route '+(s.route4?'present':'missing')+'  /  IPv6 route '+(s.route6?'present':'missing');
 return div('',panel('Reachability · '+(ipv6?'IPv6':'IPv4'),route,
   table(['Ping target','Replies / sent','Mean latency','Jitter','Loss'],rows,'probes-table'),
   recentPings(s,stats.keys),
   !ipv6&&s.https_fallback!=null?div('inset caption','IPv4 HTTPS fallback '+(s.https_fallback?'succeeded':'failed')):null),
  panel('Local DNS · '+(ipv6?'AAAA':'A')+' records',native?60/cfg.dns_interval+' lookups/min per domain':'Local resolver',
   table(['Domain','Successful / sent','Mean time','Success'],dns,'dns-table')));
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
  return div('',sp('rowx '+cls,ico(key),sp('labelx',name)),metric(rateText(rate(v)),Number.isFinite(v)?unitFor(v):''));
 }
 const delta=n=>n==null?'—':(n>0?'+':'')+ms(n);
 box.append(div('pair',half('Download','down',t.download_mbps,'download'),half('Upload','up',t.upload_mbps,'upload')),
   div('listx foot',row('Idle latency',el('strong','',ms(t.idle_ms))),row('Added latency ↓ / ↑',el('strong','',delta(t.down_added_ms)+' / '+delta(t.up_added_ms)))));
 return box;
}
function events(r) {
 const log=[...r.events].reverse();
 return panel('Incident history','Last '+log.length+' transitions',
  ...(log.length?log.map(e=>div('event',tag(e.action==='open'?'Opened':'Recovered',e.action==='open'?'warn':'ok'),
   sp('msg',incidentText(e.message)+(e.action==='recovered'?' · '+ago(e.ts-e.since):'')),sp('caption',stamp(e.ts,true)))):[div('event faded','No incidents recorded.')]));
}
function ticks(x) {
 const v=Math.pow(10,Math.floor(Math.log10(x||1)));
 return [1,2,2.5,5,10].find(m=>m*v>=x)*v||x;
}
function chartSpec(mode,ipv6) {
 const spec=ipv6&&ipv6Charts[mode]||charts[mode];
 return !cfg?.access_point_ipv4&&spec[4]==='AP'?spec.slice(0,4):spec;
}
function draw(node,h,metricName,hidden,ipv6) {
 const [defaultUnit,start,...labels]=chartSpec(metricName,ipv6);
 const traffic=metricName==='Traffic', unit=traffic?chartUnit(h):defaultUnit;
 const family=ipv6Charts[metricName]?(ipv6?' IPv6':' IPv4'):'';
 const value=(r,i)=>traffic?rate(r[start+i],unit):r[start+i];
 node.onpointermove=node.onpointerdown=node.onpointerleave=node.onblur=node.onkeydown=null;
 const all=labels.map((_,i)=>i).filter(i=>!hidden.has(i));
 const rows=h.rows, count=h.slots;
 const at=t=>Math.round((t-h.start)/h.step);
 const timed=new Map(rows.map(r=>[at(r[0]),r]));
 const vals=rows.flatMap(r=>all.map(i=>value(r,i))).filter(Number.isFinite);
 node.replaceChildren();
 if(!vals.length){node.append(div('empty','No measurements in this window.'));return;}
 const W=Math.floor(node.getBoundingClientRect().width)||820,H=W<460?190:208;
 const left=traffic?55:W<460?38:50, right=W-9, top=12, bottom=H-30;
 const maximum=Math.max(...vals);
 const scale=4*ticks((traffic&&maximum>0?maximum:Math.max(maximum,1))/4);
 const x=i=>left+i/(count-1)*(right-left), y=v=>bottom-v/scale*(bottom-top);
 const g=svg('svg',{viewBox:'0 0 '+W+' '+H,role:'img','aria-label':metricName+family+' bucket means in '+unit});
 const label=v=>v>=1e6?val(v/1e6,2)+'M':v>=1000?val(v/1000,2)+'k':
  traffic&&v>0&&v<0.001?Number(v.toPrecision(3)).toExponential():val(v,traffic?5:2);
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
    const k=at(r[0]),v=value(r,i);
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
     const v=value(r,i);
     if(Number.isFinite(v))mark.append(svg('circle',{cx:xx,cy:y(v),r:4,stroke:'var(--paper)','stroke-width':1.5,fill:colors[i]}));
     tip.append(row(sp('rowx',dot(colors[i]),labels[i]),el('strong','',traffic?speedLabel(r[start+i]):val(v,2,' '+unit))));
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
function validProfile(profile) {
 const validName=name=>typeof name==='string'&&name===name.trim()&&/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$/.test(name);
 const speed=n=>Number.isInteger(n)&&n>=0&&n<=400000;
 const ports=profile?.monitored_interfaces, ap=profile?.access_point_ipv4, lan=profile?.lan_uplink;
 const common=typeof profile?.enabled==='boolean'&&typeof profile.speedtest_enabled==='boolean'&&
  validName(profile.wan_interface)&&(lan===''||validName(lan))&&profile.wan_interface!==lan&&
  Array.isArray(ports)&&ports.length>=1&&ports.length<=128&&ports.every(validName)&&
  new Set(ports).size===ports.length&&ports.includes(profile.wan_interface)&&(!lan||ports.includes(lan))&&
  speed(profile.wan_expected_mbps)&&speed(profile.lan_expected_mbps)&&
  (ap===null||(typeof ap==='string'&&ap===ap.trim()&&/^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(ap)&&
    ap.split('.').every(part=>Number(part)<=255)));
 if(!common||!native) return common;
 const {port_names:names,retention_bytes:bytes,retention_count:count}=profile;
 const days=profile.metric_days;
 return Object.keys(profile).length===20&&['bits','bytes'].includes(profile.traffic_auto_base)&&
  [1,2,5,12].includes(profile.ping_interval)&&[5,10,30,60].includes(profile.dns_interval)&&
  [1,5,15,60].includes(profile.rolling_minutes)&&days&&typeof days==='object'&&!Array.isArray(days)&&
  Object.entries(days).every(([k,n])=>['loss','latency','jitter','dns'].includes(k)&&Number.isInteger(n)&&n>=1&&n<=365000)&&
  ['ram','disk'].includes(profile.storage)&&
  (validName(profile.lan_bridge)||(!lan&&!ap&&profile.lan_bridge===''))&&
  (bytes===null||(Number.isSafeInteger(bytes)&&bytes>0))&&
  (count===null||(Number.isInteger(count)&&count>=1&&count<=365000))&&
  ['days','months','years'].includes(profile.retention_unit)&&
  !!names&&typeof names==='object'&&!Array.isArray(names)&&Object.keys(names).length<=128&&
  Object.entries(names).every(([name,label])=>validName(name)&&typeof label==='string'&&
   label.trim()&&label===label.trim()&&Array.from(label).length<=64&&!/[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(label))&&
  typeof profile.nvme_controller==='string'&&profile.nvme_controller===profile.nvme_controller.trim()&&
  /^(nvme\d+)?$/.test(profile.nvme_controller);
}
function sameProfile(profile,reported) {
 if(!profile||!reported||Object.keys(profile).length!==Object.keys(reported).length)return false;
 return Object.entries(profile).every(([key,value])=>{
  const next=reported[key];
  if(key!=='port_names'&&key!=='metric_days')return JSON.stringify(value)===JSON.stringify(next);
  return next&&typeof next==='object'&&!Array.isArray(next)&&
   Object.keys(value).length===Object.keys(next).length&&
   Object.entries(value).every(([name,label])=>Object.hasOwn(next,name)&&next[name]===label);
 });
}
async function readConfiguration() {
 let raw;
 try {
  raw=await fs.read(configFile);
 }catch(err){
  const states={NotFoundError:'missing',NoDataError:'invalid',PermissionError:'denied'};
  return {state:states[err.name]||'unreadable'};
 }
 try {
  const profile=JSON.parse(raw);
  if(validProfile(profile))return {state:'valid',profile};
 }catch(err){
  return {state:'invalid'};
 }
 return {state:'invalid'};
}
const serviceLabels={
 starting:'Collector starting',waiting:'Collector waiting',running:'Collector running',
 error:'Collector failed',disabled:'Collector stopped'
};
async function readService() {
 try {
  const service=JSON.parse(await fs.read(serviceFile));
  if(!Object.hasOwn(serviceLabels,service?.state)||!Number.isFinite(service.ts)||typeof service.message!=='string')throw Error();
  if(!cfg)return service.state==='error'&&service.profile===null?service:null;
  if(!sameProfile(cfg,service.profile))return {state:'pending'};
  const age=Date.now()/1000-service.ts;
  const stopped=service.state==='disabled'&&cfg?.enabled===false;
  return age< -120||(age>180&&!stopped) ? {state:'stale',message:'The last collector update was '+stamp(service.ts,true)+'.'} : service;
 }catch(err){
  if(err.name==='NotFoundError')return {state:'missing'};
  return {state:'unreadable',message:err.name==='PermissionError'?
   'LuCI permission to read collector status was denied.':'Collector status could not be read.'};
 }
}
function readingWarnings(sample,wan,lan) {
 const warnings=[];
 const wanCondition=linkCondition(wan,cfg.wan_expected_mbps),lanCondition=linkCondition(lan,cfg.lan_expected_mbps);
 if(wanCondition.problem)warnings.push('WAN link · '+wanCondition.text);
 if(cfg.lan_uplink&&lanCondition.problem)warnings.push('LAN uplink · '+lanCondition.text);
 if(!sample.route4)warnings.push('IPv4 route missing');
 const keys=['cf','google'];
 if(cfg.access_point_ipv4)keys.push('ap');
 if(sample.route6)keys.push('cf6','google6');
 const results=keys.map(key=>sample.probes?.[key]);
 if(results.some(result=>!measuredProbe(result)))warnings.push('Probe results incomplete');
 if(results.some(result=>measuredProbe(result)&&result.received<result.sent))warnings.push('Packet loss measured');
 const keysDNS=['openwrt','google','cloudflare'];
 for(const [group,type] of [[sample.dns,'A'],[sample.dns6,'AAAA']]) {
  if(!group&&type==='AAAA')continue; // Earlier reports contained only A checks.
  const failed=keysDNS.some(k=>{
   const check=group?.[k];
   if(type==='AAAA'&&check?.nodata&&!check.sent)return false;
   return !check?.ok||check.received<check.sent;
  });
  if(failed)warnings.push('DNS '+type+' check failed or unavailable');
 }
 return warnings;
}
return view.extend({
 handleSave:null, handleSaveApply:null, handleReset:null,
 load:readConfiguration,
 render(initialConfig) {
  const root=div('');root.id='nd';
  const bg=getComputedStyle(document.body).backgroundColor.match(/[0-9]+/g);
  if(bg&&+bg[0]+ +bg[1]+ +bg[2]<340&&bg[3]!=='0')root.classList.add('nd-dark');
  const styles=el('link','');
  styles.rel='stylesheet';
  styles.href=L.resource('view/status/@ND_STYLESHEET@')+'?v=@ND_CSS_REVISION@';
  let current=null,history=null,chartPayload=null,period='day',mode='Latency',busy=false,missed=false,requestID=0;
  let configuration=initialConfig,profileKey='',service=null;
  let hidden=new Set(), lastKey='', chartError=false;
  let previousCounters=null, live=null, portPanel=null;
  let interval=preference('refreshSeconds',refreshChoices,'30');
  let ipv6=preference('protocol',['4','6'],'4')==='6',minutes=initialConfig?.profile?.rolling_minutes||5;
  trafficUnit=preference('trafficUnit',unitChoices,'Auto');
  const selectUnit=selectControl('Traffic unit',unitChoices.map(key=>[key,key]),trafficUnit,value=>{
    trafficUnit=value;
    remember('trafficUnit',value);
    lastKey='';
    sync();
    controls();
  });
  const automaticUpdate=()=>update(false);
  const selectInterval=selectControl('Live refresh interval',refreshChoices.map(v=>[v,v==='0'?'Off':v+'s']),interval,value=>{
    if(value===interval)return;
    interval=value;
    remember('refreshSeconds',value);
    poll.remove(automaticUpdate);
    if(interval!=='0')poll.add(automaticUpdate,Number(interval));
    else {
      previousCounters=live=null;
      portPanel?.updateRates(null);
    }
  });
  const refresh=button('refresh',[ico('refresh'),sp('btntext','Refresh')],()=>update(true));
  refresh.setAttribute('aria-label','Refresh readings');
  const state=sp(''), meta=div('meta'), alertbox=div(''),tiles=div('tiles'), detail=div('');
  const actions=div('actionsx',el('label','rowx',sp('caption','Traffic'),selectUnit),div('split-refresh',refresh,selectInterval));
  const top=div('headrow',div('headline',div('rowx',div('head','Diagnostic Dashboard'),state),meta),actions);
  state.setAttribute('role','status');
  const settings=native?el('a','','Open settings'):null;
  if(settings)settings.href=L.url('admin','status','netdiag-app','settings');
  const tabs=div('tabsx'),ranges=div('segments'),legend=div('legend'),plot=div('plot'),note=div(''),units=sp('caption');
  plot.tabIndex=0;
  plot.setAttribute('aria-label','Historical chart. Use the arrow keys to inspect readings.');
  const protocols=div('segments'),windows=div('segments'),coverage=sp('caption');
  protocols.setAttribute('role','group');protocols.setAttribute('aria-label','Address family');
  windows.setAttribute('role','group');windows.setAttribute('aria-label','Rolling window');
  for(const version of [4,6]){
    protocols.append(button('','IPv'+version,()=>{
      ipv6=version===6;
      remember('protocol',String(version));
      lastKey='';hidden.clear();sync();controls();
    },ipv6===(version===6)));
  }
  for(const size of [1,5,15,60]){
    windows.append(button('',size===60?'1h':size+'m',()=>{
      minutes=size;lastKey='';sync();
    },minutes===size));
  }
  const measurements=div('spread measurement-controls',protocols,coverage,
   native?div('rowx',sp('caption','Rolling window'),windows):null);
  const main=div('panel section inset',row(title('Performance'),ranges),tabs,row(legend,units),plot,note);
  root.append(styles,top,alertbox,measurements,tiles,main,detail);
  function paint() {
    if(!history){
      plot.onpointermove=plot.onpointerdown=plot.onpointerleave=plot.onblur=plot.onkeydown=null;
      const message=chartError==='profile'?'Waiting for a chart summary for the saved settings.':
        chartError?'Chart data unavailable. Check the history job and LuCI access.':'Reading history…';
      plot.replaceChildren(div('empty',message));
      return;
    }
    draw(plot,history,mode,hidden,ipv6);
  }
  function controls() {
    for(const b of ranges.children) b.setAttribute('aria-pressed',String(b.dataset.id===period));
    for(const b of tabs.children) b.setAttribute('aria-pressed',String(b.textContent===mode));
    const [defaultUnit,start,...names]=chartSpec(mode,ipv6);
    const unit=mode==='Traffic'?chartUnit(history):defaultUnit;
    const family=mode==='DNS'?(ipv6?'AAAA':'A'):(ipv6?'IPv6':'IPv4');
    const scope=ipv6Charts[mode]?family+' · ':'';
    legend.replaceChildren(...names.map((n,i)=>{
      const b=button('',[dot(colors[i]),n],()=>{
        if(hidden.has(i))hidden.delete(i);
        else if(hidden.size<names.length-1)hidden.add(i);
        b.setAttribute('aria-pressed',String(!hidden.has(i)));paint();
      },!hidden.has(i));
      return b;
    }));
    const step=history?.step||{day:300,week:3600,month:10800}[period];
    units.textContent=scope+(step<3600?step/60+' min':step/3600+' hr')+' mean · '+unit;
    chartNote();
    paint();
  }
  function chartNote() {
    note.replaceChildren();
    if(history){
      const family=ipv6?'IPv6':'IPv4';
      const sum=i=>history.rows.reduce((n,r)=>n+(r[i]||0),0);
      const total=sum(1);
      const count=mode==='DNS'?sum(ipv6?34:35):ipv6?sum(33):(history.probes4??total);
      const failures=mode==='DNS'?sum(ipv6?32:3):sum(ipv6?31:2);
      const summary=mode==='DNS'?'All three DNS targets failed':'Both '+family+' targets failed';
      const stats=ipv6Charts[mode]&&count?cap(summary+' in '+val(failures,0)+' of '+val(count,0)+' checks'):null;
      note.append(row(cap(el('strong','',val(total,0)),' samples · Local time'),stats));
      const days=cfg?.metric_days?.[mode.toLowerCase()];
      if(days)note.append(cap('Saved '+mode+' history · '+days+' day'+(days===1?'':'s')+' maximum'));
      if(history.rows.length<2)note.append(cap('Collecting history. The first measurements appear at the right edge.'));
      if(chartError || Date.now()/1000-history.at>360)note.append(div('notice','Chart updates delayed. Last summary '+stamp(history.at,true)+'.'));
      if(history.history_available===false)note.append(div('notice','The history source is unavailable.'));
      if(history.skipped)note.append(cap(val(history.skipped,0)+' malformed history rows skipped.'));
      if(history.index_recovered_at)note.append(cap('Chart index rebuilt from history on '+stamp(history.index_recovered_at,true)+'.'));
    }
  }
  async function getChart(){
    const id=++requestID, key=period;
    try {
      const payload=await fs.read(files[key]);
      if(id!==requestID)return;
      // Refresh notices without replacing focused controls or an active tooltip.
      if(history&&payload===chartPayload){chartError=false;chartNote();return;}
      const obj=JSON.parse(payload);
      if(![2,3].includes(obj.version)||!Array.isArray(obj.rows)||!obj.slots||!obj.step)throw Error();
      if(native&&!sameProfile(cfg,obj.profile)){history=chartPayload=null;chartError='profile';}
      else{history=obj;chartPayload=payload;chartError=false;}
    }catch(err){
      if(id!==requestID)return;
      chartError=true;
      if(history){chartNote();return;}
    }
    controls();
  }
  for(const [id,label] of Object.entries(periods)) {
    const b=button('',label,()=>{
      if(period!==id){period=id;history=chartPayload=null;chartError=false;controls();getChart();}
    },id===period);
    b.dataset.id=id;ranges.append(b);
  }
  for(const m in charts) tabs.append(button('',m,()=>{
    if(mode!==m){mode=m;hidden.clear();controls();}
  },mode===m));
  const historyWarnings={
   storage_full:'History writes are paused because available storage is low. Live monitoring continues.',
   retention_error:'The retention policy could not be applied. Check the history storage.',
   sample_too_large:'The latest reading exceeds the history size limit and was skipped. Previous history is intact. Increase the limit in Settings.',
   disk_floor:'History writes are paused because free disk space is below the configured minimum.',
   unavailable:'History writes are paused because the configured disk storage is unavailable.',
   capacity_unknown:'History writes are paused because free storage could not be measured.',
   write_failed:'The latest sample could not be written to history.',
   ram_limit:'The latest sample could not fit within the RAM history limit.'
  };
  function sync() {
    const r=current;
    const label=(text,kind='warn')=>state.replaceChildren(tag(text,kind));
    const notice=text=>alertbox.append(div('notice',text));
    alertbox.replaceChildren();
    meta.replaceChildren();
    tiles.hidden=detail.hidden=!r;
    measurements.hidden=!cfg?.enabled;
    protocols.children[0].setAttribute('aria-pressed',String(!ipv6));
    protocols.children[1].setAttribute('aria-pressed',String(ipv6));
    [1,5,15,60].forEach((m,i)=>windows.children[i].setAttribute('aria-pressed',String(m===minutes)));
    coverage.textContent='';
    main.hidden=!cfg?.enabled;
    if(native&&cfg)meta.append(sp('',cfg.enabled?'Monitoring enabled in settings':'Monitoring disabled in settings'));
    const serviceLabel=serviceLabels[service?.state]||{
      missing:cfg?.enabled?'Collector status unavailable':'Collector status not recorded',
      pending:'Waiting for collector status',
      stale:'Collector status stale',unreadable:'Collector status unavailable'
    }[service?.state];
    if(serviceLabel)meta.append(sp('',serviceLabel));
    if(r) {
      const age=Math.floor(Date.now()/1000-r.ts);
      const elapsed=age<0?'':age<60?' ('+age+'s ago)':' ('+ago(age)+' ago)';
      meta.append(sp('',r.host+' · Updated '+stamp(r.ts)+elapsed+' · 1 min probes · 2 min charts'));
    }
    if(settings)meta.append(settings);
    if(!cfg) {
      const messages={
        missing:['Configuration missing','The monitoring profile was not found.'],
        invalid:['Invalid configuration','The saved monitoring profile is invalid.'],
        denied:['Configuration access denied','LuCI permission to read the monitoring profile was denied.'],
        unreadable:['Configuration unavailable','The monitoring profile could not be read.']
      };
      const [head,message]=messages[configuration.state];
      label(head);
      notice(message+(settings&&['missing','invalid'].includes(configuration.state)?' Open settings to repair the profile.':''));
      return;
    }
    if(!cfg.enabled) {
      label('Monitoring disabled','');
      if(service?.state==='running')notice('The last collector heartbeat still reports a running instance.');
      return;
    }

    const collectorReady=!native||service?.state==='running';
    if(!collectorReady)label(serviceLabel);
    if(native&&service?.state!=='running') {
      notice(service.message||{
        missing:'Waiting for the collector to publish its status.',
        pending:'Waiting for the collector to report against the saved settings.',
        starting:'The collector is starting.',
        waiting:'The collector is waiting to begin sampling.',
        disabled:'The saved profile requests monitoring, but the collector is stopped.',
        error:'The collector reported a failure.',
      }[service.state]);
    }
    if(!r) {
      if(collectorReady)label('Waiting for readings');
      if(missed==='ProfileMismatch')notice('Waiting for the first sample collected with the saved settings.');
      else if(collectorReady||missed!=='NotFoundError')notice(missed==='PermissionError'?
        'LuCI permission to read the sample report was denied.':missed==='NotFoundError'?
        'The collector has yet to publish a sample report.':'The sample report could not be read.');
      return;
    }
    const age=Date.now()/1000-r.ts,stale=age>180||age< -120;
    const active=Object.values(r.active),s=r.sample,wan=s.ports[cfg.wan_interface],ap=s.ports[cfg.lan_uplink];
    const warnings=readingWarnings(s,wan,ap);
    if(collectorReady) {
      if(missed)label('Refresh failed');
      else if(stale)label('Stale data');
      else if(active.length)label(active.length+' active incident'+(active.length>1?'s':''));
      else if(warnings.length)label('Degraded readings');
      else label('Operational','ok');
    }
    if(missed)notice('Refresh failed. Showing the last successful report.');
    if(stale)notice(age>180?'The last sample is '+ago(age)+' old.':'The router clock is ahead of this device. Check time synchronization.');
    if(warnings.length&&!missed&&!stale)notice(warnings.join('  ·  ')+'.');
    const historyWarning=historyWarnings[r.history?.status];
    if(historyWarning)notice(historyWarning);
    if(r.state_recovered_at)alertbox.append(cap('Collector baselines rebuilt on '+stamp(r.state_recovered_at,true)+'.'));
    for(const i of active)alertbox.append(div('notice',div('labelx',incidentText(i.message)),'Open since '+stamp(i.since,true)));
    const currentRates=collectorReady&&!stale&&!missed?live:null;
    const selected=r.windows?.[minutes];
    const family=ipv6?'IPv6':'IPv4';
    coverage.textContent=!native?'Latest sample':!selected||!selected.minutes?'First reading · Building averages':
      selected.minutes<minutes?selected.minutes+' of '+minutes+' min collected':'Last '+minutes+' min';
    if(ipv6&&!s.route6&&selected?.probes?.cf6)
      coverage.textContent+=' · No IPv6 WAN route now';
    if(lastKey===r.ts) {
      portPanel.updateRates(currentRates);
      return;
    }
    lastKey=r.ts;
    const stats=summarize(s,selected,ipv6);
    const {latency,jitter,loss,sent,received,queried,success,complete}=stats;
    const partial=ipv6&&!s.route6?'No IPv6 WAN route':family+' probe results incomplete';
    const meanTile=(name,value,description)=>tile(name,'pulse',val(value,2),value==null?'':'ms',description);
    tiles.className='tiles';
    tiles.replaceChildren(
     meanTile('WAN latency',latency,complete?family+' · Mean round trip':partial),
     meanTile('Jitter',jitter,family+' · Mean variation'),
     tile('Packet loss','loss',val(loss,2),complete?'%':'',complete?received+' of '+sent+' WAN replies':partial,true),
     tile('DNS success','net',queried?val(100*success/queried,2):'—',queried?'%':'',
          queried?success+' of '+queried+' lookups · '+(ipv6?'AAAA':'A'):'No measured lookups',true));
    const links=div('links',
      portTile(wan,'WAN link','net',cfg.wan_expected_mbps,cfg.wan_interface),
      cfg.lan_uplink?portTile(ap,'LAN uplink','wifi',cfg.lan_expected_mbps,cfg.lan_uplink):null);
    portPanel=portList(s.ports,r.port_hosts);
    portPanel.updateRates(currentRates);
    const healthLayout='health section'+(cfg.lan_uplink?' has-lan':'')+(cfg.speedtest_enabled?' has-speed':'');
    detail.replaceChildren(div(healthLayout,links,systemPanel(s.system),
      cfg.speedtest_enabled?speedPanel(r.latest_speedtest,s.speedtest_running):null),
      portPanel.node,reachability(s,stats,ipv6),events(r));
  }
  async function readTraffic() {
    try {
      const next=JSON.parse(await fs.read(trafficFile));
      if(!sameProfile(cfg,next.profile)||!next.ports||!Number.isFinite(next.ts))throw Error();
      // Router timestamps measure transfer time. The browser's clock measures
      // how long a snapshot has been frozen, even when the two clocks differ.
      next.seenAt=Date.now();
      const elapsed=previousCounters?(next.seenAt-previousCounters.seenAt)/1000:Infinity;
      if(next.ts===previousCounters?.ts) {
        if(elapsed<0||elapsed>=15)live=null;
        return;
      }
      // A frozen stream can still have one unseen snapshot. Compare elapsed
      // times so a fixed offset between the browser and router doesn't matter.
      const lag=elapsed-(next.ts-previousCounters?.ts);
      live=elapsed>=0&&elapsed<=90&&lag<15?liveRates(previousCounters,next):null;
      previousCounters=next;
    }catch(err){
      previousCounters=live=null;
    }
  }
  async function update(force,initial) {
    if(busy)return;
    busy=true; refresh.disabled=true;
    try {
      configuration=initial||await readConfiguration();
      cfg=configuration.profile;
      const key=JSON.stringify(configuration);
      if(key!==profileKey) {
        profileKey=key;
        minutes=cfg?.rolling_minutes||5;
        selectUnit.children[0].children[0].textContent='Auto · '+(cfg?.traffic_auto_base||'bits');
        hidden.clear();
        current=history=chartPayload=previousCounters=live=portPanel=null;
        lastKey='';
        missed=chartError=false;
        requestID++;
        tiles.replaceChildren();
        detail.replaceChildren();
        controls();
      }
      const requests=[];
      if(native)requests.push(readService().then(next=>{service=next;}));
      if(native&&cfg?.enabled)requests.push(readTraffic());
      if(cfg?.enabled)requests.push((async()=>{
        try {
          const next=JSON.parse(await fs.read(statusFile));
          if(next.schema!==1||typeof next.host!=='string'||(cfg.hostname&&next.host!==cfg.hostname)||
             !Number.isFinite(next.ts)||(next.sample?.wan_interface&&next.sample.wan_interface!==cfg.wan_interface)||
             !next.sample?.ports||!next.sample.system||!next.active||!Array.isArray(next.events))throw Error();
          if(native&&!sameProfile(cfg,next.profile)){missed='ProfileMismatch';return;}
          current=next;missed=false;
        }catch(err){missed=err.name||'Error';}
      })());
      await Promise.all(requests);
      sync();
      if(cfg?.enabled&&(force||!history||chartError||Date.now()/1000-history.at>=120))await getChart();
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
  if(interval!=='0')poll.add(automaticUpdate,Number(interval));
  return update(true,initialConfig).then(()=>root);
 }
});
