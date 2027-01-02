'use strict';

const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const test=require('node:test');

const source=readFileSync(join(__dirname,'../../netdiag/resources/luci/port-series.js'),'utf8');
const at=1800000030;
const profile={wan_interface:'eth0',lan_uplink:'eth1',wan_expected_mbps:1000,
 lan_expected_mbps:2500,monitored_interfaces:['eth0','eth1','eth2']};
const frame={at};

function setup(exec,snapshot){
 const calls=[];
 const bindings={
  fs:{exec:(_,args)=>{calls.push(args);return exec(args);}},
  cfg:profile,
  Date:{now:()=>at*1000},
  sameProfile:(a,b)=>JSON.stringify(a)===JSON.stringify(b),
  trafficSnapshot:()=>snapshot?.(),
  sampleRow:time=>[time,...Array(40).fill(null),Array(11).fill(0)],
  pointStep:minutes=>minutes<=60?1:minutes<=1440?30:minutes<=10080?180:900,
  linkLabel:mbps=>mbps/1000+' Gb/s',
  svg:(tag,attrs,text)=>({tag,attrs,text}),
 };
 return {...new Function(...Object.keys(bindings),source+`
  return {feed:portSeriesFeed(),portChartSpec,portLinkText,portLinkValue,
   drawPortLinkLanes,isPortMetric,sampleRow};
 `)(...Object.values(bindings)),calls};
}

function reply(args,rows,options={}){
 const [,metric,port,scope,length]=args;
 const seconds=Number(length),end=options.at??at;
 const step=seconds<=3600&&metric==='Traffic'?1:seconds<=86400?30:seconds<=604800?180:900;
 const lanes=Array.isArray(rows)?[{name:port,rows}]:Object.entries(rows).map(([name,rows])=>({name,rows}));
 return {code:0,stdout:JSON.stringify({profile,metric,port,scope,start:end-seconds,
  at:end,step,lanes,limited:false,...options})};
}

function history(end=at,step=1,slots=60,rows=[]){
 return {at:end,step,slots,rows,live:true,start:Math.floor(end/step)*step-(slots-1)*step};
}

test('selected traffic replaces WAN columns and backfills only on a gap or scope change',async()=>{
 let now=at;
 const snap=()=>({at:now,generation:'traffic',ports:{eth1:{rates:[8,20,3,11],
  recent:[[now-1,0,20,null,10]]}}});
 const {feed,calls,sampleRow}=setup(args=>reply(args,[[now-3,1,2,7]],{at:now,generation:'traffic'}),snap);
 const saved=sampleRow(at-4);
 saved[16]=900;
 saved[17]=901;
 saved[18]=42;
 saved[41][8]=9;
 const base=history(at,1,60,[saved]);
 assert.equal(await feed.read(frame,['Traffic','Temperature'],'@all','Both',base),base);
 assert.equal(calls.length,0);
 const wan=await feed.read(frame,['Traffic','Temperature'],'eth1','WAN',base);
 assert.deepEqual(wan.rows.map(r=>[r[0],...r.slice(16,19)]),[
  [at-4,null,null,42],[at-3,7,2,null],[at-1,10,0,null],[at,11,3,null],
 ]);
 assert.equal(wan.rows[0][41][8],0);
 assert.equal(saved[16],900);
 assert.equal(wan.rows.at(-1).portSampleCounts.Traffic,1);
 now++;
 await feed.read({at:now},['Traffic'],'eth1','WAN',history(now));
 assert.equal(calls.length,1);
 now+=8;
 await feed.read({at:now},['Traffic'],'eth1','WAN',history(now));
 assert.deepEqual(calls[1],['port-series','Traffic','eth1','WAN','60',String(at)]);
 const lan=await feed.read({at:now},['Traffic'],'eth1','LAN',history(now));
 assert.deepEqual(lan.rows.at(-1).slice(16,18),[9,5]);
 assert.deepEqual(calls[2],['port-series','Traffic','eth1','LAN','60','0']);
});

test('counter history uses aligned counts and retains missing directions and saved duration',async()=>{
 let now=at;
 const {feed,calls}=setup(args=>{
  const rows=args[1]==='Faults'?[[at,60,0,2,null]]:[[now,30,0,4]];
  return reply(args,rows,{at:now,replace_from:at-10});
 });
 const short=await feed.read(frame,['Faults','Errors'],'@all','LAN',history());
 assert.deepEqual(short.rows[0].slice(42,44),[0,4]);
 assert.deepEqual(short.rows[0].slice(46,49),[0,2,null]);
 assert.deepEqual(short.rows[0].portSampleCounts,{Faults:1,Errors:1});
 assert.deepEqual(short.rows[0].metricResolutions,{Faults:60,Errors:30});
 assert.equal(short.coarse,true);
 assert.equal(calls[0][3],'Both');
 now+=5;
 await feed.read({at:now},['Faults','Errors'],'@all','WAN',history(now));
 assert.equal(calls.length,2);
 now=at+30;
 const long=await feed.read({at:now},['Errors'],'@all','WAN',history(now,30,2880),1440);
 assert.equal(long.rows[0][0],now-30);
 assert.deepEqual(long.rows[0].slice(42,44),[0,4]);
 assert.equal(calls[2][4],'86400');
});

test('link lanes preserve gaps, negotiated speed, down and unknown carrier states',async()=>{
 const {feed,portChartSpec,portLinkText,portLinkValue,drawPortLinkLanes}=setup(args=>reply(args,{
  eth0:[[at-30,30,1000],[at,1,0]],eth1:[[at-5,1,-1]],eth2:[],
 }));
 const h=await feed.read(frame,['Link'],'@all','Both',history());
 assert.deepEqual(portChartSpec('Link','@all').slice(2),profile.monitored_interfaces);
 assert.equal(portLinkText(1000),'1 Gb/s');
 assert.equal(portLinkText(0),'Down');
 assert.equal(portLinkText(-1),'Up · speed unavailable');
 assert.equal(portLinkValue(h,2,0),1000);
 assert.equal(portLinkValue(h,29,0),1000);
 assert.equal(portLinkValue(h,30,0),null);
 assert.equal(portLinkValue(h,54,1),-1);
 assert.equal(portLinkValue(h,59,0),0);
 const graph={nodes:[],append(...nodes){this.nodes.push(...nodes);}};
 const palette=['blue','green','violet'];
 const axes={x:i=>90+7*i,at:t=>t-h.start,top:12,bottom:112,left:90,right:503};
 const result=drawPortLinkLanes(graph,h,axes,profile.monitored_interfaces,[0,1,2],palette);
 assert.equal(result.positions.size,3);
 assert.equal(result.value(30,0),null);
 assert.equal(result.color(0,0),'var(--red)');
 assert.equal(result.color(-1,1),'var(--amber)');
 assert.equal(result.color(1000,0),'blue');
 assert.ok(graph.nodes.some(node=>node.text==='eth2'));
 assert.ok(graph.nodes.some(node=>node.text==='1 Gb/s'));
 assert.equal(graph.nodes.filter(node=>node.attrs.class==='port-link-segment').length,3);
});

test('incremental link refresh keeps the older portion of a stationary segment',async()=>{
 let now=at;
 const {feed,calls,portLinkValue}=setup(args=>reply(args,[
  now===at?[at,301,1000]:[now,61,1000],
 ],{at:now,replace_from:now===at?at-600:at-30}));
 const initial=await feed.read(frame,['Link'],'eth0','Both',history(at,1,600));
 assert.deepEqual(initial.portLinkData,[[[at-300,at+1,1000]]]);
 now=at+30;
 const next=await feed.read({at:now},['Link'],'eth0','Both',history(now,1,600));
 assert.deepEqual(next.portLinkData,[[[at-300,now+1,1000]]]);
 assert.equal(portLinkValue(next,now-120-next.start,0),1000);
 assert.equal(calls[1][5],String(at));
});

test('saved interface history can establish a window without a live frame or a global chart',async()=>{
 const {feed,calls,isPortMetric}=setup(args=>reply(args,[[at,900,5,0]],{limited:true}));
 const saved=await feed.read(null,['Drops'],'eth1','Both',null,43200);
 assert.equal(saved.step,900);
 assert.equal(saved.slots,2880);
 assert.equal(saved.live,false);
 assert.equal(saved.portLimited,true);
 assert.deepEqual(saved.rows[0].slice(44,46),[5,0]);
 assert.equal(calls[0][4],'2592000');
 assert.equal(isPortMetric('Traffic','@all'),false);
 assert.equal(isPortMetric('Traffic','eth1'),true);
});

test('wrong profile or malformed lanes preserve the comparable global chart only',async()=>{
 const {feed}=setup(args=>reply(args,[[at,30,0,4]],{profile:{wan_interface:'old'}}));
 const base=history();
 const result=await feed.read(frame,['Errors'],'@all','Both',base);
 assert.deepEqual(result.rows,[]);
 assert.equal(result.portRetry,true);
});
