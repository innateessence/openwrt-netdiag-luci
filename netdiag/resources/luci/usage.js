const usageCalendar=[
 ['today','Today'],['yesterday','Yesterday'],['week','This week'],['month','This month'],
 ['last-month','Last month'],['billing','Billing cycle']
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

function usagePanel(prefs,{setScope,exportWanHistory,canExportWanHistory}={}){
 let selected=prefs?.get('usageRange')??preference('usageRange',[...usageCalendar.map(([value])=>value),...rollingSizes.map(String)],'today');
 let billing=prefs?.get('usageBillingDay')??Number(preference('usageBillingDay',Array.from({length:31},(_,i)=>String(i+1)),'1'));
 let report=null,history=null,metric=null,ipv6=false,result=null;
 let request=0,dailyRequest=0,dailyPort=null,dailyData=null,busy=false,started=false;
 let opened=true,sort='total',descending=true,showAllDays=false;
 const panel=div('panel section usage-panel');
 const body=div('usage-body');
 body.id='nd-usage-body';
 const toggle=button('usage-toggle','Traffic usage',()=>setOpen(!opened));
 toggle.setAttribute('aria-expanded','true');
 toggle.setAttribute('aria-controls',body.id);
 const summary=sp('usage-summary');
 summary.hidden=true;
 const status=div('usage-status'),messages=div('usage-messages'),announce=sp('usage-sr');
 status.hidden=messages.hidden=true;
 announce.setAttribute('role','status');
 const dayResult=div('usage-day-result');
 dayResult.id='nd-usage-day-result';
 const dayCell=el('td','',dayResult),dayRow=el('tr','usage-day-row',dayCell);
 const narrow=window.matchMedia?.('(max-width: 659px)'),compact=window.matchMedia?.('(max-width: 490px)');
 const resizeDay=()=>{dayCell.colSpan=compact?.matches?3:narrow?.matches?4:5;};
 narrow?.addEventListener?.('change',resizeDay);
 compact?.addEventListener?.('change',resizeDay);
 resizeDay();
 const scopeControls=div('usage-scope');
 scopeControls.setAttribute('role','group');
 scopeControls.setAttribute('aria-label','Dashboard traffic scope');
 if(setScope)for(const scope of scopes){
  const option=button('',scope,()=>setScope(scope),scope===trafficScope);
  option.title={LAN:'Local traffic',WAN:'Internet traffic',Both:'Local and internet traffic'}[scope];
  scopeControls.append(option);
 }
 const range=el('select','usage-range');
 range.setAttribute('aria-label','Usage range');
 const addRanges=(label,choices)=>{
  const group=el('optgroup','');group.label=label;
  for(const [value,text] of choices){
   const option=el('option','',text);option.value=value;
   group.append(option);
  }
  range.append(group);
 };
 addRanges('Rolling',rollingSizes.map(value=>[String(value),rangeLabel(value)]));
 addRanges('Calendar',usageCalendar);
 range.value=selected;
 range.addEventListener('change',()=>{
  selected=range.value;
  prefs?.save('usageRange',selected);
  billingControl.hidden=selected!=='billing';
  setOpen(true,false);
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
  setOpen(true,false);
  return load();
 });
 const billingControl=el('label','usage-billing',sp('caption','Cycle start day'),day);
 billingControl.hidden=selected!=='billing';
 const menu=div('usage-menu');
 menu.hidden=true;
 menu.id='nd-usage-menu';
 const exportButton=button('usage-export','Export',()=>{
  if(!menu.hidden){setMenu(false);return;}
  const pending=setOpen(true);
  setMenu(true);
  return pending;
 });
 exportButton.setAttribute('aria-expanded','false');
 exportButton.setAttribute('aria-controls',menu.id);
 const exportBox=div('usage-export-box',exportButton,menu);
 function setMenu(show,focus=false){
  if(show)syncWanExport();
  menu.hidden=!show;
  exportButton.setAttribute('aria-expanded',String(show));
  if(focus)exportButton.focus?.();
 }
 const menuAction=(label,run)=>button('',label,()=>{
  setMenu(false,true);
  return run();
 });
 const reload=menuAction('Refresh usage',()=>load());
 const csv=menuAction('Usage CSV',()=>{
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
 const chart=menuAction('Chart CSV',()=>{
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
 const reportButton=menuAction('Shareable diagnostics',()=>{
  if(!cfg?.enabled||!report)return;
  const payload=shareableDiagnostics(report,history,metric,ipv6,cfg,result,trafficScope);
  usageDownload('netdiag-diagnostics.json','application/json;charset=utf-8',JSON.stringify(payload,null,2)+'\n');
 });
 reportButton.title='Download a report with identifying fields removed';
 const dailyCsv=menuAction('Daily usage CSV',exportDays);
 dailyCsv.title='Expand an interface to load its daily usage';
 const wanCsv=exportWanHistory?menuAction('WAN history CSV',exportWanHistory):null;
 function syncWanExport(){if(wanCsv)wanCsv.disabled=canExportWanHistory?!canExportWanHistory():false;}
 menu.append(...[csv,dailyCsv,wanCsv,chart,reportButton,reload].filter(Boolean));
 exportBox.addEventListener('focusout',event=>{
  if(event.relatedTarget&&!exportBox.contains(event.relatedTarget))setMenu(false);
 });
 document.addEventListener?.('click',event=>{
  if(!menu.hidden&&!exportBox.contains(event.target))setMenu(false);
 });
 panel.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!menu.hidden){event.stopPropagation();setMenu(false,true);}
 });

 const columns=[['name','Interface'],['down','Download','↓'],['up','Upload','↑'],['total','Total'],['coverage','Coverage']];
 const pinned=el('tbody','usage-wan'),ports=el('tbody','usage-ports');
 const headings=columns.map(([key,label,arrow])=>{
  const icon=arrow?sp('usage-'+key,arrow):null;
  icon?.setAttribute('aria-hidden','true');
  const control=button('',[icon,label],()=>{
   descending=sort===key?!descending:key!=='name'&&key!=='coverage';
   sort=key;
   renderUsage();
  });
  const heading=el('th',key==='coverage'?'usage-coverage':'',control);
  heading.scope='col';
  return heading;
 });
 const table=el('table','usage-table',el('thead','',el('tr','',headings)),pinned,ports);
 table.setAttribute('aria-label','Traffic usage by interface');
 const footerRange=sp('usage-window');
 const help=div('usage-help',el('p','',
  'Download and upload follow the device. Coverage counts complete intervals measured in each direction. Port names and roles reflect the current profile. ',
  'WAN and LAN splits on LAN ports are estimates. Traffic may cross multiple interfaces, so the same bytes can appear in several rows. The two colors show the download and upload share of each row.'));
 help.id='nd-usage-help';
 help.hidden=true;
 const how=button('usage-how','How usage is counted',()=>{
  help.hidden=!help.hidden;
  how.setAttribute('aria-expanded',String(!help.hidden));
 });
 how.setAttribute('aria-expanded','false');
 how.setAttribute('aria-controls',help.id);
 const footer=div('usage-footer',footerRange,how);
 table.hidden=footer.hidden=true;
 body.append(status,table,messages,footer,help,announce);
 panel.append(div('usage-heading',el('h2','',toggle),summary,
  div('usage-controls',setScope?scopeControls:null,range,exportBox),billingControl),body);

 function setOpen(next,fetch=true){
  const wasOpen=opened;
  opened=next;
  summary.hidden=next;
  body.hidden=!next;
  toggle.setAttribute('aria-expanded',String(next));
  if(!next){setMenu(false);return;}
  if(fetch&&!wasOpen&&!result&&!busy)return load({preserveDaily:true});
 }

 function iso(at){return new Date(at*1000).toISOString();}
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
 function byteTotal(down,up){
  return down==null&&up==null?null:BigInt(down??0)+BigInt(up??0);
 }
 function totalLabel(down,up){
  const total=byteTotal(down,up);
  if(total===null||down!=null&&up!=null)return bytes(total);
  const partial=sp('', '≥',bytes(total));
  partial.title='Only one direction was measured';
  return partial;
 }
 function mixBar(down,up){
  if(down==null||up==null)return null;
  const total=byteTotal(down,up);
  if(total===0n)return null;
  const percent=100*Number(down)/Number(total);
  const share=el('i','');
  share.style.width=percent+'%';
  const mix=div('usage-mix',share);
  mix.setAttribute('role','img');
  mix.setAttribute('aria-label',val(percent,1,'% download')+', '+val(100-percent,1,'% upload'));
  return mix;
 }
 function rateCell(counter,span){
  const info=el('small',counter[1]*100/span<95?'usage-warn':'',coverage(counter[1],span)+' covered');
  return el('td','usage-rate',bytes(counter[0]),info);
 }
 function coverageCell(down,up,span){
  const downPct=coverage(down[1],span),upPct=coverage(up[1],span);
  const cell=el('td','usage-coverage'+(Math.min(down[1],up[1])*100/span<95?' usage-warn':''));
  if(downPct===upPct)cell.append(downPct);
  else for(const [arrow,dir,pct] of [['↓','Download',downPct],['↑','Upload',upPct]]){
   const amount=sp('',arrow,' ',el('b','',pct));
   amount.setAttribute('aria-label',dir+' '+pct);
   cell.append(amount);
  }
  cell.title='Download '+down[1].toLocaleString()+' s · Upload '+up[1].toLocaleString()+' s';
  return cell;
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
 function usageRow({name,display,down,up,role},span){
  const active=dailyPort===name;
  const displayId=display===name&&!role?null:el('small','',[display===name?'':name,role].filter(Boolean).join(' · '));
  const port=button('usage-port',sp('',sp('usage-port-name',display),displayId),()=>{
   if(!active)return loadDaily(name,true);
   clearDaily();
   renderUsage(name);
  });
  port.dataset.port=name;
  port.title=usageScopeLabel(result.scope)+' daily usage for '+name;
  port.setAttribute('aria-expanded',String(active));
  if(active)port.setAttribute('aria-controls',dayResult.id);
  const tr=el('tr','usage-interface',
   el('td','',port,div('usage-mobile-total',totalLabel(down[0],up[0]),mixBar(down[0],up[0]))),
   rateCell(down,span),rateCell(up,span),
   el('td','usage-total',totalLabel(down[0],up[0]),mixBar(down[0],up[0])),coverageCell(down,up,span));
  return {port,nodes:active?[tr,dayRow]:[tr]};
 }
 function renderUsage(focus){
  if(!result)return;
  const {start,end,flows,legacy,limited,scope,split_limited}=result;
  const span=end-start;
  const data=flows.map(([name,down,up])=>({name,down,up,
   display:cfg.port_names?.[name]||name,
   role:name===cfg.wan_interface?'WAN':name===cfg.lan_uplink?'LAN uplink':''}));
  const wan=data.find(row=>row.role==='WAN');
  const clients=data.filter(row=>row!==wan);
  const showWan=wan&&(scope!=='LAN'||!clients.length||
   ![wan.down[0],wan.up[0]].every(value=>value!=null&&BigInt(value)===0n));
  const key=row=>{
   if(sort==='name')return row.display;
   if(sort==='coverage')return Math.min(row.down[1],row.up[1]);
   if(sort==='total')return byteTotal(row.down[0],row.up[0]);
   return row[sort][0]==null?null:BigInt(row[sort][0]);
  };
  clients.sort((a,b)=>{
   const x=key(a),y=key(b);
   const byName=a.display.localeCompare(b.display)||a.name.localeCompare(b.name);
   if(x===y)return byName;
   if(x===null||y===null)return x===null?1:-1;
   const order=sort==='name'?byName:x<y?-1:1;
   return descending?-order:order;
  });
  if(!showWan&&dailyPort===wan?.name)clearDaily();
  for(const [i,heading] of headings.entries()){
   if(columns[i][0]===sort)heading.setAttribute('aria-sort',descending?'descending':'ascending');
   else heading.removeAttribute?.('aria-sort');
  }
  const wanRow=showWan?usageRow(wan,span):null;
  const clientRows=clients.map(row=>usageRow(row,span));
  pinned.replaceChildren(...(wanRow?.nodes??[]));
  ports.replaceChildren(...clientRows.flatMap(row=>row.nodes));
  if(focus){
   const active=[wanRow,...clientRows].find(row=>row?.port.dataset.port===focus);
   active?.port.focus?.({preventScroll:true});
  }
  const tz=new Intl.DateTimeFormat('en-US',{timeZoneName:'short'});
  const zone=at=>tz.formatToParts(new Date(at*1000)).find(part=>part.type==='timeZoneName')?.value;
  const fromZone=zone(start),toZone=zone(end);
  const year=new Date(start*1000).getFullYear()!==new Date(end*1000).getFullYear();
  const when=at=>displayClock.label(at,{date:true,year,seconds:span<3600});
  footerRange.textContent=when(start)+(fromZone!==toZone?' '+fromZone:'')+' – '+when(end)+' '+toZone;
  footerRange.title=Intl.DateTimeFormat().resolvedOptions().timeZone;
  summary.replaceChildren(...(showWan?
   ['↓ ',bytes(wan.down[0]),' · ↑ ',bytes(wan.up[0])]:
   [clients.length+' interfaces']));
  const hasOverlap=flows.some(([,down,up])=>down[2]||up[2]);
  const any=flows.some(([,down,up])=>down[0]!=null||up[0]!=null);
  messages.replaceChildren(...[
   split_limited?'WAN/LAN coverage is limited because some intervals lack a recorded split.':null,
   legacy?'Older readings contain rates only. Exact bytes are unavailable for those intervals.':null,
   limited?'The scan was incomplete. Totals cover only the intervals read.':null,
   hasOverlap?'Overlapping counter intervals were skipped.':null,
   any?null:'No exact byte intervals are available for this range.'
  ].filter(Boolean).map(message=>div('',message)));
  messages.hidden=!messages.children.length;
  status.hidden=true;
  table.hidden=footer.hidden=false;
  announce.textContent=usageScopeLabel(scope)+' usage · '+footerRange.textContent+
   ' · Sorted by '+columns.find(([key])=>key===sort)[1]+' '+(descending?'descending':'ascending');
 }
 function clearDaily(){
  dailyRequest++;
  dailyPort=dailyData=null;
  showAllDays=false;
  dailyCsv.disabled=true;
  dayResult.replaceChildren();
 }
 function clearUsage({preserveDaily=false}={}){
  const port=preserveDaily?dailyPort:null;
  clearDaily();
  dailyPort=port;
  result=null;
  csv.disabled=true;
  table.hidden=footer.hidden=messages.hidden=true;
  pinned.replaceChildren();
  ports.replaceChildren();
  summary.replaceChildren();
  announce.textContent='';
 }
 function showStatus(text){
  status.textContent=text;
  status.hidden=!text;
  announce.textContent=text;
 }
 async function load({preserveDaily=false}={}){
  if(!native||!cfg?.enabled)return;
  started=true;
  const id=++request,scope=trafficScope;
  clearUsage({preserveDaily});
  // For short rolling ranges, anchor on the last completed observation.
  // A wall-clock end halfway through a minute can exclude the only interval.
  const age=Date.now()/1000-report?.ts;
  const anchor=rollingSizes.includes(Number(selected))&&age>=0&&age<90&&!report.sample?.startup
    ?new Date(report.ts*1000):new Date();
  const bounds=usageRange(selected,billing,anchor);
  if(bounds[1]<=bounds[0]){
   busy=false;reload.disabled=false;
   showStatus(usageScopeLabel(scope)+' · No completed counter intervals yet.');
   return;
  }
  busy=true;reload.disabled=true;
  showStatus('Reading '+usageScopeLabel(scope)+' traffic history…');
  try{
   const valid=()=>id===request&&scope===trafficScope;
   const next=await read(bounds,null,scope,valid);
   if(!valid())return;
   result=next;csv.disabled=false;
   if(dailyPort)await loadDaily(dailyPort);
   else renderUsage();
  }catch(err){
   if(id===request)showStatus(usageScopeLabel(scope)+' traffic usage could not be loaded.');
  }finally{
   if(id===request){busy=false;reload.disabled=false;}
  }
 }
 function exportDays(){
  if(!dailyData||!dailyPort)return;
  const data=dailyData;
  const header=['Interface','Traffic scope','Date (UTC)','Start (UTC)','End (UTC)','Received bytes','Sent bytes',
   'Receive covered seconds','Send covered seconds','Incomplete scan','Incomplete WAN/LAN split','Overlapping intervals',
   ...usageFlowHeaders];
  const overlap=data.ports[0].slice(1).some(row=>row[2])||data.flows[0].slice(1).some(row=>row[2]);
  usageDownload('netdiag-daily-usage.csv','text/csv;charset=utf-8',usageCsv([header,
   ...data.days.map(([date,rx,tx],i)=>[dailyPort,data.scope,date??'Across midnight',iso(data.start),iso(data.end),
    rx[0],tx[0],rx[1],tx[1],data.limited,data.split_limited,overlap,...usageFlowValues(...data.daily_flows[i].slice(1))])]));
 }
 function renderDays(){
  const data=dailyData;
  const headings=['Date','Download','Upload','Total'].map(text=>{
   const heading=el('th','',text);heading.scope='col';return heading;
  });
  const columns=el('thead','',el('tr','',headings));
  const rate=counter=>el('td','',bytes(counter[0]),el('small','',counter[1].toLocaleString()+' s'));
  const days=data.daily_flows.slice(0,showAllDays?undefined:7).map(([date,down,up])=>
   el('tr','',el('td','',date??'Across midnight'),rate(down),rate(up),el('td','',totalLabel(down[0],up[0]))));
  const dailyTable=el('table','usage-days-table',columns,el('tbody','',days));
  dailyTable.setAttribute('aria-label','Daily usage for '+dailyPort);
  const more=days.length<data.daily_flows.length?button('usage-more','Show all '+data.daily_flows.length+' days',()=>{
   showAllDays=true;
   renderDays();
   dayResult.focus?.({preventScroll:true});
  }):null;
  dayResult.tabIndex=-1;
  dayResult.replaceChildren(...[
   div('usage-days-head',el('h3','','Daily usage · UTC'),sp('','Time covered in seconds')),
   days.length?dailyTable:cap('No exact byte intervals are available for this interface.'),
   data.split_limited?cap('WAN/LAN coverage is limited because some intervals lack a recorded split.'):null,
   data.limited?cap('The scan was incomplete.'):null,more
  ].filter(Boolean));
  dailyCsv.disabled=!days.length;
 }
 async function loadDaily(name,focus=false){
  if(!result)return;
  clearDaily();
  const id=dailyRequest,scope=result.scope,bounds=[result.start,result.end];
  dailyPort=name;
  dayResult.replaceChildren(cap('Reading '+usageScopeLabel(scope)+' daily usage…'));
  renderUsage(focus?name:null);
  const valid=()=>id===dailyRequest&&scope===trafficScope;
  if(!valid())return;
  try{
   const next=await read(bounds,name,scope,valid);
   if(!valid())return;
   dailyData=next;
   renderDays();
   announce.textContent='Daily usage for '+(cfg.port_names?.[name]||name)+' loaded.';
  }catch(err){if(valid())dayResult.replaceChildren(cap(usageScopeLabel(scope)+' daily usage could not be loaded.'));}
 }
 csv.disabled=dailyCsv.disabled=chart.disabled=reportButton.disabled=true;
 return {
  node:panel,
  update(next,selectedHistory,selectedMetric,v6){
   report=next;history=selectedHistory;metric=selectedMetric;ipv6=v6;
   const available=history&&(metric==='Link'?!chartLinkIntervals(history).next().done:
    isPortMetric(metric,selectedInterface)?history.rows.some(row=>row.portSampleCounts?.[metric]>0):history.rows.length);
   chart.disabled=!available;
   reportButton.disabled=!report;
   if(!menu.hidden)syncWanExport();
   if(opened&&report&&!started)return load();
  },
  scopeChanged(){
   for(const option of scopeControls.children)option.setAttribute('aria-pressed',String(option.textContent===trafficScope));
   if(metric==='Traffic'){
    history=null;
    chart.disabled=true;
   }
   if(opened&&report)return load({preserveDaily:true});
   request++;
   started=busy=false;
   reload.disabled=false;
   clearUsage({preserveDaily:true});
   showStatus('');
  },
  reset(){
   request++;
   started=busy=false;
   report=history=null;
   chart.disabled=reportButton.disabled=true;
   reload.disabled=false;
   clearUsage();
   showStatus('');
   setMenu(false);
  }
 };
}
