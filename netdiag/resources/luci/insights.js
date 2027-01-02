const reliabilityPeriods=[
 [1,'24h',48,['24h ago','18h','12h','6h','Now']],
 [7,'7d',42,['7d ago','3d 12h','Now']],
 [30,'30d',60,['30d ago','20d','10d','Now']]
];
const reliabilityGroups=[['idle','Idle'],['down','Download'],['up','Upload']];
const reliabilityMinuteCount=n=>Number.isSafeInteger(n)&&n>=0;

function reliabilityMinutes(n){
 if(n==null)return '—';
 return [n>=1440?Math.floor(n/1440)+'d':'',n%1440>=60?Math.floor(n%1440/60)+'h':'',n%60?n%60+'m':''].filter(Boolean).join(' ')||'0m';
}

function reliabilityPercent(info){
 if(!info?.known)return '—';
 const value=100*(info.known-info.lost)/info.known;
 return (value>0&&value<0.001?'<0.001':Number(value.toFixed(value>99.9||value<0.1?3:2)))+'%';
}

function reliabilityCoverage(info,days){
 if(!info)return '—';
 const whole=days*1440;
 const value=100*info.known/whole;
 if(info.known&&value<0.05)return '<0.1%';
 return info.known<whole&&value>=99.95?'<100%':value.toFixed(1)+'%';
}

function reliabilityValid(next){
 if(!Number.isSafeInteger(next?.at)||next.at<=0||next.at>8.64e12-60)return false;
 return ['4','6'].every(family=>{
  for(const [days] of reliabilityPeriods){
   const w=next.availability?.[family]?.[days];
   if(!w||!reliabilityMinuteCount(w.known)||w.known>days*1440)return false;
   if(w.known&&(![w.lost,w.outages,w.longest].every(reliabilityMinuteCount)||
      w.lost>w.known||w.outages>w.lost||w.longest>w.lost||
      w.lost>0&&(!w.outages||!w.longest)))return false;
  }
  if(['unavailable','unconfigured'].includes(next.load?.state))return true;
  return reliabilityGroups.every(([key])=>{
   const p=next.load?.[family]?.[key];
   return p&&reliabilityMinuteCount(p.n)&&(p.ms===null||Number.isFinite(p.ms)&&p.ms>=0);
  });
 });
}

// A summary-only cache still provides the totals. Validate its optional strip
// separately so a truncated strip never paints fabricated outages or coverage.
function reliabilitySegments(info,days,count,at){
 const segments=info?.segments;
 if(!Array.isArray(segments)||segments.length!==count)return null;
 const end=Math.floor(at/60)*60+60,start=end-days*86400;
 const span=(end-start)/count,minutes=span/60;
 let known=0,lost=0;
 for(const [i,s] of segments.entries()){
  const from=start+i*span,to=from+span;
  if(!s||s.start!==from||s.end!==to||![s.known,s.missing,s.lost].every(reliabilityMinuteCount)||
     s.known+s.missing!==minutes||s.lost>s.known)return null;
  const first=s.first_outage;
  if(first!==null&&(!s.lost||!Number.isSafeInteger(first)||first%60||first<from||first>=to))return null;
  known+=s.known;lost+=s.lost;
 }
 return known===info.known&&lost===(info.lost??0)?segments:null;
}

function reliabilityPanel(initialDays=1,saveDays=()=>{},setFamily=()=>{},onHistoryChange=()=>{}){
 let period=reliabilityPeriods.find(item=>item[0]===initialDays)||reliabilityPeriods[0];
 let data=null,key=null,lastRead=0,request=0,current=null,v6=false;
 let rendered=null,segments=null,selected=null,focused=false;
 const dateTime=t=>displayClock.label(t,{date:true});
 const clockTime=t=>displayClock.label(t);
 const labels=['Availability','Outages','Downtime','Longest'];
 const statValues=labels.map(()=>el('strong',''));
 const stats=div('reliability-stats',labels.map((label,i)=>div('',statValues[i],sp('',label))));
 stats.setAttribute('aria-live','polite');
 const strip=div('reliability-strip');
 strip.setAttribute('aria-hidden','true');
 const slider=el('input','reliability-slider');
 slider.type='range';slider.min='0';slider.step='1';
 slider.setAttribute('aria-label','Inspect availability history');
 const timeline=div('reliability-history',strip,slider);
 const ticks=div('reliability-ticks');
 ticks.setAttribute('aria-hidden','true');
 const observed=sp('reliability-observed');
 const legend=div('reliability-legend',
  [['Online',''],['Outage',' reliability-outage'],['No data',' reliability-missing']].map(([label,cls])=>{
   const marker=el('i','reliability-state'+cls);
   marker.setAttribute('aria-hidden','true');
   return sp('',marker,label);
  }),observed);
 const interval=sp('reliability-interval');
 const fallback=sp('reliability-fallback');
 const rates=div('reliability-rates');
 const loadHeading=div('reliability-rate reliability-rate-head',sp('','Load'),sp(''),sp('','Median RTT'),sp('','vs. idle'));
 const totalReadings=sp('');
 const signal=sp('reliability-signal');
 const loadFooter=div('connectivity-line reliability-load-status',totalReadings,signal);
 const latency=el('section','reliability-latency',div('connectivity-head',el('h3','','Latency under load'),sp('','Last hour')),loadHeading,rates,loadFooter);
 latency.setAttribute('aria-label','Latency under load');
 const periods=div('reliability-periods');
 const counts=div('reliability-counts');
 const probes=div('connectivity-pair connectivity-probes');
 const extra=div('connectivity-probe-details');
 const route=sp('connectivity-route');
 const details=el('details','reliability-details',el('summary','',sp('','Details'),route),
  div('connectivity-pair connectivity-details',el('section','reliability-period-details',el('h3','','Availability by period'),periods,
   cap('Only observed minutes count. WAN probes exclude the access point. Missing minutes break outage runs.')),
   extra,
   el('section','reliability-load-details',el('h3','','Latency readings · 1h'),counts,
    cap('Both WAN targets must reply. Idle ≤20% in both directions. Loaded ≥80% of plan speed in one direction with the other idle. At least 10 readings per group.'))));
 const description=sp('reliability-summary');
 description.hidden=true;
 const toggle=button('reliability-toggle','Connectivity',()=>{
  body.hidden=!body.hidden;
  description.hidden=!body.hidden;
  toggle.setAttribute('aria-expanded',String(!body.hidden));
  if(body.hidden)inspect(null);
 });
 toggle.setAttribute('aria-expanded','true');
 const families=[false,true].map(six=>button('','IPv'+(six?'6':'4'),()=>setFamily(six),six===v6));
 const familyControls=div('segments reliability-families',families);
 familyControls.setAttribute('role','group');
 familyControls.setAttribute('aria-label','Connectivity address family');
 const range=selectControl('WAN reliability window',reliabilityPeriods.map(([days,label])=>[String(days),label]),String(period[0]),choice=>{
  const next=reliabilityPeriods.find(([days])=>String(days)===choice);
  if(next&&next!==period){
   period=next;
   saveDays(period[0]);
   paint();
  }
 });
 const availability=el('section','reliability-availability',div('connectivity-head',el('h3','','WAN reliability'),range),
  stats,timeline,ticks,div('reliability-status',legend,interval,fallback));
 availability.setAttribute('aria-label','WAN reliability');
 const body=div('reliability-content',div('connectivity-pair reliability-body',availability,latency),probes,details);
 body.id='nd-connectivity-content';
 toggle.setAttribute('aria-controls',body.id);
 const head=div('reliability-head',el('h2','',toggle),description,familyControls);
 const node=el('section','panel section reliability connectivity',head,body);
 node.id='nd-connectivity';
 node.setAttribute('aria-label','Connectivity');
 node.hidden=true;

 function inspect(index){
  if(!segments||!Number.isInteger(index)||index<0||index>=segments.length)index=null;
  if(selected!==null&&strip.children[selected])delete strip.children[selected].dataset.selected;
  selected=index;
  interval.hidden=index===null;
  legend.hidden=!segments||index!==null;
  if(index===null)return;
  const s=segments[index];
  strip.children[index].dataset.selected='true';
  const sameDay=new Date(s.start*1000).toDateString()===new Date(s.end*1000).toDateString();
  const end=sameDay?clockTime(s.end):dateTime(s.end);
  const states=[];
  if(s.lost)states.push(reliabilityMinutes(s.lost)+' offline'+(s.first_outage===null?'':' at '+clockTime(s.first_outage)));
  if(s.missing)states.push(reliabilityMinutes(s.missing)+' unobserved');
  if(!states.length)states.push('Online throughout');
  const label=dateTime(s.start)+' – '+end+' · '+states.join(' · ');
  slider.value=String(index);
  slider.setAttribute('aria-valuetext',label);
  interval.textContent=label;
 }

 function point(event){
  const {left,width}=timeline.getBoundingClientRect();
  if(!segments||!width||!Number.isFinite(event.clientX))return;
  inspect(Math.max(0,Math.min(segments.length-1,Math.floor((event.clientX-left)*segments.length/width))));
 }
 slider.addEventListener('pointermove',event=>{if(event.pointerType==='mouse'||event.buttons)point(event);});
 slider.addEventListener('pointerleave',event=>{if(event.pointerType==='mouse'&&!focused)inspect(null);});
 slider.addEventListener('click',event=>{if(event.detail)point(event);});
 slider.addEventListener('pointercancel',()=>{if(!focused)inspect(null);});
 slider.addEventListener('input',()=>inspect(Number(slider.value)));
 slider.addEventListener('focus',()=>{focused=true;inspect(Number(slider.value));});
 slider.addEventListener('blur',()=>{focused=false;inspect(null);});
 slider.addEventListener('keydown',event=>{
  if(event.key==='Escape'){
   slider.blur?.();
   focused=false;
   inspect(null);
  }
 });

 function paintLatency(load){
  const ordered=reliabilityGroups.map(([key,label])=>[label,load?.[key]]);
  const baseline=load?.idle?.ms;
  const maximum=Math.max(...ordered.map(([,p])=>p?.ms??0))||1;
  const raised=[];
  const rows=ordered.map(([label,p],i)=>{
   const delta=i&&Number.isFinite(p?.ms)&&Number.isFinite(baseline)?p.ms-baseline:null;
   if(delta>=20)raised.push(label.toLowerCase());
   const meter=el('i','');
   meter.style.width=(p?.ms==null?0:p.ms/maximum*100)+'%';
   const track=sp('reliability-track',meter);
   track.setAttribute('aria-hidden','true');
   return div('reliability-rate',sp('',label),track,sp('',ms(p?.ms)),
    sp(delta>=20?'reliability-warning':'',delta==null?'—':(delta>0?'+':'')+ms(delta)));
  });
  const waiting=data?.load?.state==='unconfigured'?'Set both plan speeds in Settings to compare idle and loaded latency.':
    'Waiting for recent traffic and latency readings.';
  rates.replaceChildren(...(load?rows:[cap(waiting)]));
  loadHeading.hidden=loadFooter.hidden=!load;
  const readings=ordered.reduce((sum,[,p])=>sum+(p?.n||0),0);
  totalReadings.textContent=val(readings,0)+(readings===1?' reading':' readings');
  counts.replaceChildren(cap(load?ordered.map(([label,p])=>label+' '+val(p.n,0)).join(' · '):waiting));
  signal.className='reliability-signal'+(raised.length?' reliability-warning':'');
  signal.textContent=raised.length?'Possible queueing on '+raised.join(' and '):
   load&&ordered.every(([,p])=>Number.isFinite(p.ms))?'No queueing detected':'';
  if(raised.length)counts.append(cap('Other traffic and remote networks can also affect latency.'));
 }

 function paint(){
  const family=v6?'6':'4';
  const [days,label,count,axis]=period;
  const windows=data?.availability?.[family],info=windows?.[days];
  const pct=reliabilityPercent(info),coverage=reliabilityCoverage(info,days);
  const stale=data&&current?.ts-data.at>120;
  const status=stale?'As of '+dateTime(data.at):'';
  description.textContent=info?.known?[pct+' availability',val(info.outages,0)+(info.outages===1?' outage':' outages'),label,status].filter(Boolean).join(' · '):
   [info?'No readings in '+label:'Awaiting history',status].filter(Boolean).join(' · ');
  if(rendered?.data===data&&rendered.family===family&&rendered.days===days){
   observed.textContent=[coverage+' observed',status].filter(Boolean).join(' · ');
   fallback.textContent=fallbackLabel();
   return;
  }
  const retain=rendered?.family===family&&rendered.days===days;
  const active=retain?selected:null;
  rendered={data,family,days};
  for(const [i,value] of [pct,info?.known?val(info.outages,0):'—',reliabilityMinutes(info?.known?info.lost:null),
   reliabilityMinutes(info?.longest||null)].entries())statValues[i].textContent=value;
  segments=reliabilitySegments(info,days,count,data?.at);
  timeline.hidden=ticks.hidden=!segments;
  slider.disabled=!segments;
  fallback.hidden=!!segments;
  fallback.textContent=fallbackLabel();
  observed.textContent=[coverage+' observed',status].filter(Boolean).join(' · ');
  strip.replaceChildren(...(segments||[]).map(s=>el('i','reliability-state'+(s.lost?' reliability-outage':s.missing?' reliability-missing':''))));
  ticks.replaceChildren(...axis.map(text=>sp('',text)));
  if(segments){
   slider.max=String(count-1);
   const first=segments.findIndex(s=>s.lost);
   inspect(active??(first<0?count-1:first));
   if(active===null&&!focused)inspect(null);
  }else inspect(null);
  const comparisons=table(['Period','Available','Outages','Down','Observed'],reliabilityPeriods.map(([days,label])=>{
   const slot=windows?.[days];
   return [label,reliabilityPercent(slot),slot?.known?val(slot.outages,0):'—',reliabilityMinutes(slot?.known?slot.lost:null),
    reliabilityCoverage(slot,days)];
  }),'reliability-table');
  comparisons.children[0].setAttribute('aria-label','Compare WAN reliability');
  periods.replaceChildren(comparisons);
  paintLatency(['unavailable','unconfigured'].includes(data?.load?.state)?null:data?.load?.[family]);

  function fallbackLabel(){
   if(!info)return 'Awaiting history. Availability appears after the first completed minute.';
   return ['WAN history intervals unavailable',coverage+' observed',status].filter(Boolean).join(' · ');
  }
 }

 function reset(){
  request++;data=null;key=null;lastRead=0;current=null;rendered=null;
  node.hidden=true;
  route.textContent='';
  paint();
  onHistoryChange(null);
 }
 function update(snapshot,ipv6){
  current=snapshot;
  v6=ipv6;
  families.forEach((control,i)=>control.setAttribute('aria-pressed',String(Boolean(i)===v6)));
  node.hidden=!native||!current||!cfg?.enabled;
  if(!node.hidden)paint();
 }
 async function load(snapshot,ipv6,isCurrent){
  if(!native||!snapshot||!cfg?.enabled)return;
  const now=Date.now();
  if(data?.at===snapshot.ts||key===snapshot.ts&&now>=lastRead&&now-lastRead<10000)return;
  key=snapshot.ts;lastRead=now;
  const id=++request;
  let next;
  try{
   next=JSON.parse(await fs.read('/tmp/netdiag-app/charts/insights.json'));
  }catch(err){return; /* A cold cache or low RAM must not interrupt the live dashboard. */ }
  if(request!==id||!isCurrent()||!reliabilityValid(next)||!sameProfile(cfg,next.profile)||next.at>snapshot.ts+120)return;
  data=next;
  update(snapshot,ipv6());
  onHistoryChange(next);
 }
 function canExportHistory(){return !node.hidden&&!!segments;}
 function exportHistory(){
  if(!canExportHistory())return;
  const family=v6?'IPv6':'IPv4';
  const iso=t=>t===null?'':new Date(t*1000).toISOString();
  const csv=usageCsv([['family','start_utc','end_utc','minutes_down','minutes_unobserved','minutes_observed','first_outage_utc'],
   ...segments.map(s=>[family,iso(s.start),iso(s.end),s.lost,s.missing,s.known,iso(s.first_outage)])]);
  usageDownload('netdiag-wan-history.csv','text/csv;charset=utf-8',csv);
 }
 return {node,probes,extra,route,load,update,reset,canExportHistory,exportHistory};
}

function incidentExplanation(item){
 const key=item.key;
 if(/^short_wan/.test(key))return 'Both WAN targets missed consecutive probes. Check the loss chart to see when replies resumed.';
 if(/^wan_v[46]$/.test(key))return key==='wan_v6'?'IPv4 still answered. Inspect the IPv6 default route and prefix delegation.':
  'Compare the HTTPS result with ping replies. Successful HTTPS can indicate ICMP filtering.';
 if(/^ap6?$/.test(key))return 'The access point failed a wired LAN probe. Check the AP and its uplink before attributing the issue to Wi-Fi.';
 if(/_(errors|flaps|link)$/.test(key))return 'Check link negotiation and recent CRC errors. A change in both can point to the cable, transceiver or peer.';
 if(/^dns6?$|^slow_dns/.test(key))return 'The WAN answered pings. Check the local resolver and its upstream DNS servers.';
 if(/^(loss|latency|jitter)6?$/.test(key))return 'Compare AP response time with WAN load and port errors to narrow down the affected link.';
 return '';
}
function incidentMessage(item,elapsed){
 const message=incidentText(item.message)+elapsed;
 if(!item.evidence)return sp('msg',message);
 const reason=incidentExplanation(item);
 const severity=item.severity==='critical'?'Critical':'Warning';
 const panel=el('details','event-inspect',el('summary','msg',message),
  div('caption',el('strong','',severity+' · '),item.evidence),reason?cap(reason):null);
 panel.dataset.incident=item.key+'@'+item.since;
 return panel;
}

function showTimeline(node,report,inspect){
 const expanded=new Set();
 let focused=null;
 for(const panel of node.querySelectorAll?.('.event-inspect')||[]){
  if(panel.open)expanded.add(panel.dataset.incident);
  if(panel.contains(document.activeElement))focused=panel.dataset.incident;
 }
 node.replaceChildren(events(report,inspect));
 for(const panel of node.querySelectorAll?.('.event-inspect')||[]){
  if(expanded.has(panel.dataset.incident))panel.open=true;
  if(focused===panel.dataset.incident)panel.querySelector('summary').focus({preventScroll:true});
 }
}
