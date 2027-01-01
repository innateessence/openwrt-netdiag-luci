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
  Utilization:['%',20,'CPU','Conntrack'],
  'Latency IPv6':['ms',22,'Cloudflare','Google']
};
// Counter rates, link speeds and historical measurements are stored in Mb/s.
const rateFactors={'Kb/s':1000,'KB/s':125,'Mb/s':1,'MB/s':1/8,'Gb/s':1/1000,'GB/s':1/8000};
const refreshChoices=['0','5','10','30','60'];
let trafficUnit='Mb/s';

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
function rate(mbps) {
 return Number.isFinite(mbps)?mbps*rateFactors[trafficUnit]:null;
}
function rateText(value,withUnit=false) {
 if(!Number.isFinite(value))return '—';
 // Keep small transfers visible even in GB/s.
 const digits=value>0?Math.min(13,Math.max(2,3-Math.floor(Math.log10(value)))):0;
 return val(value,digits,withUnit?' '+trafficUnit:'');
}
function incidentText(message) {
 // Both old and new reports include a human-readable Ethernet rate.
 return String(message).replace(/(\d+) Mbps\b/g,(_,n)=>rateText(rate(+n),true))
  .replace(/observed (\d+) (?=full|half|unknown)/g,(_,n)=>'observed '+rateText(rate(+n),true)+' ');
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
 return tile(name,key,p&&!p.up?'Down':speed==null?'Unknown':rateText(speed),speed==null?'':trafficUnit,
  sp(condition.problem?'bad':'good',port+' · '+condition.text),key==='wifi');
}
function table(labels,rows) {
 const head=el('thead','',el('tr','',labels.map(x=>el('th','',x))));
 return div('tblwrap',el('table','',head,el('tbody','',rows.map(r=>el('tr','',r.map(x=>el('td','',x)))))));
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

function liveRates(before,after) {
 const seconds=after.ts-before.ts;
 if(seconds<=0||seconds>90)return null;
 const rates=new Map();
 for(const name of cfg.monitored_interfaces){
  const old=before.ports[name], next=after.ports[name];
  if(!old||!next)continue;
  const delta=key=>Number.isSafeInteger(next[key])&&Number.isSafeInteger(old[key])&&
    old[key]>=0&&next[key]>=old[key]?(next[key]-old[key])/125000/seconds:null;
  const rx=delta('rx_bytes'),tx=delta('tx_bytes');
  if(rx!=null||tx!=null)rates.set(name,{rx_mbps:rx,tx_mbps:tx});
 }
 return rates.size?{rates,seconds}:null;
}

function portList(ports,hosts) {
 const cells=new Map(),cadence=sp('caption');
 const rows=cfg.monitored_interfaces.map(k=>{
  const p=ports[k],d=p?.delta||{};
  const role=k===cfg.wan_interface?'WAN':k===cfg.lan_uplink?'LAN uplink':'';
  const expected=k===cfg.wan_interface?cfg.wan_expected_mbps:cfg.lan_expected_mbps;
  const warn=role&&linkCondition(p,expected).problem;
  const count=n=>sp(n>0?'bad':'',val(n,0));
  const rx=sp(''),tx=sp('');
  cells.set(k,{rx,tx});
  const status=!p?'Unavailable':!p.up?'Down':rateText(rate(p.mbps),true);
  const hostname=div('porthost',hostLabel(hosts,k));
  return [sp('rowx',dot(warn?'var(--amber)':p?.up?'var(--green)':'var(--line)'),el('strong','',k),sp('caption',role)),
    hostname,sp(warn?'bad':!p?.up?'faded':'',status),
    rx,tx,count(d.rx_crc_errors),
    sp('',count(d.rx_errors),' / ',count(d.tx_errors)),sp('',count(d.rx_dropped),' / ',count(d.tx_dropped)),count(d.carrier_changes)];
 });
 // Only replace the changing counters between samples, preserving horizontal scrolling.
 function updateRates(live) {
  cadence.textContent=live?'RX/TX over the last '+val(live.seconds,1)+' s · Counters per sample':
   'Rates and counter changes since the previous sample';
  for(const [name,cell] of cells) {
   const usage=live?live.rates.get(name):ports[name];
   cell.rx.textContent=rateText(rate(usage?.rx_mbps));
   cell.tx.textContent=rateText(rate(usage?.tx_mbps));
  }
 }
 const node=panel('Monitored interfaces',cadence,
  table(['Interface','Hostname','Link','RX '+trafficUnit,'TX '+trafficUnit,'CRC','Errors RX / TX','Drops RX / TX','Carrier Δ'],rows));
 return {node,updateRates};
}

function measuredProbe(probe) {
 return Number.isInteger(probe?.sent)&&probe.sent>0&&
  Number.isInteger(probe.received)&&probe.received>=0&&probe.received<=probe.sent;
}
function probes(s) {
 const names={cf:'Cloudflare · IPv4',google:'Google · IPv4',ap:'AP · LAN',cf6:'Cloudflare · IPv6',google6:'Google · IPv6'};
 const rows=Object.entries(names).filter(([k])=>k==='ap'?Boolean(cfg.access_point_ipv4):!k.endsWith('6')||s.route6).map(([k,name])=>{
  const p=s.probes?.[k];
  if(!measuredProbe(p)) return [sp('rowx',dot('var(--amber)'),name),'Unavailable','—','—','—'];
  return [sp('rowx',dot(!p.received?'var(--red)':p.loss_pct?'var(--amber)':'var(--green)'),name),p.received+' / '+p.sent,ms(p.avg_ms),ms(p.jitter_ms),pct(p.loss_pct)];
 });
 const dns=Object.entries({openwrt:'openwrt.org',google:'google.com',cloudflare:'cloudflare.com'}).map(([key,name])=>{
  const result=s.dns?.[key];
  return sp(result?.ok?'':'bad',name+' · '+(result?.ok?ms(result.elapsed_ms):result?'Failed':'Unavailable'));
 });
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
  return div('',sp('rowx '+cls,ico(key),sp('labelx',name)),metric(rateText(rate(v)),trafficUnit));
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
   sp('msg',incidentText(e.message)+(e.action==='recovered'?' · '+ago(e.ts-e.since):'')),sp('caption',stamp(e.ts,true)))):[div('event faded','No incidents recorded.')]));
}
function ticks(x) {
 const v=Math.pow(10,Math.floor(Math.log10(x||1)));
 return [1,2,2.5,5,10].find(m=>m*v>=x)*v||x;
}
function draw(node,h,metricName,hidden) {
 const [defaultUnit,start,...labels]=charts[metricName];
 const traffic=metricName==='Traffic', unit=traffic?trafficUnit:defaultUnit;
 const value=(r,i)=>traffic?rate(r[start+i]):r[start+i];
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
 const g=svg('svg',{viewBox:'0 0 '+W+' '+H,role:'img','aria-label':metricName+' bucket means in '+unit});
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
     tip.append(row(sp('rowx',dot(colors[i]),labels[i]),el('strong','',traffic?rateText(v,true):val(v,2,' '+unit))));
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
 return Object.keys(profile).length===15&&['ram','disk'].includes(profile.storage)&&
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
  if(key!=='port_names')return JSON.stringify(value)===JSON.stringify(next);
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
 if(!sample.dns?.openwrt?.ok||!sample.dns?.google?.ok||!sample.dns?.cloudflare?.ok)warnings.push('DNS check failed or unavailable');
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
  styles.href=L.resource('view/status/@ND_STYLESHEET@');
  let current=null,history=null,period='day',mode='Latency',busy=false,missed=false,requestID=0;
  let configuration=initialConfig,profileKey='',service=null;
  let hidden=new Set(), lastKey='', chartError=false;
  let previousCounters=null, live=null, portPanel=null;
  let interval=preference('refreshSeconds',refreshChoices,'30');
  trafficUnit=preference('trafficUnit',Object.keys(rateFactors),'Mb/s');
  const selectUnit=selectControl('Traffic unit',Object.keys(rateFactors).map(key=>[key,key]),trafficUnit,value=>{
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
  const main=div('panel section inset',row(title('Performance'),ranges),tabs,row(legend,units),plot,note);
  root.append(styles,top,alertbox,tiles,main,detail);
  function paint() {
    if(!history){
      const message=chartError==='profile'?'Waiting for a chart summary for the saved settings.':
        chartError?'Chart data unavailable. Check the history job and LuCI access.':'Reading history…';
      plot.replaceChildren(div('empty',message));
      return;
    }
    draw(plot,history,mode,hidden);
  }
  function controls() {
    for(const b of ranges.children) b.setAttribute('aria-pressed',String(b.dataset.id===period));
    for(const b of tabs.children) b.setAttribute('aria-pressed',String(b.textContent===mode));
    const [defaultUnit,start,...names]=charts[mode];
    const unit=mode==='Traffic'?trafficUnit:defaultUnit;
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
      const foot=row(cap(el('strong','',val(sums[0],0)),' samples · Local time'),cap('Both IPv4 probes failed: ',el('strong','',val(sums[1],0)),' · All three DNS checks failed: ',el('strong','',val(sums[2],0))));
      note.append(foot);
      if(history.rows.length<2)note.append(cap('Collecting history. The first measurements appear at the right edge.'));
      if(chartError || Date.now()/1000-history.at>360)note.append(div('notice','Chart updates delayed. Last summary '+stamp(history.at,true)+'.'));
      if(history.history_available===false)note.append(div('notice','The history source is unavailable.'));
      if(history.skipped)note.append(cap(val(history.skipped,0)+' malformed history rows skipped.'));
      if(history.index_recovered_at)note.append(cap('Chart index rebuilt from history on '+stamp(history.index_recovered_at,true)+'.'));
    }
    paint();
  }
  async function getChart(){
    const id=++requestID, key=period;
    try {
      const obj=JSON.parse(await fs.read(files[key]));
      if(id!==requestID)return;
      if(obj.version!==2||!Array.isArray(obj.rows)||!obj.slots||!obj.step)throw Error();
      if(native&&!sameProfile(cfg,obj.profile)){history=null;chartError='profile';}
      else{history=obj;chartError=false;}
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
    if(lastKey===r.ts) {
      portPanel.updateRates(currentRates);
      return;
    }
    lastKey=r.ts;
    const measured=[s.probes?.cf,s.probes?.google].filter(measuredProbe);
    const received=measured.reduce((total,probe)=>total+probe.received,0);
    const sent=measured.reduce((total,probe)=>total+probe.sent,0);
    const complete=measured.length===2;
    const l=measured.map(probe=>probe.avg_ms).filter(Number.isFinite);
    const loss=complete?100*(sent-received)/sent:null;
    tiles.className=cfg.lan_uplink?'tiles':'tiles wan-only';
    tiles.replaceChildren(portTile(wan,'WAN link','net',cfg.wan_expected_mbps,cfg.wan_interface),
     ...(cfg.lan_uplink?[portTile(ap,'LAN uplink','wifi',cfg.lan_expected_mbps,cfg.lan_uplink)]:[]),
     tile('WAN latency','pulse',l.length?val(l.reduce((x,y)=>x+y,0)/l.length,2):'—',l.length?'ms':'',complete?'IPv4 target mean':'Partial IPv4 results'),
     tile('Packet loss','loss',val(loss,1),complete?'%':'',complete?received+' of '+sent+' WAN replies':'IPv4 probe results incomplete',true));
    portPanel=portList(s.ports,r.port_hosts);
    portPanel.updateRates(currentRates);
    detail.replaceChildren(div('cols section',systemPanel(s.system),cfg.speedtest_enabled ? speedPanel(r.latest_speedtest,s.speedtest_running) : null),portPanel.node,probes(s),events(r));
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
      live=elapsed>=0&&elapsed<=90?liveRates(previousCounters,next):null;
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
        current=history=previousCounters=live=portPanel=null;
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
