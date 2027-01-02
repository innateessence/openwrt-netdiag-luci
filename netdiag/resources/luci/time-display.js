const timeDisplayKey='netdiag.timeFormat';
function readTimeDisplay(){
 try{return window.localStorage.getItem(timeDisplayKey)==='12'?'12':'24';}
 catch(err){return '24';}
}

function createTimeDisplay(format){
 const hourCycle=format==='12'?'h12':'h23';
 const times=new Map();
 function label(ts,{seconds=false,date=false,year=false,utc=false}={}){
  if(!Number.isFinite(ts))return '—';
  const key=[seconds,date,year,utc].join();
  if(!times.has(key))times.set(key,new Intl.DateTimeFormat('en-US',{
   hourCycle,hour:format==='12'?'numeric':'2-digit',minute:'2-digit',
   ...(seconds?{second:'2-digit'}:{}),...(date?{month:'short',day:'numeric'}:{}),
   ...(year?{year:'numeric'}:{}),...(utc?{timeZone:'UTC'}:{})
  }));
  const value=new Date(ts*1000);
  return Number.isFinite(value.getTime())?times.get(key).format(value):'—';
 }
 function wallClock(text){
  // Older speed test reports contain only the router's local time.
  const match=/^(\d{4}-\d{2}-\d{2}) ([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/.exec(text);
  if(!match)return text;
  const time=Date.UTC(2000,0,1,Number(match[2]),Number(match[3]),Number(match[4]))/1000;
  return match[1]+' '+label(time,{seconds:true,utc:true});
 }
 return {label,wallClock};
}
