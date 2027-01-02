'use strict';
'require view';
'require fs';
'require poll';

// INSERT TIME DISPLAY
// INSERT DISPLAY PREFERENCES

let cfg;
const configFile='@ND_DASHBOARD_CONFIG@';
const statusFile='@ND_STATUS_FILE@';
const native=configFile==='/etc/netdiag/config.json';
const trafficFile='/tmp/netdiag-app/traffic.json';
const serviceFile='/tmp/netdiag-app/service.json';
// All three controls use minutes. Each owns its own selection and refresh schedule.
const periods={...(native?{minute:1,five:5,ten:10,quarter:15,half:30,hour:60,six:360,halfday:720}:{}),
 day:1440,...(native?{three:4320}:{}),week:10080,month:43200};
const rollingSizes=Object.values(periods);
const rangeLabel=n=>n<60?n+'m':n<=1440?n/60+'h':n/1440+'d';
const subranges={minute:['hour',1],five:['hour',5],ten:['hour',10],quarter:['hour',15],half:['hour',30],
 six:['day',72],halfday:['day',144],three:['week',72]};
const chartSteps={hour:60,day:300,week:3600,month:10800};
const windowsFile='@ND_CHART_DIR@windows.json';
const files={hour:'@ND_CHART_DIR@hour.json',day:'@ND_CHART_DIR@day.json',week:'@ND_CHART_DIR@week.json',month:'@ND_CHART_DIR@month.json'};
const charts={
  Traffic:['Mb/s',16,'WAN download','WAN upload'],
  Latency:['ms',4,'Cloudflare','Google','AP'],
  Jitter:['ms',7,'Cloudflare','Google','AP'],
  Loss:['%',10,'Cloudflare','Google','AP'],
  DNS:['ms',13,'openwrt.org','google.com','cloudflare.com'],
  Temperature:['°C',18,'CPU','NVMe'],
  Utilization:['%',20,'CPU','Conntrack']
};
const ipv6Charts={
  Latency:['ms',22,'Cloudflare','Google'],
  Jitter:['ms',24,'Cloudflare','Google'],
  Loss:['%',26,'Cloudflare','Google'],
  DNS:['ms',28,'openwrt.org','google.com','cloudflare.com']
};
const refreshChoices=['0','1','2','3','5','10','15','30','60'];
let trafficUnit='auto-bits', linkUnit='auto-bits';

function unitFor(mbps,link=false) {
 return displayRateUnit(mbps,link?linkUnit:trafficUnit);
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
function durationSelect(label,cls,selected,change,sizes=rollingSizes) {
 const options=sizes.map(n=>[String(n),rangeLabel(n)]);
 const control=selectControl(label,options,String(selected),value=>change(Number(value)));
 control.className='selector duration-select '+cls;
 return control;
}
function rate(mbps,unit=unitFor(mbps)) {
 if(!Number.isFinite(mbps))return null;
 return mbps*rateFactors[unit];
}
function rateText(value,unit='') {
 return displayRateText(value,unit);
}
function rateTick(mbps,unit,index) {
 if(index===0)return unit.includes('B')?'0 B/s':'0 b/s';
 return mbps>0?rateText(rate(mbps,unit),unit):'';
}
function linkLabel(mbps) {
 const unit=unitFor(mbps,true);
 return rateText(rate(mbps,unit),unit);
}
function speedLabel(mbps) {
 const unit=unitFor(mbps);
 return rateText(rate(mbps,unit),unit);
}
function incidentText(message) {
 // Both old and new reports include a human-readable Ethernet rate.
 return String(message).replace(/\bCRC (?!Errors\b)/g,'CRC Errors ').replace(/(\d+) Mbps\b/g,(_,n)=>linkLabel(+n))
  .replace(/observed (\d+) (?=full|half|unknown)/g,(_,n)=>'observed '+linkLabel(+n)+' ');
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
// Match the directions in Monitored interfaces, including comparison plots.
const trafficColors=['var(--green)','var(--blue)'];
const seriesColors=metric=>metric==='Traffic'?trafficColors:
 metric==='Link'?Array.from({length:cfg?.monitored_interfaces?.length||1},(_,i)=>colors[i%3]):colors;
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
// Historic uptime-based timings had 10 ms resolution. A zero was below
// that resolution, not proof that the resolver answered instantaneously.
const dnsTime=x=>x===0?'<10 ms':x>0&&x<0.01?'<0.01 ms':ms(x);
const pct=x=>val(x,1,'%');
const displayClock=createTimeDisplay(readTimeDisplay());
const stamp=(ts,detail=false)=>displayClock.label(ts,{date:detail,seconds:!detail});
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
 const unit=unitFor(p?.mbps,true), speed=p?.up?rate(p.mbps,unit):null, condition=linkCondition(p,expected);
 return tile(name,key,p&&!p.up?'Down':speed==null?'Unknown':rateText(speed),speed==null?'':unit,
  sp(condition.problem?'bad':'good',port+' · '+condition.text),key==='wifi');
}
function table(labels,rows,kind='') {
 const head=el('thead','',el('tr','',labels.map(x=>{
   const th=el('th','',x);
   th.setAttribute('scope','col');
   return th;
 })));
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

// INSERT TRAFFIC FEED
// INSERT PERFORMANCE FEED
// INSERT CHART INTERACTION
// INSERT STATISTICS
// INSERT RELIABILITY
// INSERT USAGE

function byteCount(value) {
 if(Number.isSafeInteger(value)&&value>=0)return BigInt(value);
 if(typeof value==='string'&&/^\d{1,20}$/.test(value)) {
  const count=BigInt(value);
  if(count<=18446744073709551615n)return count;
 }
 return null;
}
function elapsedSeconds(before,after) {
 if(Number.isFinite(before.monotonic)&&Number.isFinite(after.monotonic))return after.monotonic-before.monotonic;
 return after.ts-before.ts;
}
function liveRates(before,after) {
 const seconds=elapsedSeconds(before,after);
 if(!Number.isFinite(seconds)||seconds<=0||seconds>90)return null;
 const rates=new Map();
 for(const name of cfg.monitored_interfaces){
  const old=before.ports[name], next=after.ports[name];
  if(!old||!next)continue;
  function delta(key) {
   if(trafficScope!=='Both'&&name!==cfg.wan_interface)return undefined;
   const first=byteCount(old[key]),last=byteCount(next[key]);
   // Only a missing baseline can fall back to a minute reading. A reset
   // invalidates this direction even if an older rate remains available.
   if(first==null||last==null)return undefined;
   return last<first?null:trafficScope==='LAN'?0:Number(last-first)/125000/seconds;
  }
  const rx=delta('rx_bytes'),tx=delta('tx_bytes');
  if(rx!==undefined||tx!==undefined)rates.set(name,{rx_mbps:rx,tx_mbps:tx});
 }
 return rates.size?{rates,seconds}:null;
}

// INSERT PORT TABLE

function measuredProbe(probe) {
 return Number.isInteger(probe?.sent)&&probe.sent>0&&
  Number.isInteger(probe.received)&&probe.received>=0&&probe.received<=probe.sent;
}
const fraction=(n,total)=>val(n,0)+' / '+val(total,0);
const probeNames={cf:'Cloudflare',google:'Google',ap:'Access point · LAN',ap6:'Access point · LAN',cf6:'Cloudflare',google6:'Google'};

// The one-hour row can represent 7,200 WAN attempts. Even one missing
// reply should remain visible on longer ranges with millions of attempts.
function percentageNumber(n) {
 if(!Number.isFinite(n))return '—';
 if(n>0&&n<0.001)return '<0.001';
 if(n>99.999&&n<100)return '>99.999';
 return val(n,n<0.1||n>99.9?3:2);
}
function lossFraction(sent,received) {
 return sent>0?100*(sent-received)/sent:null;
}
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
  for(const key of keys){
   const p=data.probes?.[key];
   if(!Number.isFinite(p?.[field]))continue;
   if(!measuredProbe(p)&&!window?.start)continue;
   const measured=offset?p.jitter_pairs:p.rtt_samples;
   const count=measured??Math.max(0,(p.rtt_samples??p.received)-offset);
   if(!Number.isInteger(count)||count<1||(!window?.start&&count>p.received-offset))continue;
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
  loss:complete?lossFraction(sent,received):null};
}
// INSERT CONNECTIVITY

function legacyReachability(s,stats,ipv6,dnsStats) {
 const keys=[...stats.keys];
 if(!ipv6&&cfg.access_point_ipv4)keys.push('ap');
 if(ipv6&&cfg.access_point_ipv6)keys.push('ap6');
 const rows=keys.map(k=>{
  const p=stats.probes?.[k];
  const name=sp('rowx',dot(!measuredProbe(p)?'var(--muted)':!p.received?'var(--red)':p.received<p.sent?'var(--amber)':'var(--green)'),probeNames[k]);
  const target=k==='ap'||k==='ap6'?div('',name,sp('ap-address',ipv6?cfg.access_point_ipv6:cfg.access_point_ipv4)):name;
  if(!measuredProbe(p))return [target,'Unavailable',ms(p?.avg_ms),ms(p?.jitter_ms),'—'];
  return [target,fraction(p.received,p.sent),ms(p.avg_ms),ms(p.jitter_ms),percentageNumber(lossFraction(p.sent,p.received))+'%'];
 });
 const dns=dnsStats.domains.map(({name,record,total,passed})=>{
  const unavailable=record?.nodata?'No AAAA record':'Unavailable';
  return [sp('rowx',dot(!total?'var(--muted)':passed<total?'var(--amber)':'var(--green)'),name),
   total?fraction(passed,total):unavailable,passed?dnsTime(record?.elapsed_ms):'—',
   sp(!total?'faded':passed<total?'bad':'good',total?percentageNumber(100*passed/total)+'%':'—')];
 });
 const route='IPv4 route '+(s.route4?'present':'missing')+'  /  IPv6 route '+(s.route6?'present':'missing');
 return div('',panel('Reachability · '+(ipv6?'IPv6':'IPv4'),route,
   table(['Ping target','Replies / sent','Mean latency','Jitter','Loss'],rows,'probes-table'),
   recentPings(s,stats.keys),
   !ipv6&&s.https_fallback!=null?div('inset caption','IPv4 HTTPS fallback '+(s.https_fallback?'succeeded':'failed')):null),
  panel('Local DNS · '+(ipv6?'AAAA':'A')+' records','Local resolver',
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
 const when=Number.isFinite(t?.ts)?displayClock.label(t.ts,{date:true,year:true,seconds:true}):displayClock.wallClock(t?.local_time||'');
 const box=div('panel inset',row(title('Speed test'),cap(busy?'Running':when)));
 if(!t?.ok){box.append(div('empty',t?'Last speed test failed':'Waiting for the first speed test'));return box;}
 function half(name,key,v,cls) {
  const unit=unitFor(v);
  return div('',sp('rowx '+cls,ico(key),sp('labelx',name)),metric(rateText(rate(v,unit)),Number.isFinite(v)?unit:''));
 }
 const delta=n=>n==null?'—':(n>0?'+':'')+ms(n);
 box.append(div('pair',half('Download','down',t.download_mbps,'download'),half('Upload','up',t.upload_mbps,'upload')),
   div('listx foot',row('Idle latency',el('strong','',ms(t.idle_ms))),row('Added latency ↓ / ↑',el('strong','',delta(t.down_added_ms)+' / '+delta(t.up_added_ms)))));
 return box;
}
function incidentTarget(item,now) {
 // Match the chart's UTC bucket edges. A timestamp with no corresponding
 // measurement (RAM, disk, speed test, retired port) is plain text.
 const {key,since}=item;
 if(typeof key!=='string'||!Number.isFinite(since)||since>now)return null;
 const within=(step,slots)=>Math.floor(now/step)-Math.floor(since/step)<slots;
 const hourly=native&&within(60,60);
 const port=key.match(/^(.+)_(link|errors|drops|flaps)$/);
 if(port){
  if(!native||!within(900,2880)||!cfg.monitored_interfaces.includes(port[1]))return null;
  const fault=/\b(?:CRC(?: Errors)?|missed(?: RX)?)\s+[1-9]\d*\b/i.test(item.message);
  const metric={link:'Link',errors:fault?'Faults':'Errors',drops:'Drops',flaps:'Faults'}[port[2]];
  const range=hourly?'hour':within(30,2880)?'day':within(180,3360)?'week':'month';
  return {port:port[1],metric,since,range};
 }
 const metrics={short_wan_v4:'Loss',short_wan_v6:'Loss',loss6:'Loss',latency6:'Latency',jitter6:'Jitter',dns6:'DNS',slow_dns6:'DNS',ap:'Loss',ap6:'Loss',wan_v4:'Loss',wan_v6:'Loss',wan_route:'Loss',
  loss:'Loss',latency:'Latency',jitter:'Jitter',dns:'DNS',slow_dns:'DNS',
  cpu:'Temperature',nvme:'Temperature',cpu_load:'Utilization',conntrack:'Utilization'};
 if(!Object.hasOwn(metrics,key)||!within(10800,240))return null;
 if(key==='ap'||key==='ap6'){
  const address=key==='ap6'?cfg.access_point_ipv6:cfg.access_point_ipv4;
  if(!address||item.ap_id!==address||item.lan_bridge!==cfg.lan_bridge)return null;
 }
 if(item.wan_interface!=null&&item.wan_interface!==cfg.wan_interface)return null;
 const range=hourly?'hour':within(300,288)?'day':within(3600,168)?'week':'month';
 return {metric:metrics[key],range,since,v6:item.family==='ipv6'||key.endsWith('6')};
}
function events(r,inspect) {
 // Keep the original message and onset when the matching open has rolled out
 // of the bounded journal. A missing active flag alone never proves recovery.
 const grouped=new Map();
 for(const event of r.events){
  const since=event.since??event.ts;
  const id=event.key+'@'+since;
  const item=grouped.get(id)||{key:event.key,since,message:event.message,
   ap_id:event.ap_id,lan_bridge:event.lan_bridge,wan_interface:event.wan_interface};
  if(!item.evidence||event.action==='escalated'){
   item.evidence=event.evidence;item.severity=event.severity;item.family=event.family;
  }
  if(event.action==='recovered')item.until=event.ts;
  grouped.set(id,item);
 }
 for(const [key,active] of Object.entries(r.active)){
  grouped.set(key+'@'+active.since,{key,...active,active:true});
 }
 const log=[...grouped.values()].sort((a,b)=>(b.until??b.since)-(a.until??a.since));
 const rows=log.map(item=>{
  const when=stamp(item.since,true);
  const target=incidentTarget(item,r.ts);
  const duration=item.until!=null?item.until-item.since:item.active?r.ts-item.since:null;
  const elapsed=duration>=0&&duration!=null?' · '+(duration<60?duration+'s':ago(duration)):'';
  const state=item.until!=null?tag('Recovered','ok'):item.active?tag('Active','warn'):tag('Opened','');
  const jump=target?button('event-time',when,()=>inspect(target)):sp('caption',when);
  jump.title='Started '+stamp(item.since,true)+(item.until!=null?' · Ended '+stamp(item.until,true):'');
  return div('event',state,incidentMessage(item,elapsed),jump);
 });
 return panel('Incident timeline',log.length?log.length+' incident'+(log.length===1?'':'s')+' · Local time':'',
  ...(log.length?rows:[div('event faded','No incidents recorded.')]));
}
function chartSpec(mode,ipv6) {
 if(native&&isPortMetric(mode,selectedInterface))return portChartSpec(mode,selectedInterface,cfg?.monitored_interfaces||[]);
 if(native&&mode==='Traffic'&&trafficScope!=='WAN'){
  const name=trafficScope==='LAN'?'LAN':'Total';
  return ['Mb/s',16,name+' download',name+' upload'];
 }
 const spec=ipv6&&ipv6Charts[mode]||charts[mode];
 if(ipv6&&cfg?.access_point_ipv6&&['Latency','Jitter','Loss'].includes(mode))return [...spec,'AP'];
 return !cfg?.access_point_ipv4&&spec[4]==='AP'?spec.slice(0,4):spec;
}
function chartColumn(metricName,start,ipv6,i){
 const ap6={Latency:36,Jitter:37,Loss:38}[metricName];
 return ipv6&&i===2&&ap6?ap6:start+i;
}

// Native rollups append per-family sent/reply pairs and the number of
// measurements for each metric. Retention can expire one metric at a time.
const sampleColumns={Latency:0,Jitter:1,Loss:2,DNS:3,Traffic:8,Temperature:9,Utilization:10};
function sampleCount(r,metricName,ipv6) {
 if(native&&isPortMetric(metricName,selectedInterface))return r.portSampleCounts?.[metricName]||0;
 const index=sampleColumns[metricName];
 if(index==null)return r[1];
 const count=r[41]?.[index+(ipv6&&index<4?4:0)];
 if(Number.isInteger(count)&&count>=0)return count;
 // An older chart can prove whether a bucket has a value, not how many
 // of its batches contributed. Count populated buckets in this case.
 const [,start,...names]=chartSpec(metricName,ipv6);
 return Number(names.some((_,i)=>Number.isFinite(r[chartColumn(metricName,start,ipv6,i)])));
}
function sampleLabel(n,buckets) {
 return val(n,0)+(buckets?' bucket':' sample')+(n===1?'':'s');
}
function chartPackets(r,ipv6,target) {
 const i=(ipv6?6:0)+2*target;
 const pair={sent:r[40]?.[i],received:r[40]?.[i+1]};
 return measuredProbe(pair)?pair:null;
}
function chartValue(r,metricName,ipv6,i,column) {
 if(metricName==='Loss'&&Array.isArray(r[40])){
  const pair=chartPackets(r,ipv6,i);
  return pair?lossFraction(pair.sent,pair.received):null;
 }
 return r[column];
}
function lossSummary(history,ipv6) {
 const rows=[];
 let wanSent=0,wanReceived=0;
 const partial=history.rows.some(r=>!!chartPackets(r,ipv6,0)!==!!chartPackets(r,ipv6,1)||
  (sampleCount(r,'Loss',ipv6)>r[ipv6?33:39]));
 function add(label,sent,received,color){
  const target=color?sp('rowx',dot(color),label):el('strong','',label);
  const lost=sent-received;
  rows.push([target,sent?fraction(received,sent):'—',
   sent?sp(lost?'counter-warning':'',val(lost,0)):'—',
   sent?percentageNumber(lossFraction(sent,received))+'%':'—']);
 }
 const targets=['Cloudflare','Google'];
 if(ipv6?cfg.access_point_ipv6:cfg.access_point_ipv4)targets.push('AP · LAN');
 for(const [i,label] of targets.entries()){
  let sent=0,received=0;
  for(const r of history.rows){
   const pair=chartPackets(r,ipv6,i);
   if(pair){sent+=pair.sent;received+=pair.received;}
  }
  add(label,sent,received,colors[i]);
  if(i<2){wanSent+=sent;wanReceived+=received;}
  if(i===1){
   const label=partial&&wanSent?['WAN total',sp('partial-count','Partial')]:'WAN total';
   add(label,wanSent,wanReceived);
  }
 }
 const summary=table(['Target','Replies / sent','Lost','Loss'],rows,'loss-summary');
 summary.children[0].setAttribute('aria-label',(ipv6?'IPv6':'IPv4')+' packet loss for the selected chart range');
 return summary;
}
function metricCadence(metric){
 if(metric==='Temperature')return 5;
 if(metric==='Utilization')return 2;
 if(metric==='DNS')return cfg?.dns_interval||10;
 if(ipv6Charts[metric])return cfg?.ping_interval||1;
 return 1;
}
// Shared by the tooltip and gap markers. Whole-network buckets start at
// their timestamp. Fine port counters end there, including the last second.
function trafficInterval(row,step){
 const span=row.metricResolutions?.Traffic||row.resolution||step;
 const endsHere=step===1&&isPortMetric('Traffic',selectedInterface);
 const start=endsHere?row[0]+1-span:row[0];
 return [start,start+span];
}
function clearChartInput(node) {
 node.onpointermove=node.onpointerdown=node.onpointerup=node.onpointerleave=
  node.onpointercancel=node.onlostpointercapture=node.ondblclick=node.onblur=node.onkeydown=null;
}
function draw(node,h,metricName,hidden,ipv6,synchronize,spec=chartSpec(metricName,ipv6),interaction) {
 const [defaultUnit,start,...labels]=spec;
 const palette=seriesColors(metricName);
 const link=metricName==='Link',lanes=link&&selectedInterface==='@all';
 const bars=counterChart(metricName);
 const rateChart=defaultUnit==='Mb/s';
 const family=ipv6Charts[metricName]?(ipv6?' IPv6':' IPv4'):'';
 // New AP6 columns are appended to keep existing IPv6 offsets unchanged.
 const indices=labels.map((_,i)=>chartColumn(metricName,start,ipv6,i));
 const value=(r,i)=>chartValue(r,metricName,ipv6,i,indices[i]);
 const resolution=r=>r?.metricResolutions?.[metricName]||r?.resolution;
 clearChartInput(node);
 const all=labels.map((_,i)=>i).filter(i=>!hidden.has(i));
 const rows=h.rows, count=h.slots;
 const at=t=>Math.round((t-h.start)/h.step);
 const timed=new Map(rows.map(r=>[at(r[0]),r]));
 const hasVisibleRate=r=>r&&all.some(i=>Number.isFinite(value(r,i)));
 const finePortTraffic=metricName==='Traffic'&&h.step===1&&isPortMetric(metricName,selectedInterface);
 const savedRates=metricName==='Traffic'?rows.filter(r=>resolution(r)>h.step&&hasVisibleRate(r))
   .map(r=>[...trafficInterval(r,h.step),at(r[0])]):[];
 const coarseTraffic=savedRates.length>0;
 function savedIndex(index){
   if(!coarseTraffic||hasVisibleRate(timed.get(index)))return index;
   const time=h.start+index*h.step;
   const match=savedRates.find(([start,end])=>start<=time&&time<end);
   return match?match[2]:index;
 }
 let maximum=0,measured=false;
 if(link){
  for(const i of all)for(const [from,to,speed] of h.portLinkData?.[i]||[]){
   if(from>=h.start+h.step*count||to<=h.start)continue;
   measured=true;
   maximum=Math.max(maximum,speed);
  }
 }else for(const r of rows)for(const i of all){
  const v=value(r,i);
  if(Number.isFinite(v)){measured=true;maximum=Math.max(maximum,v);}
 }
 // Choose one unit from the real visible peak. Geometry uses the measured values.
 const unit=rateChart?unitFor(maximum,link):defaultUnit;
 const annotations=interaction?.annotations||[];
 const focusedMarker=document.activeElement?.dataset?.chartMarker;
 node.replaceChildren();
 if(!measured&&!interaction){node.append(div('empty','No measurements in this window.'));return;}
 const W=Math.floor(node.getBoundingClientRect().width)||820,H=Math.max(W<460?190:208,lanes?44+all.length*34:0);
 const right=W-9, top=12, bottom=H-30;
 const loss=metricName==='Loss';
 const scale=maximum>0?maximum:1;
 const x=i=>count===1?(left+right)/2:left+i/(count-1)*(right-left), y=v=>bottom-v/scale*(bottom-top);
 const g=svg('svg',{viewBox:'0 0 '+W+' '+H,role:'img','aria-label':metricName+family+' in '+unit});
 const label=v=>maximum===0&&v>0?'':v>=1e6?val(v/1e6,2)+'M':v>=1000?val(v/1000,2)+'k':
  v>0&&v<0.001?Number(v.toPrecision(3)).toExponential():val(v,v>=1?2:v>=0.1?3:5);
 g.style.height=H+'px';
 const ticks=lanes?[]:Array.from({length:5},(_,i)=>{
   const v=i/4*scale;
   const tick={y:y(v)+4,'text-anchor':'end'};
   if(rateChart)tick.class='axis-rate';
   return svg('text',tick,rateChart?rateTick(i/4*maximum,unit,i):label(v));
 });
 g.append(...ticks);
 node.append(g);
 const left=lanes?Math.min(W*0.45,16+Math.max(5,...labels.map(n=>n.length))*7):12+Math.ceil(Math.max(W<460?37:43,...ticks.map(t=>t.getComputedTextLength?.()||0)));
 for(const [i,tick] of ticks.entries()){
   const yy=y(i/4*scale);
   tick.setAttribute('x',left-9);
   g.append(svg('line',{x1:left,x2:right,y1:yy,y2:yy,stroke:'var(--line)','stroke-dasharray':i?'3 4':'0'}));
 }
 // The 3d view can include two ticks on the same date. Include the
 // hour and leave room for both labels at narrow widths.
 const days=h.step*count/86400;
 const showHour=days>1&&days<=3;
 const available=right-left;
 const nt=Math.min(count,showHour?(available<305?2:available<565?3:available<810?5:7):
   available<225?2:W<480?3:W<740?5:7);
 for(let i=0;i<nt;i++){
  const k=nt===1?0:Math.round(i/(nt-1)*(count-1));
  const ts=h.start+k*h.step;
  const text=days<=1?displayClock.label(ts,{seconds:h.step===1}):showHour?displayClock.label(ts,{date:true}):
   new Date(ts*1000).toLocaleDateString('en-US',{month:'short',day:'numeric'});
  const tick=svg('text',{x:x(k),y:H-6,'text-anchor':nt===1?'middle':i===0?'start':i===nt-1?'end':'middle'},text);
  g.append(tick);
  if(i===0&&nt===2&&available<200){
   const room=2*Math.ceil(tick.getComputedTextLength?.()||0)+12;
   tick.setAttribute('x',Math.max(1,Math.min(left,right-room)));
  }
 }
 const axes={x,at:t=>(t-h.start)/h.step,top,bottom,left,right,width:W};
 if(interaction)drawAnnotations(node,g,annotations,axes,interaction,focusedMarker);
 const laneChart=lanes?drawPortLinkLanes(g,h,axes,labels,all,palette):null;
 if(link&&!lanes)drawLinkSpeed(g,h,axes,y,palette[0]);
 if(bars)drawCounterBars(g,h,axes,metricName,indices,all,y,palette);
 if(!link&&!bars)for(const i of all) {
   let path='',last=null,lastWidth=1,only=null;
   const point=(idx,v)=>svg('circle',{cx:x(idx),cy:y(v),r:3.1,fill:palette[i],stroke:'var(--paper)','stroke-width':1});
   for(const r of rows) {
    const k=at(r[0]),v=value(r,i);
    if(!Number.isFinite(v))continue;
    const interval=resolution(r);
    const width=interval?interval/h.step:h.step===1?metricCadence(metricName):1;
    // Fine interface records are timestamped at the end of their interval.
    const reach=finePortTraffic?width:metricName==='Traffic'?lastWidth:Math.max(width,lastWidth);
    const connected=last!=null&&k-last<=reach;
    if(!connected&&only)g.append(point(...only));
    only=connected?null:[k,v];
    path+=(connected?'L':'M')+x(k).toFixed(1)+' '+y(v).toFixed(1);
    last=k;lastWidth=width;
   }
   if(path) g.append(svg('path',{d:path,stroke:palette[i],'stroke-width':1.9,'stroke-linejoin':'round','stroke-linecap':'round',fill:'none'}));
   if(only)g.append(point(...only));
 }
 const mark=svg('g',{}), tip=div('tip');tip.hidden=true;
 if(interaction)tip.setAttribute('role','status');
 g.append(mark);node.append(tip);
 if(!measured)node.append(div('empty chart-empty-caption',metricName==='Traffic'&&native&&trafficScope!=='WAN'?
  'No local split recorded for this range. Select WAN for internet history.':'No measurements in this window.'));
 else if(metricName==='Traffic'&&!maximum)g.append(svg('text',{x:(left+right)/2,y:(top+bottom)/2,'text-anchor':'middle'},'No traffic'));
 let pos=count-1;
 const hide=()=>{tip.hidden=true;mark.replaceChildren();};
 function show(i) {
   // Comparison charts can receive a cursor directly from a different metric.
   pos=savedIndex(Math.max(0,Math.min(count-1,i)));
   const xx=x(pos),r=timed.get(pos);
   mark.replaceChildren(svg('line',{x1:xx,x2:xx,y1:top,y2:bottom,stroke:'var(--muted)','stroke-dasharray':'3 3'}));
   const when=r?.[0]??h.start+pos*h.step;
   const interval=resolution(r);
   tip.replaceChildren(cap((h.step<60?stamp(when):stamp(when,true))+
     (interval?' · '+durationText(interval)+(metricName==='Traffic'&&interval>1?' saved mean':' saved'):'')+
     (interaction?.state.pinned?' · Pinned':'')));
   const samples=link?Number(all.some(j=>Number.isFinite(portLinkValue(h,pos,j)))):r?sampleCount(r,metricName,ipv6):0;
   if(!samples)tip.append('No sample');
   else for(const i of all) {
     if(link){
       const speed=portLinkValue(h,pos,i);
       const color=laneChart?laneChart.color(speed,i):palette[i];
       const cy=laneChart?laneChart.positions.get(i):y(speed);
       if(speed!=null&&(laneChart||speed>=0))mark.append(svg('circle',{cx:xx,cy,r:4,fill:color}));
       tip.append(row(sp('rowx',dot(color),labels[i]),el('strong','',portLinkText(speed))));
       continue;
     }
     const v=value(r,i);
     if(Number.isFinite(v))mark.append(svg('circle',{cx:xx,cy:y(v),r:4,stroke:'var(--paper)','stroke-width':1.5,fill:palette[i]}));
     const text=bars?val(v,0):rateChart?speedLabel(v):metricName==='DNS'?dnsTime(v):loss&&Number.isFinite(v)?percentageNumber(v)+' %':val(v,2,' '+unit);
     tip.append(row(sp('rowx',dot(palette[i]),labels[i]),el('strong','',text)));
   }
   if(samples&&!link)tip.append(cap(sampleLabel(samples,sampleColumns[metricName]!=null&&!Array.isArray(r[41]))));
   tip.hidden=false;
   tip.style.left=Math.max(0,Math.min(W-tip.offsetWidth,xx>W/2?xx-tip.offsetWidth-12:xx+12))+'px';
 }
 function move(index){
  if(synchronize)synchronize(index);
  else if(index==null)hide();
  else show(index);
 }
 // Snap sparse sensors and probes to a real timestamp within their own
 // cadence. Leave gaps from genuine outages available for inspection.
 function nearest(index,direction=0){
  index=Math.max(0,Math.min(count-1,index));
  if((bars||coarseTraffic)&&direction){
   for(let k=index;k>=0&&k<count;k+=direction){
    const row=timed.get(k);
    if(coarseTraffic?hasVisibleRate(row):row&&sampleCount(row,metricName,ipv6))return k;
   }
   return index;
  }
  // A nearby saved point must never cover time outside its recorded interval.
  if(coarseTraffic)return savedIndex(index);
  if(!h.live||h.step!==1)return index;
  const distance=metricCadence(metricName);
  for(let d=0;d<distance;d++){
   for(const k of direction?[index+direction*d]:[index-d,index+d]){
    const r=timed.get(k);
    if(r&&sampleCount(r,metricName,ipv6))return k;
   }
  }
  return index;
 }
 function find(e){
  const index=Math.round((e.clientX-node.getBoundingClientRect().left-left)/(right-left)*(count-1));
  move(link?index:nearest(index));
 }
 const key=e=>{
   if(e.key==='Escape')move(null);
   if(['ArrowLeft','ArrowRight','End','Home'].includes(e.key)){
     e.preventDefault();
     const dir=e.key==='ArrowRight'||e.key==='Home'?1:-1;
     const index=e.key==='Home'?0:e.key==='End'?count-1:pos+dir;
     move(link?index:nearest(index,dir));
   }
 };
 if(interaction)chartGestures(node,g,h,axes,{find,move,key,current:()=>move(nearest(pos))},interaction);
 else{
  node.onpointermove=find;node.onpointerdown=find;
  node.onpointerleave=e=>{if(e.pointerType!=='touch')move(null);};node.onblur=()=>move(null);
  node.onkeydown=key;
 }
 return index=>index==null?hide():show(index);
}

// Status arrives just before the corresponding chart. Keep the jump queued
// through automatic refresh until the history covers the incident.
function locateIncident(h,when,move,explain) {
 if(when==null)return null;
 const index=Math.floor((when-h.start)/h.step);
 if(when>h.at||index>=h.slots){
  explain('Waiting for the incident reading to reach history.');
  return when;
 }
 if(index<0)explain('Incident started before the available history.');
 else if(!move||!h.rows.some(r=>r[0]===h.start+index*h.step))
  explain('No saved measurement at the incident time.');
 else move(index);
 return null;
}
// INSERT PORT SERIES
// INSERT PERFORMANCE CONTROLS
if(native)for(const name of chartGroups.Ports.slice(1))charts[name]=portChartSpecs[name];
// INSERT DASHBOARD LAYOUT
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
 const ap6=profile.access_point_ipv6;
 function validAddress(value){
  if(value===null)return true;
  if(typeof value!=='string'||!value.includes(':')||!/^[0-9a-f:.]{2,45}$/i.test(value))return false;
  try{
   const host=new URL('http://['+value+']/').hostname;
   return host!=='[::]'&&host!=='[::1]'&&!/^\[ff[0-9a-f]{2}:/.test(host)&&!/^\[::ffff:[a-f0-9]+:[a-f0-9]+\]$/.test(host);
  }catch(err){return false;}
 }
 const old=Object.keys(profile).length===20&&['access_point_ipv6','wan_download_mbps','wan_upload_mbps'].every(k=>!Object.hasOwn(profile,k));
 const current=Object.keys(profile).length===23&&validAddress(ap6)&&speed(profile.wan_download_mbps)&&speed(profile.wan_upload_mbps);
 return (old||current)&&
  ['bits','bytes'].includes(profile.traffic_auto_base)&&
  [1,2,5,12].includes(profile.ping_interval)&&[5,10,30,60].includes(profile.dns_interval)&&
  rollingSizes.includes(profile.rolling_minutes)&&days&&typeof days==='object'&&!Array.isArray(days)&&
  Object.entries(days).every(([k,n])=>['loss','latency','jitter','dns'].includes(k)&&Number.isInteger(n)&&n>=1&&n<=365000)&&
  ['ram','disk'].includes(profile.storage)&&
  (validName(profile.lan_bridge)||(!lan&&!ap&&!ap6&&profile.lan_bridge===''))&&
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
 if(cfg.access_point_ipv6)keys.push('ap6');
 if(sample.route6)keys.push('cf6','google6');
 const missing=[],losses=[];
 for(const key of keys){
  const result=sample.probes?.[key];
  const target=(key.startsWith('ap')?'AP':probeNames[key])+(key.endsWith('6')?' IPv6':' IPv4');
  if(!measuredProbe(result))missing.push(target);
  else if(result.received<result.sent)losses.push(target);
 }
 if(missing.length)warnings.push('Probe results incomplete for '+missing.join(', '));
 if(losses.length)warnings.push('Packet loss on '+losses.join(', '));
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
 async render(initialConfig) {
  const prefWarning=div('notice');
  prefWarning.hidden=true;
  const prefs=dashboardPreferences(initialConfig?.profile,message=>{
    prefWarning.textContent='Display preferences · '+message;
    prefWarning.hidden=false;
  },native);
  await prefs.load();
  const initialPeriod=Object.keys(periods).find(key=>periods[key]===prefs.get('performanceMinutes'))||'day';
  const root=div('');root.id='nd';
  const bg=getComputedStyle(document.body).backgroundColor.match(/[0-9]+/g);
  if(bg&&+bg[0]+ +bg[1]+ +bg[2]<340&&bg[3]!=='0')root.classList.add('nd-dark');
  const styles=el('link','');
  styles.rel='stylesheet';
  styles.href=L.resource('view/status/@ND_STYLESHEET@')+'?v=@ND_CSS_REVISION@';
  let current=null,history=null,chartPayload=null,period=initialPeriod,mode=Object.keys(charts)[0],busy=false,missed=false,requestID=0;
  let checkedAt=null,checkedSample=null,pendingAt=null,chartRetry=5000;
  let configuration=initialConfig,profileKey='',service=null;
  let hidden=new Set(), lastKey='', chartError=false;
  let previousCounters=null, live=null, portPanel=null;
  trafficScope=native?preference('trafficScope',scopes,'WAN'):'Both';
  selectedInterface='@all';
  const portFeed=portSeriesFeed();
  const sortState=readPortPreferences();
  const performance=performanceFeed();
  const chartView=chartViewport(), chartDetail=chartDetails();
  const browsing=historyBrowser();
  let viewportRequest=0,paintPending=false,annotationAt=null;
  let paused=false,polling=false,liveEpoch=0,statusRead=0,online=false;
  let savedChart=null,lastPoint=null,renderID=0;
  let cadence=native?1:30;
  function setCadence(seconds){
    if(cadence===seconds)return;
    cadence=seconds;
    poll.remove(automaticUpdate);
    if(!paused)poll.add(automaticUpdate,cadence);
  }
  function indicate(){
    const label=paused?'Paused':!cfg?.enabled?'Off':!native?'Live':
     service?.state!=='running'?'Waiting':online&&performance.fresh()?'Live':'Offline';
    refresh.className='live-toggle'+(!paused&&label!=='Live'?' unavailable':'');
    refresh.setAttribute('aria-pressed',String(!paused));
    refresh.title=paused?'Resume dashboard updates':'Pause dashboard updates';
    if(refresh.textContent!==label)refresh.replaceChildren(dot(),label);
  }
  let portInterval=String(prefs.get('interfaceRefreshSeconds')),readingTraffic=false;
  let ipv6=preference('protocol',['4','6'],'4')==='6';
  const duration=key=>prefs.get(key)??cfg?.rolling_minutes??initialConfig?.profile?.rolling_minutes??5;
  let minutes=duration('summaryMinutes'),reachMinutes=duration('reachabilityMinutes'),dnsMinutes=duration('dnsMinutes');
  trafficUnit=prefs.get('trafficUnit');
  linkUnit=prefs.get('linkUnit');
  const unitControls=unitMenu(root,prefs,(key,value)=>{
    if(key==='trafficUnit')trafficUnit=value;
    else linkUnit=value;
    lastKey='';
    sync();
    controls();
  });
  const automaticTraffic=()=>document.hidden||!current?undefined:refreshTraffic();
  const choices=refreshChoices.map(v=>[v,v==='0'?'Off':v+'s']);
  async function automaticUpdate(force=false){
    if(paused||document.hidden||polling)return;
    const epoch=liveEpoch;
    polling=true;
    try{
      if(!native)return await update(force===true);
      let frame=null;
      try{
        frame=JSON.parse(await fs.read(liveFile));
      }catch(err){ /* Older and disabled workers have no live feed. */ }
      if(paused||epoch!==liveEpoch||document.hidden)return;
      const before=performance.frame;
      const changed=!frame||!before||frame.generation!==before.generation||
        !sameProfile(cfg,frame.profile)||frame.changes?.slice(0,3).join()!==before.changes.slice(0,3).join();
      const now=Date.now();
      if(force===true||changed||now<statusRead||now-statusRead>=15000){
        await update(force===true);
        statusRead=now;
      }
      if(paused||epoch!==liveEpoch||document.hidden)return;
      online=false;
      if(frame&&cfg?.enabled&&service?.state==='running'){
        try{
          performance.accept(frame);
          online=true;
        }catch(err){return;}
        if(frame.at!==before?.at||force===true||changed)
          await redrawLive();
      }
    }finally{
      if(native&&epoch===liveEpoch)setCadence(online&&performance.fresh()?1:5);
      polling=false;indicate();
    }
  }
  const selectTraffic=selectControl('Interface refresh interval',choices,portInterval,value=>{
    if(value===portInterval)return;
    portInterval=value;
    prefs.save('interfaceRefreshSeconds',Number(value));
    poll.remove(automaticTraffic);
    if(value!=='0')poll.add(automaticTraffic,Number(value));
    if(previousCounters?.generation&&live){
      live={...live,paused:value==='0'};
      portPanel?.updateRates(service?.state==='running'?live:null);
    }else if(value==='0'){
      previousCounters=live=null;
      portPanel?.updateRates(null);
    }
  });
  const loadTraffic=button('refresh',[ico('refresh'),sp('btntext','Refresh')],()=>refreshTraffic(true));
  loadTraffic.setAttribute('aria-label','Refresh interface rates');
  const scopeSelector=div('segments port-scope');
  scopeSelector.setAttribute('role','group');
  scopeSelector.setAttribute('aria-label','Traffic scope');
  function selectTrafficScope(scope){
    if(scope===trafficScope||!scopes.includes(scope))return;
    trafficScope=scope;
    remember('trafficScope',scope);
    for(const b of scopeSelector.children)b.setAttribute('aria-pressed',String(b.textContent===scope));
    // Refresh each view from its own snapshot. Scope never schedules polls.
    const tasks=[usage.scopeChanged(),rescopeChart()];
    live=live?snapshotRates(previousCounters):null;
    if(live)live.paused=portInterval==='0';
    portPanel?.updateRates(service?.state==='running'?live:null);
    if(!live&&portInterval!=='0')tasks.push(refreshTraffic(true));
    return Promise.all(tasks);
  }
  for(const scope of scopes) {
    const option=button('',scope,()=>selectTrafficScope(scope),scope===trafficScope);
    option.title={LAN:'Local traffic',WAN:'Internet traffic',Both:'Local and internet traffic'}[scope];
    scopeSelector.append(option);
  }
  const portControl=native?div('rowx port-controls',div('split-refresh',loadTraffic,selectTraffic)):null;
  const refresh=button('live-toggle',[dot(),'Waiting'],async()=>{
    paused=!paused;
    liveEpoch++;renderID++;requestID++;windowRequest++;
    indicate();
    poll.remove(automaticUpdate);
    if(!paused){
      poll.add(automaticUpdate,cadence);
      await automaticUpdate(true);
    }
  },true);
  refresh.setAttribute('aria-label','Live dashboard updates');
  const state=sp(''), meta=div('meta'), alertbox=div(''),tiles=div('tiles');
  const interfaceDetails=div(''),routerDetails=div(''),reachabilityDetails=div(''),incidentDetails=div('');
  let targetHistory=null;
  const reliability=reliabilityPanel(prefs.get('reliabilityDays'),days=>prefs.save('reliabilityDays',days),setFamily,next=>{
    targetHistory=next;
    if(next&&current)updateProbes();
  });
  const usage=usagePanel(prefs,{setScope:selectTrafficScope,
    exportWanHistory:reliability.exportHistory,canExportWanHistory:reliability.canExportHistory});
  const actions=div('actionsx',div('traffic-controls',native?scopeSelector:sp('caption','Traffic'),unitControls.menu),refresh);
  const top=div('headrow',div('headline rowx',div('head','Diagnostic Dashboard'),div('rowx',state,meta)),actions);
  state.setAttribute('role','status');
  const tabs=div('tabsx'),legend=div('legend'),plot=div('plot'),note=div('chart-note'),units=sp('caption');
  const ranges=durationSelect('Chart range','performance-ranges',periods[period],value=>{
    const id=Object.keys(periods).find(name=>periods[name]===value);
    if(!id||period===id)return;
    pendingAt=null;
    resetViewport();
    period=id;
    prefs.save('performanceMinutes',value);
    lastPoint=savedChart=history=chartPayload=null;renderID++;
    chartError=false;
    controls();
    return getChart();
  });
  plot.tabIndex=0;
  plot.setAttribute('aria-label','Historical chart');
  plot.setAttribute('aria-describedby','nd-chart-instructions');
  const protocols=div('segments'),coverage=sp('caption');
  protocols.setAttribute('role','group');protocols.setAttribute('aria-label','Address family');
  function setFamily(six){
    if(ipv6===six)return;
    pendingAt=null;
    ipv6=six;
    remember('protocol',six?'6':'4');
    lastKey='';hidden.clear();compareHidden.clear();sync();return selectedChart();
  }
  for(const version of [4,6])
    protocols.append(button('','IPv'+version,()=>setFamily(version===6),ipv6===(version===6)));
  let archive=null,windowRequest=0,windowError=false;
  // The worker publishes live status before the slower historical rollup.
  // Never substitute the latest minute for a missing long window.
  async function readWindows() {
    const id=++windowRequest;
    try {
      const result=JSON.parse(await fs.read(windowsFile));
      if(id!==windowRequest)return;
      if(!sameProfile(cfg,result.profile)||!Number.isSafeInteger(result.at)||
         !result.windows||[minutes,reachMinutes,dnsMinutes].some(n=>n>60&&!Number.isInteger(result.windows[n]?.minutes)))throw Error();
      lastKey='';  // A rebuilt window can correct counts at the same timestamp.
      archive=result;
      windowError=false;
    }catch(err){
      if(id!==windowRequest)return;
      windowError=true;
      archive=null;
      lastKey='';
    }
  }
  function sectionWindow(key,label,cls,apply){
    return durationSelect(label,cls,duration(key),async size=>{
      apply(size);
      prefs.save(key,size);
      lastKey='';
      sync();
      if(size>60&&(!archive||archive.at!==current?.ts)){
        await readWindows();
        sync();
      }
    });
  }
  const windows=sectionWindow('summaryMinutes','Health summary window','rolling-ranges',v=>minutes=v);
  const reachWindow=sectionWindow('reachabilityMinutes','Reachability window','reach-range',v=>reachMinutes=v);
  const dnsWindow=sectionWindow('dnsMinutes','Local DNS window','dns-range',v=>dnsMinutes=v);
  const probes=native?connectivityProbes(reliability,reachWindow,dnsWindow):null;
  const measurements=div('spread measurement-controls',title('Health summary'),
    div('rowx',coverage,native?windows:null));
  actions.append(protocols);
  function windowMessage(selected,size){
    if(!native)return 'Latest sample';
    if(!selected&&size>60)return windowError?'Window unavailable':'Reading history…';
    const count=selected?.minutes||0;
    if(!count)return size>60?'No saved measurements':'First reading · Building averages';
    const status=count<size?val(count,0)+' of '+val(size,0)+' min collected':'';
    if(size>60&&archive.at!==current.ts)return [status,'As of '+stamp(archive.at)].filter(Boolean).join(' · ');
    return status;
  }
  let compareMode='',cursors=[],visibleHistory=null;
  const compareHidden=new Set();
  const comparePlot=div('plot comparison'),compareLegend=div('legend'),compareTitle=title('');
  comparePlot.tabIndex=0;
  comparePlot.setAttribute('aria-label','Comparison chart');
  comparePlot.setAttribute('aria-describedby','nd-chart-instructions');
  const comparison=div('comparison-section',row(compareTitle,compareLegend),comparePlot);
  const compare=selectControl('Compare with',[['','Off'],...Object.keys(charts).map(key=>[key,key])],'',key=>{
    compareMode=key;
    compareHidden.clear();
    return selectedChart();
  });
  const compareControl=el('label','rowx compare-control',sp('caption','Compare'),compare);
  const totals=div('chart-totals');
  const statistics=statisticsPanel();
  const chartInstructions=div('chart-instructions','Scroll or swipe over the plot to browse time. Drag with a mouse to zoom. Use the arrow keys to inspect, or hold Shift with the arrow keys or while dragging to pan. Press Enter or tap to pin the reading, and Escape to clear it. Press plus to zoom in or minus to go back. Double-click to return to the live range.');
  chartInstructions.id='nd-chart-instructions';
  const chartAnnouncement=div('chart-instructions');
  chartAnnouncement.setAttribute('role','status');
  const viewportLabel=div('caption chart-viewport');
  viewportLabel.setAttribute('role','status');
  let overlays=preference('chartOverlays',['off','on'],'on')==='on';
  const interaction={
    state:chartView,
    select:(from,to)=>chartView.choose(history,from,to)&&viewportChanged(),
    zoom:()=>chartView.zoom(history,lastPoint)&&viewportChanged(),
    pan:amount=>{
      if(!chartView.slide(history,amount))return false;
      chartView.pinned=false;
      lastPoint=null;
      return viewportChanged();
    },
    back:()=>chartView.back()&&viewportChanged(),
    reset:()=>{resetViewport();return viewportChanged();},
    announce:()=>{
      chartAnnouncement.textContent=chartView.pinned?'Reading pinned':'Reading unpinned';
      if(lastPoint!=null&&visibleHistory)scrub(Math.round((lastPoint-visibleHistory.start)/visibleHistory.step));
    },
    release:()=>{if(paintPending)paint();}
  };
  function chartTool(symbol,label,action,cls=''){
    const tool=button(cls,symbol,action);
    tool.setAttribute('aria-label',label);tool.title=label;
    return tool;
  }
  const zoomIn=chartTool('+','Zoom in',interaction.zoom);
  const span=()=>chartView.span||(history?chartEnd(history)-history.start:0);
  chartWheel(root,[plot,comparePlot],delta=>!chartView.dragging&&chartView.canSlide(history,delta),
    span,seconds=>interaction.pan(seconds));
  const earlier=chartTool('←','Pan earlier',()=>interaction.pan(-span()/3));
  const later=chartTool('→','Pan later',()=>interaction.pan(span()/3));
  const zoomBack=chartTool('↶','Previous zoom',interaction.back);
  const zoomLive=chartTool('Go live','Return to live range',interaction.reset,'chart-live');
  const chartEvents=chartTool('Events','Show chart events',()=>{
    overlays=!overlays;
    remember('chartOverlays',overlays?'on':'off');
    chartView.marker=chartView.hoverMarker=null;
    paint();
  },'chart-events');
  chartEvents.title='Show incidents, speed tests and gaps';
  const viewportTools=div('chart-tools',zoomIn,earlier,later,zoomBack,zoomLive,chartEvents);
  const filters=performanceControls(tabs,selectMetric,port=>openPort(port,mode,false));
  const main=div('panel section inset performance',row(div('rowx performance-title',title('Performance'),native?filters.device:null),
    div('rowx chart-range-controls',viewportTools,ranges)),
    native?filters.bar:tabs,row(legend,units),chartInstructions,chartAnnouncement,viewportLabel,plot,comparison,
    div('chart-footer',totals,note,compareControl),statistics.node);
  const layout=dashboardLayout([
    ['health','Health summary',measurements,tiles],
    ['performance','Performance',main],
    ['interfaces','Monitored interfaces',interfaceDetails],
    ['router','Router health',routerDetails],
    native?['connectivity','Connectivity',reliability.node]:['reachability','Reachability',reachabilityDetails],
    ['usage','Traffic usage',usage.node],
    ['incidents','Incident timeline',incidentDetails],
  ]);
  actions.append(layout.actions);
  root.append(styles,top,prefWarning,alertbox,layout.node);
  function scrub(position){
    lastPoint=position==null||!visibleHistory?null:visibleHistory.start+position*visibleHistory.step;
    for(const move of cursors)move?.(position);
  }
  function resetViewport(){
    viewportRequest++;
    chartView.reset();
    browsing.clear();
    lastPoint=null;
  }
  async function viewportChanged(){
    const id=++viewportRequest;
    pendingAt=null;
    chartView.marker=chartView.hoverMarker=null;
    updateUnits();chartNote();paint();
    if(!chartView.range||!history)return;
    const names=activeMetrics();
    const range=chartView.range,frame=performance.frame;
    let source=chartView.source(history);
    if(range[0]<source.start){
      source=await browsing.extend(source,range,frame,readHistory);
      if(id!==viewportRequest)return;
      chartView.replaceSource(source);
      updateUnits();chartNote();paint();
    }
    let fine;
    if(names.some(isFiltered)){
      const age=frame?.at-range[0];
      const size=[60,1440,10080].find(n=>age<n*60&&pointStep(n)<source.step);
      if(size){
        const detail=await browsing.get(size,frame,readHistory);
        if(detail&&names.every(name=>detail.rows.some(r=>sampleCount(r,name,ipv6))))fine={...detail,until:detail.at+1};
      }
    }else fine=await chartDetail.read(source,range,names,ipv6,frame);
    if(id!==viewportRequest||!fine)return;
    chartView.use(fine);
    updateUnits();chartNote();paint();
  }
  function activeMetrics(){return [...new Set([mode,compareMode].filter(Boolean))];}
  const isFiltered=name=>isPortMetric(name,selectedInterface);
  async function readHistory(feed,ports,span,base){
    const names=activeMetrics(),frame=feed.frame;
    const port=selectedInterface,scope=trafficScope;
    const h=await feed.read(names.filter(name=>!isFiltered(name)),ipv6,span,base);
    if(frame&&!h)return null;
    if(!names.some(name=>isPortMetric(name,port)))return h;
    return ports.read(frame,names,port,scope,h,span);
  }
  function rescopeChart(){
    if(activeMetrics().includes('Traffic'))return selectedChart();
  }
  async function selectedChart(){
    const id=++viewportRequest;
    renderID++;
    browsing.clear();
    chartView.replaceSource(null);
    if(compareMode===mode){compareMode='';compareHidden.clear();}
    const needsFeed=native&&(performance.frame||activeMetrics().some(isFiltered));
    history=needsFeed?null:native?performanceBase(savedChart):savedChart;
    controls();
    if(needsFeed)await redrawLive(true);
    if(id!==viewportRequest||!history||!chartView.range)return;
    chartView.replaceSource(history);
    return viewportChanged();
  }
  async function redrawLive(rebuild=false){
    if(!current)return;
    const id=++renderID;
    const next=await readHistory(performance,portFeed,periods[period],savedChart);
    if(id!==renderID||!next)return;
    const same=!rebuild&&history?.live&&next.live&&history.step===next.step;
    history=next;
    if(!same)controls();
    else{
      updateUnits();
      chartNote();
      paint();
    }
    focusIncident();
  }
  function paint() {
    if(chartView.dragging){paintPending=true;return;}
    paintPending=false;
    cursors=[];
    visibleHistory=chartView.history(history);
    usage.update(current,visibleHistory,mode,ipv6);
    const range=chartView.range;
    const time=t=>displayClock.label(t,{date:true,seconds:range[1]-range[0]<3600});
    const label=range?time(range[0])+' – '+time(range[1]):'';
    if(viewportLabel.textContent!==label)viewportLabel.textContent=label;
    viewportLabel.hidden=!range;
    zoomIn.disabled=!history||(range?chartView.span<2:history.slots<2);
    earlier.disabled=!chartView.canSlide(history,-1);
    later.disabled=!chartView.canSlide(history,1);
    zoomBack.hidden=!chartView.canBack;
    zoomLive.hidden=!range;
    zoomBack.disabled=!chartView.canBack;
    chartEvents.setAttribute('aria-pressed',String(overlays));
    comparison.hidden=!history||!compareMode||compareMode===mode;
    if(!visibleHistory){
      plot.chartAxes=comparePlot.chartAxes=null;
      clearChartInput(plot);
      const message=chartError==='profile'?'Waiting for a chart summary for the saved settings.':
        chartError?'Chart data unavailable. Check the history job and LuCI access.':'Reading history…';
      plot.replaceChildren(div('empty',message));
      return;
    }
    const annotations=overlays?chartAnnotations(current,visibleHistory,mode,ipv6):[];
    annotationAt=current?.ts;
    cursors.push(draw(plot,visibleHistory,mode,hidden,ipv6,scrub,undefined,{...interaction,annotations}));
    if(!comparison.hidden){
      const [unit]=chartSpec(compareMode,ipv6);
      compareTitle.textContent=compareMode==='Link'?'Link':compareMode==='Traffic'?'Traffic':compareMode+' · '+unit;
      cursors.push(draw(comparePlot,visibleHistory,compareMode,compareHidden,ipv6,scrub,undefined,interaction));
    }
    if(lastPoint!=null){
      const index=Math.round((lastPoint-visibleHistory.start)/visibleHistory.step);
      if(index>=0&&index<visibleHistory.slots){
        for(const move of cursors)move?.(index);
      }else{
        chartView.pinned=false;
        scrub(null);
      }
    }
  }
  function chartLegend(container,metric,selection){
    const [,,...names]=chartSpec(metric,ipv6);
    const palette=seriesColors(metric);
    const repaint=()=>{
      for(const [i,b] of Array.from(container.children).entries())b.setAttribute('aria-pressed',String(!selection.has(i)));
      chartNote();paint();
    };
    container.replaceChildren(...names.map((n,i)=>{
      function solo(){
        const showAll=selection.size===names.length-1&&!selection.has(i);
        selection.clear();
        if(!showAll)names.forEach((_,j)=>{if(j!==i)selection.add(j);});
        repaint();
      }
      const b=button('',[dot(palette[i]),n],()=>{
        if(selection.has(i))selection.delete(i);
        else if(selection.size<names.length-1)selection.add(i);
        repaint();
      },!selection.has(i));
      b.title='Double-click or press Alt+Enter to show only '+n+' or restore all series';
      b.ondblclick=solo;
      b.onkeydown=e=>{
        if(e.key==='Enter'&&e.altKey){e.preventDefault();solo();}
      };
      return b;
    }));
  }
  function controls() {
    if(compareMode===mode){compareMode='';compareHidden.clear();}
    compare.children[0].value=compareMode;
    for(const option of compare.children[0].children)option.disabled=option.value===mode;
    ranges.children[0].value=String(periods[period]);
    if(native)filters.sync(mode,compareMode);
    for(const b of tabs.children) b.setAttribute('aria-pressed',String(b.textContent===mode));
    chartLegend(legend,mode,hidden);
    if(compareMode)chartLegend(compareLegend,compareMode,compareHidden);
    updateUnits();
    chartNote();
    paint();
  }
  function updateUnits(){
    const shown=chartView.history(history);
    const step=shown?.step||chartSteps[subranges[period]?.[0]||period];
    if(mode==='Traffic'&&shown){
      // A one-second timeline can contain older, minute-long observations.
      // Use the actual spans of visible traffic, excluding comparison-only rows.
      const spans=new Set();
      for(const row of shown.rows){
        if(!sampleCount(row,mode,ipv6))continue;
        spans.add(row.metricResolutions?.Traffic||row.resolution||step);
        if(spans.size>1)break;
      }
      const [span]=spans;
      units.textContent=spans.size>1?'Mixed intervals':span?durationText(span)+(span>1?' mean':''):'';
      return;
    }
    const unit=chartSpec(mode,ipv6)[0];
    const family=mode==='DNS'?(ipv6?'AAAA':'A'):(ipv6?'IPv6':'IPv4');
    const scope=ipv6Charts[mode]?family+' · ':'';
    const resolution=step===1?metricCadence(mode)+'s':durationText(step);
    if(mode==='Link'){units.textContent='Negotiated speed';return;}
    if(counterChart(mode)){units.textContent=durationText(Math.max(step,30))+' · totals';return;}
    units.textContent=scope+resolution+(mode==='Loss'?' loss':step===1?'':' mean')+(mode==='Traffic'?'':' · '+unit);
  }
  function chartNote() {
    note.replaceChildren();
    totals.replaceChildren();
    const shown=chartView.history(history);
    if(!shown)statistics.update(null);
    if(shown){
      const family=ipv6?'IPv6':'IPv4';
      const sum=i=>shown.rows.reduce((n,r)=>n+(r[i]||0),0);
      const total=shown.rows.reduce((n,r)=>n+sampleCount(r,mode,ipv6),0);
      const buckets=shown.rows.some(r=>!Array.isArray(r[41]));
      const packets=mode==='Loss'&&shown.rows.length&&shown.rows.every(r=>Array.isArray(r[40]));
      if(packets&&total)totals.append(lossSummary(shown,ipv6));
      const count=mode==='DNS'?sum(ipv6?34:35):ipv6?sum(33):shown.live?sum(39):(shown.probes4??sum(1));
      const failures=mode==='DNS'?sum(ipv6?32:3):sum(ipv6?31:2);
      const summary=mode==='DNS'?'All three DNS targets failed':'Both '+family+' targets failed';
      const description=packets?'All WAN pings lost · ':summary+' in ';
      const stats=ipv6Charts[mode]&&count&&(total||shown.live)?cap(description+val(failures,0)+' of '+val(count,0)+' checks'):null;
      note.append(div('rowx',cap(el('strong','',mode==='Link'?'Link state':sampleLabel(total,buckets)),' · Local time'),stats));
      const [unit,start,...labels]=chartSpec(mode,ipv6);
      const peaks=[];
      for(const [i,label] of labels.entries()){
        if(hidden.has(i)||mode==='Link')continue;
        const index=chartColumn(mode,start,ipv6,i);
        const values=shown.rows.map(r=>chartValue(r,mode,ipv6,i,index)).filter(Number.isFinite);
        if(!values.length)continue;
        const max=Math.max(...values);
        peaks.push(label+' '+(counterChart(mode)?val(max,0):mode==='Traffic'?speedLabel(max):mode==='DNS'?dnsTime(max):mode==='Loss'?percentageNumber(max)+' %':val(max,2,' '+unit)));
      }
      const heading=counterChart(mode)?'Peak counts':mode==='Loss'?'Peak loss':shown.step===1?'Peaks':'Peak means';
      statistics.update(shown,mode,ipv6,hidden,peaks.length?heading+' · '+peaks.join(' · '):'');
      if(shown.portWarning)note.append(cap(shown.portWarning));
      if(shown.portLimited)note.append(cap('Partial interface history.'));
      if(shown.portRetry)note.append(cap('Interface history unavailable. Retrying…'));
      if(shown.coarse)note.append(cap('Older points use saved intervals.'));
      if(shown.retry||shown.buffered===false)note.append(cap('Full resolution unavailable. Showing available readings.'));
      if(shown.live&&mode==='Loss')note.append(cap('Includes current probes. Rolling totals use completed minutes.'));
      const days=cfg?.metric_days?.[mode.toLowerCase()];
      if(days)note.append(cap('Saved '+mode+' history · '+days+' day'+(days===1?'':'s')+' maximum'));
      if(shown.slots>1&&shown.rows.length===1)note.append(cap('Collecting readings…'));
      const age=Date.now()/1000-shown.at;
      if(chartError||age>360||age< -120)note.append(div('notice','Check chart freshness. Last summary '+stamp(shown.at,true)+'.'));
      if(shown.history_available===false)note.append(div('notice','The history source is unavailable.'));
      if(shown.skipped)note.append(cap(val(shown.skipped,0)+' malformed history rows skipped.'));
      if(shown.index_recovered_at)note.append(cap('Chart index rebuilt from history on '+stamp(shown.index_recovered_at,true)+'.'));
    }
  }
  function chartDue() {
    // Use elapsed browser time for retries, and compare timestamps only
    // within the router's clock. A clock correction cannot freeze refresh.
    const elapsed=Date.now()-checkedAt;
    if(checkedAt==null||elapsed<0||elapsed>=60000||checkedSample!==current?.ts)return true;
    const waiting=!history||chartError||pendingAt!=null||current?.ts>history.at||current?.ts<history.at-120;
    return waiting&&elapsed>=chartRetry;
  }
  function focusIncident(){
    if(!visibleHistory||pendingAt==null)return;
    // Deltas end at the observation timestamp. A boundary observation
    // belongs to the preceding interval, including on a comparison plot.
    const h=visibleHistory;
    const at=counterChart(mode)&&h.step>1&&pendingAt>h.start?pendingAt-1:pendingAt;
    const index=Math.floor((at-h.start)/h.step);
    if(mode==='Link'&&at<=h.at&&index>=0&&index<h.slots&&h.portLinkData?.some((_,i)=>Number.isFinite(portLinkValue(h,index,i)))){
      scrub(index);
      pendingAt=null;
      return;
    }
    if(locateIncident(h,at,cursors[0]?scrub:null,text=>note.append(cap(text)))==null)pendingAt=null;
  }
  async function getChart(retry=false){
    const id=++requestID, key=period;
    chartRetry=retry?Math.min(60000,chartRetry*2):5000;
    checkedAt=Date.now();
    checkedSample=current?.ts;
    try {
      const [source,slots]=subranges[key]||[key,null];
      const payload=await fs.read(files[source]);
      if(id!==requestID)return;
      // Refresh notices without replacing focused controls or an active tooltip.
      if(history&&payload===chartPayload){
        chartError=false;chartNote();
        if(overlays&&annotationAt!==current?.ts)paint();
        focusIncident();return;
      }
      const obj=JSON.parse(payload);
      if(![2,3].includes(obj.version)||!Array.isArray(obj.rows)||!obj.slots||!obj.step)throw Error();
      if(native&&!sameProfile(cfg,obj.profile)){savedChart=history=chartPayload=null;chartError='profile';}
      else{
        if(slots){
          if(obj.slots<slots||obj.step!==chartSteps[source])throw Error();
          obj.start+=(obj.slots-slots)*obj.step;
          obj.slots=slots;
          obj.rows=obj.rows.filter(r=>r[0]>=obj.start&&r[0]<obj.start+slots*obj.step);
          obj.probes4=obj.rows.reduce((sum,r)=>sum+(r[39]??r[1]),0);
        }
        savedChart=obj;chartPayload=payload;chartError=false;
        if(!performance.frame)history=native?performanceBase(obj):obj;
      }
    }catch(err){
      if(id!==requestID)return;
      chartError=true;
      if(history){chartNote();return;}
    }
    if(performance.frame||native&&activeMetrics().some(isFiltered))return redrawLive();
    controls();
    focusIncident();
  }
  async function inspectIncident({port,metric,since,range,v6}){
    pendingAt=null;
    if(port){
      selectedInterface=port;
      portPanel?.markPort(port);
      compareHidden.clear();
    }
    layout.reveal('performance');
    if(ipv6Charts[metric]){
      ipv6=v6;
      lastKey='';
      sync();
    }
    mode=metric;
    resetViewport();renderID++;
    pendingAt=since;
    hidden.clear();
    if(period!==range){
      period=range;
      savedChart=history=chartPayload=null;
      chartError=false;
    }
    controls();
    main.scrollIntoView?.({block:'start'});
    await getChart();
  }
  function selectMetric(name){
    if(mode===name)return;
    pendingAt=null;
    mode=name;
    hidden.clear();
    return selectedChart();
  }
  function openPort(port,metric='Traffic',reveal=true){
    if(port!=='@all'&&!cfg?.monitored_interfaces.includes(port))return;
    selectedInterface=port;
    portPanel?.markPort(port);
    pendingAt=null;
    mode=metric;
    hidden.clear();
    compareHidden.clear();
    if(reveal){
      layout.reveal('performance');
      main.scrollIntoView?.({block:'start'});
      plot.focus?.({preventScroll:true});
    }
    return selectedChart();
  }
  for(const m in charts)tabs.append(button('',m,()=>selectMetric(m),mode===m));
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
  function updateProbes(){
    const s=current.sample;
    const group=n=>n>60?archive?.windows[n]:current.windows?.[n];
    const reach=group(reachMinutes),resolver=group(dnsMinutes);
    const stats=summarize(s,reach||(reachMinutes>60?{}:null),ipv6);
    const dns=summarize(s,resolver||(dnsMinutes>60?{}:null),ipv6);
    if(!native){
      reachabilityDetails.replaceChildren(legacyReachability(s,stats,ipv6,dns));
      return;
    }
    function period(data,size,keys){
      const coverage=data?.coverage?.[ipv6?'6':'4'];
      const partial=keys.some(key=>coverage?.[key]<data?.minutes);
      const note=windowMessage(data,size)||(partial?'Partial coverage':'');
      const at=size>60?archive?.at:current.ts;
      const targets=data&&at===targetHistory?.at?targetHistory?.targets?.[size]:null;
      const start=size>60?data?.start:(Math.floor(at/60)+1-size)*60;
      return {note,size,at,start,targets};
    }
    probes.update(s,ipv6,stats,dns,period(reach,reachMinutes,['latency','jitter','loss']),
      period(resolver,dnsMinutes,['dns']));
  }
  function sync() {
    const r=current;
    if(!r||!cfg?.enabled)unitControls.preview(null,null);
    const label=(text,kind='warn')=>state.replaceChildren(tag(text,kind));
    const notice=text=>alertbox.append(div('notice',text));
    alertbox.replaceChildren();
    meta.replaceChildren();
    tiles.hidden=!r;
    layout.available({health:cfg?.enabled,performance:cfg?.enabled,interfaces:r,router:r,
      reachability:r,connectivity:r,usage:native&&r,incidents:r});
    protocols.children[0].setAttribute('aria-pressed',String(!ipv6));
    protocols.children[1].setAttribute('aria-pressed',String(ipv6));
    windows.children[0].value=String(minutes);
    reachWindow.children[0].value=String(reachMinutes);
    dnsWindow.children[0].value=String(dnsMinutes);
    coverage.textContent='';
    const serviceLabel=serviceLabels[service?.state]||{
      missing:cfg?.enabled?'Collector status unavailable':'Collector status not recorded',
      pending:'Waiting for collector status',
      stale:'Collector status stale',unreadable:'Collector status unavailable'
    }[service?.state];
    if(r) {
      const age=Math.floor(Date.now()/1000-r.ts);
      meta.textContent=age<0?stamp(r.ts):age<60?age+'s ago':ago(age)+' ago';
      meta.title=r.host+' · Last completed summary '+stamp(r.ts,true);
    }
    if(!cfg) {
      const messages={
        missing:['Configuration missing','The monitoring profile was not found.'],
        invalid:['Invalid configuration','The saved monitoring profile is invalid.'],
        denied:['Configuration access denied','LuCI permission to read the monitoring profile was denied.'],
        unreadable:['Configuration unavailable','The monitoring profile could not be read.']
      };
      const [head,message]=messages[configuration.state];
      label(head);
      notice(message+(native&&['missing','invalid'].includes(configuration.state)?' Use the Settings tab to repair the profile.':''));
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
    const long=minutes>60;
    const windowFor=n=>n>60?archive?.windows[n]:r.windows?.[n];
    const selected=windowFor(minutes);
    const measured=selected?.coverage?.[ipv6?'6':'4'];
    if(collectorReady) {
      if(missed)label('Refresh failed');
      else if(stale)label('Stale data');
      else if(active.length)label(active.length+' active incident'+(active.length>1?'s':''),'failed');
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
    // Live counters are timestamped independently. A stopped collector or a
    // frozen counter stream will still clear the fast rates.
    const currentRates=collectorReady?live:null;
    const family=ipv6?'IPv6':'IPv4';
    coverage.textContent=windowMessage(selected,minutes);
    if(ipv6&&!s.route6&&selected?.probes?.cf6)
      coverage.textContent=[coverage.textContent,'No IPv6 WAN route now'].filter(Boolean).join(' · ');
    if(lastKey===r.ts) {
      if(portPanel&&portPanel.live!==currentRates)portPanel.updateRates(currentRates);
      return;
    }
    lastKey=r.ts;
    const stats=summarize(s,selected||(long?{}:null),ipv6);
    const {latency,jitter,loss,sent,received,queried,success,complete}=stats;
    const partial=long&&!selected?.minutes?'No saved measurements':ipv6&&!s.route6?'No IPv6 WAN route':family+' probe results incomplete';
    const replies=complete?[val(received,0)+' of '+val(sent,0)+' WAN replies ',sp('lost-count','· '+val(sent-received,0)+' lost')]:partial;
    const meanTile=(name,value,description)=>tile(name,'pulse',val(value,2),value==null?'':'ms',description);
    tiles.className='tiles';
    tiles.replaceChildren(
     meanTile('WAN latency',latency,complete||long&&latency!=null?family+' · Mean round trip':partial),
     meanTile('Jitter',jitter,family+' · Mean variation'),
     tile('Packet loss','loss',percentageNumber(loss),complete?'%':'',replies,true),
     tile('DNS success','net',queried?percentageNumber(100*success/queried):'—',queried?'%':'',
          queried?val(success,0)+' of '+val(queried,0)+' lookups · '+(ipv6?'AAAA':'A'):'No measured lookups',true));
    for(const [i,metric] of ['Latency','Jitter','Loss','DNS'].entries()){
      const card=tiles.children[i];
      const covered=measured?.[metric.toLowerCase()];
      if(Number.isInteger(covered)&&covered<selected.minutes)
        card.append(div('coverage-gap',val(covered,0)+' of '+val(long?selected.minutes:minutes,0)+' min complete'));
      card.setAttribute('role','button');
      card.tabIndex=0;
      card.title='Show '+metric+' history';
      const select=()=>{
        layout.reveal('performance');
        pendingAt=null;
        mode=metric;
        hidden.clear();
        selectedChart();
        main.scrollIntoView?.({block:'nearest'});
        plot.focus?.({preventScroll:true});
      };
      card.addEventListener('click',select);
      card.addEventListener('keydown',event=>{
        if(event.key==='Enter'||event.key===' '){event.preventDefault();select();}
      });
    }
    const links=div('links',
      portTile(wan,'WAN link','net',cfg.wan_expected_mbps,cfg.wan_interface),
      cfg.lan_uplink?portTile(ap,'LAN uplink','wifi',cfg.lan_expected_mbps,cfg.lan_uplink):null);
    if(!portPanel){
      portPanel=portList(portControl,openPort,selectedInterface,sortState,unitControls.preview);
      interfaceDetails.replaceChildren(portPanel.node);
    }
    portPanel.update(s.ports,r.port_hosts,currentRates,r.ts,s);
    const healthLayout='health section'+(cfg.lan_uplink?' has-lan':'')+(cfg.speedtest_enabled?' has-speed':'');
    routerDetails.replaceChildren(div(healthLayout,links,systemPanel(s.system),
      cfg.speedtest_enabled?speedPanel(r.latest_speedtest,s.speedtest_running):null));
    filters.populate(r.port_hosts);
    updateProbes();
    reliability.update(r,ipv6);
    usage.update(r,visibleHistory,mode,ipv6);
    showTimeline(incidentDetails,r,inspectIncident);
  }
  async function refreshTraffic(manual=false) {
    if(readingTraffic||!cfg?.enabled||!native)return;
    const generation=profileKey;
    readingTraffic=loadTraffic.disabled=true;
    try {
      const next=await trafficSnapshot();
      if(generation!==profileKey||(!manual&&portInterval==='0'))return;
      // Router timestamps measure transfer time. The browser's clock measures
      // how long a snapshot has been frozen, even when the two clocks differ.
      next.seenAt=Date.now();
      const elapsed=previousCounters?(next.seenAt-previousCounters.seenAt)/1000:Infinity;
      const span=previousCounters?elapsedSeconds(previousCounters,next):NaN;
      const restarted=next.generation&&next.generation!==previousCounters?.generation;
      if(span===0&&!restarted) {
        if(elapsed<0||elapsed>=15)live=null;
        return;
      }
      // A frozen stream can still have one unseen snapshot. Compare elapsed
      // times so a fixed offset between the browser and router doesn't matter.
      const lag=elapsed-span;
      const fresh=elapsed>=0&&elapsed<=90&&lag<15;
      if(next.generation)live=(restarted||fresh||elapsed>90&&Math.abs(lag)<15)?snapshotRates(next):null;
      else live=fresh?liveRates(previousCounters,next):null;
      if(live)live.paused=portInterval==='0';
      previousCounters=next;
    }catch(err){
      previousCounters=live=null;
    }finally{
      readingTraffic=loadTraffic.disabled=false;
      if(portPanel&&generation===profileKey&&service?.state==='running'&&portPanel.live!==live)
        portPanel.updateRates(live);
    }
  }
  async function update(force,initial) {
    if(busy)return;
    const epoch=liveEpoch;
    busy=true;
    try {
      const loaded=initial||await readConfiguration();
      if(epoch!==liveEpoch||paused)return;
      configuration=loaded;
      cfg=configuration.profile;
      const key=JSON.stringify(configuration);
      const changed=key!==profileKey;
      if(changed) {
        profileKey=key;
        windowRequest++;archive=null;windowError=false;
        selectedInterface='@all';
        portFeed.reset();
        prefs.profile(cfg);
        minutes=duration('summaryMinutes');
        reachMinutes=duration('reachabilityMinutes');
        dnsMinutes=duration('dnsMinutes');
        trafficUnit=prefs.get('trafficUnit');
        linkUnit=prefs.get('linkUnit');
        unitControls.sync();
        hidden.clear();
        compareHidden.clear();
        resetViewport();chartDetail.clear();
        reliability.reset();
        usage.reset();
        performance.reset();renderID++;
        current=lastPoint=savedChart=history=visibleHistory=chartPayload=previousCounters=live=portPanel=null;
        checkedAt=checkedSample=pendingAt=null;
        lastKey='';
        missed=chartError=false;
        requestID++;
        tiles.replaceChildren();
        for(const section of [interfaceDetails,routerDetails,reachabilityDetails,incidentDetails])section.replaceChildren();
        controls();
      }
      const requests=[];
      if(native)requests.push(readService().then(next=>{service=next;}));
      if(changed&&(portInterval!=='0'||trafficScope!=='Both'))requests.push(refreshTraffic(true));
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
      if(epoch!==liveEpoch||paused)return;
      if(Math.max(minutes,reachMinutes,dnsMinutes)>60&&cfg?.enabled&&(force||!archive||archive.at!==current?.ts))await readWindows();
      sync();
      // Optional historical analysis never gates the live charts.
      const snapshot=current;
      if(!missed)reliability.load(snapshot,()=>ipv6,()=>!paused&&epoch===liveEpoch&&current===snapshot);
      if(cfg?.enabled&&(force||chartDue())){
        const retry=!force&&checkedAt!=null&&checkedSample===current?.ts;
        // Once the live series covers the range it no longer depends on
        // the coarse fallback. Avoid reloading that file every minute.
        const covered=history?.live&&!history.coarse&&!history.retry&&!chartError&&
          pendingAt==null&&(history.step>=180||performance.frame?.started<=history.start);
        if(!force&&covered){
          checkedAt=Date.now();checkedSample=current?.ts;
        }else await getChart(retry);
      }
    } finally {busy=false;indicate();}
  }
  if(window.ResizeObserver){
    const widths=new Map();
    const obs=new ResizeObserver(entries=>{
      for(const {target,contentRect} of entries){
        const width=contentRect.width;
        if(width&&Math.abs((widths.get(target)||0)-width)>1){
          if(target===plot)paint();
        }
        widths.set(target,width);
      }
    });
    obs.observe(plot);
  }
  controls();
  poll.add(automaticUpdate,cadence);
  if(native&&portInterval!=='0')poll.add(automaticTraffic,Number(portInterval));
  return update(true,initialConfig).then(async()=>{
    if(native&&cfg?.enabled){
      try{
        const frame=JSON.parse(await fs.read(liveFile));
        if(service?.state==='running'){
          performance.accept(frame);
          online=true;
          statusRead=Date.now();
          await redrawLive();
        }
      }catch(err){online=false;}
    }
    if(native&&!online)setCadence(5);
    indicate();
    return root;
  });
 }
});
