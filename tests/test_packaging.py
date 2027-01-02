from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / 'package/build.py'


class PackagingTests(unittest.TestCase):
    def stage(self, build_dir):
        result = subprocess.run(
            [sys.executable, BUILD, '--build-dir', build_dir, '--stage-only'],
            check=True, capture_output=True, text=True,
        )
        self.assertIn('Staged ', result.stdout)

    def test_repeat_stage_preserves_existing_files(self):
        with tempfile.TemporaryDirectory() as temp:
            build_dir = Path(temp) / 'build'
            self.stage(build_dir)
            user_file = build_dir / 'notes.txt'
            user_file.write_text('keep this')
            self.stage(build_dir)
            self.assertEqual(user_file.read_text(), 'keep this')
            first = build_dir / 'lib/apk/packages/luci-app-netdiag.list'
            second, = build_dir.glob('stage-*/package/lib/apk/packages/luci-app-netdiag.list')
            self.assertEqual(first.read_bytes(), second.read_bytes())

    def test_backup_entry_and_file_bookkeeping(self):
        with tempfile.TemporaryDirectory() as temp:
            build_dir = Path(temp) / 'build'
            self.stage(build_dir)
            keep = build_dir / 'lib/upgrade/keep.d/netdiag'
            self.assertEqual(keep.read_text().splitlines(), [
                '/etc/netdiag/config.json', '/etc/netdiag/display.json',
                '/etc/netdiag/ntfy.url', '/etc/netdiag/alert-rules.json',
            ])
            self.assertEqual(stat.S_IMODE(keep.stat().st_mode), 0o644)
            listing = build_dir / 'lib/apk/packages/luci-app-netdiag.list'
            paths = listing.read_text().splitlines()
            self.assertIn('/lib/upgrade/keep.d/netdiag', paths)
            self.assertNotIn('/etc/netdiag/config.json', paths)
            self.assertNotIn('/etc/netdiag/display.json', paths)
            self.assertFalse((build_dir / 'etc/netdiag').exists())
