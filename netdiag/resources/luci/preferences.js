const displayPreferenceFile = '/etc/netdiag/display.json';
const displayPreferenceController = '/usr/sbin/netdiagctl';
const displayWindowChoices = [1, 5, 10, 15, 30, 60, 360, 720, 1440, 4320, 10080, 43200];
const displayRefreshChoices = [0, 1, 2, 3, 5, 10, 15, 30, 60];
const displayUnitChoices = [
 ['auto-bits', 'Auto (bits)'], ['auto-bytes', 'Auto (bytes)'],
 ...['Kb/s', 'KB/s', 'Mb/s', 'MB/s', 'Gb/s', 'GB/s', 'KiB/s', 'MiB/s', 'GiB/s'].map(unit => [unit, unit]),
];
const displayUsageCalendar = [
 ['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['month', 'This month'],
 ['last-month', 'Last month'], ['billing', 'Custom billing cycle'],
];
const displayWindowKeys = ['summaryMinutes', 'reachabilityMinutes', 'dnsMinutes'];
const displayChoices = {
 ...Object.fromEntries(displayWindowKeys.map(key => [key, [null, ...displayWindowChoices]])),
 performanceMinutes: displayWindowChoices,
 usageRange: [...displayUsageCalendar.map(([key]) => key), ...displayWindowChoices.map(String)],
 usageBillingDay: Array.from({length: 31}, (_, day) => day + 1),
 interfaceRefreshSeconds: displayRefreshChoices,
 trafficUnit: displayUnitChoices.map(([key]) => key),
 linkUnit: displayUnitChoices.map(([key]) => key),
};
const displayDefaults = {
 ...Object.fromEntries(displayWindowKeys.map(key => [key, null])),
 performanceMinutes: 1440, usageRange: 'today', usageBillingDay: 1, interfaceRefreshSeconds: 2,
 linkUnit: 'auto-bits',
};

const displayWindowLabel = n => n < 60 ? n + 'm' : n <= 1440 ? n / 60 + 'h' : n / 1440 + 'd';

function displayPreferenceValue(key, stored, profile) {
 if (Object.hasOwn(stored, key)) return stored[key];
 if (key === 'trafficUnit') return profile?.traffic_auto_base === 'bytes' ? 'auto-bytes' : 'auto-bits';
 return displayDefaults[key];
}

function validDisplayPreference(key, value) {
 return Object.hasOwn(displayChoices, key) && displayChoices[key].includes(value);
}

function parseDisplayPreferences(raw) {
 const values = JSON.parse(raw);
 if (!values || typeof values !== 'object' || Array.isArray(values) ||
     !Object.entries(values).every(([key, value]) => validDisplayPreference(key, value)))
  throw new Error('Invalid display preferences.');
 return values;
}

async function readDisplayPreferences() {
 try {
  return parseDisplayPreferences(await fs.read(displayPreferenceFile));
 } catch (error) {
  if (error.name === 'NotFoundError') return {};
  throw error;
 }
}

function displayPreferencePatch(changes, baseline) {
 return {changes, expected: Object.fromEntries(Object.keys(changes).map(key => [key, baseline[key] ?? null]))};
}

function displayPreferenceError(result) {
 const error = new Error((result.stderr || result.stdout || 'Could not save display preferences.').trim());
 error.conflict = result.code === 2;
 return error;
}

async function writeDisplayPreferences(changes, baseline) {
 const result = await fs.exec(displayPreferenceController, ['preferences', JSON.stringify(displayPreferencePatch(changes, baseline))]);
 if (result.code !== 0) throw displayPreferenceError(result);
 return parseDisplayPreferences(result.stdout);
}

function browserDisplayPreferences(profile, keys) {
 const values = {};
 try {
  for (const key of keys) {
   const browserValue = window.localStorage.getItem('netdiag.' + key);
   if (browserValue == null || browserValue === '') continue;
   const value = key === 'trafficUnit' && browserValue === 'Auto' ? displayPreferenceValue(key, {}, profile) :
    typeof displayChoices[key].find(item => item != null) === 'number' ? Number(browserValue) : browserValue;
   if (validDisplayPreference(key, value)) values[key] = value;
  }
 } catch (error) {
  // Browser storage may be unavailable.
 }
 return values;
}

function dashboardPreferences(initialProfile, notifyError = () => {}, native = true) {
 let profile = initialProfile, stored = {}, ready = false;
 let queue = Promise.resolve();
 const pending = new Map();
 const canWrite = !native || L.hasViewPermission() === true;

 async function load() {
  if (!native) {
   stored = browserDisplayPreferences(profile, Object.keys(displayChoices));
   ready = true;
   return;
  }
  try {
   stored = await readDisplayPreferences();
   ready = true;
   if (!canWrite) return;
   const browser = browserDisplayPreferences(profile, ['interfaceRefreshSeconds', 'trafficUnit', 'usageRange', 'usageBillingDay']);
   const changes = Object.fromEntries(Object.entries(browser).filter(([key, value]) =>
    !Object.hasOwn(stored, key) && value !== displayPreferenceValue(key, stored, profile)));
   if (Object.keys(changes).length) {
    try {
     stored = await writeDisplayPreferences(changes, stored);
    } catch (error) {
     if (!error.conflict) throw error;
     stored = await readDisplayPreferences();
    }
   }
  } catch (error) {
   notifyError(error.message || String(error));
  }
 }

 function save(key, value) {
  if (!canWrite || !validDisplayPreference(key, value)) return Promise.resolve(false);
  const change = {value, expected: pending.has(key) ? pending.get(key).value : stored[key] ?? null};
  pending.set(key, change);
  async function update() {
   try {
    if (!native) {
     if (value === null) delete stored[key];
     else stored[key] = value;
     try {
      if (value === null) window.localStorage.removeItem('netdiag.' + key);
      else window.localStorage.setItem('netdiag.' + key, String(value));
     } catch (error) {
      // The choice still applies for this visit.
     }
    } else {
     if (!ready) {
      stored = await readDisplayPreferences();
      ready = true;
     }
     stored = await writeDisplayPreferences({[key]: value}, {[key]: change.expected});
    }
    return true;
   } catch (error) {
    if (error.conflict) {
     try {
      stored = await readDisplayPreferences();
     } catch (readError) {
      ready = false;
     }
    }
    notifyError(error.message || String(error));
    return false;
   } finally {
    if (pending.get(key) === change) pending.delete(key);
   }
  }
  queue = queue.then(update);
  return queue;
 }

 return {
  canWrite, load, save,
  get(key) { return pending.has(key) ? pending.get(key).value : displayPreferenceValue(key, stored, profile); },
  profile(value) { profile = value; },
 };
}
