#!/usr/bin/env python3
"""Stage the native OpenWrt package and generate its shared dashboard."""
import argparse
from pathlib import Path
import re
import shutil
import subprocess
import os
import sys

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from netdiag.assets import dashboard_source, dashboard_styles
VERSION=(ROOT/'VERSION').read_text().strip()
NAME='luci-app-netdiag'
URL='https://github.com/innateessence/openwrt-netdiag-luci'
def native_view():
    """Build the native view from the shared JavaScript source."""
    return dashboard_source(native=True)

def stage(dest):
    shutil.copytree(ROOT/'package/files',dest,ignore=shutil.ignore_patterns('__pycache__','*.pyc'))
    (dest/'usr/share/netdiag').mkdir(parents=True,exist_ok=True)
    shutil.copytree(ROOT/'netdiag', dest/'usr/share/netdiag/netdiag',
                    ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
    shutil.copyfile(ROOT/'LICENSE',dest/'usr/share/netdiag/LICENSE')
    view_dir = dest/'www/luci-static/resources/view/status'
    (view_dir/'netdiag-app.js').write_text(native_view(), encoding='utf-8')
    (view_dir/'netdiag-app.css').write_text(dashboard_styles(), encoding='utf-8')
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
