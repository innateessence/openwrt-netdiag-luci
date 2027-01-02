'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const test = require('node:test');

const source = readFileSync(join(__dirname, '../../netdiag/resources/luci/performance.js'), 'utf8');
const at = 1800000000;
const profile = {wan_interface:'eth0'};
const frame = {profile, generation:'a', started:at, at, buffered:true,
  changes:['1','1','1','1','1'], updates:{}};

function setup(exec) {
  const fs = {exec: (_, args) => exec(args)};
  return new Function('fs','cfg','atob',`
    let trafficScope='WAN';
    const charts={Traffic:['Mb/s',16,'Download','Upload'],Temperature:['°C',18,'CPU','NVMe']};
    const ipv6Charts={};
    const sampleColumns={Traffic:8,Temperature:9};
    const chartColumn=(name,start,six,i)=>start+i;
    const sameProfile=(a,b)=>a.wan_interface===b.wan_interface;
    ${source}
    return {feed:performanceFeed(), sampleRow, scope:value=>{trafficScope=value;}};
  `)(fs,profile,atob);
}

function reply(family, generation, values, step=1, options={}) {
  const {start=at,through=at,portion='Traffic'}=options;
  const points=Array.isArray(values[0])?values:[values];
  const data=Buffer.alloc(14*points.length);
  points.forEach((row,slot)=>{
    row.forEach((value,index)=>data.writeFloatLE(value,slot*14+index*4));
    data.writeUInt16LE(1,slot*14+8);
  });
  return {code:0,stdout:JSON.stringify({profile,portion,family,generation,
    at:through,start,step,data:data.toString('base64')})};
}

function update(time, values) {
  const row = [time,...Array(30).fill(null),...Array(20).fill(0),0];
  row[13]=40;
  row[14]=10;
  if(values)row[52]=values;
  return row;
}

test('scope switches select their own RPC series and live tail, including missing directions',async()=>{
  const requests=[];
  const values={'4':[40,10],LAN:[42,18],Both:[82,28]};
  const {feed,scope}=setup(async args=>{
    requests.push(args);
    return reply(args[2],'a',values[args[2]]);
  });
  feed.accept({...frame,at:at+1,updates:{1:[update(at+1,[null,19,null,29])]}});
  for(const [family,download,upload,tail] of [
    ['WAN',40,10,[40,10]],['LAN',42,18,[null,19]],['Both',82,28,[null,29]],
  ]){
    scope(family);
    const history=await feed.read(['Traffic'],false,1,null);
    assert.deepEqual(history.rows.map(row=>row.slice(16,18)),[[download,upload],tail]);
  }
  assert.deepEqual(requests.map(args=>args[2]),['4','LAN','Both']);
});

test('legacy payloads and saved traffic are never relabelled under scoped selection',async()=>{
  const {feed,scope,sampleRow}=setup(async()=>reply('4','stale',[40,10]));
  const row=sampleRow(at-120);
  row[16]=196;
  row[17]=17;
  row[41][8]=1;
  const base={step:60,rows:[row]};
  scope('Both');
  assert.deepEqual((await feed.read(['Traffic'],false,5,base)).rows[0].slice(16,18),[null,null]);
  feed.accept({...frame,updates:{1:[update(at)]}});
  const history=await feed.read(['Traffic'],false,5,base);
  assert.equal(history.rows.length,1);
  assert.deepEqual(history.rows[0].slice(16,18),[null,null]);
  assert.equal(history.rows[0][41][8],0);
  assert.equal(row[16],196);
  assert.equal(row[41][8],1);
});

test('short scoped ranges use completed 180s buckets before restart, cached by archive revision',async()=>{
  const requests=[];
  const {feed,scope,sampleRow}=setup(async args=>{
    requests.push(args);
    const [,name,family,stride]=args;
    if(name==='Temperature')return reply(family,'a',[23,24],Number(stride),{portion:name});
    if(stride==='180')return reply(family,null,[[75,12],[83,17]],180,{start:at-360,through:at-20});
    return reply(family,'a',[42,18],Number(stride));
  });
  scope('LAN');
  const saved=sampleRow(at-360);
  saved[16]=999;
  saved[18]=27;
  saved[41][8]=saved[41][9]=1;
  const base={step:60,rows:[saved]};
  feed.accept({...frame});
  const names=['Temperature','Traffic'];
  const hour=await feed.read(names,false,60,base);
  assert.equal(hour.step,1);
  assert.equal(hour.coarse,true);
  assert.deepEqual(hour.rows.map(row=>[row[0],...row.slice(16,20),row.resolution]),[
    [at-360,75,12,27,null,180],[at,42,18,23,24,undefined],
  ]);
  assert.deepEqual(hour.rows[0].metricResolutions,{Traffic:180,Temperature:60});
  assert.equal(saved[16],999);
  feed.accept({...frame,at:at+1});
  await feed.read(names,false,60,base);
  assert.equal(requests.filter(args=>args[3]==='180').length,1);
  feed.accept({...frame,at:at+2,changes:['1','1','1','2','1']});
  await feed.read(names,false,60,base);
  assert.deepEqual(requests.filter(args=>args[3]==='180').map(args=>args[4]),['0',String(at-20)]);
  const day=await feed.read(names,false,1440,base);
  assert.equal(day.step,30);
  assert.deepEqual(day.rows.map(row=>row[0]),[at-360,at]);
});

test('a scoped archive reply cannot leak across a selection change',async()=>{
  let finish;
  const requests=[];
  const {feed,scope}=setup(async args=>{
    requests.push(args);
    if(args[3]==='180')return new Promise(resolve=>{finish=resolve;});
    return reply(args[2],'a',[40,10]);
  });
  feed.accept({...frame});
  scope('Both');
  const loading=feed.read(['Traffic'],false,60,null);
  scope('WAN');
  const wan=await feed.read(['Traffic'],false,60,null);
  finish(reply('Both',null,[[84,28],[87,31]],180,{start:at-360,through:at-20}));
  assert.equal(await loading,null);
  assert.deepEqual(wan.rows.map(row=>row.slice(16,18)),[[40,10]]);
  assert.equal(requests.filter(args=>args[3]==='180').length,1);
});
