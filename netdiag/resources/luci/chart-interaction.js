// Keep the selected time range independent of collection and the interface feed.
function chartEnd(h){
 return Math.max(h.start+(h.slots-1)*h.step,Math.min(h.at,h.start+h.slots*h.step-1));
}
function chartViewport(){
 const past=[];
 let range=null,detail=null,snapshot=null;
 function extent(h){return [h.start,chartEnd(h)];}
 function set(next,save=true){
  if(save)past.push(range);
  range=next;detail=null;
  if(!range)snapshot=null;
 }
 function choose(h,a,b){
  const [first,last]=extent(snapshot||h);
  const start=Math.max(first,Math.floor(Math.min(a,b)));
  const end=Math.min(last,Math.ceil(Math.max(a,b)));
  if(end<=start||range?.[0]===start&&range[1]===end||!range&&start===first&&end===last)return false;
  snapshot??=h;
  set([start,end]);
  return true;
 }
 function zoom(h,center){
  if(!h)return false;
  const [first,last]=range||extent(snapshot||h);
  const span=last-first;
  if(span<2)return false;
  const width=Math.max(1,Math.floor(span/2));
  const start=Math.max(first,Math.min(last-width,Math.round((center??(first+last)/2)-width/2)));
  return choose(h,start,start+width);
 }
 function pan(h,amount){
  if(!range||!h||!amount)return false;
  const [first,last]=extent(snapshot||h);
  const width=Math.min(range[1]-range[0],last-first);
  const shift=Math.sign(amount)*Math.max(1,Math.round(Math.abs(amount)));
  const start=Math.max(first,Math.min(last-width,range[0]+shift));
  if(start===range[0])return false;
  set([start,start+width],false);
  return true;
 }
 function back(){
  if(!past.length)return false;
  set(past.pop(),false);
  return true;
 }
 const state={
  pinned:false,dragging:false,marker:null,hoverMarker:null,
  get range(){return range;},
  get canBack(){return !!past.length;},
  get span(){return range?range[1]-range[0]:0;},
  reset(){
   range=detail=snapshot=null;past.length=0;
   state.pinned=false;state.dragging=false;state.marker=state.hoverMarker=null;
  },
  choose,zoom,pan,back,
  source:h=>snapshot||h,
  replaceSource(h){
   snapshot=range?h:null;
   detail=null;
   state.dragging=false;
  },
  use(detailHistory){detail=detailHistory;},
  history(h){
   if(!h||!range)return h;
   const latest=h;
   h=snapshot||h;
   const [from,to]=range;
   const step=detail?.step||h.step;
   const origin=detail?.start??h.start;
   const start=origin+Math.floor((from-origin)/step)*step;
   const end=origin+Math.floor((to-origin)/step)*step;
   const slots=1+(end-start)/step;
   const rows=new Map();
   const first=detail?.rows[0]?.[0]??Infinity;
   const until=detail?.until??-Infinity;
   let coarse=false;
   for(const r of h.rows){
    if(r[0]<start||r[0]>end)continue;
    const width=r.resolution||h.step;
    if(detail&&r[0]<until&&r[0]+width>first)continue;
    if(width>step){
     const saved=r.slice();
     saved.resolution=width;
     saved.dnsFailed=r.dnsFailed;
     saved.metricResolutions=r.metricResolutions;
     rows.set(r[0],saved);coarse=true;
    }else rows.set(r[0],r);
   }
   for(const r of detail?.rows||[])if(r[0]>=start&&r[0]<=end)rows.set(r[0],r);
   const visible=Array.from(rows.values()).sort((a,b)=>a[0]-b[0]);
   return {...latest,start,step,slots,rows:visible,coarse,
    probes4:visible.reduce((sum,r)=>sum+(r[39]??r[1]??0),0)};
  }
 };
 return state;
}

// A zoom requests finer data only where that source could retain the timestamps.
function chartDetails(){
 const cache=new Map();
 function keep(key,value){
  cache.delete(key);cache.set(key,value);
  if(cache.size>16)cache.delete(cache.keys().next().value);
  return value;
 }
 async function points(name,v6,step,from,frame){
  const six=v6&&!!ipv6Charts[name],family=performanceFamily(name,six);
  const marker=step<=30?frame.generation:frame.changes[step===180?3:4];
  const key=[name,family,step,marker].join('/');
  const saved=cache.get(key);
  const end=aligned(frame.at,step);
  if(saved&&from>=saved.start&&end<=saved.end)return saved;
  const reply=await fs.exec('/usr/sbin/netdiagctl',['series',name,family,String(step),String(Math.max(0,from))]);
  if(reply.code!==0)throw Error('History unavailable');
  const obj=JSON.parse(reply.stdout), data=new Map();
  if(obj.at>frame.at+120)throw Error('Clock changed');
  unpackSeries(obj,{name,six,family,step,generation:frame.generation},data);
  return keep(key,{start:obj.start,end:aligned(obj.at,step),name,six,data});
 }
 async function liveDetail(h,range,names,v6,frame){
  const [from,to]=range;
  for(const step of [1,30,180]){
   if(step>=h.step||to-from>=pointLimits[step]*step||to<aligned(frame.at,step)-(pointLimits[step]-1)*step)continue;
   const start=aligned(from,step),end=aligned(to,step);
   try{
    const streams=await Promise.all(names.map(name=>points(name,v6,step,start,frame)));
    const rows=new Map();
    let missing=false;
    for(const {name,six,data} of streams){
     let found=false;
     for(const [at,value] of data){
      if(at<start||at>end)continue;
      found=true;
      if(!rows.has(at))rows.set(at,sampleRow(at));
      fillMetric(rows.get(at),name,six,...value);
     }
     // Keep a comparison series that has readings only at the original resolution.
     if(!found&&h.rows.some(r=>r[0]>=aligned(from,h.step)&&r[0]<=to&&sampleCount(r,name,six)))missing=true;
    }
    if(!missing&&rows.size)return {start,step,rows:[...rows.values()].sort((a,b)=>a[0]-b[0]),
     until:Math.min(...streams.map(stream=>stream.end))+step};
   }catch(err){ /* Try the next available resolution. */ }
  }
 }
 async function savedDetail(h,range,names,v6){
  const [from,to]=range;
  const limits={hour:60,day:288,week:168};
  for(const [source,slots] of Object.entries(limits)){
   const step=chartSteps[source];
   if(step>=h.step||to-from>=slots*step||to<aligned(h.at,step)-(slots-1)*step)continue;
   try{
    const obj=JSON.parse(await fs.read(files[source]));
    if(![2,3].includes(obj.version)||obj.step!==step||!Number.isSafeInteger(obj.start)||
       !Number.isSafeInteger(obj.slots)||!Array.isArray(obj.rows)||native&&!sameProfile(cfg,obj.profile))continue;
    const origin=obj.start;
    const start=origin+Math.floor((from-origin)/step)*step;
    const rows=(native?performanceBase(obj):obj).rows.filter(r=>Array.isArray(r)&&Number.isFinite(r[0])&&r[0]>=start&&r[0]<=to);
    // A finer WAN-only file cannot replace scoped points or erase a
    // comparison that exists only at the parent resolution.
    if(names.some(name=>!rows.some(r=>sampleCount(r,name,v6))&&
       h.rows.some(r=>r[0]>=aligned(from,h.step)&&r[0]<=to&&sampleCount(r,name,v6))))continue;
    if(rows.length)return {start,step,rows,until:obj.start+obj.slots*step};
   }catch(err){ /* The base range is still usable. */ }
  }
 }
 return {
  clear(){cache.clear();},
  async read(h,range,names,v6,frame){
   return (frame&&await liveDetail(h,range,names,v6,frame))||await savedDetail(h,range,names,v6);
  }
 };
}

function chartAnnotations(report,h,metric,ipv6){
 const [,,...names]=chartSpec(metric,ipv6);
 const items=[], incidents=new Map();
 function add(key,from,to,label,kind){
  if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from>to)return;
  const end=chartEnd(h);
  if(from<=end&&to>=h.start)items.push({key,from,to,label,kind});
 }
 if(report){
  const valid=t=>Number.isSafeInteger(t)&&t>0&&t<=report.ts;
  const id=(key,since)=>key+'@'+since;
  for(const e of report.events){
   if(!e||!valid(e.ts)||typeof e.key!=='string'||typeof e.message!=='string')continue;
   if(!['open','escalated','recovered'].includes(e.action))continue;
   const since=valid(e.since)&&e.since<=e.ts?e.since:e.action==='open'?e.ts:null;
   const key=id(e.key,since??e.ts);
   const item=incidents.get(key)||{...e,since};
   if(e.action==='recovered')item.until=e.ts;
   incidents.set(key,item);
  }
  for(const [key,active] of Object.entries(report.active)){
   if(!valid(active?.since)||typeof active.message!=='string')continue;
   const event=id(key,active.since);
   const previous=incidents.get(event);
   if(previous?.until==null)incidents.set(event,{...active,key,until:report.ts,active:true});
  }
  for(const [key,item] of incidents){
   // Do not associate an incident from a retired target with the current profile.
   if(item.wan_interface&&item.wan_interface!==cfg.wan_interface||
      item.ap_id&&item.ap_id!==(item.key==='ap6'?cfg.access_point_ipv6:cfg.access_point_ipv4)||
      item.lan_bridge&&item.lan_bridge!==cfg.lan_bridge)continue;
   if(ipv6Charts[metric]&&item.family&&['ipv4','ipv6'].includes(item.family)&&
      (item.family==='ipv6')!==ipv6)continue;
   if(ipv6Charts[metric]&&((item.key==='ap6'||item.key==='wan_v6')&&!ipv6||
      ipv6&&(item.key==='ap'||item.key==='wan_v4'||item.key==='wan_route')))continue;
   const from=item.since??item.until;
   if(!from)continue;
   const when=stamp(from,true);
   const elapsed=item.since!=null&&item.until!=null?item.until-item.since:0;
   const label=incidentText(item.message)+' · '+(item.since==null?'Recovered '+when:
    'Opened '+when+(item.active?' · Active at '+stamp(item.until,true):
     item.until==null?'':' · Recovered '+stamp(item.until,true)))+
     (elapsed>0?' · '+(elapsed<60?elapsed+'s':ago(elapsed)):'');
   const outage=item.key==='wan_route'||item.key==='wan_v6'||
    item.key==='wan_v4'&&item.message.includes('fallback HTTPS request failed');
   add(key,from,item.until??from,label,outage?'outage':'incident');
  }
  const speed=report.latest_speedtest;
  if(valid(speed?.ts)){
   const label='Speed test · '+stamp(speed.ts,true)+(speed.ok?
    ' · Download '+speedLabel(speed.download_mbps)+' · Upload '+speedLabel(speed.upload_mbps):' · Failed');
   add('speed@'+speed.ts,speed.ts,speed.ts,label,'speed');
  }
  if(valid(report.boot_at))add('boot@'+report.boot_at,report.boot_at,report.boot_at,
   'Router started · '+stamp(report.boot_at,true),'boot');
 }
 const [,column]=chartSpec(metric,ipv6);
 let last=null,width=0;
 const gaps=[];
 for(const r of h.rows){
  if(!sampleCount(r,metric,ipv6)&&
     !names.some((_,i)=>Number.isFinite(chartValue(r,metric,ipv6,i,chartColumn(metric,column,ipv6,i)))))continue;
  if(last!=null){
   const from=last+width,to=r[0];
   const cadence=h.step===1?metricCadence(metric):h.step;
   if(to-from>=cadence*2)gaps.push({from,to});
  }
  last=r[0];width=r.metricResolutions?.[metric]||r.resolution||Math.max(h.step,h.step===1?metricCadence(metric):1);
 }
 // Mark the largest interruptions when a sparse chart contains many small gaps.
 for(const {from,to} of gaps.sort((a,b)=>(b.to-b.from)-(a.to-a.from)).slice(0,8)){
  // The right endpoint is the first good sample. Show seconds for short
  // interruptions even when the gap straddles the top of a minute.
  const brief=to-from<60;
  const when=ts=>displayClock.label(ts,{date:!brief,seconds:brief});
  const label=h.live?'No '+metric.toLowerCase()+' readings':'No saved readings';
  add('gap@'+from,from,to,label+' · '+when(from)+' – '+when(to-1)+' ('+durationText(to-from)+')','gap');
 }
 return items.sort((a,b)=>a.from-b.from||a.to-b.to);
}

function drawAnnotations(node,g,items,axes,interaction,focusedMarker){
 if(!items.length)return;
 const {x,at,top,bottom,left,right,width}=axes;
 const layer=div('chart-annotations'),detail=div('chart-marker-detail');
 detail.hidden=true;
 const bound=t=>Math.max(left,Math.min(right,x(at(t))));
 const lanes=[-Infinity,-Infinity,-Infinity];
 let focus=null;
 const show=item=>{
  detail.textContent=item.label;
  detail.hidden=false;
 };
 for(const item of items){
  const from=bound(item.from),to=bound(item.to);
  const attrs={class:'chart-band '+item.kind,'aria-hidden':'true'};
  if(to-from>1)
   g.append(svg('rect',{...attrs,x:from,y:top,width:to-from,height:bottom-top}));
  else
   g.append(svg('line',{...attrs,x1:from,x2:from,y1:top,y2:bottom}));
  const position=item.from===item.to?from:(from+to)/2;
  let lane=lanes.findIndex(last=>position-last>=20);
  if(lane<0)lane=lanes.indexOf(Math.min(...lanes));
  lanes[lane]=position;
  const marker=button('chart-marker '+item.kind,'',()=>{
   interaction.state.marker=interaction.state.marker===item.key?null:item.key;
   if(interaction.state.marker)show(item);
   else detail.hidden=true;
  });
  marker.dataset.chartMarker=item.key;
  marker.setAttribute('aria-label',item.label);
  marker.style.left=position/width*100+'%';
  marker.style.top=(top+7+lane*19)+'px';
  marker.onpointerenter=marker.onfocus=()=>{
   interaction.state.hoverMarker=item.key;
   show(item);
  };
  marker.onpointerleave=marker.onblur=()=>{
   if(interaction.state.hoverMarker===item.key)interaction.state.hoverMarker=null;
   if(!interaction.state.marker)detail.hidden=true;
   else{
    const pinned=items.find(i=>i.key===interaction.state.marker);
    if(pinned)show(pinned);
   }
  };
  marker.onkeydown=e=>{
   if(e.key==='Escape'){
    interaction.state.marker=null;
    detail.hidden=true;
    e.stopPropagation?.();
   }
  };
  layer.append(marker);
  if(focusedMarker===item.key)focus=marker;
 }
 layer.append(detail);
 node.append(layer);
 const selected=items.find(item=>item.key===interaction.state.hoverMarker)||
  items.find(item=>item.key===interaction.state.marker);
 if(selected)show(selected);
 focus?.focus?.({preventScroll:true});
}

function chartGestures(node,g,h,axes,cursor,interaction){
 const {left,right,top,bottom}=axes;
 const {state}=interaction;
 const selection=svg('rect',{class:'chart-selection',y:top,height:bottom-top,visibility:'hidden','aria-hidden':'true'});
 g.append(selection);
 const end=chartEnd(h);
 const clamp=value=>Math.max(left,Math.min(right,value));
 const point=e=>clamp(e.clientX-node.getBoundingClientRect().left);
 const time=x=>h.start+(x-left)/(right-left)*(end-h.start);
 const marker=e=>e.target?.dataset?.chartMarker!=null;
 let drag=null;
 function clear(){
  drag=null;state.dragging=false;
  selection.setAttribute('visibility','hidden');
  node.removeAttribute?.('data-chart-drag');
 }
 node.onpointerdown=e=>{
  if(e.button>0||e.isPrimary===false||drag||marker(e))return;
  if(!Number.isFinite(e.clientX))return;
  const x=point(e);
  drag={x,clientX:e.clientX,y:e.clientY,id:e.pointerId,pan:e.shiftKey&&!!state.range,moved:false};
  state.dragging=true;
  if(e.pointerId!=null)node.setPointerCapture?.(e.pointerId);
 };
 node.onpointermove=e=>{
  if(marker(e)||!Number.isFinite(e.clientX))return;
  if(!drag){if(!state.pinned)cursor.find(e);return;}
  if(e.pointerId!==drag.id)return;
  const horizontal=Math.abs(e.clientX-drag.clientX);
  const vertical=Math.abs(e.clientY-drag.y);
  if(!drag.moved&&(horizontal<8||vertical>horizontal))return;
  if(!drag.moved&&!state.pinned)cursor.move(null);
  drag.moved=true;
  const x=point(e);
  node.setAttribute('data-chart-drag',drag.pan?'pan':'zoom');
  if(!drag.pan){
   selection.setAttribute('x',Math.min(x,drag.x));
   selection.setAttribute('width',Math.abs(x-drag.x));
   selection.setAttribute('visibility','visible');
  }
 };
 node.onpointerup=e=>{
  if(!drag||e.pointerId!==drag.id)return;
  const {x,pan,moved}=drag;
  const at=point(e);
  clear();
  if(moved&&Math.abs(at-x)>=2){
   const result=pan?interaction.pan(time(x)-time(at)):interaction.select(time(x),time(at));
   if(result)return result;
  }else if(!moved){
   if(state.pinned){
    state.pinned=false;
    cursor.move(null);
   }else{state.pinned=true;cursor.find(e);}
   interaction.announce();
  }
  interaction.release();
 };
 node.onpointercancel=()=>{clear();interaction.release();};
 node.onlostpointercapture=()=>{if(drag){clear();interaction.release();}};
 node.onpointerleave=()=>{if(!drag&&!state.pinned)cursor.move(null);};
 node.onblur=()=>{if(!drag&&!state.pinned)cursor.move(null);};
 node.ondblclick=e=>{if(!marker(e)){e.preventDefault?.();return interaction.reset();}};
 node.onkeydown=e=>{
  if(marker(e))return;
  if(e.key==='Escape'){
   state.pinned=false;state.marker=null;cursor.move(null);interaction.announce();return;
  }
  if(e.key==='Enter'||e.key===' '){
   e.preventDefault();
   if(state.pinned){state.pinned=false;cursor.move(null);}
   else{state.pinned=true;cursor.current();}
   interaction.announce();
   return;
  }
  if(e.key==='+'||e.key==='='){e.preventDefault();return interaction.zoom();}
  if(e.key==='-'||e.key==='Backspace'){e.preventDefault();return interaction.back();}
  if(e.shiftKey&&['ArrowLeft','ArrowRight'].includes(e.key)&&state.range){
   e.preventDefault();
   return interaction.pan(state.span/3*(e.key==='ArrowLeft'?-1:1));
  }
  return cursor.key(e);
 };
}
