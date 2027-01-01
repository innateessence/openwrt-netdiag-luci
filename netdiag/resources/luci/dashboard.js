'use strict';
'require view';
'require fs';
'require poll';

let cfg;
const statusFile='@ND_STATUS_FILE@';
const periods={day:'24h',week:'7d',month:'30d'};
const files={day:'@ND_CHART_DIR@day.json',week:'@ND_CHART_DIR@week.json',month:'@ND_CHART_DIR@month.json'};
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
 const names={[cfg.lan_uplink]:'LAN uplink',[cfg.wan_interface]:'WAN'};
 const rows=cfg.monitored_interfaces.filter(k=>ports[k]).map(k=>{
  const p=ports[k],d=p.delta||{},rate=p.mbps;
  const expected=k===cfg.wan_interface?cfg.wan_expected_mbps:k===cfg.lan_uplink?cfg.lan_expected_mbps:0;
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
 let rows=Object.entries(names).filter(([k])=>s.probes[k]&&(k!=='ap'||Boolean(cfg.access_point_ipv4))).map(([k,name])=>{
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
 load() { return fs.read('@ND_DASHBOARD_CONFIG@').then(JSON.parse).catch(()=>({enabled:false})); },
 render(profile) {
  cfg=profile;
  if(!cfg.enabled) {
    const box=div('',title('Network Diagnostics'),cap('Monitoring is disabled. Configure the router profile to begin collecting samples.'));
    const link=el('a','','Open Network Diagnostics Settings');
    link.href=L.url('@ND_SETTINGS_ROUTE@');box.append(link);return box;
  }
  const root=div('');root.id='nd';
  const bg=getComputedStyle(document.body).backgroundColor.match(/[0-9]+/g);
  if(bg&&+bg[0]+ +bg[1]+ +bg[2]<340&&bg[3]!=='0')root.classList.add('nd-dark');
  const styles=el('link','');
  styles.rel='stylesheet';
  styles.href=L.resource('view/status/@ND_STYLESHEET@');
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
      state.replaceChildren(tag('Unavailable','warn'));meta.textContent='Network Diagnostics';
      alertbox.append(div('notice','Cannot read the status report. Sign in again, then check the collector and the LuCI read permission.'));
      return;
    }
    let age=Date.now()/1000-r.ts, stale=age>180||age< -120;
    const active=Object.values(r.active),s=r.sample,wan=s.ports[cfg.wan_interface],ap=s.ports[cfg.lan_uplink];
    let suspect=!s.route4||!wan.up||(cfg.wan_expected_mbps>0&&wan.mbps!==cfg.wan_expected_mbps)||!ap.up||(cfg.lan_expected_mbps>0&&ap.mbps!==cfg.lan_expected_mbps)||(Boolean(cfg.access_point_ipv4)&&!s.probes.ap.received)||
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
    tiles.replaceChildren(portTile(wan,'WAN link','net',cfg.wan_expected_mbps,cfg.wan_interface),portTile(ap,'LAN uplink','wifi',cfg.lan_expected_mbps,cfg.lan_uplink),
     tile('WAN latency','pulse',l.length?val(l.reduce((x,y)=>x+y,0)/l.length,2):'—','ms','IPv4 target mean'),
     tile('Packet loss','loss',val(loss,1),'%',sent?recv+' of '+sent+' WAN replies':'No IPv4 probes sent',true));
    detail.replaceChildren(div('cols section',systemPanel(s.system),cfg.speedtest_enabled ? speedPanel(r.latest_speedtest,s.speedtest_running) : null),portList(s.ports),probes(s),events(r));
  };
  async function update(force) {
    if(busy)return;
    busy=true; refresh.disabled=true;
    try {
      try {
        const next=JSON.parse(await fs.read(statusFile));
        if(next.schema!==1||(typeof next.host!=='string'||(cfg.hostname&&next.host!==cfg.hostname))||!next.ts||!next.sample?.ports?.[cfg.wan_interface]||!next.sample?.ports?.[cfg.lan_uplink]||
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
