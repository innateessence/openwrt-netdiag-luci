'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {createView, paths, profile} = require('./harness.js');

const file = '/tmp/netdiag-app/live.json';
const at = Math.floor(Date.now()/60000)*60-1;
const earlier = at-3*86400;
const aligned = (time, step) => Math.floor(time/step)*step;
const byClass = (root, name) => root.walk().find(node => node.className === name);
const control = (root, label) => root.walk().find(node => node.attributes['aria-label'] === label);
const seriesButton = (legend, label) => legend.children.find(node => node.textContent === label);
const key = (node, name, extra={}) => node.onkeydown({key:name,preventDefault(){},...extra});
const pointer = (plot, type, x, extra={}) => plot['onpointer'+type]({clientX:x,clientY:40,pointerId:1,...extra});
function drag(plot, from, to, extra={}) {
  pointer(plot,'down',from,extra);
  pointer(plot,'move',to,extra);
  return pointer(plot,'up',to,extra);
}

async function dashboard(extra={}, savedRates=[]) {
  const frame = {profile,generation:'a',started:at-90000,at,buffered:true,
    changes:['1','1','1','1','1'],updates:{}};
  const port = {up:true,mbps:1000,duplex:'full'};
  const status = {schema:1,profile,host:'router',ts:at,active:{},events:[],
    sample:{wan_interface:'eth0',ports:{eth0:port,eth1:port},system:{},probes:{},dns:{}},...extra};
  const files = {[paths.config]:profile,[paths.service]:{profile,state:'running',message:'',ts:at},
    [paths.status]:status,[file]:frame};
  for(const [name,step,slots] of [['hour',60,60],['day',300,288],['week',3600,168],['month',10800,240]]){
    files['/tmp/netdiag-app/charts/'+name+'.json'] = {
      profile,version:3,step,slots,at,start:aligned(at,step)-(slots-1)*step,rows:[]};
  }
  if(savedRates.length){
    frame.started=at-90;
    files['/tmp/netdiag-app/charts/hour.json'].rows=savedRates.map(([time,down,up])=>
      Object.assign(Array(42).fill(null),{0:time,1:1,2:0,3:0,16:down,17:up,
        31:0,32:0,33:0,34:0,35:0,39:0,40:Array(12).fill(0),41:Array(11).fill(1)}));
  }
  const samples = {
    1: [[at-90,71],[at-7,73],[at,79]],
    30: [[at-3600,53],[at-90,57],[at,59]],
    180: [[earlier-180,81],[earlier+180,87],[at,89]],
    900: [[earlier,91],[at,99]],
  };
  const requests=[];
  const view = createView('dashboard-native',files,{exec(args) {
    if(args[0]!=='series')return;
    const [,portion,family,stride,since]=args;
    const step=Number(stride),limit={1:3600,30:2880,180:3360,900:2880}[step];
    const end=aligned(frame.at,step);
    const start=Math.max(end-(limit-1)*step,Math.min(end,aligned(Number(since),step)-step));
    const size=portion==='Latency'?18:14;
    const data=Buffer.alloc((1+(end-start)/step)*size);
    for(const [ts,v] of samples[step]){
      const t=aligned(ts,step);
      if(t<start||t>end)continue;
      const offset=(t-start)/step*size;
      data.writeFloatLE(v,offset);
      data.writeFloatLE(v/10,offset+4);
      data.writeUInt16LE(1,offset+size-6);
    }
    requests.push(args);
    return {code:0,stdout:JSON.stringify({profile,generation:frame.generation,portion,family,step,
      at:frame.at,start,data:data.toString('base64')})};
  }});
  const root=await view.render();
  return {root,view,frame,requests};
}

test('mixed WAN traffic inspects the saved mean over its minute and preserves missing time',async()=>{
  const start=at-479;
  const {root}=await dashboard({},[[start,32,951],[start+60,21,967],[start+180,28,930]]);
  const range=control(root,'Chart range');
  range.value='15';
  await range.listeners.change();
  const plot=byClass(root,'plot'),axes=plot.chartAxes;
  const hover=time=>{
    pointer(plot,'move',axes.x(axes.at(time)));
    return byClass(plot,'tip').visibleText;
  };
  assert.match(root.visibleText,/Mixed intervals/);
  assert.match(hover(start),/951 Mb\/s/);
  for(const offset of [30,1,59])assert.match(hover(start+offset),/1m saved mean.*951 Mb\/s/);
  assert.match(hover(start+60),/967 Mb\/s/);
  assert.match(hover(start+150),/No sample/);
  assert.match(hover(start+210),/930 Mb\/s/);
  assert.match(hover(at-90),/71 Mb\/s/);
  assert.match(hover(at-40),/No sample/);
  const x=axes.x(axes.at(start+92));
  pointer(plot,'down',x,{pointerType:'touch'});
  pointer(plot,'up',x,{pointerType:'touch'});
  assert.match(hover(at),/Pinned.*967 Mb\/s/);
  key(plot,'ArrowRight');
  assert.match(byClass(plot,'tip').visibleText,/930 Mb\/s/);
});

test('mouse zoom selects finer readings, pan and previous zoom remain independent of polling',async()=>{
  const {root,view,frame,requests}=await dashboard();
  const plot=byClass(root,'plot');
  const live=control(root,'Return to live range');
  const zoomLabel=byClass(root,'caption chart-viewport');
  assert.equal(live.hidden,true);
  await drag(plot,824,841,{pointerType:'mouse'});
  assert.equal(live.hidden,false);
  assert.equal(requests.at(-1)[3],'1');
  key(plot,'End');
  assert.match(byClass(plot,'tip').visibleText,/WAN download\s+79/);
  const first=zoomLabel.textContent;
  await control(root,'Pan earlier').listeners.click();
  assert.notEqual(zoomLabel.textContent,first);
  frame.at++;
  view.calls.length=0;
  await view.tick();
  assert.ok(view.calls.some(([action,path])=>action==='read'&&path===paths.traffic));
  await control(root,'Previous zoom').listeners.click();
  assert.equal(live.hidden,true);
  await control(root,'Zoom in').listeners.click();
  assert.equal(live.hidden,false);
  await plot.ondblclick({preventDefault(){}});
  assert.equal(live.hidden,true);
});

test('a historical selection uses finer saved samples from the selected dates',async()=>{
  const {root,requests}=await dashboard();
  const range=control(root,'Chart range');
  range.value='43200';
  await range.listeners.change();
  const plot=byClass(root,'plot'),start=aligned(at,900)-2879*900;
  const x=t=>55+(t-start)/(at-start)*(841-55);
  await drag(plot,x(earlier-21600),x(earlier+21600));
  const zoom=requests.at(-1);
  assert.equal(zoom[3],'180');
  assert.ok(Number(zoom[4])<earlier);
  assert.match(root.visibleText,/87 Mb\/s/);
  key(plot,'End');
  assert.match(byClass(plot,'tip').visibleText,/No sample/);
});

test('a zoomed 1m range retains its earlier readings after the live minute rolls over',async()=>{
  const {root,view,frame}=await dashboard();
  const range=control(root,'Chart range');
  range.value='1';
  await range.listeners.change();
  const plot=byClass(root,'plot');
  await drag(plot,735,841);
  key(plot,'End');
  key(plot,'Enter');
  const pinned=byClass(plot,'tip').visibleText;
  assert.match(pinned,/WAN download\s+79/);
  frame.at+=70;
  await view.tick();
  assert.equal(byClass(plot,'tip').visibleText,pinned);
  await control(root,'Return to live range').listeners.click();
  key(plot,'End');
  assert.match(byClass(plot,'tip').visibleText,/No sample/);
});

test('a reading stays pinned across movement and refresh, and the legend can solo a series',async()=>{
  const {root,view,frame}=await dashboard();
  const plot=byClass(root,'plot'),legend=byClass(root,'legend');
  pointer(plot,'down',841);
  pointer(plot,'up',841);
  const pinned=byClass(plot,'tip').visibleText;
  assert.match(pinned,/Pinned/);
  pointer(plot,'move',810);
  plot.onpointerleave({});
  assert.equal(byClass(plot,'tip').visibleText,pinned);
  frame.at++;
  await view.tick();
  assert.equal(byClass(plot,'tip').visibleText,pinned);
  key(plot,'Escape');
  assert.equal(byClass(plot,'tip').hidden,true);
  key(plot,'Enter');
  assert.match(byClass(plot,'tip').visibleText,/Pinned/);
  const download=seriesButton(legend,'WAN download'), upload=seriesButton(legend,'WAN upload');
  download.ondblclick();
  assert.equal(download.attributes['aria-pressed'],'true');
  assert.equal(upload.attributes['aria-pressed'],'false');
  upload.onkeydown({key:'Enter',altKey:true,preventDefault(){}});
  assert.equal(download.attributes['aria-pressed'],'false');
  assert.equal(upload.attributes['aria-pressed'],'true');
  upload.ondblclick();
  assert.equal(download.attributes['aria-pressed'],'true');
});

test('annotations expose incident, timestamped speed test and bounded missing data details',async()=>{
  const active={wan_v4:{since:at-50,message:'WAN target unavailable',wan_interface:'eth0'}};
  const events=[
    {key:'latency',since:at-160,ts:at-160,action:'open',message:'Latency elevated'},
    {key:'latency',since:at-160,ts:at-70,action:'recovered',message:'Latency elevated'},
    {key:'dns',ts:at-90,action:'recovered',message:'DNS timeout'},
  ];
  const latest_speedtest={ts:at-60,local_time:'untrusted wall clock',ok:true,download_mbps:400,upload_mbps:100};
  const {root}=await dashboard({active,events,latest_speedtest,boot_at:at-55});
  const plot=byClass(root,'plot');
  const incident=plot.walk().find(n=>n.attributes['aria-label']?.startsWith('Latency elevated'));
  assert.match(incident.attributes['aria-label'],/Opened.*Recovered/);
  incident.onfocus();
  assert.match(byClass(plot,'chart-marker-detail').visibleText,/Recovered/);
  const recovery=plot.walk().find(n=>n.attributes['aria-label']?.startsWith('DNS timeout'));
  assert.match(recovery.attributes['aria-label'],/· Recovered/);
  assert.doesNotMatch(recovery.attributes['aria-label'],/Opened/);
  assert.ok(plot.walk().some(n=>n.attributes['aria-label']?.startsWith('WAN target unavailable')&&
    n.attributes['aria-label'].includes('Active')));
  const speed=byClass(plot,'chart-marker speed');
  assert.match(speed.attributes['aria-label'],/400 Mb\/s/);
  assert.match(byClass(plot,'chart-marker boot').attributes['aria-label'],/Router started/);
  speed.listeners.click();
  assert.match(byClass(plot,'chart-marker-detail').visibleText,/Speed test/);
  assert.ok(byClass(plot,'chart-marker gap'));
  const overlays=control(root,'Show chart events');
  overlays.listeners.click();
  assert.equal(overlays.attributes['aria-pressed'],'false');
  assert.equal(byClass(plot,'chart-annotations'),undefined);
  const old=await dashboard({latest_speedtest:{...latest_speedtest,ts:undefined}});
  assert.equal(byClass(byClass(old.root,'plot'),'chart-marker speed'),undefined);
});

test('wheel ownership follows the first event, including drift, zoom gestures and chart edges',async()=>{
  const {readFileSync}=require('node:fs');
  const {join}=require('node:path');
  const source=readFileSync(join(__dirname,'../../netdiag/resources/luci/chart-interaction.js'),'utf8');
  const root={}, plot={
    chartAxes:{left:80,right:840,top:12,bottom:180},
    getBoundingClientRect:()=>({left:10,top:20}),
    contains:target=>target===plot
  };
  const {chartWheel}=new Function('document','window',source+'\nreturn {chartWheel};')({},{});
  let position=0;
  const wheel=chartWheel(root,[plot],d=>d<0||position<0,()=>600,amount=>position=Math.min(0,position+amount));
  function send(time,target,x,y,extra={}){
    let captured=false;
    wheel({timeStamp:time,target,clientX:300,clientY:80,deltaX:x,deltaY:y,deltaMode:0,
      cancelable:true,preventDefault(){captured=true;},...extra});
    return captured;
  }
  assert.equal(send(10,root,0,-100),false);
  assert.equal(send(110,plot,0,-100),false);
  assert.equal(send(300,plot,-120,0),false);
  assert.equal(position,0);
  assert.equal(send(650,plot,0,100),false);
  assert.equal(send(690,plot,0,-100),false);
  assert.equal(send(1100,plot,0,-100,{clientX:25}),false);
  assert.equal(send(1180,plot,0,-100),false);
  assert.equal(send(1500,plot,0,-100,{ctrlKey:true}),false);
  assert.equal(send(2000,plot,-76,8),true);
  assert.equal(position,-60);
  assert.equal(send(2090,root,-38,90),true);
  assert.equal(position,-90);
  assert.equal(send(2160,plot,120,0),true);
  assert.equal(position,0);
  assert.equal(send(2210,plot,10,0),true);
  assert.equal(send(2600,plot,0,-76),true);
  assert.equal(position,-33);
});

test('touch pans an unzoomed window, horizontal drag forward follows live again',async()=>{
  const {root,requests}=await dashboard();
  const plot=byClass(root,'plot'), live=control(root,'Return to live range');
  await drag(plot,220,460,{pointerType:'touch'});
  assert.equal(live.hidden,false);
  assert.equal(control(root,'Previous zoom').hidden,true);
  assert.equal(control(root,'Chart range').value,'1440');
  assert.ok(requests.some(args=>args[3]==='180'));
  const first=byClass(root,'caption chart-viewport').textContent;
  await drag(plot,220,420,{pointerType:'touch'});
  assert.notEqual(byClass(root,'caption chart-viewport').textContent,first);
  assert.equal(requests.filter(args=>args[3]==='180').length,1);
  await drag(plot,800,130,{pointerType:'touch'});
  assert.equal(live.hidden,true);
});
