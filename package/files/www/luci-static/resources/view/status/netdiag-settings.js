'use strict';
'require view';
'require fs';
'require ui';

return view.extend({
 load() { return fs.read('/etc/netdiag/config.json').then(JSON.parse); },
 render(profile) {
  const form=E('div',{'class':'cbi-map'},[
   E('h2',{}, _('Network Diagnostics Settings')),
   E('p',{}, _('Configure local monitoring. Collection starts only when enabled and the router profile passes validation.')),
  ]);
  const fields={};
  function field(key,label,desc,kind,choices) {
   let control;
   if (kind==='select') {
    control=E('select',{'class':'cbi-input-select'},choices.map(([v,t])=>E('option',{value:v},t)));
    control.value=profile[key];
   } else if (kind==='check') {
    control=E('input',{type:'checkbox'});control.checked=!!profile[key];
   } else {
    control=E('input',{type:kind==='number'?'number':'text','class':'cbi-input-text',value:Array.isArray(profile[key])?profile[key].join(', '):(profile[key]??'')});
    if(kind==='number')control.min=0;
   }
   fields[key]=[control,kind];
   return E('div',{'class':'cbi-value'},[E('label',{'class':'cbi-value-title'},label),E('div',{'class':'cbi-value-field'},[control,E('div',{'class':'cbi-value-description'},desc)])]);
  }
  function section(title,...content){
   return E('div',{'class':'cbi-section'},[E('h3',{},title),...content]);
  }
  form.append(
   section(_('Monitoring'),
    field('enabled',_('Enable monitoring'),_('Start the supervised collector after saving.'),'check'),
    field('storage',_('History storage'),_('RAM is retained for up to two UTC dates and lost on reboot. Disk retains up to 30 dates and requires a large native block-device root.'),'select',[['ram',_('RAM (recommended for flash routers)')],['disk',_('Persistent disk')]]),
    field('min_free_mib',_('Minimum disk free space (MiB)'),_('Only used with persistent disk history.'),'number')),
   section(_('Network interfaces'),
    field('wan_interface',_('WAN interface'),_('Physical Ethernet WAN device, as configured in Network → Interfaces.'),'text'),
    field('lan_bridge',_('LAN bridge'),_('Bridge containing the selected LAN uplink.'),'text'),
    field('lan_uplink',_('LAN uplink'),_('Physical bridge member connected to the LAN or access point.'),'text'),
    field('monitored_interfaces',_('Monitored interfaces'),_('Comma-separated names; include WAN and LAN uplink.'),'text'),
    field('wan_expected_mbps',_('Expected WAN speed (Mbps)'),_('0 accepts any negotiated speed.'),'number'),
    field('lan_expected_mbps',_('Expected LAN speed (Mbps)'),_('0 accepts any negotiated speed.'),'number'),
    field('access_point_ipv4',_('Access point IPv4'),_('Optional. Leave blank to disable access point probes.'),'text')),
   section(_('Optional sensors and integrations'),
    field('nvme_controller',_('NVMe controller'),_('Blank automatically reads an available NVMe sensor.'),'text'),
    field('speedtest_enabled',_('External speed-test integration'),_('Enable only if a compatible external collector is already configured.'),'check'))
  );
  const status=E('div',{'role':'status','aria-live':'polite'});
  const save=E('button',{'class':'btn cbi-button cbi-button-apply','type':'button'}, _('Save & Apply'));
  save.addEventListener('click',async()=>{
   const next={};
   for(const [key,[control,kind]] of Object.entries(fields)) {
     next[key]=kind==='check'?control.checked:kind==='number'?Number(control.value):control.value.trim();
   }
   next.monitored_interfaces=next.monitored_interfaces.split(',').map(s=>s.trim()).filter(Boolean);
   next.access_point_ipv4=next.access_point_ipv4||null;
   save.disabled=true;status.textContent=_('Validating and applying…');
   try {
     const r=await fs.exec('/usr/sbin/netdiagctl',['apply',JSON.stringify(next)]);
     if(r.code!==0)throw new Error((r.stderr||r.stdout||_('Validation failed')).trim());
     status.textContent=(r.stdout||_('Configuration saved.')).trim();
     ui.addNotification(null,E('p',{},status.textContent),'info');
   }catch(e){
     status.textContent=String(e.message||e);
     ui.addNotification(null,E('p',{},status.textContent),'error');
   }finally{save.disabled=false;}
  });
  form.append(E('div',{'class':'cbi-page-actions'},[save,status]));
  return form;
 },
 handleSaveApply: null, handleSave: null, handleReset: null
});
