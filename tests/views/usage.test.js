'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {createView, paths, profile} = require('./harness.js');

process.env.TZ = 'America/New_York';
const source = fs.readFileSync(path.join(__dirname,'../../netdiag/resources/luci/usage.js'),'utf8');
const {usageRange,shareableDiagnostics} = new Function('charts','chartSpec','chartColumn','chartValue','ipv6Charts','scopedMinuteRate',
  source+'\nreturn {usageRange,shareableDiagnostics};')({Traffic:true},()=>['Mb/s',16,'WAN RX','WAN TX'],
   (_,start,__,i)=>start+i,(r,_,__,___,i)=>r[i],{},(_,__,i)=>i===0?17:0);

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
  const usage={start:1500,end:1800,scope:'WAN',limited:false,legacy:false,split_limited:true,ports:[['eth0',['123',180,false],['40',180,false]]]};
  const result=shareableDiagnostics(report,historical,'Traffic',false,privateProfile,usage,'WAN');
  assert.equal(result.snapshot.system.cpu_c,47);
  assert.equal(result.snapshot.links[0].interface,'WAN');
  assert.equal(result.snapshot.links[0].recent_counters.rx_errors,3);
  assert.equal(result.incidents.journal[0].category,'WAN errors');
  assert.deepEqual(result.chart.readings[0],[1700,30,23,2]);
  assert.equal(result.chart.scope,'WAN');
  assert.equal(result.snapshot.links[0].traffic_scope,'WAN');
  assert.equal(result.snapshot.links[0].receive_mbps,17);
  assert.equal(result.snapshot.links[0].send_mbps,0);
  assert.equal(result.usage.scope,'WAN');
  assert.equal(result.usage.split_limited,true);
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
  },{storage:{getItem:key=>key==='netdiag.trafficScope'?'WAN':null},exec(args){
    if(args[0]!=='usage')return;
    requests.push(args);
    const [,from,to,scope,port]=args;
    const result={start:Number(from),end:Number(to),scope:scope.slice(1),limited:false,legacy:true,split_limited:false,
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
  assert.deepEqual(requests[0].slice(3),['@WAN']);
  assert.match(panel.visibleText,/eth0.*123 B.*eth1/);
  assert.match(panel.visibleText,/Older readings contain rates only/);
  const eth0=panel.walk().find(n=>n.className==='usage-port'&&n.textContent==='eth0');
  await eth0.listeners.click();
  assert.deepEqual(requests[1].slice(3),['@WAN','eth0']);
  assert.match(panel.visibleText,/2026-01-01/);
  const range=panel.walk().find(n=>n.attributes['aria-label']==='Usage range');
  range.value='billing';
  await range.listeners.change();
  const billing=panel.walk().find(n=>n.attributes['aria-label']==='Billing cycle start day');
  billing.value='31';
  await billing.listeners.change();
  assert.equal(requests.length,4);
  assert.deepEqual(requests[3].slice(3),['@WAN']);
  await view.tick();
  assert.equal(requests.length,4);
});

test('scope switches invalidate published usage and retain an open daily breakdown',async()=>{
  const now=Math.floor(Date.now()/1000);
  const status={schema:1,profile,host:'router',ts:now,active:{},events:[],
    sample:{wan_interface:'eth0',ports:{},system:{},probes:{},dns:{}}};
  const requests=[];
  let completeLAN;
  const view=createView('dashboard-native',{
    [paths.config]:profile,[paths.status]:status,
    [paths.service]:{profile,state:'running',ts:now,message:''}
  },{storage:{getItem:key=>key==='netdiag.trafficScope'?'WAN':null},exec(args){
    if(args[0]!=='usage')return;
    requests.push(args.slice(3));
    const [,from,to,scopeArg,port]=args;
    const scope=scopeArg.slice(1);
    const amount=scope==='LAN'?'2':scope==='Both'?'100':'99';
    const counter=[amount,10,false];
    const result={start:Number(from),end:Number(to),scope,legacy:false,limited:false,
      split_limited:scope==='LAN',ports:(port?[port]:profile.monitored_interfaces).map(name=>[name,counter,counter])};
    if(port)result.days=[['2026-01-01',counter,counter]];
    const reply={code:0,stdout:JSON.stringify(result)};
    if(scope==='LAN')return new Promise(resolve=>{completeLAN=()=>resolve(reply);});
    return reply;
  }});
  const root=await view.render();
  const panel=root.walk().find(n=>n.className?.includes('usage-panel'));
  const scope=root.walk().find(n=>n.className?.includes('port-scope'));
  const button=(parent,label)=>parent.walk().find(n=>n.tagName==='button'&&n.textContent===label);
  panel.open=true;
  await panel.ontoggle();
  await button(panel,'eth0').listeners.click();
  assert.match(panel.visibleText,/eth0 · WAN daily usage/);
  const csv=button(panel,'Usage CSV');
  assert.equal(csv.disabled,false);

  const lan=button(scope,'LAN').listeners.click();
  assert.equal(csv.disabled,true);
  assert.doesNotMatch(panel.visibleText,/99 B|Daily usage CSV/);
  await new Promise(resolve=>setImmediate(resolve));
  const both=button(scope,'Both').listeners.click();
  completeLAN();
  await Promise.all([lan,both]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(requests,[['@WAN'],['@WAN','eth0'],['@LAN'],['@Both'],['@Both','eth0']]);
  assert.match(panel.visibleText,/eth0 · Both \(WAN \+ LAN\) daily usage/);
  assert.doesNotMatch(panel.visibleText,/2 B|99 B/);
  assert.equal(csv.disabled,false);
});
