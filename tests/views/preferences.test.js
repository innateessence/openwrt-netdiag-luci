'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '../../netdiag/resources/luci/preferences.js'), 'utf8');
const factory = new Function('fs', 'L', 'window', source + '\nreturn dashboardPreferences;');

function fixture({values, browser = [], writable = true} = {}) {
  const storage = new Map(browser);
  const writes = [], errors = [];
  let saved = values;
  const create = factory({
    async read() {
      if (saved === undefined) throw Object.assign(new Error('No saved choices'), {name: 'NotFoundError'});
      return JSON.stringify(saved);
    },
    async exec(_, [command, payload]) {
      assert.equal(command, 'preferences');
      const request = JSON.parse(payload);
      writes.push(request);
      const draft = {...saved};
      for (const [key, value] of Object.entries(request.changes)) {
        if ((draft[key] ?? null) !== request.expected[key] && (draft[key] ?? null) !== value)
          return {code: 2, stderr: 'Another session saved a display choice.'};
        if (value === null) delete draft[key];
        else draft[key] = value;
      }
      saved = draft;
      return {code: 0, stdout: JSON.stringify(saved)};
    },
  }, {hasViewPermission: () => writable}, {localStorage: {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
  }});
  return {
    create(profile = {traffic_auto_base: 'bytes'}, native = true) {
      return create(profile, message => errors.push(message), native);
    },
    writes, errors, storage,
    replace(values) { saved = values; },
  };
}

test('upgrade honors profile traffic units and imports only prior browser choices without router overrides', async () => {
  const env = fixture({values: {usageRange: 'month'}, browser: [
    ['netdiag.usageRange', 'today'], ['netdiag.interfaceRefreshSeconds', '10'],
    ['netdiag.trafficUnit', 'Auto'], ['netdiag.usageBillingDay', '22'],
  ]});
  const prefs = env.create();
  await prefs.load();
  assert.equal(prefs.get('summaryMinutes'), null);
  assert.equal(prefs.get('performanceMinutes'), 1440);
  assert.equal(prefs.get('trafficUnit'), 'auto-bytes');
  assert.equal(prefs.get('linkUnit'), 'auto-bits');
  assert.equal(prefs.get('usageRange'), 'month');
  assert.equal(prefs.get('usageBillingDay'), 22);
  assert.equal(prefs.get('interfaceRefreshSeconds'), 10);
  assert.deepEqual(env.writes, [{changes: {interfaceRefreshSeconds: 10, usageBillingDay: 22},
    expected: {interfaceRefreshSeconds: null, usageBillingDay: null}}]);
});

test('display changes serialize and a concurrent change is retained until a fresh choice', async () => {
  const env = fixture({values: {summaryMinutes: 30, trafficUnit: 'Mb/s'}});
  const prefs = env.create();
  await prefs.load();
  const first = prefs.save('summaryMinutes', 60);
  const second = prefs.save('summaryMinutes', 720);
  assert.equal(prefs.get('summaryMinutes'), 720);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.deepEqual(env.writes.map(request => request.expected.summaryMinutes), [30, 60]);
  env.replace({summaryMinutes: 1440, trafficUnit: 'MiB/s'});
  const staleFirst = prefs.save('summaryMinutes', 5);
  const staleSecond = prefs.save('summaryMinutes', 10);
  const staleThird = prefs.save('trafficUnit', 'KB/s');
  assert.deepEqual(await Promise.all([staleFirst, staleSecond, staleThird]), [false, false, false]);
  assert.equal(prefs.get('summaryMinutes'), 1440);
  assert.equal(prefs.get('trafficUnit'), 'MiB/s');
  assert.equal(env.errors.length, 3);
  assert.equal(await prefs.save('summaryMinutes', null), true);
  assert.equal(prefs.get('summaryMinutes'), null);
});

test('read-only users see router values and neither migrate nor save browser state', async () => {
  const env = fixture({values: {usageRange: 'week'}, writable: false, browser: [['netdiag.trafficUnit', 'GB/s']]});
  const prefs = env.create();
  await prefs.load();
  assert.equal(prefs.canWrite, false);
  assert.equal(prefs.get('usageRange'), 'week');
  assert.equal(prefs.get('trafficUnit'), 'auto-bytes');
  assert.equal(await prefs.save('usageRange', 'billing'), false);
  assert.deepEqual(env.writes, []);
});
