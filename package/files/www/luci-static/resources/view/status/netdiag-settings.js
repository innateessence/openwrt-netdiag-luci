'use strict';
'require view';
'require fs';
'require poll';
'require ui';

const configPath = '/etc/netdiag/config.json';
const servicePath = '/tmp/netdiag-app/service.json';
const controller = '/usr/sbin/netdiagctl';
const interfaceName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$/;
const validName = name => typeof name === 'string' && name === name.trim() && interfaceName.test(name);
const integerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const sizeDigits = {KB: 3, MB: 6, GB: 9, TB: 12};
const speedFactors = {'Kb/s': 1000, 'KB/s': 125, 'Mb/s': 1, 'MB/s': 1 / 8, 'Gb/s': 1 / 1000, 'GB/s': 1 / 8000};
const trafficUnitKey = 'netdiag.trafficUnit';
const intervals = {ping_interval: [1, 2, 5, 12], dns_interval: [5, 10, 30, 60], rolling_minutes: [1, 5, 15, 60]};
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

function validProfile(profile) {
  if (!profile || typeof profile !== 'object' || Object.keys(profile).length !== 20)
    return false;

  const ports = profile.monitored_interfaces;
  const ap = profile.access_point_ipv4;
  const lan = profile.lan_uplink;
  const bridge = profile.lan_bridge;
  return typeof profile.enabled === 'boolean' && typeof profile.speedtest_enabled === 'boolean' &&
    validName(profile.wan_interface) && (lan === '' || validName(lan)) &&
    (validName(bridge) || (bridge === '' && !lan && ap === null)) &&
    profile.wan_interface !== lan &&
    Array.isArray(ports) && ports.length >= 1 && ports.length <= 128 && ports.every(validName) &&
    new Set(ports).size === ports.length && ports.includes(profile.wan_interface) && (!lan || ports.includes(lan)) &&
    integerIn(profile.wan_expected_mbps, 0, 400000) && integerIn(profile.lan_expected_mbps, 0, 400000) &&
    (ap === null || (typeof ap === 'string' && ap === ap.trim() && /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(ap) &&
      ap.split('.').every(part => Number(part) <= 255))) &&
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

function readTrafficUnit() {
  try {
    const unit = window.localStorage.getItem(trafficUnitKey);
    if (unit === 'Auto' || Object.hasOwn(speedFactors, unit)) return unit;
  } catch (error) {
    // The view can still change units when the browser blocks storage.
  }
  return 'Auto';
}

function linkSpeedUnit(mbps, selected, base) {
  if (selected !== 'Auto') return selected;
  // Negotiated link speeds are positive whole megabits per second.
  if (base === 'bytes') return mbps >= 8000 ? 'GB/s' : mbps >= 8 ? 'MB/s' : 'KB/s';
  return mbps >= 1000 ? 'Gb/s' : 'Mb/s';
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
    const profile = JSON.parse(raw);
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

return view.extend({
  async load() {
    const canWrite = L.hasViewPermission() === true;
    const config = await readProfile();
    const suggestions = canWrite && ['valid', 'missing', 'invalid'].includes(config.state) ? await readSuggestions() : null;
    return {config, suggestions, canWrite};
  },

  async render({config, suggestions, canWrite}) {
    const configured = E('p');
    const service = E('p', {'role': 'status'});
    const form = E('div', {'class': 'cbi-map', 'id': 'nd-settings'}, [
      E('link', {rel: 'stylesheet', href: L.resource('view/status/netdiag-settings.css')}),
      E('h2', {}, _('Diagnostic Dashboard Settings')),
      configured,
      service,
    ]);

    let configuredState = config.state;
    let configuredProfile = config.profile;
    const configLabels = {
      missing: _('The configuration file is missing.'),
      invalid: _('The saved configuration is invalid.'),
      denied: _('LuCI permission to read the configuration was denied.'),
      unreadable: _('The configuration could not be read.'),
    };
    function showConfiguration() {
      setText(configured, configuredState === 'valid' ?
        (configuredProfile.enabled ? _('Monitoring is enabled in the saved profile.') : _('Monitoring is disabled in the saved profile.')) :
        configLabels[configuredState]);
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
          message = age < -120 || (age > 180 && !stopped) ? _('Collector status is stale.') :
            label + (state.message ? ' · ' + state.message : '');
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
      if (request === serviceRequest) setText(service, message);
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
    function select(id, label, choices, value) {
      const control = E('select', {id, 'aria-label': label, 'class': 'cbi-input-select'},
        choices.map(([value, text]) => E('option', {value}, [text])));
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
        if (kind === 'number') control.min = 0;
      }
      control.disabled = !canWrite;
      fields[key] = {control, kind};
      return row(id, label, desc, control);
    }

    function row(id, label, desc, control, extra) {
      control.setAttribute('aria-describedby', id + '-desc');
      return E('div', {'class': 'cbi-value'}, [
        E('label', {'class': 'cbi-value-title', 'for': id}, label),
        E('div', {'class': 'cbi-value-field'}, [
          extra ? E('div', {'class': 'nd-pair'}, [control, extra]) : control,
          E('div', {'id': id + '-desc', 'class': 'cbi-value-description'}, desc),
        ]),
      ]);
    }

    function section(title, ...content) {
      return E('div', {'class': 'cbi-section'}, [E('h3', {}, title), ...content]);
    }

    function intervalField(key, label, desc, unit) {
      return field(key, label, desc, 'select', intervals[key].map(n => [String(n), n + ' ' + unit]));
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
      const input = amount(id, 'numeric', String(profile.metric_days[key] ?? ''), _('Shared limits'));
      input.setAttribute('aria-describedby', 'nd-metric-help');
      metricInputs[key] = input;
      return E('div', {}, [E('label', {'for': id}, [label, ' ', _('(days)')]), input]);
    });
    const storageNote = E('div', {'class': 'cbi-value-description', 'role': 'status'});
    const trafficUnit = select('nd-setting-traffic_unit', _('Traffic unit'),
      [['Auto', _('Auto')], ...Object.keys(speedFactors).map(u => [u, u])], readTrafficUnit());
    const ports = new Map();
    const bridgeInfo = E('p', {role: 'status'});
    const portList = E('div', {'class': 'nd-ports'});
    const refreshLinks = E('button', {'class': 'btn cbi-button', 'type': 'button'}, _('Refresh interfaces'));
    let interfaces = suggestions?.interfaces;

    form.append(
      section(_('Monitoring'),
        field('enabled', _('Enable monitoring'), _('Start collecting readings. Check the collector status above after saving.'), 'check'),
        field('traffic_auto_base', _('Auto traffic units'),
          _('When Traffic is set to Auto, the dashboard and interface list scale each rate in bits or bytes.'), 'select',
          [['bits', _('Bits per second (Mb/s)')], ['bytes', _('Bytes per second (MB/s)')]]),
        field('storage', _('History storage'), _('RAM history is lost on reboot. Persistent disk requires a writable, native block-device root.'), 'select',
          [['ram', _('RAM (recommended for flash routers)')], ['disk', _('Persistent disk')]])),
      section(_('Live measurements'),
        intervalField('ping_interval', _('Ping interval'), _('Time between pings to each target.'), _('s')),
        intervalField('dns_interval', _('DNS interval'), _('Time between local DNS checks for each domain and record type (A and AAAA).'), _('s')),
        intervalField('rolling_minutes', _('Live calculation window'),
          _('Default time span for live results. You can switch windows on the dashboard without changing saved history.'), _('min'))),
      section(_('History retention'),
        E('p', {}, _('The oldest readings are removed when either limit is reached. Leave a limit blank to disable it.')),
        row('nd-setting-retention_bytes', _('Maximum size'), _('Decimal units, for example 10 GB or 0.5 GB.'), size, sizeUnit),
        row('nd-setting-retention_count', _('Maximum age'), _('Use a whole number, for example 3 months or 1 year.'), duration, durationUnit),
        storageNote),
      section(_('History by measurement'),
        E('p', {id: 'nd-metric-help'}, _('Leave a field blank to use the shared limits. Enter whole days to keep a shorter history for that measurement. Shared size and age limits can remove readings sooner.')),
        E('div', {'class': 'nd-metric-days'}, metricFields),
        E('p', {'class': 'cbi-value-description'}, _('The collector checks saved minute samples hourly. Shortening a limit can permanently remove past readings. The live calculation window is separate.'))),
      section(_('Network interfaces'),
        field('wan_interface', _('WAN interface'), _('Physical Ethernet WAN device from Network → Interfaces.'), 'text'),
        field('lan_bridge', _('LAN bridge'), _('Required only for a LAN uplink or an access point probe.'), 'text'),
        field('lan_uplink', _('LAN uplink (optional)'), _('Choose a wired bridge member below or leave blank to skip uplink checks.'), 'text'),
        field('wan_expected_mbps', _('Expected WAN speed (Mb/s)'), _('0 accepts any negotiated speed.'), 'number'),
        field('lan_expected_mbps', _('Expected LAN speed (Mb/s)'), _('Applies only to a selected uplink. 0 accepts any negotiated speed.'), 'number'),
        field('access_point_ipv4', _('Access point IPv4 (optional)'), _('Probe this address through the LAN bridge. Leave blank to skip this check.'), 'text')),
      section(_('Monitored interfaces'),
        E('p', {}, _('The WAN and any selected uplink are always monitored. Enter a display name to override detected hostnames. Clear it to restore automatic names.')),
        ...(canWrite ? [E('div', {'class': 'nd-toolbar'}, [refreshLinks,
          E('label', {'for': 'nd-setting-traffic_unit'}, [_('Traffic unit'), trafficUnit])]), bridgeInfo] : []),
        portList),
      section(_('Optional sensors and integrations'),
        field('nvme_controller', _('NVMe controller'), _('Blank automatically reads an available NVMe sensor.'), 'text'),
        field('speedtest_enabled', _('External speed-test integration'), _('Enable only if a compatible external collector is already configured.'), 'check'))
    );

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
      const unit = linkSpeedUnit(port.mbps, trafficUnit.value, fields.traffic_auto_base.control.value);
      const speed = port.mbps * speedFactors[unit];
      return Number(speed.toPrecision(8)).toLocaleString(undefined, {maximumSignificantDigits: 8}) + ' ' + unit;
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
          E('td', {}, [alias]),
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
      fields.traffic_auto_base.control.addEventListener('change', showPorts);
      trafficUnit.addEventListener('change', () => {
        try { window.localStorage.setItem(trafficUnitKey, trafficUnit.value); } catch (error) {}
        showPorts();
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
      const next = {};
      for (const [key, {control, kind}] of Object.entries(fields))
        next[key] = kind === 'check' ? control.checked : kind === 'number' ? Number(control.value) : control.value.trim();
      for (const [key, choices] of Object.entries(intervals)) {
        next[key] = Number(next[key]);
        if (!choices.includes(next[key])) throw new Error(_('Choose a listed interval or calculation window.'));
      }
      if (!['bits', 'bytes'].includes(next.traffic_auto_base))
        throw new Error(_('Choose bits or bytes for automatic traffic units.'));
      next.access_point_ipv4 = next.access_point_ipv4 || null;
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
        const next = readForm();
        const result = await fs.exec(controller, [repairing ? 'repair' : 'apply', JSON.stringify(next)]);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || _('Validation failed')).trim());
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
        await refreshService();
      } catch (error) {
        setText(status, String(error.message || error));
        ui.addNotification(null, E('p', {}, [status.textContent]), 'error');
        await refreshService();
      } finally {
        applying = false;
        updateSave();
      }
    });

    form.append(E('div', {'class': 'cbi-page-actions'}, [recovery, save, status]));
    return form;
  },

  handleSaveApply: null, handleSave: null, handleReset: null,
});
