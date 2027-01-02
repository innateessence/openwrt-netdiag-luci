// The dashboard reads one small change feed. A bounded history request is
// needed only on selection, after a gap, or when a saved archive changes.
const liveFile='/tmp/netdiag-app/live.json';
const pointStep=minutes=>minutes<=60?1:minutes<=1440?30:minutes<=10080?180:900;
const pointLimits={1:3600,30:2880,180:3360,900:2880};
const durationText=step=>step<60?step+'s':step<3600?step/60+'m':step/3600+'h';
const aligned=(time,step)=>Math.floor(time/step)*step;

function sampleRow(time) {
 const row=Array(42).fill(null);
 row[0]=time;
 row[40]=Array(12).fill(0);
 row[41]=Array(11).fill(0);
 return row;
}
function fillMetric(row,name,v6,values,pairs,count,checks,failed) {
 const offset=sampleColumns[name];
 const six=v6&&offset<4;
 row[41][offset+(six?4:0)]=count;
 const start=(six?ipv6Charts[name]:charts[name])[1];
 if(name==='Loss'){
  const base=six?6:0;
  row[40].splice(base,6,...pairs);
  values=[0,2,4].map(i=>pairs[i]?lossFraction(pairs[i],pairs[i+1]):null);
 }
 if(name==='DNS'){
  row.dnsFailed=values.map(value=>value===-1);
  values=values.map(value=>value===-1?null:value);
 }
 values.forEach((value,i)=>row[chartColumn(name,start,six,i)]=Number.isFinite(value)?value:null);
 if(name==='DNS'){
  row[six?34:35]=checks;
  row[six?32:3]=failed;
 }else if(offset<4&&checks){
  row[six?33:39]=checks;
  row[six?31:2]=failed;
 }
}
function unpackSeries(payload,stream,points) {
 const {name,six,step,generation}=stream;
 const {portion,family,at,start,data}=payload;
 if(!sameProfile(cfg,payload.profile)||portion!==name||family!==(six?'6':'4')||payload.step!==step||
    (step<=30&&payload.generation!==generation)||!Number.isSafeInteger(at)||!Number.isSafeInteger(start)||
    start%step||start>at||typeof data!=='string'||data.length>96000)throw Error('Wrong series');
 const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
 const view=new DataView(bytes.buffer);
 const loss=name==='Loss',n=charts[name].length-2,size=loss?16:n*4+6;
 const length=1+Math.floor((at-start)/step);
 if(length>pointLimits[step]||bytes.length!==length*size)throw Error('Truncated series');
 for(let j=0;j<length;j++){
  const t=start+j*step,offset=j*size;
  const word=i=>view.getUint16(offset+size-2*i,true);
  const pairs=loss?Array.from({length:6},(_,i)=>view.getUint16(offset+2*i,true)):null;
  const count=loss?Number(pairs.some(Boolean)):word(3);
  if(!count&&!word(2)){points.delete(t);continue;}
  const values=loss?null:Array.from({length:n},(_,i)=>view.getFloat32(offset+i*4,true));
  points.set(t,[values,pairs,count,word(2),word(1)]);
 }
 return at;
}
function liveMetric(row,name,six) {
 const start=(six?ipv6Charts[name]:charts[name])[1];
 const values=charts[name].slice(2).map((_,i)=>{
  const index=chartColumn(name,start,six,i);
  return row[index<=30?index-3:index-8];
 });
 const pairs=name==='Loss'?row.slice(six?37:31,six?43:37):null;
 const offset=43+(name==='DNS'?4:0)+(six?2:0);
 const checked=ipv6Charts[name]?row[offset]||0:0;
 const measured=values.some(Number.isFinite)||name==='DNS'&&checked;
 return [values,pairs,Number(!!measured),checked,checked?row[offset+1]||0:0];
}
function performanceFeed(){
 let frame=null, seen=0, selection='', streams=[], revision=0;
 function reset(){
  frame=null;seen=0;selection='';streams=[];revision++;
 }
 function accept(next){
  if(!sameProfile(cfg,next.profile)||!Number.isSafeInteger(next.at)||next.at<1||
     !next.generation||!Array.isArray(next.changes)||!next.updates)throw Error('Invalid live data');
  if(!frame||frame.generation!==next.generation||next.at<frame.at||next.at-frame.at>4)reset();
  if(!frame||frame.at!==next.at)seen=Date.now();
  frame=next;
 }
 function fresh(){return frame&&Date.now()-seen>=0&&Date.now()-seen<5000;}
 function select(names,v6,minutes){
  const step=pointStep(minutes), key=[...names,v6,step].join('/');
  if(key===selection)return;
  selection=key;
  revision++;
  streams=names.filter(Boolean).map(name=>({
   name,six:v6&&!!ipv6Charts[name],step,generation:frame?.generation,points:new Map()
  }));
 }
 function merge(stream){
  const {name,six,step,points}=stream;
  const end=aligned(frame.at,step),first=end-(pointLimits[step]-1)*step;
  for(const row of frame.updates[step]||[]){
   if(!Array.isArray(row)||row.length<43||!Number.isSafeInteger(row[0])||
      row[0]<first||row[0]>end||row[0]%step)continue;
   // A completed saved bucket supersedes provisional second-level data.
   if(step>=180&&stream.at>=row[0]+step)continue;
   // The worker joins the saved portion of the open interval to its
   // new observations. Never overwrite a newer archive with an old tail.
   if(step>=180&&points.has(row[0])&&stream.at>=row[0]&&
      (row[51]||frame.started>row[0])&&row[51]!==stream.at)continue;
   const value=liveMetric(row,name,six);
   if(value[2]||value[3])points.set(row[0],value);
   else if(step<180||!stream.at||row[0]>stream.at)points.delete(row[0]);
  }
  for(const t of points.keys())if(t<first||t>end)points.delete(t);
 }
 async function load(stream){
  if(stream.loading)return stream.loading;
  const {step,name,six}=stream;
  const marker=step<=30?frame.generation:frame.changes[step===180?3:4];
  if(stream.at&&marker===stream.marker||Date.now()<stream.retry)return;
  const id=revision;
  // Overlap the previous bucket to replace its provisional value.
  const since=stream.at||0;
  stream.loading=(async()=>{
   try{
    const reply=await fs.exec('/usr/sbin/netdiagctl',
      ['series',name,six?'6':'4',String(step),String(since)]);
    if(id!==revision)return;
    if(reply.code!==0)throw Error('History unavailable');
    const payload=JSON.parse(reply.stdout);
    if(step>=180&&payload.at>frame.at+120)throw Error('Clock changed');
    stream.at=unpackSeries(payload,stream,stream.points);
    stream.marker=marker;
    stream.retry=0;
   }catch(err){stream.retry=Date.now()+15000;}
   finally{stream.loading=null;}
  })();
  return stream.loading;
 }
 async function read(names,v6,minutes,base){
  if(!frame)return base;
  select(names,v6,minutes);
  const id=revision;
  await Promise.all(streams.map(load));
  if(id!==revision||!frame)return null;
  const step=pointStep(minutes), slots=minutes*60/step;
  const end=aligned(frame.at,step),start=end-(slots-1)*step;
  const table=new Map();
  for(const stream of streams){
   merge(stream);
   for(const [t,data] of stream.points){
    if(t<start||t>end)continue;
    if(!table.has(t))table.set(t,sampleRow(t));
    fillMetric(table.get(t),stream.name,stream.six,...data);
   }
  }
  const retry=streams.some(s=>s.retry);
  // Keep retained samples visible before a cold RAM buffer. A saved mean
  // is one labelled point, never repeated as invented second-level data.
  let coarse=false;
  if(base?.step>step&&(step<=30||retry)){
   const first=Math.min(...table.keys(),retry?end+step:frame.started||end+step);
   for(const row of base.rows){
    if(row[0]<start||row[0]+base.step>first)continue;
    const saved=row.slice(); saved.resolution=base.step;
    table.set(row[0],saved);
    coarse=true;
   }
  }
  const rows=Array.from(table.values()).sort((a,b)=>a[0]-b[0]);
  return {start,at:frame.at,step,slots,rows,live:true,coarse,
   skipped:base?.skipped,history_available:base?.history_available,
   index_recovered_at:base?.index_recovered_at,
   retry,buffered:frame.buffered};
 }
 return {reset,accept,read,fresh,get frame(){return frame;}};
}
