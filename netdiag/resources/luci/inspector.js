// Selected interface. Per-second rates and slower diagnostic counters use separate sources.
const portSeries=[
 {label:'Download',color:trafficColors[0],column:1},
 {label:'Upload',color:trafficColors[1],column:2}
];

function portClock(ts) {
 return new Date(ts*1000).toTimeString().slice(0,8);
}

// A subpath per run avoids inventing readings across gaps. A zero length
// segment with round caps makes an isolated sample visible too.
function portTrace(rows,series,x,y) {
 let path='',last=null;
 for(const r of rows.values()){
  const v=r[series.column];
  if(!Number.isFinite(v))continue;
  const point=x(r[0]).toFixed(2)+' '+y(v).toFixed(2);
  path+=(last===r[0]-1?'L'+point:'M'+point+'l0 0');
  last=r[0];
 }
 return svg('path',{d:path,stroke:series.color,'stroke-width':rows.size>1200?1.25:1.7,
  'stroke-linejoin':'round','stroke-linecap':'round',fill:'none'});
}

function drawPortTraffic(plot,{at,rows},minutes,series,probe) {
 // A cold collector fills from the right. Never stretch the samples it
 // already has to fill a longer interval, or bridge a missing second.
 const start=at-minutes*60+1;
 const byTime=new Map();
 let peak=null;
 for(const r of rows){
  if(r[0]<start||r[0]>at)continue;
  byTime.set(r[0],r);
  for(const {column} of series)if(Number.isFinite(r[column]))peak=Math.max(peak,r[column]);
 }
 if(peak==null){
  const scope=trafficScope==='Both'?'traffic':trafficScope;
  plot.append(div('empty',rows.length?'No '+scope+' rates in this window.':'Waiting for traffic samples…'));
  return;
 }
 const unit=unitFor(peak),zero=unit.includes('B')?'0 B/s':'0 b/s';
 const width=Math.floor(plot.getBoundingClientRect().width)||820;
 const height=width<460?190:208,top=10,bottom=height-28,right=width-5;
 const graph=svg('svg',{viewBox:'0 0 '+width+' '+height,role:'img',
  'aria-label':trafficScope+' traffic · Last '+rangeLabel(minutes)+' · Peak '+speedLabel(peak)});
 plot.append(graph);
 // The domain is the raw maximum of the visible lines. Rounding a label
 // for display never changes the scale or adds headroom above the peak.
 const y=v=>peak?bottom-(bottom-top)*(v/peak):bottom;
 const x=t=>left+(t-start)/(at-start)*(right-left);
 const ticks=[];
 for(let i=0;i<=4;i++){
  const label=i===0?zero:peak?rateText(rate(peak*i/4,unit),unit):'';
  const tick=svg('text',{class:'axis-rate',y:bottom-(bottom-top)*i/4+4,'text-anchor':'end'},label);
  graph.append(tick);
  ticks.push(tick);
 }
 const left=12+Math.ceil(Math.max(56,...ticks.map(tick=>tick.getComputedTextLength?.()||0)));
 for(const [i,tick] of ticks.entries()){
  const yy=bottom-(bottom-top)*i/4;
  tick.setAttribute('x',left-10);
  graph.append(svg('line',{x1:left,x2:right,y1:yy,y2:yy,stroke:'var(--line)'}));
 }
 graph.append(svg('text',{x:left,y:height-6},portClock(start)),
  svg('text',{x:right,y:height-6,'text-anchor':'end'},portClock(at)));
 if(!peak)graph.append(svg('text',{x:(left+right)/2,y:(top+bottom)/2-9,'text-anchor':'middle'},'No traffic'));
 for(const line of series)graph.append(portTrace(byTime,line,x,y));
 const markers=svg('g',{}),tip=div('tip');
 tip.hidden=true;
 graph.append(markers);
 plot.append(tip);
 function hide(){
  probe.time=null;
  probe.pinned=false;
  tip.hidden=true;
  markers.replaceChildren();
 }
 function show(t){
  if(t<start||t>at){hide();return;}
  const r=byTime.get(t),xx=x(t);
  probe.time=t;
  markers.replaceChildren(svg('line',{x1:xx,x2:xx,y1:top,y2:bottom,stroke:'var(--muted)'}));
  tip.replaceChildren(cap(portClock(t)));
  if(!r)tip.append('No sample');
  else for(const {column,color,label} of series){
   const v=r[column];
   if(Number.isFinite(v))markers.append(svg('circle',{cx:xx,cy:y(v),r:4,stroke:'var(--paper)','stroke-width':1.5,fill:color}));
   tip.append(row(sp('rowx',dot(color),label),el('strong','',speedLabel(v))));
  }
  tip.hidden=false;
  const preferred=xx>width/2?xx-tip.offsetWidth-10:xx+10;
  tip.style.left=Math.max(0,Math.min(width-tip.offsetWidth,preferred))+'px';
 }
 function point(e){
  const px=e.clientX-plot.getBoundingClientRect().left;
  show(Math.round(start+(at-start)*(px-left)/(right-left)));
 }
 plot.onpointermove=e=>{if(!probe.pinned&&e.pointerType!=='touch')point(e);};
 plot.onpointerdown=e=>{
  if(probe.pinned&&e.pointerType==='mouse'){hide();return;}
  probe.pinned=true;
  point(e);
 };
 plot.onpointerleave=()=>{if(!probe.pinned)hide();};
 plot.onblur=hide;
 plot.onkeydown=e=>{
  if(e.key==='Escape')hide();
  if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){
   e.preventDefault();
   probe.pinned=true;
   const next=(probe.time??at)+(e.key==='ArrowRight'?1:-1);
   show(e.key==='Home'?start:e.key==='End'?at:Math.max(start,Math.min(at,next)));
  }
 };
 if(probe.time!=null)show(probe.time);
}

function inspector(onSelect) {
 const modes={
  Traffic:['Mb/s',2,'Download','Upload'],
  Errors:['count',4,'RX','TX'],
  Drops:['count',6,'RX','TX'],
  Faults:['count',8,'CRC Errors','Missed RX','Carrier Δ'],
  Link:['Mb/s',11,'Negotiated speed']
 };
 let selected=null,history=null,mode='Traffic',revision=0,payload=null,cursor=null,pendingAt=null,paused=false;
 // The one-second ring contains only the latest hour.
 const durations=rollingSizes.filter(n=>n<=60);
 let minutes=Number(preference('portMinutes',durations.map(String),'10'));
 const probe={time:null,pinned:false},visible=[true,true];
 const ranges=durationSelect('Recent traffic range','port-range',minutes,value=>{
   minutes=value;
   remember('portMinutes',String(value));
   clearProbe();
   paint();
 },durations);
 const heading=title(''),tabs=div('tabsx'),summary=cap(),legend=div('legend'),plot=div('plot port-plot');
 const close=button('close-inspector','Close',()=>choose(null));
 const pause=button('port-chart-refresh','Pause',toggleUpdates,true);
 pause.setAttribute('aria-label','Live port chart updates');
 const controls=div('spread inspector-controls',tabs,ranges);
 const actions=div('rowx port-history-actions',pause,close);
 const panel=div('panel inset section port-history',row(heading,actions),controls,row(legend,summary),plot);
 const feed=createTrafficFeed(()=>{if(selected&&mode==='Traffic')paint();});
 panel.hidden=true;
 plot.tabIndex=0;
 plot.setAttribute('aria-label','Interface history. Use the arrow keys to inspect readings.');
 function clearProbe(){
  probe.time=null;
  probe.pinned=false;
 }
 function clearPlot(){
  plot.onpointermove=plot.onpointerdown=plot.onpointerleave=plot.onblur=plot.onkeydown=null;
  plot.replaceChildren();
 }
 const lines=portSeries.map(({label,color},i)=>{
  const swatch=sp('series-line');
  swatch.style.background=color;
  return button('',[swatch,label],()=>{
   visible[i]=!visible[i];
   if(!visible.some(Boolean))visible[1-i]=true;
   paint();
  },true);
 });
 function paintTraffic(){
  const readings=feed.read(minutes);
  heading.replaceChildren('Recent history',sp('caption',selected+' · '+trafficScope));
  if(legend.children[0]!==lines[0])legend.replaceChildren(...lines);
  lines.forEach((line,i)=>line.setAttribute('aria-pressed',String(visible[i])));
  if(paused)summary.replaceChildren(sp('port-paused','Paused'));
  else if(readings.warning||!readings.rows.length)summary.replaceChildren(sp(readings.warning?'scope-warning':'',readings.warning||'Collecting…'));
  else summary.replaceChildren(sp('rowx',dot('var(--green)'),'Live · 1s'));
  clearPlot();
  drawPortTraffic(plot,readings,minutes,portSeries.filter((_,i)=>visible[i]),probe);
 }
 function paint(){
  if(!selected)return;
  pause.textContent=paused?'Resume':'Pause';
  pause.title=paused?'Resume port chart updates':'Pause port chart updates';
  pause.setAttribute('aria-pressed',String(!paused));
  ranges.hidden=mode!=='Traffic';
  if(mode==='Traffic'){paintTraffic();return;}
  heading.replaceChildren('Recent history',sp('caption',selected));
  if(!history){
   clearPlot();
   summary.textContent=paused?'Paused':'';
   legend.replaceChildren();
   plot.append(div('empty','Recent history unavailable for this interface.'));
   return;
  }
  const [unit,start,...names]=modes[mode];
  legend.replaceChildren(...names.map((name,i)=>sp('rowx',dot(colors[i]),name)));
  summary.textContent=(paused?'Paused · ':'')+history.slots+' min · '+(unit==='count'?'Changes per minute':chartUnit(history,start));
  cursor=draw(plot,history,selected+' '+mode,new Set(),false,null,modes[mode]);
  pendingAt=locateIncident(history,pendingAt,cursor,text=>{summary.textContent=text;});
 }
 function setMode(next){
  mode=next;
  clearProbe();
  for(const node of tabs.children)node.setAttribute('aria-pressed',String(node.textContent===mode));
  const ready=feed.watch(selected,mode==='Traffic'&&!paused);
  paint();
  return ready;
 }
 function toggleUpdates(){
  paused=!paused;
  revision++;
  const ready=feed.watch(selected,mode==='Traffic'&&!paused);
  paint();
  if(!paused)return Promise.all([ready,load()]);
 }
 for(const key of Object.keys(modes)){
  tabs.append(button('',key,()=>{
   pendingAt=null;
   return setMode(key);
  },key===mode));
 }
 async function load(){
  if(!selected||paused)return;
  const id=++revision;
  try{
   const raw=await fs.read(files.hour);
   if(id!==revision||raw===payload)return;
   const hour=JSON.parse(raw);
   if(!sameProfile(cfg,hour.profile)||hour.step!==60||hour.slots!==60||!Array.isArray(hour.ports?.[selected]))throw Error();
   const slots=hour.port_slots??hour.slots;
   const start=hour.start+(hour.slots-slots)*60;
   const rows=hour.ports[selected].map(([ts,rx,tx,...counters])=>{
    const rates=selected===cfg.wan_interface?[rx,tx]:[tx,rx];
    return [ts,1,...rates,...counters];
   });
   history={step:60,slots:Math.max(2,slots),start:slots===1?start-60:start,rows,at:hour.at};
   payload=raw;
   if(mode!=='Traffic')paint();
  }catch(err){
   if(id!==revision)return;
   payload=history=null;
   if(mode!=='Traffic')paint();
  }
 }
 async function choose(port,metric,at){
  selected=port===selected&&!metric?null:port;
  pendingAt=at??null;
  onSelect(selected);
  revision++;
  paused=false;
  panel.hidden=!selected;
  history=payload=null;
  if(!selected){clearPlot();return feed.watch(null,false);}
  visible.fill(true);
  const ready=setMode(metric||'Traffic');
  if(mode!=='Traffic')plot.replaceChildren(div('empty','Reading history…'));
  panel.scrollIntoView?.({block:'nearest'});
  await Promise.all([ready,load()]);
 }
 return {panel,choose,load,paint,get selected(){return selected;},
  get pending(){return !!selected&&pendingAt!=null;}};
}
