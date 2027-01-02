// Keep report details folded until the user asks for a historical breakdown.
function reliabilityPanel(){
 const description=sp('caption'), content=div('reliability-detail');
 const head=el('summary','spread',sp('labelx','WAN reliability'),description);
 const node=el('details','panel section reliability report-panel',head,content);
 node.hidden=true;
 let data=null,key='',lastRead=0,request=0;
 function reset(){request++; data=null; key=''; lastRead=0; node.hidden=true;content.replaceChildren();}
 function minutes(n){
  if(!n)return '0 min';
  return (n>=1440?Math.floor(n/1440)+'d ':'')+(n%1440>=60?Math.floor(n%1440/60)+'h ':'')+(n%60?n%60+'m':'');
 }
 function percent(info){
  if(!info?.known)return '—';
  const measure=100*(info.known-info.lost)/info.known;
  return info.lost&&measure>99.999?'<100%':val(measure,3,'%');
 }
 function update(current,ipv6){
  node.hidden=!native||!current||!cfg?.enabled;
  if(node.hidden)return;
  const family=ipv6?'6':'4';
  const windows=data?.availability?.[family];
  const text='IPv'+family+' · ';
  if(!windows){
   description.textContent=text+'Awaiting history';
   content.replaceChildren(cap('Availability appears after the first completed minute.'));
   return;
  }
  const recent=windows['1'];
  const stale=current.ts-data.at>120;
  description.textContent=text+(stale?'Last report '+stamp(data.at,true):recent.known?
    percent(recent)+' · 24h · '+val(100*recent.known/1440,1,'% coverage'):'No readings in 24h');
  const columns=['Window','Availability','Outages','Unreachable','Longest','Observed'];
  const entries=[1,7,30].map(days=>{
   const w=windows[days];
   return [days===1?'24h':days+'d',percent(w),w.known?String(w.outages):'—',
    w.known?minutes(w.lost):'—',w.known?minutes(w.longest):'—',minutes(w.known)];
  });
  content.replaceChildren(table(columns,entries,'stats-table'),
   cap('One-minute resolution. Availability uses observed WAN probes. Missing minutes are excluded and break outage runs.'));
  const load=data.load?.[family];
  const box=div('load-insight');
  box.append(sp('labelx','Latency under load · 1h'));
  if(load){
   const baseline=load.idle.ms;
   const rows=['idle','down','up'].map((k,i)=>{
    const point=load[k];
    const delta=Number.isFinite(point.ms)&&Number.isFinite(baseline)?point.ms-baseline:null;
    return [['Idle','Download','Upload'][i],ms(point.ms),i&&delta!=null?(delta>0?'+':'')+ms(delta):'—',val(point.n,0)];
   });
   box.append(table(['Load','Median RTT','Change','Readings'],rows,'stats-table'),
    cap('Passive estimate using both WAN targets. Idle ≤20% each way. Loaded ≥80% in one direction with the other idle. At least 10 readings per group.'));
   const raised=['down','up'].filter(k=>Number.isFinite(baseline)&&Number.isFinite(load[k].ms)&&load[k].ms-baseline>=20);
   if(raised.length)box.append(div('notice','Possible queueing delay during '+raised.map(k=>k==='up'?'uploads':'downloads').join(' and ')+'. Other traffic and remote networks can affect latency.'));
  }else box.append(cap(data.load?.state==='unconfigured'?'Enter both internet plan speeds in Settings to compare idle and loaded latency.':'Waiting for recent traffic and latency readings.'));
  content.append(box);
 }
 function valid(next){
  const nonnegative=n=>Number.isSafeInteger(n)&&n>=0;
  return ['4','6'].every(family=>{
   for(const days of [1,7,30]){
    const w=next.availability?.[family]?.[days];
    if(!w||!nonnegative(w.known)||w.known>days*1440)return false;
    if(w.known&&(![w.lost,w.outages,w.longest].every(nonnegative)||
       w.lost>w.known||w.outages>w.lost||w.longest>w.lost))return false;
   }
   if(['unavailable','unconfigured'].includes(next.load?.state))return true;
   return ['idle','down','up'].every(key=>{
    const p=next.load?.[family]?.[key];
    return p&&nonnegative(p.n)&&(p.ms===null||Number.isFinite(p.ms)&&p.ms>=0);
   });
  });
 }
 async function load(current,ipv6,isCurrent){
  if(!native||!current||!cfg?.enabled)return;
  const now=Date.now();
  if(data?.at===current.ts||key===current.ts&&now>=lastRead&&now-lastRead<10000)return;
  key=current.ts;lastRead=now;
  const id=++request;
  try{
   const next=JSON.parse(await fs.read('/tmp/netdiag-app/charts/insights.json'));
   if(request!==id||!isCurrent()||!valid(next)||!sameProfile(cfg,next.profile)||!Number.isSafeInteger(next.at)||next.at>current.ts+120)return;
   data=next;
   update(current,ipv6());
  }catch(err){ /* A cold cache or low RAM must not interrupt the live dashboard. */ }
 }
 return {node,load,update,reset};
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
