'use strict';

// Offline LuCI shim. Real view sources and synthetic fixtures are loaded separately.
async function renderPreview() {
  const [profile, fixtures, source] = await Promise.all([
    fetch('profile.json').then(r => r.json()),
    fetch('fixtures.json').then(r => r.json()),
    fetch('view.js').then(r => r.text())
  ]);
  const fs = {
    read: async path => JSON.stringify(
      path.includes('config.json') ? profile :
      path.includes('status.json') ? fixtures.status :
      fixtures[path.split('/').pop().split('.')[0]]
    ),
    exec: async () => ({code: 0, stdout: 'Demo configuration saved.'})
  };
  const view = {extend: value => value};
  const poll = {add: () => {}};
  const ui = {addNotification: () => {}};
  const translate = text => text;
  const L = {url: route => '#' + route, resource: () => 'dashboard.css'};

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
