'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {createView, fsError, paths, profile} = require('./harness.js');

// These tests deliberately use old, unsplit interface byte counters.
const combinedTraffic = {storage:{getItem:key=>key==='netdiag.trafficScope'?'Both':null}};
const timestamp = Math.floor(Date.now() / 1000);
const probe = () => ({sent: 5, received: 5, avg_ms: 5, jitter_ms: 0, loss_pct: 0});
const port = () => ({up: true, mbps: 1000, duplex: 'full'});

function report() {
  return {
    schema: 1, host: 'router', ts: timestamp, active: {}, events: [], profile,
    sample: {
      wan_interface: 'eth0',
      ports: {eth0: port(), eth1: port()},
      route4: true,
      route6: false,
      probes: {cf: probe(), google: probe()},
      dns: {openwrt: {ok: true}, google: {ok: true}, cloudflare: {ok: true}},
      system: {},
    },
  };
}

const running = {state: 'running', ts: timestamp, message: '', profile};
const dashboardLabel = root => root.walk().find(node => node.attributes.role === 'status').textContent;

test('states report configuration, registration, sample freshness, and recovery separately', async () => {
  const files = {[paths.config]: profile, [paths.service]: {...running, state: 'starting'}};
  const view = createView('dashboard-native', files);
  const root = await view.render();
  assert.doesNotMatch(root.visibleText, /Monitoring enabled in settings|Open settings/);
  assert.equal(dashboardLabel(root), 'Collector starting');

  files[paths.service] = {...running, state: 'waiting', message: 'Waiting for eth1 to join br-lan.'};
  await view.tick();
  assert.equal(dashboardLabel(root), 'Collector waiting');
  assert.match(root.visibleText, /Waiting for eth1/);

  files[paths.service] = {...running, state: 'error', message: 'Service registration failed.'};
  await view.tick();
  assert.equal(dashboardLabel(root), 'Collector failed');
  assert.match(root.visibleText, /Service registration failed/);

  files[paths.service] = running;
  await view.tick();
  assert.equal(dashboardLabel(root), 'Waiting for readings');

  files[paths.status] = {...report(), ts: timestamp - 240};
  await view.tick();
  assert.equal(dashboardLabel(root), 'Stale data');

  files[paths.status] = report();
  await view.tick();
  assert.equal(dashboardLabel(root), 'Operational');

  files[paths.service] = {...running, ts: timestamp - 240};
  await view.tick();
  assert.equal(dashboardLabel(root), 'Collector status stale');

  delete files[paths.service];
  await view.tick();
  assert.equal(dashboardLabel(root), 'Collector status unavailable');

  files[paths.config] = {...profile, enabled: false};
  files[paths.service] = {...running, state: 'disabled', ts: timestamp - 240, profile: files[paths.config]};
  await view.tick();
  assert.equal(dashboardLabel(root), 'Monitoring disabled');
  assert.doesNotMatch(root.visibleText, /Collector stopped/);
  assert.doesNotMatch(root.visibleText, /WAN link|status stale/);
});

test('distinguishes malformed, missing, denied, and unreadable configurations', async () => {
  const errors = [
    ['{', 'Invalid configuration'],
    [{enabled: false}, 'Invalid configuration'],
    [{...profile, nvme_controller: 42}, 'Invalid configuration'],
    [fsError('NoDataError'), 'Invalid configuration'],
    [fsError('NotFoundError'), 'Configuration missing'],
    [fsError('PermissionError'), 'Configuration access denied'],
    [fsError('TimeoutError'), 'Configuration unavailable'],
  ];
  for (const [config, expected] of errors) {
    const files = {[paths.config]: config, [paths.service]: running, [paths.status]: report()};
    const view = createView('dashboard-native', files);
    const root = await view.render();
    assert.equal(dashboardLabel(root), expected);
    assert.doesNotMatch(root.visibleText, /Open settings/);
    assert.doesNotMatch(root.visibleText, /Monitoring disabled/);
    files[paths.config] = profile;
    await view.tick();
    assert.equal(dashboardLabel(root), 'Operational');
  }
});

test('waits for matching readings when the saved native profile changes', async () => {
  const chart = {version: 2, start: timestamp, at: timestamp, slots: 288, step: 300, rows: [], profile};
  const files = {[paths.config]: profile, [paths.status]: report(), [paths.service]: running, [paths.chart]: chart};
  const view = createView('dashboard-native', files);
  const root = await view.render();
  assert.equal(dashboardLabel(root), 'Operational');

  files[paths.config] = {...profile, storage: 'disk', lan_uplink: 'eth2', monitored_interfaces: ['eth0', 'eth2']};
  await view.tick();
  assert.equal(dashboardLabel(root), 'Waiting for collector status');
  assert.match(root.visibleText, /Waiting for a chart summary for the saved settings/);
  assert.doesNotMatch(root.visibleText, /WAN link|Updated/);

  const reported = Object.fromEntries(Object.entries(files[paths.config]).reverse());
  files[paths.service] = {...running, profile: reported};
  delete files[paths.status].profile;
  await view.tick();
  assert.equal(dashboardLabel(root), 'Waiting for readings');
  assert.match(root.visibleText, /Waiting for the first sample collected with the saved settings/);

  const next = {...report(), profile: reported};
  next.sample.ports.eth2 = port();
  files[paths.status] = next;
  files[paths.chart] = {...chart, profile: reported};
  await view.tick();
  assert.equal(dashboardLabel(root), 'Operational');
  assert.match(root.visibleText, /eth2 · Full duplex/);
  assert.doesNotMatch(root.visibleText, /Waiting for a chart summary/);
});

test('warns on isolated loss, half duplex and missing probe output before an incident opens', async () => {
  const reading = report();
  const files = {[paths.config]: profile, [paths.status]: reading, [paths.service]: running};
  const view = createView('dashboard-native', files);
  const root = await view.render();
  assert.equal(dashboardLabel(root), 'Operational');

  reading.ts++;
  Object.assign(reading.sample.probes.cf, {received: 0, loss_pct: 100});
  await view.tick();
  assert.equal(dashboardLabel(root), 'Degraded readings');
  assert.match(root.visibleText, /50\s*%/);
  assert.match(root.visibleText, /5 of 10 WAN replies/);

  reading.ts++;
  reading.sample.probes.cf = probe();
  reading.sample.ports.eth0.duplex = 'half';
  await view.tick();
  assert.equal(dashboardLabel(root), 'Degraded readings');
  assert.match(root.visibleText, /Check speed \/ duplex/);

  for (const unavailable of [undefined, {sent: 0, received: 0}]) {
    reading.ts++;
    reading.sample.ports.eth0.duplex = 'full';
    reading.sample.probes.cf = unavailable;
    await view.tick();
    assert.equal(dashboardLabel(root), 'Degraded readings');
    assert.match(root.visibleText, /IPv4 probe results incomplete/);
    assert.doesNotMatch(root.visibleText, /WAN replies/);
  }

  reading.ts++;
  reading.sample.probes.cf = probe();
  reading.active.ipv4_outage = {message: 'Confirmed IPv4 outage', since: timestamp};
  await view.tick();
  assert.equal(dashboardLabel(root), '1 active incident');
  assert.match(root.visibleText, /Confirmed IPv4 outage/);

  reading.ts++;
  reading.active = {};
  await view.tick();
  assert.equal(dashboardLabel(root), 'Operational');
});

test('surfaces derived state recovery and suspended history while displaying current readings', async () => {
  const reading = {...report(), history: {mode: 'disk', status: 'disk_floor'}, state_recovered_at: timestamp};
  const chart = {version: 2, start: timestamp, at: timestamp, slots: 288, step: 300, rows: [], index_recovered_at: timestamp, profile};
  const files = {[paths.config]: profile, [paths.status]: reading, [paths.service]: running, [paths.chart]: chart};
  const view = createView('dashboard-native', files);
  const root = await view.render();
  assert.equal(dashboardLabel(root), 'Operational');
  assert.match(root.visibleText, /History writes are paused/);
  assert.match(root.visibleText, /Collector baselines rebuilt/);
  assert.match(root.visibleText, /Chart index rebuilt/);

  reading.history.status = 'unavailable';
  await view.tick();
  assert.match(root.visibleText, /configured disk storage is unavailable/);

  reading.history.status = 'recording';
  await view.tick();
  assert.doesNotMatch(root.visibleText, /History writes are paused/);
});

test('legacy dashboard displays live status without the native service file or settings link', async () => {
  const files = {
    [paths.legacyConfig]: {hostname: 'router', ...profile},
    [paths.legacyStatus]: report(),
  };
  const view = createView('dashboard-legacy', files);
  const root = await view.render();
  assert.equal(dashboardLabel(root), 'Operational');
  assert.ok(!view.calls.some(call => call[1] === paths.service));
  files[paths.legacyConfig] = fsError('PermissionError');
  await view.tick();
  assert.equal(dashboardLabel(root), 'Configuration access denied');
  assert.doesNotMatch(root.visibleText, /Open settings/);
});

const select = (root, name) => root.walk().find(node =>
  node.tagName === 'select' && node.attributes['aria-label'] === name);
const action = (root, name) => root.walk().find(node => node.tagName === 'button' && node.textContent === name);
const change = (field, value) => {
  field.value = value;
  return field.listeners.change();
};
const chooseRate = (root, label, format, scale) => {
  const family = select(root, label + ' format');
  if (family.value !== format) change(family, format);
  const magnitude = select(root, label + ' scale');
  if (magnitude.value !== scale) return change(magnitude, scale);
};
const firstPort = root => root.walk().find(node => node.tagName === 'tbody').children[0];
const rateColumn = (root, index = 3) => {
  const cell = firstPort(root).children[index];
  return (cell.walk().find(node => node.className === 'flow-rate') || cell).textContent;
};

test('traffic units cover link rates, RX/TX, speed tests, incidents, charts and tooltip values', async () => {
  const config = {...profile, speedtest_enabled: true};
  const reading = {...report(), profile: config, latest_speedtest: {ok: true, download_mbps: 80, upload_mbps: 8}};
  Object.assign(reading.sample.ports.eth0, {mbps: 80, rx_mbps: 80, tx_mbps: 8});
  reading.events = [{message: 'WAN eth0 expected 80 Mbps full duplex, observed 8 full', ts: timestamp, action: 'open'}];
  const row = Array(24).fill(null);
  Object.assign(row, {0: timestamp, 1: 1, 2: 0, 3: 0, 13: 9, 14: 15, 15: 11, 16: 80, 17: 8, 22: 3.5, 23: 4});
  const chart = {version: 2, start: timestamp - 300, at: timestamp, slots: 2, step: 300, rows: [row], profile: config};
  const files = {[paths.config]: config, [paths.status]: reading, [paths.service]: {...running, profile: config}, [paths.chart]: chart};
  const view = createView('dashboard-native', files);
  const root = await view.render();
  assert.match(root.visibleText, /Diagnostic Dashboard/);
  assert.equal(root.walk().find(node => node.tagName === 'a'), undefined);
  const rates = [
    ['db', '1', 'kb/s', '80,000'], ['dB', '1', 'KB/s', '10,000'],
    ['db', '2', 'Mb/s', '80'], ['dB', '2', 'MB/s', '10'],
    ['db', '3', 'Gb/s', '0.08'], ['dB', '3', 'GB/s', '0.01'],
  ];
  action(root, 'Traffic').listeners.click();
  for (const [format, scale, unit, expected] of rates) {
    chooseRate(root, 'Traffic', format, scale);
    chooseRate(root, 'Link speed', format, scale);
    assert.equal(rateColumn(root), expected);
    assert.equal(rateColumn(root, 2), expected + ' ' + unit);
    assert.equal(firstPort(root).children[3].textContent, expected + ' ' + unit);
    assert.match(root.visibleText, /Download\s+Upload/);
    assert.ok(root.visibleText.includes('expected ' + expected + ' ' + unit));
    const metrics = root.walk().filter(node => node.className === 'metric');
    assert.equal(metrics[4].textContent, expected + unit);
    assert.equal(metrics[6].textContent, expected + unit);
    const plot = root.walk().find(node => node.className === 'plot');
    assert.equal(plot.children[0].attributes['aria-label'], 'Traffic in ' + unit);
    plot.onkeydown({key: 'End', preventDefault() {}});
    assert.ok(plot.visibleText.includes(expected + ' ' + unit));
  }
  assert.equal(rateColumn(root, 4), '0.001');
  action(root, 'DNS').listeners.click();
  const dns = root.walk().find(node => node.className === 'plot');
  dns.onkeydown({key: 'End', preventDefault() {}});
  for (const [target, time] of [['openwrt.org', 9], ['google.com', 15], ['cloudflare.com', 11]]) {
    assert.ok(dns.visibleText.includes(target));
    assert.ok(dns.visibleText.includes(time + ' ms'));
  }
  assert.equal(action(root, 'Latency IPv6'), undefined);
  action(root, 'Latency').listeners.click();
  action(root, 'IPv6').listeners.click();
  const plot = root.walk().find(node => node.className === 'plot');
  assert.equal(plot.children[0].attributes['aria-label'], 'Latency IPv6 in ms');
  plot.onkeydown({key: 'End', preventDefault() {}});
  assert.match(plot.visibleText, /3.5 ms/);
});

test('the Units popover preserves scale across formats and restores preferences after a conflict', async () => {
  const path = '/etc/netdiag/display.json';
  const reading = report();
  reading.sample.ports.eth0.rx_mbps = 80;
  const files = {[paths.config]: profile, [paths.status]: reading, [paths.service]: running,
    [path]: {trafficUnit: 'Mb/s', linkUnit: 'GB/s'}};
  const root = await createView('dashboard-native', files, {write: true, exec([command, body]) {
    assert.equal(command, 'preferences');
    assert.deepEqual(JSON.parse(body), {changes: {trafficUnit: 'MiB/s'}, expected: {trafficUnit: 'Mb/s'}});
    files[path].trafficUnit = 'auto-binary-bits';
    files[path].linkUnit = 'auto-bits';
    return {code: 2, stderr: 'Preferences changed elsewhere.'};
  }}).render();
  const format = select(root, 'Traffic format');
  const scale = select(root, 'Traffic scale');
  const previews = () => root.walk().filter(node => node.tagName === 'output').map(node => node.textContent);
  assert.deepEqual(format.children.map(node => node.textContent),
    ['Decimal bits', 'Decimal bytes', 'Binary bits', 'Binary bytes']);
  assert.deepEqual(scale.children.map(node => node.textContent), ['Auto', 'b/s', 'kb/s', 'Mb/s', 'Gb/s', 'Tb/s']);
  assert.equal(format.value, 'db');
  assert.equal(scale.value, '2');
  assert.deepEqual(previews(), ['80 Mb/s', '0.125 GB/s']);
  const save = change(format, 'iB');
  assert.equal(scale.value, '2');
  assert.deepEqual(scale.children.map(node => node.textContent), ['Auto', 'B/s', 'KiB/s', 'MiB/s', 'GiB/s', 'TiB/s']);
  assert.equal(previews()[0], '9.537 MiB/s');
  await save;
  assert.equal(format.value, 'ib');
  assert.equal(scale.value, 'auto');
  assert.deepEqual(scale.children.map(node => node.textContent), ['Auto', 'b/s', 'Kib/s', 'Mib/s', 'Gib/s', 'Tib/s']);
  assert.equal(previews()[0], '76.29 Mib/s');
  assert.equal(rateColumn(root), '76.29');
  assert.equal(select(root, 'Link speed format').value, 'db');
  assert.equal(select(root, 'Link speed scale').value, 'auto');
  assert.equal(previews()[1], '1 Gb/s');
});

test('Live toggle pauses and resumes the dashboard, independently of port refresh', async () => {
  const saved = new Map([['netdiag.refreshSeconds','0']]);
  const storage = {setItem: (k, v) => saved.set(k, v), getItem: k => saved.get(k)};
  const files = {[paths.config]: profile, [paths.status]: report(), [paths.service]: running};
  const preferences='/etc/netdiag/display.json';
  const view = createView('dashboard-native', files, {storage,write:true,exec(args){
    assert.equal(args[0],'preferences');
    const next=JSON.parse(args[1]);
    files[preferences]={...files[preferences],...next.changes};
    return {code:0,stdout:JSON.stringify(files[preferences])};
  }});
  const root = await view.render();
  assert.deepEqual([...view.timers.values()].sort(), [2,5]);
  const toggle = namedButton(root,'Live dashboard updates');
  const ports = select(root, 'Interface refresh interval');
  assert.equal(select(root, 'Live refresh interval'),undefined);
  assert.deepEqual(ports.children.map(node => node.textContent),
    ['Off', '1s', '2s', '3s', '5s', '10s', '15s', '30s', '60s']);
  await toggle.listeners.click();
  assert.equal(toggle.textContent,'Paused');
  change(ports, '3');
  await new Promise(setImmediate);
  assert.deepEqual([...view.timers.values()], [3]);
  const before = view.calls.length;
  await view.tick();
  assert.deepEqual(view.calls.slice(before), [['read', paths.traffic]]);
  change(ports, '0');
  await new Promise(setImmediate);
  const calls = view.calls.length;
  await view.tick();
  assert.equal(view.calls.length, calls);
  await toggle.listeners.click();
  assert.ok(view.calls.length > calls);
  assert.deepEqual([...view.timers.values()], [5]);
  chooseRate(root, 'Traffic', 'dB', '3');
  await new Promise(setImmediate);
  const next = createView('dashboard-native', files, {storage});
  const again = await next.render();
  assert.equal(select(again, 'Traffic format').value, 'dB');
  assert.equal(select(again, 'Traffic scale').value, '3');
  assert.deepEqual([...next.timers.values()],[5]);
});

test('short live intervals use successive byte counters safely while the probe report stays unchanged', async () => {
  const reading = report();
  reading.sample.ports.eth0.rx_mbps = 2;
  const counters = (ts, rx, tx) => ({ts, ports: {eth0: {rx_bytes: rx, tx_bytes: tx}}, profile});
  const files = {[paths.config]: profile, [paths.status]: reading, [paths.service]: running,
    [paths.traffic]: counters(timestamp - 10, 1000, 2000)};
  const view = createView('dashboard-native', files);
  const root = await view.render();
  assert.equal(rateColumn(root), '2');
  const firstRow = firstPort(root);
  files[paths.traffic] = counters(timestamp - 5, 5001000, 627000);
  await view.tick();
  assert.equal(firstPort(root), firstRow);
  assert.equal(rateColumn(root), '8');
  assert.equal(rateColumn(root, 4), '1');
  assert.doesNotMatch(root.visibleText, /Rates over the last 5 s/);
  await view.tick();
  assert.equal(rateColumn(root), '8');
  files[paths.traffic] = counters(timestamp, 0, 627000);
  await view.tick();
  assert.equal(rateColumn(root), '—');
  assert.equal(rateColumn(root, 4), '0');
  files[paths.traffic] = {...counters(timestamp + 5, 5000000, 627000), profile: {...profile, storage: 'disk'}};
  await view.tick();
  assert.equal(rateColumn(root), '2');
  assert.doesNotMatch(root.visibleText, /Rates over the last/);
});

test('optional uplink, virtual interfaces, detected hosts and per-port overrides coexist', async () => {
  const config = {...profile, lan_uplink: '', lan_bridge: '', retention_bytes: null, retention_count: null,
    monitored_interfaces: ['eth0', 'br-lan', 'eth0.10', 'lo', 'phy0-ap0'],
    port_names: {'br-lan': 'Kitchen switch', eth0: 'ISP cable'}};
  const reported = {...config, port_names: {eth0: 'ISP cable', 'br-lan': 'Kitchen switch'}};
  const reading = {...report(), profile: reported,
    port_hosts: {eth0: ['provider'], 'br-lan': ['router'], 'eth0.10': ['tv', 'soundbar']}};
  reading.sample.ports['br-lan'] = {up: true, mbps: null, duplex: null};
  const files = {[paths.config]: config, [paths.status]: reading, [paths.service]: {...running, profile: reported}};
  const view = createView('dashboard-native', files);
  const root = await view.render();
  assert.equal(dashboardLabel(root), 'Operational');
  assert.doesNotMatch(root.visibleText, /LAN uplink|provider|Speed unavailable|No link reading/);
  assert.match(root.visibleText, /Kitchen switch/);
  assert.match(root.visibleText, /ISP cable/);
  assert.match(root.visibleText, /tv, soundbar/);
  assert.match(root.visibleText, /lo\s+Unknown/);
  assert.match(root.visibleText, /phy0-ap0/);
  files[paths.config] = {...config, monitored_interfaces: ['eth0'], port_names: {}};
  files[paths.status] = {...reading, profile: files[paths.config]};
  files[paths.service] = {...running, profile: files[paths.config]};
  await view.tick();
  assert.equal(dashboardLabel(root), 'Operational');
  assert.match(root.visibleText, /provider/);
  assert.doesNotMatch(root.visibleText, /Kitchen switch/);
});

test('small traffic values remain measurable and blocked browser storage does not block refresh', async () => {
  const blocked = () => { throw new Error('Storage disabled'); };
  const reading = report();
  Object.assign(reading.sample.ports.eth0, {rx_mbps: 0.000008, tx_mbps: null});
  const files = {[paths.config]: profile, [paths.service]: running, [paths.status]: reading};
  const view = createView('dashboard-native', files, {storage: {getItem: blocked, setItem: blocked}});
  const root = await view.render();
  chooseRate(root, 'Traffic', 'dB', '3');
  await view.tick();
  assert.deepEqual([...view.timers.values()].sort(), [2,5]);
  assert.equal(rateColumn(root), '0.000000001');
  assert.equal(rateColumn(root, 4), '—');
});

test('retention warnings identify a paused or rejected write without hiding live readings', async () => {
  const reading = report();
  const files = {[paths.config]: profile, [paths.service]: running, [paths.status]: reading};
  const view = createView('dashboard-native', files);
  const root = await view.render();
  for (const [status, text] of [
    ['storage_full', /available storage is low/],
    ['retention_error', /retention policy could not be applied/],
    ['sample_too_large', /exceeds the history size limit/],
  ]) {
    reading.history = {status};
    await view.tick();
    assert.match(root.visibleText, text);
    assert.match(root.visibleText, /WAN link/);
  }
});

test('live rates tolerate 30s router clock skew and expire frozen snapshots at every cadence', async t => {
  let now = timestamp;
  t.mock.method(Date, 'now', () => now * 1000);
  for (const interval of [1, 2, 3, 5, 10, 15, 30, 60, 0]) {
    now = timestamp;
    const reading = {...report(), ts: now - 30};
    reading.sample.ports.eth0.rx_mbps = 3;
    const counters = {ts: now - 30, profile, ports: {eth0: {rx_bytes: 0, tx_bytes: 0}}};
    const files = {[paths.config]: profile, [paths.status]: reading, [paths.service]: running,
      [paths.traffic]: counters};
    const view = createView('dashboard-native', files);
    const root = await view.render();
    change(select(root, 'Interface refresh interval'), String(interval));
    const manual = root.walk().find(node => node.attributes['aria-label']==='Refresh interface rates');
    const refresh = () => interval ? view.tick() : manual.listeners.click();
    if (!interval) await refresh();
    const elapsed = interval || 5;
    now += elapsed;
    counters.ts += elapsed;
    counters.ports.eth0.rx_bytes += elapsed * 1000000;
    await refresh();
    assert.equal(rateColumn(root), '8');
    assert.equal(dashboardLabel(root), 'Operational');
    now += Math.max(15, elapsed);
    await refresh();
    assert.equal(rateColumn(root), '3');
    assert.doesNotMatch(root.visibleText, /Rates over the last/);
  }
});

test('turning off refresh immediately retires the live rate and a long pause invalidates its baseline', async t => {
  let now = timestamp;
  t.mock.method(Date, 'now', () => now * 1000);
  const reading = report();
  reading.sample.ports.eth0.rx_mbps = 2;
  const counters = {ts: now, profile, ports: {eth0: {rx_bytes: 0, tx_bytes: 0}}};
  const files = {[paths.config]: profile, [paths.status]: reading, [paths.service]: running,
    [paths.traffic]: counters};
  const view = createView('dashboard-native', files);
  const root = await view.render();
  async function advance(seconds) {
    now += seconds;
    counters.ts += 5;
    counters.ports.eth0.rx_bytes += 5000000;
    await view.tick();
  }
  await advance(5);
  assert.equal(rateColumn(root), '8');
  await advance(95);
  assert.equal(rateColumn(root), '2');
  await advance(5);
  assert.equal(rateColumn(root), '8');
  change(select(root, 'Interface refresh interval'), '0');
  assert.equal(rateColumn(root), '2');
  assert.deepEqual([...view.timers.values()], [5]);
});

test('automatic scales, directions and diagnostic counters survive unit and live updates', async () => {
  const reading = report();
  const files = {[paths.config]:profile,[paths.service]:running,[paths.status]:reading};
  const delta = {rx_crc_errors:3,rx_missed_errors:6,rx_errors:4,tx_errors:7,rx_dropped:5,tx_dropped:8,carrier_changes:9};
  Object.assign(reading.sample.ports.eth0, {rx_mbps:8000,tx_mbps:0.5,delta});
  Object.assign(reading.sample.ports.eth1, {rx_mbps:0.00008,tx_mbps:80,delta});
  files[paths.traffic] = {ts: timestamp-5, ports:{eth1:{rx_bytes:0,tx_bytes:0}}, profile};
  const view = createView('dashboard-native', files, combinedTraffic);
  const root = await view.render();
  const ports = () => root.walk().find(node=>node.tagName==='tbody').children.map(tr=>tr.children.map(td=>td.textContent));
  assert.equal(select(root,'Traffic format').value,'db');
  assert.equal(select(root,'Traffic scale').value,'auto');
  assert.deepEqual(ports()[0].slice(3), ['8 Gb/s','500 kb/s','3','6','4 / 7','5 / 8','9']);
  assert.deepEqual(ports()[1].slice(3,5), ['80 Mb/s','80 b/s']);
  files[paths.traffic].ts += 5;
  files[paths.traffic].ports.eth1 = {rx_bytes:625000,tx_bytes:5000000};
  await view.tick();
  assert.deepEqual(ports()[1].slice(3,5), ['8 Mb/s','1 Mb/s']);
  const bytes = {...profile, traffic_auto_base:'bytes'};
  files[paths.config]=files[paths.status].profile=bytes;
  files[paths.service]={...running,profile:bytes};
  await view.tick();
  assert.deepEqual(ports()[0].slice(3,5), ['1 GB/s','62.5 KB/s']);
  assert.deepEqual(ports()[1].slice(3,5), ['10 MB/s','10 B/s']);
});

test('family switch selects all protocol charts while leaving shared metrics alone', async () => {
  const row=Array(36).fill(null);
  Object.assign(row,{0:timestamp,1:5,2:0,3:0,4:10,7:2,10:1,13:4,16:1125,17:8,18:52,
    22:22,24:3,26:7,28:8,31:1,32:2,33:4,34:3,35:5});
  const chart={version:3,start:timestamp-300,at:timestamp,slots:2,step:300,rows:[row],profile};
  const files={[paths.config]:profile,[paths.service]:running,[paths.status]:report(),[paths.chart]:chart};
  const view=createView('dashboard-native', files);
  const root=await view.render();
  const plot=root.walk().find(node=>node.className==='plot');
  const inspect=(tab,expected)=>{
    action(root,tab).listeners.click();
    plot.onkeydown({key:'End', preventDefault() {}});
    assert.ok(plot.visibleText.includes(expected),plot.visibleText);
  };
  inspect('Latency','10 ms');
  action(root,'IPv6').listeners.click();
  inspect('Latency','22 ms');
  inspect('Jitter','3 ms');
  inspect('Loss','7 %');
  assert.match(root.visibleText,/Both IPv6 targets failed in 1 of 4 checks/);
  inspect('DNS','8 ms');
  assert.match(root.visibleText,/All three DNS targets failed in 2 of 3 checks/);
  inspect('Traffic','1.125 Gb/s');
  assert.equal(plot.children[0].attributes['aria-label'],'Traffic in Gb/s');
  inspect('Temperature','52 °C');
  action(root,'IPv4').listeners.click();
  inspect('DNS','4 ms');
  inspect('Loss','1 %');
  inspect('Jitter','2 ms');
});

test('rolling loss and DNS use real response counts and keep the latest pings separate',async()=>{
  const r=report();
  const last=[true,true,false,true,true];
  r.sample.probes.cf.last_replies=last;
  r.sample.probes.google.last_replies=last.map(()=>true);
  const stats=(sent,received)=>({sent,received,avg_ms:12,jitter_ms:.35,loss_pct:100*(sent-received)/sent});
  const minute=n=>({minutes:n,probes:{cf:stats(60*n,60*n-1),google:stats(60*n,60*n)},
    dns:Object.fromEntries(['openwrt','google','cloudflare'].map(k=>[k,{sent:6*n,received:6*n,elapsed_ms:10}])),
    dns6:{google:{sent:0,received:0,nodata:6*n}}});
  r.windows={1:minute(1),5:minute(5)};
  const root=await createView('dashboard-native',{[paths.config]:profile,[paths.service]:running,[paths.status]:r}).render();
  assert.match(root.visibleText,/599 of 600 WAN replies/);
  assert.match(root.visibleText,/90 of 90 lookups/);
  assert.match(root.visibleText,/9 of 10 replies · 10% loss/);
  assert.match(root.visibleText,/0.17\s*%/);
  await change(select(root,'Health summary window'),'1');
  assert.match(root.visibleText,/119 of 120 WAN replies/);
  assert.match(root.visibleText,/18 of 18 lookups/);
  action(root,'IPv6').listeners.click();
  assert.match(root.visibleText,/No IPv6 WAN route/);
  assert.match(root.visibleText,/No AAAA record/);
  assert.doesNotMatch(root.visibleText,/119 of 120|9 of 10 replies/);
});

test('partial live counter pairs preserve prior rates on other ports and keep resets unavailable', async () => {
  const reading = report();
  Object.assign(reading.sample.ports.eth0, {rx_mbps:80, tx_mbps:8});
  Object.assign(reading.sample.ports.eth1, {rx_mbps:2, tx_mbps:20});
  const counter = 90071992547409930n;
  const traffic = (ts, rx, tx) => ({ts, profile, ports:{eth1:{rx_bytes:String(rx), tx_bytes:String(tx)}}});
  const files = {[paths.config]:profile, [paths.service]:running, [paths.status]:reading,
    [paths.traffic]:traffic(timestamp - 5, counter, counter)};
  const view = createView('dashboard-native', files, combinedTraffic);
  const root = await view.render();
  const rates = () => root.walk().find(node => node.tagName === 'tbody').children.map(row =>
    row.children.slice(3, 5).map(cell => cell.textContent));
  files[paths.traffic] = traffic(timestamp, counter + 625000n, counter + 5000000n);
  await view.tick();
  assert.deepEqual(rates(), [['80 Mb/s', '8 Mb/s'], ['8 Mb/s', '1 Mb/s']]);
  assert.match(root.visibleText, /Using the previous sample/);
  files[paths.traffic] = traffic(timestamp + 5, 5n, counter + 10000000n);
  await view.tick();
  assert.deepEqual(rates(), [['80 Mb/s', '8 Mb/s'], ['8 Mb/s', '—']]);
  files[paths.traffic] = traffic(timestamp + 10, 4n, 4n);
  await view.tick();
  assert.deepEqual(rates(), [['80 Mb/s', '8 Mb/s'], ['—', '—']]);
});

test('identical automatic chart refreshes retain the legend buttons and active tooltip', async t => {
  let now = timestamp;
  t.mock.method(Date, 'now', () => now * 1000);
  const row = Array(36).fill(null);
  Object.assign(row, {0:timestamp, 1:1, 4:10, 5:11});
  const chart = {version:3, start:timestamp - 300, at:timestamp - 120, slots:2, step:300, rows:[row], profile};
  const files = {[paths.config]:profile, [paths.service]:running, [paths.status]:report(), [paths.chart]:chart};
  const view = createView('dashboard-native', files);
  const root = await view.render();
  action(root, 'Latency').listeners.click();
  const legend = root.walk().find(node => node.className === 'legend');
  const focused = legend.children[0];
  const plot = root.walk().find(node => node.className === 'plot');
  plot.onkeydown({key:'End', preventDefault() {}});
  const tooltip = plot.walk().find(node => node.className === 'tip');
  const reads = view.calls.length;
  now += 1;
  await view.tick();
  assert.ok(!view.calls.slice(reads).some(([, path]) => path === paths.chart));
  now += 4;
  await view.tick();
  assert.ok(view.calls.slice(reads).some(([, path]) => path === paths.chart));
  assert.equal(legend.children[0], focused);
  assert.equal(plot.walk().find(node => node.className === 'tip'), tooltip);
  assert.equal(tooltip.hidden, false);
  assert.match(tooltip.visibleText, /10 ms/);
});

test('a stalled five-second stream cannot masquerade as fresh after a slow browser poll', async t => {
  let now=timestamp;
  t.mock.method(Date,'now',()=>now*1000);
  const reading=report();
  reading.sample.ports.eth0.rx_mbps=3;
  const counters={ts:timestamp-30,ports:{eth0:{rx_bytes:0,tx_bytes:0}},profile};
  const view=createView('dashboard-native',{[paths.config]:profile,[paths.status]:reading,
    [paths.service]:running,[paths.traffic]:counters});
  const root=await view.render();
  now+=60;
  counters.ts+=5;
  counters.ports.eth0.rx_bytes+=5000000;
  await view.tick();
  assert.equal(rateColumn(root),'3');
  assert.doesNotMatch(root.visibleText,/Rates over the last/);
});

test('partial DNS failures are visible while missing AAAA records remain neutral', async () => {
  const r=report();
  const noAnswer={sent:0,received:0,nodata:6,ok:null};
  r.sample.dns6={openwrt:noAnswer,google:noAnswer,cloudflare:noAnswer};
  const view=createView('dashboard-native',{[paths.config]:profile,[paths.status]:r,[paths.service]:running});
  const root=await view.render();
  assert.equal(dashboardLabel(root),'Operational');
  r.sample.dns.google={sent:6,received:5,ok:true};
  await view.tick();
  assert.match(root.visibleText,/DNS A check failed or unavailable/);
  assert.doesNotMatch(root.visibleText,/DNS AAAA check failed/);
  r.sample.dns6.google={sent:3,received:0,nodata:3,ok:false};
  await view.tick();
  assert.match(root.visibleText,/DNS AAAA check failed or unavailable/);
});

const namedButton = (root, name) => root.walk().find(n => n.tagName === 'button' && n.attributes['aria-label'] === name);
const portOrder = root => root.walk().find(n => n.tagName === 'tbody').children.map(tr =>
  tr.children[0].walk().find(n => n.tagName === 'strong').textContent);

test('sorting respects natural names, raw rates, counter direction, unknowns last and saved settings', async () => {
  const saved = new Map([['netdiag.trafficScope','Both']]);
  const storage = {setItem: (k, v) => saved.set(k, v), getItem: k => saved.get(k)};
  const config = {...profile, monitored_interfaces:['eth10','eth2','eth1','eth0']};
  const data = {...report(), profile:config,port_hosts:{eth10:['nas2'],eth2:['nas10'],eth1:['router']}};
  const delta = (rx,tx) => ({rx_errors:rx,tx_errors:tx,rx_dropped:tx,tx_dropped:rx});
  data.sample.ports.eth10 = {...port(),tx_mbps:1010,delta:delta(10,5)};
  data.sample.ports.eth2 = {...port(),tx_mbps:990,delta:delta(2,10)};
  data.sample.ports.eth1.delta = delta(12,null);
  const files = {[paths.config]:config,[paths.status]:data,[paths.service]:{...running,profile:config}};
  const root = await createView('dashboard-native',files,{storage}).render();
  const sort = key => namedButton(root,'Sort by '+key).listeners.click();
  assert.deepEqual(portOrder(root),config.monitored_interfaces);
  assert.doesNotMatch(root.visibleText,/Live sort|Re-sort/);
  assert.ok(namedButton(root,'Sort by CRC Errors'));
  sort('Interface');
  assert.deepEqual(portOrder(root),['eth0','eth1','eth2','eth10']);
  sort('Hostname');
  assert.deepEqual(portOrder(root),['eth10','eth2','eth1','eth0']);
  sort('Hostname');
  assert.deepEqual(portOrder(root),['eth1','eth2','eth10','eth0']);
  sort('Download');
  assert.deepEqual(portOrder(root),['eth10','eth2','eth0','eth1']);
  sort('Errors');
  assert.deepEqual(portOrder(root),['eth10','eth2','eth0','eth1']);
  change(select(root,'Counter used for sorting'),'rx');
  assert.deepEqual(portOrder(root),['eth1','eth10','eth2','eth0']);
  change(select(root,'Counter used for sorting'),'tx');
  assert.deepEqual(portOrder(root),['eth2','eth10','eth0','eth1']);
  const next = await createView('dashboard-native',files,{storage}).render();
  assert.deepEqual(portOrder(next),portOrder(root));
  assert.equal(select(next,'Counter used for sorting').value,'tx');
  change(select(next,'Sort interfaces by'),'8');
  assert.equal(select(next,'Counter used for sorting').value,'both');
  assert.deepEqual(portOrder(next),['eth10','eth2','eth0','eth1']);
  namedButton(next,'Reverse sort direction').listeners.click();
  assert.deepEqual(portOrder(next),['eth2','eth10','eth0','eth1']);
  action(next,'Reset order').listeners.click();
  assert.deepEqual(portOrder(next),config.monitored_interfaces);
});

test('fast poll reorders original rows through a wall clock jump and uses WAN capacity', async () => {
  const config={...profile,wan_download_mbps:100,wan_upload_mbps:50};
  const counters={profile:config,ts:timestamp,monotonic:20,ports:{eth0:{rx_bytes:0,tx_bytes:0},eth1:{rx_bytes:0,tx_bytes:0}}};
  const files={[paths.config]:config,[paths.status]:{...report(),profile:config},
    [paths.service]:{...running,profile:config},[paths.traffic]:counters};
  const view=createView('dashboard-native',files, combinedTraffic);
  const root=await view.render();
  const original=firstPort(root);
  namedButton(root,'Sort by Download').listeners.click();
  await namedButton(root,'Live dashboard updates').listeners.click();
  counters.ts-=3600;
  counters.monotonic++;
  counters.ports.eth1.tx_bytes=5000000;
  counters.ports.eth0.rx_bytes=1000000;
  await view.tick();
  assert.deepEqual(portOrder(root),['eth1','eth0']);
  assert.equal(rateColumn(root),'40');
  assert.match(original.children[3].textContent,/8 Mb\/s8%/);
  counters.monotonic++;
  counters.ports.eth0.rx_bytes+=12500000;
  await view.tick();
  assert.equal(firstPort(root),original);
  assert.match(firstPort(root).children[3].textContent,/100 Mb\/s100%/);
});

test('IPv6 AP can be reached without WAN IPv6 and has separate historical metrics', async () => {
  const config={...profile,access_point_ipv6:'fe80::51'};
  const data={...report(),profile:config};
  data.sample.probes.ap6={...probe(),avg_ms:0.35};
  const row=Array(40).fill(null);
  Object.assign(row,{0:timestamp,1:1,36:0.35,37:0.09,38:4.5});
  const chart={profile:config,version:3,step:300,slots:2,start:timestamp-300,at:timestamp,rows:[row]};
  const root=await createView('dashboard-native',{[paths.config]:config,[paths.status]:data,
    [paths.service]:{...running,profile:config},[paths.chart]:chart}).render();
  assert.equal(dashboardLabel(root),'Operational');
  action(root,'IPv6').listeners.click();
  assert.match(root.visibleText,/No IPv6 WAN route/);
  assert.match(root.visibleText,/Access point\s+5 \/ 5\s+0\.35 ms/);
  assert.match(root.textContent,/Access point · LAN\s*fe80::51/);
  for (const [mode,expected] of [['Latency','0.35 ms'],['Jitter','0.09 ms'],['Loss','4.5 %']]) {
    action(root,mode).listeners.click();
    const plot=root.walk().find(n=>n.className==='plot');
    plot.onkeydown({key:'End',preventDefault(){}});
    assert.ok(plot.visibleText.includes(expected));
  }
});

function incidentSeries([op,metric,port,scope,seconds]){
  if(op!=='port-series')return {code:1};
  const values={Traffic:[20,80],Faults:[5,6,7],Drops:[3,4]}[metric];
  const step=metric==='Traffic'?1:30;
  return {code:0,stdout:JSON.stringify({metric,port,scope,step,profile,start:timestamp-Number(seconds)+1,
    at:timestamp,lanes:[{name:port,rows:[[timestamp,step,...values]]}]})};
}

test('quarter-hour slicing, shared cursors, port directions and incident navigation', async () => {
  const start=timestamp-59*60;
  const rows=Array.from({length:60},(_,i)=>{
    const row=Array(40).fill(null);
    return Object.assign(row,{0:start+i*60,1:1,2:0,4:i,7:i+1,10:0,16:8,39:1});
  });
  const chart={version:3,profile,step:60,slots:60,start,at:timestamp,rows,probes4:60,
    ports:{eth1:[[timestamp,20,80,1,2,3,4,5,6,7,1000]]}};
  const event={key:'loss',since:timestamp-180,message:'Packet loss'};
  const reading={...report(),events:[{...event,action:'open',ts:event.since},{...event,action:'recovered',ts:timestamp}]};
  const files={[paths.config]:profile,[paths.status]:reading,[paths.service]:running,
    [paths.traffic]:{at:timestamp,ts:timestamp,generation:'demo',profile,seconds:1,
      ports:{eth1:{rates:[20,80,10,20]}}},
    '/tmp/netdiag-app/charts/hour.json':chart};
  const root=await createView('dashboard-native',files, {...combinedTraffic,exec:incidentSeries}).render();
  action(root, 'Latency').listeners.click();
  const find=cls=>root.walk().find(n=>n.className===cls);
  const ranges=select(root,'Chart range');
  await change(ranges,'15');
  assert.match(root.visibleText,/Both IPv4 targets failed in 0 of 15 checks/);
  change(select(root,'Compare with'),'Jitter');
  const inspect=(plot,key)=>plot.onkeydown({key,preventDefault(){}});
  inspect(find('plot'),'Home');
  assert.match(find('plot').visibleText,/45 ms/);
  assert.match(find('plot comparison').visibleText,/46 ms/);
  inspect(find('plot comparison'),'ArrowRight');
  assert.match(find('plot').visibleText,/46 ms/);
  await namedButton(root,'View history for eth1').listeners.click();
  const portPlot=find('plot');
  inspect(portPlot,'End');
  assert.match(portPlot.visibleText,/Download\s+80 Mb\/s\s+Upload\s+20 Mb\/s/);
  await action(root,'Faults').listeners.click();
  inspect(portPlot,'End');
  assert.match(portPlot.visibleText,/CRC Errors\s+5/);
  assert.equal(root.walk().filter(n=>n.className==='event').length,1);
  await find('event-time').listeners.click();
  assert.match(root.visibleText,/Recovered\s+Packet loss · 3 min/);
  assert.equal(ranges.value,'60');
  assert.equal(action(root,'Loss').attributes['aria-pressed'],'true');
  assert.match(find('plot').visibleText,/0 %/);
  const portEvent={key:'eth1_drops',since:timestamp,ts:timestamp,action:'open',message:'eth1 dropping packets'};
  const updated={...reading,events:[portEvent],active:{eth1_drops:portEvent}};
  const withLink=await createView('dashboard-native',{...files,[paths.status]:updated},{exec:incidentSeries}).render();
  await withLink.walk().find(n=>n.className==='event-time').listeners.click();
  assert.match(withLink.walk().find(n=>n.className==='plot').visibleText,/RX\s+3\s+TX\s+4/);
});

function measuredRow(ts, n=1) {
  const row=Array(42).fill(null);
  return Object.assign(row,{0:ts,1:n,2:0,3:0,4:5,5:6,10:0,11:0,26:0,27:0,
    31:0,32:0,33:n,34:n,35:n,39:n,
    40:Array(12).fill(n*60),41:Array(11).fill(n)});
}

test('matching hour views show the same WAN loss and exclude the LAN AP from both totals',async()=>{
  const config={...profile,access_point_ipv4:'192.0.2.5',rolling_minutes:60};
  const status={...report(),profile:config};
  const pair={sent:3600,received:3599};
  const coverage={loss:60,dns:60,latency:60,jitter:60};
  status.windows={60:{minutes:60,coverage:{4:coverage},probes:{cf:pair,google:pair}}};
  status.sample.probes.ap=probe();
  const start=timestamp-3540;
  const rows=Array.from({length:60},(_,i)=>measuredRow(start+i*60));
  rows[6][40][3]--;
  rows[45][40][1]--;
  rows[45][40][5]-=4;
  const chart={version:3,profile:config,step:60,slots:60,start,at:timestamp,rows,probes4:60};
  const root=await createView('dashboard-native',{[paths.config]:config,
    [paths.service]:{...running,profile:config},[paths.status]:status,
    '/tmp/netdiag-app/charts/hour.json':chart}).render();
  const range=minutes=>change(select(root,'Chart range'),String(minutes));
  const totals=()=>root.walk().find(n=>n.className==='tblwrap loss-summary');
  await range(60);
  action(root,'Loss').listeners.click();
  assert.match(root.visibleText,/Packet loss\s+0.028\s+%\s+7,198 of 7,200 WAN replies\s+· 2 lost/);
  assert.match(totals().visibleText,/Cloudflare\s+3,599 \/ 3,600\s+1\s+0.028%/);
  assert.match(totals().visibleText,/WAN total\s+7,198 \/ 7,200\s+2\s+0.028%/);
  assert.match(totals().visibleText,/AP · LAN\s+3,596 \/ 3,600\s+4\s+0.11%/);
  assert.match(root.visibleText,/All WAN pings lost · 0 of 60 checks/);
  assert.match(root.visibleText,/Peak loss · Cloudflare 1.67 % · Google 1.67 %/);
  await range(15);
  assert.match(totals().visibleText,/WAN total\s+1,799 \/ 1,800\s+1\s+0.056%/);
  action(root,'IPv6').listeners.click();
  assert.match(totals().visibleText,/WAN total\s+1,800 \/ 1,800\s+0\s+0%/);
  assert.doesNotMatch(totals().visibleText,/AP · LAN/);
});

test('loss totals distinguish tiny, unavailable, failed and expired measurements',async()=>{
  const expired=measuredRow(timestamp-300,5);
  expired[10]=expired[11]=null;
  expired[39]=expired[41][2]=0;
  expired[40].fill(0,0,6);
  const live=measuredRow(timestamp,5);
  live[40].splice(0,6,200000,199999,0,0,0,0);
  live[39]=0;
  live[41][2]=4;
  const chart={version:3,profile,step:300,slots:2,start:timestamp-300,at:timestamp,
    rows:[expired,live],probes4:0};
  const root=await createView('dashboard-native',{[paths.config]:profile,[paths.service]:running,
    [paths.status]:report(),[paths.chart]:chart}).render();
  action(root,'Loss').listeners.click();
  const plot=root.walk().find(n=>n.className==='plot');
  assert.match(root.visibleText,/4 samples\s+· Local time/);
  assert.match(root.visibleText,/Google\s+—\s+—\s+—/);
  assert.match(root.visibleText,/WAN total\s+Partial\s+199,999 \/ 200,000\s+1\s+<0.001%/);
  plot.onkeydown({key:'Home',preventDefault(){}});
  assert.match(plot.visibleText,/No sample/);
  assert.doesNotMatch(plot.visibleText,/5 samples/);
  plot.onkeydown({key:'End',preventDefault(){}});
  assert.match(plot.visibleText,/Cloudflare\s+<0.001 %/);
  assert.match(plot.visibleText,/4 samples/);
  action(root,'Latency').listeners.click();
  assert.match(root.visibleText,/10 samples\s+· Local time/);
});

test('coverage uses measured minutes per family and metric, warnings name the affected targets',async()=>{
  const config={...profile,access_point_ipv4:'192.0.2.5'};
  const status={...report(),profile:config};
  status.sample.route6=true;
  status.sample.probes={cf:probe(),google:probe(),cf6:probe(),google6:probe(),ap:probe()};
  status.windows={5:{minutes:5,probes:status.sample.probes,
    coverage:{4:{loss:1,latency:2,jitter:3,dns:4},6:{loss:5,latency:5,jitter:5,dns:5}}}};
  const view=createView('dashboard-native',{[paths.config]:config,[paths.status]:status,
    [paths.service]:{...running,profile:config}});
  const root=await view.render();
  const gaps=()=>root.walk().filter(n=>n.className==='coverage-gap').map(n=>n.textContent);
  assert.equal(dashboardLabel(root),'Operational');
  assert.match(root.visibleText,/Partial coverage/);
  assert.deepEqual(gaps(),[2,3,1,4].map(n=>n+' of 5 min complete'));
  action(root,'IPv6').listeners.click();
  assert.deepEqual(gaps(),[]);
  assert.equal(dashboardLabel(root),'Operational');
  action(root,'IPv4').listeners.click();
  status.sample.probes.ap.received=3;
  status.sample.probes.cf6.received=4;
  status.ts++;
  await view.tick();
  assert.equal(dashboardLabel(root),'Degraded readings');
  assert.match(root.visibleText,/Packet loss on AP IPv4, Cloudflare IPv6/);
  assert.match(root.visibleText,/10 of 10 WAN replies\s+· 0 lost/);
});

test('incidents only link to relevant history and CRC events open the port fault series',async()=>{
  const event=(key,since,message)=>({key,since,ts:since,action:'open',message});
  const status={...report(),events:[
    event('eth1_errors',timestamp-3660,'Old CRC Errors 4'),
    event('eth1_errors',timestamp,'eth1 errors increasing (RX 0, CRC Errors 3, TX 0, missed 0)'),
    event('memory',timestamp,'Low memory'),event('disk',timestamp,'Low disk'),
    event('speedtest',timestamp,'No speed test'),event('eth5_drops',timestamp,'Former port')]};
  const chart={version:3,profile,step:60,slots:60,start:timestamp-3540,at:timestamp,
    rows:[measuredRow(timestamp)],ports:{eth1:[[timestamp,20,80,1,2,3,4,3,0,0,1000]]}};
  const root=await createView('dashboard-native',{[paths.config]:profile,[paths.service]:running,
    [paths.status]:status,'/tmp/netdiag-app/charts/hour.json':chart},{exec:incidentSeries}).render();
  const jumps=root.walk().filter(n=>n.className==='event-time');
  assert.equal(jumps.length,2);
  await jumps[0].listeners.click();
  assert.equal(action(root,'Faults').attributes['aria-pressed'],'true');
  assert.match(root.walk().find(n=>n.className==='plot').visibleText,/CRC Errors\s+5/);
});

test('an incident newer than the chart is inspected once its sample arrives',async t=>{
  let now=timestamp;
  t.mock.method(Date,'now',()=>now*1000);
  const status={...report(),events:[{key:'loss',since:timestamp,ts:timestamp,action:'open',message:'Loss'}]};
  const chart={version:3,profile,step:60,slots:60,start:timestamp-3600,at:timestamp-60,
    rows:[measuredRow(timestamp-60)]};
  const view=createView('dashboard-native',{[paths.config]:profile,[paths.service]:running,
    [paths.status]:status,'/tmp/netdiag-app/charts/hour.json':chart});
  const root=await view.render();
  await root.walk().find(n=>n.className==='event-time').listeners.click();
  assert.match(root.visibleText,/Waiting for the incident reading/);
  const latest=measuredRow(timestamp);
  latest[40][1]=48;
  chart.start+=60;
  chart.at=timestamp;
  chart.rows.push(latest);
  now+=5;
  await view.tick();
  assert.doesNotMatch(root.visibleText,/Waiting for the incident reading/);
  assert.match(root.walk().find(n=>n.className==='plot').visibleText,/Cloudflare\s+20 %/);
});

test('future chart timestamps and browser clock corrections cannot freeze history',async t=>{
  let now=timestamp;
  t.mock.method(Date,'now',()=>now*1000);
  const chart={version:3,profile,step:300,slots:2,start:timestamp-300,at:timestamp+3600,
    rows:[measuredRow(timestamp)]};
  const status=report();
  const view=createView('dashboard-native',{[paths.config]:profile,[paths.service]:running,
    [paths.status]:status,[paths.chart]:chart});
  const root=await view.render();
  const reads=()=>view.calls.filter(([,path])=>path===paths.chart).length;
  assert.match(root.visibleText,/Check chart freshness/);
  chart.at=timestamp;
  now+=5;
  await view.tick();
  assert.equal(reads(),2);
  assert.doesNotMatch(root.visibleText,/Check chart freshness/);
  now-=60;
  await view.tick();
  assert.equal(reads(),3);
  status.ts++;
  await view.tick();
  assert.equal(reads(),4);
  now+=60;
  await view.tick();
  assert.equal(reads(),5);
});

test('AP and WAN incident jumps respect the recorded measurement identity',async()=>{
  const config={...profile,access_point_ipv4:'192.0.2.5',access_point_ipv6:'fe80::5'};
  const ap={key:'ap',ts:timestamp,since:timestamp,action:'open',ap_id:'192.0.2.5',lan_bridge:'br-lan'};
  const wan={key:'wan_v4',ts:timestamp,since:timestamp,action:'open',wan_interface:'eth0'};
  const status={...report(),profile:config,events:[
    {...ap,message:'Current AP'},
    {...ap,ts:timestamp+1,action:'recovered',message:'AP restored'},
    {...ap,since:timestamp-60,ap_id:'192.0.2.6',message:'Another AP'},
    {...ap,since:timestamp-120,lan_bridge:'br-old',message:'Previous bridge'},
    {...ap,since:timestamp-180,ap_id:undefined,lan_bridge:undefined,message:'Legacy AP'},
    {...wan,message:'Current WAN'},
    {...wan,since:timestamp-60,wan_interface:'eth2',message:'Previous WAN'}],
    active:{ap6:{since:timestamp,ap_id:'fe80::5',lan_bridge:'br-lan',message:'Current AP6'}}};
  const root=await createView('dashboard-native',{[paths.config]:config,[paths.status]:status,
    [paths.service]:{...running,profile:config}}).render();
  const events=root.walk().filter(n=>n.className==='event');
  assert.equal(events.length,7);
  for(const event of events){
    const linked=event.walk().some(n=>n.className==='event-time');
    assert.equal(linked,event.visibleText.includes('Current'),event.visibleText);
  }
});

test('all chart ranges slice the correct source and a single point has finite coordinates',async()=>{
  const chart=(step,slots)=>({
    profile,version:3,at:timestamp,step,slots,start:timestamp-step*(slots-1),
    rows:Array.from({length:slots},(_,i)=>measuredRow(timestamp-step*(slots-i-1)))
  });
  const files={[paths.config]:profile,[paths.status]:report(),[paths.service]:running,
    [paths.chart]:chart(300,288),'/tmp/netdiag-app/charts/hour.json':chart(60,60),
    '/tmp/netdiag-app/charts/week.json':chart(3600,168),'/tmp/netdiag-app/charts/month.json':chart(10800,240)};
  const root=await createView('dashboard-native',files).render();
  action(root, 'Latency').listeners.click();
  const ranges=select(root,'Chart range');
  assert.deepEqual(ranges.children.map(n=>n.textContent),['1m','5m','10m','15m','30m','1h','6h','12h','24h','3d','7d','30d']);
  const counts=[1,5,10,15,30,60,72,144,288,72,168,240];
  for(const [index,option] of ranges.children.entries()){
    const label=option.textContent,count=counts[index];
    await change(ranges,option.value);
    assert.equal(select(root,'Health summary window').value,'5');
    const plot=root.walk().find(n=>n.className==='plot');
    plot.onkeydown({key:'End',preventDefault(){}});
    assert.doesNotMatch(JSON.stringify(plot.walk().map(n=>n.attributes)),/NaN|Infinity/);
    assert.match(plot.visibleText,/Cloudflare\s+5 ms/);
    assert.ok(root.visibleText.includes('0 of '+count+' checks'),label);
    if(label==='1m')assert.ok(plot.walk().some(n=>n.tagName==='circle'&&Number(n.attributes.cx)>0));
  }
});

test('saved long windows use measured coverage, separate retention and DNS denominators, never a live minute fallback',async()=>{
  const config={...profile,rolling_minutes:720};
  const at=timestamp;
  const pair={sent:1000,received:999,avg_ms:4,rtt_samples:1001,jitter_ms:2,jitter_pairs:880};
  const windows={};
  for(const n of [360,720,1440,4320,10080,43200]){
    windows[n]={start:at-(n-1)*60,minutes:100,coverage:{4:{latency:100,loss:80,jitter:100,dns:99}},
      probes:{cf:pair,google:{...pair,avg_ms:8}},dns:{google:{sent:1200,received:1100}}};
  }
  const path='/tmp/netdiag-app/charts/windows.json';
  const files={[paths.config]:config,[paths.status]:{...report(),profile:config},
    [paths.service]:{...running,profile:config},[path]:{at,profile:config,windows}};
  const view=createView('dashboard-native',files), root=await view.render();
  const group=root.walk().find(n=>n.attributes['aria-label']==='Health summary window');
  assert.deepEqual(group.children.map(n=>n.textContent),['1m','5m','10m','15m','30m','1h','6h','12h','24h','3d','7d','30d']);
  for(const n of ['6h','12h','24h','3d','7d','30d']){
    await change(group,group.children.find(b=>b.textContent===n).value);
    assert.equal(select(root,'Chart range').value,'1440');
    assert.ok(root.visibleText.includes('100 of '+Number(group.value).toLocaleString('en-US')+' min collected'));
    assert.match(root.visibleText,/1,998 of 2,000 WAN replies/);
    assert.match(root.visibleText,/1,100 of 1,200 lookups/);
    assert.match(root.visibleText,/80 of 100 min complete/);
    assert.match(root.visibleText,/WAN latency\s+6\s+ms/);
  }
  windows[43200].dns.google={sent:200000,received:199999};
  await namedButton(root,'Live dashboard updates').listeners.click();
  await namedButton(root,'Live dashboard updates').listeners.click();
  assert.match(root.visibleText,/DNS success\s+>99\.999\s+%/);
  assert.match(root.visibleText,/199,999 of 200,000 lookups/);
  await change(select(root,'Local DNS window'),'43200');
  assert.match(root.visibleText,/>99\.999%/);
  files[path].profile={...profile,wan_interface:'eth9'};
  await namedButton(root,'Live dashboard updates').listeners.click();
  await namedButton(root,'Live dashboard updates').listeners.click();
  assert.match(root.visibleText,/Window unavailable/);
  assert.doesNotMatch(root.visibleText,/WAN replies/);
  await change(group,'1');
  assert.match(root.visibleText,/10 of 10 WAN replies/);
});

test('traffic uses download green and upload blue across legends, lines, tooltips and comparisons', async () => {
  const row = Array(24).fill(null);
  Object.assign(row, {0: timestamp, 1: 1, 2: 0, 3: 0, 4: 4, 5: 7, 16: 80, 17: 8});
  const chart = {version: 2, start: timestamp - 300, at: timestamp, slots: 2, step: 300, rows: [row], profile};
  const view = createView('dashboard-native', {
    [paths.config]: profile, [paths.status]: report(), [paths.service]: running, [paths.chart]: chart,
  });
  const root = await view.render();
  const tabs = root.walk().find(node => node.className === 'tabsx');
  assert.deepEqual(tabs.children.filter(node=>!node.hidden).map(node => node.textContent),
    ['Traffic','Errors','Drops','Faults','Link']);
  assert.equal(action(root, 'Traffic').attributes['aria-pressed'], 'true');
  assert.equal(select(root, 'Chart range').value, '1440');
  assert.match(root.walk().find(node => node.className === 'plot').children[0].attributes['aria-label'],
    /^Traffic in/);
  action(root, 'Latency').listeners.click();
  const find = cls => root.walk().find(n => n.className === cls);
  const palette = ['var(--green)', 'var(--blue)'];
  const strokes = plot => plot.walk().filter(n => n.tagName === 'path').map(n => n.attributes.stroke);
  const dots = node => node.walk().filter(n => n.className === 'dot').map(n => n.style.background);
  const plot = find('plot');
  change(select(root, 'Compare with'), 'Traffic');
  const comparison = find('comparison-section');
  assert.deepEqual(strokes(plot), ['var(--blue)', 'var(--teal)']);
  assert.deepEqual(strokes(comparison), palette);
  assert.deepEqual(dots(comparison), palette);
  action(root, 'Traffic').listeners.click();
  assert.deepEqual(strokes(plot), palette);
  assert.deepEqual(dots(find('legend')), palette);
  plot.onkeydown({key: 'End', preventDefault() {}});
  assert.deepEqual(dots(plot), palette);
  action(root, 'WAN download').listeners.click();
  assert.deepEqual(strokes(plot), ['var(--blue)']);
});

test('independent windows survive reload and a long DNS query leaves short probe totals alone',async()=>{
  const files={[paths.config]:profile,[paths.service]:running,[paths.status]:report()};
  function window(minutes){
    const count=minutes*60;
    return {minutes,probes:{cf:{...probe(),sent:count,received:count},google:{...probe(),sent:count,received:count}},
      dns:{google:{sent:minutes*6,received:minutes*6}}};
  }
  files[paths.status].windows={5:window(5),10:window(10),15:window(15)};
  files['/tmp/netdiag-app/charts/windows.json']={profile,at:timestamp,windows:{720:window(720)}};
  const path='/etc/netdiag/display.json';
  const options={write:true,exec:([cmd,body])=>{
    assert.equal(cmd,'preferences');
    files[path]={...files[path],...JSON.parse(body).changes};
    return {code:0,stdout:JSON.stringify(files[path])};
  }};
  const root=await createView('dashboard-native',files,options).render();
  assert.equal(select(root,'Rolling window'),undefined);
  for(const [label,n] of [['Reachability window','10'],['Local DNS window','720'],
      ['Health summary window','15'],['Chart range','30']])await change(select(root,label),n);
  await new Promise(setImmediate);
  const again=await createView('dashboard-native',files,options).render();
  for(const page of [root,again]){
    assert.equal(select(page,'Chart range').value,'30');
    assert.match(page.visibleText,/1,800 of 1,800 WAN replies/);
    assert.match(page.visibleText,/600 \/ 600/);
    assert.match(page.visibleText,/4,320 \/ 4,320/);
    assert.match(page.visibleText,/90 of 90 lookups/);
  }
});

test('a 120 million byte/s transfer stays identical across decimal, binary, and bit displays',async()=>{
  const s=report();
  Object.assign(s.sample.ports.eth0,{rx_mbps:960,mbps:1000});
  const root=await createView('dashboard-native',{[paths.config]:profile,[paths.service]:running,[paths.status]:s}).render();
  for(const [format,text] of [['dB','120'],['iB','114.44'],['db','960']]){
    chooseRate(root,'Traffic',format,'2');
    assert.equal(rateColumn(root),text);
    assert.equal(rateColumn(root,2),'1 Gb/s');
  }
  chooseRate(root,'Link speed','iB','2');
  assert.equal(rateColumn(root,2),'119.21 MiB/s');
  assert.equal(rateColumn(root),'960');
});
