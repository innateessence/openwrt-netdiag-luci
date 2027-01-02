'use strict';

// Offline LuCI shim. Real view sources and synthetic fixtures are loaded separately.
async function renderPreview() {
  const activeTab = new URLSearchParams(location.search).get('tab') === 'settings' ? 'settings' : 'dashboard';
  const module = activeTab === 'settings' ? 'netdiag-settings' : 'netdiag-app';
  const resource = path => '/luci-static/resources/' + path;
  document.getElementById(activeTab).setAttribute('aria-current','page');
  const [profile, fixtures, source] = await Promise.all([
    fetch('profile.json').then(r => r.json()),
    fetch('fixtures.json').then(r => r.json()),
    fetch(resource('view/status/' + module + '.js')).then(r => r.text())
  ]);
  const fs = {
    read: async path => JSON.stringify(path.endsWith('/config.json') ?
      profile : fixtures[path.split('/').pop().split('.')[0]]),
    write: async path => {
      if (path !== '/tmp/netdiag-app/ntfy.input') throw new Error('Unexpected path');
    },
    exec: async (command, args) => {
      if (command !== '/usr/sbin/netdiagctl') throw new Error('Unexpected command');
      if (args[0] === 'series' && args[1] === 'Traffic') {
        const series = fixtures.series?.[args[2]+"/"+args[3]];
        if (series) return {code: 0, stdout: JSON.stringify({...series, family: args[2]})};
      }
      if (args[0] === 'usage') {
        const start = Number(args[1]), end = Number(args[2]), scope = args[3].slice(1), port = args[4];
        const names = port ? [port] : profile.monitored_interfaces;
        const counter = value => [String(value), Math.floor((end - start) * 0.97), false];
        const ports = names.map(name => {
          const ratio = name === profile.wan_interface ? 1 : 0.72;
          const part = scope === 'Both' ? 1 : scope === 'WAN' ? ratio : 1-ratio;
          return [name, counter(Math.round(19407855321*part)), counter(Math.round(2039755000*part))];
        });
        const days = [[new Date(start*1000).toISOString().slice(0, 10), ...ports[0].slice(1)]];
        return {code: 0, stdout: JSON.stringify({start, end, ports, days, scope, split_limited:false, legacy:false, limited:false})};
      }
      if (args[0] === 'history') return {code: 0, stdout: JSON.stringify(fixtures.histories[args[1]])};
      if (args[0] === 'suggest') return {code: 0, stdout: JSON.stringify(fixtures.suggestions)};
      if (args[0] === 'alerts') return {code: 0, stdout: JSON.stringify(fixtures.suggestions.alerts)};
      if (args[0] === 'apply') return {code: 0};
      throw new Error('Unexpected action');
    }
  };
  const view = {extend: value => value};
  const poll = {add: () => {}, remove: () => {}};
  const ui = {addNotification: () => {}};
  const translate = text => text;
  const L = {
    url: (...parts) => '#' + parts.join('/'),
    resource,
    hasViewPermission: () => true
  };

  function E(tag, attributes = {}, children = []) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes))
      node.setAttribute(name, value);
    for (const child of [children].flat(Infinity))
      if (child !== null)
        node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    return node;
  }

  // LuCI views return a module object, rather than executing as top-level scripts.
  const app = new Function('view', 'fs', 'poll', 'ui', '_', 'L', 'E', source)(
    view, fs, poll, ui, translate, L, E
  );
  const config = await app.load();
  const root = await app.render(config);
  document.getElementById('site').append(root);
}

renderPreview().catch(error => {
  document.getElementById('site').textContent = String(error);
  throw error;
});
