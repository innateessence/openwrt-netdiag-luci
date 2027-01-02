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
const linkRows = root => root.walk().find(node => node.tagName === 'table').visibleText;
const writes = view => view.calls.filter(call => call[0] === 'exec' && ['repair', 'apply'].includes(call[2][0]));
const displayPath = '/etc/netdiag/display.json';
const displayWrites = view => view.calls.filter(call => call[0] === 'exec' && call[2][0] === 'preferences');

const noAlerts = {configured: false, pending: 0, capacity: 1024, state: 'idle', overflow: 0, retry_seconds: 0};

function suggestions(interfaces = members, suggested = defaults, alerts = noAlerts) {
  return {code: 0, stdout: JSON.stringify({profile: suggested, interfaces, alerts})};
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
  assert.equal(field(root, 'enabled').checked, false);
  assert.match(root.visibleText, /Collector stopped/);
  assert.doesNotMatch(root.visibleText, /stale/);
  field(root, 'enabled').checked = true;
  await button(root, 'Save & Apply').listeners.click();
  assert.equal(files[paths.config].enabled, false);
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
  assert.equal(files[paths.config].enabled, true);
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
    assert.equal(field(root, 'enabled').checked, false);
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
    assert.equal(field(root, 'ntfy_url'), undefined);
    assert.equal(field(root, 'ntfy_disable'), undefined);
    for (const element of root.walk().filter(node => ['input', 'select', 'button'].includes(node.tagName)))
      assert.equal(element.disabled, true);
    const save = button(root, 'Save & Apply');
    if (save) await save.listeners.click();
    await view.tick();
    assert.ok(!view.calls.some(call => call[0] === 'exec'));
    assert.ok(!view.calls.some(call => call[0] === 'write'));
  }
});

test('unreadable display preferences disable both unit controls and leave the profile editable', async () => {
  const view = createView('settings', {[paths.config]: defaults, [displayPath]: fsError('PermissionError')}, {
    write: true,
    exec: args => args[0] === 'suggest' ? suggestions() : {code: 0},
  });
  const root = await view.render();
  assert.match(root.visibleText, /Display preferences could not be read/);
  for (const key of ['trafficUnit', 'linkUnit']) {
    assert.equal(field(root, key + '-format').disabled, true);
    assert.equal(field(root, key + '-scale').disabled, true);
  }
  field(root, 'ping_interval').value = '2';
  await button(root, 'Save & Apply').listeners.click();
  assert.equal(JSON.parse(writes(view)[0][2][1]).ping_interval, 2);
  assert.equal(displayWrites(view).length, 0);
});

function editView(config, links = members, storage, display) {
  const files = {[paths.config]: config, [displayPath]: display};
  return createView('settings', files, {
    write: true, storage,
    exec(args) {
      if (args[0] === 'suggest') return suggestions(links, defaults);
      const saved = JSON.parse(args[1]);
      const patch = args[0] === 'preferences' ? saved : saved.display_preferences;
      if (patch) {
        const current = {...files[displayPath]};
        for (const [key, value] of Object.entries(patch.changes)) {
          if (value === null) delete current[key];
          else current[key] = value;
        }
        files[displayPath] = current;
        if (args[0] === 'preferences') return {code: 0, stdout: JSON.stringify(current)};
        delete saved.display_preferences;
      }
      files[paths.config] = saved;
      files[paths.service] = {...disabled, profile: saved};
      return {code: 0, stdout: patch ? JSON.stringify(files[displayPath]) : ''};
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

test('traffic and link units are separate router choices saved without applying the collector profile', async () => {
  const view = editView(defaults, members, null, {trafficUnit: 'GB/s', linkUnit: 'Mb/s'});
  const root = await view.render();
  const trafficFormat = field(root, 'trafficUnit-format');
  const trafficScale = field(root, 'trafficUnit-scale');
  const linkFormat = field(root, 'linkUnit-format');
  const linkScale = field(root, 'linkUnit-scale');
  assert.equal(trafficFormat.attributes['aria-label'], 'Traffic format');
  assert.equal(trafficScale.attributes['aria-label'], 'Traffic scale');
  assert.equal(linkFormat.attributes['aria-label'], 'Link speed format');
  assert.equal(linkScale.attributes['aria-label'], 'Link speed scale');
  assert.equal(trafficFormat.value, 'dB');
  assert.equal(trafficScale.value, '3');
  assert.equal(linkFormat.value, 'db');
  assert.equal(linkScale.value, '2');
  assert.match(linkRows(root), /2,?500 Mb\/s/);
  const preview = field(root, 'trafficUnit-preview');
  assert.match(preview.textContent, /^Example .* GB\/s$/);
  trafficFormat.value = 'db';
  trafficFormat.listeners.change();
  assert.equal(trafficScale.value, '3');
  assert.deepEqual(trafficScale.children.map(option => option.textContent), ['Auto', 'b/s', 'kb/s', 'Mb/s', 'Gb/s', 'Tb/s']);
  trafficScale.value = '1';
  trafficScale.listeners.change();
  assert.match(preview.textContent, /^Example .* kb\/s$/);
  assert.match(linkRows(root), /2,?500 Mb\/s/);
  linkFormat.value = 'dB';
  linkFormat.listeners.change();
  assert.equal(linkScale.value, '2');
  assert.match(linkRows(root), /312\.5 MB\/s/);
  assert.equal(displayWrites(view).length, 0);
  await button(root, 'Save & Apply').listeners.click();
  assert.equal(writes(view).length, 0);
  assert.deepEqual(JSON.parse(displayWrites(view)[0][2][1]), {
    changes: {trafficUnit: 'Kb/s', linkUnit: 'MB/s'}, expected: {trafficUnit: 'GB/s', linkUnit: 'Mb/s'},
  });
  assert.match(root.visibleText, /Display preferences saved/);
});

test('legacy auto base migrates for traffic while links default to bits and preview either scale', async () => {
  const links = [...members, {name: 'eth4', carrier: true, mbps: 10000}, {name: 'eth5', carrier: true, mbps: 1}];
  const view = editView({...defaults, traffic_auto_base: 'bytes'}, links);
  const root = await view.render();
  const format = field(root, 'linkUnit-format');
  const scale = field(root, 'linkUnit-scale');
  assert.equal(field(root, 'trafficUnit-format').value, 'dB');
  assert.equal(field(root, 'trafficUnit-scale').value, 'auto');
  assert.equal(field(root, 'traffic_auto_base'), undefined);
  assert.equal(format.value, 'db');
  assert.equal(scale.value, 'auto');
  assert.deepEqual(format.children.map(option => option.textContent), ['Decimal bits', 'Decimal bytes', 'Binary bits', 'Binary bytes']);
  assert.match(linkRows(root), /2\.5 Gb\/s/);
  assert.match(linkRows(root), /10 Gb\/s/);
  format.value = 'dB';
  format.listeners.change();
  assert.equal(scale.value, 'auto');
  assert.match(linkRows(root), /312\.5 MB\/s/);
  assert.match(linkRows(root), /1\.25 GB\/s/);
  assert.match(linkRows(root), /125 KB\/s/);
  format.value = 'iB';
  format.listeners.change();
  scale.value = '2';
  scale.listeners.change();
  assert.deepEqual(scale.children.map(option => option.textContent), ['Auto', 'B/s', 'KiB/s', 'MiB/s', 'GiB/s', 'TiB/s']);
  assert.match(linkRows(root), /298\.02 MiB\/s/);
  format.value = 'dB';
  format.listeners.change();
  scale.value = 'auto';
  scale.listeners.change();
  await button(root, 'Save & Apply').listeners.click();
  assert.equal(writes(view).length, 0);
  const saved = await view.render();
  assert.equal(field(saved, 'linkUnit-format').value, 'dB');
  assert.equal(field(saved, 'linkUnit-scale').value, 'auto');
});

test('probe intervals, legacy defaults and saved history limits round-trip independently', async () => {
  const config = {...defaults, rolling_minutes: 60, traffic_auto_base: 'bytes', metric_days: {dns: 9, jitter: 7}};
  const view = editView(config);
  const root = await view.render();
  assert.match(root.visibleText, /History by measurement/);
  assert.equal(field(root, 'metric_days-dns').value, '9');
  assert.equal(field(root, 'metric_days-latency').value, '');
  for (const [key, choices, initial] of [
    ['ping_interval', [1, 2, 5, 12], 1], ['dns_interval', [5, 10, 30, 60], 10],
  ]) {
    assert.equal(field(root, key).value, String(initial));
    assert.deepEqual(field(root, key).children.map(option => Number(option.attributes.value)), choices);
    field(root, key).value = String(choices.at(-1));
  }
  field(root, 'metric_days-latency').value = '365000';
  field(root, 'metric_days-loss').value = '1';
  field(root, 'metric_days-jitter').value = ' ';
  await button(root, 'Save & Apply').listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[0][2][1]), {...config, ping_interval: 12,
    dns_interval: 60, metric_days: {latency: 365000, loss: 1, dns: 9}});
  for (const key of ['latency', 'jitter', 'dns', 'loss']) field(root, 'metric_days-' + key).value = '';
  await button(root, 'Save & Apply').listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[1][2][1]).metric_days, {});
});

test('section ranges use all supported windows and can return to the inherited profile window', async () => {
  const view = editView({...defaults, rolling_minutes: 60}, members, null, {reachabilityMinutes: 720});
  const root = await view.render();
  const windows = [1, 5, 10, 15, 30, 60, 360, 720, 1440, 4320, 10080, 43200].map(String);
  for (const key of ['summaryMinutes', 'reachabilityMinutes', 'dnsMinutes', 'performanceMinutes']) {
    const control = field(root, key);
    const inherited = key !== 'performanceMinutes';
    assert.deepEqual(control.children.map(option => option.attributes.value), inherited ? ['', ...windows] : windows);
    if (inherited) assert.match(control.children[0].textContent, /Default \(1h\)/);
    assert.equal(control.value, key === 'reachabilityMinutes' ? '720' : inherited ? '' : '1440');
  }
  const reliability = field(root, 'reliabilityDays');
  assert.deepEqual(reliability.children.map(o => o.textContent), ['24h', '7d', '30d']);
  assert.equal(reliability.value, '1');
  reliability.value = '7';
  field(root, 'summaryMinutes').value = '43200';
  field(root, 'reachabilityMinutes').value = '';
  field(root, 'usageRange').value = 'billing';
  field(root, 'usageBillingDay').value = '31';
  field(root, 'ping_interval').value = '2';
  await button(root, 'Save & Apply').listeners.click();
  const saved = JSON.parse(writes(view)[0][2][1]);
  assert.equal(saved.ping_interval, 2);
  assert.equal(saved.rolling_minutes, 60);
  assert.deepEqual(saved.display_preferences, {
    changes: {summaryMinutes: 43200, reachabilityMinutes: null, reliabilityDays: 7, usageRange: 'billing', usageBillingDay: 31},
    expected: {summaryMinutes: null, reachabilityMinutes: 720, reliabilityDays: null, usageRange: null, usageBillingDay: null},
  });
  assert.equal(displayWrites(view).length, 0);
  assert.equal(field(await view.render(), 'reachabilityMinutes').value, '');
});

test('a display conflict refreshes saved values and preserves the draft until the next explicit save', async () => {
  const files = {[paths.config]: defaults, [displayPath]: {summaryMinutes: 15, dnsMinutes: 30, linkUnit: 'Gb/s'}};
  const view = createView('settings', files, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') return suggestions();
      assert.equal(args[0], 'preferences');
      const {changes, expected} = JSON.parse(args[1]);
      if (expected.summaryMinutes !== files[displayPath].summaryMinutes) return {code: 2};
      files[displayPath] = {...files[displayPath], ...changes};
      return {code: 0, stdout: JSON.stringify(files[displayPath])};
    },
  });
  const root = await view.render();
  field(root, 'summaryMinutes').value = '1440';
  files[displayPath] = {summaryMinutes: 720, dnsMinutes: 360, linkUnit: 'MiB/s'};
  await button(root, 'Save & Apply').listeners.click();
  assert.match(root.visibleText, /changed in another session/);
  assert.equal(field(root, 'summaryMinutes').value, '1440');
  assert.equal(field(root, 'dnsMinutes').value, '360');
  assert.equal(field(root, 'linkUnit-format').value, 'iB');
  assert.equal(field(root, 'linkUnit-scale').value, '2');
  assert.deepEqual(files[displayPath], {summaryMinutes: 720, dnsMinutes: 360, linkUnit: 'MiB/s'});
  await button(root, 'Save & Apply').listeners.click();
  assert.deepEqual(files[displayPath], {summaryMinutes: 1440, dnsMinutes: 360, linkUnit: 'MiB/s'});
});

test('invalid per-measurement limits and unsupported live choices never reach apply', async () => {
  const view = editView(defaults);
  const root = await view.render();
  for (const [key, bad] of [
    ['metric_days-latency', '0'], ['metric_days-dns', '1.5'], ['metric_days-jitter', '365001'],
    ['metric_days-loss', '-1'], ['metric_days-loss', '1e2'], ['trafficUnit-format', 'unknown'], ['linkUnit-scale', '5'],
    ['ping_interval', '3'], ['dns_interval', '1'], ['summaryMinutes', '90'], ['usageBillingDay', '32'],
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

test('legacy profiles keep old choices and initialize optional IPv6 and plan speeds on save', async () => {
  const old = {...defaults, rolling_minutes: 15, metric_days: {loss: 7}};
  for (const key of ['access_point_ipv6', 'wan_download_mbps', 'wan_upload_mbps']) delete old[key];
  const files = {[paths.config]: old, [paths.service]: {...disabled, profile: old}};
  const view = createView('settings', files, {write: true, exec: args => args[0] === 'suggest'
    ? suggestions(members, old) : {code: 0}});
  const root = await view.render();
  assert.match(root.visibleText, /Collector stopped/);
  assert.equal(field(root, 'access_point_ipv6').value, '');
  await button(root, 'Save & Apply').listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[0][2][1]), {...defaults, ...old});
});

test('IPv6-only AP and utilization speeds round-trip with valid unicast addresses', async () => {
  const view = editView(defaults);
  const root = await view.render();
  for (const address of ['fe80::1', 'fd00:0:0:1::10', '2001:db8::42', '::ffff:0:ab:cd', '']) {
    field(root, 'access_point_ipv6').value = address;
    field(root, 'wan_download_mbps').value = '5000';
    field(root, 'wan_upload_mbps').value = '1000';
    await button(root, 'Save & Apply').listeners.click();
    const saved = JSON.parse(writes(view).at(-1)[2][1]);
    assert.equal(saved.access_point_ipv4, null);
    assert.equal(saved.access_point_ipv6, address || null);
    assert.equal(saved.wan_download_mbps, 5000);
    assert.equal(saved.wan_upload_mbps, 1000);
    assert.match(root.visibleText, /Collector stopped/);
    assert.equal(field(await view.render(), 'access_point_ipv6').value, address);
  }
});

test('rejects unusable AP addresses and invalid WAN speeds before applying', async () => {
  const view = editView(defaults);
  const root = await view.render();
  const save = button(root, 'Save & Apply');
  for (const address of ['::', '::1', '0:0:0:0:0:0:0:1', '::ffff:192.0.2.2', 'fe80::1%br-lan', 'ff02::1',
    '1:::2', '192.0.2.1', '[fe80::1]', '2001:db8::1/64']) {
    field(root, 'access_point_ipv6').value = address;
    await save.listeners.click();
    assert.match(root.visibleText, /unicast IPv6 address/);
  }
  field(root, 'access_point_ipv6').value = 'fe80::2';
  field(root, 'lan_bridge').value = '';
  await save.listeners.click();
  assert.match(root.visibleText, /Set the LAN bridge/);
  field(root, 'lan_bridge').value = 'br-lan';
  for (const value of ['-1', '1.5', '400001', 'unknown']) {
    field(root, 'wan_download_mbps').value = value;
    await save.listeners.click();
    assert.match(root.visibleText, /whole speeds/);
  }
  assert.equal(writes(view).length, 0);
});

test('interface refresh is an independent router choice', async () => {
  const store = new Map([['netdiag.refreshSeconds', '30'], ['netdiag.interfaceRefreshSeconds', '0']]);
  const view = editView(defaults, members, {getItem: key => store.get(key), setItem: (key, value) => store.set(key, value)},
    {interfaceRefreshSeconds: 10});
  const root = await view.render();
  assert.equal(field(root, 'refreshSeconds'), undefined);
  const ports = field(root, 'interfaceRefreshSeconds');
  assert.deepEqual(ports.children.map(option => Number(option.attributes.value)), [0, 1, 2, 3, 5, 10, 15, 30, 60]);
  assert.equal(ports.value, '10');
  ports.value = '1';
  assert.equal(store.get('netdiag.refreshSeconds'), '30');
  assert.equal(store.get('netdiag.interfaceRefreshSeconds'), '0');
  assert.equal(writes(view).length, 0);
  await button(root, 'Save & Apply').listeners.click();
  assert.equal(writes(view).length, 0);
  assert.deepEqual(JSON.parse(displayWrites(view)[0][2][1]), {
    changes: {interfaceRefreshSeconds: 1}, expected: {interfaceRefreshSeconds: 10},
  });
});

test('a masked ntfy topic is staged privately, never stored in command arguments, and blank preserves it', async () => {
  const secret = 'https://ntfy.sh/this-is-only-a-fixture';
  const files = {[paths.config]: defaults};
  let info = {...noAlerts};
  const view = createView('settings', files, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') return suggestions(members, defaults, info);
      if (args[0] === 'alerts') return {code: 0, stdout: JSON.stringify(info)};
      const {ntfy_change, ...profile} = JSON.parse(args[1]);
      if (ntfy_change) info.configured = ntfy_change !== 'disable';
      files[paths.service] = {...disabled, profile};
      return {code: 0};
    },
  });
  const root = await view.render();
  const topic = field(root, 'ntfy_url');
  const save = button(root, 'Save & Apply');
  assert.equal(topic.attributes.type, 'password');
  topic.value = secret;
  await save.listeners.click();
  const [, path, data, mode] = view.calls.find(call => call[0] === 'write');
  const staged = JSON.parse(data);
  assert.equal(path, '/tmp/netdiag-app/ntfy.input');
  assert.equal(mode, 0o600);
  assert.equal(staged.url, secret);
  assert.match(staged.id, /^[a-f0-9]{32}$/);
  assert.deepEqual(JSON.parse(writes(view)[0][2][1]), {...defaults, ntfy_change: staged.id});
  assert.equal(topic.value, '');
  assert.match(topic.placeholder, /Saved/);
  assert.match(root.visibleText, /Collector stopped/);
  assert.match(root.visibleText, /Disable alerts/);
  info = {...info, pending: 2, state: 'retrying', retry_seconds: 20, http_status: 403, overflow: 3};
  await view.tick();
  assert.match(root.visibleText, /Next retry in 20s · HTTP 403 · 2 \/ 1024 queued · 3 over capacity/);
  await save.listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[1][2][1]), defaults);
  const disable = field(root, 'ntfy_disable');
  disable.checked = true;
  disable.listeners.change();
  assert.equal(topic.disabled, true);
  info.state = 'paused';
  await save.listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[2][2][1]), {...defaults, ntfy_change: 'disable'});
  assert.equal(view.calls.filter(call => call[0] === 'write').length, 1);
  assert.match(root.visibleText, /Re-enter the same topic URL/);
  assert.equal(topic.disabled, false);
  assert.ok(!JSON.stringify(writes(view)).includes(secret));
  assert.ok(!root.textContent.includes(secret));
});

test('ntfy URL validation and failed secret writes leave the configuration unchanged', async () => {
  const view = createView('settings', {[paths.config]: defaults}, {
    write: true,
    exec: () => suggestions(),
    writeFile(path, data) { throw new Error(data); },
  });
  const root = await view.render();
  const topic = field(root, 'ntfy_url');
  const save = button(root, 'Save & Apply');
  for (const url of ['https://ntfy.sh', 'http://ntfy.sh/topic', 'https://ntfy.sh/topic/',
    'https://ntfy.sh/app?x=1', 'https://ntfy.sh/topic#extra', 'https://ntfy.sh@host/topic',
    'https://ntfy.sh/' + 'A'.repeat(65), 'https://ntfy.sh/one/two']) {
    topic.value = url;
    await save.listeners.click();
    assert.match(root.visibleText, /single topic name/);
  }
  assert.ok(!view.calls.some(call => call[0] === 'write'));
  topic.value = 'https://ntfy.sh/do-not-echo';
  await save.listeners.click();
  assert.match(root.visibleText, /Could not save the ntfy topic/);
  assert.doesNotMatch(root.visibleText, /do-not-echo/);
  assert.equal(writes(view).length, 0);
});

test('a temporary alerts status failure does not disable saving other settings', async () => {
  const view = createView('settings', {[paths.config]: defaults}, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') return suggestions(members, defaults, {...noAlerts, configured: true});
      if (args[0] === 'alerts') throw fsError('TimeoutError');
      return {code: 0};
    },
  });
  const root = await view.render();
  await view.tick();
  assert.match(root.visibleText, /Queue status unavailable/);
  await button(root, 'Save & Apply').listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[0][2][1]), defaults);
  assert.match(root.visibleText, /Configuration saved/);
});

test('queue errors stay visible even when the configured topic could not be read', async () => {
  const view = createView('settings', {[paths.config]: defaults}, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') return suggestions(members, defaults, {...noAlerts, state: 'error'});
      return {code: 0, stdout: JSON.stringify({...noAlerts, configured: true, state: 'paused', pending: 3})};
    },
  });
  const root = await view.render();
  assert.match(root.visibleText, /Delivery error/);
  await view.tick();
  assert.match(root.visibleText, /Paused · 3 \/ 1024 queued · Enable monitoring to resume/);
});

test('late status polling cannot restore stale topic state after a successful save', async () => {
  let resolvePoll;
  let polling = true;
  const view = createView('settings', {[paths.config]: defaults}, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') return suggestions(members, defaults, {...noAlerts, configured: true});
      if (args[0] === 'apply') return {code: 0};
      if (polling) return new Promise(resolve => { resolvePoll = resolve; });
      return {code: 0, stdout: JSON.stringify(noAlerts)};
    },
  });
  const root = await view.render();
  const tick = view.tick();
  polling = false;
  field(root, 'ntfy_disable').checked = true;
  await button(root, 'Save & Apply').listeners.click();
  resolvePoll({code: 0, stdout: JSON.stringify({...noAlerts, configured: true, pending: 7})});
  await tick;
  assert.doesNotMatch(root.visibleText, /Disable alerts|7 \/ 1024 queued/);
  assert.match(root.visibleText, /Off · 0 \/ 1024 queued/);
});

test('redirecting a pending queue requires separate consent tied to the exact typed topic', async () => {
  let info = {...noAlerts, configured: true, pending: 3, state: 'retrying', retry_seconds: 10};
  const view = createView('settings', {[paths.config]: defaults}, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') return suggestions(members, defaults, info);
      if (args[0] === 'alerts') return {code: 0, stdout: JSON.stringify(info)};
      return {code: 0};
    },
  });
  const root = await view.render();
  const topic = field(root, 'ntfy_url');
  const redirect = field(root, 'ntfy_redirect');
  const disable = field(root, 'ntfy_disable');
  const save = button(root, 'Save & Apply');
  function type(url) {
    topic.value = url;
    topic.listeners.input();
  }
  function approve() {
    redirect.checked = true;
    redirect.listeners.change();
  }
  assert.doesNotMatch(root.visibleText, /Send queued alerts/);
  type('https://ntfy.sh/first-topic');
  assert.match(root.visibleText, /Send queued alerts/);
  assert.equal(redirect.checked, false);
  approve();
  type('https://ntfy.sh/second-topic');
  assert.equal(redirect.checked, false);
  await save.listeners.click();
  assert.equal(JSON.parse(writes(view)[0][2][1]).ntfy_redirect, undefined);
  assert.doesNotMatch(root.visibleText, /Send queued alerts/);
  type('https://ntfy.sh/third-topic');
  approve();
  disable.checked = true;
  disable.listeners.change();
  assert.doesNotMatch(root.visibleText, /Send queued alerts/);
  disable.checked = false;
  disable.listeners.change();
  assert.equal(redirect.checked, false);
  approve();
  await save.listeners.click();
  const request = JSON.parse(writes(view)[1][2][1]);
  assert.equal(request.ntfy_redirect, true);
  assert.match(request.ntfy_change, /^[a-f0-9]{32}$/);
  assert.ok(!JSON.stringify(writes(view)).includes('https://ntfy.sh/'));
  type('https://ntfy.sh/fourth-topic');
  approve();
  info = {...noAlerts, configured: true};
  await view.tick();
  assert.doesNotMatch(root.visibleText, /Send queued alerts/);
  assert.equal(redirect.checked, false);
});

test('a malformed saved topic can be replaced or explicitly removed', async () => {
  const info = {...noAlerts, configured: true, state: 'error'};
  const view = createView('settings', {[paths.config]: defaults}, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') return suggestions(members, defaults, info);
      if (args[0] === 'alerts') return {code: 0, stdout: JSON.stringify(info)};
      return {code: 0};
    },
  });
  const root = await view.render();
  assert.match(root.visibleText, /Delivery error/);
  assert.match(root.visibleText, /Disable alerts/);
  const topic = field(root, 'ntfy_url');
  assert.equal(topic.disabled, false);
  topic.value = 'https://ntfy.sh/valid';
  await button(root, 'Save & Apply').listeners.click();
  assert.match(JSON.parse(writes(view)[0][2][1]).ntfy_change, /^[a-f0-9]{32}$/);
  field(root, 'ntfy_disable').checked = true;
  await button(root, 'Save & Apply').listeners.click();
  assert.equal(JSON.parse(writes(view)[1][2][1]).ntfy_change, 'disable');
});

test('alert rule settings save independently of the router profile', async () => {
  const specific = {enabled: true, trigger_seconds: null, recovery_seconds: null,
    warning: null, critical: null, recovery: null};
  const rules = {spec: {latency: {threshold: 50, maximum: 60000, unit: 'ms', samples: 3, recovery_samples: 2}},
    defaults: {latency: specific}, config: {ntfy_severity: 'warning', ntfy_family: 'both', rules: {}}};
  const view = createView('settings', {[paths.config]: defaults}, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') {
        const result = suggestions();
        return {code: 0, stdout: JSON.stringify({...JSON.parse(result.stdout), alert_rules: rules})};
      }
      return {code: 0};
    },
  });
  const root = await view.render();
  assert.ok(root.walk().some(node => node.tagName === 'summary' && node.textContent === 'Alert Rules'));
  const save = button(root, 'Save & Apply');
  const severity = field(root, 'alert-severity');
  const family = field(root, 'alert-family');
  const warning = field(root, 'alert-latency-warning');
  const critical = field(root, 'alert-latency-critical');
  const recovery = field(root, 'alert-latency-recovery');
  await save.listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[0][2][1]), defaults);
  severity.value = 'critical';
  family.value = 'ipv6';
  warning.value = '70';
  critical.value = '69';
  await save.listeners.click();
  assert.equal(writes(view).length, 1);
  assert.match(root.visibleText, /Critical must be at or above Warning/);
  critical.value = '120';
  recovery.value = '35';
  field(root, 'alert-latency-trigger_seconds').value = '120';
  await save.listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[1][2][1]), {...defaults, alert_rules: {
    ntfy_severity: 'critical', ntfy_family: 'ipv6', rules: {latency: {
      warning: 70, critical: 120, recovery: 35, trigger_seconds: 120,
    }},
  }});
  await save.listeners.click();
  assert.deepEqual(JSON.parse(writes(view)[2][2][1]), defaults);
  field(root, 'alert-latency-enabled').checked = false;
  field(root, 'alert-latency-enabled').listeners.change();
  assert.equal(warning.disabled, true);
  await save.listeners.click();
  assert.equal(JSON.parse(writes(view)[3][2][1]).alert_rules.rules.latency.enabled, false);
});

test('test notification waits for a saved topic and uses the queue command', async () => {
  let info = {...noAlerts, configured: true};
  const view = createView('settings', {[paths.config]: profile}, {
    write: true,
    exec(args) {
      if (args[0] === 'suggest') return suggestions(members, profile, info);
      if (args[0] === 'alerts') return {code: 0, stdout: JSON.stringify(info)};
      assert.deepEqual(args, ['test-alert']);
      info = {...info, pending: 1, state: 'sending'};
      return {code: 0};
    },
  });
  const root = await view.render();
  const send = button(root, 'Send test notification');
  const topic = field(root, 'ntfy_url');
  topic.value = 'https://ntfy.sh/only-a-fixture-topic';
  topic.listeners.input();
  assert.equal(send.disabled, true);
  topic.value = '';
  topic.listeners.input();
  assert.equal(send.disabled, false);
  await send.listeners.click();
  assert.match(root.visibleText, /Test notification queued/);
  assert.match(root.visibleText, /1 \/ 1024 queued/);
  assert.equal(writes(view).length, 0);
});

test('automatic binary link previews and independent traffic units persist without restarting', async () => {
  const view = editView(defaults, [...members, {name:'eth5', carrier:true, mbps:1}]);
  const root = await view.render();
  const link = field(root, 'linkUnit-format');
  link.value = 'iB';
  link.listeners.change();
  assert.match(linkRows(root), /298\.02 MiB\/s/);
  assert.match(linkRows(root), /122\.07 KiB\/s/);
  link.value = 'ib';
  link.listeners.change();
  assert.match(linkRows(root), /2\.328 Gib\/s/);
  assert.match(linkRows(root), /976\.56 Kib\/s/);
  const traffic = field(root, 'trafficUnit-format');
  traffic.value = 'iB';
  traffic.listeners.change();
  await button(root, 'Save & Apply').listeners.click();
  assert.equal(writes(view).length, 0);
  assert.deepEqual(JSON.parse(displayWrites(view)[0][2][1]).changes, {
    trafficUnit: 'auto-binary-bytes', linkUnit: 'auto-binary-bits',
  });
  const saved = await view.render();
  assert.equal(field(saved, 'trafficUnit-format').value, 'iB');
  assert.equal(field(saved, 'linkUnit-format').value, 'ib');
  assert.equal(field(saved, 'trafficUnit-scale').value, 'auto');
  assert.equal(field(saved, 'linkUnit-scale').value, 'auto');
});
