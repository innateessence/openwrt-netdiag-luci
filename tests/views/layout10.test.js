'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {createView, paths, profile} = require('./harness.js');

const ts = Math.floor(Date.now()/1000);
const find = (root, label) => root.walk().find(node => node.attributes['aria-label'] === label);
const getSection = (root, key) => root.walk().find(node => node.attributes['data-section'] === key);
const shownOrder = root => root.walk().filter(node => node.attributes['data-section'] && !node.hidden)
  .map(node => node.attributes['data-section']);
const defaults = ['health', 'performance', 'interfaces', 'router', 'connectivity', 'usage', 'incidents'];
const control = (root, key) => root.walk().find(node => node.attributes.id === 'nd-setting-'+key);
const byText = (root, string) => root.walk().find(node => node.tagName === 'button' && node.textContent === string);

function storage(){
  const saved = new Map();
  return {getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value)};
}

function dashboardFiles(){
  const sample = {wan_interface: 'eth0', ports: {eth0: {rx_mbps: 8, tx_mbps: 3}}, system: {}};
  const status = {schema: 1, host: 'router', ts, active: {}, profile, sample,
    events: [{key:'dns', ts:ts-600, action:'open', message:'DNS incident'}],
    latest_speedtest: {local_time:'2026-02-03 14:26:42',ok:true,download_mbps:42,upload_mbps:3}};
  const running = {state:'running',ts,message:'',profile};
  return {[paths.config]:profile,[paths.status]:status,[paths.service]:running};
}

test('dashboard sections can move, hide, collapse and restore without replacing the port table', async () => {
  const saved = storage(), files = dashboardFiles();
  const view = createView('dashboard-native', files, {storage: saved});
  const root = await view.render();
  const initial = root.walk().find(node => node.className === 'tblwrap port-table');
  const heading = key => getSection(root,key).children[1];
  assert.deepEqual(shownOrder(root), defaults);
  find(root, 'Customize dashboard').listeners.click();
  assert.equal(getSection(root, 'interfaces').children[3].hidden, true);
  find(root, 'Move Monitored interfaces up').listeners.click();
  find(root, 'Hide Router health').listeners.click();
  find(root, 'Collapse Connectivity').listeners.click();
  find(root, 'Done customizing dashboard').listeners.click();
  assert.deepEqual(shownOrder(root), ['health', 'interfaces', 'performance', 'connectivity', 'usage', 'incidents']);
  assert.equal(heading('connectivity').hidden, false);
  assert.equal(getSection(root,'connectivity').children[3].hidden,true);
  assert.equal(root.walk().find(node => node.className === 'tblwrap port-table'), initial);
  const next = await createView('dashboard-native', files, {storage: saved}).render();
  assert.deepEqual(shownOrder(next), shownOrder(root));
  assert.equal(getSection(next,'connectivity').children[3].hidden,true);
  heading('connectivity').listeners.click();
  assert.equal(getSection(root,'connectivity').children[3].hidden,false);
  find(root, 'Customize dashboard').listeners.click();
  byText(root, 'Restore defaults').listeners.click();
  find(root, 'Done customizing dashboard').listeners.click();
  assert.deepEqual(shownOrder(root), defaults);
  assert.equal(heading('connectivity').hidden,true);
  assert.equal(root.walk().find(node => node.className === 'tblwrap port-table'), initial);
});

test('incident and health links temporarily reveal hidden Performance without overriding the saved layout', async () => {
  const saved = storage();
  saved.setItem('netdiag.dashboardLayout', JSON.stringify({hidden:['performance']}));
  const root = await createView('dashboard-native', dashboardFiles(), {storage:saved}).render();
  assert.equal(getSection(root,'performance').hidden,true);
  const jump = root.walk().find(node => node.className === 'event-time');
  await jump.listeners.click();
  assert.equal(getSection(root,'performance').hidden,false);
  byText(root,'Close Performance').listeners.click();
  assert.equal(getSection(root,'performance').hidden,true);
  root.walk().find(node => node.title === 'Show Latency history').listeners.click();
  assert.equal(getSection(root,'performance').hidden,false);
  assert.deepEqual(JSON.parse(saved.getItem('netdiag.dashboardLayout')).hidden, ['performance']);
});

test('Settings updates the local clock format and keeps advanced settings expandable', async () => {
  const saved = storage();
  const files = dashboardFiles();
  const settings = await createView('settings',files,{storage:saved,write:true}).render();
  const time = control(settings,'timeFormat');
  assert.equal(time.value,'24');
  assert.ok(settings.walk().some(node => node.tagName === 'details' && node.children[0].textContent === 'Advanced settings'));
  time.value='12';
  time.listeners.change();
  assert.equal(saved.getItem('netdiag.timeFormat'),'12');
  for(const format of ['12','24']){
    saved.setItem('netdiag.timeFormat',format);
    const current = {...profile,speedtest_enabled:true};
    const currentFiles = {...files,[paths.config]:current,
      [paths.status]:{...files[paths.status],profile:current},
      [paths.service]:{...files[paths.service],profile:current}};
    const root = await createView('dashboard-native',currentFiles,{storage:saved}).render();
    const speedTime = root.walk().find(node => node.textContent.startsWith('2026-02-03 ') && node.className === 'caption');
    assert.equal(speedTime.textContent, format === '12' ? '2026-02-03 2:26:42 PM' : '2026-02-03 14:26:42');
    const stamp = root.walk().find(node => node.className === 'event-time');
    assert.equal(/ (?:AM|PM)$/.test(stamp.textContent),format==='12');
  }
});

test('navigation warns for unsaved router and ntfy edits but ignores browser preferences and clears after saving', async () => {
  const saved=storage(), events=new Map();
  const files=dashboardFiles();
  const view=createView('settings',files,{storage:saved,write:true,
    window:{addEventListener:(event,handler)=>events.set(event,handler),removeEventListener:event=>events.delete(event)},
    exec: args => args[0]==='apply'?{code:0}:args[0]==='alerts'?{code:0,stdout:JSON.stringify({configured:false,pending:0,capacity:20,state:'paused'})}:
      {code:0,stdout:JSON.stringify({interfaces:[],profile})},
  });
  const root=await view.render();
  const time=control(root,'timeFormat');
  const wan=control(root,'wan_interface');
  const topic=control(root,'ntfy_url');
  const leave=()=>{
    let warned=false;
    events.get('beforeunload')?.({preventDefault(){warned=true;}});
    return warned;
  };
  time.value='12';
  time.listeners.change();
  root.listeners.change();
  assert.equal(leave(),false);
  wan.value='eth3';
  root.listeners.input();
  assert.equal(leave(),true);
  wan.value='eth0';
  root.listeners.input();
  assert.equal(leave(),false);
  topic.value='  ';
  topic.listeners.input();
  root.listeners.input();
  assert.equal(leave(),false);
  topic.value='https://ntfy.sh/private-example';
  topic.listeners.input();
  root.listeners.input();
  assert.equal(leave(),true);
  await byText(root,'Save & Apply').listeners.click();
  assert.equal(leave(),false);
  assert.equal(topic.value,'');
  assert.match(root.visibleText,/Configuration saved/);
  assert.doesNotMatch(JSON.stringify([...view.calls].filter(([kind])=>kind==='exec')),/private-example/);
});

test('Connectivity takes the first former position and preserves jointly hidden or collapsed panels',async()=>{
  for(const values of [['reliability'],['reachability','reliability']]){
    const saved=storage();
    saved.setItem('netdiag.dashboardLayout',JSON.stringify({
      order:['usage','reliability','interfaces','reachability'],hidden:values,collapsed:values
    }));
    const root=await createView('dashboard-native',dashboardFiles(),{storage:saved}).render();
    const section=getSection(root,'connectivity');
    assert.equal(section.hidden,values.length===2);
    assert.equal(section.children[3].hidden,values.length===2);
    assert.deepEqual(shownOrder(root).slice(0,2),['usage',values.length===2?'interfaces':'connectivity']);
  }
});
