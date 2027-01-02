// Rates are always in router RX/TX order until the final presentation step.
const scopes=['WAN','LAN','Both'];
let trafficScope='Both';

function scopedRate(values,index) {
 const total=values?.[index], wan=values?.[index+2];
 if(!Number.isFinite(total)||total<0)return null;
 if(trafficScope==='Both')return total;
 if(!Number.isFinite(wan)||wan<0||wan>total)return null;
 return trafficScope==='WAN'?wan:total-wan;
}

// Minute samples store exact interface bytes with the attributed WAN share.
// Historical unsplit WAN readings are still valid for the original WAN port.
function scopedMinuteRate(sample,name,index) {
 const key=index===0?'rx_mbps':'tx_mbps';
 const total=sample?.ports?.[name]?.[key];
 if(trafficScope==='Both')return Number.isFinite(total)?total:null;
 if(name===(sample?.wan_interface||cfg?.wan_interface)){
  if(!Number.isFinite(total))return null;
  return trafficScope==='WAN'?total:0;
 }
 const usage=sample?.traffic_usage;
 const duration=sample?.ts-usage?.from;
 const bytes=usage?.ports?.[name]?.[index],remote=usage?.wan?.[name]?.[index];
 if(usage?.v!==1||!(duration>=30&&duration<=150)||typeof bytes!=='string'||
    typeof remote!=='string'||!/^\d{1,20}$/.test(bytes)||!/^\d{1,20}$/.test(remote))return null;
 const all=BigInt(bytes),wan=BigInt(remote);
 if(wan>all)return null;
 return Number(trafficScope==='WAN'?wan:all-wan)*8/(duration*1e6);
}

function snapshotRates(snapshot) {
 if(!snapshot?.generation)return null;
 const rates=new Map();
 for(const name of cfg.monitored_interfaces) {
  const values=snapshot.ports[name]?.rates;
  rates.set(name,{rx_mbps:scopedRate(values,0),tx_mbps:scopedRate(values,1)});
 }
 return {rates,seconds:snapshot.seconds,warning:snapshot.warning};
}

// Share concurrent reads when the independent table and chart timers coincide.
// The chart never updates the table's data or its last refresh time.
let readingSnapshot=null;
function trafficSnapshot() {
 if(!readingSnapshot)readingSnapshot=fs.read(trafficFile).then(raw=>{
   const next=JSON.parse(raw);
   if(!sameProfile(cfg,next.profile)||!next.ports||!Number.isFinite(next.ts))
    throw Error('No matching interface snapshot');
   return next;
 }).finally(()=>{readingSnapshot=null;});
 return readingSnapshot;
}

function decodeTraffic(payload,port,generation) {
 if(payload.port!==port||payload.generation!==generation||typeof payload.data!=='string'||
    payload.data.length>96000||!Number.isInteger(payload.at))throw Error('Invalid history');
 // Little-endian uint32 seconds, followed by four float32 rates in Mb/s.
 const bytes=Uint8Array.from(atob(payload.data),c=>c.charCodeAt(0));
 if(bytes.length%20)throw Error('Incomplete traffic record');
 const view=new DataView(bytes.buffer);
 const readings=new Map();
 for(let offset=0;offset<bytes.length;offset+=20) {
  const time=view.getUint32(offset,true);
  if(time>payload.at-3600&&time<=payload.at)
    readings.set(time,[4,8,12,16].map(p=>view.getFloat32(offset+p,true)));
 }
 return readings;
}

function createTrafficFeed(onUpdate) {
 let stream=null,running=false;

 async function refresh() {
  const s=stream;
  if(!running||!s||s.request||document.hidden)return;
  const request=s.request={};
  const current=()=>s===stream&&s.request===request;
  try {
   const snapshot=await trafficSnapshot();
   if(!current())return;
   const {generation,at}=snapshot;
   if(!generation||!Number.isSafeInteger(at)||at<=0||at>=2**32)throw Error('No live snapshot');
   const now=Date.now();
   const reset=generation!==s.generation||at<s.at;
   if(!reset&&at===s.at) {
    if(now-s.seen>=5000||now<s.seen)s.error='Traffic updates stalled.';
    return;
   }
   // Small polling delays are covered by recent records in the snapshot.
   // After a longer pause (e.g. a hidden tab), backfill only this port.
   const backfill=reset||at-s.at>4||s.retry&&now>=s.retry;
   let samples,retry=s.retry;
   if(backfill) {
    try {
     const reply=await fs.exec('/usr/sbin/netdiagctl',['history',s.port]);
     if(!current())return;
     if(reply.code!==0)throw Error('History unavailable');
     samples=decodeTraffic(JSON.parse(reply.stdout),s.port,generation);
     retry=0;
    }catch(err){
     // Keep streaming even if the larger initial RPC failed.
     retry=Date.now()+15000;
    }
   }
   if(!current())return;
   // Commit together so a pause during history backfill keeps the same frame.
   if(reset)s.points.clear();
   for(const [t,values] of samples||[])if(t<=at)s.points.set(t,values);
   s.generation=generation;
   s.at=at;
   s.seen=now;
   s.retry=retry;
   s.warning=snapshot.warning;
   // A fixed browser/router clock offset is harmless once time advances.
   s.error=reset&&Math.abs(now/1000-snapshot.ts)>15?'Checking traffic freshness…':null;
   const port=snapshot.ports[s.port];
   if(!s.warning&&port?.rates?.slice(0,2).some(Number.isFinite)&&
      !port.rates.slice(2,4).some(Number.isFinite))
    s.warning='Split unavailable for this interface.';
   for(const row of port?.recent||[]) {
    if(Array.isArray(row)&&row.length===5&&Number.isInteger(row[0])&&row[0]<at&&row[0]>=at-3)
     s.points.set(row[0],row.slice(1));
   }
   s.points.set(at,port?.rates);
   for(const t of s.points.keys())if(t<=at-3600)s.points.delete(t);
  }catch(err){
   if(current())s.error='Live interface readings unavailable.';
  }finally{
   if(current()){
    s.request=null;
    onUpdate();
   }
  }
 }
 function watch(port,live){
  if(port!==stream?.port){
   if(running)poll.remove(refresh);
   running=false;
   stream=port&&native&&cfg?.monitored_interfaces.includes(port)?{port,at:0,points:new Map()}:null;
  }
  if(!stream||running===live)return;
  running=live;
  if(running){
   poll.add(refresh,1);
   return refresh();
  }
  poll.remove(refresh);
  stream.request=null;
 }
 function read(minutes) {
  const s=stream, rows=[];
  if(!s)return {at:0,rows};
  const wan=s.port===cfg.wan_interface;
  for(let t=s.at-minutes*60+1;t<=s.at;t++) {
   const rates=s.points.get(t);
   if(rates)rows.push([t,scopedRate(rates,wan?0:1),scopedRate(rates,wan?1:0)]);
  }
  const warning=s.error||(trafficScope!=='Both'&&!wan&&s.warning)||
    (s.retry?'Earlier readings unavailable. Retrying…':null);
  return {at:s.at,rows,warning};
 }
 return {watch,read};
}
