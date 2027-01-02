'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {createView, paths, profile} = require('./harness.js');

const now = Math.floor(Date.now()/1000);
function dashboard(){
  const port={up:true,mbps:1000,duplex:'full'};
  const sample={wan_interface:'eth0',ports:{eth0:port,eth1:port},system:{},probes:{},dns:{}};
  const incident={key:'latency6',family:'ipv6',since:now-10,message:'Latency increased',wan_interface:'eth0'};
  const events=[
    {...incident,seq:1,ts:now-10,action:'open',severity:'warning',evidence:'Initial'},
    {...incident,seq:2,ts:now-5,action:'escalated',severity:'critical',evidence:'AP still reachable'},
    {...incident,seq:3,ts:now,action:'recovered',severity:'critical',evidence:'Recovered'},
  ];
  const seen={known:720,missing:720,lost:3,longest:2,outages:2};
  const load={idle:{ms:4,n:30},down:{ms:5,n:15},up:{ms:29,n:16}};
  const insights={profile,at:now,availability:{
    4:{1:seen,7:seen,30:seen},6:{1:{known:0},7:{known:0},30:{known:0}}},
    load:{state:'ready',4:load,6:load}};
  const files={
    [paths.config]:profile,[paths.status]:{profile,ts:now,schema:1,active:{},events,host:'router',sample},
    [paths.service]:{state:'running',ts:now,profile,message:''},
    '/tmp/netdiag-app/charts/insights.json':insights,
  };
  return {files,insights};
}

test('availability labels observed coverage, flags loaded latency and respects the protocol selector',async()=>{
  const {files}=dashboard();
  const root=await createView('dashboard-native',files).render();
  const area=root.walk().find(n=>n.className?.split(' ').includes('reliability'));
  assert.match(area.visibleText,/99.583% · 24h · 50% coverage/);
  assert.match(area.visibleText,/Possible queueing delay during uploads/);
  assert.match(area.visibleText,/\+25 ms/);
  await root.walk().find(n=>n.tagName==='button'&&n.textContent==='IPv6').listeners.click();
  assert.match(area.visibleText,/IPv6 · No readings/);
  assert.doesNotMatch(area.visibleText,/100%/);
});

test('timeline groups escalation into one event and keeps the critical evidence on recovery',async()=>{
  const {files}=dashboard();
  const root=await createView('dashboard-native',files).render();
  const entries=root.walk().filter(n=>n.className==='event-inspect');
  assert.equal(entries.length,1);
  assert.match(entries[0].visibleText,/Critical.*AP still reachable/);
  assert.doesNotMatch(entries[0].visibleText,/Initial/);
});

test('coverage never carries over from another WAN',async()=>{
  const {files,insights}=dashboard();
  insights.profile={...profile,wan_interface:'eth2'};
  const root=await createView('dashboard-native',files).render();
  assert.match(root.visibleText,/Awaiting history/);
  assert.doesNotMatch(root.visibleText,/99.583%/);
});

test('bad optional caches do not interrupt later updates',async()=>{
  for(const invalidate of [data=>delete data.availability['4'][1],data=>delete data.load['4'].idle]){
    const {files,insights}=dashboard();
    invalidate(insights);
    const view=createView('dashboard-native',files);
    const root=await view.render();
    files[paths.status].ts++;
    await view.tick();
    assert.match(root.visibleText,/Awaiting history/);
    assert.match(root.visibleText,/Monitored interfaces/);
  }
});

test('an unresolved optional cache read does not hold up the dashboard',{timeout:1500},async()=>{
  const {files}=dashboard();
  const pending=new Promise(()=>{});
  const view=createView('dashboard-native',files,{interceptRead:path=>path.endsWith('/insights.json')?pending:undefined});
  assert.match((await view.render()).visibleText,/Monitored interfaces/);
  await view.tick();
});
