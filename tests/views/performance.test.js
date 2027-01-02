'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {createView, paths, profile} = require('./harness.js');

const file = '/tmp/netdiag-app/live.json';
const now = Math.floor(Date.now()/1000);
const control = (root, label) => root.walk().find(n => n.attributes['aria-label'] === label);
const byClass = (root, name) => root.walk().find(n => n.className === name);
const button = (root, name) => root.walk().find(n => n.tagName === 'button' && n.textContent === name);
const key = (root, key) => byClass(root, 'plot').onkeydown({key, preventDefault() {}});
const change = (field, value) => {
  field.value = String(value);
  return field.listeners.change();
};

function row(at, replies = 1) {
  const r = [at, ...Array(30).fill(null), ...Array(20).fill(0)];
  r[13] = 42;
  r[14] = 10;
  r[7] = 100 * (1 - replies);
  r[8] = 0;
  r.splice(31, 4, 1, replies, 1, 1);
  r[43] = 1;
  return r;
}

async function dashboard() {
  const frame = {profile, generation:'a', started:now-90000, at:now, buffered:true,
    changes:['1','1','1','1','1'], updates:{1:[row(now)],30:[row(now-now%30)]}};
  const port = {up:true,mbps:1000,duplex:'full'};
  const status = {schema:1, profile, host:'router', ts:now, active:{}, events:[],
    sample:{wan_interface:'eth0', ports:{eth0:port,eth1:port}, system:{}, probes:{},dns:{}}};
  const files = {[paths.config]:profile, [paths.service]:{profile,state:'running',message:'',ts:now},
    [paths.status]:status, [file]:frame};
  for (const [name,step,slots] of [['hour',60,60],['day',300,288],['week',3600,168],['month',10800,240]]) {
    files['/tmp/netdiag-app/charts/'+name+'.json'] = {
      profile,version:3,step,slots,at:now,start:now-(slots-1)*step,rows:[]};
  }
  const requests = [];
  const view = createView('dashboard-native',files,{exec(args) {
    if (args[0] !== 'series') return;
    requests.push(args);
    const [,portion,family,stride] = args;
    const step=Number(stride), at=frame.at, start=at-at%step-step*12;
    const size = portion==='Loss'?16:portion==='DNS'?18:14;
    const data = Buffer.alloc(13*size);
    if (portion==='Traffic') {
      data.writeFloatLE(58,0);
      data.writeFloatLE(13,4);
      data.writeUInt16LE(1,8);
    }
    if (portion==='DNS') {
      for(const index of [1,11]){
        data.writeFloatLE(7,index*size);
        data.writeUInt16LE(1,index*size+12);
        data.writeUInt16LE(1,index*size+14);
      }
    }
    return {code:0,stdout:JSON.stringify({profile,generation:frame.generation,portion,
      family,step,at,start,data:data.toString('base64')})};
  }});
  const root = await view.render();
  return {frame, root, view, requests};
}

test('a live tick reads only the small delta and preserves the cursor, pause leaves port polling active', async()=>{
  const {frame,root,view,requests} = await dashboard();
  const toggle = control(root,'Live dashboard updates');
  assert.equal(toggle.textContent,'Live');
  const range = control(root,'Chart range');
  await change(range,1);
  key(root,'End');
  const tip = ()=>byClass(byClass(root,'plot'),'tip').visibleText;
  const initial = tip();
  assert.match(initial,/WAN download\s+42/);
  frame.at++;
  const next = row(frame.at);
  next[13] = 99;
  frame.updates[1]=[next];
  view.calls.length=0;
  await view.tick();
  assert.equal(tip(),initial);
  assert.deepEqual(view.calls.filter(c=>c[1]!==paths.traffic),[['read',file]]);
  assert.equal(requests.length,2);
  key(root,'End');
  assert.match(tip(),/WAN download\s+99/);
  await toggle.listeners.click();
  assert.equal(toggle.textContent,'Paused');
  view.calls.length=0;
  frame.at+=8;
  await view.tick();
  assert.deepEqual(view.calls,[['read',paths.traffic]]);
  await toggle.listeners.click();
  assert.equal(toggle.textContent,'Live');
  assert.equal(requests.length,3);
  assert.equal(range.value,'1');
  view.document.hidden=true;
  view.calls.length=0;
  await view.tick();
  assert.equal(view.calls.length,0);
});

test('all twelve chart ranges select the right resolution, reuse series and fetch only changed archives',async()=>{
  const {frame,root,view,requests} = await dashboard();
  const range=control(root,'Chart range');
  for(const [minutes,step] of [[1,1],[5,1],[10,1],[15,1],[30,1],[60,1],[360,30],[720,30],
                              [1440,30],[4320,180],[10080,180],[43200,900]]){
    await change(range,minutes);
    assert.equal(requests.at(-1)[3],String(step));
    assert.equal(control(root,'Health summary window').value,'5');
    assert.match(root.visibleText,/WAN download 58/);
    assert.doesNotMatch(JSON.stringify(byClass(root,'plot').walk().map(n=>n.attributes)),/NaN|Infinity/);
  }
  assert.deepEqual(requests.map(r=>r[3]),['30','1','30','180','900']);
  frame.at++;
  await view.tick();
  assert.equal(requests.length,5);
  frame.changes[4]='2';
  frame.at++;
  await view.tick();
  assert.equal(requests.at(-1)[4],String(now));
  frame.changes[0]='3';
  view.calls.length=0;
  await view.tick();
  assert.ok(view.calls.some(c=>c[1]===paths.status));
});

test('late corrections replace a lost packet instead of counting a new ping, DNS snaps to real readings',async()=>{
  const {frame,root,view} = await dashboard();
  await change(control(root,'Chart range'),1);
  frame.updates[1]=[row(now,0)];
  frame.at++;
  await view.tick();
  await button(root,'Loss').listeners.click();
  const total=()=>byClass(root,'tblwrap loss-summary').visibleText.replace(/\s+/g,' ');
  assert.match(total(),/WAN total 1 \/ 2 1 50%/);
  frame.at++;
  frame.updates[1]=[row(now,1),row(frame.at)];
  await view.tick();
  assert.match(total(),/WAN total 4 \/ 4 0 0%/);
  await button(root,'DNS').listeners.click();
  key(root,'End');
  assert.match(byClass(root,'plot').visibleText,/7 ms/);
  key(root,'ArrowLeft');
  assert.match(byClass(root,'plot').visibleText,/7 ms/);
});

test('statistics are collapsed until requested and distinguish actual readings from means',async()=>{
  const {root} = await dashboard();
  const area = byClass(root,'stats-detail');
  assert.equal(area.hidden,true);
  await byClass(root,'stats-open').listeners.click();
  assert.equal(area.hidden,false);
  assert.match(area.visibleText,/Saved averages/);
  assert.doesNotMatch(area.visibleText,/≈/);
  await change(control(root,'Chart range'),1);
  assert.match(area.visibleText,/P95 P99/);
  assert.match(area.visibleText,/WAN download 42 Mb\/s 42 Mb\/s 50 Mb\/s 58 Mb\/s 58 Mb\/s 58 Mb\/s ≈ 12.5 MB/);
  await button(root,'Loss').listeners.click();
  assert.match(area.visibleText,/Longest run/);
});

test('traffic ticks follow the exact visible peak in the selected unit, also while paused',async()=>{
  const {frame,root,view} = await dashboard();
  await change(control(root,'Chart range'),10);
  await change(control(root,'Traffic format'),'dB');
  await change(control(root,'Traffic scale'),'2');
  const point = row(++frame.at);
  point[14] = 736.64;
  point[52] = [800,80,842,816.64];
  frame.updates[1] = [point];
  await view.tick();
  const ticks = () => byClass(root,'plot').walk().filter(n=>n.attributes.class==='axis-rate').map(n=>n.textContent);
  assert.deepEqual(ticks(),['0 B/s','23.02 MB/s','46.04 MB/s','69.06 MB/s','92.08 MB/s']);
  await button(root,'WAN upload').listeners.click();
  assert.equal(ticks().at(-1),'7.25 MB/s');
  await button(root,'WAN upload').listeners.click();
  await control(root,'Live dashboard updates').listeners.click();
  await button(control(root,'Traffic scope'),'LAN').listeners.click();
  assert.equal(ticks().at(-1),'100 MB/s');
  assert.equal(control(root,'Live dashboard updates').textContent,'Paused');
  assert.equal(control(root,'Chart range').value,'10');
});
