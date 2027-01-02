"""Scoped traffic uses LAN residuals and a single copy of physical WAN traffic."""

import base64
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

from netdiag import archives, live, native


NOW = 1_800_000_000


class PerformanceScopeTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.history = self.root / "history"
        self.history.mkdir()
        self.profile = dict(native.DEFAULTS, enabled=True,
                            monitored_interfaces=["eth0", "eth1", "eth2"])
        self.enterContext(patch.multiple(native, RUNTIME=self.root, CONFIG=self.root / "config.json"))
        self.enterContext(patch.object(native, "private_dir",
                                      side_effect=lambda path: path.mkdir(exist_ok=True)))
        native.atomic(native.CONFIG, json.dumps(self.profile))
        self.feed = live.Feed(self.profile)

    def tick(self, at, lan_split=40, gen="aa", active=None):
        self.feed.publish({"at": at, "generation": gen * 16,
                           "accounting": {"aggregate": ["eth1", "eth2"]}, "ports": {
            "eth0": {"rates": [40, 10, 40, 10]},
            "eth1": {"rates": [25, 70, 10, lan_split]},
            "eth2": {"rates": [4, 12, 1, 0]},
            "eth9": {"rates": [200, 200, 0, 0]},
        }}, active)
        return json.loads((self.root / "live.json").read_text())

    def rows(self, scope, step):
        reply = live.series("Traffic", scope, str(step), "0")
        values = struct.iter_unpack("<ff3H", base64.b64decode(reply["data"]))
        return dict(zip(range(reply["start"], reply["at"] + 1, step), values))

    def saved(self, at, seconds=None, *, lan_split=40):
        row = {"ts": at, "probes": {"cf": {}, "google": {}}, "system": {},
               "ports": {"eth0": {"rx_mbps": 40, "tx_mbps": 10}}}
        if seconds is not None:
            def counts(*values):
                return [str(value * seconds * 125_000) if value is not None else None
                        for value in values]

            row["traffic_aggregate"] = ["eth1", "eth2"]
            row["traffic_usage"] = {
                "v": 1, "from": at - seconds,
                "ports": {"eth0": counts(40, 10), "eth1": counts(25, 70), "eth2": counts(4, 12)},
                "wan": {"eth0": counts(40, 10), "eth1": counts(10, lan_split), "eth2": counts(1, 0)},
            }
        return row

    def test_live_direction_gaps_and_new_generation(self):
        frame = self.tick(NOW)
        self.assertEqual(frame["updates"]["1"][-1][live.SCOPED_UPDATE], [42, 18, 82, 28])
        self.tick(NOW + 2, lan_split=None)
        self.assertEqual(self.rows("4", 1)[NOW + 2][:2], (40, 10))
        for scope, upload in [("LAN", 18), ("Both", 28)]:
            values = self.rows(scope, 1)
            self.assertEqual(values[NOW + 1][2], 0)
            self.assertTrue(math.isnan(values[NOW + 2][0]))
            self.assertEqual(values[NOW + 2][1], upload)
        self.assertEqual(self.rows("LAN", 30)[NOW][:2], (42, 18))
        self.assertEqual(self.rows("Both", 30)[NOW][:2], (82, 28))
        self.tick(NOW + 5, gen="bb", lan_split=None)
        self.assertEqual(self.rows("Both", 1)[NOW][2], 0)
        self.assertTrue(math.isnan(self.rows("Both", 30)[NOW][0]))
        with self.assertRaises(ValueError):
            live.series("Latency", "LAN", "1", "0")

    def test_retained_weighting_legacy_and_rolling_prefix(self):
        name = datetime.fromtimestamp(NOW, timezone.utc).date().isoformat()
        through = NOW + 90
        rows = [self.saved(NOW - 60), self.saved(NOW + 30, 30),
                self.saved(through, 60, lan_split=10)]
        (self.history / (name + ".jsonl")).write_text("".join(json.dumps(row) + "\n" for row in rows))
        active = archives.refresh(self.history, self.profile, through)
        frame = self.tick(through + 1, active=active)
        for step in (180, 900):
            with self.subTest(step=step):
                self.assertEqual(self.rows("4", step)[NOW - step][:2], (40, 10))
                self.assertEqual(self.rows("Both", step)[NOW - step][2], 0)
                self.assertEqual(self.rows("LAN", step)[NOW][:2], (62, 18))
                self.assertEqual(self.rows("Both", step)[NOW][:2], (102, 28))
                row = frame["updates"][str(step)][-1]
                self.assertEqual(row[51], through)
                self.assertAlmostEqual(row[live.SCOPED_UPDATE][0], (62 * 90 + 42) / 91)
                self.assertAlmostEqual(row[live.SCOPED_UPDATE][2], (102 * 90 + 82) / 91)

    def test_zero_total_or_wan_only_profile_establishes_known_local_zero(self):
        self.assertEqual(live.traffic_rates(self.profile,
            {"eth0": [40, 10], "eth1": [0, 0], "eth2": [0, 0]}, {}, ["eth1", "eth2"]), (0, 0, 40, 10))
        self.assertEqual(live.traffic_rates(dict(self.profile, monitored_interfaces=["eth0"]),
            {"eth0": [40, 10]}, {}, []), (0, 0, 40, 10))
        self.assertEqual(live.traffic_rates(self.profile, {"eth0": [40, 10]}, {}, ["eth1", "eth2"]),
                         (None, None, None, None))

    def test_unavailable_or_invalid_topology_never_assumes_disjoint_ports(self):
        row = self.saved(NOW, 60)
        for ports in [None, ["eth1", "eth1"], ["eth0"], ["eth9"], ["lo"]]:
            row["traffic_aggregate"] = ports
            self.assertEqual(archives._traffic(row, self.profile)[0], (None,) * 4)
