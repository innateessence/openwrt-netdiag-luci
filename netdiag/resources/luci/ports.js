const portHeadings=['Interface','Hostname','Link','Download','Upload','CRC\nErrors','Missed\nRX','Errors\nRX / TX','Drops\nRX / TX','Carrier\nΔ'];
const portColumns=['Interface','Hostname','Link','Download','Upload','CRC Errors','Missed RX','Errors','Drops','Carrier Δ'];
const portMinWidths=[98,72,69,80,80,48,50,56,56,57];
const portMaxWidth=560;
const pairOptions=[['both','RX + TX'],['rx','RX only'],['tx','TX only']];
const collate=new Intl.Collator('en',{numeric:true,sensitivity:'base'});

function readPortPreferences(){
 function stored(key,valid){
  try{
   const list=JSON.parse(window.localStorage.getItem('netdiag.'+key));
   return Array.isArray(list)?list.filter(valid):[];
  }catch(err){return [];}
 }
 const field=portColumns.indexOf(preference('sortBy',portColumns,''));
 const hidden=new Set(stored('hiddenPortColumns',label=>portColumns.indexOf(label)>0));
 const widths=new Map(stored('portColumnWidths',pair=>Array.isArray(pair)&&pair.length===2&&
  portColumns.includes(pair[0])&&Number.isInteger(pair[1])&&
  pair[1]>=portMinWidths[portColumns.indexOf(pair[0])]&&pair[1]<=portMaxWidth));
 return {
  field:hidden.has(portColumns[field])?-1:field,
  ascending:preference('sortDirection',['asc','desc'],field<2?'asc':'desc')==='asc',
  pair:preference('sortPair',pairOptions.map(([value])=>value),'both'),
  pinned:new Set(stored('pinnedPorts',name=>typeof name==='string'&&/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$/.test(name))),
  hidden,widths
 };
}

function portColumnOptions(tableNode,columns,state,onVisibility){
 const table=tableNode.children[0];
 const summary=el('summary','','Columns');
 const label=sp('caption','Visible columns');
 const toggles=portColumns.slice(1).map(name=>{
  const input=el('input','');
  input.type='checkbox';
  input.checked=!state.hidden.has(name);
  input.addEventListener('change',()=>{
   if(input.checked)state.hidden.delete(name);
   else state.hidden.add(name);
   remember('hiddenPortColumns',JSON.stringify([...state.hidden]));
   onVisibility();
   layout();
  });
  return el('label','port-column-choice',input,name);
 });
 const reset=button('reset-widths','Reset widths',()=>{
  state.widths.clear();
  saveWidths();
  layout();
 });
 const options=el('details','port-column-options',summary,div('port-column-menu',
  label,div('port-column-choices',toggles),reset));
 options.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&options.open){options.open=false;summary.focus();}
 });
 function saveWidths(){remember('portColumnWidths',JSON.stringify([...state.widths]));}
 function bounded(i,width){return Math.round(Math.min(portMaxWidth,Math.max(portMinWidths[i],width)));}
 function widthOf(i){
  return state.widths.get(portColumns[i])||bounded(i,columns[i].getBoundingClientRect().width);
 }
 const handles=columns.map((th,i)=>{
  const name=portColumns[i],handle=sp('column-resize');
  let drag=null;
  handle.tabIndex=0;
  handle.title='Resize '+name;
  handle.setAttribute('role','separator');
  handle.setAttribute('aria-orientation','vertical');
  handle.setAttribute('aria-label','Resize '+name);
  handle.setAttribute('aria-valuemin',portMinWidths[i]);
  handle.setAttribute('aria-valuemax',portMaxWidth);
  function resize(width){
   state.widths.set(name,bounded(i,width));
   layout();
  }
  handle.addEventListener('keydown',event=>{
   const step=event.shiftKey?24:8, width=widthOf(i);
   const keys={ArrowLeft:width-step,ArrowRight:width+step,Home:portMinWidths[i],End:portMaxWidth};
   if(!Object.hasOwn(keys,event.key))return;
   event.preventDefault();
   resize(keys[event.key]);
   saveWidths();
  });
  handle.addEventListener('focus',()=>announceWidth(handle,widthOf(i)));
  handle.addEventListener('pointerdown',event=>{
   if(event.button!==0||drag)return;
   event.preventDefault();
   handle.setPointerCapture(event.pointerId);
   drag={id:event.pointerId,x:event.clientX,width:widthOf(i),saved:state.widths.get(name)};
   handle.dataset.dragging='true';
  });
  handle.addEventListener('pointermove',event=>{
   if(event.pointerId!==drag?.id||event.clientX===drag.x&&!state.widths.has(name))return;
   resize(drag.width+event.clientX-drag.x);
  });
  function finishDrag(event){
   if(event.pointerId!==drag?.id)return;
   if(event.type==='pointercancel'){
    if(drag.saved===undefined)state.widths.delete(name);
    else state.widths.set(name,drag.saved);
    layout();
   }else if(drag.saved!==state.widths.get(name))saveWidths();
   drag=null;
   delete handle.dataset.dragging;
  }
  handle.addEventListener('pointerup',finishDrag);
  handle.addEventListener('pointercancel',finishDrag);
  handle.addEventListener('lostpointercapture',finishDrag);
  handle.addEventListener('dblclick',()=>{
   state.widths.delete(name);
   saveWidths();
   layout();
  });
  th.append(handle);
  return handle;
 });
 function announceWidth(handle,width){
  handle.setAttribute('aria-valuenow',width);
  handle.setAttribute('aria-valuetext',width+' pixels');
 }
 function syncWidths(){
  for(const [i,handle] of handles.entries())announceWidth(handle,widthOf(i));
 }
 function layout(){
  let total=0,custom=0,visible=0;
  for(const [i,th] of columns.entries()){
   const name=portColumns[i],width=state.widths.get(name);
   th.style.width=width?width+'px':'';
   if(state.hidden.has(name))continue;
   total+=width||portMinWidths[i];
   custom+=Number(!!width);
   visible++;
  }
  table.style.minWidth=custom?total+'px':'';
  table.style.width=custom===visible?total+'px':'';
  reset.disabled=!state.widths.size;
  syncWidths();
 }
 layout();
 if(window.ResizeObserver)new ResizeObserver(syncWidths).observe(table);
 return options;
}

function sortControls(tableNode,cells,state){
 const [head,body]=tableNode.children[0].children;
 const columns=Array.from(head.children[0].children);
 const entries=[...cells.values()];
 let hovered=false,focused=false,touchUntil=0,ordering=false;
 for(const [i,entry] of entries.entries())entry.row=body.children[i];
 const headers=columns.map((th,i)=>{
  const label=portHeadings[i].split('\n').map((part,index)=>sp(index?'sub':'sort-title',part));
  const sort=button('column-sort',label,()=>choose(i));
  sort.setAttribute('aria-label','Sort by '+portColumns[i]);
  th.replaceChildren(sort);
  return sort;
 });
 const mobileField=selectControl('Sort interfaces by',[['-1','Default'],...portColumns.map((name,i)=>[String(i),name])],
  String(state.field),value=>choose(Number(value)));
 const direction=button('direction','',()=>choose(state.field));
 direction.setAttribute('aria-label','Reverse sort direction');
 const reset=button('reset','Reset order',()=>choose(-1));
 const mobileReset=button('reset','Reset',()=>choose(-1));
 const mobile=div('rowx sort-mobile',sp('caption','Sort by'),mobileField,direction,mobileReset);
 const selector=selectControl('Counter used for sorting',pairOptions,state.pair,value=>{
  state.pair=value;
  sync();
 });
 const pairLabel=sp('');
 const subset=div('rowx subset',pairLabel,selector);
 const info=sp('caption sort-info');
 info.setAttribute('aria-live','polite');
 const footer=div('spread sort-footer',subset,info,reset);
 function value(cell){
  const v=cell.values[state.field];
  if(!Array.isArray(v))return v;
  if(state.pair==='rx')return v[0];
  if(state.pair==='tx')return v[1];
  return v.every(Number.isFinite)?v[0]+v[1]:null;
 }
 function compare(a,b){
  const x=value(a),y=value(b);
  if((x==null)!==(y==null))return x==null?1:-1;
  const diff=x==null?0:typeof x==='string'?collate.compare(x,y):x-y;
  return diff?(state.ascending?diff:-diff):collate.compare(a.values[0],b.values[0]);
 }
 function applyOrder(force=false){
  if(ordering||!force&&(hovered||focused||Date.now()<touchUntil))return;
  const pinned=[];
  for(const name of state.pinned)if(cells.has(name))pinned.push(cells.get(name));
  const rest=entries.filter(cell=>!state.pinned.has(cell.values[0]));
  if(state.field>=0)rest.sort(compare);
  const order=[...pinned,...rest];
  if(order.every((cell,i)=>cell.row===body.children[i]))return;
  const active=document.activeElement;
  const refocus=active&&body.contains(active);
  ordering=true;
  body.replaceChildren(...order.map(cell=>cell.row));
  if(refocus)active.focus({preventScroll:true});
  ordering=false;
 }
 // Keep row targets steady for selection, clicking, and keyboard navigation.
 // Measurement updates still run while automatic moves are deferred.
 body.addEventListener('pointerenter',event=>{if(event.pointerType!=='touch')hovered=true;});
 body.addEventListener('pointerleave',event=>{
  if(event.pointerType!=='touch'){hovered=false;applyOrder();}
 });
 body.addEventListener('focusin',()=>{focused=true;});
 body.addEventListener('focusout',event=>{
  if(!event.relatedTarget||!body.contains(event.relatedTarget)){focused=false;applyOrder();}
 });
 body.addEventListener('pointerdown',event=>{if(event.pointerType==='touch')touchUntil=Infinity;});
 function finishTouch(event){if(event.pointerType==='touch')touchUntil=Date.now()+400;}
 body.addEventListener('pointerup',finishTouch);
 body.addEventListener('pointercancel',finishTouch);
 function choose(index){
  if(index!==state.field)state.pair='both';
  state.ascending=index===state.field?!state.ascending:index<2;
  state.field=index;
  sync();
 }
 function sync(initial=false){
  const {field,ascending,pair}=state;
  const enabled=field>=0,paired=field===7||field===8;
  const text=field<2?(ascending?'A–Z':'Z–A'):(ascending?'Low to high':'High to low');
  for(const [i,th] of columns.entries()){
   th.setAttribute('aria-sort',i!==field?'none':ascending?'ascending':'descending');
   headers[i].title=portColumns[i]+(i===field?' · '+text+' · Reverse order':' · Sort');
   for(const entry of entries)entry.row.children[i].className=i===field?'chosen':'';
  }
  direction.textContent=ascending?'↑':'↓';
  direction.disabled=reset.disabled=mobileReset.disabled=!enabled;
  mobileField.children[0].value=String(field);
  selector.children[0].value=pair;
  subset.hidden=!paired;
  pairLabel.textContent=portColumns[field]||'';
  footer.hidden=!enabled;
  info.textContent=enabled?portColumns[field]+' · '+text:'Configured order';
  if(!initial){
   remember('sortBy',portColumns[field]||'');
   remember('sortDirection',ascending?'asc':'desc');
   remember('sortPair',pair);
  }
  applyOrder(true);
 }
 function visibility(){
  for(const [i,th] of columns.entries()){
   const hidden=state.hidden.has(portColumns[i]);
   th.hidden=hidden;
   mobileField.children[0].children[i+1].hidden=hidden;
   mobileField.children[0].children[i+1].disabled=hidden;
   for(const {row} of entries)row.children[i].hidden=hidden;
  }
  tableNode.className='tblwrap port-table'+(state.hidden.size?' filtered-columns':'');
  if(state.hidden.has(portColumns[state.field]))choose(-1);
 }
 const options=portColumnOptions(tableNode,columns,state,visibility);
 const pinPath='M16 4l4 4-3 2-1 4 1 3-5-1-5-5-1-5 3 1 4-1zM10 14l-6 6';
 for(const [name,entry] of cells){
  const symbol=svg('svg',{class:'iconx',viewBox:'0 0 24 24','aria-hidden':'true'});
  symbol.append(svg('path',{d:pinPath}));
  const pin=button('pin-port',symbol,()=>{
   if(!state.pinned.delete(name))state.pinned.add(name);
   markPin();
   remember('pinnedPorts',JSON.stringify([...state.pinned]));
   applyOrder(true);
  });
  pin.setAttribute('aria-label','Pin '+name);
  function markPin(){
   const pinned=state.pinned.has(name);
   pin.setAttribute('aria-pressed',String(pinned));
   pin.title=(pinned?'Unpin ':'Pin ')+name;
  }
  markPin();
  entry.identity.append(pin);
 }
 visibility();
 sync(true);
 return {mobile,footer,options,applyOrder};
}

function portList(refreshControl,openHistory,selectedPort,sortState,preview){
 const cells=new Map(),cadence=sp('caption'),warning=sp('scope-warning');
 let lastLive,ports={},lastSample=null,minute=null;
 const rows=cfg.monitored_interfaces.map(name=>{
  const wan=name===cfg.wan_interface;
  const role=wan?'WAN':name===cfg.lan_uplink?'LAN uplink':'';
  const signal=dot();
  const parts=[signal,el('strong','',name)];
  const buttonName=native?button('portname',parts,()=>openHistory(name)):sp('portname',parts);
  if(native){
   buttonName.setAttribute('aria-label','View history for '+name);
   buttonName.setAttribute('aria-pressed',String(name===selectedPort));
  }
  if(role)buttonName.append(sp('portrole',role));
  const identity=sp('port-identity',buttonName),host=div('porthost'),link=sp('');
  const download=sp('flow download'),upload=sp('flow upload');
  const counters=portColumns.slice(5).map(()=>sp('port-count'));
  cells.set(name,{download,upload,wan,role,signal,buttonName,identity,host,link,counters,values:[name]});
  return [identity,host,link,download,upload,...counters];
 });
 function count(n,fresh){
  const label=sp(n>0?'counter-warning'+(fresh?' counter-new':''):'faded',val(n,0));
  if(n>=100000){
   label.title=label.textContent;
   label.textContent=n.toLocaleString('en-US',{notation:'compact',maximumFractionDigits:1});
  }
  return label;
 }
 function showRate(node,mbps,dir,capacity){
  node.className='flow '+(dir==='down'?'download':'upload')+(mbps===0?' faded':'');
  node.title='';
  if(!Number.isFinite(mbps)){node.textContent='—';return;}
  const value=rate(mbps),label=rateText(value);
  const number=sp('flow-rate',label);
  // Compact the visual display of forced units in narrow columns.
  if(label.length>7){
   number.dataset.compact=value.toExponential(2).replace('e+','e');
   node.title=speedLabel(mbps);
  }
  node.replaceChildren(ico(dir),number,sp('flow-unit',' '+unitFor(mbps)));
  if(capacity>0){
   const percent=100*mbps/capacity;
   const bar=sp('usage-bar',sp(''));
   bar.children[0].style.width=Math.min(100,Math.max(0,percent))+'%';
   const usage=sp('usage',bar,pct(percent));
   usage.title='Of '+speedLabel(capacity)+' configured '+(dir==='down'?'download':'upload')+' capacity';
   node.append(usage);
  }
 }
 function updateRates(live){
  lastLive=live;
  const split=native&&trafficScope!=='Both';
  let fallback=false,peak=null,fastest=null;
  for(const [name,cell] of cells){
   const usage=live?.rates.get(name);
   function reading(key){
    if(usage?.[key]!==undefined)return usage[key];
    // Use only a compatible saved source if a live direction is missing.
    const value=split?scopedMinuteRate(minute,name,key==='rx_mbps'?0:1):ports[name]?.[key];
    if(Number.isFinite(value))fallback=true;
    return value;
   }
   // A frame delivered to a LAN client is transmitted by the router.
   cell.values[3]=reading(cell.wan?'rx_mbps':'tx_mbps');
   cell.values[4]=reading(cell.wan?'tx_mbps':'rx_mbps');
   const link=cell.values[2];
   if(link>0&&Number.isFinite(link))fastest=Math.max(fastest??0,link);
   for(const rate of [cell.values[3],cell.values[4]])
    if(Number.isFinite(rate))peak=Math.max(peak??0,rate);
   const wanCapacity=cell.wan&&(!native||trafficScope!=='LAN');
   showRate(cell.download,cell.values[3],'down',wanCapacity&&cfg.wan_download_mbps);
   showRate(cell.upload,cell.values[4],'up',wanCapacity&&cfg.wan_upload_mbps);
  }
  preview(peak,fastest);
  sorting.applyOrder();
  cadence.textContent=live?.paused?'Rates paused':fallback?'Using the previous sample for missing rates.':
   !live&&native?'Waiting for live rates':'';
  cadence.hidden=!cadence.textContent;
  warning.textContent=split&&live?.warning||'';
  warning.hidden=!warning.textContent;
 }
 function update(readings,hosts,live,sample,observation){
  minute=observation;
  ports=readings;
  const changed=sample!==lastSample,fresh=lastSample!=null&&sample>lastSample;
  for(const [name,cell] of cells){
   const p=ports[name],d=p?.delta||{};
   const expected=cell.wan?cfg.wan_expected_mbps:cfg.lan_expected_mbps;
   const warn=cell.role&&linkCondition(p,expected).problem;
   const host=hostLabel(hosts,name);
   cell.host.textContent=host;
   cell.values[1]=host==='Unknown'&&!Object.hasOwn(cfg.port_names||{},name)?null:host;
   cell.values[2]=!p?null:p.up?p.mbps:0;
   cell.signal.style.background=warn?'var(--amber)':p?.up?'var(--green)':'var(--line)';
   cell.link.className=warn?'bad':!p?.up?'faded':'';
   cell.link.textContent=!p?'Unavailable':!p.up?'Down':linkLabel(p.mbps);
   if(!changed)continue;
   const counts=[d.rx_crc_errors,d.rx_missed_errors,[d.rx_errors,d.tx_errors],[d.rx_dropped,d.tx_dropped],d.carrier_changes];
   for(const [i,value] of counts.entries()){
    cell.values[5+i]=value;
    const label=Array.isArray(value)?sp('counter-pair'+(value.some(n=>n>99)?' stacked':''),
     count(value[0],fresh),' / ',count(value[1],fresh)):count(value,fresh);
    cell.counters[i].replaceChildren(label);
   }
  }
  lastSample=sample;
  updateRates(live);
 }
 function markPort(selected){
  if(native)for(const [name,cell] of cells)cell.buttonName.setAttribute('aria-pressed',String(name===selected));
 }
 const data=table(portHeadings,rows,'port-table');
 const sorting=sortControls(data,cells,sortState);
 if(native)for(const [port,cell] of cells){
  const metrics=['Traffic','Traffic','Link','Traffic','Traffic','Faults','Faults','Errors','Drops','Faults'];
  for(const [index,td] of Array.from(cell.row.children).entries()){
   if(!index)continue;
   const metric=metrics[index];
   td.title='View '+port+' · '+metric;
   if(index===3||index===4)td.title+=' · 1 s samples · Download = WAN RX / LAN TX · Upload = WAN TX / LAN RX';
   else if(index>=5)td.title+=' · Change since previous sample';
   td.addEventListener('click',()=>{
    if(!window.getSelection?.()?.toString())openHistory(port,metric);
   });
  }
 }
 const controls=div('rowx port-panel-controls',refreshControl,sorting.options);
 const node=panel('Monitored interfaces',controls,
  div('port-list',sorting.mobile,data,sorting.footer),
  div('spread port-note',cadence,warning));
 return {node,update,updateRates,markPort,get live(){return lastLive;}};
}
