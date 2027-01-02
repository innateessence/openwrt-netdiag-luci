const usageCalendar=[
 ['today','Today'],['yesterday','Yesterday'],['week','This week'],['month','This month'],
 ['last-month','Last month'],['billing','Custom billing cycle']
];

function usageRange(choice,billing,now=new Date()){
 const y=now.getFullYear(), m=now.getMonth(), d=now.getDate();
 const local=(month,day)=>new Date(y,month,day);
 const boundary=month=>local(month,Math.min(billing,local(month+1,0).getDate()));
 let end=Math.floor(now.getTime()/1000),start;
 switch(choice){
  case 'today':start=local(m,d);break;
  case 'yesterday':start=local(m,d-1);end=local(m,d).getTime()/1000;break;
  case 'week':start=local(m,d-(now.getDay()+6)%7);break;
  case 'month':start=local(m,1);break;
  case 'last-month':start=local(m-1,1);end=local(m,1).getTime()/1000;break;
  case 'billing':start=now<boundary(m)?boundary(m-1):boundary(m);break;
  default:return [end-Number(choice)*60,end];
 }
 return [Math.floor(start.getTime()/1000),end];
}

function usageCsv(rows){
 return rows.map(row=>row.map(item=>{
  const text=String(item??'');
  const cell=typeof item==='string'&&/^(?:[\t\r\n]|[\u0000-\u0020]*[=+\-@])/.test(text)?"'"+text:text;
  return '"'+cell.replace(/"/g,'""')+'"';
 }).join(',')).join('\r\n')+'\r\n';
}

function usageDownload(filename,type,text){
 const url=URL.createObjectURL(new Blob([text],{type}));
 const anchor=el('a','');
 anchor.href=url;anchor.download=filename;
 anchor.click();
 window.setTimeout(()=>URL.revokeObjectURL(url),1000);
}

const usageScopeLabel=scope=>scope==='Both'?'Both (WAN + LAN)':scope;

// Raw counters are always router RX/TX. The collector also supplies flows
// oriented by each interval's WAN role, even if the port changed roles.
// Fall back to the active profile when paired with an older collector.
function usageFlows(rows,flows,wan,port){
 return flows??rows.map(([key,rx,tx])=>(port??key)===wan?[key,rx,tx]:[key,tx,rx]);
}

const usageFlowHeaders=['Download bytes','Upload bytes','Download covered seconds','Upload covered seconds'];
function usageFlowValues(down,up){
 return [down[0],up[0],down[1],up[1]];
}

function* chartLinkIntervals(h){
 const end=Math.min(h.at+1,h.start+h.step*h.slots);
 for(const [series,lane] of (h.portLinkData||[]).entries()){
  for(const [from,until,value] of lane){
   const first=Math.max(from,h.start),last=Math.min(until,end);
   if(first<last)yield [series,first,last-first,value];
  }
 }
}

function shareableChart(h,measure,v6,limit,scope='Both'){
 if(!h||!Object.hasOwn(charts,measure))return null;
 const [unit,start,...names]=chartSpec(measure,v6);
 // Explicitly project only the selected metric's numeric observations.
 const number=value=>Number.isFinite(value)?value:null;
 const targets=['Public target 1','Public target 2','Access point'];
 const labels={Traffic:names,Errors:names,Drops:names,Faults:names,
  Link:names.map((_,i)=>'Interface '+(i+1)),Latency:targets,Jitter:targets,Loss:targets,
  DNS:['DNS target 1','DNS target 2','DNS target 3'],Temperature:['CPU','NVMe'],
  Utilization:['CPU','Connection tracking']}[measure];
 const columns=names.map((_,i)=>chartColumn(measure,start,v6,i));
 const values=r=>columns.map((column,i)=>number(chartValue(r,measure,v6,i,column)));
 let readings,available;
 if(measure==='Link'){
  const intervals=new Map();
  for(const [series,from,span,value] of chartLinkIntervals(h)){
   const key=from+'/'+span;
   if(!intervals.has(key))intervals.set(key,[from,span,...names.map(()=>null)]);
   intervals.get(key)[2+series]=number(value);
  }
  available=intervals.size;
  readings=[...intervals.values()].sort((a,b)=>a[0]-b[0]||a[1]-b[1]).slice(-limit);
 }else{
  const rows=['Errors','Drops','Faults'].includes(measure)?
   h.rows.filter(row=>values(row).some(Number.isFinite)):h.rows;
  available=rows.length;
  readings=rows.slice(-limit).map(row=>[number(row[0]),number(row.metricResolutions?.[measure]||row.resolution||h.step),...values(row)]);
 }
 return {metric:measure,unit,...(measure==='Traffic'?{scope}:{}),family:ipv6Charts[measure]?(v6?6:4):null,
  start:number(h.start),step:number(h.step),slots:number(h.slots),available_points:available,
  ...(measure==='Link'?{link_states:{'-1':'Up, speed unavailable',0:'Down'}}:{}),
  series:labels.slice(0,names.length),readings};
}

function shareableDiagnostics(report,history,metric,v6,profile,usage,scope='Both'){
 const finite=n=>Number.isFinite(n)?n:null;
 const sample=report?.sample||{};
 const status=sample.system||{};
 const system=Object.fromEntries(['cpu_c','nvme_c','cpu_busy_pct','conntrack','conntrack_max',
  'ram_available_mib','disk_free_mib'].map(key=>[key,finite(status[key])]));
 const probe=value=>({sent:finite(value?.sent),received:finite(value?.received),
  round_trip_ms:finite(value?.avg_ms),jitter_ms:finite(value?.jitter_ms)});
 const checks=Object.values(sample.dns||{}).map(x=>({successful:typeof x?.ok==='boolean'?x.ok:null,
  time_ms:finite(x?.elapsed_ms)}));
 const alias=name=>name===profile.wan_interface?'WAN':name===profile.lan_uplink?'LAN uplink':
  'Interface '+(profile.monitored_interfaces.indexOf(name)+1);
 const links=profile.monitored_interfaces.filter(name=>sample.ports?.[name]).map(name=>{
  const port=sample.ports[name];
  const rx=finite(scope==='Both'?port.rx_mbps:scopedMinuteRate(sample,name,0));
  const tx=finite(scope==='Both'?port.tx_mbps:scopedMinuteRate(sample,name,1));
  const wan=name===(sample.wan_interface||profile.wan_interface);
  return {interface:alias(name),traffic_scope:scope,up:typeof port.up==='boolean'?port.up:null,
   link_mbps:finite(port.mbps),duplex:['full','half'].includes(port.duplex)?port.duplex:null,
   receive_mbps:rx,send_mbps:tx,download_mbps:wan?rx:tx,upload_mbps:wan?tx:rx,
   recent_counters:Object.fromEntries(['rx_errors','tx_errors','rx_crc_errors','rx_dropped','tx_dropped',
    'rx_missed_errors','carrier_changes'].map(key=>[key,finite(port.delta?.[key])]))};
 });
 const category={
  wan_v4:'IPv4 reachability',wan_v6:'IPv6 reachability',wan_route:'WAN route',
  ap:'Access point reachability',ap6:'Access point IPv6 reachability',loss:'Packet loss',
  latency:'Latency',jitter:'Jitter',dns:'DNS failures',slow_dns:'DNS latency',
  cpu:'CPU temperature',nvme:'Storage temperature',cpu_load:'CPU utilization',
  memory:'Available memory',conntrack:'Connection tracking',disk:'Storage capacity',speedtest:'Speed test'
 };
 function incident(key,action,since,at){
  const match=typeof key==='string'?key.match(/^(.+)_(link|errors|drops|flaps)$/):null;
  const link=match&&profile.monitored_interfaces.includes(match[1])?
   alias(match[1])+' '+({link:'link',errors:'errors',drops:'drops',flaps:'carrier changes'}[match[2]]):null;
  return {category:link||(Object.hasOwn(category,key)?category[key]:'Other monitoring condition'),
   state:action,opened_at:finite(since),observed_at:finite(at)};
 }
 const journal=(report?.events||[]).filter(e=>e?.action==='open'||e?.action==='recovered')
  .map(e=>incident(e.key,e.action,e.since,e.ts));
 const active=Object.entries(report?.active||{}).map(([key,e])=>incident(key,'active',e?.since,report?.ts));
 const speed=report?.latest_speedtest;
 const speedTest=Number.isFinite(speed?.ts)?{observed_at:speed.ts,successful:speed.ok===true,
  download_mbps:finite(speed.download_mbps),upload_mbps:finite(speed.upload_mbps),
  idle_ms:finite(speed.idle_ms)}:null;
 const flows=usage&&usageFlows(usage.ports,usage.flows,profile.wan_interface);
 const usageSummary=usage?{start:usage.start,end:usage.end,scope:usage.scope,
  limited:usage.limited,legacy:usage.legacy,split_limited:usage.split_limited,
  bytes_by_interface:usage.ports.map(([name,rx,tx],i)=>{
   const [,down,up]=flows[i];
   return {interface:alias(name),received_bytes:rx[0],sent_bytes:tx[0],rx_covered_seconds:rx[1],tx_covered_seconds:tx[1],
    download_bytes:down[0],upload_bytes:up[0],download_covered_seconds:down[1],upload_covered_seconds:up[1],
    overlapping_intervals:rx[2]||tx[2]||down[2]||up[2]};
  })}:null;
 return {format:'Netdiag public diagnostics',version:1,generated_at:Math.floor(Date.now()/1000),
  time_basis:'Unix seconds. Interface identifiers and event messages omitted.',
  snapshot_at:finite(report?.ts),boot_at:finite(report?.boot_at),
  snapshot:{route_v4:typeof sample.route4==='boolean'?sample.route4:null,
   route_v6:typeof sample.route6==='boolean'?sample.route6:null,system,links,
   ipv4_probes:[probe(sample.probes?.cf),probe(sample.probes?.google)],
   ipv6_probes:[probe(sample.probes?.cf6),probe(sample.probes?.google6)],
   dns_checks:checks,speed_test:speedTest},
  chart:shareableChart(history,metric,v6,120,scope),incidents:{active,journal},usage:usageSummary};
}

function usagePanel(prefs){
 let selected=prefs?.get('usageRange')??preference('usageRange',[...usageCalendar.map(([value])=>value),...rollingSizes.map(String)],'today');
 let billing=prefs?.get('usageBillingDay')??Number(preference('usageBillingDay',Array.from({length:31},(_,i)=>String(i+1)),'1'));
 let report=null,history=null,metric=null,ipv6=false,result=null;
 let request=0,dailyRequest=0,selection=null,dailyPort=null,busy=false;
 const summary=el('summary','spread usage-heading',sp('labelx','Traffic usage and exports'));
 const panel=el('details','panel section usage-panel report-panel',summary);
 const status=div('caption usage-status');
 status.setAttribute('role','status');
 const data=div('usage-data'),daily=div('usage-daily'),dayResult=div('usage-day-result');
 const range=selectControl('Usage range',[...usageCalendar,...rollingSizes.map(value=>[String(value),rangeLabel(value)])],
  selected,value=>{
   selected=value;
   prefs?.save('usageRange',value);
   billingControl.hidden=value!=='billing';
   return load();
  });
 const day=el('input','usage-billing-day');
 day.type='number';day.min=1;day.max=31;day.step=1;day.value=billing;
 day.setAttribute('aria-label','Billing cycle start day');
 day.addEventListener('change',()=>{
  const value=Number(day.value);
  if(!Number.isInteger(value)||value<1||value>31){day.value=billing;return;}
  billing=value;
  prefs?.save('usageBillingDay',billing);
  return load();
 });
 const billingControl=el('label','rowx',sp('caption','Cycle start day'),day);
 billingControl.hidden=selected!=='billing';
 const reload=button('','Refresh usage',()=>load());
 const csv=button('','Usage CSV',()=>{
  if(!result)return;
  const rows=[['Interface','Traffic scope','Start (UTC)','End (UTC)','Received bytes','Sent bytes',
   'Receive covered seconds','Send covered seconds','Incomplete scan','Incomplete WAN/LAN split','Overlapping intervals',
   ...usageFlowHeaders]];
  for(const [i,[name,rx,tx]] of result.ports.entries()){
   const [,down,up]=result.flows[i];
   rows.push([name,result.scope,iso(result.start),iso(result.end),rx[0],tx[0],
    rx[1],tx[1],result.limited,result.split_limited,rx[2]||tx[2]||down[2]||up[2],...usageFlowValues(down,up)]);
  }
  usageDownload('netdiag-usage.csv','text/csv;charset=utf-8',usageCsv(rows));
 });
 const chart=button('','Chart CSV',()=>{
  const data=shareableChart(history,metric,ipv6,Infinity,trafficScope);
  if(!data)return;
  const filtered=chartGroups.Ports.includes(metric);
  const port=selectedInterface==='@all'?'All interfaces':selectedInterface;
  if(metric==='Link')data.series=chartSpec(metric,false).slice(2);
  const interval=metric==='Link'?'Observed interval seconds':'Resolution seconds';
  const rows=[['Time (UTC)',...(filtered?['Interface']:[]),...(data.scope?['Traffic scope']:[]),interval,
   ...data.series.map(name=>data.metric+' '+name+' ('+data.unit+')')],
   ...data.readings.map(([at,...values])=>[iso(at),...(filtered?[port]:[]),...(data.scope?[data.scope]:[]),...values])];
  usageDownload('netdiag-chart.csv','text/csv;charset=utf-8',usageCsv(rows));
 });
 const reportButton=button('','Shareable diagnostics',()=>{
  if(!cfg?.enabled||!report)return;
  const payload=shareableDiagnostics(report,history,metric,ipv6,cfg,result,trafficScope);
  usageDownload('netdiag-diagnostics.json','application/json;charset=utf-8',JSON.stringify(payload,null,2)+'\n');
 });
 reportButton.title='Download a report with identifying fields removed';
 const closeDays=button('','Close daily breakdown',()=>{
  dailyRequest++;
  dailyPort=null;
  daily.hidden=true;
  dayResult.replaceChildren();
 });
 daily.hidden=true;
 daily.append(div('rowx',closeDays),dayResult);
 panel.append(div('usage-body',
  div('rowx usage-controls',el('label','rowx',sp('caption','Usage range'),range),billingControl,reload),
  status,data,daily,
  div('rowx usage-actions',csv,chart,reportButton)));
 panel.ontoggle=()=>{if(panel.open&&!result&&!busy)return load({preserveDaily:true});};

 function iso(at){return new Date(at*1000).toISOString();}
 const when=at=>displayClock.label(at,{date:true,year:true,seconds:true});
 function bytes(value){
  if(value==null)return '—';
  const exact=BigInt(value).toLocaleString()+' B';
  const amount=Number(value);
  if(amount<1000)return exact;
  const units=['B','KB','MB','GB','TB','PB','EB'];
  const scale=Math.min(units.length-1,Math.floor(Math.log10(amount)/3));
  const label=sp('usage-size',val(amount/1000**scale,2,' '+units[scale]));
  label.title=exact;
  label.setAttribute('aria-label',exact);
  return label;
 }
 const coverage=(covered,span)=>!span?'—':covered>0&&covered*1000<span?'<0.1%':Math.floor(covered*1000/span)/10+'%';
 function reading(value,span){
  return [bytes(value[0]),coverage(value[1],span)+(value[2]?' · overlap':'')];
 }
 function validCounter(pair,span){
  return Array.isArray(pair)&&pair.length===3&&
   (pair[0]==null||typeof pair[0]==='string'&&/^[0-9]{1,32}$/.test(pair[0]))&&
   Number.isSafeInteger(pair[1])&&pair[1]>=0&&pair[1]<=span&&typeof pair[2]==='boolean';
 }
 // Serialize expensive scans. Intermediate range selections are superseded.
 let inFlight=null;
 async function read(bounds,port,scope,valid){
  while(inFlight)await inFlight.catch(()=>{});
  if(!valid())throw Error('Selection changed');
  inFlight=query(bounds,port,scope);
  try{return await inFlight;}
  finally{inFlight=null;}
 }
 async function query(bounds,port,scope){
  const [start,end]=bounds;
  const span=end-start;
  const args=['usage',String(start),String(end),'@'+scope];
  if(port)args.push(port);
  const reply=await fs.exec('/usr/sbin/netdiagctl',args);
  if(reply.code!==0)throw Error();
  const result=JSON.parse(reply.stdout);
  const names=port?[port]:cfg.monitored_interfaces;
  const validRow=(r,validKey)=>Array.isArray(r)&&r.length===3&&validKey(r[0])&&
   validCounter(r[1],span)&&validCounter(r[2],span);
  if(result.start!==start||result.end!==end||!Array.isArray(result.ports)||
     result.ports.length!==names.length||new Set(result.ports.map(r=>r[0])).size!==names.length||
     !result.ports.every(r=>validRow(r,key=>names.includes(key)))||
     result.scope!==scope||typeof result.split_limited!=='boolean'||
     typeof result.legacy!=='boolean'||typeof result.limited!=='boolean'||
     port&&(!Array.isArray(result.days)||result.days.length>34||
      !result.days.every(r=>validRow(r,key=>key==null||typeof key==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(key)))))throw Error();
  function paired(rows,flows){
   const values=usageFlows(rows,flows,cfg.wan_interface,port);
   if(!Array.isArray(values)||values.length!==rows.length||
      !values.every((row,i)=>validRow(row,key=>key===rows[i][0])))throw Error('Mismatched usage directions');
   return values;
  }
  result.flows=paired(result.ports,result.flows);
  if(port)result.daily_flows=paired(result.days,result.daily_flows);
  return result;
 }
 function renderUsage(){
  const {start,end,flows,legacy,limited,scope,split_limited}=result;
  const scopeLabel=usageScopeLabel(scope);
  const span=end-start;
  status.textContent=scopeLabel+' · '+when(start)+' – '+when(end)+' · '+Intl.DateTimeFormat().resolvedOptions().timeZone;
  const rows=flows.map(([name,down,up])=>{
   const display=cfg.port_names?.[name]||name;
   const link=button('usage-port',display,()=>loadDaily(name,display));
   link.title=scopeLabel+' daily usage for '+name;
   const role=name===cfg.wan_interface?'WAN':name===cfg.lan_uplink?'LAN uplink':'';
   return [[link,role?cap(role):null],...reading(down,span),...reading(up,span)];
  });
  const hasOverlap=flows.some(([,down,up])=>down[2]||up[2]);
  const any=flows.some(([,down,up])=>down[0]!=null||up[0]!=null);
  data.replaceChildren(...[table(['Interface','Download','Down coverage','Upload','Up coverage'],rows,'usage-tables'),
   cap('Coverage counts complete intervals in the selected range. Port names and roles reflect the current profile.'),
   cap('WAN and LAN splits on LAN ports are estimates. Each row covers one interface, and the same traffic may appear on multiple interfaces.'),
   split_limited?cap('WAN/LAN coverage is limited because some intervals lack a recorded split.'):null,
   legacy?cap('Older readings contain rates only. Exact bytes are unavailable for those intervals.'):null,
   limited?cap('The scan was incomplete. Totals cover only the intervals read.'):null,
   hasOverlap?cap('Overlapping counter intervals were skipped.'):null,
   any?null:cap('No exact byte intervals are available for this range.')].filter(Boolean));
 }
 async function load({preserveDaily=false}={}){
  const id=++request,scope=trafficScope;
  dailyRequest++;
  if(!preserveDaily)dailyPort=null;
  daily.hidden=!dailyPort;
  dayResult.replaceChildren();
  selection=result=null;csv.disabled=true;
  data.replaceChildren();
  if(!cfg?.enabled)return;
  // For short rolling ranges, anchor on the last completed observation.
  // A wall-clock end halfway through a minute can exclude the only interval.
  const age=Date.now()/1000-report?.ts;
  const anchor=rollingSizes.includes(Number(selected))&&age>=0&&age<90&&!report.sample?.startup
    ?new Date(report.ts*1000):new Date();
  const bounds=usageRange(selected,billing,anchor);
  if(bounds[1]<=bounds[0]){
   busy=false;reload.disabled=false;
   status.textContent=usageScopeLabel(scope)+' · No completed counter intervals yet.';
   return;
  }
  busy=true;reload.disabled=true;status.textContent='Reading '+usageScopeLabel(scope)+' traffic history…';
  if(dailyPort)dayResult.replaceChildren(cap('Reading '+usageScopeLabel(scope)+' daily usage…'));
  try{
   const valid=()=>id===request&&scope===trafficScope;
   const next=await read(bounds,null,scope,valid);
   if(!valid())return;
   selection=bounds;result=next;csv.disabled=false;
   renderUsage();
   if(dailyPort)await loadDaily(...dailyPort);
  }catch(err){
   if(id===request){
    status.textContent=usageScopeLabel(scope)+' traffic usage could not be loaded.';
    dayResult.replaceChildren();
   }
  }finally{
   if(id===request){busy=false;reload.disabled=false;}
  }
 }
 async function loadDaily(name,display){
  const id=++dailyRequest,bounds=selection,scope=trafficScope;
  if(!bounds)return;
  dailyPort=[name,display];
  daily.hidden=false;
  const label=usageScopeLabel(scope);
  const valid=()=>id===dailyRequest&&scope===trafficScope;
  dayResult.replaceChildren(cap('Reading '+label+' daily usage…'));
  try{
   const next=await read(bounds,name,scope,valid);
   if(!valid())return;
   const rows=next.daily_flows.map(([date,down,up])=>[date??'Across midnight',bytes(down[0]),bytes(up[0]),
    down[1].toLocaleString(),up[1].toLocaleString()]);
   const exportDays=button('','Daily usage CSV',()=>{
    if(!valid())return;
    const header=['Interface','Traffic scope','Date (UTC)','Start (UTC)','End (UTC)','Received bytes','Sent bytes',
     'Receive covered seconds','Send covered seconds','Incomplete scan','Incomplete WAN/LAN split','Overlapping intervals',
     ...usageFlowHeaders];
    const overlap=next.ports[0].slice(1).some(row=>row[2])||next.flows[0].slice(1).some(row=>row[2]);
    usageDownload('netdiag-daily-usage.csv','text/csv;charset=utf-8',usageCsv([header,
     ...next.days.map(([date,rx,tx],i)=>[name,scope,date??'Across midnight',iso(next.start),iso(next.end),
      rx[0],tx[0],rx[1],tx[1],next.limited,next.split_limited,overlap,...usageFlowValues(...next.daily_flows[i].slice(1))])]));
   });
   dayResult.replaceChildren(...[title(display+' · '+label+' daily usage'),rows.length?
    table(['Date (UTC)','Download','Upload','Down seconds','Up seconds'],rows,'usage-tables'):
    cap('No exact byte intervals are available for this interface.'),
    next.split_limited?cap('WAN/LAN coverage is limited because some intervals lack a recorded split.'):null,
    next.limited?cap('The scan was incomplete.'):null,rows.length?exportDays:null].filter(Boolean));
  }catch(err){if(valid())dayResult.replaceChildren(cap(label+' daily usage could not be loaded.'));}
 }
 csv.disabled=chart.disabled=reportButton.disabled=true;
 return {
  node:panel,
  update(next,selectedHistory,selectedMetric,v6){
   report=next;history=selectedHistory;metric=selectedMetric;ipv6=v6;
   const available=history&&(metric==='Link'?!chartLinkIntervals(history).next().done:
    isPortMetric(metric,selectedInterface)?history.rows.some(row=>row.portSampleCounts?.[metric]>0):history.rows.length);
   chart.disabled=!available;
   reportButton.disabled=!report;
  },
  scopeChanged(){
   if(metric==='Traffic'){
    history=null;
    chart.disabled=true;
   }
   if(panel.open)return load({preserveDaily:true});
   request++;dailyRequest++;
   selection=result=null;busy=false;
   csv.disabled=true;reload.disabled=false;
   status.textContent='';
   data.replaceChildren();dayResult.replaceChildren();daily.hidden=true;
  },
  reset(){
   request++;dailyRequest++;selection=dailyPort=null;result=report=history=null;busy=false;
   csv.disabled=chart.disabled=reportButton.disabled=true;
   reload.disabled=false;
   daily.hidden=true;
   status.textContent='';
   data.replaceChildren();dayResult.replaceChildren();
   panel.open=false;
  }
 };
}
