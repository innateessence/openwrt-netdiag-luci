// The interface filter belongs to the port charts, including the comparison.
// Connectivity probes and router sensors never inherit an interface constraint.
let selectedInterface='@all';
const chartGroups={
 Ports:['Traffic','Errors','Drops','Faults','Link'],
 Connectivity:['Latency','Jitter','Loss','DNS'],
 Router:['Temperature','Utilization']
};
const counterChart=name=>['Errors','Drops','Faults'].includes(name);
function performanceControls(tabs,selectMetric,selectInterface){
 const groups=Object.keys(chartGroups);
 const last={};
 const group=selectControl('Performance group',groups.map(key=>[key,key]),'Ports',
  key=>selectMetric(last[key]||chartGroups[key][0]));
 const device=selectControl('Performance interface',[],selectedInterface,selectInterface);
 let fingerprint='';
 function populate(hosts){
  const options=[['@all','All interfaces']];
  for(const name of cfg?.monitored_interfaces||[]){
   const label=hostLabel(hosts,name);
   options.push([name,label==='Unknown'?name:name+' · '+label]);
  }
  const key=JSON.stringify(options);
  if(key===fingerprint)return;
  fingerprint=key;
  const field=device.children[0];
  field.replaceChildren(...options.map(([value,text])=>{
   const option=el('option','',text);
   option.value=value;
   return option;
  }));
  field.value=selectedInterface;
 }
 function sync(mode,other){
  const category=groups.find(key=>chartGroups[key].includes(mode));
  last[category]=mode;
  group.children[0].value=category;
  device.hidden=![mode,other].some(name=>chartGroups.Ports.includes(name));
  device.children[0].value=selectedInterface;
  for(const b of tabs.children)b.hidden=!chartGroups[category].includes(b.textContent);
 }
 return {device,sync,populate,bar:div('metric-bar',group,tabs)};
}

function unitMenu(root,prefs,onChange){
 const trigger=el('summary','unit-trigger','Units',ico('chevron'));
 const body=el('section','unit-choices',el('h2','unit-heading','Units'));
 body.setAttribute('aria-label','Dashboard units');
 const menu=el('details','unit-menu',trigger,body);
 const fields={};
 for(const [key,label,description] of [
  ['trafficUnit','Traffic','Highest current transfer rate in the selected scope'],
  ['linkUnit','Link speed','Fastest negotiated speed of an active monitored link'],
 ]){
  const output=el('output','unit-preview');
  output.title=description;
  output.setAttribute('aria-live','polite');
  const formatControl=selectControl(label+' format',displayRateFormats,'',change);
  const scaleControl=selectControl(label+' scale',[],'',change);
  const formatField=formatControl.children[0],scaleField=scaleControl.children[0];
  let choice,scaleFormat,mbps;
  function renderPreview(){
   const text=ratePreview(mbps,choice);
   if(output.textContent!==text)output.textContent=text;
  }
  function sync(value){
   choice=value;
   const {format,scale}=splitRateChoice(value);
   if(format!==scaleFormat){
    scaleFormat=format;
    scaleField.replaceChildren(...displayRateScales(format).map(([key,label])=>{
     const option=el('option','',label);
     option.value=key;
     return option;
    }));
   }
   formatField.value=format;
   scaleField.value=scale;
   renderPreview();
  }
  function change(){
   const value=joinRateChoice(formatField.value,scaleField.value);
   if(!value||value===choice)return;
   sync(value);
   const saving=prefs.canWrite?prefs.save(key,value):null;
   onChange(key,value);
   return saving;
  }
  fields[key]={sync,refresh(){
   const current=prefs.get(key);
   if(current===choice)return;
   sync(current);
   onChange(key,current);
  },preview(value){mbps=value;renderPreview();}};
  sync(prefs.get(key));
  body.append(div('unit-row',div('unit-line',el('strong','',label),output),
   div('unit-pair',formatControl,scaleControl)));
 }
 prefs.onUnitsRefresh(()=>{for(const field of Object.values(fields))field.refresh();});
 function align(){
  if(!menu.open||root.isConnected===false){
   window.removeEventListener('resize',align);
   return;
  }
  const available=menu.getBoundingClientRect().right-root.getBoundingClientRect().left;
  const overflow=Math.max(0,body.getBoundingClientRect().width-available);
  body.style.right=overflow?-overflow+'px':'';
 }
 menu.addEventListener('toggle',()=>{
  if(menu.open){align();window.addEventListener('resize',align);}
  else window.removeEventListener('resize',align);
 });
 menu.addEventListener('keydown',e=>{
  if(menu.open&&e.key==='Escape'){
   e.preventDefault();
   menu.open=false;
   trigger.focus();
  }
 });
 const close=e=>{
  if(root.isConnected===false){
   window.removeEventListener('resize',align);
   document.removeEventListener('pointerdown',close,true);
  }
  else if(menu.open&&!menu.contains(e.target))menu.open=false;
 };
 document.addEventListener?.('pointerdown',close,true);
 return {menu,
  sync(){fields.trafficUnit.sync(trafficUnit);fields.linkUnit.sync(linkUnit);},
  preview(traffic,link){fields.trafficUnit.preview(traffic);fields.linkUnit.preview(link);},
 };
}

// Column widths track measured time, including the coarser saved intervals.
function drawCounterBars(g,h,axes,metric,indices,visible,y,palette){
 const {left,right,bottom,x,at}=axes;
 const paths=visible.map(()=>'');
 for(const row of h.rows){
  const start=Math.max(left,x(at(row[0])-0.5));
  const end=Math.min(right,x(at(row[0])-0.5+Math.max(1,(row.metricResolutions?.[metric]||h.step)/h.step)));
  const width=(end-start)/visible.length;
  for(const [lane,i] of visible.entries()){
   const value=row[indices[i]];
   if(!Number.isFinite(value)||value<=0)continue;
   const xx=Math.min(right-1,start+lane*width);
   paths[lane]+='M'+xx.toFixed(2)+' '+bottom+'V'+y(value).toFixed(2)+'h'+Math.max(1,width*0.87).toFixed(2)+'V'+bottom+'Z';
  }
 }
 for(const [lane,path] of paths.entries())if(path)
  g.append(svg('path',{class:'counter-bars',d:path,fill:palette[visible[lane]],opacity:0.86}));
}

function drawLinkSpeed(g,h,axes,y,color){
 const {left,right,x,at,bottom}=axes;
 let previous=null;
 const position=t=>Math.max(left,Math.min(right,x(at(t)-0.5)));
 for(const [from,to,speed] of h.portLinkData?.[0]||[]){
  if(to<=h.start||from>=h.start+h.step*h.slots)continue;
  const start=position(from),end=position(to);
  const yy=speed<0?bottom-5:y(speed);
  const line=previous?.to===from&&previous.speed>=0&&speed>=0?'M'+start+' '+previous.yy+'V'+yy:'M'+start+' '+yy;
  g.append(svg('path',{d:line+'H'+end,stroke:speed>0?color:speed===0?'var(--red)':'var(--amber)',
   'stroke-width':2.5,'stroke-dasharray':speed<0?'4 3':'none',fill:'none'}));
  previous={to,yy,speed};
 }
}
