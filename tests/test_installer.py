import hashlib
import importlib.util
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('installer', ROOT / 'openwrt-netdiag-luci.py')
INSTALLER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALLER)


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.config = INSTALLER.load_config(ROOT / 'config.example.json')

    def validate(self, changes):
        config = dict(self.config, **changes)
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'config.json'
            p.write_text(json.dumps(config))
            return INSTALLER.load_config(p)

    def test_alternate_configuration(self):
        config = self.validate(dict(
            target='root@router.test', hostname='router-test', architecture='aarch64',
            root_device='mmcblk0p2', lan_bridge='bridge-test',
            wan_interface='wan-1', lan_uplink='lan-1',
            monitored_interfaces=['wan-1','lan-1','lan-2'],
            access_point_ipv4='10.20.30.40', wan_expected_mbps=2500,
            lan_expected_mbps=0, speedtest_enabled=True,
        ))
        payload = INSTALLER.payload('install',config)
        self.assertNotIn('@ND_',payload)
        self.assertIn("ports['wan-1']",payload)
        self.assertIn('probe ap 4 bridge-test 10.20.30.40',payload)
        self.assertIn('mmcblk0p2/dev',payload)
        self.assertNotIn('eth6',payload)
        subprocess.run(['sh','-n'],input=payload,text=True,check=True)

    def test_reject_unsafe_profiles(self):
        for changes in (
            {'hostname':'router;evil'}, {'root_device':'../../etc/passwd'},
            {'target':'-oProxyCommand=evil'}, {'wan_interface':'eth0;evil'},
            {'monitored_interfaces':['eth0','eth0']}, {'access_point_ipv4':'bad'},
            {'wan_expected_mbps':True}, {'speedtest_enabled':'false'},
            {'min_free_mib':0}, {'root_filesystem':'overlay'},
        ):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.validate(changes)

    def test_payloads_and_asset_hashes(self):
        for mode in ('check','install','remove'):
            with self.subTest(mode=mode):
                payload = INSTALLER.payload(mode, self.config)
                self.assertNotIn('@ND_',payload)
                subprocess.run(['sh','-n'],input=payload,text=True,check=True)
                for key in INSTALLER.ASSETS:
                    match = re.search(r'cat >"\$t/'+key+r'" <<\'__FILE_END__\'\n(.*?)^__FILE_END__$',payload,re.M|re.S)
                    self.assertIsNotNone(match,key)
                    digest = hashlib.sha256(match[1].encode()).hexdigest()
                    self.assertIn(digest+'  $t/'+key,payload)
        # The payload embeds the generated shell collector as a heredoc: parse that too.
        collector = re.search(r'^cat >"\$t/collect.sh" <<\'END_COLLECT\'\n(.*?)^END_COLLECT$',payload if mode!='remove' else INSTALLER.payload('check',self.config),re.M|re.S)
        subprocess.run(['sh','-n'],input=collector[1],text=True,check=True)

    @unittest.skipUnless(shutil.which('node'),'Node is optional')
    def test_luci_javascript(self):
        config = self.validate({'wan_interface':'wan-1','lan_uplink':'lan-1','monitored_interfaces':['wan-1','lan-1']})
        js=INSTALLER.renderer(config)(INSTALLER.ASSETS['view'][2])
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'view.cjs'
            p.write_text(js)
            subprocess.run(['node','--check',str(p)],check=True)


if __name__=='__main__':
    unittest.main()
