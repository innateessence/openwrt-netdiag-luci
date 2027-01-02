"""Verify the same wire format consumed by the LuCI performance graph."""

import base64
from contextlib import redirect_stdout
from io import StringIO
import json
import math
import os
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

from netdiag import controller, live, native


NOW = 1_800_000_000


class PerformanceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.enter(patch.multiple(native, RUNTIME=root, CONFIG=root / "config.json"))
        if os.getuid() != 0:
            self.enter(patch.object(native, "private_dir"))
        self.profile = dict(native.DEFAULTS, enabled=True, monitored_interfaces=["eth0", "eth1"])
        native.atomic(native.CONFIG, json.dumps(self.profile))
        self.enter(patch.object(live, "temperatures", return_value={18: 42, 19: 51}))
        self.enter(patch.object(live, "utilization", return_value=((10, 8), {20: 20, 21: 1})))
        self.probes = self.enter(patch("netdiag.probe_stream.ProbeStream"))()
        self.feed = live.Feed(self.profile, self.probes)

    def enter(self, stub):
        self.addCleanup(stub.stop)
        return stub.start()

    def tick(self, offset, changes=(), gen="aa", rate=8):
        self.probes.read.return_value = changes
        self.feed.publish(dict(at=NOW + offset, generation=gen * 16,
                               ports=dict(eth0=dict(rates=[rate, 2, rate, 2]))))
        return json.loads((native.RUNTIME / "live.json").read_bytes())

    def series(self, name, step, version="4", since=0):
        result = StringIO()
        with redirect_stdout(result):
            controller.dispatch(["series", name, version, str(step), str(since)])
        self.assertLess(len(result.getvalue()), 110000)
        data = json.loads(result.getvalue())
        self.assertEqual(data["profile"], self.profile)
        fmt = "<8H" if name == "Loss" else "<" + "f"*len(live.COLUMNS[name]) + "3H"
        return list(struct.iter_unpack(fmt, base64.b64decode(data["data"], validate=True)))

    def test_failed_query_is_not_a_negative_timing_or_missing_result(self):
        points = {0: {13: -1, 28: -1}, 10: {13: 3, 28: 0}}
        self.assertEqual(live.grouped(points, 0, 1)[10], -1)
        self.assertEqual(live.grouped(points, 0, 30)[10], 3)
        self.assertEqual(live.grouped(points, 0, 30)[25], 0)

    def test_live_cadence_and_late_replies_correct_the_prior_bucket(self):
        self.tick(29, [(NOW+29, {10: 100, 11: 100, 26: 0, 27: 100, 38: 0, 35: 100})])
        self.assertEqual(self.series("Loss", 1)[-1], (1, 0, 1, 0, 0, 0, 1, 1))
        second = self.tick(30, [(NOW+29, {10: 0, 4: 7}), (NOW+30, {10: 0, 11: 0})])
        self.assertEqual(self.series("Loss", 30)[-2], (1, 1, 1, 0, 0, 0, 1, 0))
        self.assertEqual(self.series("Loss", 1, "6")[-2], (1, 1, 1, 0, 1, 1, 1, 0))
        self.assertEqual(self.series("DNS", 30)[-2][3:], (1, 1, 1))
        self.assertEqual(self.series("Latency", 1)[-2][0], 7)
        self.assertEqual(second["updates"]["30"][0][31:35], [1, 1, 1, 0])
        for t in range(31, 36):
            self.tick(t)
        for name, stride in (("Temperature", 5), ("Utilization", 2), ("Traffic", 1)):
            points = self.series(name, 1)[-7:]
            self.assertEqual([i for i, point in enumerate(points) if math.isfinite(point[0])],
                             list(range(0, 7, stride)))

    def test_averages_respect_missing_directions_and_time_gaps_and_wrap(self):
        self.tick(0, rate=0)
        self.tick(1, rate=40)
        self.tick(3, rate=None)
        self.assertEqual(self.series("Traffic", 30)[-1][:2], (20, 2))
        self.assertTrue(math.isnan(self.series("Traffic", 1)[-2][0]))
        self.tick(3600, rate=15)
        self.assertEqual(self.series("Traffic", 1)[0][0], 40)
        self.assertEqual(self.series("Traffic", 30)[-121][0], 20)
        self.tick(90000, rate=25)
        self.assertEqual(self.series("Traffic", 30)[-1][0], 25)
        self.assertEqual(sum(row[2] for row in self.series("Traffic", 30)), 1)
        self.assertLessEqual((native.RUNTIME/"performance.bin").stat().st_size, 1100000)

    def test_reset_and_profile_mismatch_never_leak_old_samples(self):
        self.tick(0)
        self.tick(1, gen="bb", rate=4)
        self.assertEqual(sum(row[2] for row in self.series("Traffic", 1)), 1)
        with self.assertRaises(ValueError):
            controller.dispatch(["series", "Traffic", "4", "../1", "0"])
        native.atomic(native.CONFIG, json.dumps(dict(self.profile, lan_uplink="eth1")))
        with self.assertRaises(ValueError):
            live.series("Traffic", "4", "1", "0")
        controller.retire_reports()
        self.assertFalse((native.RUNTIME/"performance.bin").exists())
        self.assertFalse((native.RUNTIME/"live.json").exists())

    def test_low_free_ram_still_publishes_live_tick(self):
        with patch.object(live.os, "statvfs") as usage:
            usage.return_value.f_bavail = 0
            usage.return_value.f_frsize = 4096
            frame = self.tick(0)
        self.assertFalse(frame["buffered"])
        self.assertEqual(frame["updates"]["1"][0][13], 8)
