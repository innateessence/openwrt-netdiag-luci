'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {createView, fsError, paths, profile} = require('./harness.js');

const timestamp = Math.floor(Date.now() / 1000);
const defaults = {...profile, enabled: false};
const disabled = {state: 'disabled', ts: timestamp, message: '', profile: defaults};
const members = [
  {name: 'eth1', bridge: 'br-lan', carrier: false, mbps: null},
  {name: 'eth2', bridge: 'br-lan', carrier: true, mbps: 2500},
  {name: 'eth3', bridge: 'br-guest', carrier: true, mbps: 1000},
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

test('shows current bridge members and asks for manual selection when no or multiple links have carrier', async () => {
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
    const suggested = count === 1 ? {...defaults, lan_uplink: 'eth2', monitored_interfaces: ['eth0', 'eth2']} : defaults;
    const view = createView('settings', {[paths.config]: '{'}, {
      write: true,
      exec: () => suggestions(links, suggested),
    });
    const root = await view.render();
    assert.match(root.visibleText, expected);
    assert.match(root.visibleText, /eth1/);
    assert.match(root.visibleText, /eth2/);
    assert.doesNotMatch(root.visibleText, /eth3/);
    if (count > 0) assert.match(root.visibleText, /2500 Mbps/);
    if (count < 2) assert.match(root.visibleText, /Down/);

    const uplink = field(root, 'lan_uplink');
    assert.equal(uplink.value, count === 1 ? 'eth2' : '');
    if (count === 1) continue;
    const confirm = byId(root, 'nd-confirm-repair');
    confirm.checked = true;
    confirm.listeners.change();
    assert.equal(button(root, 'Repair & Apply').disabled, true);
    const selection = root.walk().find(node => node.attributes['aria-label'] === 'Select eth2');
    selection.listeners.click();
    assert.equal(uplink.value, 'eth2');
    assert.match(field(root, 'monitored_interfaces').value, /eth2/);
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
