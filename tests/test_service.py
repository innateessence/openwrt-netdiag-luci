"""Behavioral checks for procd registration, activation, recovery and worker shutdown."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from netdiag import controller, native, worker


class ServiceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        paths = patch.multiple(native, CONFIG=root / "etc/config.json", RUNTIME=root / "runtime",
                               DISK=root / "disk", NETWORK=root / "net")
        paths.start()
        self.addCleanup(paths.stop)
        for path in (native.CONFIG.parent, native.RUNTIME, native.DISK, native.NETWORK):
            path.mkdir(mode=0o700)
        if os.getuid() != 0:
            # The real controller insists on root-owned 0700 directories.
            self.enter_patch(patch.object(native, "secure_config_dir"))
            self.enter_patch(patch.object(native, "private_dir", side_effect=lambda p: p.mkdir(exist_ok=True)))
        self.profile = dict(native.DEFAULTS, enabled=True)
        native.atomic(native.CONFIG, json.dumps(self.profile))
        self.enter_patch(patch.object(worker, "STOP", threading.Event()))

    def enter_patch(self, mock):
        self.addCleanup(mock.stop)
        return mock.start()

    def test_readiness_requires_registered_matching_worker(self):
        info = {"pid": 123, "profile": native.fingerprint(self.profile)}
        native.atomic(native.RUNTIME / "ready.json", json.dumps(info))
        with patch.object(controller, "running_pids", return_value={123}):
            controller.wait_for_service(time.monotonic(), self.profile)
            with self.assertRaises(TimeoutError):
                controller.wait_for_service(time.monotonic(), dict(self.profile, wan_expected_mbps=1000))
        for pids in (set(), {456}):
            with patch.object(controller, "running_pids", return_value=pids):
                with self.assertRaises(TimeoutError):
                    controller.wait_for_service(time.monotonic(), self.profile)

    def test_failed_stop_confirmation_restarts_previous_service(self):
        original = native.CONFIG.read_bytes()
        with patch.object(native, "check_device"), patch.object(controller, "running_pids", return_value={123}), \
                patch.object(controller, "stop", side_effect=TimeoutError("Could not confirm stop")), \
                patch.object(controller, "start") as start:
            with self.assertRaisesRegex(TimeoutError, "Could not confirm stop"):
                controller.apply(dict(self.profile, lan_expected_mbps=2500))
        start.assert_called_once()
        self.assertEqual(start.call_args.args[0], self.profile)
        self.assertEqual(native.CONFIG.read_bytes(), original)

    def test_busy_cycle_after_stop_restarts_previous_service(self):
        original = native.CONFIG.read_bytes()
        lock = native.locked

        def no_wait(name, *, timeout):
            return lock(name, timeout=0)

        with lock("cycle.lock"), patch.object(native, "locked", side_effect=no_wait), \
                patch.object(native, "check_device"), patch.object(controller, "running_pids", return_value={123}), \
                patch.object(controller, "stop") as stop, patch.object(controller, "start") as start:
            with self.assertRaisesRegex(TimeoutError, "Diagnostics is busy"):
                controller.apply(dict(self.profile, lan_expected_mbps=2500))
        stop.assert_called_once()
        start.assert_called_once()
        self.assertEqual(start.call_args.args[0], self.profile)
        self.assertEqual(native.CONFIG.read_bytes(), original)

    def test_failed_start_restores_settings_and_readings(self):
        old = native.CONFIG.read_bytes()
        preserved = [native.RUNTIME / p for p in ("status.json", "data/state.json", "charts/day.json")]
        for path in preserved:
            path.parent.mkdir(exist_ok=True)
            path.write_text("old report")
        changed = dict(self.profile, lan_expected_mbps=2500)
        with patch.object(native, "check_device"), patch.object(controller, "running_pids", return_value=set()), \
                patch.object(controller, "stop"), patch.object(controller, "start",
                side_effect=[TimeoutError("No worker"), None]) as start:
            with self.assertRaisesRegex(TimeoutError, "No worker"):
                controller.apply(changed)
        self.assertEqual(native.CONFIG.read_bytes(), old)
        self.assertEqual([call.args[0] for call in start.call_args_list], [changed, self.profile])
        self.assertTrue(all(p.read_text() == "old report" for p in preserved))

    def test_slow_activation_leaves_time_to_restart_previous_service(self):
        changed = dict(self.profile, lan_expected_mbps=2500)
        with patch.object(time, "monotonic", return_value=100), patch.object(native, "check_device"), \
                patch.object(controller, "running_pids", return_value={123}), \
                patch.object(controller, "stop", side_effect=[None, TimeoutError("Stop unconfirmed")]) as stop, \
                patch.object(controller, "start", side_effect=[TimeoutError("Start unconfirmed"), None]) as start:
            with self.assertRaisesRegex(TimeoutError, "Start unconfirmed"):
                controller.apply(changed)
        deadline = 100 + controller.REQUEST_TIMEOUT
        activate_by = deadline - controller.RECOVERY_RESERVE
        self.assertEqual([call.args for call in start.call_args_list], [(changed, activate_by), (self.profile, deadline)])
        self.assertEqual([call.args[0] for call in stop.call_args_list],
                         [activate_by, deadline - controller.COMMAND_TIMEOUT])
        self.assertEqual(native.read_config(), self.profile)

    def test_disabled_retires_reports_preserves_history(self):
        charts = native.RUNTIME / "charts"
        charts.mkdir()
        files = [charts / f"{name}.json" for name in ("day", "week", "month", "index")]
        files.append(native.RUNTIME / "status.json")
        for f in files:
            f.touch()
        with patch.object(controller, "stop"), patch.object(controller, "running_pids", return_value=set()):
            controller.apply(native.DEFAULTS)
        self.assertFalse(any(p.exists() for p in files))
        self.assertFalse(native.read_config()["enabled"])

    def test_repair_preserves_original_and_rejects_concurrent_valid_save(self):
        native.CONFIG.write_bytes(b"{broken")
        with patch.object(controller, "stop"), patch.object(controller, "running_pids", return_value=set()):
            with self.assertRaises(ValueError):
                controller.apply(native.DEFAULTS)
            controller.apply(native.DEFAULTS, repair=True)
            self.assertEqual(native.read_config(), native.DEFAULTS)
            backup, = native.CONFIG.parent.glob("config.broken-*")
            self.assertEqual(backup.read_bytes(), b"{broken")
            self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(ValueError):
                controller.apply(native.DEFAULTS, repair=True)

    def test_fresh_profile_does_not_assume_any_active_client_is_an_ap(self):
        for number in range(3):
            port = native.NETWORK / f"eth{number}"
            port.mkdir()
            (port / "carrier").write_text("0" if number == 1 else "1")
            (port / "speed").write_text("2500")
            if number:
                (native.NETWORK / "br-lan/brif" / port.name).mkdir(parents=True)
        with patch.object(native, "get_uci", return_value=""):
            discovery = native.interfaces()
            profile = native.suggested(discovery)
        self.assertEqual(profile["lan_uplink"], "")
        self.assertEqual(set(profile["monitored_interfaces"]), {"br-lan", "eth0", "eth1", "eth2"})
        self.assertEqual(next(p["mbps"] for p in discovery if p["name"] == "eth2"), 2500)

    def test_baseline_reset_keeps_event_journal(self):
        data = native.RUNTIME / "data"
        data.mkdir()
        event = dict(seq=1, ts=7, since=7, message="test", key="wan", action="open")
        state = {"events": [event], "seq": 1, "totals": {"eth0": {}}}
        native.atomic(data / "state.json", json.dumps(state))
        worker.prepare_state(self.profile, data)
        self.assertEqual(worker.read_object(data / "state.json"), {"events": [event], "seq": 1})

    def test_late_bridge_recovers_without_manual_start(self):
        identity = {"pid": 7, "profile": native.fingerprint(self.profile)}
        native.atomic(native.RUNTIME / "ready.json", json.dumps(identity))
        with patch.object(native, "check_device", side_effect=[ValueError("LAN missing"), None]), \
                patch.object(worker, "sample", side_effect=lambda *_: worker.STOP.set()) as sample, \
                patch.object(worker.STOP, "wait", return_value=False), \
                patch.object(native, "service_status") as status:
            worker.loop(self.profile, native.RUNTIME, identity)
        self.assertEqual(status.call_args.args[0], "waiting")
        sample.assert_called_once()

    def test_obsolete_generation_cannot_collect(self):
        native.atomic(native.RUNTIME / "ready.json", json.dumps({"pid": 2}))
        with patch.object(worker, "sample") as sample, self.assertRaises(worker.Stopping):
            worker.loop(self.profile, native.RUNTIME, {"pid": 1})
        sample.assert_not_called()

    def test_stop_interrupts_and_reaps_probe_group(self):
        with native.locked("cycle.lock") as fd:
            timer = threading.Timer(0.15, worker.STOP.set)
            timer.start()
            try:
                start = time.monotonic()
                with self.assertRaises(worker.Stopping):
                    worker.run_child(["sleep", "30"], fd, timeout=5)
                self.assertLess(time.monotonic() - start, 4)
            finally:
                timer.cancel()
        with native.locked("cycle.lock", timeout=0):
            pass

    def test_nonzero_exit_is_not_a_fresh_sample(self):
        with native.locked("cycle.lock") as fd, self.assertRaises(subprocess.CalledProcessError):
            worker.run_child(["false"], fd, timeout=2)

    def test_disk_checkpoint_only_after_successful_history_write(self):
        profile = dict(self.profile, storage="disk")
        state = {"events": [], "seq": 0}
        with patch.object(os, "statvfs") as space:
            space.return_value.f_bavail = 1024
            space.return_value.f_frsize = 4096
            worker.persist(profile, state, {"history": {"status": "recording"}})
            self.assertFalse((native.DISK / "checkpoint.json").exists())
            space.return_value.f_bavail = 10**8
            worker.persist(profile, state, {"history": {"status": "disk_floor"}})
            self.assertFalse((native.DISK / "checkpoint.json").exists())
            worker.persist(profile, state, {"history": {"status": "recording"}})
            self.assertEqual(worker.read_object(native.DISK / "checkpoint.json")["state"], state)
