'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {createView, paths, profile} = require('./harness.js');

const now = Math.floor(Date.now()/1000);
const end = Math.floor(now/60)*60+60;
const get = (area,cls)=>area.walk().find(n=>n.className?.split(' ').includes(cls));

function availability(days, count, observed) {
  const width=days*1440/count;
  const outages=new Set(observed?[718,31,30]:[]);
  const segments=Array.from({length:count},(_,i)=>{
    const latest=width*(count-i-1)+1,earliest=width*(count-i);
    const known=Math.max(0,Math.min(observed,earliest)-latest+1);
    const down=[...outages].filter(age=>age>=latest&&age<=earliest);
    const onset=down.find(age=>!outages.has(age+1));
    return {start:end-earliest*60,end:end-(latest-1)*60,known,missing:width-known,
      lost:down.length,first_outage:onset?end-onset*60:null};
  });
  return {known:observed,missing:days*1440-observed,lost:outages.size,longest:observed?2:0,
    outages:observed?2:0,segments};
}

function dashboard(){
  const port={up:true,mbps:1000,duplex:'full'};
  const sample={wan_interface:'eth0',ports:{eth0:port,eth1:port},system:{},probes:{},dns:{}};
  const incident={key:'latency6',family:'ipv6',since:now-10,message:'Latency increased',wan_interface:'eth0'};
  const events=[
    {...incident,seq:1,ts:now-10,action:'open',severity:'warning',evidence:'Initial'},
    {...incident,seq:2,ts:now-5,action:'escalated',severity:'critical',evidence:'AP still reachable'},
    {...incident,seq:3,ts:now,action:'recovered',severity:'critical',evidence:'Recovered'},
  ];
  const load={idle:{ms:4,n:30},down:{ms:5,n:15},up:{ms:29,n:16}};
  const windows=[[1,48],[7,42],[30,60]];
  const insights={profile,at:now,availability:Object.fromEntries(['4','6'].map(family=>[family,
    Object.fromEntries(windows.map(([days,count])=>[days,availability(days,count,family==='4'?720:0)]))])),
    load:{state:'ready',4:load,6:{idle:{ms:6,n:20},down:{ms:9,n:12},up:{ms:14,n:16}}}};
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
  const area=get(root,'reliability');
  assert.match(area.visibleText,/99.58% Availability 2 Outages 3m Downtime 2m Longest/);
  assert.match(area.visibleText,/50.0% observed/);
  assert.match(area.visibleText,/Possible queueing on upload/);
  assert.match(area.visibleText,/61 readings/);
  assert.match(area.visibleText,/\+25 ms/);
  await get(area,'reliability-families').children[1].listeners.click();
  assert.equal(get(area,'reliability-families').children[1].attributes['aria-pressed'],'true');
  assert.match(area.visibleText,/— Availability — Outages — Downtime — Longest/);
  assert.match(area.visibleText,/0.0% observed/);
  assert.match(area.visibleText,/No queueing detected/);
  assert.doesNotMatch(area.visibleText,/100%/);
});

test('the WAN cursor distinguishes unobserved minutes and outage starts across windows and inputs',async()=>{
  const {files}=dashboard();
  const root=await createView('dashboard-native',files).render();
  const area=get(root,'reliability'),strip=get(area,'reliability-strip');
  const cursor=get(area,'reliability-slider'),interval=get(area,'reliability-interval');
  assert.equal(strip.children.length,48);
  assert.equal(strip.children.filter(n=>n.className.includes('reliability-outage')).length,3);
  assert.equal(strip.children.filter(n=>n.className.includes('reliability-missing')).length,24);
  cursor.listeners.pointermove({pointerType:'mouse',clientX:2});
  assert.match(interval.visibleText,/30m unobserved/);
  cursor.listeners.pointerleave({pointerType:'mouse'});
  assert.equal(interval.hidden,true);
  cursor.listeners.click({detail:1,clientX:847});
  assert.match(interval.visibleText,/1m offline$/);
  assert.doesNotMatch(interval.visibleText,/offline at/);
  cursor.listeners.focus();
  cursor.value='46';
  cursor.listeners.input();
  assert.match(interval.visibleText,/1m offline at /);
  assert.equal(cursor.attributes['aria-valuetext'],interval.textContent);
  assert.equal(strip.children[46].dataset.selected,'true');
  cursor.listeners.keydown({key:'Escape'});
  assert.equal(interval.hidden,true);
  const window=area.walk().find(n=>n.attributes['aria-label']==='WAN reliability window');
  window.value='7';
  window.listeners.change();
  assert.equal(strip.children.length,42);
  assert.match(area.visibleText,/7.1% observed/);
  window.value='30';
  window.listeners.change();
  assert.equal(strip.children.length,60);
  assert.match(area.visibleText,/1.7% observed/);
});

test('older or malformed interval caches retain totals without drawing fabricated segments',async()=>{
  for(const invalidate of [data=>delete data.availability['4'][1].segments,
    data=>data.availability['4'][1].segments[0].start++,data=>data.availability['4'][1].segments[0].lost=31]){
    const {files,insights}=dashboard();
    invalidate(insights);
    const root=await createView('dashboard-native',files).render();
    const area=get(root,'reliability');
    assert.match(area.visibleText,/99.58% Availability 2 Outages 3m Downtime 2m Longest/);
    assert.match(area.visibleText,/WAN history intervals unavailable · 50.0% observed/);
    assert.equal(get(area,'reliability-history').hidden,true);
    assert.equal(get(area,'reliability-strip').children.length,0);
  }
});

test('WAN history CSV exports current address family and selected window with UTC bounds',async()=>{
  const {files}=dashboard();
  const view=createView('dashboard-native',files,{window:{setTimeout(){}}});
  const create=view.document.createElement;
  let download=null;
  view.document.createElement=tag=>{
    const node=create(tag);
    if(tag==='a')node.click=()=>{download=node;};
    return node;
  };
  const root=await view.render(),area=get(root,'reliability');
  await get(area,'reliability-families').children[1].listeners.click();
  const window=area.walk().find(n=>n.attributes['aria-label']==='WAN reliability window');
  window.value='7';
  window.listeners.change();
  await get(root,'usage-export').listeners.click();
  get(root,'usage-menu').children.find(n=>n.textContent==='WAN history CSV').listeners.click();
  assert.equal(download?.download,'netdiag-wan-history.csv');
  try{
    const lines=(await (await fetch(download.href)).text()).trimEnd().split('\r\n');
    assert.equal(lines.length,43);
    assert.equal(lines[0],'"family","start_utc","end_utc","minutes_down","minutes_unobserved","minutes_observed","first_outage_utc"');
    const first=new Date((end-7*86400)*1000).toISOString();
    const next=new Date((end-7*86400+4*3600)*1000).toISOString();
    assert.equal(lines[1],`"IPv6","${first}","${next}","0","240","0",""`);
  }finally{
    URL.revokeObjectURL(download.href);
  }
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
  assert.doesNotMatch(root.visibleText,/99.58%/);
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

function targetFixture(){
  const {files,insights}=dashboard();
  const probe={sent:240,received:239,avg_ms:5,jitter_ms:0.2};
  const lookup={sent:30,received:30,elapsed_ms:2.75};
  const window={minutes:5,probes:{cf:probe,google:probe},dns:{openwrt:lookup},
    dns6:{openwrt:{sent:0,received:0,nodata:30},google:lookup,cloudflare:lookup}};
  const bins=[[60,60,0,0],[60,59,0,0],[0,0,0,1],[60,60,0,0],[60,60,0,0]];
  files[paths.status].windows={5:window};
  insights.targets={5:{start:end-300,probes:{cf:bins,google:bins},
    dns:{openwrt:Array(5).fill([6,6,0,0])},dns6:{openwrt:Array(5).fill([0,0,6,0])}}};
  return {files,insights};
}

test('individual probe histories distinguish missed replies, unobserved minutes and absent AAAA records',async()=>{
  const {files}=targetFixture();
  const root=await createView('dashboard-native',files).render();
  const reach=get(root,'reach'),dns=get(root,'resolver');
  const inspect=get(reach,'probe-slider'),result=get(reach,'probe-result');
  assert.equal(get(reach,'probe-track').children[1].className,'probe-bin miss');
  assert.equal(get(reach,'probe-track').children[2].className,'probe-bin gap');
  assert.match(result.visibleText,/478 \/ 480\s+replies.*2 lost/);
  inspect.value='1';
  inspect.oninput();
  assert.match(result.visibleText,/Cloudflare.*59 \/ 60 replies/);
  inspect.value='2';
  inspect.oninput();
  assert.match(inspect.attributes['aria-valuetext'],/1m unobserved/);
  inspect.onblur();
  assert.match(result.visibleText,/478 \/ 480\s+replies/);
  await get(root,'reliability-families').children[1].listeners.click();
  assert.match(dns.visibleText,/No AAAA record/);
  assert.equal(get(dns,'probe-track').children[0].className,'probe-bin absent');
  assert.match(get(dns,'probe-result').visibleText,/60 \/ 60\s+answered/);
  assert.match(get(root,'probe-dns-details').visibleText,/0 failed.*30 without AAAA/);
  assert.doesNotMatch(dns.visibleText,/failed/);
});

test('stale, mismatched and corrupt target strips never replace current rolling counts',async()=>{
  for(const change of [data=>data.at-=60,data=>data.targets[5].start-=60,
    data=>data.targets[5].probes.cf[0][1]=59,data=>data.targets[5].probes.cf[0][3]=2]){
    const {files,insights}=targetFixture();
    change(insights);
    const root=await createView('dashboard-native',files).render();
    const reach=get(root,'reach');
    assert.equal(get(reach,'probe-slider'),undefined);
    assert.match(get(reach,'probe-result').visibleText,/478 \/ 480\s+replies/);
  }
});
