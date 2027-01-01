import importlib.machinery
import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
import shutil

ROOT=Path(__file__).resolve().parents[1]
def module(name,path):
    spec=importlib.util.spec_from_loader(name,importlib.machinery.SourceFileLoader(name,str(path)))
    m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m);return m
CTL=module('ctl',ROOT/'package/files/usr/sbin/netdiagctl')
CTL.SOURCE_ROOT=ROOT
BUILD=module('build',ROOT/'package/build.py')
class Native(unittest.TestCase):
    def test_disabled_default(self):
        self.assertFalse(CTL.validate(CTL.DEFAULTS)['enabled'])
    def test_validation(self):
        for k,v in [('enabled','true'),('wan_interface','eth0;reboot'),('lan_uplink','eth0'),('monitored_interfaces',['eth0','eth0']),('access_point_ipv4','not an IP'),('storage','/etc'),('min_free_mib',True)]:
            with self.subTest(k=k),self.assertRaises(ValueError):
                CTL.validate(dict(CTL.DEFAULTS,**{k:v}))
    def test_templates(self):
        for storage in ('ram','disk'):
            _,sh,uc,roll=CTL.templates(dict(CTL.DEFAULTS,storage=storage))
            self.assertNotIn('@ND_',sh+uc+roll)
            subprocess.run(['sh','-n'],input=sh,text=True,check=True)
    def test_stage(self):
        with tempfile.TemporaryDirectory() as t:
            d=Path(t)/'pkg';BUILD.stage(d)
            self.assertTrue((d/'www/luci-static/resources/view/status/netdiag-settings.js').is_file())
            self.assertTrue((d/'usr/sbin/netdiagctl').stat().st_mode&0o100)
            self.assertTrue((d/'www/luci-static/resources/view/status/netdiag-app.css').is_file())
            self.assertTrue((d/'usr/share/netdiag/netdiag/resources/collector/compute.uc').is_file())
            self.assertFalse((d/'usr/share/netdiag/engine.py').exists())
            for p in [d/'etc/init.d/netdiag',d/'usr/libexec/netdiag-run',*ROOT.glob('package/*sh')]:
                subprocess.run(['sh','-n',str(p)],check=True)
            if shutil.which('node'):
                for p in (d/'www/luci-static/resources/view/status').glob('*.js'):
                    subprocess.run(['node','--check',str(p)],check=True)
if __name__=='__main__':unittest.main()
