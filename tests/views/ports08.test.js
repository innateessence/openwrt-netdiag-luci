'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {createView, paths, profile} = require('./harness.js');

const ts = Math.floor(Date.now() / 1000);
const liveFile = '/tmp/netdiag-app/live.json';
const displayFile = '/etc/netdiag/display.json';
const find = (root, label) => root.walk().find(node => node.attributes['aria-label'] === label);
const table = root => root.walk().find(node => node.className?.startsWith('tblwrap port-table'));
const body = root => table(root).walk().find(node => node.tagName === 'tbody');
const nameOf = row => row.walk().find(node => node.tagName === 'strong').textContent;
const order = root => body(root).children.map(nameOf);
const rowFor = (root, name) => body(root).children.find(row => nameOf(row) === name);
const option = (root, label) => root.walk().find(node => node.className === 'port-column-choice' && node.textContent === label).children[0];

async function setup(options = {}) {
  const config = {...profile, monitored_interfaces: ['eth0', 'eth1', 'eth2']};
  const port = {up: true, mbps: 1000, duplex: 'full'};
  const sample = {wan_interface: 'eth0', system: {}, ports: {
    eth0: {...port, delta: {rx_crc_errors: 0, rx_errors: 0, tx_errors: 0}},
    eth1: {...port, delta: {rx_crc_errors: 3}}, eth2: {...port},
  }};
  const status = {schema: 1, host: 'router', ts, active: {}, events: [], sample, profile: config};
  const snapshot = {ts, at: ts, generation: 'traffic', profile: config, seconds: 1, ports: {
    eth0: {rates: [1, 2, 1, 2]}, eth1: {rates: [0, 3, 0, 3]}, eth2: {rates: [1, 5, 1, 5]},
  }};
  const frame = {at:ts, profile:config, generation:'performance', started:ts-3600,
    changes:['1','1','1','1','1'], buffered:true, updates:{}};
  const files = {[paths.config]: config, [paths.status]: status, [paths.traffic]: snapshot,
    [paths.service]: {state: 'running', ts, message: '', profile: config},
    [liveFile]:frame, [displayFile]:{performanceMinutes:1}};
  const view = createView('dashboard-native', files, options);
  const root = await view.render();
  function advance(name, rates, seconds = 1) {
    frame.at = snapshot.at = snapshot.ts += seconds;
    frame.changes[0] = String(frame.at);
    snapshot.ports[name].rates = rates;
  }
  return {view, root, files, status, frame, advance};
}

function preferenceStore() {
  const values = new Map();
  return {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value)};
}

test('pinned ports stay above live sort in pin order and survive a reload', async () => {
  const storage = preferenceStore();
  const {view, root, files, advance} = await setup({storage});
  find(root, 'Sort by Download').listeners.click();
  assert.deepEqual(order(root), ['eth2', 'eth1', 'eth0']);
  find(root, 'Pin eth1').listeners.click();
  find(root, 'Pin eth0').listeners.click();
  assert.deepEqual(order(root), ['eth1', 'eth0', 'eth2']);
  advance('eth2', [0, 99, 0, 99]);
  await view.tick();
  assert.deepEqual(order(root), ['eth1', 'eth0', 'eth2']);
  const reopened = await createView('dashboard-native', files, {storage}).render();
  assert.deepEqual(order(reopened), order(root));
  const unpin = find(reopened, 'Pin eth1');
  assert.equal(unpin.attributes['aria-pressed'], 'true');
  unpin.listeners.click();
  assert.deepEqual(order(reopened), ['eth0', 'eth2', 'eth1']);
  assert.equal(unpin.attributes['aria-pressed'], 'false');
  assert.equal(find(reopened, 'View history for eth1').attributes['aria-pressed'], 'false');
});

test('focus and pointer interaction hold sort while traffic values and new sample counters update', async () => {
  const {view, root, status, advance} = await setup();
  const count = (name, column) => rowFor(root, name).children[column].walk().at(-1);
  assert.equal(count('eth1', 5).className, 'counter-warning');
  assert.equal(count('eth0', 5).className, 'faded');
  assert.equal(rowFor(root,'eth1').children[4].children[0].className, 'flow upload faded');
  find(root, 'Sort by Download').listeners.click();
  const initial = body(root), first = initial.children[0];
  initial.listeners.pointerenter({pointerType: 'mouse'});
  advance('eth0', [8, 2, 8, 2]);
  status.ts++;
  status.sample.ports.eth0.delta.rx_crc_errors = 4;
  await view.tick();
  assert.equal(body(root), initial);
  assert.equal(initial.children[0], first);
  assert.equal(rowFor(root, 'eth0').children[3].textContent, '8 Mb/s');
  assert.equal(count('eth0', 5).textContent, '4');
  assert.equal(count('eth0', 5).className, 'counter-warning counter-new');
  initial.listeners.focusin();
  initial.listeners.pointerleave({pointerType: 'mouse'});
  assert.deepEqual(order(root), ['eth2', 'eth1', 'eth0']);
  initial.listeners.focusout({relatedTarget: null});
  assert.deepEqual(order(root), ['eth0', 'eth2', 'eth1']);
});

test('visible columns and keyboard widths are stored, and hiding a sorted column resets the order', async () => {
  const storage = preferenceStore();
  const {root, files} = await setup({storage});
  const host = option(root, 'Hostname');
  assert.equal(host.checked, true);
  find(root, 'Sort by Hostname').listeners.click();
  host.checked = false;
  host.listeners.change();
  assert.equal(rowFor(root, 'eth0').children[1].hidden, true);
  assert.equal(find(root, 'Sort interfaces by').value, '-1');
  assert.ok(order(root).includes('eth0'));
  const resize = find(root, 'Resize Download');
  resize.listeners.keydown({key: 'Home', preventDefault() {}});
  resize.listeners.keydown({key: 'ArrowRight', preventDefault() {}});
  assert.equal(resize.attributes['aria-valuenow'], '88');
  assert.equal(resize.attributes['aria-valuetext'], '88 pixels');
  const next = await createView('dashboard-native', files, {storage}).render();
  assert.equal(option(next, 'Hostname').checked, false);
  assert.equal(rowFor(next, 'eth0').children[1].hidden, true);
  assert.equal(find(next, 'Resize Download').attributes['aria-valuenow'], '88');
  const reset = next.walk().find(node => node.className === 'reset-widths');
  reset.listeners.click();
  assert.equal(reset.disabled, true);
  assert.equal(storage.getItem('netdiag.portColumnWidths'), '[]');
  const show = option(next, 'Hostname');
  show.checked = true;
  show.listeners.change();
  assert.equal(rowFor(next, 'eth0').children[1].hidden, false);
});

test('dashboard pause holds Performance across an in-flight history read while the port table stays live', async () => {
  let wait = null;
  let resolveRead;
  const {view, root, advance, files} = await setup({exec: ([command, metric, port, scope, window]) => {
    if(command!=='port-series')return {code:1};
    const at=files[liveFile].at;
    const history={code:0,stdout:JSON.stringify({
      at,metric,port,scope,profile:files[paths.config],generation:'traffic',
      start:at-Number(window),step:1,lanes:[{name:port,rows:[]}],
    })};
    if(!wait)return history;
    return new Promise(resolve=>{resolveRead=()=>resolve(history);});
  }});
  await find(root, 'View history for eth0').listeners.click();
  const graph = find(root, 'Historical chart');
  const peak = () => graph.walk().filter(node => node.attributes.class === 'axis-rate').at(-1).textContent;
  assert.equal(peak(), '2 Mb/s');
  const graphTimer = [...view.timers].find(([, seconds]) => seconds === 1)[0];
  advance('eth0', [70, 50, 70, 50], 6);
  wait = true;
  const pending = graphTimer();
  await new Promise(resolve => setImmediate(resolve));
  const toggle = find(root, 'Live dashboard updates');
  toggle.listeners.click();
  assert.deepEqual([...view.timers.values()], [2]);
  assert.equal(toggle.attributes['aria-pressed'], 'false');
  resolveRead();
  await pending;
  assert.equal(peak(), '2 Mb/s');
  await view.tick();
  assert.equal(rowFor(root, 'eth0').children[3].textContent, '70 Mb/s');
  assert.equal(toggle.attributes['aria-pressed'], 'false');
  assert.equal(peak(), '2 Mb/s');
  wait = false;
  await toggle.listeners.click();
  assert.equal(toggle.attributes['aria-pressed'], 'true');
  assert.equal(peak(), '70 Mb/s');
  assert.deepEqual([...view.timers.values()].sort(), [1, 2]);
});
