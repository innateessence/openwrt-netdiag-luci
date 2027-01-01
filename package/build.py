#!/usr/bin/env python3
"""Stage the native OpenWrt package and generate its shared dashboard."""
import argparse
import importlib.util
from pathlib import Path
import re
import shutil
import subprocess
import os

ROOT=Path(__file__).resolve().parents[1]
VERSION=(ROOT/'VERSION').read_text().strip()
NAME='luci-app-netdiag'
URL='https://github.com/innateessence/openwrt-netdiag-luci'
def native_view():
    spec=importlib.util.spec_from_file_location('engine',ROOT/'openwrt-netdiag-luci.py')
    engine=importlib.util.module_from_spec(spec);spec.loader.exec_module(engine)
    js=engine.ASSETS['view'][2]
    js=js.replace("const statusFile='/root/netdiag/status.json';", "let cfg;\nconst statusFile='/tmp/netdiag-app/status.json';")
    js=js.replace('/tmp/netdiag-luci/','/tmp/netdiag-app/charts/')
    js=js.replace(' render() {',''' load() { return fs.read('/etc/netdiag/config.json').then(JSON.parse).catch(()=>({enabled:false})); },
 render(profile) {
  cfg=profile;
  if(!cfg.enabled) {
    const box=div('',title('Network Diagnostics'),cap('Monitoring is disabled. Configure the router profile to begin collecting samples.'));
    const link=el('a','','Open Network Diagnostics Settings');
    link.href=L.url('admin/status/netdiag-settings');box.append(link);return box;
  }''',1)
    js=js.replace("next.host!=='@ND_HOST@'","typeof next.host!=='string'")
    js=js.replace("'@ND_HOST@'","'Network Diagnostics'")
    markers={"'@ND_WAN@'":"cfg.wan_interface","'@ND_LAN@'":"cfg.lan_uplink",
             '@ND_PORTS@':'cfg.monitored_interfaces','@ND_WAN_RATE@':'cfg.wan_expected_mbps',
             '@ND_LAN_RATE@':'cfg.lan_expected_mbps','@ND_AP_ENABLED@':'Boolean(cfg.access_point_ipv4)',
             '@ND_SPEEDTEST@':'cfg.speedtest_enabled'}
    for key,value in markers.items(): js=js.replace(key,value)
    if '@ND_' in js: raise ValueError('Unresolved dashboard template')
    return js

def stage(dest):
    shutil.copytree(ROOT/'package/files',dest,ignore=shutil.ignore_patterns('__pycache__','*.pyc'))
    (dest/'usr/share/netdiag').mkdir(parents=True,exist_ok=True)
    shutil.copyfile(ROOT/'openwrt-netdiag-luci.py',dest/'usr/share/netdiag/engine.py')
    shutil.copyfile(ROOT/'LICENSE',dest/'usr/share/netdiag/LICENSE')
    p=dest/'www/luci-static/resources/view/status/netdiag-app.js';p.write_text(native_view())
    for p in dest.rglob('*'):
        if p.is_file(): p.chmod(0o755 if p.name in ('netdiagctl','netdiag-run','netdiag') else 0o644)
    # OpenWrt package bookkeeping; mutable config is initialized by the post-install script.
    d=dest/'lib/apk/packages'; d.mkdir(parents=True)
    paths=sorted('/'+p.relative_to(dest).as_posix() for p in dest.rglob('*') if p.is_file())
    (d/(NAME+'.list')).write_text('\n'.join(paths)+'\n')
    print('Staged',len(paths),'files')

def main():
    p=argparse.ArgumentParser()
    p.add_argument('--stage-only',action='store_true')
    p.add_argument('--build-dir',default='build/native')
    p.add_argument('--output',default='dist')
    a=p.parse_args()
    if not re.fullmatch(r'\d+\.\d+\.\d+',VERSION): raise ValueError('Invalid VERSION')
    # Refuse to replace an existing arbitrary user directory.
    stage_dir=Path(a.build_dir).resolve()
    stage_dir.parent.mkdir(parents=True,exist_ok=True)
    stage(stage_dir)
    if a.stage_only:return
    out=Path(a.output).resolve();out.mkdir(parents=True,exist_ok=True)
    apk=os.getenv('APK','apk')
    filename=out/f'{NAME}-{VERSION}-r1.apk'
    cmd=[apk,'mkpkg','--info','name:'+NAME,'--info','version:'+VERSION+'-r1','--info','arch:noarch',
         '--info','license:MIT','--info','description:Configurable network diagnostics dashboard for LuCI',
         '--info','origin:'+NAME,'--info','url:'+URL,
         '--info','maintainer:OpenWrt Network Diagnostics contributors',
         '--info','depends:luci-base luci-mod-status rpcd-mod-file ucode ucode-mod-fs python3 flock jsonfilter',
         '--files',str(stage_dir),'--output',str(filename)]
    for typ,script in [('post-install','post-install.sh'),('post-upgrade','post-install.sh'),
                       ('pre-deinstall','pre-deinstall.sh'),('post-deinstall','post-deinstall.sh')]:
        cmd+=['--script',typ+':'+str(ROOT/'package'/script)]
    subprocess.run(cmd,check=True,env={**os.environ,'SOURCE_DATE_EPOCH':'0'})
    subprocess.run([apk,'adbdump',str(filename)],check=True)
    print(filename)
if __name__=='__main__': main()
