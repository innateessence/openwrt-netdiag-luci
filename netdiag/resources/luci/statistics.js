// Statistics operate on the displayed interval, including its zoom boundaries.
// Never treat an archived mean as one packet or infer a loss from missing data.
function observedPercentile(sorted,p){
 return sorted.length?sorted[Math.ceil(sorted.length*p)-1]:null;
}
function byteSize(bytes){
 if(!Number.isFinite(bytes))return '—';
 let i=0;
 while(bytes>=1000&&i<5){bytes/=1000;i++;}
 return val(bytes,2,' '+['B','KB','MB','GB','TB','PB'][i]);
}
function chartStats(h,mode,ipv6,hidden){
 const [unit,start,...labels]=chartSpec(mode,ipv6);
 if(counterChart(mode)||mode==='Link'){
  const link=mode==='Link';
  const columns=link?['Interface','Last observed','Peak speed']:['Series','Latest','Total','Peak'];
  const rows=[];
  for(const [i,label] of labels.entries()){
   if(hidden.has(i))continue;
   if(link){
    const data=(h.portLinkData?.[i]||[]).filter(([a,b])=>a<h.start+h.slots*h.step&&b>h.start);
    if(data.length){
     const peak=data.reduce((max,item)=>Math.max(max,item[2]),0);
     rows.push([selectedInterface==='@all'?label:selectedInterface,portLinkText(data[data.length-1][2]),peak?linkLabel(peak):'—']);
    }
   }else{
    const values=h.rows.map(row=>row[start+i]).filter(Number.isFinite);
    if(values.length)rows.push([label,val(values[values.length-1],0),val(values.reduce((a,b)=>a+b,0),0),val(Math.max(...values),0)]);
   }
  }
  return rows.length?table(columns,rows,'stats-table'):cap('No measurements in this interval.');
 }
 const raw=h.step===1&&!h.rows.some(r=>(r.metricResolutions?.[mode]||r.resolution)>1);
 const traffic=mode==='Traffic';
 const loss=mode==='Loss';
 const format=x=>!Number.isFinite(x)?'—':traffic?speedLabel(x):mode==='DNS'?dnsTime(x):val(x,2,' '+unit);
 const columns=loss?['Target','Sent','Received','Lost','Loss','Longest run']:
  ['Series','Latest','Min','Average','Max'];
 if(!loss&&mode!=='Temperature')columns.push('P95','P99');
 if(traffic)columns.push('Est. volume');
 if(mode==='DNS')columns.push('Failures');
 const entries=[];
 for(const [i,label] of labels.entries()){
  if(hidden.has(i))continue;
  if(loss){
   let sent=0,received=0,last=null,streak=0,maximum=0,exact=raw;
   for(const r of h.rows){
    const pair=chartPackets(r,ipv6,i);
    if(!pair)continue;
    sent+=pair.sent;received+=pair.received;
    if(pair.sent!==1)exact=false;
    if(r[0]-last!==metricCadence(mode))streak=0;
    streak=pair.received?0:streak+1;
    maximum=Math.max(maximum,streak);last=r[0];
   }
   if(sent)entries.push([label,val(sent,0),val(received,0),val(sent-received,0),
    percentageNumber(lossFraction(sent,received))+'%',exact?val(maximum,0):'—']);
   continue;
  }
  const index=chartColumn(mode,start,ipv6,i);
  const values=h.rows.map(r=>chartValue(r,mode,ipv6,i,index)).filter(Number.isFinite);
  const failures=mode==='DNS'?h.rows.filter(r=>r.dnsFailed?.[i]).length:0;
  if(!values.length&&!failures)continue;
  const last=values[values.length-1];
  const sum=values.reduce((a,b)=>a+b,0);
  const sorted=values.sort((a,b)=>a-b);
  const cells=[label,format(last),format(sorted[0]),format(sum/values.length),format(sorted[sorted.length-1])];
  if(mode!=='Temperature')for(const p of [.95,.99])cells.push(raw?format(observedPercentile(sorted,p)):'—');
  // Each high-resolution traffic point describes about one second.
  // Counter resets and sampling gaps contribute no bytes.
  if(traffic)cells.push(raw?'≈ '+byteSize(sum*125000):'—');
  if(mode==='DNS')cells.push(raw?val(failures,0):'—');
  entries.push(cells);
 }
 if(!entries.length)return cap('No measurements in this interval.');
 const detail=table(columns,entries,'stats-table');
 const caption=raw?(loss?'Longest run counts consecutive missed pings. Gaps end a run.':
  traffic?'Volume estimates include measured seconds only.':
  mode==='DNS'&&ipv6?'Failures exclude lookups with no AAAA record.':'Statistics use individual readings.'):
  loss?'Totals use recorded packet counts. Runs require individual pings.':
  'Summary of plotted values. Saved averages cannot recover individual readings.';
 return div('stats-body',detail,cap(caption));
}

function statisticsPanel(){
 const body=div('stats-detail');
 body.hidden=true;
 const caption=sp('stats-peaks');
 const opener=button('stats-open',[sp('stats-label','Statistics'),caption],()=>{
  body.hidden=!body.hidden;
  opener.setAttribute('aria-expanded',String(!body.hidden));
  paint();
 });
 opener.setAttribute('aria-expanded','false');
 const node=div('stats-box',opener,body);
 let latest=null;
 function paint(){
  if(!body.hidden&&latest)body.replaceChildren(chartStats(...latest));
 }
 function update(h,mode,ipv6,hidden,summary){
  latest=h?[h,mode,ipv6,hidden]:null;
  node.hidden=!h;
  caption.textContent=summary||'';
  paint();
 }
 return {node,update};
}
