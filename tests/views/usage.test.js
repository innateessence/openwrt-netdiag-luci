'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {createView, paths, profile} = require('./harness.js');

process.env.TZ = 'America/New_York';
const source = fs.readFileSync(path.join(__dirname,'../../netdiag/resources/luci/usage.js'),'utf8');
const {usageRange,shareableDiagnostics} = new Function('charts','chartSpec','chartColumn','chartValue','ipv6Charts',
  source+'\nreturn {usageRange,shareableDiagnostics};')({Traffic:true},()=>['Mb/s',16,'WAN RX','WAN TX'],
   (_,start,__,i)=>start+i,(r,_,__,___,i)=>r[i],{});

test('calendar ranges use local midnight through DST and cap billing days at month end',()=>{
  const spring=usageRange('yesterday',1,new Date(2026,2,9,12));
  assert.equal(spring[1]-spring[0],23*3600);
  const autumn=usageRange('yesterday',1,new Date(2026,10,2,12));
  assert.equal(autumn[1]-autumn[0],25*3600);
  const monday=usageRange('week',1,new Date(2026,2,12,9))[0];
  assert.equal(new Date(monday*1000).getDay(),1);
  const february=usageRange('billing',31,new Date(2026,2,1,12))[0];
  assert.equal(new Date(february*1000).getDate(),28);
  assert.equal(new Date(february*1000).getMonth(),1);
  const exact=usageRange('5',1,new Date(2026,2,8,12));
  assert.equal(exact[1]-exact[0],300);
});

test('shareable diagnostics contain real numeric data and omit identifying input',()=>{
  const privateProfile={...profile,port_names:{eth0:'private-desktop'},access_point_ipv4:'192.0.2.77'};
  const report={host:'secret-router',ts:1800,boot_at:600,profile:privateProfile,
    active:{wan_v4:{since:1700,message:'https://example.test/password/123'}},
    events:[{key:'eth0_errors',since:1680,ts:1700,action:'recovered',message:'aa:bb:cc:dd:ee:ff'}],
    sample:{ports:{eth0:{rx_mbps:24,tx_mbps:2,mbps:1000,up:true,duplex:'full',delta:{rx_errors:3},
     hostname:'private-desktop',mac:'aa:bb:cc:dd:ee:ff'}},route4:true,
     dns:{'private.example':{ok:true,elapsed_ms:12}},
     system:{cpu_c:47,secret:'not allowed'},ap_id:'192.0.2.77'}};
  const row=Array(18).fill(null);
  row[0]=1700;row[16]=23;row[17]=2;
  const historical={start:1200,step:30,slots:20,rows:[row]};
  const usage={start:1500,end:1800,limited:false,legacy:false,ports:[['eth0',['123',180,false],['40',180,false]]]};
  const result=shareableDiagnostics(report,historical,'Traffic',false,privateProfile,usage);
  assert.equal(result.snapshot.system.cpu_c,47);
  assert.equal(result.snapshot.links[0].interface,'WAN');
  assert.equal(result.snapshot.links[0].recent_counters.rx_errors,3);
  assert.equal(result.incidents.journal[0].category,'WAN errors');
  assert.deepEqual(result.chart.readings[0],[1700,30,23,2]);
  assert.equal(result.usage.bytes_by_interface[0].received_bytes,'123');
  assert.doesNotMatch(JSON.stringify(result),/secret-router|192\.0\.2\.77|password|https:\/\/|eth0|private-desktop|aa:bb:cc|private\.example|not allowed/);
});

test('usage starts collapsed, uses one range request and loads daily readings only when requested',async()=>{
  const now=Math.floor(Date.now()/1000);
  const ports={eth0:{up:true,mbps:1000,duplex:'full'},eth1:{up:true,mbps:1000,duplex:'full'}};
  const status={schema:1,profile,host:'router',ts:now,active:{},events:[],
    sample:{wan_interface:'eth0',ports,system:{},probes:{},dns:{}}};
  const requests=[];
  const view=createView('dashboard-native',{
    [paths.config]:profile,[paths.status]:status,
    [paths.service]:{profile,state:'running',ts:now,message:''}
  },{exec(args){
    if(args[0]!=='usage')return;
    requests.push(args);
    const [,from,to,port]=args;
    const result={start:Number(from),end:Number(to),limited:false,legacy:true,
      ports:[['eth0',['123',10,false],['0',10,false]],['eth1',[null,0,false],[null,0,false]]]};
    if(port){
      result.ports=result.ports.filter(r=>r[0]===port);
      result.days=[['2026-01-01',['123',10,false],['0',10,false]]];
    }
    return {code:0,stdout:JSON.stringify(result)};
  }});
  const root=await view.render();
  const panel=root.walk().find(n=>n.className?.includes('usage-panel'));
  assert.ok(panel);
  assert.equal(Boolean(panel.open),false);
  assert.deepEqual(requests,[]);
  panel.open=true;
  await panel.ontoggle();
  assert.equal(requests[0].length,3);
  assert.match(panel.visibleText,/eth0.*123 B.*eth1/);
  assert.match(panel.visibleText,/Older readings contain rates only/);
  const eth0=panel.walk().find(n=>n.className==='usage-port'&&n.textContent==='eth0');
  await eth0.listeners.click();
  assert.equal(requests[1][3],'eth0');
  assert.match(panel.visibleText,/2026-01-01/);
  const range=panel.walk().find(n=>n.attributes['aria-label']==='Usage range');
  range.value='billing';
  await range.listeners.change();
  const billing=panel.walk().find(n=>n.attributes['aria-label']==='Billing cycle start day');
  billing.value='31';
  await billing.listeners.change();
  assert.equal(requests.length,4);
  assert.equal(requests[3].length,3);
  await view.tick();
  assert.equal(requests.length,4);
});
