"""Second-resolution sampling, routing scopes and LuCI history transport."""

import base64
from contextlib import redirect_stdout
from io import StringIO
import json
import math
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from netdiag import controller, native, traffic, worker

START = 1_800_003_598  # Wraps the ring two seconds into each test.


def snapshot(t, *ports):
    # /proc/net/dev totals beyond JavaScript's exact integer range.
    base = 2**55 + 3
    result = {}
    for name in ports or ("eth0", "lan.1"):
        result[name] = {"rx_bytes": str(base + 125000 * t),
                        "tx_bytes": str(base + 500000 * t)}
    return {"ts": START + t, "monotonic": 100 + t, "ports": result}


def split(t):
    # Deliberately different absolute totals than the device counters.
    return {"lan.1": (1000 * t, 240 * t, 2000 * t, 960 * t)}


def records(port):
    output = StringIO()
    with redirect_stdout(output):
        controller.dispatch(["history", port])
    message = json.loads(output.getvalue())
    raw = base64.b64decode(message.pop("data"), validate=True)
    return message, list(traffic.RECORD.iter_unpack(raw))


class TrafficTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.enter(patch.multiple(native, RUNTIME=root, CONFIG=root / "config.json"))
        if os.getuid() != 0:
            self.enter(patch.object(native, "private_dir"))
        self.profile = dict(native.DEFAULTS, enabled=True, monitored_interfaces=["eth0", "lan.1"])
        native.atomic(native.CONFIG, json.dumps(self.profile))
        self.history = traffic.TrafficHistory(self.profile)

    def enter(self, stub):
        self.addCleanup(stub.stop)
        return stub.start()

    def tick(self, t):
        value = snapshot(t)
        self.history.update(value, split(t))
        self.history.store()
        return value

    def test_low_tmpfs_space_still_allows_current_rates(self):
        self.tick(0)
        self.history.update(snapshot(1), split(1))
        with patch.object(traffic.os, "statvfs") as statvfs:
            statvfs.return_value.f_bavail = 128
            statvfs.return_value.f_frsize = 4096
            with self.assertRaises(OSError):
                self.history.store()
        self.assertEqual(self.history.previous["ports"]["lan.1"]["rates"], [1, 4, 0.5, 1])
        self.assertEqual(len(records("lan.1")[1]), 1)

    def test_first_baseline_and_exact_proportions(self):
        first = self.tick(0)
        self.assertIsNone(first["seconds"])
        self.assertEqual(first["ports"]["lan.1"]["rates"], [None] * 4)
        next_sample = self.tick(1)
        self.assertEqual(next_sample["seconds"], 1)
        self.assertEqual(next_sample["ports"]["eth0"]["rates"], [1, 4, 1, 4])
        self.assertEqual(next_sample["ports"]["lan.1"]["rates"], [1, 4, 0.5, 1])
        message, rows = records("lan.1")
        self.assertEqual(message, {"at": START + 1, "port": "lan.1", "generation": first["generation"]})
        self.assertTrue(all(math.isnan(v) for v in rows[0][1:]))
        self.assertEqual(rows[1], (START + 1, 1, 4, 0.5, 1))
        self.assertEqual(records("eth0")[1][1], (START + 1, 1, 4, 1, 4))

    def test_missing_ports_counter_resets_and_missing_accounting_are_gaps(self):
        self.tick(0)
        self.history.update(snapshot(1, "eth0"), split(1))
        self.assertEqual(self.tick(2)["ports"]["lan.1"]["rates"], [None] * 4)
        reading = snapshot(3)
        reading["ports"]["lan.1"]["tx_bytes"] = 1
        self.history.update(reading, split(3))
        self.assertEqual(reading["ports"]["lan.1"]["rates"], [1, None, 0.5, None])
        reading = snapshot(4)
        self.history.update(reading, {}, "No counters")
        self.assertEqual(reading["ports"]["lan.1"]["rates"][-2:], [None, None])
        self.assertEqual(reading["warning"], "No counters")
        self.assertEqual(self.tick(5)["ports"]["lan.1"]["rates"], [1, 4, None, None])
        self.assertEqual(self.tick(6)["ports"]["lan.1"]["rates"], [1, 4, 0.5, 1])

    def test_invalid_shares_do_not_invent_traffic(self):
        old = (4, 0, 6, 0)
        for after in [(2, 0, 3, 0), (8, 0, 8, 0), old, None]:
            self.assertIsNone(traffic.split_rate(5, old, after, 0))
        self.assertEqual(traffic.split_rate(0, old, old, 0), 0)
        self.assertEqual(traffic.split_rate(5, old, (4, 0, 8, 0), 0), 0)
        self.assertEqual(traffic.split_rate(5, old, (6, 0, 8, 0), 0), 5)

    def test_history_bounded_and_sorted_across_wrap_and_gaps(self):
        for t in range(3610):
            current = self.tick(t)
        self.assertEqual(current["ports"]["lan.1"]["recent"],
                         [[START + t, 1, 4, 0.5, 1] for t in (3606, 3607, 3608)])
        message, values = records("lan.1")
        self.assertEqual(message["at"], START + 3609)
        self.assertEqual([v[0] for v in values], list(range(START + 10, START + 3610)))
        self.assertEqual((native.RUNTIME / "traffic.bin").stat().st_size,
                         traffic.HEADER.size + traffic.SLICE * 2)
        late = self.tick(3615)
        self.assertIsNone(late["seconds"])
        self.assertEqual(late["ports"]["lan.1"]["recent"], [])
        self.assertEqual(late["ports"]["lan.1"]["rates"], [None] * 4)
        self.assertEqual(len(records("lan.1")[1]), 3595)
        self.assertEqual(self.tick(3616)["ports"]["lan.1"]["rates"], [1, 4, 0.5, 1])

    def test_jitter_clock_correction_and_restart(self):
        self.tick(0)
        sample = snapshot(1)
        sample["ts"] -= 0.01
        sample["monotonic"] -= 0.01
        self.history.update(sample, split(1))
        self.history.store()
        self.assertEqual(sample["at"], START + 1)
        self.assertAlmostEqual(sample["ports"]["lan.1"]["rates"][0], 1 / 0.99)
        corrected = snapshot(2)
        corrected["ts"] -= 120
        self.history.update(corrected, split(2))
        self.history.store()
        self.assertNotEqual(corrected["generation"], sample["generation"])
        self.assertEqual(len(records("lan.1")[1]), 1)
        self.history = traffic.TrafficHistory(self.profile)
        restarted = self.tick(3)
        self.assertNotEqual(restarted["generation"], corrected["generation"])
        self.assertEqual(len(records("lan.1")[1]), 1)

    def test_scheduler_catch_up_does_not_erase_the_hour(self):
        initial = self.tick(0)
        late = snapshot(1)
        late["ts"] += 0.55
        late["monotonic"] += 0.55
        self.history.update(late, split(1))
        self.history.store()
        early = self.tick(2)
        self.assertEqual(early["generation"], initial["generation"])
        self.assertIsNone(early["seconds"])
        self.assertEqual(len(records("lan.1")[1]), 3)
        self.assertEqual(self.tick(3)["ports"]["lan.1"]["rates"], [1, 4, 0.5, 1])

    def test_profile_and_input_validation_before_returning_bytes(self):
        self.tick(0)
        for name in ("", "lo", "../config", "/etc/netdiag", "eth0\n"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                controller.dispatch(["history", name])
        for replacement in (dict(self.profile, enabled=False),
                            dict(self.profile, monitored_interfaces=["lan.1", "eth0"])):
            native.atomic(native.CONFIG, json.dumps(replacement))
            with self.assertRaises(ValueError):
                traffic.history("eth0")
        native.atomic(native.CONFIG, json.dumps(self.profile))
        path = native.RUNTIME / "traffic.bin"
        path.write_bytes(b"truncated")
        with self.assertRaises(ValueError):
            traffic.history("eth0")
        path.unlink()
        path.symlink_to(native.CONFIG)
        with self.assertRaises(OSError):
            traffic.history("eth0")
        with self.assertRaises(OSError):
            self.tick(1)
        self.assertEqual(native.read_config(), self.profile)

    def test_traffic_loop_uses_fixed_deadlines_and_survives_accounting_failure(self):
        ready = {"pid": 12, "profile": native.fingerprint(self.profile)}
        native.atomic(native.RUNTIME / "ready.json", json.dumps(ready))
        stop = threading.Event()
        waits = []

        def wait(delay):
            waits.append(delay)
            if len(waits) == 2:
                stop.set()

        with patch.object(worker, "STOP", stop), patch.object(stop, "wait", side_effect=wait), \
                patch.object(worker, "Accounting") as accounting, \
                patch.object(worker, "counters", side_effect=[snapshot(0), snapshot(1)]), \
                patch.object(worker.time, "monotonic", side_effect=[100, 100.125, 101.25]):
            accounting.return_value.read.side_effect = OSError("not available")
            worker.stream_traffic(self.profile, ready)
            accounting.return_value.close.assert_called_once()
        self.assertEqual(waits, [0.875, 0.75])
        latest = json.loads((native.RUNTIME / "traffic.json").read_bytes())
        self.assertIsNotNone(latest["warning"])
        self.assertEqual(latest["ports"]["lan.1"]["rates"], [1, 4, None, None])
        self.assertEqual(len(records("lan.1")[1]), 2)

    def test_lost_worker_identity_cannot_overwrite_new_samples(self):
        ready = {"pid": 11, "profile": native.fingerprint(self.profile)}
        native.atomic(native.RUNTIME / "ready.json", json.dumps(ready))
        stop = threading.Event()

        def restarted():
            native.atomic(native.RUNTIME / "ready.json", json.dumps(dict(ready, pid=12)))
            return {}, None

        with patch.object(worker, "STOP", stop), patch.object(worker, "Accounting") as accounting, \
                patch.object(worker, "counters", return_value=snapshot(0)):
            accounting.return_value.read.side_effect = restarted
            worker.stream_traffic(self.profile, ready)
            accounting.return_value.close.assert_called_once()
        self.assertFalse((native.RUNTIME / "traffic.json").exists())
        self.assertFalse((native.RUNTIME / "traffic.bin").exists())
