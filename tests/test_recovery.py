"""Regressions found during the post-fix review."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from netdiag import native, worker


def snapshot(seq):
    event = dict(seq=seq, ts=22, since=20, message="sample", key="wan", action="open")
    return {"events": [event], "seq": seq, "totals": {"eth0": {}}}


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        mock = patch.multiple(native, NETWORK=root / "net", RUNTIME=root, DISK=root / "disk",
                              CONFIG=root / "config.json")
        mock.start()
        self.addCleanup(mock.stop)
        self.data = root / "data"
        for path in (native.DISK, self.data, native.NETWORK):
            path.mkdir(mode=0o700)
        self.profile = dict(native.DEFAULTS, enabled=True)
        self.state = self.data / "state.json"

    def test_migration_with_old_ram_and_matching_disk_state(self):
        disk = dict(self.profile, storage="disk")
        self.state.write_text(json.dumps(snapshot(1)))
        (self.data / "profile.sha256").write_text(native.measurement_id(self.profile))
        (native.DISK / "profile.sha256").write_text(native.measurement_id(disk))
        (native.DISK / "state.json").write_text(json.dumps(snapshot(3)))
        worker.prepare_state(disk, self.data)
        self.assertEqual(worker.read_object(self.state), snapshot(3))

    def test_interrupted_journal_publication_and_corrupt_markers(self):
        (native.RUNTIME / "events.json").write_text(json.dumps(snapshot(8)))
        self.state.write_text(json.dumps(snapshot(9)))
        (self.data / "profile.sha256").write_bytes(b"\xff")
        (native.DISK / "profile.sha256").write_bytes(b"\xff")
        (native.DISK / "state.json").write_text(json.dumps({"seq": 99, "events": [{}]}))
        profile = dict(self.profile, storage="disk")
        worker.prepare_state(profile, self.data)
        self.assertEqual(worker.read_object(self.state), worker.journal(snapshot(9)))
        self.assertTrue(worker.matches(self.data / "profile.sha256", native.measurement_id(profile)))

    def test_worker_forwards_exact_byte_limit_before_the_first_write(self):
        for limit in (None, 1024, 2**53 - 1):
            with self.subTest(limit=limit):
                profile = dict(self.profile, retention_bytes=limit)
                history = native.history_path(profile)
                with patch.object(native, "private_dir", side_effect=lambda p: p.mkdir(exist_ok=True)), \
                        patch.object(worker, "run_child", side_effect=worker.Stopping) as run, \
                        self.assertRaises(worker.Stopping):
                    worker.sample(profile, native.RUNTIME, 1, False)
                command = run.call_args.args[0]
                self.assertEqual(command[4:], [history] if limit is None else [history, str(limit)])

    def test_missing_storage_does_not_prevent_live_updates(self):
        profile = dict(self.profile, storage="disk")
        native.CONFIG.write_text(json.dumps(profile))

        def collect(args, *unused, **kwargs):
            self.assertEqual(args[-1], "-")
            report = {"ts": 10, "sample": {"wan_interface": "eth0"}, "history": {"status": "unavailable"}}
            (self.data / "status.json").write_text(json.dumps(report))
            self.state.write_text(json.dumps(snapshot(1)))

        with patch.object(native, "private_dir", side_effect=lambda p: p.mkdir(exist_ok=True)), \
                patch.object(native, "check_storage", side_effect=OSError("Read only")), \
                patch.object(worker, "run_child", side_effect=collect) as run:
            worker.sample(profile, native.RUNTIME, 1, True)
            run.assert_called_once()
        for filename in ("status.json", "service.json"):
            self.assertEqual(worker.read_object(native.RUNTIME / filename)["profile"], profile)
        self.assertEqual(list(native.DISK.iterdir()), [])
        worker.prepare_state(profile, self.data)
        self.assertEqual(worker.read_object(self.state), snapshot(1))

    def test_offer_wireless_counters_without_suggesting_wireless_uplink(self):
        for name in ("eth0", "lan1", "phy0-ap0"):
            port = native.NETWORK / name
            port.mkdir()
            (port / "carrier").write_text("1")
            (port / "type").write_text("1")
            if name != "eth0":
                (native.NETWORK / "br-lan/brif" / name).mkdir(parents=True)
        (native.NETWORK / "phy0-ap0/phy80211").mkdir()
        (native.NETWORK / "lan1/dsa").mkdir()
        with patch.object(native, "get_uci", side_effect=["eth0", "br-lan", "eth0"]), \
                patch.object(native.shutil, "which", return_value="/bin/busybox"):
            interfaces = native.interfaces()
            self.assertFalse(next(port for port in interfaces if port["name"] == "phy0-ap0")["wired"])
            profile = native.suggested(interfaces)
            self.assertEqual(set(profile["monitored_interfaces"]), {"eth0", "lan1", "br-lan", "phy0-ap0"})
            profile["lan_uplink"] = "lan1"
            profile["monitored_interfaces"].append("absent")
            native.check_device(profile)

    def test_integer_shaped_json_and_repair_status(self):
        profile = dict(self.profile, wan_expected_mbps=1000.0, retention_count=1e3)
        validated = native.validate(profile)
        self.assertIs(type(validated["wan_expected_mbps"]), int)
        self.assertIs(type(validated["retention_count"]), int)
        with self.assertRaises(ValueError):
            native.validate(dict(profile, retention_count=1000.5))
        native.CONFIG.write_bytes(b"broken")
        native.service_status("error", "Repair the profile")
        self.assertIsNone(worker.read_object(native.RUNTIME / "service.json")["profile"])
