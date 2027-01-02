'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {createView, paths, profile} = require('./harness.js');

process.env.TZ = 'America/New_York';
const find=(parent,name)=>parent.walk().find(node=>node.className?.split(' ').includes(name));
const button=(parent,label)=>parent.walk().find(node=>node.tagName==='button'&&node.textContent===label);
const portButton=(parent,name)=>parent.walk().find(node=>node.dataset.port===name&&node.className==='usage-port');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const source = fs.readFileSync(path.join(__dirname,'../../netdiag/resources/luci/usage.js'),'utf8');
const {usageRange,shareableDiagnostics} = new Function('charts','chartSpec','chartColumn','chartValue','ipv6Charts','scopedMinuteRate',
  source+'\nreturn {usageRange,shareableDiagnostics};')({Traffic:true},()=>['Mb/s',16,'WAN RX','WAN TX'],
   (_,start,__,i)=>start+i,(r,_,__,___,i)=>r[i],{},(_,name,i)=>name==='eth0'?(i===0?17:0):(i===0?3:15));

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
     hostname:'private-desktop',mac:'aa:bb:cc:dd:ee:ff'},eth1:{rx_mbps:4,tx_mbps:23,mbps:1000,up:true,duplex:'full'}},route4:true,
     dns:{'private.example':{ok:true,elapsed_ms:12}},
     system:{cpu_c:47,secret:'not allowed'},ap_id:'192.0.2.77'}};
  const row=Array(18).fill(null);
  row[0]=1700;row[16]=23;row[17]=2;
  const historical={start:1200,step:30,slots:20,rows:[row]};
  const usage={start:1500,end:1800,scope:'WAN',limited:false,legacy:false,split_limited:true,
    ports:[['eth0',['123',180,false],['40',120,false]],['eth1',['31',60,false],['179',150,false]]],
    flows:[['eth0',['123',180,false],['40',120,false]],['eth1',['140',120,false],['70',90,false]]]};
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
  assert.equal(result.snapshot.links[0].download_mbps,17);
  assert.equal(result.snapshot.links[0].upload_mbps,0);
  assert.equal(result.snapshot.links[1].receive_mbps,3);
  assert.equal(result.snapshot.links[1].send_mbps,15);
  assert.equal(result.snapshot.links[1].download_mbps,15);
  assert.equal(result.snapshot.links[1].upload_mbps,3);
  assert.equal(result.usage.scope,'WAN');
  assert.equal(result.usage.split_limited,true);
  assert.equal(result.usage.bytes_by_interface[0].received_bytes,'123');
  const client=result.usage.bytes_by_interface[1];
  assert.deepEqual([client.received_bytes,client.sent_bytes,client.rx_covered_seconds,client.tx_covered_seconds],['31','179',60,150]);
  assert.deepEqual([client.download_bytes,client.upload_bytes,client.download_covered_seconds,client.upload_covered_seconds],['140','70',120,90]);
  const legacy=shareableDiagnostics(report,historical,'Traffic',false,privateProfile,{...usage,flows:undefined},'WAN');
  const legacyClient=legacy.usage.bytes_by_interface[1];
  assert.deepEqual([legacyClient.download_bytes,legacyClient.upload_bytes,legacyClient.download_covered_seconds,legacyClient.upload_covered_seconds],
    ['179','31',150,60]);
  assert.doesNotMatch(JSON.stringify(result),/secret-router|192\.0\.2\.77|password|https:\/\/|eth[01]|private-desktop|aa:bb:cc|private\.example|not allowed/);
});

test('usage starts open, loads the range once and reads daily usage only when requested',async()=>{
  const now=Math.floor(Date.now()/1000);
  const ports={eth0:{up:true,mbps:1000,duplex:'full'},eth1:{up:true,mbps:1000,duplex:'full'}};
  const status={schema:1,profile,host:'router',ts:now,active:{},events:[],
    sample:{wan_interface:'eth0',ports,system:{},probes:{},dns:{}}};
  const requests=[];
  const view=createView('dashboard-native',{
    [paths.config]:profile,[paths.status]:status,
    [paths.service]:{profile,state:'running',ts:now,message:''},
    '/etc/netdiag/display.json':{usageRange:'5'}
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
  await settle();
  const panel=find(root,'usage-panel');
  assert.ok(panel);
  const toggle=button(panel,'Traffic usage');
  assert.equal(toggle.attributes['aria-expanded'],'true');
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].slice(3),['@WAN']);
  assert.match(panel.visibleText,/eth0.*123 B.*eth1/);
  assert.match(panel.visibleText,/Older readings contain rates only/);
  toggle.listeners.click();
  assert.equal(find(panel,'usage-body').hidden,true);
  await toggle.listeners.click();
  assert.equal(find(panel,'usage-body').hidden,false);
  assert.equal(requests.length,1);
  assert.equal(button(panel,'Daily usage CSV').disabled,true);
  await portButton(panel,'eth0').listeners.click();
  assert.deepEqual(requests[1].slice(3),['@WAN','eth0']);
  assert.equal(portButton(panel,'eth0').attributes['aria-expanded'],'true');
  assert.equal(button(panel,'Daily usage CSV').disabled,false);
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
  await button(panel,'Export').listeners.click();
  assert.equal(find(panel,'usage-menu').hidden,false);
  assert.ok(button(panel,'Chart CSV'));
  assert.ok(button(panel,'Shareable diagnostics'));
  await button(panel,'Refresh usage').listeners.click();
  assert.equal(find(panel,'usage-menu').hidden,true);
  assert.equal(requests.length,5);
});

for(const withFlows of [false,true]){
  test(`usage shows interface download and upload for all scopes ${withFlows?'with historical flows':'with an older collector'}`,async()=>{
    const scopeNames=['WAN','LAN','Both'];
    const config={...profile,monitored_interfaces:['eth0','eth1','eth2'],port_names:{eth2:'MiniPC'}};
    const now=Math.floor(Date.now()/1000);
    const status={schema:1,profile:config,host:'router',ts:now,active:{},events:[],
      sample:{wan_interface:'eth0',ports:{},system:{},probes:{},dns:{}}};
    const date=new Date(now*1000).toISOString().slice(0,10);
    const view=createView('dashboard-native',{
      [paths.config]:config,[paths.status]:status,
      [paths.service]:{profile:config,state:'running',ts:now,message:''},
      '/etc/netdiag/display.json':{usageRange:'5'},
    },{storage:{getItem:key=>key==='netdiag.trafficScope'?'WAN':null},window:{setTimeout(){}},exec(args){
      if(args[0]!=='usage')return;
      const [,from,to,scopeArg,port]=args;
      const scope=scopeArg.slice(1), delta=scopeNames.indexOf(scope)*10;
      assert.equal(Number(to)-Number(from),300);
      const bytes=(amount,seconds)=>[String(amount+delta),seconds,false];
      const wan=['eth0',bytes(121,150),bytes(24,120)];
      const uplink=['eth1',bytes(6,120),bytes(13,120)];
      const client=['eth2',bytes(15,90),bytes(210,180)];
      const result={start:Number(from),end:Number(to),scope,limited:false,legacy:false,split_limited:false,
        ports:port?[client]:[wan,uplink,client]};
      if(port)result.days=[[date,bytes(4,15),bytes(80,120)]];
      if(withFlows){
        // The historical direction totals differ from what today's port role would imply.
        const historical=['eth2',bytes(99,150),bytes(126,60)];
        result.flows=port?[historical]:[wan,[uplink[0],uplink[2],uplink[1]],historical];
        if(port)result.daily_flows=[[date,bytes(68,75),bytes(16,60)]];
      }
      return {code:0,stdout:JSON.stringify(result)};
    }});
    const downloads=new Map();
    const create=view.document.createElement;
    view.document.createElement=tag=>{
      const node=create(tag);
      if(tag==='a')node.click=()=>downloads.set(node.download,node.href);
      return node;
    };
    const root=await view.render();
    await settle();
    const panel=find(root,'usage-panel');
    const scopeControls=find(root,'port-scope');
    const cells=row=>row.children.map(cell=>cell.textContent);
    const headings=table=>cells(table.children[0].children[0]);
    const rows=table=>table.children[1].children.map(cells);
    async function csv(label,filename){
      button(panel,label).listeners.click();
      const url=downloads.get(filename);
      assert.ok(url);
      try{
        const text=await (await fetch(url)).text();
        return text.trimEnd().split('\r\n').map(line=>line.slice(1,-1).split('","'));
      }finally{URL.revokeObjectURL(url);}
    }
    await portButton(panel,'eth2').listeners.click();
    for(const [index,scope] of scopeNames.entries()){
      if(index)await button(scopeControls,scope).listeners.click();
      const delta=index*10;
      const format=values=>values.map(value=>String(value+delta));
      const [download,upload]=format(withFlows?[99,126]:[210,15]);
      const [dayDown,dayUp]=format(withFlows?[68,16]:[80,4]);
      const coverage=withFlows?['50%','20%']:['60%','30%'];
      const seconds=withFlows?['150','60']:['180','90'];
      const daySeconds=withFlows?['75','60']:['120','15'];
      const main=find(panel,'usage-table'),daily=find(panel,'usage-days-table');
      assert.deepEqual(headings(main),['Interface','↓Download','↑Upload','Total','Coverage']);
      assert.deepEqual(headings(daily),['Date','Download','Upload','Total']);
      assert.equal(button(find(panel,'usage-scope'),scope).attributes['aria-pressed'],'true');
      const [wan]=rows(main);
      const [client]=find(panel,'usage-ports').children.map(cells);
      assert.deepEqual(wan.slice(1),[121+delta+' B50% covered',24+delta+' B40% covered',145+2*delta+' B','↓ 50%↑ 40%']);
      assert.match(client[0],/^MiniPCeth2/);
      assert.deepEqual(client.slice(1),[download+' B'+coverage[0]+' covered',upload+' B'+coverage[1]+' covered',
        Number(download)+Number(upload)+' B','↓ '+coverage[0]+'↑ '+coverage[1]]);
      assert.deepEqual(rows(daily),[[date,dayDown+' B'+daySeconds[0]+' s',dayUp+' B'+daySeconds[1]+' s',
        Number(dayDown)+Number(dayUp)+' B']]);
      const [header,...intervals]=await csv('Usage CSV','netdiag-usage.csv');
      const [dailyHeader,dailyInterval]=await csv('Daily usage CSV','netdiag-daily-usage.csv');
      const exportFields=['Download bytes','Upload bytes','Download covered seconds','Upload covered seconds'];
      assert.deepEqual(header.slice(-4),exportFields);
      assert.deepEqual(dailyHeader.slice(-4),exportFields);
      const csvClient=intervals.find(row=>row[0]==='eth2');
      assert.deepEqual(csvClient.slice(4,8),[...format([15,210]),'90','180']);
      assert.deepEqual(csvClient.slice(-4),[download,upload,...seconds]);
      assert.deepEqual(dailyInterval.slice(5,9),[...format([4,80]),'15','120']);
      assert.deepEqual(dailyInterval.slice(-4),[dayDown,dayUp,...daySeconds]);
    }
  });
}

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
  await settle();
  const panel=find(root,'usage-panel');
  const scope=find(panel,'usage-scope');
  await portButton(panel,'eth0').listeners.click();
  assert.equal(find(panel,'usage-days-table').attributes['aria-label'],'Daily usage for eth0');
  const csv=button(panel,'Usage CSV');
  assert.equal(csv.disabled,false);

  const lan=button(scope,'LAN').listeners.click();
  assert.equal(csv.disabled,true);
  assert.doesNotMatch(panel.visibleText,/99 B|Daily usage CSV/);
  await settle();
  const both=button(scope,'Both').listeners.click();
  completeLAN();
  await Promise.all([lan,both]);
  await settle();
  assert.deepEqual(requests,[['@WAN'],['@WAN','eth0'],['@LAN'],['@Both'],['@Both','eth0']]);
  assert.equal(button(find(root,'port-scope'),'Both').attributes['aria-pressed'],'true');
  assert.equal(find(panel,'usage-days-table').attributes['aria-label'],'Daily usage for eth0');
  assert.doesNotMatch(panel.visibleText,/2 B|99 B/);
  assert.equal(csv.disabled,false);
});

test('sorting pins WAN, keeps an expanded interface with its daily rows and skips fresh scans',async()=>{
  const now=Math.floor(Date.now()/1000);
  const config={...profile,monitored_interfaces:['eth0','eth1','eth2'],port_names:{eth1:'Zeta',eth2:'Alpha'}};
  const status={schema:1,profile:config,host:'router',ts:now,active:{},events:[],
    sample:{wan_interface:'eth0',ports:{},system:{},probes:{},dns:{}}};
  const requests=[];
  const view=createView('dashboard-native',{
    [paths.config]:config,[paths.status]:status,
    [paths.service]:{profile:config,state:'running',ts:now,message:''},
    '/etc/netdiag/display.json':{usageRange:'10080'}
  },{exec(args){
    if(args[0]!=='usage')return;
    requests.push(args.slice(3));
    const [,from,to,scopeArg,port]=args;
    const scope=scopeArg.slice(1);
    const amounts={eth0:scope==='LAN'?'0':'1',eth1:'100',eth2:'50'};
    const reading=amount=>[amount,60,false];
    const data={start:Number(from),end:Number(to),scope,legacy:false,limited:false,split_limited:false,
      ports:(port?[port]:config.monitored_interfaces).map(name=>[name,reading(amounts[name]),reading(amounts[name])])};
    if(port)data.days=Array.from({length:8},(_,i)=>['2026-01-0'+(i+1),reading('1'),reading('1')]);
    return {code:0,stdout:JSON.stringify(data)};
  }});
  const root=await view.render();
  await settle();
  const panel=find(root,'usage-panel'),table=find(panel,'usage-table');
  const order=()=>find(panel,'usage-ports').children.map(row=>find(row,'usage-port')?.dataset.port??'daily');
  const head=table.children[0].children[0].children;
  assert.equal(head[3].attributes['aria-sort'],'descending');
  assert.equal(find(find(panel,'usage-wan'),'usage-port').dataset.port,'eth0');
  assert.deepEqual(order(),['eth1','eth2']);
  await portButton(panel,'eth1').listeners.click();
  assert.deepEqual(order(),['eth1','daily','eth2']);
  button(table,'Interface').listeners.click();
  assert.equal(head[0].attributes['aria-sort'],'ascending');
  assert.deepEqual(order(),['eth2','eth1','daily']);
  const mix=find(find(panel,'usage-ports'),'usage-mix');
  assert.equal(mix.attributes['aria-label'],'50% download, 50% upload');
  assert.equal(mix.children[0].style.width,'50%');
  button(table,'Show all 8 days').listeners.click();
  assert.equal(find(panel,'usage-days-table').children[1].children.length,8);
  assert.equal(requests.length,2);
  await button(find(panel,'usage-scope'),'LAN').listeners.click();
  assert.equal(find(panel,'usage-wan').children.length,0);
  assert.deepEqual(order(),['eth2','eth1','daily']);
});
