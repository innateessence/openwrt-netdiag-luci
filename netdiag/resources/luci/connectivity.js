// The chart cache is optional and arrives after the rolling summary. A strip
// belongs to one row only if its target, time range and counts all agree.
function targetIntervals(period, group, key, sent, received, noAddress=0) {
 const {at,size,targets}=period, records=targets?.[group]?.[key];
 const count=Math.min(30,size);
 if(!Array.isArray(records)||records.length!==count||!Number.isSafeInteger(at))return null;
 // Long windows begin at the same UTC bucket as the chart rollup. The
 // newest bucket may be only partly observed when the snapshot is read.
 const start=period.start, minutes=Math.floor(at/60)+1-start/60;
 if(!Number.isSafeInteger(start)||start!==targets.start||!Number.isInteger(minutes)||
    minutes<count||minutes>size)return null;
 const edge=i=>start+Math.floor(i*minutes/count)*60;
 const result=[];
 let attempts=0,answers=0,empty=0;
 for(const [i,record] of records.entries()){
  if(!Array.isArray(record)||record.length!==4||!record.every(n=>Number.isSafeInteger(n)&&n>=0))return null;
  const [total,ok,absent,missing]=record;
  const from=edge(i),until=edge(i+1);
  if(ok>total||missing>(until-from)/60||missing===(until-from)/60&&(total||absent))return null;
  attempts+=total;answers+=ok;empty+=absent;
  result.push({from,until,total,ok,absent,missing});
 }
 return attempts===sent&&answers===received&&empty===noAddress?result:null;
}

function probeStrip(label,items,dns,footer,restore) {
 if(!items)return null;
 const blocks=items.map(({total,ok,missing,absent})=>{
  const tone=total>ok?'miss':missing?'gap':!total&&absent?'absent':total?'ok':'gap';
  return sp('probe-bin '+tone);
 });
 const marks=div('probe-track',blocks);
 marks.setAttribute('aria-hidden','true');
 const input=el('input','probe-slider');
 input.type='range';input.min='0';input.step='1';input.max=String(items.length-1);
 input.value=input.max;
 input.setAttribute('aria-label','Inspect '+label+' history');
 const result=(data)=>{
  const {from,until,total,ok,missing,absent}=data;
  const options={date:items.at(-1).until-items[0].from>86400};
  const when=displayClock.label(from,options)+' – '+displayClock.label(until-1,options);
  const counts=[];
  if(total)counts.push(fraction(ok,total)+(dns?' answers':' replies'));
  if(absent)counts.push(val(absent,0)+' without AAAA');
  if(missing)counts.push(reliabilityMinutes(missing)+' unobserved');
  return when+' · '+(counts.join(' · ')||'No data');
 };
 input.setAttribute('aria-valuetext',result(items.at(-1)));
 let selected=null;
 function inspect(i){
  if(!items[i]||selected===i)return;
  selected=i;
  for(const [j,block] of blocks.entries())block.dataset.selected=String(j===i);
  input.value=String(i);
  const text=result(items[i]);
  input.setAttribute('aria-valuetext',text);
  footer.replaceChildren(el('strong','',label),sp('',text));
 }
 function clear(){
  if(selected!=null)delete blocks[selected].dataset.selected;
  selected=null;
  restore();
 }
 function pointer(event){
  const box=marks.getBoundingClientRect();
  if(box.width)inspect(Math.max(0,Math.min(items.length-1,Math.floor((event.clientX-box.left)*items.length/box.width))));
 }
 input.onpointermove=e=>{if(e.pointerType!=='touch'||e.buttons)pointer(e);};
 input.onpointerleave=e=>{if(e.pointerType!=='touch'&&document.activeElement!==input)clear();};
 input.onfocus=input.oninput=()=>inspect(Number(input.value));
 input.onclick=e=>{if(e.detail)pointer(e);};
 input.onkeydown=e=>{if(e.key==='Escape'){clear();input.blur?.();}};
 input.onblur=input.onpointercancel=clear;
 return div('probe-strip',marks,input);
}

function targetPanel(dns,range) {
 const name=dns?'Local DNS':'Reachability';
 const labels=dns?['Domain','Answers','Mean time','Success']:['Ping target','Replies','Mean RTT','Jitter','Loss'];
 const heading=el('h3','connectivity-title',name);
 const header=div('connectivity-head',heading,range);
 const legend=div('probe-grid probe-labels',labels.map(label=>sp('',label)));
 const note=cap(),rows=div('probe-rows'),footer=div('connectivity-line probe-result');
 const node=el('section','probe-panel '+(dns?'resolver':'reach'),header,note,legend,rows,footer);
 node.setAttribute('aria-label',name);
 let previous;
 function update(six,stats,period){
  const group=dns?six?'dns6':'dns':'probes';
  const keys=dns?['openwrt','google','cloudflare']:[...stats.keys];
  if(!dns&&(six?cfg.access_point_ipv6:cfg.access_point_ipv4))keys.push(six?'ap6':'ap');
  const entries=keys.map((key,i)=>{
   const domain=dns?stats.domains[i]:null;
   const data=dns?domain.record:stats.probes?.[key];
   const measured=measuredProbe(data);
   const total=dns?domain.total:measured?data.sent:0;
   const ok=dns?domain.passed:measured?data.received:0;
   const label=dns?domain.name:i===2?'Access point':probeNames[key];
   const absent=dns&&six?data?.nodata||0:0;
   const bins=targetIntervals(period,group,key,total,ok,absent);
   const count=total?fraction(ok,total):absent?'No AAAA record':'Unavailable';
   const metric=dns?dnsTime(ok?data?.elapsed_ms:null):ms(data?.avg_ms);
   const value=total?percentageNumber(dns?100*ok/total:lossFraction(total,ok))+'%':'—';
   const cells=[label,count,metric,...(dns?[]:[ms(data?.jitter_ms)]),value];
   return {label,cells,bins,total,ok,absent};
  });
  // Leave focus and pinned interval details alone on unrelated refreshes.
  const signature=JSON.stringify([six,period.note,period.size,entries]);
  if(previous===signature)return;
  previous=signature;
  if(dns)heading.replaceChildren(name,sp('probe-kind',six?'AAAA records':'A records'));
  note.textContent=period.note;note.hidden=!period.note;
  const counted=dns?entries:entries.slice(0,2);
  const total=counted.reduce((sum,item)=>sum+item.total,0);
  const ok=counted.reduce((sum,item)=>sum+item.ok,0);
  const missed=total-ok,partial=counted.some(item=>!item.total&&!item.absent);
  function restore(){
   const status=missed?val(missed,0)+(dns?' failed':' lost'):
    !total?'':partial?'Partial coverage':dns?'All answered':'No WAN loss';
   footer.replaceChildren(sp('',dns?'DNS · ':'WAN · ',el('strong','',total?fraction(ok,total):'—'),
    total?dns?' answered':' replies':' No measurements'),
    sp(missed?'probe-warn':partial?'':'probe-good',status));
  }
  rows.replaceChildren();
  for(const {label,cells,bins,total,ok} of entries){
   const values=cells.map((value,i)=>{
    const tone=i!==cells.length-1?'':total>ok?'probe-warn':total&&dns?'probe-good':'';
    const cell=sp(tone,value);
    if(i===1&&total)cell.title=labels[i]+' / sent';
    if(i>0)cell.setAttribute('data-field',labels[i]);
    return cell;
   });
   rows.append(div('probe-row',div('probe-grid',values),probeStrip(label,bins,dns,footer,restore)));
  }
  restore();
 }
 return {node,update};
}

function connectivityProbes(panel,reachRange,dnsRange){
 const reach=targetPanel(false,reachRange),dns=targetPanel(true,dnsRange);
 const recent=el('section','probe-recent'),responses=el('section','probe-dns-details');
 panel.probes.replaceChildren(reach.node,dns.node);
 panel.extra.replaceChildren(recent,responses);
 function update(sample,six,stats,lookups,reachPeriod,dnsPeriod){
  reach.update(six,stats,reachPeriod);
  dns.update(six,lookups,dnsPeriod);
  const route=present=>present===true?'present':present===false?'missing':'unknown';
  panel.route.textContent='IPv4 route '+route(sample.route4)+' · IPv6 route '+route(sample.route6);
  const address=six?cfg.access_point_ipv6:cfg.access_point_ipv4;
  recent.replaceChildren(el('h3','connectivity-title','Last 10 WAN pings'));
  const results=stats.keys.map(key=>sample.probes?.[key]?.last_replies?.slice?.(-5));
  if(results.every(list=>Array.isArray(list)&&list.length===5&&list.every(v=>typeof v==='boolean'))){
   let replies=0;
   for(const [i,list] of results.entries()){
    const count=list.filter(Boolean).length;
    replies+=count;
    const marks=div('probe-last',list.map(ok=>sp('probe-bin '+(ok?'ok':'miss'))));
    marks.setAttribute('aria-hidden','true');
    recent.append(div('connectivity-line probe-recent-row',sp('',probeNames[stats.keys[i]]),marks,sp('',count+' / 5 replies')));
   }
   recent.append(cap(replies+' of 10 replies · '+(10-replies)*10+'% loss'));
  }else recent.append(cap('Waiting for recent ping results.'));
  if(address)recent.append(cap('Access point · LAN ',address));
  if(!six&&sample.https_fallback!=null)recent.append(cap('IPv4 HTTPS fallback '+(sample.https_fallback?'succeeded':'failed')));
  const absent=six?lookups.domains.reduce((n,d)=>n+(d.record?.nodata||0),0):0;
  const message=lookups.queried?val(lookups.success,0)+' successful · '+val(lookups.queried-lookups.success,0)+' failed':
   'No measured lookups';
  responses.replaceChildren(el('h3','connectivity-title','DNS responses · '+(six?'AAAA':'A')),
   cap(message+(absent?' · '+val(absent,0)+' without AAAA (excluded)':'')),
   div('probe-key',sp('','Answered'),sp('','Missed'),sp('','No data'),six?sp('','No AAAA'):null));
 }
 return {update};
}
