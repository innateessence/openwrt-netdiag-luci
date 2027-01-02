'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {createView, paths, profile} = require('./harness.js');

const ts = Math.floor(Date.now() / 1000);
const displayFile = '/etc/netdiag/display.json';
const liveFile = '/tmp/netdiag-app/live.json';
const ranges = ['1m','5m','10m','15m','30m','1h','6h','12h','24h','3d','7d','30d'];

function record(args,at,rows,generation='a') {
  const [,metric,port,scope,window] = args;
  const seconds=Number(window);
  const step=seconds<=3600&&metric==='Traffic'?1:seconds<=86400?30:seconds<=604800?180:900;
  const lanes=Array.isArray(rows)?[{name:port,rows}]:Object.entries(rows).map(([name,rows])=>({name,rows}));
  return {code:0,stdout:JSON.stringify({at,metric,port,scope,profile,generation,step,
    start:at-seconds,lanes})};
}

async function setup(series = () => [], preferences={}) {
  const snapshot = {at:ts, ts, seconds:1, profile, generation:'a',
    ports:{eth0:{rates:[24,12,24,12]},eth1:{rates:[12,40,4,10]}}};
  const frame = {profile, at:ts, started:ts-3600, generation:'performance', changes:['1','1','1','1','1'],
    buffered:true, updates:{}};
  const sample = {wan_interface:'eth0',system:{},ports:{
    eth0:{rx_mbps:42,tx_mbps:11},eth1:{rx_mbps:43,tx_mbps:10}
  }};
  const display = {performanceMinutes:10,...preferences};
  const files = {
    [paths.config]:profile, [paths.service]:{profile,ts,state:'running',message:''},
    [paths.status]:{schema:1,host:'router',ts,active:{},events:[],sample,profile},
    [paths.traffic]:snapshot, [liveFile]:frame, [displayFile]:display,
  };
  const exec = async args=>{
    if(args[0]==='port-series')return record(args,frame.at,await series(args,frame.at),snapshot.generation);
    if(args[0]==='preferences'){
      Object.assign(display,JSON.parse(args[1]).changes);
      return {code:0,stdout:JSON.stringify(display)};
    }
    return {code:1};
  };
  const view = createView('dashboard-native',files,{exec, storage:{getItem:key=>key==='netdiag.trafficScope'?'Both':null}});
  const root = await view.render();
  const field = label=>root.walk().find(n=>n.tagName==='select'&&n.attributes['aria-label']===label);
  const button = label=>root.walk().find(n=>n.tagName==='button'&&n.attributes['aria-label']===label);
  const inClass = (name,text)=>root.walk().find(n=>n.className===name)
    .walk().find(n=>n.tagName==='button'&&n.textContent===text).listeners.click();
  const plot=()=>root.walk().find(n=>n.attributes['aria-label']==='Historical chart');
  const panel=node=>node.walk().filter(n=>n.attributes.class==='axis-rate').map(n=>n.textContent);
  const ui = {
    view,root,field,snapshot,plot,button,
    choose:port=>button('View history for '+port).listeners.click(),
    scope:s=>inClass('segments port-scope',s),
    range:n=>ui.set('Chart range',String(n)),
    tab:name=>inClass('tabsx',name),
    legend:name=>inClass('legend',name),
    timer:seconds=>[...view.timers].find(([,s])=>s===seconds)[0](),
    ticks:()=>panel(plot()),
    rates:()=>root.walk().filter(n=>n.className==='flow-rate').map(n=>n.textContent),
    advance: seconds=>{frame.at=snapshot.ts=snapshot.at=ts+seconds;},
    requests:()=>view.calls.filter(([name,,args])=>name==='exec'&&args[0]==='port-series').map(call=>call[2]),
    set:(label,value)=>{
      const select=field(label);
      select.value=value;
      return select.listeners.change();
    },
  };
  return ui;
}

test('traffic scope updates per-port directions and chart while table cadence stays independent',async()=>{
  const u=await setup(([,metric,,scope])=>metric!=='Traffic'?[]:[
    [ts-3,1,...{Both:[20,50],LAN:[12,20],WAN:[8,30]}[scope]],
  ]);
  u.set('Interface refresh interval','15');
  await u.choose('eth1');
  assert.deepEqual([...u.view.timers.values()].sort((a,b)=>a-b),[1,15]);
  assert.equal(u.field('Performance interface').value,'eth1');
  assert.equal(u.button('View history for eth1').attributes['aria-pressed'],'true');
  assert.deepEqual(u.rates(),['24','12','40','12']);
  assert.equal(u.ticks().at(-1),'50 Mb/s');
  await u.scope('LAN');
  assert.deepEqual(u.rates(),['0','0','30','8']);
  assert.equal(u.ticks().at(-1),'30 Mb/s');
  await u.scope('WAN');
  assert.deepEqual(u.rates(),['24','12','10','4']);
  u.plot().onkeydown({key:'End',preventDefault(){}});
  assert.match(u.plot().visibleText,/Download\s+10 Mb\/s\s+Upload\s+4 Mb\/s/);
  u.set('Traffic unit','MB/s');
  assert.equal(u.ticks().at(-1),'3.75 MB/s');
  assert.equal(u.ticks()[0],'0 B/s');
  u.set('Traffic unit','auto-bits');
  u.advance(1);
  u.snapshot.ports.eth1.rates=[30,80,21,53];
  await u.timer(1);
  assert.equal(u.ticks().at(-1),'53 Mb/s');
  assert.deepEqual(u.rates(),['24','12','10','4']);
  await u.timer(15);
  assert.deepEqual(u.rates(),['24','12','53','21']);
  assert.deepEqual(u.requests().map(args=>args.slice(1,4)),[
    ['Traffic','eth1','Both'],['Traffic','eth1','LAN'],['Traffic','eth1','WAN'],
  ]);
  await u.tab('Drops');
  assert.deepEqual([...u.view.timers.values()].sort((a,b)=>a-b),[1,15]);
  assert.equal(u.requests().at(-1)[1],'Drops');
});

test('the short chart shows the exact peak and uses a bounded backfill after a gap',async()=>{
  const u=await setup((args,at)=>{
    const window=Number(args[4]);
    return [[at-window+1,1,42.75+window/60,9]];
  });
  await u.choose('eth1');
  for(const n of [1,5,10,15,30,60]){
    await u.range(n);
    assert.equal(u.ticks().length,5);
    assert.equal(u.ticks().at(-1),(42.75+n)+' Mb/s');
  }
  u.legend('Upload');
  assert.equal(u.ticks().at(-1),'40 Mb/s');
  u.legend('Upload');
  await u.range(1);
  u.advance(3);
  u.snapshot.ports.eth1.recent=[[ts+1,50,50,10,10],[ts+2,2,61.25,1,1]];
  const requests=u.requests().length;
  await u.timer(1);
  assert.equal(u.ticks().at(-1),'61.25 Mb/s');
  assert.equal(u.requests().length,requests);
  u.advance(80);
  await u.timer(1);
  assert.equal(u.ticks().at(-1), '43.75 Mb/s');
  assert.equal(u.requests().length,requests+1);
});

test('split outage does not substitute total rates, and restart drops stale peaks',async()=>{
  const u=await setup((args,at)=>at===ts?[[ts-1,1,99,890]]:[]);
  await u.choose('eth1');
  assert.equal(u.ticks().at(-1),'890 Mb/s');
  u.advance(1);
  u.snapshot.generation='b';
  u.snapshot.ports.eth1.rates=[12,40,null,null];
  u.snapshot.warning='LAN/WAN split unavailable';
  await u.view.tick();
  await u.scope('WAN');
  assert.match(u.root.visibleText,/LAN\/WAN split unavailable/);
  assert.deepEqual(u.rates(),['24','12']);
  assert.doesNotMatch(u.plot().visibleText,/890 Mb\/s/);
  await u.scope('Both');
  assert.equal(u.ticks().at(-1),'40 Mb/s');
});

test('late history from an interface that is no longer selected is ignored',async()=>{
  let finish;
  const u=await setup(([,metric,port])=>metric==='Traffic'&&port==='eth1'?new Promise(resolve=>{finish=resolve;}):[]);
  const old=u.choose('eth1');
  await new Promise(resolve=>setImmediate(resolve));
  await u.choose('eth0');
  finish([[ts-2,1,2000,400]]);
  await old;
  assert.equal(u.field('Performance interface').value,'eth0');
  assert.equal(u.ticks().at(-1),'24 Mb/s');
  assert.equal([...u.view.timers.values()].filter(value=>value===1).length,1);
});

test('a paused table holds its sample while the shared Performance graph advances',async()=>{
  const u=await setup();
  await u.scope('LAN');
  await u.choose('eth1');
  u.set('Interface refresh interval','0');
  assert.match(u.root.visibleText,/Rates paused/);
  assert.deepEqual(u.rates(),['0','0','30','8']);
  u.snapshot.ports.eth1.rates=[1,79,0,21];
  u.advance(3);
  await u.timer(1);
  assert.equal(u.ticks().at(-1),'58 Mb/s');
  assert.deepEqual(u.rates(),['0','0','30','8']);
  await u.scope('WAN');
  assert.deepEqual(u.rates(),['24','12','10','4']);
  assert.equal(u.ticks().at(-1),'21 Mb/s');
});

test('Performance and health use independent windows, including 30-day interface charts',async()=>{
  const u=await setup((args,at)=>[[at-1,30,9,42]]);
  await u.choose('eth1');
  const health=u.field('Health summary window'), performance=u.field('Chart range');
  assert.deepEqual(performance.children.map(option=>option.textContent),ranges);
  assert.deepEqual(health.children.map(option=>option.textContent),ranges);
  assert.equal(health.value,'5');
  assert.equal(performance.value,'10');
  await u.set('Health summary window','30');
  await u.range(43200);
  assert.equal(health.value,'30');
  assert.equal(performance.value,'43200');
  assert.equal(u.field('Performance interface').value,'eth1');
  assert.equal(u.requests().at(-1)[4],'2592000');
  assert.equal(u.ticks().at(-1),'42 Mb/s');
  assert.equal(u.field('Recent traffic range'),undefined);
});

test('Link uses one lane per interface and a separate display unit',async()=>{
  const u=await setup(([,metric,port])=>metric!=='Link'?[]:port==='@all'?
    {eth0:[[ts,600,1000]],eth1:[[ts,600,2500]]}:[[ts,600,2500]]);
  await u.tab('Link');
  const rectangles=()=>u.plot().walk().filter(node=>node.attributes.class==='port-link-segment');
  assert.equal(rectangles().length,2);
  assert.match(u.plot().visibleText,/1 Gb\/s/);
  assert.match(u.plot().visibleText,/2.5 Gb\/s/);
  u.set('Link unit','Mb/s');
  assert.match(u.plot().visibleText,/2,500 Mb\/s/);
  u.plot().onkeydown({key:'End',preventDefault(){}});
  assert.match(u.plot().visibleText,/eth0.*eth1/);
  await u.set('Performance interface','eth1');
  assert.equal(rectangles().length,0);
  assert.equal(u.requests().at(-1)[2],'eth1');
});

test('older link lanes and counter comparison share the cursor and keep chart export available',async()=>{
  const u=await setup(args=>{
    const [,metric,,,window]=args;
    const span=Math.min(600,Number(window));
    return metric==='Link'?{eth0:[[ts,span,1000]],eth1:[[ts,span,2500]]}:
      metric==='Drops'?[[ts-20,30,3,1]]:[];
  },{performanceMinutes:1});
  await u.tab('Link');
  await u.set('Compare with','Drops');
  await u.button('Pan earlier').listeners.click();
  assert.ok(u.requests().some(args=>args[1]==='Link'&&args[4]==='3600'));
  u.plot().onkeydown({key:'End',preventDefault(){}});
  const comparison=u.root.walk().find(node=>node.attributes['aria-label']==='Comparison chart');
  assert.match(u.plot().visibleText,/eth0\s+1 Gb\/s/);
  assert.match(comparison.visibleText,/RX\s+3\s+TX\s+1/);
  const csv=u.root.walk().find(node=>node.tagName==='button'&&node.textContent==='Chart CSV');
  assert.equal(csv.disabled,false);
});

test('link exports clip measured intervals and redact interface identifiers from the shareable chart',()=>{
  const source=readFileSync(join(__dirname,'../../netdiag/resources/luci/usage.js'),'utf8');
  const api=new Function('charts','ipv6Charts','chartSpec','chartColumn',source+'\nreturn {shareableChart,usageCsv};')(
    {Link:true},{},()=>['Mb/s',49,'private-port','second-port'],(_,start,__,i)=>start+i);
  const data=api.shareableChart({at:260,start:200,step:30,slots:3,rows:[],
    portLinkData:[[[100,300,1000]],[[210,240,-1],[245,270,0]]]},'Link',false,120);
  assert.deepEqual(data.series,['Interface 1','Interface 2']);
  assert.equal(data.available_points,3);
  assert.deepEqual(data.readings,[[200,61,1000,null],[210,30,null,-1],[245,16,null,0]]);
  assert.doesNotMatch(JSON.stringify(data),/private-port|second-port/);
  assert.equal(api.usageCsv([['=SUM(1,2)','@WAN',-1,'eth0']]),"\"'=SUM(1,2)\",\"'@WAN\",\"-1\",\"eth0\"\r\n");
});
