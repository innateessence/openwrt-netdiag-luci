"""Regressions found during the post-fix review."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import threading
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

    def test_chart_failure_does_not_restart_sampling_or_report_collector_error(self):
        native.atomic(native.CONFIG, json.dumps(self.profile))
        identity = {"pid": 23, "profile": native.fingerprint(self.profile)}
        native.atomic(native.RUNTIME / "ready.json", json.dumps(identity))
        probes = []
        stop = threading.Event()

        def run(args, *unused, **kwargs):
            if args[0] == "ucode":
                raise subprocess.CalledProcessError(1, args)
            probes.append(args)
            report = {"ts": len(probes), "sample": {"wan_interface": "eth0"},
                      "history": {"status": "recording"}}
            native.atomic(self.data / "status.json", json.dumps(report))

        def advance(_):
            if len(probes) == 2:
                stop.set()

        with patch.object(native, "private_dir", side_effect=lambda p: p.mkdir(exist_ok=True)), \
                patch.object(native, "check_device"), patch.object(worker, "run_child", side_effect=run) as child, \
                patch.object(worker, "STOP", stop), patch.object(stop, "wait", side_effect=advance):
            worker.loop(self.profile, native.RUNTIME, identity)
        self.assertEqual([call.args[0][0] for call in child.call_args_list],
                         ["/bin/sh", "ucode", "/bin/sh", "ucode"])
        self.assertEqual(probes[0][-1], "startup")
        self.assertEqual(probes[1][-3:], ["1", "10", str(native.RUNTIME / "probe-live")])
        self.assertEqual(worker.read_object(native.RUNTIME / "status.json")["windows"]["5"]["minutes"], 1)
        self.assertEqual(worker.read_object(native.RUNTIME / "service.json")["state"], "running")

    def test_upgrade_recovers_last_hour_before_publishing_the_first_reading(self):
        """Two one-packet losses in v0.4.0 history, followed by a clean restart."""
        now = 1798819200
        native.atomic(native.CONFIG, json.dumps(self.profile))
        history = native.history_path(self.profile)
        history.mkdir(mode=0o700)
        for age in range(60):
            timestamp = now - 60 * age
            day = datetime.fromtimestamp(timestamp, timezone.utc).date()
            probes = {
                k: {"sent": 60, "received": 60 - int(age == missed)}
                for k, missed in [("cf", 14), ("google", 53)]
            }
            row = dict(ts=timestamp, probes=probes, system={}, wan_interface="eth0")
            with (history / f"{day}.jsonl").open("a") as stream:
                stream.write(json.dumps(row) + "\n")

        def collect(args, *unused, **kwargs):
            if args[0] == "ucode":
                self.assertEqual(args[-1], str(now))
                return
            self.assertEqual(args[-1], "startup")
            probes = {key: dict(sent=5, received=5) for key in ("cf", "google")}
            sample = dict(ts=now, wan_interface="eth0", probes=probes, startup=True)
            report = dict(ts=now, sample=sample, history={"status": "recording"})
            native.atomic(self.data / "status.json", json.dumps(report))

        with patch.object(worker.time, "time", return_value=now), \
                patch.object(native, "private_dir", side_effect=lambda p: p.mkdir(exist_ok=True)), \
                patch.object(worker, "run_child", side_effect=collect):
            worker.sample(self.profile, native.RUNTIME, 1, True, worker.WorkerWindows(), initial=True)
        windows = worker.read_object(native.RUNTIME / "status.json")["windows"]
        for key in ("cf", "google"):
            self.assertEqual(windows["60"]["probes"][key]["received"], 3599)
            self.assertEqual(windows["60"]["probes"][key]["sent"], 3600)
            self.assertEqual(windows["5"]["probes"][key]["received"], 300)
        self.assertEqual(windows["60"]["coverage"]["4"]["loss"], 60)

    def test_window_recovery_retries_when_storage_or_clock_changes(self):
        windows = worker.WorkerWindows()
        with patch.object(windows, "restore") as restore, \
                patch.object(worker.time, "monotonic", side_effect=[1, 61, 121, 181, 241, 301]):
            for index, ts in enumerate([100, 160, 220, 280, 340, 3800]):
                windows.prepare(None if index == 2 else self.data, self.profile,
                                initial=index == 0, now=ts, recorded=index != 2)
        self.assertEqual([call.args[2] for call in restore.call_args_list], [100, 280, 3800])

    def test_large_traffic_counters_are_lossless_after_json_round_trip(self):
        source = self.data / "net-dev"
        safe = 2**53 - 1
        for large in (safe + 1, 2**64 - 1):
            with self.subTest(large=large):
                source.write_text(f"eth0: {safe} 0 0 0 0 0 0 0 {large} 0 0 0 0 0 0 0\n")
                ports = json.loads(json.dumps(worker.counters(self.profile, source)))["ports"]
                self.assertEqual(ports, {"eth0": {"rx_bytes": safe, "tx_bytes": str(large)}})

    def test_shutdown_kills_helpers_that_survive_the_collector_shell(self):
        pid_path = self.data / "collector.pid"
        ready = self.data / "ready"
        stop, finished = threading.Event(), threading.Event()
        script = (
            "trap 'exit 0' TERM\n"
            '(trap "" TERM; touch "$2"; exec sleep 30) &\n'
            'echo "$$" > "$1"\n'
            "wait\n"
        )

        def request_stop():
            while not finished.wait(0.01):
                if ready.exists() and pid_path.exists():
                    stop.set()
                    return

        thread = threading.Thread(target=request_stop)
        thread.start()
        released = False
        try:
            with patch.object(worker, "STOP", stop), native.locked("cycle.lock") as fd:
                with self.assertRaises(worker.Stopping):
                    worker.run_child(["/bin/sh", "-c", script, "collector", pid_path, ready], fd, timeout=3)
            with native.locked("cycle.lock", timeout=2):
                released = True
        finally:
            finished.set()
            thread.join()
            if not released and pid_path.is_file():
                try:
                    os.killpg(int(pid_path.read_text()), signal.SIGKILL)
                except ProcessLookupError:
                    pass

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
