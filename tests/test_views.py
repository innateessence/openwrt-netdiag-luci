"""Exercise the generated LuCI views with local DOM and RPC fixtures."""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from netdiag.assets import dashboard_source, settings_source

ROOT = Path(__file__).resolve().parents[1]


@unittest.skipUnless(shutil.which("node"), "Node.js is required for LuCI view tests")
class Views(unittest.TestCase):
    def test_luci_views(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            (directory / "dashboard-native.js").write_text(dashboard_source(native=True), encoding="utf-8")
            (directory / "dashboard-legacy.js").write_text(dashboard_source(), encoding="utf-8")
            settings = ROOT / "package/files/www/luci-static/resources/view/status"
            (directory / "settings.js").write_text(settings_source(settings), encoding="utf-8")
            result = subprocess.run(
                ["node", "--test", *sorted((ROOT / "tests/views").glob("*.test.js"))],
                env={**os.environ, "NETDIAG_VIEW_DIR": temporary},
                text=True,
                capture_output=True,
                check=False,
            )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
