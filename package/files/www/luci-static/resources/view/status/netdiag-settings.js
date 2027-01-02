'use strict';
'require view';
'require fs';
'require poll';
'require ui';

// INSERT TIME DISPLAY
// INSERT DISPLAY PREFERENCES

const configPath = '/etc/netdiag/config.json';
const servicePath = '/tmp/netdiag-app/service.json';
const controller = '/usr/sbin/netdiagctl';
const interfaceName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$/;
const validName = name => typeof name === 'string' && name === name.trim() && interfaceName.test(name);
const integerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const sizeDigits = {KB: 3, MB: 6, GB: 9, TB: 12};
const newFields = {access_point_ipv6: null, wan_download_mbps: 0, wan_upload_mbps: 0};
const intervals = {ping_interval: [1, 2, 5, 12], dns_interval: [5, 10, 30, 60], rolling_minutes: displayWindowChoices};
const metrics = {latency: _('Latency'), jitter: _('Jitter'), loss: _('Packet loss'), dns: _('DNS')};

function validMetricDays(days) {
  return days && typeof days === 'object' && !Array.isArray(days) &&
    Object.entries(days).every(([key, value]) => Object.hasOwn(metrics, key) && integerIn(value, 1, 365000));
}

function validOverrides(names) {
  return names && typeof names === 'object' && !Array.isArray(names) && Object.keys(names).length <= 128 &&
    Object.entries(names).every(([key, name]) => validName(key) && typeof name === 'string' &&
      name && name === name.trim() && Array.from(name).length <= 64 && !/[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(name));
}

function validIPv4(value) {
  return typeof value === 'string' && value === value.trim() &&
    /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(value) &&
    value.split('.').every(part => Number(part) <= 255);
}

function validIPv6(value) {
  if (typeof value !== 'string' || !/^[a-f0-9:.]+$/i.test(value) || !value.includes(':')) return false;
  try {
    // Canonicalize first so expanded and abbreviated special addresses agree.
    const host = new URL('http://[' + value + ']/').hostname;
    const mapped = /^\[::ffff:[a-f0-9]+:[a-f0-9]+\]$/.test(host);
    return host !== '[::]' && host !== '[::1]' && !/^\[ff[0-9a-f]{2}:/.test(host) && !mapped;
  } catch (error) {
    return false;
  }
}

function upgradeProfile(profile) {
  if (profile && typeof profile === 'object' && Object.keys(profile).length === 20 &&
      Object.keys(newFields).every(key => !Object.hasOwn(profile, key)))
    return {...profile, ...newFields};
  return profile;
}

function validProfile(profile) {
  if (!profile || typeof profile !== 'object' || Object.keys(profile).length !== 23)
    return false;

  const ports = profile.monitored_interfaces;
  const ap = profile.access_point_ipv4;
  const lan = profile.lan_uplink;
  const bridge = profile.lan_bridge;
  return typeof profile.enabled === 'boolean' && typeof profile.speedtest_enabled === 'boolean' &&
    validName(profile.wan_interface) && (lan === '' || validName(lan)) &&
    (validName(bridge) || (bridge === '' && !lan && ap === null && profile.access_point_ipv6 === null)) &&
    profile.wan_interface !== lan &&
    Array.isArray(ports) && ports.length >= 1 && ports.length <= 128 && ports.every(validName) &&
    new Set(ports).size === ports.length && ports.includes(profile.wan_interface) && (!lan || ports.includes(lan)) &&
    integerIn(profile.wan_expected_mbps, 0, 400000) && integerIn(profile.lan_expected_mbps, 0, 400000) &&
    integerIn(profile.wan_download_mbps, 0, 400000) && integerIn(profile.wan_upload_mbps, 0, 400000) &&
    (ap === null || validIPv4(ap)) &&
    (profile.access_point_ipv6 === null || validIPv6(profile.access_point_ipv6)) &&
    typeof profile.nvme_controller === 'string' && profile.nvme_controller === profile.nvme_controller.trim() &&
    /^(nvme\d+)?$/.test(profile.nvme_controller) &&
    ['ram', 'disk'].includes(profile.storage) && ['bits', 'bytes'].includes(profile.traffic_auto_base) &&
    Object.entries(intervals).every(([key, values]) => values.includes(profile[key])) &&
    validMetricDays(profile.metric_days) &&
    (profile.retention_bytes === null || integerIn(profile.retention_bytes, 1, Number.MAX_SAFE_INTEGER)) &&
    (profile.retention_count === null || integerIn(profile.retention_count, 1, 365000)) &&
    ['days', 'months', 'years'].includes(profile.retention_unit) && validOverrides(profile.port_names);
}

function sameProfile(profile, reported) {
  reported = upgradeProfile(reported);
  if (!validProfile(reported)) return false;
  return Object.entries(profile).every(([key, value]) => {
    if (key === 'port_names' || key === 'metric_days')
      return Object.keys(value).length === Object.keys(reported[key]).length &&
        Object.entries(value).every(([item, entry]) => Object.hasOwn(reported[key], item) && reported[key][item] === entry);
    return JSON.stringify(value) === JSON.stringify(reported[key]);
  });
}

// Preserve exact byte counts, including the 8 MiB default, across decimal unit conversions.
function displaySize(bytes) {
  if (bytes === null) return ['', 'GB'];
  const unit = Object.keys(sizeDigits).reverse().find(key => bytes >= 10 ** sizeDigits[key]) || 'KB';
  const digits = sizeDigits[unit];
  const text = String(bytes).padStart(digits + 1, '0');
  return [(text.slice(0, -digits) + '.' + text.slice(-digits)).replace(/\.?0+$/, ''), unit];
}

function parseSize(input, unit) {
  if (!input) return null;
  const digits = sizeDigits[unit];
  const parts = input.match(/^(\d*)(?:\.(\d*))?$/);
  if (parts && input !== '.') {
    const fraction = (parts[2] || '').replace(/0+$/, '');
    const bytes = Number(parts[1] + fraction.padEnd(digits, '0'));
    if (fraction.length <= digits && Number.isSafeInteger(bytes) && bytes > 0) return bytes;
  }
  throw new Error(_('Enter a positive size in whole bytes or leave the size blank.'));
}

async function readProfile() {
  let raw;
  try {
    raw = await fs.read(configPath);
  } catch (error) {
    if (error.name === 'NotFoundError') return {state: 'missing'};
    if (error.name === 'NoDataError') return {state: 'invalid'};
    return {state: error.name === 'PermissionError' ? 'denied' : 'unreadable'};
  }
  try {
    const profile = upgradeProfile(JSON.parse(raw));
    if (validProfile(profile)) return {state: 'valid', profile};
  } catch (error) {
    return {state: 'invalid'};
  }
  return {state: 'invalid'};
}

async function readSuggestions() {
  try {
    const result = await fs.exec(controller, ['suggest']);
    if (result.code !== 0) throw new Error();
    const suggested = JSON.parse(result.stdout);
    suggested.profile = upgradeProfile(suggested.profile);
    if (!validProfile(suggested.profile) || !Array.isArray(suggested.interfaces)) throw new Error();
    return suggested;
  } catch (error) {
    return null;
  }
}

const collectorLabels = {
  starting: _('Collector starting'),
  waiting: _('Collector waiting'),
  running: _('Collector running'),
  error: _('Collector failed'),
  disabled: _('Collector stopped'),
};

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

// Pass only a request ID to the controller. The topic must not appear in
// process arguments, the public profile, diagnostic reports or browser storage.
async function stageTopic(url) {
  const bytes = window.crypto.getRandomValues(new Uint8Array(16));
  const id = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  try {
    await fs.write('/tmp/netdiag-app/ntfy.input', JSON.stringify({id, url}), 384);
    return id;
  } catch (error) {
    throw new Error(_('Could not save the ntfy topic. Check LuCI permissions and try again.'));
  }
}

function alertControls(initial) {
  const topic = E('input', {
    type: 'password', id: 'nd-setting-ntfy_url', 'class': 'cbi-input-text',
    autocomplete: 'new-password', autocapitalize: 'off', spellcheck: 'false',
  });
  const disable = E('input', {type: 'checkbox', id: 'nd-setting-ntfy_disable'});
  const clear = E('label', {'class': 'nd-disable', for: 'nd-setting-ntfy_disable'},
    [E('span', {}, _('Disable alerts and remove the URL')), disable]);
  const redirect = E('input', {type: 'checkbox', id: 'nd-setting-ntfy_redirect'});
  const confirmRedirect = E('label', {'class': 'nd-disable', for: 'nd-setting-ntfy_redirect'},
    [E('span', {}, _('Send queued alerts to this new topic')), redirect]);
  const status = E('div', {'class': 'nd-queue', role: 'status'});
  const test = E('button', {'class': 'btn cbi-button', type: 'button'}, _('Send test notification'));
  const testStatus = E('span', {role: 'status'});
  let lastRequest = 0;
  let known;
  let approvedTopic = '';
  let testing = false;
  let revision = 0;
  function updateRedirect() {
    confirmRedirect.hidden = !known?.pending || disable.checked || !topic.value.trim();
    if (confirmRedirect.hidden || approvedTopic !== topic.value.trim()) {
      approvedTopic = '';
      redirect.checked = false;
    }
    test.disabled = testing || !known?.configured || !['idle', 'sending', 'retrying'].includes(known.state) ||
      disable.checked || !!topic.value.trim();
  }
  redirect.addEventListener('change', () => {
    revision++;
    approvedTopic = redirect.checked ? topic.value.trim() : '';
  });
  topic.addEventListener('input', () => {
    revision++;
    updateRedirect();
  });
  function render(info) {
    const states = {
      idle: _('Ready'), sending: _('Sending'), paused: _('Paused'),
      retrying: _('Retrying'), error: _('Delivery error'),
    };
    if (typeof info?.configured !== 'boolean' || !Number.isInteger(info.pending) ||
        !Number.isInteger(info.capacity) || !Object.hasOwn(states, info.state)) {
      known = null;
      updateRedirect();
      setText(status, _('Queue status unavailable'));
      return;
    }
    known = info;
    clear.hidden = !info.configured;
    if (clear.hidden) disable.checked = false;
    topic.disabled = disable.checked;
    topic.placeholder = info.configured ? _('Saved · Replace URL') : 'https://ntfy.sh/your-topic';
    updateRedirect();
    const parts = [info.configured || info.pending || info.state === 'error' ? states[info.state] : _('Off')];
    if (info.state === 'retrying' && info.retry_seconds > 0)
      parts[0] = _('Next retry in') + ' ' + info.retry_seconds + 's';
    if (info.state === 'retrying' && integerIn(info.http_status, 100, 599))
      parts.push('HTTP ' + info.http_status);
    parts.push(info.pending + ' / ' + info.capacity + ' ' + _('queued'));
    if (info.overflow > 0) parts.push(info.overflow + ' ' + _('over capacity'));
    if (info.state === 'error') parts.push(_('Check the queue or replace the saved URL.'));
    else if (info.pending && !info.configured) parts.push(_('Re-enter the same topic URL to resume.'));
    else if (info.pending && info.state === 'paused') parts.push(_('Enable monitoring to resume.'));
    else if (info.pending) parts.push(_('Changing topics requires confirmation.'));
    setText(status, parts.join(' · '));
    status.setAttribute('data-state', info.overflow || info.state === 'error' ? 'error' :
      (info.configured || info.pending ? info.state : 'off'));
  }

  async function refresh() {
    const request = ++lastRequest;
    let info;
    try {
      const result = await fs.exec(controller, ['alerts']);
      if (result.code === 0) info = JSON.parse(result.stdout);
    } catch (error) {
      // An unreachable status endpoint should leave unrelated settings editable.
    }
    if (request === lastRequest) render(info);
  }

  clear.hidden = true;
  confirmRedirect.hidden = true;
  topic.placeholder = 'https://ntfy.sh/your-topic';
  disable.addEventListener('change', () => {
    revision++;
    topic.disabled = disable.checked;
    updateRedirect();
  });
  test.addEventListener('click', async () => {
    if (test.disabled) return;
    testing = true;
    updateRedirect();
    setText(testStatus, '');
    try {
      const result = await fs.exec(controller, ['test-alert']);
      if (result.code !== 0) throw new Error((result.stderr || _('Could not queue the test notification.')).trim());
      setText(testStatus, _('Test notification queued.'));
    } catch (error) {
      setText(testStatus, error.message || _('Could not queue the test notification.'));
    } finally {
      testing = false;
      updateRedirect();
      await refresh();
    }
  });
  render(initial);
  poll.add(async () => {
    if (!document.hidden && (!known || known.configured || known.pending || known.state === 'error')) await refresh();
  }, 15);

  return {
    topic, clear, confirmRedirect, status,
    get revision() { return revision; },
    dirty() { return disable.checked || !!topic.value.trim(); },
    testRow: E('div', {'class': 'nd-toolbar'}, [test, testStatus]),
    async change() {
      if (disable.checked) return {ntfy_change: 'disable'};
      const url = topic.value.trim();
      if (!url) return null;
      if (!/^https:\/\/ntfy\.sh\/[a-zA-Z0-9_-]{1,64}$/.test(url))
        throw new Error(_('Use https://ntfy.sh/ followed by a single topic name.'));
      const allowRedirect = !confirmRedirect.hidden && redirect.checked && approvedTopic === url;
      const id = await stageTopic(url);
      return allowRedirect ? {ntfy_change: id, ntfy_redirect: true} : {ntfy_change: id};
    },
    async saved(change, submittedRevision) {
      if (change) {
        if (revision === submittedRevision) {
          disable.checked = false;
          topic.value = '';
          topic.disabled = false;
        }
        known = null;
        updateRedirect();
      }
      if (change || known?.configured || known?.pending) await refresh();
    },
  };
}

function ruleControls(data) {
  if (!data?.config || !data.spec || !data.defaults) return null;
  const labels = {
    wan_route: _('Missing IPv4 route'), wan_v4: _('WAN reachability (IPv4)'), wan_v6: _('WAN reachability (IPv6)'),
    short_wan: _('Brief WAN reachability loss'), ap: _('Access point (IPv4)'), ap6: _('Access point (IPv6)'),
    dns: _('DNS failures (A records)'), slow_dns: _('Slow DNS (A records)'), loss: _('IPv4 packet loss'),
    latency: _('IPv4 latency'), jitter: _('IPv4 jitter'), loss6: _('IPv6 packet loss'), latency6: _('IPv6 latency'),
    jitter6: _('IPv6 jitter'), dns6: _('DNS failures (AAAA records)'), slow_dns6: _('Slow DNS (AAAA records)'),
    link: _('Link state and speed'), errors: _('Port errors'),
    drops: _('Port drops'), flaps: _('Carrier changes'), cpu_load: _('CPU utilization'), cpu: _('CPU temperature'),
    nvme: _('NVMe temperature'), conntrack: _('Connection tracking'), memory: _('Free RAM'),
    disk: _('Free history storage'), speedtest: _('Missing daily speed test'),
  };
  const severityChoices = [['warning', _('Warning')], ['critical', _('Critical')]];
  let previous = data.config;
  let repair = data.invalid === true;
  const repairNotice = E('p', {'class': 'nd-error'}, _('Saved alert rules could not be read. Save to replace them.'));
  repairNotice.hidden = !repair;
  const fields = {};

  function labeled(id, label, control) {
    return E('label', {for: id}, [E('span', {}, label), control]);
  }

  function choice(id, label, choices, value) {
    const control = E('select', {id, 'class': 'cbi-input-select'}, choices.map(([key, text]) => E('option', {value: key}, text)));
    control.value = value ?? '';
    return [control, labeled(id, label, control)];
  }

  function number(id, label, value, min, max, placeholder, integer) {
    const control = E('input', {id, type: 'number', placeholder, 'class': 'cbi-input-text'});
    control.min = min;
    control.max = max;
    control.step = integer ? 1 : 'any';
    control.value = String(value ?? '');
    return [control, labeled(id, label, control)];
  }

  const [severity, severityField] = choice('nd-setting-alert-severity', _('Minimum ntfy severity'), [
    ['warning', _('Warning and Critical')], ['critical', _('Critical only')],
  ], data.config.ntfy_severity);
  const [family, familyField] = choice('nd-setting-alert-family', _('ntfy IP versions'), [
    ['both', _('IPv4 and IPv6')], ['ipv4', 'IPv4'], ['ipv6', 'IPv6'],
  ], data.config.ntfy_family);

  const rules = Object.entries(labels).flatMap(([key, label]) => {
    const spec = data.spec[key], defaults = data.defaults[key];
    if (!spec || !defaults) return [];
    const config = {...defaults, ...data.config.rules?.[key]};
    const id = 'nd-setting-alert-' + key;
    const enabled = E('input', {id: id + '-enabled', type: 'checkbox'});
    enabled.checked = config.enabled;
    const fieldsNode = [];
    const controls = {enabled};
    function append(name, pair) {
      controls[name] = pair[0];
      fieldsNode.push(pair[1]);
    }
    if (spec.unit) {
      const threshold = spec.threshold ?? _('Automatic');
      append('warning', number(id + '-warning', _('Warning') + ' (' + spec.unit + ')',
        config.warning, 0, spec.maximum, threshold, false));
      append('critical', number(id + '-critical', _('Critical') + ' (' + spec.unit + ')',
        config.critical, 0, spec.maximum, _('Off'), false));
      append('recovery', number(id + '-recovery', _('Recovery') + ' (' + spec.unit + ')',
        config.recovery, 0, spec.maximum, _('Warning threshold'), false));
    } else {
      append('severity', choice(id + '-severity', _('Severity'), [['', _('Automatic')], ...severityChoices], config.severity));
    }
    const min = spec.short ? 2 : 0, max = spec.short ? 60 : 86400;
    append('trigger_seconds', number(id + '-trigger_seconds', _('Trigger delay (s)'), config.trigger_seconds,
      min, max, spec.short ? defaults.trigger_seconds : spec.samples + ' ' + _('samples'), true));
    append('recovery_seconds', number(id + '-recovery_seconds', _('Recovery delay (s)'), config.recovery_seconds,
      min, max, spec.short ? defaults.recovery_seconds : spec.recovery_samples + ' ' + _('samples'), true));
    const state = E('span', {'class': 'nd-rule-state'});
    function show() {
      setText(state, enabled.checked ? _('On') : _('Off'));
      for (const [name, control] of Object.entries(controls)) {
        if (name !== 'enabled') control.disabled = !enabled.checked;
      }
    }
    enabled.addEventListener('change', show);
    show();
    fields[key] = controls;
    return [E('details', {'class': 'nd-alert-rule'}, [
      E('summary', {}, [label, state]),
      E('div', {'class': 'nd-rule-grid'}, [labeled(id + '-enabled', _('Enable rule'), enabled), ...fieldsNode]),
      ...(spec.short ? [E('p', {}, _('Uses consecutive missed pings to both WAN targets. A scheduled batch records the event after it sees replies return.'))] : []),
    ])];
  });

  function value(name, control) {
    if (name === 'enabled') return control.checked;
    if (name === 'severity') return control.value || null;
    if (control.validity?.badInput) throw new Error(_('Enter a valid number.'));
    if (!control.value.trim()) return null;
    const amount = Number(control.value);
    if (!Number.isFinite(amount) || amount < Number(control.min) || amount > Number(control.max) ||
        (name.endsWith('_seconds') && !Number.isInteger(amount)))
      throw new Error(_('Enter a value in the allowed range.'));
    return amount;
  }

  function snapshot() {
    return JSON.stringify([severity.value, family.value, Object.values(fields).map(controls =>
      Object.entries(controls).map(([key, control]) => key === 'enabled' ? control.checked :
        control.validity?.badInput ? null : control.value.trim()))]);
  }
  let savedSnapshot = snapshot();

  return {
    node: E('details', {'class': 'nd-alert-rules'}, [
      E('summary', {}, _('Alert Rules')),
      E('div', {'class': 'nd-rule-grid'}, [severityField, familyField]),
      E('p', {}, _('IP selection applies to protocol-specific notifications. Other rules can send on either setting.')),
      E('p', {}, _('Most rules use completed samples, about one per minute. Leave a delay blank to use the sample count shown.')),
      repairNotice,
      ...rules,
    ]),
    changes() {
      const rules = {};
      for (const [key, controls] of Object.entries(fields)) {
        const spec = data.spec[key], defaults = data.defaults[key];
        try {
          const result = controls.enabled.checked ?
            Object.fromEntries(Object.entries(controls).map(([name, control]) => [name, value(name, control)])) :
            {...defaults, ...previous.rules?.[key], enabled: false};
          if (spec.short && (result.trigger_seconds === null || result.recovery_seconds === null))
            throw new Error(_('Set a trigger and recovery delay.'));
          if (spec.unit) {
            const warning = result.warning ?? spec.threshold;
            if (warning === null && (result.critical !== null || result.recovery !== null))
              throw new Error(_('Set a warning threshold first.'));
            if ((result.critical !== null && (spec.low ? result.critical > warning : result.critical < warning)) ||
                (result.recovery !== null && (spec.low ? result.recovery < warning : result.recovery > warning)))
              throw new Error(spec.low ? _('Critical must be at or below Warning. Recovery must be at or above Warning.') :
                _('Critical must be at or above Warning. Recovery must be at or below Warning.'));
          }
          const changes = Object.fromEntries(Object.entries(defaults).filter(([name, base]) => result[name] !== base)
            .map(([name]) => [name, result[name]]));
          if (Object.keys(changes).length) rules[key] = changes;
        } catch (error) {
          throw new Error(labels[key] + ' — ' + error.message);
        }
      }
      const next = {ntfy_severity: severity.value, ntfy_family: family.value, rules};
      return !repair && JSON.stringify(next) === JSON.stringify(previous) ? null : next;
    },
    saved(next, submitted) {
      savedSnapshot = submitted;
      if (!next) return;
      previous = next;
      repair = false;
      repairNotice.hidden = true;
    },
    snapshot,
    dirty() { return snapshot() !== savedSnapshot; },
  };
}

return view.extend({
  async load() {
    const canWrite = L.hasViewPermission() === true;
    const [config, display] = await Promise.all([readProfile(), readDisplayPreferences().catch(() => null)]);
    const suggestions = canWrite && ['valid', 'missing', 'invalid'].includes(config.state) ? await readSuggestions() : null;
    return {config, suggestions, display, canWrite};
  },

  async render({config, suggestions, display, canWrite}) {
    const configured = E('p', {'class': 'nd-error'});
    const service = E('span', {'role': 'status', 'class': 'nd-service'});
    const form = E('div', {'class': 'cbi-map', 'id': 'nd-settings'}, [
      E('link', {rel: 'stylesheet', href: L.resource('view/status/netdiag-settings.css') + '?v=@ND_CSS_REVISION@'}),
      E('div', {'class': 'nd-heading'}, [E('h2', {}, _('Settings')), service]),
      configured,
    ]);
    const rgb = getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g);
    if (rgb && +rgb[0] + +rgb[1] + +rgb[2] < 340 && rgb[3] !== '0') form.classList.add('nd-dark');

    let configuredState = config.state;
    let configuredProfile = config.profile;
    const configLabels = {
      missing: _('The configuration file is missing.'),
      invalid: _('The saved configuration is invalid.'),
      denied: _('LuCI permission to read the configuration was denied.'),
      unreadable: _('The configuration could not be read.'),
    };
    function showConfiguration() {
      configured.hidden = configuredState === 'valid';
      setText(configured, configured.hidden ? '' : configLabels[configuredState]);
    }

    let serviceRequest = 0;
    async function refreshService() {
      const request = ++serviceRequest;
      let message;
      try {
        const state = JSON.parse(await fs.read(servicePath));
        const label = Object.hasOwn(collectorLabels, state?.state) && collectorLabels[state.state];
        if (!label || !Number.isFinite(state.ts) || typeof state.message !== 'string') throw new Error();
        if (configuredProfile && !sameProfile(configuredProfile, state.profile)) {
          message = _('Waiting for collector status for the saved profile.');
        } else if (!configuredProfile && (state.profile !== null || state.state !== 'error')) {
          message = _('Collector status is unavailable.');
        } else {
          const age = Date.now() / 1000 - state.ts;
          const stopped = state.state === 'disabled' && configuredProfile?.enabled === false;
          const detail = !stopped && state.state !== 'running' && state.message;
          message = age < -120 || (age > 180 && !stopped) ? _('Collector status is stale.') :
            label + (detail ? ' · ' + detail : '');
        }
      } catch (error) {
        if (error.name === 'NotFoundError') {
          message = configuredProfile?.enabled === false ?
            _('No collector heartbeat recorded.') : _('Collector status is unavailable.');
        } else {
          message = error.name === 'PermissionError' ?
            _('LuCI permission to read collector status was denied.') : _('Collector status could not be read.');
        }
      }
      if (request === serviceRequest) {
        setText(service, message);
        service.setAttribute('data-running', String(message === collectorLabels.running));
      }
    }

    showConfiguration();
    poll.add(refreshService, 5);
    await refreshService();

    if (!canWrite) form.append(E('p', {}, _('This view is read-only. Settings can only be changed with write permission.')));
    let repairing = ['missing', 'invalid'].includes(config.state);
    const profile = config.profile || (canWrite && repairing ? suggestions?.profile : null);
    if (!profile) {
      if (canWrite) {
        const reload = E('button', {'class': 'btn cbi-button', 'type': 'button'}, _('Reload settings'));
        reload.addEventListener('click', () => window.location.reload());
        if (repairing) form.append(E('p', {}, _('Could not load suggested settings for recovery.')));
        form.append(reload);
      }
      return form;
    }

    const fields = {};
    const selectOptions = choices => choices.map(([value, text]) => E('option', {value}, [text]));
    function select(id, label, choices, value) {
      const control = E('select', {id, 'aria-label': label, 'class': 'cbi-input-select'}, selectOptions(choices));
      control.value = String(value);
      control.disabled = !canWrite;
      return control;
    }

    function field(key, label, desc, kind, choices) {
      const id = 'nd-setting-' + key;
      let control;
      if (kind === 'select') {
        control = select(id, label, choices, profile[key]);
      } else if (kind === 'check') {
        control = E('input', {id, 'type': 'checkbox'});
        control.checked = profile[key];
      } else {
        control = E('input', {id, 'type': kind === 'number' ? 'number' : 'text', 'class': 'cbi-input-text'});
        control.value = profile[key] ?? '';
        if (kind === 'number') {
          control.min = 0;
          control.max = 400000;
          control.step = 1;
        }
      }
      control.disabled = !canWrite;
      fields[key] = {control, kind};
      return row(id, label, desc, control);
    }

    function row(id, label, desc, control, extra) {
      const copy = [E('label', {'class': 'cbi-value-title', 'for': id}, label)];
      if (desc) {
        control.setAttribute('aria-describedby', id + '-desc');
        copy.push(E('div', {'id': id + '-desc', 'class': 'nd-help'}, desc));
      }
      return E('div', {'class': control.type === 'checkbox' ? 'cbi-value nd-toggle' : 'cbi-value'}, [
        E('div', {'class': 'nd-copy'}, copy),
        E('div', {'class': 'cbi-value-field'}, [
          extra ? E('div', {'class': 'nd-pair'}, [control, extra]) : control,
        ]),
      ]);
    }

    function section(title, ...content) {
      return E('div', {'class': 'cbi-section'}, [E('h3', {}, title), ...content]);
    }

    function intervalField(key, label, desc, unit) {
      return field(key, label, desc, 'select', intervals[key].map(n => [String(n), n + ' ' + unit]));
    }

    const displayFields = {};
    let savedDisplay = display || {};
    function displayField(key, label, choices, desc = '') {
      const id = 'nd-setting-' + key;
      const control = select(id, label, choices, displayPreferenceValue(key, savedDisplay, profile) ?? '');
      if (display === null) control.disabled = true;
      displayFields[key] = control;
      return row(id, label, desc, control);
    }

    function rateField(key, label, formatLabel, scaleLabel, sample, onChange) {
      const id = 'nd-setting-' + key;
      const format = select(id + '-format', formatLabel, displayRateFormats.map(([value, name]) => [value, _(name)]), '');
      const scale = select(id + '-scale', scaleLabel, [], '');
      const preview = E('output', {id: id + '-preview', 'aria-live': 'polite'});
      if (display === null) format.disabled = scale.disabled = true;

      function setScale(value) {
        const choices = displayRateScales(format.value).map(([key, name]) => [key, key === 'auto' ? _(name) : name]);
        scale.replaceChildren(...selectOptions(choices));
        scale.value = value;
      }

      function showExample() {
        setText(preview, _('Example') + ' · ' + ratePreview(sample, control.value));
      }

      const control = {
        get value() { return joinRateChoice(format.value, scale.value); },
        set value(value) {
          const choice = splitRateChoice(value);
          format.value = choice.format;
          setScale(choice.scale);
          showExample();
        },
      };
      control.value = displayPreferenceValue(key, savedDisplay, profile);
      displayFields[key] = control;
      function changed() {
        showExample();
        onChange?.();
      }
      format.addEventListener('change', () => {
        setScale(scale.value);
        changed();
      });
      scale.addEventListener('change', changed);

      return E('div', {'class': 'nd-rate-field', role: 'group', 'aria-labelledby': id + '-label'}, [
        E('div', {'class': 'nd-rate-heading'}, [E('strong', {id: id + '-label'}, label), preview]),
        E('div', {'class': 'nd-rate-selects'}, [
          E('label', {for: id + '-format'}, [_('Format'), format]),
          E('label', {for: id + '-scale'}, [_('Scale'), scale]),
        ]),
      ]);
    }

    function displayDraft() {
      return Object.fromEntries(Object.entries(displayFields).map(([key, control]) => [key, control.value]));
    }

    function displayChanges(draft) {
      const changes = {};
      for (const [key, value] of Object.entries(draft)) {
        if (value === String(displayPreferenceValue(key, savedDisplay, profile) ?? '')) continue;
        const choice = displayChoices[key].find(valueOfChoice => value === String(valueOfChoice ?? ''));
        if (choice === undefined) throw new Error(_('Choose a listed display preference.'));
        changes[key] = choice;
      }
      return changes;
    }

    function showSavedDisplay(next, submitted = null) {
      for (const [key, control] of Object.entries(displayFields)) {
        const previous = String(displayPreferenceValue(key, savedDisplay, profile) ?? '');
        if (control.value === (submitted?.[key] ?? previous))
          control.value = String(displayPreferenceValue(key, next, profile) ?? '');
      }
      savedDisplay = next;
      showPorts();
    }

    function amount(id, inputmode, value, placeholder = _('No limit')) {
      const input = E('input', {id, type: 'text', inputmode, placeholder, 'class': 'cbi-input-text'});
      input.value = value;
      input.disabled = !canWrite;
      return input;
    }

    const [sizeText, unit] = displaySize(profile.retention_bytes);
    const size = amount('nd-setting-retention_bytes', 'decimal', sizeText);
    const sizeUnit = select('nd-setting-size_unit', _('Size unit'), Object.keys(sizeDigits).map(u => [u, u]), unit);
    const duration = amount('nd-setting-retention_count', 'numeric', String(profile.retention_count ?? ''));
    const durationUnit = select('nd-setting-retention_unit', _('Duration unit'),
      [['days', _('Days')], ['months', _('Months')], ['years', _('Years')]], profile.retention_unit);
    const metricInputs = {};
    const metricFields = Object.entries(metrics).map(([key, label]) => {
      const id = 'nd-setting-metric_days-' + key;
      const input = amount(id, 'numeric', String(profile.metric_days[key] ?? ''), _('Shared'));
      input.setAttribute('aria-describedby', 'nd-metric-help');
      metricInputs[key] = input;
      return E('div', {}, [E('label', {'for': id}, [label, ' ', _('(days)')]), input]);
    });
    const storageNote = E('div', {'class': 'nd-note', 'role': 'status'});
    const browserNote = E('div', {'class': 'nd-error nd-note', 'role': 'status'});
    browserNote.hidden = true;
    const alerts = canWrite ? alertControls(suggestions?.alerts) : null;
    const alertRules = canWrite ? ruleControls(suggestions?.alert_rules) : null;
    const timeFormat = select('nd-setting-timeFormat', _('Time format'),
      [['24', _('24-hour')], ['12', _('12-hour')]], readTimeDisplay());
    timeFormat.addEventListener('change', () => {
      if (!canWrite) return;
      try {
        window.localStorage.setItem(timeDisplayKey, timeFormat.value);
        browserNote.hidden = true;
      } catch (error) {
        browserNote.hidden = false;
        setText(browserNote, _('Could not save the time format in this browser.'));
      }
    });
    const windows = displayWindowChoices.map(minutes => [String(minutes), displayWindowLabel(minutes)]);
    const inheritedWindows = [['', _('Default') + ' (' + displayWindowLabel(profile.rolling_minutes) + ')'], ...windows];
    const ports = new Map();
    const bridgeInfo = E('span', {role: 'status'});
    const portList = E('div', {'class': 'nd-ports'});
    const refreshLinks = E('button', {'class': 'btn cbi-button', 'type': 'button'}, _('Refresh interfaces'));
    let interfaces = suggestions?.interfaces;

    form.append(
      E('div', {'class': 'nd-settings-overview'}, [
        section(_('General'), E('div', {'class': 'nd-general-grid'}, [
          field('enabled', _('Enable monitoring'), '', 'check'),
          intervalField('ping_interval', _('Ping interval'), '', _('s')),
          intervalField('dns_interval', _('DNS interval'), '', _('s')),
        ])),
        section(_('Display'),
          ...(display === null ? [E('div', {'class': 'nd-error nd-note', 'role': 'status'},
            _('Display preferences could not be read. Reload settings to try again.'))] : []),
          E('div', {'class': 'nd-display-grid'}, [
            displayField('summaryMinutes', _('Summary window'), inheritedWindows),
            displayField('reachabilityMinutes', _('Reachability window'), inheritedWindows),
            displayField('dnsMinutes', _('Local DNS window'), inheritedWindows),
            displayField('performanceMinutes', _('Performance window'), windows),
            displayField('reliabilityDays', _('WAN reliability window'),
              displayChoices.reliabilityDays.map(days => [String(days), displayWindowLabel(days * 1440)])),
            row('nd-setting-timeFormat', _('Time format'), _('This browser only.'), timeFormat),
            displayField('interfaceRefreshSeconds', _('Interface refresh'),
              displayRefreshChoices.map(seconds => [String(seconds), seconds ? seconds + ' ' + _('s') : _('Off')])),
            displayField('usageRange', _('Usage range'), [
              ...displayUsageCalendar.map(([value, label]) => [value, value === 'billing' ? _('Billing cycle') : _(label)]), ...windows,
            ]),
            displayField('usageBillingDay', _('Billing cycle start day'), displayChoices.usageBillingDay.map(day => [String(day), String(day)])),
          ]),
          E('div', {'class': 'nd-rate-grid'}, [
            rateField('trafficUnit', _('Traffic'), _('Traffic format'), _('Traffic scale'), 946.906071),
            rateField('linkUnit', _('Link speed'), _('Link speed format'), _('Link speed scale'), 10000, showPorts),
          ]),
          browserNote),
      ]),
      ...(alerts ? [section(_('Incident alerts'),
        row('nd-setting-ntfy_url', _('ntfy topic URL'),
          _('Choose a hard-to-guess topic that allows publishing without a login. Leave blank to keep the current setting.'), alerts.topic),
        alerts.confirmRedirect, alerts.clear, alerts.status, alerts.testRow,
        ...(alertRules ? [alertRules.node] : []),
        E('div', {'class': 'nd-note'}, _('Alerts retry in order while monitoring runs. Disabling pauses delivery. Rebooting clears the RAM queue.')))] : []),
      section(_('Network'),
        field('wan_interface', _('WAN interface'), _('Physical device from Network → Interfaces.'), 'text'),
        field('lan_bridge', _('LAN bridge'), _('Required for an uplink or access point.'), 'text'),
        field('lan_uplink', _('LAN uplink'), _('Optional wired port. Select one below or leave blank.'), 'text'),
        field('wan_expected_mbps', _('WAN link speed (Mb/s)'), _('0 accepts any negotiated speed.'), 'number'),
        field('lan_expected_mbps', _('LAN link speed (Mb/s)'), _('0 accepts any negotiated uplink speed.'), 'number'),
        field('wan_download_mbps', _('Internet download (Mb/s)'), _('Plan speed for utilization. Set to 0 to hide.'), 'number'),
        field('wan_upload_mbps', _('Internet upload (Mb/s)'), _('Plan speed for utilization. Set to 0 to hide.'), 'number')),
      section(_('Access point'),
        field('access_point_ipv4', _('IPv4 address'), '', 'text'),
        field('access_point_ipv6', _('IPv6 address'), _('For link-local addresses, omit the interface suffix.'), 'text'),
        E('div', {'class': 'nd-note'}, _('Both probes use the LAN bridge. Leave either address blank to skip that probe.'))),
      section(_('Monitored interfaces'),
        E('p', {}, _('WAN and the selected uplink stay checked. Clear a display name to use detected hostnames.')),
        ...(canWrite ? [E('div', {'class': 'nd-toolbar'}, [bridgeInfo, refreshLinks])] : []),
        portList),
      section(_('History'),
        field('storage', _('History storage'), _('RAM clears on reboot. Disk requires a writable block-device root.'), 'select',
          [['ram', _('RAM')], ['disk', _('Persistent disk')]]),
        row('nd-setting-retention_bytes', _('Maximum size'), _('Decimal units. Leave blank for no size limit.'), size, sizeUnit),
        row('nd-setting-retention_count', _('Maximum age'), _('Whole numbers. Leave blank for no age limit.'), duration, durationUnit),
        storageNote,
        E('h4', {}, _('History by measurement')),
        E('p', {id: 'nd-metric-help'}, _('Enter whole days or leave blank to use shared limits. The earliest limit removes the oldest readings.')),
        E('div', {'class': 'nd-metric-days'}, metricFields),
        E('div', {'class': 'nd-note'}, _('Checked hourly. Shorter limits can permanently delete older readings.'))),
      E('details', {'class': 'cbi-section nd-advanced'}, [E('summary', {}, _('Advanced settings')),
        field('nvme_controller', _('NVMe controller'), _('Leave blank for automatic selection.'), 'text'),
        field('speedtest_enabled', _('External speed test'), _('Requires a compatible speed-test collector.'), 'check')])
    );
    for (const key of ['lan_uplink', 'access_point_ipv4', 'access_point_ipv6', 'nvme_controller'])
      fields[key].control.placeholder = key === 'nvme_controller' ? _('Automatic') : _('Optional');

    function showRetention() {
      const storage = fields.storage.control.value;
      const messages = [storage === 'ram' ? _('These limits apply to RAM history only.') : _('These limits apply to disk history only.')];
      const overrides = Object.values(metricInputs).some(input => input.value.trim());
      if (!size.value.trim() && !duration.value.trim())
        messages.push(overrides ? _('Shared limits are off. Other history can grow until storage is exhausted.') :
          _('Both limits are off. History can grow until storage is exhausted.'));
      if (storage !== (configuredProfile || profile).storage && (size.value.trim() || duration.value.trim() || overrides))
        messages.push(_('Review the limits before saving. They also apply to any history already in the selected location.'));
      setText(storageNote, messages.join(' '));
    }
    fields.storage.control.addEventListener('change', showRetention);
    size.addEventListener('input', showRetention);
    duration.addEventListener('input', showRetention);
    for (const input of Object.values(metricInputs)) input.addEventListener('input', showRetention);
    showRetention();

    const wan = fields.wan_interface.control;
    const lan = fields.lan_uplink.control;
    const bridge = fields.lan_bridge.control;
    function addPort(name) {
      if (!validName(name) || ports.has(name)) return;
      const monitor = E('input', {type: 'checkbox', id: 'nd-monitor-' + name});
      monitor.checked = profile.monitored_interfaces.includes(name);
      const alias = E('input', {type: 'text', id: 'nd-name-' + name, 'aria-label': _('Display name for') + ' ' + name,
        'class': 'cbi-input-text', placeholder: _('Automatic')});
      alias.value = Object.hasOwn(profile.port_names, name) ? profile.port_names[name] : '';
      alias.disabled = !canWrite;
      ports.set(name, {monitor, alias});
    }

    function linkSpeed(port) {
      if (!port) return interfaces ? _('Missing') : '—';
      if (port.carrier === false) return _('Down');
      if (port.carrier !== true) return _('Unknown');
      if (!Number.isFinite(port.mbps)) return _('Up');
      return ratePreview(port.mbps, displayFields.linkUnit.value);
    }

    function showPorts() {
      const current = new Map((interfaces || []).map(port => [port.name, port]));
      const members = (interfaces || []).filter(port =>
        port.wired && port.bridge === bridge.value.trim() && port.name !== wan.value.trim());
      const active = members.filter(port => port.carrier === true);
      const selected = lan.value.trim();
      fields.lan_expected_mbps.control.disabled = !canWrite || !selected;
      const messages = [];
      if (!interfaces) messages.push(_('Live interface details are unavailable. Saved ports are shown.'));
      else if (bridge.value.trim()) {
        if (!members.length) messages.push(_('No eligible members were found on this bridge.'));
        else if (!active.length) messages.push(_('No bridge member reports carrier.'));
        else if (active.length === 1) messages.push(_('One bridge member has carrier.'));
        else messages.push(_('Multiple bridge members have carrier.'));
        if (selected && !members.some(port => port.name === selected))
          messages.push(_('The selected uplink is not currently an eligible member of this bridge.'));
      }
      setText(bridgeInfo, messages.join(' '));

      // Keep the controls themselves, including edits, when discovery is refreshed.
      profile.monitored_interfaces.forEach(addPort);
      Object.keys(profile.port_names).forEach(addPort);
      current.forEach(port => addPort(port.name));
      const rows = [];
      for (const [name, controls] of ports) {
        const {monitor, alias} = controls;
        const port = current.get(name);
        const required = name === wan.value.trim() || name === selected;
        // A partial name typed into the uplink field (eth1 in eth10) must
        // never silently subscribe an unselected interface.
        if (required && controls.previous === undefined) {
          controls.previous = monitor.checked;
          monitor.checked = true;
        } else if (!required && controls.previous !== undefined) {
          monitor.checked = controls.previous;
          delete controls.previous;
        }
        monitor.disabled = !canWrite || required;
        const role = name === wan.value.trim() ? _('WAN') : name === selected ? _('LAN uplink') : (port?.bridge || '');
        const hostnames = Array.isArray(port?.hostnames) && port.hostnames.length ? port.hostnames.join(', ') : '—';
        const cells = [
          E('td', {}, [E('label', {'for': 'nd-monitor-' + name}, [monitor, name]), E('small', {}, [role])]),
          E('td', {}, [linkSpeed(port)]),
          E('td', {}, [E('span', {'class': 'nd-mobile-label'}, _('Detected hosts') + ' · '), hostnames]),
          E('td', {}, [E('span', {'class': 'nd-mobile-label nd-alias-label'}, _('Display name')), alias]),
        ];
        if (canWrite) {
          const action = E('td');
          if (name === selected || members.includes(port)) {
            const clear = name === selected;
            const choose = E('button', {'class': 'btn cbi-button', type: 'button',
              'aria-label': (clear ? _('Clear') : _('Select')) + ' ' + name}, clear ? _('Clear uplink') : _('Set uplink'));
            choose.addEventListener('click', () => {
              lan.value = clear ? '' : name;
              showPorts();
            });
            action.append(choose);
          }
          cells.push(action);
        }
        rows.push(E('tr', {}, cells));
      }
      const titles = [_('Monitor'), _('Link'), _('Detected hostnames'), _('Display name')];
      if (canWrite) titles.push(_('LAN uplink'));
      portList.replaceChildren(E('table', {}, [
        E('thead', {}, E('tr', {}, titles.map(title => E('th', {scope: 'col'}, title)))),
        E('tbody', {}, rows),
      ]));
    }

    if (canWrite) {
      refreshLinks.addEventListener('click', async () => {
        if (refreshLinks.disabled) return;
        refreshLinks.disabled = true;
        interfaces = (await readSuggestions())?.interfaces;
        showPorts();
        refreshLinks.disabled = false;
      });
      for (const control of [wan, lan, bridge]) {
        control.addEventListener('input', showPorts);
        control.addEventListener('change', () => {
          if (control === bridge || ports.has(control.value.trim())) return;
          addPort(control.value.trim());
          showPorts();
        });
      }
    }
    showPorts();

    function readForm() {
      const next = {traffic_auto_base: profile.traffic_auto_base, rolling_minutes: profile.rolling_minutes};
      for (const [key, {control, kind}] of Object.entries(fields))
        next[key] = kind === 'check' ? control.checked : kind === 'number' ? Number(control.value) : control.value.trim();
      for (const [key, choices] of Object.entries(intervals)) {
        next[key] = Number(next[key]);
        if (!choices.includes(next[key])) throw new Error(_('Choose a listed interval or calculation window.'));
      }
      next.access_point_ipv4 = next.access_point_ipv4 || null;
      next.access_point_ipv6 = next.access_point_ipv6 || null;
      if (next.access_point_ipv4 && !validIPv4(next.access_point_ipv4))
        throw new Error(_('Enter a valid IPv4 address for the access point.'));
      if (next.access_point_ipv6 && !validIPv6(next.access_point_ipv6))
        throw new Error(_('Enter a unicast IPv6 address without an interface suffix for the access point.'));
      if ((next.access_point_ipv4 || next.access_point_ipv6) && !validName(next.lan_bridge))
        throw new Error(_('Set the LAN bridge for access point probes.'));
      for (const key of ['wan_expected_mbps', 'lan_expected_mbps', 'wan_download_mbps', 'wan_upload_mbps']) {
        if (!integerIn(next[key], 0, 400000) || fields[key].control.validity?.badInput)
          throw new Error(_('Use whole speeds from 0 to 400000 Mb/s.'));
      }
      next.retention_bytes = parseSize(size.value.trim(), sizeUnit.value);
      const count = duration.value.trim();
      next.retention_count = count ? Number(count) : null;
      if (count && (!/^\d+$/.test(count) || !integerIn(next.retention_count, 1, 365000)))
        throw new Error(_('Enter a whole number from 1 to 365000 or leave the age blank.'));
      next.retention_unit = durationUnit.value;
      next.metric_days = {};
      for (const [key, input] of Object.entries(metricInputs)) {
        const days = input.value.trim();
        if (!days) continue;
        if (!/^\d+$/.test(days) || !integerIn(Number(days), 1, 365000))
          throw new Error(metrics[key] + ' — ' + _('Enter 1 to 365000 whole days or leave the field blank.'));
        next.metric_days[key] = Number(days);
      }
      addPort(next.wan_interface);
      addPort(next.lan_uplink);
      next.monitored_interfaces = [];
      const names = [];
      for (const [name, {monitor, alias}] of ports) {
        if (monitor.checked || name === next.wan_interface || name === next.lan_uplink)
          next.monitored_interfaces.push(name);
        if (alias.value.trim()) names.push([name, alias.value.trim()]);
      }
      next.port_names = Object.fromEntries(names);
      if (!validOverrides(next.port_names))
        throw new Error(_('Use up to 64 characters per display name and omit control characters.'));
      if (next.monitored_interfaces.length > 128) throw new Error(_('Select at most 128 interfaces.'));
      return next;
    }

    const status = E('div', {'role': 'status'});
    const confirmation = E('input', {'type': 'checkbox', 'id': 'nd-confirm-repair'});
    confirmation.disabled = !canWrite;
    const recovery = E('div', {'class': 'cbi-section'}, [
      E('p', {}, config.state === 'missing' ?
        _('Review the suggested settings and confirm to create a profile.') :
        _('Review the suggested settings. Repair preserves the invalid file before saving a replacement.')),
      E('label', {'for': 'nd-confirm-repair'}, [confirmation, ' ', _('Use these settings to repair the profile')]),
    ]);
    recovery.hidden = !repairing;
    const save = E('button', {'class': 'btn cbi-button cbi-button-apply', 'type': 'button'},
      repairing ? _('Repair & Apply') : _('Save & Apply'));
    const unsaved = E('span', {'class': 'nd-unsaved', role: 'status'}, _('Unsaved changes'));
    unsaved.hidden = true;
    // Compare drafts without validating fields or copying the notification URL.
    function snapshot() {
      const value = control => control.validity?.badInput ? null : String(control.value).trim();
      return JSON.stringify([
        Object.values(fields).map(({control, kind}) => kind === 'check' ? control.checked : value(control)),
        [size, sizeUnit, duration, durationUnit, ...Object.values(metricInputs)].map(value),
        [...ports].filter(([, {monitor, alias}]) => monitor.checked || value(alias))
          .map(([name, {monitor, alias}]) => [name, monitor.checked, value(alias)]),
      ]);
    }
    let savedSnapshot = snapshot(), watching = false;
    function dirty() {
      return form.isConnected !== false && (snapshot() !== savedSnapshot || alerts?.dirty() || alertRules?.dirty() ||
        Object.entries(displayDraft()).some(([key, value]) => value !== String(displayPreferenceValue(key, savedDisplay, profile) ?? '')));
    }
    function leave(event) {
      if (!dirty()) return;
      event.preventDefault();
      event.returnValue = true;
    }
    function syncDirty() {
      const pending = !!dirty();
      unsaved.hidden = !pending;
      if (pending && (status.textContent === _('Configuration saved.') ||
          status.textContent === _('Display preferences saved.'))) setText(status, '');
      if (pending === watching) return;
      watching = pending;
      if (watching) window.addEventListener?.('beforeunload', leave);
      else window.removeEventListener?.('beforeunload', leave);
    }
    if (canWrite) {
      form.addEventListener('input', syncDirty);
      form.addEventListener('change', syncDirty);
      form.addEventListener('click', syncDirty);
    }
    let applying = false;
    function updateSave() {
      save.disabled = !canWrite || applying || (repairing && !confirmation.checked);
    }

    confirmation.addEventListener('change', updateSave);
    updateSave();
    save.addEventListener('click', async () => {
      if (!canWrite || save.disabled) return;
      applying = true;
      updateSave();
      setText(status, _('Validating and applying…'));
      try {
        const submitted = snapshot();
        const submittedDisplay = displayDraft();
        const changes = displayChanges(submittedDisplay);
        const displayPatch = Object.keys(changes).length ? displayPreferencePatch(changes, savedDisplay) : null;
        if (displayPatch && !repairing && submitted === savedSnapshot && !alerts.dirty() && !alertRules?.dirty()) {
          const saved = await writeDisplayPreferences(changes, savedDisplay);
          showSavedDisplay(saved, submittedDisplay);
          setText(status, _('Display preferences saved.'));
          ui.addNotification(null, E('p', {}, [status.textContent]), 'info');
          return;
        }
        const next = readForm();
        const rules = alertRules?.changes();
        const submittedRules = alertRules?.snapshot();
        const revision = alerts.revision;
        const change = await alerts.change();
        const request = {...next, ...change, ...(rules ? {alert_rules: rules} : {}),
          ...(displayPatch ? {display_preferences: displayPatch} : {})};
        const result = await fs.exec(controller, [repairing ? 'repair' : 'apply', JSON.stringify(request)]);
        if (result.code === 2) throw displayPreferenceError(result);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || _('Validation failed')).trim());
        if (displayPatch) showSavedDisplay(parseDisplayPreferences(result.stdout), submittedDisplay);
        repairing = false;
        configuredState = 'valid';
        configuredProfile = next;
        showRetention();
        recovery.hidden = true;
        save.textContent = _('Save & Apply');
        showConfiguration();
        const warning = result.stderr?.trim();
        setText(status, _('Configuration saved.') + (warning ? ' ' + warning : ''));
        ui.addNotification(null, E('p', {}, [status.textContent]), warning ? 'warning' : 'info');
        savedSnapshot = submitted;
        alertRules?.saved(rules, submittedRules);
        const refreshedAlerts = alerts.saved(change, revision);
        syncDirty();
        await Promise.all([refreshService(), refreshedAlerts]);
      } catch (error) {
        let message = String(error.message || error);
        if (error.conflict) {
          try {
            showSavedDisplay(await readDisplayPreferences());
            message = _('Display preferences changed in another session. Review your edits, then save again.');
          } catch (readError) {
            message = _('Display preferences changed in another session and could not be reloaded.');
          }
        }
        setText(status, message);
        ui.addNotification(null, E('p', {}, [status.textContent]), 'error');
        await refreshService();
      } finally {
        applying = false;
        updateSave();
        syncDirty();
      }
    });

    form.append(E('div', {'class': 'cbi-page-actions'}, [recovery, save, unsaved, status]));
    return form;
  },

  handleSaveApply: null, handleSave: null, handleReset: null,
});
