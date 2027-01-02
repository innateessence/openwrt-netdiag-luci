'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createView, paths, profile} = require('./harness.js');

const ts = Math.floor(Date.now() / 1000);
function record(rows, port='eth1', generation='a') {
  const buffer = Buffer.alloc(20 * rows.length);
  rows.forEach(([second,...values], i) => {
    buffer.writeUInt32LE(second, i*20);
    values.forEach((v,j) => buffer.writeFloatLE(v, i*20+4*(j+1)));
  });
  const data = buffer.toString('base64');
  return {code:0,stdout:JSON.stringify({at:ts,port,generation,data})};
}

async function setup(exec) {
  const snapshot = {at:ts, ts, seconds:1, profile, generation:'a',
    ports:{eth0:{rates:[24,12,24,12]},eth1:{rates:[12,40,4,10]}}};
  const sample = {wan_interface:'eth0',system:{},ports:{
    eth0:{rx_mbps:42,tx_mbps:11},eth1:{rx_mbps:43,tx_mbps:10}
  }};
  const files = {
    [paths.config]:profile, [paths.service]:{profile,ts,state:'running',message:''},
    [paths.status]:{schema:1,host:'router',ts,active:{},events:[],sample,profile},
    [paths.traffic]:snapshot,
  };
  const view = createView('dashboard-native',files,{exec, storage:{getItem:key=>key==='netdiag.trafficScope'?'Both':null}});
  const root = await view.render();
  const byClass = name=>root.walk().find(n=>n.className===name);
  const button = label=>root.walk().find(n=>n.tagName==='button'&&n.attributes['aria-label']===label);
  const click = (cls,text)=>byClass(cls).walk().find(n=>n.tagName==='button'&&n.textContent===text).listeners.click();
  const ui = {
    view, root, snapshot, files,
    choose:port=>button('View history for '+port).listeners.click(),
    scope:s=>click('segments port-scope',s),
    range:n=>ui.set('Recent traffic range',String(n)),
    tab:name=>click('panel inset section port-history',name),
    timer:seconds=>[...view.timers].reverse().find(([,s])=>s===seconds)[0](),
    ticks:()=>byClass('plot port-plot').walk().filter(n=>n.attributes.class==='axis-rate').map(n=>n.textContent),
    plot:()=>byClass('plot port-plot'),
    rates:()=>root.walk().filter(n=>n.className==='flow-rate').map(n=>n.textContent),
    set:(label,value)=>{
      const sel=root.walk().find(n=>n.tagName==='select'&&n.attributes['aria-label']===label);
      sel.value=value;
      return sel.listeners.change();
    }
  };
  return ui;
}

test('traffic scopes recalculate both directions and chart without reloading or changing other timers',async()=>{
  const u=await setup(()=>record([[ts-3,20,50,8,30]]));
  u.set('Interface refresh interval','15');
  await u.choose('eth1');
  assert.deepEqual([...u.view.timers.values()],[5,15,1]);
  assert.deepEqual(u.rates(),['24','12','40','12']);
  assert.deepEqual(u.ticks(),['0 b/s','12.5 Mb/s','25 Mb/s','37.5 Mb/s','50 Mb/s']);
  await u.scope('LAN');
  assert.deepEqual(u.rates(),['0','0','30','8']);
  assert.equal(u.ticks().at(-1),'30 Mb/s');
  assert.doesNotMatch(u.root.visibleText,/Includes local traffic/);
  await u.scope('WAN');
  assert.deepEqual(u.rates(),['24','12','10','4']);
  u.plot().onkeydown({key:'End',preventDefault(){}});
  assert.match(u.plot().visibleText,/Download\s+10 Mb\/s\s+Upload\s+4 Mb\/s/);
  u.set('Traffic unit','MB/s');
  assert.equal(u.ticks().at(-1),'3.75 MB/s');
  assert.equal(u.ticks()[0],'0 B/s');
  u.set('Traffic unit','Auto');
  u.snapshot.ts=u.snapshot.at=ts+1;
  u.snapshot.ports.eth1.rates=[30,80,21,53];
  await u.timer(1);
  assert.equal(u.ticks().at(-1),'53 Mb/s');
  assert.deepEqual(u.rates(),['24','12','10','4']);
  await u.timer(15);
  assert.deepEqual(u.rates(),['24','12','53','21']);
  assert.equal(u.view.calls.filter(([name])=>name==='exec').length,1);
  await u.tab('Drops');
  assert.deepEqual([...u.view.timers.values()],[5,15]);
  u.set('Interface refresh interval','0');
  await u.root.walk().find(n=>n.attributes['aria-label']==='Live dashboard updates').listeners.click();
  await u.tab('Traffic');
  assert.deepEqual([...u.view.timers.values()],[1]);
  await u.tab('Close');
  assert.equal(u.view.timers.size,0);
});

test('exact peak tracks visible series, time boundaries, and polling gaps, even for one hour',async()=>{
  const ranges=[1,5,10,15,30,60];
  const rows=Array.from({length:3600},(_,i)=>[ts-3599+i,8,9,4,7]);
  ranges.forEach(n=>{rows[3600-n*60][1]=42.75+n;});
  const u=await setup(()=>record(rows));
  await u.choose('eth1');
  for(const n of ranges){
    await u.range(n);
    assert.equal(u.ticks().length,5);
    assert.equal(u.ticks().at(-1),(42.75+n)+' Mb/s');
  }
  await u.tab('Upload');
  assert.equal(u.ticks().at(-1),'40 Mb/s');
  await u.tab('Upload');
  u.range(1);
  u.snapshot.ts=u.snapshot.at=ts+3;
  u.snapshot.ports.eth1.recent=[[ts+1,50,50,10,10],[ts+2,2,61.25,1,1]];
  await u.timer(1);
  assert.equal(u.ticks().at(-1),'61.25 Mb/s');
  assert.equal(u.view.calls.filter(([name])=>name==='exec').length,1);
  u.snapshot.ts=u.snapshot.at=ts+80;
  await u.timer(1);
  assert.equal(u.ticks().at(-1),'40 Mb/s');
  assert.equal(u.view.calls.filter(([name])=>name==='exec').length,2);
});

test('split outage never substitutes combined minute data, and a restart drops stale peaks',async()=>{
  const u=await setup(()=>record([[ts-1,99,890,27,112]]));
  await u.choose('eth1');
  assert.equal(u.ticks().at(-1),'890 Mb/s');
  u.snapshot.generation='b';
  u.snapshot.ports.eth1.rates=[12,40,null,null];
  u.snapshot.warning='LAN/WAN split unavailable';
  await u.view.tick();
  await u.scope('WAN');
  assert.match(u.root.visibleText,/LAN\/WAN split unavailable/);
  assert.deepEqual(u.rates(),['24','12']);
  assert.deepEqual(u.ticks(),[]);
  await u.scope('Both');
  assert.equal(u.ticks().at(-1),'40 Mb/s');
});

test('late history from a previously selected port is ignored',async()=>{
  let finish;
  const u=await setup(([,name])=>name==='eth1'?new Promise(r=>{finish=r;}):record([],name));
  const old=u.choose('eth1');
  await new Promise(r=>setImmediate(r));
  await u.choose('eth0');
  finish(record([[ts-2,2000,400,1,1]]));
  await old;
  assert.equal(u.ticks().at(-1),'24 Mb/s');
  assert.equal([...u.view.timers.values()].filter(v=>v===1).length,1);
});

test('paused table holds the split while the graph advances and stale data is marked',async t=>{
  let clock=ts;
  t.mock.method(Date,'now',()=>clock*1000);
  const u=await setup(()=>record([]));
  await u.scope('LAN');
  await u.choose('eth1');
  u.set('Interface refresh interval','0');
  assert.match(u.root.visibleText,/Rates paused/);
  assert.deepEqual(u.rates(),['0','0','30','8']);
  clock+=6;
  await u.timer(1);
  assert.match(u.root.visibleText,/Traffic updates stalled/);
  u.snapshot.ports.eth1.rates=[1,79,0,21];
  u.snapshot.ts=u.snapshot.at=clock;
  await u.timer(1);
  assert.doesNotMatch(u.root.visibleText,/Traffic updates stalled/);
  assert.equal(u.ticks().at(-1),'58 Mb/s');
  assert.deepEqual(u.rates(),['0','0','30','8']);
  await u.scope('WAN');
  assert.deepEqual(u.rates(),['24','12','10','4']);
  assert.equal(u.ticks().at(-1),'21 Mb/s');
  u.snapshot.at=2**54;
  await u.timer(1);
  assert.match(u.root.visibleText,/Live interface readings unavailable/);
});

test('time dropdowns keep independent state and recent traffic is capped at one hour',async()=>{
  const u=await setup(()=>record([[ts-1,9,42,4,20]]));
  await u.choose('eth1');
  const fields=['Rolling window','Chart range','Recent traffic range'].map(name=>
    u.root.walk().find(n=>n.tagName==='select'&&n.attributes['aria-label']===name));
  const options=['1m','5m','10m','15m','30m','1h','6h','12h','24h','3d','7d','30d'];
  for(const [i,field] of fields.entries())
    assert.deepEqual(field.children.map(n=>n.textContent),i===2?options.slice(0,6):options);
  const selected=()=>fields.map(f=>f.value);
  assert.deepEqual(selected(),['5','1440','10']);
  await u.set('Rolling window','30');
  await u.set('Chart range','4320');
  await u.range(60);
  assert.deepEqual(selected(),['30','4320','60']);
  assert.equal(u.ticks().at(-1),'42 Mb/s');
  await u.scope('WAN');
  assert.equal(u.ticks().at(-1),'20 Mb/s');
  u.snapshot.ts=u.snapshot.at=ts+1;
  u.snapshot.ports.eth1.rates=[15,81,3,79];
  await u.timer(1);
  assert.equal(u.ticks().at(-1),'79 Mb/s');
  await u.range(1);
  assert.deepEqual(selected(),['30','4320','1']);
  await u.tab('Close');
  assert.deepEqual([...u.view.timers.values()].sort(),[2,5]);
});
