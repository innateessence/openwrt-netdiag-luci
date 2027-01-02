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
