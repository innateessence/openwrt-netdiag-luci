"""Profile validation and staged native-package checks."""

import hashlib
import importlib.util
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from netdiag import native

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("build", ROOT / "package/build.py")
BUILD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BUILD)


class Native(unittest.TestCase):
    def test_disabled_default(self):
        self.assertFalse(native.validate(native.DEFAULTS)["enabled"])

    def test_validation(self):
        for key, value in (
            ("enabled", "true"), ("wan_interface", "eth0;reboot"), ("lan_uplink", "eth0"),
            ("monitored_interfaces", ["eth0", "eth0"]), ("access_point_ipv4", "not an IP"),
            ("storage", "/etc"), ("min_free_mib", True),
        ):
            with self.subTest(key=key), self.assertRaises(ValueError):
                native.validate(dict(native.DEFAULTS, **{key: value}))

    def test_templates(self):
        for storage in ("ram", "disk"):
            sources = native.templates(dict(native.DEFAULTS, storage=storage))
            for source in sources.values():
                self.assertNotIn("@ND_", source)
            subprocess.run(["sh", "-n"], input=sources["collect.sh"], text=True, check=True)

    def test_stage(self):
        with tempfile.TemporaryDirectory() as temp:
            dest = Path(temp) / "pkg"
            BUILD.stage(dest)
            views = dest / "www/luci-static/resources/view/status"
            self.assertTrue((views / "netdiag-settings.js").is_file())
            self.assertTrue((views / "netdiag-app.css").is_file())
            for view in ("netdiag-app", "netdiag-settings"):
                css = (views / f"{view}.css").read_bytes()
                js = (views / f"{view}.js").read_text()
                self.assertIn(f"view/status/{view}.css", js)
                self.assertIn("?v=" + hashlib.sha256(css).hexdigest()[:16], js)
                self.assertNotIn("@ND_", js)
            self.assertTrue((dest / "usr/share/netdiag/netdiag/resources/collector/compute.uc").is_file())
            self.assertFalse((dest / "usr/share/netdiag/engine.py").exists())
            for path in [dest / "usr/sbin/netdiagctl", dest / "usr/libexec/netdiag-run"]:
                self.assertTrue(path.stat().st_mode & 0o100)
                compile(path.read_text(), str(path), "exec")
            for path in [dest / "etc/init.d/netdiag", *ROOT.glob("package/*.sh")]:
                subprocess.run(["sh", "-n", str(path)], check=True)
            if shutil.which("node"):
                for path in views.glob("*.js"):
                    subprocess.run(["node", "--check", str(path)], check=True)


if __name__ == "__main__":
    unittest.main()
