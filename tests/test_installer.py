"""Legacy profile validation, archive transport and language-specific resources."""

import hashlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest

from netdiag.assets import dashboard_source, dashboard_styles
from netdiag.config import load_config
from netdiag.installer import bundle, bundle_files, remote_command

ROOT = Path(__file__).resolve().parents[1]


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.config = load_config(ROOT / "config.example.json")

    def validate(self, changes):
        config = dict(self.config, **changes)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "config.json"
            path.write_text(json.dumps(config), encoding="utf-8")
            return load_config(path)

    def test_alternate_configuration(self):
        config = self.validate(dict(
            target="root@router.test", hostname="router-test", architecture="aarch64",
            root_device="mmcblk0p2", lan_bridge="bridge-test",
            wan_interface="wan-1", lan_uplink="lan-1",
            monitored_interfaces=["wan-1", "lan-1", "lan-2"],
            access_point_ipv4="10.20.30.40", wan_expected_mbps=2500,
            lan_expected_mbps=0, speedtest_enabled=True,
        ))
        files = bundle_files(config)
        self.assertIn("ports['wan-1']", files["compute.uc"])
        self.assertIn("probe ap 4 bridge-test 10.20.30.40", files["collect.sh"])
        self.assertIn("mmcblk0p2/dev", files["verify.sh"])
        self.assertEqual(json.loads(files["dashboard.json"])["wan_interface"], "wan-1")
        for name, text in files.items():
            with self.subTest(name=name):
                self.assertNotIn("@ND_", text)

    def test_reject_unsafe_profiles(self):
        for changes in (
            {"hostname": "router;evil"}, {"root_device": "../../etc/passwd"},
            {"target": "-oProxyCommand=evil"}, {"wan_interface": "eth0;evil"},
            {"monitored_interfaces": ["eth0", "eth0"]}, {"access_point_ipv4": "bad"},
            {"wan_expected_mbps": True}, {"speedtest_enabled": "false"},
            {"min_free_mib": 0}, {"root_filesystem": "overlay"},
        ):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.validate(changes)

    def test_native_ap6_accepts_unicast_addresses_with_a_separate_bridge(self):
        from netdiag import native
        for address in ("fe80::1", "2001:db8::456", "fc00::8"):
            with self.subTest(address=address):
                profile = dict(native.DEFAULTS, access_point_ipv6=address)
                self.assertEqual(native.validate(profile)["access_point_ipv6"], address)
                with self.assertRaises(ValueError):
                    native.validate(dict(profile, lan_bridge=""))
        for address in ("", 10, "127.0.0.1", "::", "::1", "::ffff:192.0.2.12", "ff02::1",
                        "fe80::1%br-lan", "fd01::1/64", "fe80::12\n", "fe80::1%a b"):
            with self.subTest(address=address), self.assertRaises(ValueError):
                native.validate(dict(native.DEFAULTS, access_point_ipv6=address))
        with self.assertRaises(ValueError):
            self.validate({"access_point_ipv6": "2001:db8::1"})

    def test_archive_and_checksums(self):
        expected = bundle_files(self.config)
        with tarfile.open(fileobj=io.BytesIO(bundle(self.config)), mode="r:") as archive:
            self.assertEqual(set(archive.getnames()), set(expected))
            for name, text in expected.items():
                data = archive.extractfile(name).read()
                self.assertEqual(data, text.encode("utf-8"))
                if name != "checksums.sha256":
                    digest = hashlib.sha256(data).hexdigest()
                    self.assertIn(f"{digest}  {name}\n", expected["checksums.sha256"])
                if name.endswith(".sh"):
                    subprocess.run(["sh", "-n"], input=text, text=True, check=True)
                    self.assertNotIn("ucode -e", text)

    def test_legacy_preview_uses_ram_floor_and_installs_disk_collector(self):
        files = bundle_files(self.config)
        self.assertIn("const persistent = false;", files["preview-compute.uc"])
        self.assertIn("const persistent = true;", files["compute.uc"])
        self.assertIn('"$t/preview-compute.uc"', files["preview.sh"])
        self.assertIn("Preview did not create a history sample", files["preview.sh"])
        self.assertNotIn("preview-compute.uc", files["apply.sh"])

    def test_remote_command_modes(self):
        for mode in ("check", "install", "remove"):
            with self.subTest(mode=mode):
                cmd = remote_command(mode)
                subprocess.run(["sh", "-n", "-c", cmd], check=True)
                self.assertTrue(cmd.endswith(mode))
        with self.assertRaises(ValueError):
            remote_command("rm -rf /")

    def test_bootstrap_checks_archive_before_running_setup(self):
        setup = (ROOT / "tests/fixtures/bootstrap-setup.sh").read_bytes()
        files = {"setup.sh": setup, "probe.txt": b"verified\n"}
        checksums = "".join(
            f"{hashlib.sha256(data).hexdigest()}  {name}\n"
            for name, data in files.items()
        ).encode()

        for corrupt in (False, True):
            with self.subTest(corrupt=corrupt):
                stream = io.BytesIO()
                payload = dict(files, **{"checksums.sha256": checksums})
                if corrupt:
                    payload["probe.txt"] = b"modified\n"
                with tarfile.open(fileobj=stream, mode="w") as archive:
                    for name, data in payload.items():
                        member = tarfile.TarInfo(name)
                        member.size = len(data)
                        archive.addfile(member, io.BytesIO(data))
                result = subprocess.run(
                    ["sh", "-c", remote_command("check")],
                    input=stream.getvalue(), capture_output=True,
                )
                if corrupt:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, b"")
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout, b"verified\n")

    def test_legacy_stylesheet_and_cache_key_include_the_shared_theme(self):
        files = bundle_files(self.config)
        styles = files["dashboard.css"]
        self.assertEqual(styles, dashboard_styles())
        self.assertIn("--background-color-high", styles)
        revision = hashlib.sha256(styles.encode()).hexdigest()[:16]
        self.assertIn("netdiag.css", files["dashboard.js"])
        self.assertIn("?v=" + revision, files["dashboard.js"])

    @unittest.skipUnless(shutil.which("node"), "Node is optional")
    def test_shared_dashboard(self):
        self.assertIn("#nd", dashboard_styles())
        for native in (False, True):
            js = dashboard_source(native=native)
            self.assertNotIn("const CSS", js)
            self.assertNotIn("@ND_", js)
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "view.cjs"
                path.write_text(js, encoding="utf-8")
                subprocess.run(["node", "--check", str(path)], check=True)


if __name__ == "__main__":
    unittest.main()
