"""Native per-interface chart sampling, retention fallback and continuity."""

from contextlib import redirect_stdout
from datetime import datetime, timezone
from io import StringIO
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from netdiag import controller, native, port_series, traffic

START = 1_800_000_000
GENERATION = "1" * 32
PORTS = ["wan0", "br-lan", "lan1"]
COUNTERS = port_series.COUNTERS


class PortSeriesTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.runtime = Path(root.name)
        self.network = self.runtime / "sys"
        self.network.mkdir()
        self.profile = dict(native.DEFAULTS, enabled=True, storage="ram", wan_interface="wan0",
                            lan_uplink="lan1", monitored_interfaces=PORTS)
        mocked = patch.multiple(native, RUNTIME=self.runtime, NETWORK=self.network)
        mocked.start()
        self.addCleanup(mocked.stop)
        mocked = patch.object(native, "read_config", return_value=self.profile)
        mocked.start()
        self.addCleanup(mocked.stop)
        if os.geteuid() != 0:
            mocked = patch.object(native, "private_dir")
            mocked.start()
            self.addCleanup(mocked.stop)
        self.history = native.history_path(self.profile)
        self.history.mkdir(parents=True, mode=0o700)
        self.sampler = port_series.PortHistory(self.profile)

    def health(self, name, value, carrier=1, speed=1000, index=1):
        path = self.network / name
        (path / "statistics").mkdir(parents=True, exist_ok=True)
        for key, number in {"ifindex": index, "carrier": carrier, "speed": speed,
                            "carrier_changes": value}.items():
            file = path / key
            if number is None:
                file.unlink(missing_ok=True)
            else:
                file.write_text(str(number))
        for key in COUNTERS[:-1]:
            (path / "statistics" / key).write_text(str(value))

    def tick(self, at, aggregate=None, generation=GENERATION, duration=1):
        self.sampler.update({"at": at, "generation": generation, "seconds": duration, "ports": {
            "wan0": {"rates": [9, 3, 9, 3]},
            "br-lan": {"rates": [5, 8, 2, 4]},
            "lan1": {"rates": [30, 40, 20, 25]},
        }}, aggregate)

    def saved(self, when, **fields):
        path = self.history / (datetime.fromtimestamp(when, timezone.utc).date().isoformat() + ".jsonl")
        row = {"wan_interface": "wan0", "ts": when, "ports": {}, **fields}
        with path.open("a") as stream:
            stream.write(json.dumps(row) + "\n")
        return path

    def rpc(self, metric, port, scope="Both", window=3600, since=0, now=START+120):
        out = StringIO()
        args = ["port-series", metric, port, scope, str(window), str(since)]
        with patch.object(port_series.time, "time", return_value=now), redirect_stdout(out):
            controller.dispatch(args)
        return json.loads(out.getvalue())

    def test_live_traffic_and_health_use_disjoint_topology_and_real_deltas(self):
        for name in PORTS:
            self.health(name, 10)
        self.tick(START, ["br-lan"], duration=None)
        for name, value in zip(PORTS, (12, 15, 200)):
            self.health(name, value, carrier=0 if name == "lan1" else 1)
        for at in range(START+1, START+31):
            self.tick(at, ["br-lan"])

        self.assertEqual(self.rpc("Traffic", "br-lan", "LAN", 86400)["lanes"][0]["rows"],
                         [[START+30, 30, 3, 4]])
        self.assertEqual(self.rpc("Traffic", "@all", "Both")["lanes"][0]["rows"],
                         [[START+30, 30, 13, 6]])
        self.assertEqual(self.rpc("Errors", "@all")["lanes"][0]["rows"], [[START+30, 30, 7, 7]])
        self.assertEqual(self.rpc("Drops", "lan1")["lanes"][0]["rows"], [[START+30, 30, 190, 190]])
        self.assertEqual(self.rpc("Faults", "br-lan")["lanes"][0]["rows"], [[START+30, 30, 5, 5, 5]])
        lanes = self.rpc("Link", "@all")["lanes"]
        self.assertEqual(lanes, [
            {"name": "wan0", "rows": [[START+30, 31, 1000]]},
            {"name": "br-lan", "rows": [[START+30, 31, 1000]]},
            {"name": "lan1", "rows": [[START, 1, 1000], [START+30, 1, 0]]},
        ])

    def test_missing_seconds_device_replacement_topology_and_new_generation(self):
        self.health("wan0", 10, carrier=None)
        self.health("br-lan", 10, speed=None)
        self.tick(START, ["br-lan"], duration=None)
        self.health("wan0", 20, carrier=0, index=2)
        self.health("br-lan", 5, speed=None)
        for at in range(START+2, START+31):
            self.tick(at, ["lan1"] if at == START+20 else ["br-lan"])
        self.assertEqual(self.rpc("Traffic", "wan0", window=86400)["lanes"][0]["rows"], [])
        self.assertEqual(self.rpc("Errors", "wan0")["lanes"][0]["rows"], [])
        self.assertEqual(self.rpc("Errors", "br-lan")["lanes"][0]["rows"], [])
        self.assertEqual(self.rpc("Errors", "@all")["lanes"][0]["rows"], [])
        self.assertEqual(self.rpc("Link", "wan0")["lanes"][0]["rows"], [[START+30, 1, 0]])
        self.assertEqual(self.rpc("Link", "br-lan")["lanes"][0]["rows"], [[START+30, 31, -1]])

        self.tick(START+60, ["br-lan"], generation="2"*32, duration=None)
        self.assertEqual(self.rpc("Link", "wan0")["generation"], "2"*32)
        self.assertEqual(self.rpc("Link", "wan0")["lanes"][0]["rows"], [[START+60, 1, 0]])

    def test_short_traffic_merges_exact_live_with_nonoverlapping_saved(self):
        delta = {"wan0": ["6000000", "12000000"]}
        for when, start in ((START-20, START-80), (START+30, START-20)):
            self.saved(when, traffic_usage={"v": 1, "from": start, "ports": delta})
        native_ring = traffic.TrafficHistory(self.profile)
        for step in range(1, 61):
            native_ring.update({"ts": START+step, "monotonic": 100+step, "ports": {
                "wan0": {"rx_bytes": step*125000, "tx_bytes": step*375000},
            }}, {})
            native_ring.store()
        result = self.rpc("Traffic", "wan0", "WAN", now=START+60)
        rows = result["lanes"][0]["rows"]
        self.assertEqual(result["step"], 1)
        self.assertEqual(result["live_from"], START+1)
        self.assertEqual(rows[0], [START-20, 60, .8, 1.6])
        self.assertEqual(rows[1:], [[at, 1, 1, 3] for at in range(START+2, START+61)])
        result = self.rpc("Traffic", "wan0", "WAN", since=START+59, now=START+60)
        self.assertEqual(result["lanes"][0]["rows"], rows)
        self.assertLessEqual(result["replace_from"], rows[0][0])

    def test_saved_rollup_respects_scopes_missing_directions_and_partial_counts(self):
        for when, base, data in ((START+60, START, ["6000000", None]),
                                 (START+120, START+60, ["12000000", None])):
            self.saved(when, port_delta_from=base, traffic_aggregate=["br-lan"], ports={
                "wan0": {"delta": {"rx_errors": 2, "tx_errors": 5}},
                "br-lan": {"delta": {"rx_errors": 3}},
                "lan1": {"delta": {"rx_errors": 100, "tx_errors": 200}},
            }, traffic_usage={"v": 1, "from": base, "ports": {"br-lan": data},
                              "wan": {"br-lan": ["3000000", None]}})
        archive = self.rpc("Traffic", "br-lan", "LAN", window=7*86400)
        self.assertEqual(archive["step"], 180)
        at, duration, rx, tx = archive["lanes"][0]["rows"][0]
        self.assertEqual((at, duration, tx), (START+120, 120, None))
        self.assertAlmostEqual(rx, .8)
        self.assertEqual(self.rpc("Errors", "wan0", window=7*86400)["lanes"][0]["rows"],
                         [[START+120, 120, 4, 10]])
        self.assertEqual(self.rpc("Errors", "@all", window=7*86400)["lanes"][0]["rows"],
                         [[START+120, 60, 5, None]])

    def test_saved_link_does_not_infer_down_or_extend_across_missing_samples(self):
        self.saved(START, ports={"wan0": {"up": False}, "br-lan": {"up": True, "mbps": 100}})
        self.saved(START+60, ports={"wan0": {"carrier": False}, "br-lan": {"carrier": True, "mbps": 100}})
        self.saved(START+120, ports={"wan0": {"carrier": None}, "br-lan": {"carrier": None}})
        self.saved(START+180, ports={"wan0": {"carrier": True}, "br-lan": {"carrier": True, "mbps": 100}})
        lanes = self.rpc("Link", "@all", now=START+180)["lanes"]
        self.assertEqual(lanes, [
            {"name": "wan0", "rows": [[START+60, 1, 0], [START+180, 1, -1]]},
            {"name": "br-lan", "rows": [[START+60, 61, 100], [START+180, 1, 100]]},
            {"name": "lan1", "rows": []},
        ])

    def test_history_cache_checks_day_identity_and_limits(self):
        when = START - 2 * 86400 + 60
        path = self.saved(when, ports={"wan0": {"carrier": True, "mbps": 100}})
        first = self.rpc("Link", "wan0", window=7*86400)
        self.assertEqual(first["lanes"][0]["rows"], [[when, 1, 100]])
        self.assertTrue(port_series.cache_path().exists())
        self.saved(when+60, ports={"wan0": {"carrier": False}})
        second = self.rpc("Link", "wan0", window=7*86400)
        self.assertEqual(second["lanes"][0]["rows"], [[when, 1, 100], [when+60, 1, 0]])
        path.unlink()
        self.assertEqual(self.rpc("Link", "wan0", window=7*86400)["lanes"][0]["rows"], [])
        self.saved(when, ports={"wan0": {"carrier": True, "mbps": 100}})
        with patch.object(port_series, "MAX_SCAN_BYTES", 0):
            self.assertTrue(self.rpc("Link", "wan0", window=7*86400)["limited"])

    def test_request_validation_and_large_port_ring_bound(self):
        for args in (("Bogus", "wan0"), ("Link", "../config"), ("Link", "not-monitored"),
                     ("Errors", "wan0", "LAN"), ("Traffic", "wan0", "WAN", 2592001)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                self.rpc(*args)
        names, slots = port_series.layout(dict(self.profile, monitored_interfaces=[f"port{i}" for i in range(128)]))
        self.assertLessEqual(len(names) * slots * port_series.RECORD.size, port_series.MAX_RING)
        self.assertGreater(slots*port_series.INTERVAL, 3600)


class TrafficConsistencyTests(unittest.TestCase):
    def test_measured_elapsed_time_preserves_decimal_byte_rate(self):
        origin = 2**55
        before = dict(rx_bytes=origin, tx_bytes=origin)
        for seconds in (0.75, 1.0, 1.25):
            delta = int(120_000_000 * seconds)
            after = dict(rx_bytes=origin+delta, tx_bytes=origin)
            values = traffic.port_rates(before, after, seconds, False, [0]*4, [delta, 0, delta, 0])
            self.assertEqual(values, [960, 0, 960, 0])
            self.assertEqual(port_series.scoped_rates(values, "WAN"), (960, 0))

    def test_changing_wan_never_reverses_old_per_port_rates(self):
        row = dict(ts=START, wan_interface="wan0", ports={"wan0": dict(rx_mbps=10, tx_mbps=20)})
        result = port_series.saved_traffic(row, dict(wan_interface="wan1"), "wan0", "Both", START-60)
        self.assertEqual(result, (None, ()))


if __name__ == "__main__":
    unittest.main()
