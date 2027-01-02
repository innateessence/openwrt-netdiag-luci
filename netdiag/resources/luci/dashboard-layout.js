const layoutPreference='dashboardLayout';

function dashboardLayout(sections){
 const defaults=sections.map(([id])=>id);
 let saved;
 try{saved=JSON.parse(window.localStorage.getItem('netdiag.'+layoutPreference));}catch(err){}
 // In older layouts the probe table and WAN reliability were separate.
 // Keep their first position. Hide the merged section only if both were hidden.
 if(defaults.includes('connectivity')&&saved&&typeof saved==='object'){
  const old=['reachability','reliability'];
  if(Array.isArray(saved.order))saved.order=saved.order.map(id=>old.includes(id)?'connectivity':id);
  for(const key of ['hidden','collapsed']){
   const values=saved[key];
   if(Array.isArray(values)&&old.every(id=>values.includes(id)))values.push('connectivity');
  }
 }
 const listed=value=>Array.isArray(value)?value.filter(id=>defaults.includes(id)):[];
 let order=[...new Set([...listed(saved?.order),...defaults])];
 const hidden=new Set(listed(saved?.hidden)),collapsed=new Set(listed(saved?.collapsed));
 let editing=false,dragged=null,dropTarget=null;
 const revealed=new Set(),byId=new Map();
 const node=div('dashboard-layout');
 node.id='nd-dashboard-layout';
 const status=sp('layout-status');
 status.setAttribute('role','status');
 const customize=button('layout-customize','Customize',()=>edit(!editing));
 customize.setAttribute('aria-controls',node.id);
 const reset=button('layout-reset','Restore defaults',()=>{
  order=[...defaults];
  hidden.clear();collapsed.clear();revealed.clear();
  display();persist();
  announce('Default dashboard layout restored.');
 });
 const actions=div('rowx layout-actions',reset,customize,status);
 function announce(message){status.textContent=message;}
 function persist(){
  remember(layoutPreference,JSON.stringify({order,hidden:[...hidden],collapsed:[...collapsed]}));
 }
 function edit(next){
  editing=next;
  revealed.clear();
  if(!next)finishDrag();
  display();
 }
 function reorder(id,index,focus){
  const at=order.indexOf(id);
  if(index<0||index>=order.length||at===index)return;
  order.splice(at,1);
  order.splice(index,0,id);
  display(focus);
  persist();
  announce(byId.get(id).label+' moved to position '+(index+1)+' of '+order.length+'.');
 }
 function changed(set,id){
  if(!set.delete(id))set.add(id);
  revealed.delete(id);
  display();
  persist();
 }
 function reveal(id){
  if(!hidden.has(id)&&!collapsed.has(id))return;
  revealed.add(id);
  display();
 }
 function finishDrag(){
  if(dropTarget)delete dropTarget.dataset.drop;
  if(dragged)delete byId.get(dragged).section.dataset.dragging;
  dragged=dropTarget=null;
 }
 function dragPlacement(event,element){
  const rect=element.getBoundingClientRect();
  return event.clientY<rect.top+rect.height/2?'before':'after';
 }
 function display(focus){
  customize.textContent=editing?'Done':'Customize';
  customize.setAttribute('aria-label',editing?'Done customizing dashboard':'Customize dashboard');
  customize.setAttribute('aria-expanded',String(editing));
  reset.hidden=!editing;
  for(const [index,id] of order.entries()){
   const current=byId.get(id);
   const isHidden=hidden.has(id),isCollapsed=collapsed.has(id),override=revealed.has(id);
   current.section.hidden=!editing&&(!current.available||isHidden&&!override);
   current.body.hidden=editing||isCollapsed&&!override;
   current.toolbar.hidden=!editing;
   current.heading.hidden=editing||!isCollapsed||override;
   current.close.hidden=editing||!override;
   current.heading.setAttribute('aria-expanded','false');
   current.collapse.textContent=isCollapsed?'Expand':'Collapse';
   current.collapse.setAttribute('aria-label',(isCollapsed?'Expand ':'Collapse ')+current.label);
   current.hide.textContent=isHidden?'Show':'Hide';
   current.hide.setAttribute('aria-label',(isHidden?'Show ':'Hide ')+current.label);
   current.up.disabled=index===0;
   current.down.disabled=index===order.length-1;
  }
  if(!order.every((id,index)=>node.children[index]===byId.get(id).section)){
   node.replaceChildren(...order.map(id=>byId.get(id).section));
   if(focus){
    const {up,down}=byId.get(focus.id);
    const intended=focus.direction<0?up:down;
    (intended.disabled?(focus.direction<0?down:up):intended).focus?.({preventScroll:true});
   }
  }
 }
 sections.forEach(([id,label,...content])=>{
  const body=div('layout-body',...content);
  body.id='nd-layout-'+id;
  const heading=button('layout-disclosure',[label,ico('chevron')],()=>{
   changed(collapsed,id);
   const first=body.querySelector?.('button:not([disabled]),select:not([disabled]),a[href],[tabindex="0"]');
   if(first)first.focus();
   else{body.tabIndex=-1;body.focus?.();}
  });
  heading.setAttribute('aria-controls',body.id);
  const close=button('layout-close','Close '+label,()=>{
   revealed.delete(id);
   display();
   if(hidden.has(id))customize.focus?.();
   else heading.focus?.();
  });
  const move=(direction,text)=>{
   const control=button('layout-move',text,()=>reorder(id,order.indexOf(id)+direction,{id,direction}));
   const name='Move '+label+(direction<0?' up':' down');
   control.setAttribute('aria-label',name);
   control.title=name;
   return control;
  };
  const up=move(-1,'↑'),down=move(1,'↓');
  const collapse=button('layout-collapse','Collapse',()=>changed(collapsed,id));
  const hide=button('layout-visibility','Hide',()=>changed(hidden,id));
  const grip=sp('layout-grip');
  grip.draggable=true;
  grip.setAttribute('aria-hidden','true');
  grip.title='Drag '+label+' to reorder';
  const toolbar=div('spread layout-toolbar',div('rowx layout-title',grip,el('strong','',label)),
   div('rowx layout-tools',div('rowx layout-moves',up,down),collapse,hide));
  const section=el('section','layout-section',toolbar,heading,close,body);
  section.setAttribute('data-section',id);
  section.setAttribute('aria-label',label);
  byId.set(id,{label,section,body,toolbar,heading,close,collapse,hide,up,down,available:true});
  grip.addEventListener('dragstart',event=>{
   if(!editing)return;
   dragged=id;
   section.dataset.dragging='true';
   event.dataTransfer.effectAllowed='move';
   event.dataTransfer.setData('text/plain',id);
  });
  grip.addEventListener('dragend',finishDrag);
  section.addEventListener('dragover',event=>{
   if(!dragged||dragged===id)return;
   event.preventDefault();
   if(dropTarget&&dropTarget!==section)delete dropTarget.dataset.drop;
   dropTarget=section;
   section.dataset.drop=dragPlacement(event,section);
   event.dataTransfer.dropEffect='move';
  });
  section.addEventListener('dragleave',event=>{
   if(section===dropTarget&&!section.contains(event.relatedTarget)){
    delete section.dataset.drop;
    dropTarget=null;
   }
  });
  section.addEventListener('drop',event=>{
   if(!dragged||dragged===id)return;
   event.preventDefault();
   let index=order.indexOf(id)+(dragPlacement(event,section)==='after'?1:0);
   if(order.indexOf(dragged)<index)index--;
   const moved=dragged;
   finishDrag();
   reorder(moved,index);
  });
 });
 function available(values){
  let changed=false;
  for(const [id,visible] of Object.entries(values)){
   const section=byId.get(id);
   if(section&&section.available!==!!visible){section.available=!!visible;changed=true;}
  }
  if(changed)display();
 }
 display();
 return {node,actions,available,reveal};
}
