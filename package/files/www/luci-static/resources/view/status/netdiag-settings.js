'use strict';
'require view';
'require fs';
'require poll';
'require ui';

const configPath = '/etc/netdiag/config.json';
const servicePath = '/tmp/netdiag-app/service.json';
const controller = '/usr/sbin/netdiagctl';
const interfaceName = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,14}$/;
const validName = name => typeof name === 'string' && name === name.trim() && interfaceName.test(name);
const integerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

function validProfile(profile) {
  if (!profile || typeof profile !== 'object' || Object.keys(profile).length !== 12)
    return false;

  const ports = profile.monitored_interfaces;
  const ap = profile.access_point_ipv4;
  return typeof profile.enabled === 'boolean' && typeof profile.speedtest_enabled === 'boolean' &&
    [profile.wan_interface, profile.lan_bridge, profile.lan_uplink].every(validName) &&
    profile.wan_interface !== profile.lan_uplink &&
    Array.isArray(ports) && ports.length >= 2 && ports.length <= 32 && ports.every(validName) &&
    new Set(ports).size === ports.length && ports.includes(profile.wan_interface) && ports.includes(profile.lan_uplink) &&
    integerIn(profile.wan_expected_mbps, 0, 400000) && integerIn(profile.lan_expected_mbps, 0, 400000) &&
    (ap === null || (typeof ap === 'string' && ap === ap.trim() && /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(ap) &&
      ap.split('.').every(part => Number(part) <= 255))) &&
    typeof profile.nvme_controller === 'string' && profile.nvme_controller === profile.nvme_controller.trim() &&
    /^(nvme\d+)?$/.test(profile.nvme_controller) &&
    ['ram', 'disk'].includes(profile.storage) && integerIn(profile.min_free_mib, 512, 1048576);
}

function sameProfile(profile, reported) {
  return reported && Object.keys(reported).length === Object.keys(profile).length &&
    Object.entries(profile).every(([key, value]) => JSON.stringify(value) === JSON.stringify(reported[key]));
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
    const form = E('div', {'class': 'cbi-map'}, [
      E('h2', {}, _('Network Diagnostics Settings')),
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
    function field(key, label, desc, kind, choices) {
      const id = 'nd-setting-' + key;
      let control;
      if (kind === 'select') {
        control = E('select', {'id': id, 'class': 'cbi-input-select'},
          choices.map(([value, text]) => E('option', {value}, text)));
        control.value = profile[key];
      } else if (kind === 'check') {
        control = E('input', {'id': id, 'type': 'checkbox'});
        control.checked = profile[key];
      } else {
        control = E('input', {'id': id, 'type': kind === 'number' ? 'number' : 'text', 'class': 'cbi-input-text'});
        control.value = Array.isArray(profile[key]) ? profile[key].join(', ') : profile[key] ?? '';
        if (kind === 'number') control.min = 0;
      }
      control.disabled = !canWrite;
      control.setAttribute('aria-describedby', id + '-desc');
      fields[key] = {control, kind};
      return E('div', {'class': 'cbi-value'}, [
        E('label', {'class': 'cbi-value-title', 'for': id}, label),
        E('div', {'class': 'cbi-value-field'}, [
          control,
          E('div', {'id': id + '-desc', 'class': 'cbi-value-description'}, desc),
        ]),
      ]);
    }

    function section(title, ...content) {
      return E('div', {'class': 'cbi-section'}, [E('h3', {}, title), ...content]);
    }

    let interfaces = suggestions?.interfaces;
    const candidates = E('div');
    const refreshLinks = E('button', {'class': 'btn cbi-button', 'type': 'button'}, _('Refresh bridge members'));
    refreshLinks.addEventListener('click', async () => {
      if (!canWrite || refreshLinks.disabled) return;
      refreshLinks.disabled = true;
      interfaces = (await readSuggestions())?.interfaces;
      showBridgeMembers();
      refreshLinks.disabled = false;
    });

    form.append(
      section(_('Monitoring'),
        field('enabled', _('Enable monitoring'), _('Request collection after saving. See collector status above for progress.'), 'check'),
        field('storage', _('History storage'), _('RAM is retained for up to two UTC dates and lost on reboot. Disk retains up to 30 dates and requires a large native block-device root.'), 'select',
          [['ram', _('RAM (recommended for flash routers)')], ['disk', _('Persistent disk')]]),
        field('min_free_mib', _('Minimum disk free space (MiB)'), _('History writes pause below this threshold when using persistent disk.'), 'number')),
      section(_('Network interfaces'),
        field('wan_interface', _('WAN interface'), _('Physical Ethernet WAN device, as configured in Network → Interfaces.'), 'text'),
        field('lan_bridge', _('LAN bridge'), _('Bridge containing the selected LAN uplink.'), 'text'),
        field('lan_uplink', _('LAN uplink'), _('Physical bridge member connected to the LAN or access point.'), 'text'),
        ...(canWrite ? [E('div', {'class': 'cbi-value'}, [
          E('div', {'class': 'cbi-value-title'}, _('Bridge members')),
          E('div', {'class': 'cbi-value-field'}, [candidates, refreshLinks]),
        ])] : []),
        field('monitored_interfaces', _('Monitored interfaces'), _('Comma-separated names. Include the WAN interface and LAN uplink.'), 'text'),
        field('wan_expected_mbps', _('Expected WAN speed (Mbps)'), _('0 accepts any negotiated speed.'), 'number'),
        field('lan_expected_mbps', _('Expected LAN speed (Mbps)'), _('0 accepts any negotiated speed.'), 'number'),
        field('access_point_ipv4', _('Access point IPv4'), _('Optional. Leave blank to disable access point probes.'), 'text')),
      section(_('Optional sensors and integrations'),
        field('nvme_controller', _('NVMe controller'), _('Blank automatically reads an available NVMe sensor.'), 'text'),
        field('speedtest_enabled', _('External speed-test integration'), _('Enable only if a compatible external collector is already configured.'), 'check'))
    );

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
      save.disabled = !canWrite || applying || (repairing && (!confirmation.checked || !validName(fields.lan_uplink.control.value.trim())));
    }

    function bridgeMembers() {
      const bridge = fields.lan_bridge.control.value.trim();
      const wan = fields.wan_interface.control.value.trim();
      return interfaces?.filter(port => port.bridge === bridge && port.name !== wan) || [];
    }

    function showBridgeMembers() {
      const selected = fields.lan_uplink.control.value.trim();
      const members = bridgeMembers();
      const active = members.filter(port => port.carrier === true);
      if (!interfaces) {
        candidates.replaceChildren(E('p', {}, _('Live bridge details are unavailable. You can still enter an uplink by name.')));
        return;
      }

      const messages = [];
      if (members.length === 0) messages.push(_('No eligible members were found on this bridge.'));
      else if (active.length < 1) messages.push(_('No bridge member reports carrier. Confirm the uplink before saving.'));
      else if (active.length > 1) messages.push(_('Multiple bridge members have carrier. Choose the port connected to your LAN or access point.'));
      else messages.push(_('One bridge member has carrier. Confirm it is your uplink.'));
      if (selected && !members.some(port => port.name === selected))
        messages.push(_('The selected uplink is not currently an eligible member of this bridge.'));
      const rows = members.map(port => {
        const choose = E('button', {'class': 'btn cbi-button', 'type': 'button'},
          port.name === selected ? _('Selected') : _('Select'));
        choose.setAttribute('aria-label', (port.name === selected ? _('Selected') : _('Select')) + ' ' + port.name);
        choose.disabled = !canWrite || port.name === selected;
        choose.addEventListener('click', () => {
          if (!canWrite || choose.disabled) return;
          fields.lan_uplink.control.value = port.name;
          const monitored = fields.monitored_interfaces.control;
          const names = monitored.value.split(',').map(name => name.trim()).filter(Boolean);
          if (!names.includes(port.name)) monitored.value = [...names, port.name].join(', ');
          showBridgeMembers();
          updateSave();
        });
        const carrier = port.carrier === true ? _('Up') : port.carrier === false ? _('Down') : _('Unknown');
        return E('tr', {'class': 'tr'}, [
          E('td', {'class': 'td'}, [port.name]),
          E('td', {'class': 'td'}, carrier),
          E('td', {'class': 'td'}, Number.isFinite(port.mbps) ? port.mbps + ' Mbps' : '—'),
          E('td', {'class': 'td'}, choose),
        ]);
      });
      const table = E('table', {'class': 'table'}, [
        E('thead', {}, E('tr', {'class': 'tr table-titles'}, [_('Bridge member'), _('Carrier'), _('Link speed'), _('LAN uplink')]
          .map(label => E('th', {'class': 'th', 'scope': 'col'}, label)))),
        E('tbody', {}, rows),
      ]);
      candidates.replaceChildren(...messages.map(message => E('p', {}, message)), ...(rows.length ? [table] : []));
    }

    if (canWrite) {
      if (repairing && bridgeMembers().filter(port => port.carrier === true).length !== 1)
        fields.lan_uplink.control.value = '';
      showBridgeMembers();
      for (const key of ['wan_interface', 'lan_bridge', 'lan_uplink']) {
        fields[key].control.addEventListener('input', () => {
          showBridgeMembers();
          updateSave();
        });
      }
    }

    confirmation.addEventListener('change', updateSave);
    updateSave();
    save.addEventListener('click', async () => {
      if (!canWrite || save.disabled) return;
      const next = {};
      for (const [key, {control, kind}] of Object.entries(fields))
        next[key] = kind === 'check' ? control.checked : kind === 'number' ? Number(control.value) : control.value.trim();
      next.monitored_interfaces = next.monitored_interfaces.split(',').map(name => name.trim()).filter(Boolean);
      next.access_point_ipv4 = next.access_point_ipv4 || null;
      applying = true;
      updateSave();
      setText(status, _('Validating and applying…'));
      try {
        const result = await fs.exec(controller, [repairing ? 'repair' : 'apply', JSON.stringify(next)]);
        if (result.code !== 0) throw new Error((result.stderr || result.stdout || _('Validation failed')).trim());
        repairing = false;
        configuredState = 'valid';
        configuredProfile = next;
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
