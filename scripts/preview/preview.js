'use strict';

function previewPortSeries(args,profile,fixtures) {
  const [,metric,port,scope,window,since]=args;
  const at=fixtures.traffic.at, seconds=Number(window);
  const step=seconds<=3600&&metric==='Traffic'?1:seconds<=86400?30:seconds<=604800?180:900;
  const start=at-seconds;
  const replaceFrom=Number(since)?Math.max(start,Math.floor((Number(since)-Math.max(step,150))/step)*step+1):start;
  const names=metric==='Link'&&port==='@all'?profile.monitored_interfaces:[port];
  const selectScope=values=>values.slice(0,2).map((value,i)=>
    scope==='Both'?value:scope==='WAN'?values[i+2]:value-values[i+2]);
  const cadence=metric==='Link'?Math.max(30,step):step;
  const lanes=names.map(name=>{
    const rows=[];
    if(metric==='Traffic'&&step===1) {
      const raw=atob(fixtures.histories[name].data);
      const bytes=Uint8Array.from(raw,character=>character.charCodeAt(0));
      const data=new DataView(bytes.buffer);
      for(let offset=0;offset<bytes.length;offset+=20) {
        const time=data.getUint32(offset,true);
        if(time<replaceFrom)continue;
        const rates=[4,8,12,16].map(column=>data.getFloat32(offset+column,true));
        rows.push([time,1,...selectScope(rates)]);
      }
      return {name,rows};
    }
    const index=Math.max(0,profile.monitored_interfaces.indexOf(name));
    for(let time=Math.ceil(replaceFrom/cadence)*cadence;time<=at;time+=cadence) {
      const age=at-time, fraction=age/seconds, slot=time/cadence;
      if(metric==='Link') {
        const negotiated=fixtures.status.sample.ports[name]?.mbps||0;
        if(index===2&&fraction>.3&&fraction<.34)continue;
        let speed=negotiated;
        if(index===1&&fraction>.48&&fraction<.65)speed=1000;
        if(index===2&&fraction>.7&&fraction<.88)speed=100;
        if(!negotiated&&fraction>.35&&fraction<.5)speed=-1;
        const previous=rows[rows.length-1];
        if(previous&&previous[2]===speed&&time-previous[0]===cadence) {
          previous[0]=time;
          previous[1]+=cadence;
        } else rows.push([time,1,speed]);
      } else if(metric==='Traffic') {
        const internet=14+Math.max(0,Math.sin(age/1230))**10*186;
        const up=4+Math.max(0,Math.cos(age/740))**9*22;
        const local=index?Math.max(0,Math.sin(age/2900))**11*465:0;
        const values=index?[up+8,internet+local+12,up,internet]:[internet,up,internet,up];
        rows.push([time,cadence,...selectScope(values)]);
      } else {
        const burst=(period,count)=>slot%period===0?count:0;
        const counts=metric==='Errors'?[burst(41,6),burst(67,2)]:
          metric==='Drops'?[burst(31,9),burst(61,3)]:[burst(46,4),burst(79,5),burst(103,1)];
        rows.push([time,cadence,...counts]);
      }
    }
    return {name,rows};
  });
  return {profile,metric,port,scope,at,start,step,lanes,limited:false,replace_from:replaceFrom,
    generation:fixtures.traffic.generation};
}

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
  const displayKey='netdiag.preview-display';
  const display={...fixtures.display,...JSON.parse(localStorage.getItem(displayKey)||'{}')};
  function saveDisplay({changes,expected}) {
    for(const [key,value] of Object.entries(changes))
      if((display[key]??null)!==expected[key]&&display[key]!==value)
        return {code:2,stderr:'Display preferences changed in another session.'};
    for(const [key,value] of Object.entries(changes)) {
      if(value===null)delete display[key];
      else display[key]=value;
    }
    localStorage.setItem(displayKey,JSON.stringify(display));
    return {code:0,stdout:JSON.stringify(display)};
  }
  const fs = {
    read: async path => JSON.stringify(path.endsWith('/config.json')?profile:
      path.endsWith('/display.json')?display:fixtures[path.split('/').pop().split('.')[0]]),
    write: async path => {
      if (path !== '/tmp/netdiag-app/ntfy.input') throw new Error('Unexpected path');
    },
    exec: async (command, args) => {
      if (command !== '/usr/sbin/netdiagctl') throw new Error('Unexpected command');
      if (args[0] === 'series' && args[1] === 'Traffic') {
        const series = fixtures.series?.[args[2]+"/"+args[3]];
        if (series) return {code: 0, stdout: JSON.stringify({...series, family: args[2]})};
      }
      if (args[0] === 'port-series')
        return {code:0,stdout:JSON.stringify(previewPortSeries(args,profile,fixtures))};
      if (args[0] === 'preferences') return saveDisplay(JSON.parse(args[1]));
      if (args[0] === 'usage') {
        const start = Number(args[1]), end = Number(args[2]), scope = args[3].slice(1), port = args[4];
        const names = port ? [port] : profile.monitored_interfaces;
        const counter = value => [String(value), Math.floor((end - start) * 0.97), false];
        const ports = names.map(name => {
          const ratio = name === profile.wan_interface ? 1 : 0.72;
          const part = scope === 'Both' ? 1 : scope === 'WAN' ? ratio : 1-ratio;
          const [rx, tx] = {eth0:[19407855321, 48509621182], eth1:[1689244100, 15704982301],
                            eth2:[65219847000, 11120567988], eth3:[0, 0]}[name];
          return [name, counter(Math.round(rx*part)), counter(Math.round(tx*part))];
        });
        const days = [[new Date(start*1000).toISOString().slice(0, 10), ...ports[0].slice(1)]];
        return {code: 0, stdout: JSON.stringify({start, end, ports, days, scope, split_limited:false, legacy:false, limited:false})};
      }
      if (args[0] === 'history') return {code: 0, stdout: JSON.stringify(fixtures.histories[args[1]])};
      if (args[0] === 'suggest') return {code: 0, stdout: JSON.stringify(fixtures.suggestions)};
      if (args[0] === 'alerts') return {code: 0, stdout: JSON.stringify(fixtures.suggestions.alerts)};
      if (args[0] === 'apply' || args[0] === 'repair') {
        const patch=JSON.parse(args[1]).display_preferences;
        return patch?saveDisplay(patch):{code:0};
      }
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
