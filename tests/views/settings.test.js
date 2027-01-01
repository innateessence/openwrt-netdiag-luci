'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {createView, fsError, paths, profile} = require('./harness.js');

const timestamp = Math.floor(Date.now() / 1000);
const defaults = {...profile, enabled: false};
const disabled = {state: 'disabled', ts: timestamp, message: '', profile: defaults};
const members = [
  {name: 'eth1', bridge: 'br-lan', wired: true, carrier: false, mbps: null},
  {name: 'eth2', bridge: 'br-lan', wired: true, carrier: true, mbps: 2500},
  {name: 'eth3', bridge: 'br-guest', wired: true, carrier: true, mbps: 1000},
];
const button = (root, label) => root.walk().find(node => node.tagName === 'button' && node.textContent === label);
const field = (root, key) => root.walk().find(node => node.attributes.id === 'nd-setting-' + key);
const byId = (root, id) => root.walk().find(node => node.attributes.id === id);
const writes = view => view.calls.filter(call => call[0] === 'exec' && ['repair', 'apply'].includes(call[2][0]));

function suggestions(interfaces = members, suggested = defaults) {
  return {code: 0, stdout: JSON.stringify({profile: suggested, interfaces})};
}

test('shows disabled configuration without claiming collection and handles save failures', async () => {
  const files = {[paths.config]: defaults, [paths.service]: {...disabled, ts: timestamp - 240}};
  const view = createView('settings', files, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') return suggestions();
      assert.equal(args[0], 'apply');
      files[paths.service] = {state: 'error', ts: timestamp, message: 'Service registration failed.', profile: defaults};
      return {code: 1, stderr: 'Failed to start monitoring.'};
    },
  });
  const root = await view.render();
  assert.match(root.visibleText, /Monitoring is disabled in the saved profile/);
  assert.match(root.visibleText, /Collector stopped/);
  assert.doesNotMatch(root.visibleText, /stale/);
  field(root, 'enabled').checked = true;
  await button(root, 'Save & Apply').listeners.click();
  assert.match(root.visibleText, /Monitoring is disabled in the saved profile/);
  assert.match(root.visibleText, /Collector failed/);
  assert.match(root.visibleText, /Failed to start monitoring/);
  assert.doesNotMatch(root.visibleText, /Configuration saved/);
  assert.equal(view.notifications.at(-1)[2], 'error');
});

test('successful save reports configured and waiting states, then reflects live recovery', async () => {
  const files = {[paths.config]: defaults, [paths.service]: disabled};
  const view = createView('settings', files, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') return suggestions();
      files[paths.config] = JSON.parse(args[1]);
      delete files[paths.service];
      return {code: 0, stdout: 'Configuration saved. Monitoring is running.', stderr: 'Waiting for the first heartbeat.'};
    },
  });
  const root = await view.render();
  field(root, 'enabled').checked = true;
  await button(root, 'Save & Apply').listeners.click();
  assert.match(root.visibleText, /Monitoring is enabled in the saved profile/);
  assert.match(root.visibleText, /Configuration saved\. Waiting for the first heartbeat/);
  assert.match(root.visibleText, /Collector status is unavailable/);
  assert.doesNotMatch(root.visibleText, /Monitoring is running|Collector running/);

  files[paths.service] = {...disabled, ts: timestamp - 240};
  await view.tick();
  assert.match(root.visibleText, /Waiting for collector status for the saved profile/);
  assert.doesNotMatch(root.visibleText, /Collector stopped|status is stale/);

  const reported = Object.fromEntries(Object.entries(files[paths.config]).reverse());
  files[paths.service] = {state: 'waiting', ts: timestamp, message: 'Waiting for eth1.', profile: reported};
  await view.tick();
  assert.match(root.visibleText, /Collector waiting · Waiting for eth1/);
  files[paths.service] = {state: 'running', ts: timestamp, message: '', profile: reported};
  await view.tick();
  assert.match(root.visibleText, /Collector running/);
  files[paths.service] = {state: 'running', ts: timestamp - 240, message: '', profile: reported};
  await view.tick();
  assert.match(root.visibleText, /Collector status is stale/);
  assert.doesNotMatch(root.visibleText, /Collector running/);
});

test('repairs malformed, empty, missing and structurally invalid profiles only after confirmation', async () => {
  const missing = fsError('NotFoundError');
  const singlyActive = {...defaults, lan_uplink: 'eth2', monitored_interfaces: ['eth0', 'eth2']};
  for (const config of ['{', fsError('NoDataError'), missing, {enabled: true}, {...profile, access_point_ipv4: '999.0.0.1'}]) {
    const files = {[paths.config]: config};
    const view = createView('settings', files, {
      write: true,
      exec(args) {
        if (args[0] === 'suggest') return suggestions(members, singlyActive);
        assert.equal(args[0], 'repair');
        assert.deepEqual(JSON.parse(args[1]), singlyActive);
        return {code: 0};
      },
    });
    const root = await view.render();
    assert.match(root.visibleText, config === missing ? /configuration file is missing/ : /configuration is invalid/);
    assert.equal(field(root, 'lan_uplink').value, 'eth2');

    const repair = button(root, 'Repair & Apply');
    assert.equal(repair.disabled, true);
    await repair.listeners.click();
    assert.equal(writes(view).length, 0);

    const confirm = byId(root, 'nd-confirm-repair');
    confirm.checked = true;
    confirm.listeners.change();
    assert.equal(repair.disabled, false);
    await repair.listeners.click();
    assert.equal(writes(view).length, 1);
    assert.match(root.visibleText, /Configuration saved/);
    assert.match(root.visibleText, /Monitoring is disabled in the saved profile/);
    assert.equal(button(root, 'Save & Apply').disabled, false);
    assert.doesNotMatch(root.visibleText, /Use these settings to repair the profile/);
  }
});

test('permission and transport failures do not offer profile repair', async () => {
  for (const [error, expected] of [
    ['PermissionError', /permission to read the configuration was denied/],
    ['TimeoutError', /configuration could not be read/],
  ]) {
    const view = createView('settings', {[paths.config]: fsError(error)}, {write: true});
    const root = await view.render();
    assert.match(root.visibleText, expected);
    assert.equal(button(root, 'Repair & Apply'), undefined);
    assert.equal(button(root, 'Save & Apply'), undefined);
    assert.equal(view.calls.filter(call => call[0] === 'exec').length, 0);
  }
});

test('can show a collector failure when the saved profile cannot be loaded', async () => {
  const service = {state: 'error', ts: timestamp, message: 'Review LuCI settings.', profile: null};
  const view = createView('settings', {[paths.config]: '{', [paths.service]: service}, {
    write: true,
    exec: () => suggestions(),
  });
  const root = await view.render();
  assert.match(root.visibleText, /Collector failed · Review LuCI settings/);
  service.profile = profile;
  await view.tick();
  assert.match(root.visibleText, /Collector status is unavailable/);
  assert.doesNotMatch(root.visibleText, /Collector failed/);
});

test('uplink can stay blank regardless of how many wired bridge members have carrier', async () => {
  for (const [count, expected] of [
    [0, /No bridge member reports carrier/],
    [1, /One bridge member has carrier/],
    [2, /Multiple bridge members have carrier/],
  ]) {
    const links = [
      {...members[0], carrier: count === 2, mbps: count === 2 ? 1000 : null},
      {...members[1], carrier: count > 0, mbps: count > 0 ? 2500 : null},
      members[2],
    ];
    const suggested = {...defaults, lan_uplink: '', monitored_interfaces: ['eth0', ...links.map(port => port.name)]};
    const view = createView('settings', {[paths.config]: '{'}, {
      write: true,
      exec: () => suggestions(links, suggested),
    });
    const root = await view.render();
    assert.match(root.visibleText, expected);
    assert.match(root.visibleText, /eth1/);
    assert.match(root.visibleText, /eth2/);
    assert.ok(byId(root, 'nd-monitor-eth3'));
    assert.ok(!root.walk().some(node => node.attributes['aria-label'] === 'Select eth3'));
    if (count > 0) assert.match(root.visibleText, /2\.5 Gb\/s/);
    if (count < 2) assert.match(root.visibleText, /Down/);

    const uplink = field(root, 'lan_uplink');
    assert.equal(uplink.value, '');
    assert.equal(field(root, 'lan_expected_mbps').disabled, true);
    const confirm = byId(root, 'nd-confirm-repair');
    confirm.checked = true;
    confirm.listeners.change();
    assert.equal(button(root, 'Repair & Apply').disabled, false);
    byId(root, 'nd-monitor-eth2').checked = false;
    const selection = root.walk().find(node => node.attributes['aria-label'] === 'Select eth2');
    selection.listeners.click();
    assert.equal(uplink.value, 'eth2');
    assert.equal(byId(root, 'nd-monitor-eth2').checked, true);
    assert.equal(byId(root, 'nd-monitor-eth2').disabled, true);
    assert.equal(field(root, 'lan_expected_mbps').disabled, false);
    root.walk().find(node => node.attributes['aria-label'] === 'Clear eth2').listeners.click();
    assert.equal(uplink.value, '');
    assert.equal(byId(root, 'nd-monitor-eth2').disabled, false);
    assert.equal(button(root, 'Repair & Apply').disabled, false);
  }
});

test('a read-only session disables every editing control and makes no exec requests', async () => {
  for (const config of [profile, '{']) {
    const view = createView('settings', {[paths.config]: config}, {write: false});
    const root = await view.render();
    assert.match(root.visibleText, /This view is read-only/);
    assert.doesNotMatch(root.visibleText, /\bnull\b/);
    for (const element of root.walk().filter(node => ['input', 'select', 'button'].includes(node.tagName)))
      assert.equal(element.disabled, true);
    const save = button(root, 'Save & Apply');
    if (save) await save.listeners.click();
    assert.ok(!view.calls.some(call => call[0] === 'exec'));
  }
});

function editView(config, links = members, storage) {
  const files = {[paths.config]: config};
  return createView('settings', files, {
    write: true, storage,
    exec(args) {
      if (args[0] === 'suggest') return suggestions(links, defaults);
      const saved = JSON.parse(args[1]);
      files[paths.config] = saved;
      files[paths.service] = {...disabled, profile: saved};
      return {code: 0};
    },
  });
}

test('all interfaces are selectable including bridges, VLANs, radios and loopback', async () => {
  const links = [...members,
    {name: 'lo', wired: false}, {name: 'eth0', wired: true}, {name: 'br-lan', wired: false},
    {name: 'br-lan.20', wired: false}, {name: 'phy0-ap0', bridge: 'br-lan', wired: false}];
  const config = {...defaults, lan_uplink: '', monitored_interfaces: links.map(port => port.name)};
  const view = editView(config, links);
  const root = await view.render();
  assert.ok(!field(root, 'monitored_interfaces'));
  for (const {name} of links) {
    const control = byId(root, 'nd-monitor-' + name);
    assert.equal(control.checked, true);
    assert.equal(control.disabled, name === 'eth0');
    control.checked = false;
  }
  assert.ok(!root.walk().some(node => node.attributes['aria-label'] === 'Select phy0-ap0'));
  field(root, 'lan_bridge').value = '';
  await button(root, 'Save & Apply').listeners.click();
  const saved = JSON.parse(writes(view)[0][2][1]);
  assert.deepEqual(saved.monitored_interfaces, ['eth0']);
  assert.equal(saved.lan_bridge, '');
  assert.equal(saved.lan_uplink, '');
});

test('preserves absent and unchecked ports, detected names and edited aliases after refresh', async () => {
  const links = [...members, {name: 'eth4', hostnames: ['cloud', 'desk']}];
  const config = {...defaults, monitored_interfaces: ['eth0', 'eth1', 'eth9'],
    port_names: {eth9: 'Offline', eth4: 'Router'}};
  const view = editView(config, links);
  const root = await view.render();
  assert.match(root.visibleText, /cloud, desk/);
  assert.equal(byId(root, 'nd-monitor-eth9').checked, true);
  assert.equal(byId(root, 'nd-monitor-eth4').checked, false);
  assert.equal(byId(root, 'nd-name-eth4').value, 'Router');
  byId(root, 'nd-monitor-eth4').checked = true;
  byId(root, 'nd-name-eth4').value = '  Office switch  ';
  byId(root, 'nd-name-eth9').value = '';
  byId(root, 'nd-name-eth2').value = 'Workstation';
  links.push({name: 'eth10'});
  await button(root, 'Refresh interfaces').listeners.click();
  assert.equal(byId(root, 'nd-monitor-eth10').checked, false);
  assert.equal(byId(root, 'nd-monitor-eth4').checked, true);
  await button(root, 'Save & Apply').listeners.click();
  const saved = JSON.parse(writes(view)[0][2][1]);
  assert.deepEqual(saved.monitored_interfaces, ['eth0', 'eth1', 'eth9', 'eth4']);
  assert.deepEqual(saved.port_names, {eth2: 'Workstation', eth4: 'Office switch'});
});

test('retention round-trips byte counts and supports independent decimal size and age limits', async () => {
  for (const bytes of [null, 1, 500, 8388608, 10000000000, Number.MAX_SAFE_INTEGER]) {
    const view = editView({...defaults, retention_bytes: bytes});
    const root = await view.render();
    assert.ok(!field(root, 'min_free_mib'));
    await button(root, 'Save & Apply').listeners.click();
    assert.equal(JSON.parse(writes(view)[0][2][1]).retention_bytes, bytes);
  }
  const view = editView(defaults);
  const root = await view.render();
  for (const [size, unit, age, duration, bytes] of [
    ['', 'GB', '', 'days', null], ['10', 'GB', '', 'months', 10000000000],
    ['', 'MB', '1', 'years', null], ['0.25', 'TB', '3', 'months', 250000000000],
  ]) {
    field(root, 'retention_bytes').value = size;
    field(root, 'size_unit').value = unit;
    field(root, 'retention_count').value = age;
    field(root, 'retention_unit').value = duration;
    field(root, 'storage').value = 'disk';
    field(root, 'storage').listeners.change();
    if (!size && !age) assert.match(root.visibleText, /Both limits are off/);
    await button(root, 'Save & Apply').listeners.click();
    const saved = JSON.parse(writes(view).at(-1)[2][1]);
    assert.equal(saved.retention_bytes, bytes);
    assert.equal(saved.retention_count, age ? Number(age) : null);
    assert.equal(saved.retention_unit, duration);
  }
});

test('invalid retention and name fields never silently disable a limit or save', async () => {
  const view = editView(defaults);
  const root = await view.render();
  for (const [size, age, alias] of [['0', '3', ''], ['-1', '', ''], ['0.0000001', '', ''],
    ['', '1.5', ''], ['', '0', ''], ['', '365001', ''], ['', '', 'A'.repeat(65)]]) {
    field(root, 'retention_bytes').value = size;
    field(root, 'retention_count').value = age;
    byId(root, 'nd-name-eth1').value = alias;
    await button(root, 'Save & Apply').listeners.click();
    assert.equal(writes(view).length, 0);
    assert.equal(view.notifications.at(-1)[2], 'error');
    assert.equal(button(root, 'Save & Apply').disabled, false);
  }
});

test('settings use the dashboard link unit without modifying the speed in the profile', async () => {
  const store = new Map([['netdiag.trafficUnit', 'GB/s']]);
  const view = editView(defaults, members, {getItem: key => store.get(key), setItem: (key, value) => store.set(key, value)});
  const root = await view.render();
  assert.match(root.visibleText, /0\.3125 GB\/s/);
  field(root, 'traffic_unit').value = 'MB/s';
  field(root, 'traffic_unit').listeners.change();
  assert.match(root.visibleText, /312\.5 MB\/s/);
  assert.equal(store.get('netdiag.trafficUnit'), 'MB/s');
  await button(root, 'Save & Apply').listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[0][2][1]), defaults);
});

test('Auto previews each negotiated rate in the selected base and saves only the router preference', async () => {
  const links = [...members, {name: 'eth4', carrier: true, mbps: 10000}, {name: 'eth5', carrier: true, mbps: 1}];
  const store = new Map();
  const view = editView(defaults, links, {getItem: key => store.get(key), setItem: (key, value) => store.set(key, value)});
  const root = await view.render();
  const unit = field(root, 'traffic_unit');
  const base = field(root, 'traffic_auto_base');
  assert.equal(unit.value, 'Auto');
  assert.equal(base.value, 'bits');
  assert.match(root.visibleText, /2\.5 Gb\/s/);
  assert.match(root.visibleText, /10 Gb\/s/);
  base.value = 'bytes';
  base.listeners.change();
  assert.match(root.visibleText, /312\.5 MB\/s/);
  assert.match(root.visibleText, /1\.25 GB\/s/);
  assert.match(root.visibleText, /125 KB\/s/);
  unit.value = 'Mb/s';
  unit.listeners.change();
  assert.match(root.visibleText, /2,?500 Mb\/s/);
  unit.value = 'Auto';
  unit.listeners.change();
  assert.equal(store.get('netdiag.trafficUnit'), 'Auto');
  await button(root, 'Save & Apply').listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[0][2][1]), {...defaults, traffic_auto_base: 'bytes'});
  assert.equal(field(await view.render(), 'traffic_auto_base').value, 'bytes');
});

test('probe intervals, live window and saved history limits round-trip independently', async () => {
  const config = {...defaults, metric_days: {dns: 9, jitter: 7}};
  const view = editView(config);
  const root = await view.render();
  assert.match(root.visibleText, /History by measurement/);
  assert.equal(field(root, 'metric_days-dns').value, '9');
  assert.equal(field(root, 'metric_days-latency').value, '');
  for (const [key, choices, initial] of [
    ['ping_interval', [1, 2, 5, 12], 1], ['dns_interval', [5, 10, 30, 60], 10], ['rolling_minutes', [1, 5, 15, 60], 5],
  ]) {
    assert.equal(field(root, key).value, String(initial));
    assert.deepEqual(field(root, key).children.map(option => Number(option.attributes.value)), choices);
    field(root, key).value = String(choices.at(-1));
  }
  field(root, 'metric_days-latency').value = '365000';
  field(root, 'metric_days-loss').value = '1';
  field(root, 'metric_days-jitter').value = ' ';
  await button(root, 'Save & Apply').listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[0][2][1]), {...defaults, ping_interval: 12,
    dns_interval: 60, rolling_minutes: 60, metric_days: {latency: 365000, loss: 1, dns: 9}});
  for (const key of ['latency', 'jitter', 'dns', 'loss']) field(root, 'metric_days-' + key).value = '';
  await button(root, 'Save & Apply').listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[1][2][1]).metric_days, {});
});

test('invalid per-measurement limits and unsupported live choices never reach apply', async () => {
  const view = editView(defaults);
  const root = await view.render();
  for (const [key, bad] of [
    ['metric_days-latency', '0'], ['metric_days-dns', '1.5'], ['metric_days-jitter', '365001'],
    ['metric_days-loss', '-1'], ['metric_days-loss', '1e2'], ['traffic_auto_base', 'unknown'],
    ['ping_interval', '3'], ['dns_interval', '1'], ['rolling_minutes', '90'],
  ]) {
    const control = field(root, key);
    const valid = control.value;
    control.value = bad;
    await button(root, 'Save & Apply').listeners.click();
    assert.equal(writes(view).length, 0);
    assert.equal(view.notifications.at(-1)[2], 'error');
    control.value = valid;
  }
});

test('status comparison ignores metric key order and detects a changed day limit', async () => {
  const config = {...defaults, metric_days: {latency: 1, dns: 14}};
  const service = {...disabled, profile: {...config, metric_days: {dns: 14, latency: 1}}};
  const view = createView('settings', {[paths.config]: config, [paths.service]: service});
  const root = await view.render();
  assert.match(root.visibleText, /Collector stopped/);
  service.profile.metric_days.dns = 10;
  await view.tick();
  assert.match(root.visibleText, /Waiting for collector status for the saved profile/);
});

test('typing an uplink name never adds a port that merely matches its prefix', async () => {
  const view = editView({...defaults, lan_uplink: '', monitored_interfaces: ['eth0']});
  const root = await view.render();
  const lan = field(root, 'lan_uplink');
  lan.value = 'eth1';
  lan.listeners.input();
  assert.equal(byId(root, 'nd-monitor-eth1').checked, true);
  lan.value = 'eth10';
  lan.listeners.input();
  lan.listeners.change();
  assert.equal(byId(root, 'nd-monitor-eth1').checked, false);
  assert.equal(byId(root, 'nd-monitor-eth10').checked, true);
  await button(root, 'Save & Apply').listeners.click();
  const saved = JSON.parse(writes(view)[0][2][1]);
  assert.deepEqual(saved.monitored_interfaces, ['eth0', 'eth10']);
});
