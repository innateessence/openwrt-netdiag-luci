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

test('automatic units switch at exact decimal and binary thresholds, including float32 history', () => {
  const {displayRateUnit,rateFactors} = new Function(source + '\nreturn {displayRateUnit, rateFactors};')();
  for (const [choice, divisor, base, labels] of [
    ['auto-bits', 1000000, 1000, ['b/s', 'kb/s', 'Mb/s', 'Gb/s', 'Tb/s']],
    ['auto-bytes', 125000, 1000, ['B/s', 'KB/s', 'MB/s', 'GB/s', 'TB/s']],
    ['auto-binary-bits', 1000000, 1024, ['b/s', 'Kib/s', 'Mib/s', 'Gib/s', 'Tib/s']],
    ['auto-binary-bytes', 125000, 1024, ['B/s', 'KiB/s', 'MiB/s', 'GiB/s', 'TiB/s']],
  ]) {
    assert.equal(displayRateUnit(0, choice), labels[0]);
    for (const [index, unit] of labels.entries()) {
      const threshold = base ** index / divisor;
      assert.equal(displayRateUnit(threshold, choice), unit);
      assert.equal(displayRateUnit(Math.fround(threshold), choice), unit);
      assert.equal(displayRateUnit(threshold * 0.999, choice), labels[Math.max(0, index - 1)]);
      assert.equal(displayRateUnit(threshold * 1.001, choice), unit);
      assert.ok(Math.abs(threshold * rateFactors[unit] - 1) < 1e-12);
    }
  }
});

test('all 24 choices have unique stored values and round-trip on both controls', async () => {
  const {displayRateFormats, displayRateScales, joinRateChoice, splitRateChoice, ratePreview} =
    new Function(source + '\nreturn {displayRateFormats, displayRateScales, joinRateChoice, splitRateChoice, ratePreview};')();
  const keys = new Set();
  const env = fixture();
  const prefs = env.create();
  await prefs.load();
  for (const [format] of displayRateFormats) {
    for (const [scale, label] of displayRateScales(format)) {
      const key = joinRateChoice(format, scale);
      keys.add(key);
      assert.deepEqual(splitRateChoice(key), {format, scale});
      assert.equal(await prefs.save('trafficUnit', key), true);
      assert.equal(await prefs.save('linkUnit', key), true);
      const after = env.create();
      await after.load();
      for (const field of ['trafficUnit', 'linkUnit']) assert.equal(after.get(field), key);
      if (scale !== 'auto') assert.equal(ratePreview(0, key), '0 ' + label);
    }
  }
  assert.equal(keys.size, 24);
  assert.equal(joinRateChoice('db', '1'), 'Kb/s');
  assert.equal(joinRateChoice('ib', '5'), '');
  assert.equal(joinRateChoice('bad', '2'), '');
  assert.equal(joinRateChoice('__proto__', '2'), '');
  assert.equal(ratePreview(946.906071, 'auto-binary-bytes'), '112.88 MiB/s');
  assert.equal(ratePreview(946.906071, 'auto-bytes'), '118.36 MB/s');
  assert.equal(ratePreview(10000, 'auto-bits'), '10 Gb/s');
  assert.equal(ratePreview(null, 'auto-bytes'), '—');
  assert.equal(ratePreview(0.000001, 'b/s'), '1 b/s');
  assert.notEqual(ratePreview(0.000001, 'TiB/s'), '0 TiB/s');
});
