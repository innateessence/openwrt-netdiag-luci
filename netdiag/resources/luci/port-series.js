const portChartSpecs={
 Traffic:['Mb/s',16,'Download','Upload'],
 Errors:['count',42,'RX','TX'],
 Drops:['count',44,'RX','TX'],
 Faults:['count',46,'CRC Errors','Missed RX','Carrier Δ'],
 Link:['Mb/s',49,'Negotiated speed']
};
const portFineWindow=3600,portMaxWindow=2592000;
const portSeriesStep=(metric,seconds)=>seconds<=3600?metric==='Traffic'?1:30:
 seconds<=86400?30:seconds<=604800?180:900;

function isPortMetric(name,port){
 return Object.hasOwn(portChartSpecs,name)&&(name!=='Traffic'||!!port&&port!=='@all');
}

function portChartSpec(name,port,interfaces=cfg.monitored_interfaces){
 return name==='Link'&&port==='@all'?['Mb/s',49,...interfaces]:portChartSpecs[name];
}

function portLinkText(mbps){
 if(!Number.isFinite(mbps))return '—';
 if(!mbps)return 'Down';
 return mbps<0?'Up · speed unavailable':linkLabel(mbps);
}

function portScopedRate(values,i,scope){
 const total=values?.[i],wan=values?.[i+2];
 if(!Number.isFinite(total)||total<0)return null;
 if(scope==='Both'||total===0)return total;
 if(!Number.isFinite(wan)||wan<0||wan>total)return null;
 return scope==='WAN'?wan:total-wan;
}

function unpackPortSeries(payload,stream,frame){
 const {metric,port,scope,seconds}=stream;
 const {at,start,step,lanes,generation,live_from:liveFrom,replace_from:replaceFrom}=payload;
 const names=metric==='Link'&&port==='@all'?cfg.monitored_interfaces:[port];
 const columns=portChartSpecs[metric].length-2;
 if(!sameProfile(cfg,payload.profile)||payload.metric!==metric||payload.port!==port||payload.scope!==scope||
    step!==portSeriesStep(metric,seconds)||!Number.isSafeInteger(at)||at<1||frame&&at>frame.at+120||
    !Number.isSafeInteger(start)||start>at||start<at-seconds-step||
    generation!=null&&typeof generation!=='string'||
    liveFrom!=null&&(!Number.isSafeInteger(liveFrom)||liveFrom>at)||
    replaceFrom!=null&&(!Number.isSafeInteger(replaceFrom)||replaceFrom>at)||
    !Array.isArray(lanes)||lanes.length!==names.length)throw Error('Wrong interface series');
 const data=new Map();
 let length=0;
 for(const {name,rows} of lanes){
  if(!names.includes(name)||data.has(name)||!Array.isArray(rows)||
     (length+=rows.length)>(metric==='Link'?12000:3601))
   throw Error('Invalid interface lane');
  const points=new Map();
  let last=-Infinity;
  for(const row of rows){
   if(!Array.isArray(row)||row.length!==columns+2)throw Error('Invalid interface record');
   const [time,span,...values]=row;
   if(!Number.isSafeInteger(time)||time<=last||time>at||time<start-step||
      !Number.isSafeInteger(span)||span<1||span>seconds+Math.max(step,60)||
      values.some(value=>value!==null&&(!Number.isFinite(value)||value<(metric==='Link'?-1:0)||
       metric!=='Traffic'&&!Number.isSafeInteger(value))))throw Error('Invalid interface value');
   last=time;
   points.set(time,row);
  }
  data.set(name,points);
 }
 return data;
}

function portSeriesFeed(){
 let streams=new Map();
 function reset(){streams=new Map();}
 function getStream(metric,port,scope,seconds){
  const key=[metric,port,scope,seconds].join('/');
  return streams.get(key)||{key,metric,port,scope,seconds,points:new Map(),recent:new Map(),at:0,retry:0};
 }
 async function observe(stream,frame){
  try{
   const next=await trafficSnapshot();
   const {at,generation}=next;
   if(typeof generation!=='string'||!generation||!Number.isSafeInteger(at)||at<=0)throw Error('Invalid traffic clock');
   const previous=stream.snapshot;
   if(previous?.generation!==generation||at<previous.at){
    stream.recent.clear();
    if(previous||stream.generation&&stream.generation!==generation){
     stream.at=0;
     stream.points.clear();
    }
   }
   const port=next.ports?.[stream.port];
   const failedSplit=port?.rates?.slice(0,2).some(Number.isFinite)&&!port.rates.slice(2,4).some(Number.isFinite);
   stream.warning=stream.scope!=='Both'&&stream.port!==cfg.wan_interface&&
    (next.warning||failedSplit&&'Split unavailable for this interface.')||null;
   for(const row of port?.recent||[]){
    if(!Array.isArray(row)||row.length!==5||!Number.isSafeInteger(row[0])||row[0]>=at||row[0]<at-3)continue;
    const [time,...rates]=row;
    stream.recent.set(time,[time,1,portScopedRate(rates,0,stream.scope),portScopedRate(rates,1,stream.scope)]);
   }
   stream.recent.set(at,[at,1,portScopedRate(port?.rates,0,stream.scope),portScopedRate(port?.rates,1,stream.scope)]);
   for(const time of stream.recent.keys())if(time<=at-stream.seconds||time>at)stream.recent.delete(time);
   const seen=previous?.at===at&&previous.generation===generation?previous.seen:Date.now();
   stream.snapshot={at,generation,seen};
   const age=Date.now()-seen;
   return {fresh:age>=0&&age<5000&&Math.abs(at-frame.at)<=4,gap:!!previous&&at-previous.at>4};
  }catch(err){
   return {fresh:false,gap:false};
  }
 }
 async function load(stream,frame,fine){
  if(stream.loading)return stream.loading;
  const anchor=frame?.at||Math.floor(Date.now()/1000);
  const marker=Math.floor(anchor/30);
  if(Date.now()<stream.retry||stream.at&&!fine?.gap&&(fine?.fresh||stream.marker===marker))return;
  let since=stream.at&&(!frame||anchor>=stream.at-120)?stream.at:0;
  stream.loading=(async()=>{
   try{
    const {metric,port,scope,seconds}=stream;
    async function request(){
     const response=await fs.exec('/usr/sbin/netdiagctl',
      ['port-series',metric,port,scope,String(seconds),String(since)]);
     if(response.code!==0)throw Error('Interface history unavailable');
     const payload=JSON.parse(response.stdout);
     return {payload,data:unpackPortSeries(payload,stream,frame)};
    }
    let {payload,data}=await request();
    if(since&&(payload.at<since||stream.generation&&payload.generation&&stream.generation!==payload.generation)){
     since=0;
     ({payload,data}=await request());
    }
    if(fine?.fresh&&payload.generation&&payload.generation!==stream.snapshot?.generation)
     throw Error('Traffic generation changed');
    if(!since)stream.points.clear();
    const replace=payload.replace_from??(since||payload.start);
    for(const [name,points] of data){
     const saved=stream.points.get(name)||new Map();
     let prefix=null;
     for(const [time,row] of saved){
      if(time<payload.start-payload.step||time>=replace)saved.delete(time);
      if(metric==='Link'&&time>=replace&&time-row[1]+1<replace)
       prefix=[replace-1,replace-(time-row[1]+1),row[2]];
     }
     if(prefix)saved.set(prefix[0],prefix);
     for(const [time,row] of points)saved.set(time,row);
     stream.points.set(name,saved);
     if(metric==='Link'){
      stream.links??=new Map();
      stream.links.set(name,portLinkSegments(saved));
     }
    }
    stream.at=payload.at;
    stream.step=payload.step;
    stream.generation=payload.generation;
    stream.liveFrom=payload.live_from;
    stream.limited=payload.limited===true||!!since&&stream.limited;
    stream.marker=marker;
    stream.retry=0;
   }catch(err){
    stream.retry=Date.now()+15000;
   }finally{
    stream.loading=null;
   }
  })();
  return stream.loading;
 }
 async function read(frame,names,port,scope,history,minutes){
  const seconds=Math.min(portMaxWindow,Math.max(1,Math.round((minutes?minutes*60:history?.step*history?.slots)||portFineWindow)));
  const active=[...new Set(names.filter(name=>isPortMetric(name,port)))].map(name=>
   getStream(name,port,name==='Traffic'?scope:'Both',seconds));
  const selection=new Map(active.map(stream=>[stream.key,stream]));
  streams=selection;
  if(!active.length)return history;
  const traffic=active.find(stream=>stream.metric==='Traffic');
  const fine=frame&&traffic&&seconds<=portFineWindow?await observe(traffic,frame):null;
  if(streams!==selection)return null;
  await Promise.all(active.map(stream=>load(stream,frame,stream===traffic?fine:null)));
  if(streams!==selection)return null;
  if(!history){
   const at=Math.max(frame?.at||0,...active.map(stream=>stream.at));
   if(!at)return null;
   const step=frame?pointStep(seconds/60):Math.max(...active.map(stream=>stream.step||1));
   const slots=Math.ceil(seconds/step),start=Math.floor(at/step)*step-(slots-1)*step;
   history={at,step,slots,start,rows:[],live:!!frame};
  }
  return mergePortSeries(history,active,traffic);
 }
 return {read,reset};
}

function mergePortSeries(history,streams,traffic){
 const {start,step,slots}=history;
 const end=Math.min(history.at,start+slots*step-1);
 const rows=new Map(history.rows.map(row=>[row[0],row]));
 const edited=new Set();
 function edit(time){
  if(!edited.has(time)){
   const original=rows.get(time);
   const row=original?Object.assign(original.slice(),original):sampleRow(time);
   row.portSampleCounts={...row.portSampleCounts};
   row.metricResolutions={...row.metricResolutions};
   rows.set(time,row);
   edited.add(time);
  }
  return rows.get(time);
 }
 if(traffic)for(const time of rows.keys()){
  const row=rows.get(time);
  if(row[16]==null&&row[17]==null&&!row[41]?.[8])continue;
  const next=edit(time);
  next[16]=next[17]=null;
  if(Array.isArray(next[41])){
   next[41]=next[41].slice();
   next[41][8]=0;
  }
  delete next.metricResolutions.Traffic;
  delete next.portSampleCounts.Traffic;
 }
 const slot=time=>start+Math.floor((time-start)/step)*step;
 let coarse=history.coarse,linkData=history.portLinkData;
 for(const stream of streams){
  const {metric,port}=stream;
  const [,column,...labels]=portChartSpec(metric,port);
  if(metric==='Link'){
   const names=port==='@all'?labels:[port];
   linkData=names.map((name,i)=>{
    const segments=stream.links?.get(name)||[];
    // The chart reads intervals at the cursor. Retain sparse points for
    // tools that export observations from the visible history.
    for(const [from,until,value] of segments){
     if(from>end||until<=start)continue;
     const row=edit(slot(Math.max(start,from)));
     row[column+i]=value;
     row.portSampleCounts.Link=1;
    }
    return segments;
   });
   continue;
  }
  const points=stream.points.get(port)||new Map();
  const buckets=new Map(),rates=metric==='Traffic';
  const recentStart=stream.recent.size?stream.recent.keys().next().value:Infinity;
  const firstFine=Math.min(stream.liveFrom??Infinity,recentStart);
  function add([time,span,...values]){
   if(time<start||time>end||!values.some(Number.isFinite))return;
   const timeSlot=slot(step>1&&span>1?time-1:time);
   if(timeSlot<start)return;
   if(rates&&port!==cfg.wan_interface)values.reverse();
   if(!buckets.has(timeSlot))buckets.set(timeSlot,{sums:values.map(()=>0),weights:values.map(()=>0),span:step,count:0});
   const bucket=buckets.get(timeSlot);
   for(const [i,value] of values.entries()){
    if(!Number.isFinite(value))continue;
    bucket.sums[i]+=rates?value*span:value;
    bucket.weights[i]+=rates?span:1;
   }
   bucket.count++;
   bucket.span=Math.max(bucket.span,span);
  }
  for(const point of points.values()){
   const [time,span]=point;
   if(rates&&(stream.recent.has(time)||span>1&&stream.seconds<=portFineWindow&&time>firstFine))continue;
   add(point);
  }
  for(const point of stream.recent.values())add(point);
  for(const [time,{sums,weights,span,count}] of buckets){
   const row=edit(time);
   for(const [i,sum] of sums.entries())row[column+i]=weights[i]?rates?sum/weights[i]:sum:null;
   row.portSampleCounts[metric]=count;
   if(span>step){
    row.metricResolutions[metric]=span;
    coarse=true;
   }else if(row.resolution>step)row.metricResolutions[metric]=step;
  }
 }
 return {...history,rows:[...rows.values()].sort((a,b)=>a[0]-b[0]),coarse,portLinkData:linkData,
  portLimited:streams.some(stream=>stream.limited),portRetry:streams.some(stream=>stream.retry),
  portWarning:traffic?.warning||null};
}

function portLinkSegments(points){
 const segments=[];
 for(const [time,span,value] of Array.from(points?.values()||[]).sort((a,b)=>a[0]-b[0])){
  let first=time-span+1;
  while(segments.length){
   const previous=segments[segments.length-1];
   if(previous[1]<first)break;
   if(previous[2]===value){
    first=Math.min(first,previous[0]);
    segments.pop();
   }else if(previous[0]>=first)segments.pop();
   else{
    previous[1]=first;
    break;
   }
  }
  if(value!==null)segments.push([first,time+1,value]);
 }
 return segments;
}

function portLinkValue(h,index,series){
 const points=h.portLinkData?.[series]||[];
 const from=h.start+index*h.step,until=Math.min(h.at+1,from+h.step);
 let low=0,high=points.length;
 while(low<high){
  const mid=(low+high)>>1;
  if(points[mid][0]<until)low=mid+1;
  else high=mid;
 }
 const point=points[low-1];
 return point&&point[1]>from?point[2]:null;
}

function drawPortLinkLanes(g,h,axes,labels,visible,palette,format=portLinkText){
 const {x,at,top,bottom,left,right}=axes;
 const positions=new Map();
 const spacing=(bottom-top)/Math.max(1,visible.length);
 const half=Math.max(1,Math.min(13,spacing/2-2));
 const from=h.start,until=Math.min(h.at+1,from+h.slots*h.step);
 const bound=time=>Math.max(left,Math.min(right,x(at(time)-0.5)));
 const color=(value,i)=>{
  if(!Number.isFinite(value))return 'var(--line)';
  if(!value)return 'var(--red)';
  const name=labels[i];
  const expected=name===cfg.wan_interface?cfg.wan_expected_mbps:name===cfg.lan_uplink?cfg.lan_expected_mbps:0;
  return value<0||value<expected?'var(--amber)':palette[i%palette.length];
 };
 for(const [lane,i] of visible.entries()){
  const y=top+(lane+0.5)*spacing;
  positions.set(i,y);
  g.append(svg('text',{x:left-9,y:y+4,'text-anchor':'end'},labels[i]));
  g.append(svg('rect',{x:left,y:y-half,width:right-left,height:half*2,rx:2,fill:'var(--line)',opacity:0.22}));
  for(const [start,end,value] of h.portLinkData?.[i]||[]){
   if(start>=until||end<=from)continue;
   const x1=bound(Math.max(from,start)),x2=bound(Math.min(until,end));
   const width=Math.max(0.75,x2-x1),xx=Math.min(x1,right-width);
   const fill=color(value,i);
   g.append(svg('rect',{class:'port-link-segment',x:xx,y:y-half,width,height:half*2,rx:2,fill,opacity:0.23}));
   const label=format(value);
   if(width>label.length*6.5+10)
    g.append(svg('text',{x:xx+width/2,y:y+4,'text-anchor':'middle',style:'fill:var(--strong)'},label));
  }
 }
 return {positions,color,value:(index,i)=>portLinkValue(h,index,i)};
}
