'use strict';

const fs = require('node:fs');
const path = require('node:path');

class Element {
  constructor(tagName, attributes = {}, contents = []) {
    this.tagName = tagName;
    this.attributes = attributes;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.classList = {add() {}};
    this.listeners = {};
    this.disabled = this.hidden = this.checked = false;
    this.value = '';
    this.append(...[contents].flat());
  }

  append(...nodes) {
    this.children.push(...nodes.filter(node => node != null));
  }

  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }

  get textContent() {
    return this.children.map(node => node instanceof Element ? node.textContent : node).join('');
  }

  set textContent(text) {
    this.replaceChildren(text);
  }

  get visibleText() {
    if (this.hidden) return '';
    return this.children.map(node => node instanceof Element ? node.visibleText : node).join(' ');
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  addEventListener(type, listener) {
    this.listeners[type] = listener;
  }

  walk() {
    return [this, ...this.children.filter(node => node instanceof Element).flatMap(node => node.walk())];
  }

  getBoundingClientRect() {
    return {width: 850, left: 0};
  }
}

const paths = {
  config: '/etc/netdiag/config.json',
  status: '/tmp/netdiag-app/status.json',
  service: '/tmp/netdiag-app/service.json',
  traffic: '/tmp/netdiag-app/traffic.json',
  chart: '/tmp/netdiag-app/charts/day.json',
  legacyConfig: '/root/netdiag/dashboard.json',
  legacyStatus: '/root/netdiag/status.json',
};

const profile = {
  enabled: true,
  wan_interface: 'eth0',
  lan_bridge: 'br-lan',
  lan_uplink: 'eth1',
  monitored_interfaces: ['eth0', 'eth1'],
  wan_expected_mbps: 1000,
  lan_expected_mbps: 1000,
  access_point_ipv4: null,
  access_point_ipv6: null,
  wan_download_mbps: 0,
  wan_upload_mbps: 0,
  speedtest_enabled: false,
  nvme_controller: '',
  storage: 'ram',
  retention_bytes: 8388608,
  retention_count: 2,
  retention_unit: 'days',
  port_names: {},
  traffic_auto_base: 'bits',
  ping_interval: 1,
  dns_interval: 10,
  rolling_minutes: 5,
  metric_days: {},
};

function fsError(name) {
  const error = new Error(name);
  error.name = name;
  return error;
}

function createView(name, files, options = {}) {
  const calls = [];
  const notifications = [];
  const timers = new Map();
  const bindings = {
    view: {extend: value => value},
    fs: {
      async read(file) {
        calls.push(['read', file]);
        const override=options.interceptRead?.(file);
        if(override!==undefined)return override;
        const data = files[file];
        if (data instanceof Error) throw data;
        if (data === undefined) throw fsError('NotFoundError');
        return typeof data === 'string' ? data : JSON.stringify(data);
      },
      async write(file, data, mode) {
        calls.push(['write', file, data, mode]);
        return options.writeFile?.(file, data, mode);
      },
      async exec(command, args) {
        calls.push(['exec', command, args]);
        return options.exec?.(args) || {code: 1, stderr: 'Unexpected command'};
      },
    },
    poll: {
      add(callback, seconds) {
        if (timers.has(callback)) return false;
        timers.set(callback, seconds);
        return true;
      },
      remove(callback) { return timers.delete(callback); },
    },
    ui: {addNotification(...args) { notifications.push(args); }},
    L: {url: (...parts) => parts.join('/'), resource: value => value, hasViewPermission: () => options.write === true},
    E: (tag, attributes, children) => new Element(tag, attributes,
      Array.isArray(children) ? children.map(child => child === null ? 'null' : child) : children),
    _: value => value,
    document: {body: {}, createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag)},
    getComputedStyle: () => ({backgroundColor: 'rgb(255, 255, 255)'}),
    window: {localStorage: options.storage, crypto: require('node:crypto').webcrypto, ...options.window},
  };

  const source = fs.readFileSync(path.join(process.env.NETDIAG_VIEW_DIR, name + '.js'), 'utf8');
  const app = new Function(...Object.keys(bindings), source)(...Object.values(bindings));
  return {
    app, calls, notifications, timers, document: bindings.document,
    tick: () => Promise.all(Array.from(timers.keys(), tick => tick())),
    render: async () => app.render(await app.load()),
  };
}

module.exports = {createView, fsError, paths, profile};
