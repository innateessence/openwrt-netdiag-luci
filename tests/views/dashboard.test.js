'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {createView, fsError, paths, profile} = require('./harness.js');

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
      dns: {example: {ok: true}, openwrt: {ok: true}},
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
  assert.match(root.visibleText, /Monitoring enabled in settings/);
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
  assert.match(root.visibleText, /Collector stopped/);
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
    assert.match(root.visibleText, /Open Network Diagnostics Settings/);
    assert.doesNotMatch(root.visibleText, /Monitoring disabled/);
    files[paths.config] = profile;
    await view.tick();
    assert.equal(dashboardLabel(root), 'Operational');
  }
});

test('waits for matching readings when the saved native profile changes', async () => {
  const chart = {version: 1, start: timestamp, at: timestamp, slots: 288, step: 300, rows: [], profile};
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
  const chart = {version: 1, start: timestamp, at: timestamp, slots: 288, step: 300, rows: [], index_recovered_at: timestamp, profile};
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
  assert.doesNotMatch(root.visibleText, /Open Network Diagnostics Settings/);
});
