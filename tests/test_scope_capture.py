"""Passive WAN-split capture through the real minute journal writer."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from netdiag import native, traffic

START = 1_800_000_000
UCODE = shutil.which("ucode")


def tick(history, elapsed, split, *, wall_offset=0, clock_offset=0, device=(1000, 2000)):
    sample = {
        "ts": START + elapsed + wall_offset,
        "monotonic": 100 + elapsed + clock_offset,
        "ports": {
            name: {"rx_bytes": str(device[0]), "tx_bytes": str(device[1])}
            for name in ("wan0", "lan0")
        },
    }
    history.update(sample, {"lan0": split} if split is not None else {})
    return sample


def tokens(sample):
    return [row[0] for row in sample["accounting"]["ports"]["lan0"]]


PROFILE = dict(native.DEFAULTS, enabled=True, monitored_interfaces=["wan0", "lan0"],
               wan_interface="wan0", lan_uplink="lan0")


class TopologyTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        network = patch.object(native, "NETWORK", self.root)
        self.addCleanup(network.stop)
        network.start()

    def device(self, name, *, lowers=(), members=()):
        path = self.root / name
        path.mkdir()
        for lower in lowers:
            (path / ("lower_" + lower)).symlink_to(self.root / lower)
        if members:
            (path / "brif").mkdir()
            for member in members:
                (path / "brif" / member).symlink_to(self.root / member)
        return path

    def test_unreadable_topology_is_distinct_from_no_lan_ports(self):
        profile = dict(PROFILE, monitored_interfaces=["wan0"])
        self.assertIsNone(traffic.aggregate_ports(profile))
        self.device("wan0")
        self.assertEqual(traffic.aggregate_ports(profile), [])
        with patch.object(native, "NETWORK", self.root / "gone"):
            self.assertIsNone(traffic.aggregate_ports(profile))

    def test_bridge_members_and_transitive_vlan_parents_are_counted_once(self):
        self.device("wan0")
        self.device("lan0")
        self.device("lan1")
        self.device("lan0.10", lowers=("lan0",))
        self.device("lan0.20", lowers=("lan0.10",))
        self.device("br-lan", members=("lan0.20", "lan1"))
        self.device("br-other", members=("unused",))
        self.device("unused")
        self.device("lo")
        ports = ["lo", "br-lan", "lan1", "lan0.20", "lan0", "br-other", "wan0", "missing"]
        self.assertEqual(traffic.aggregate_ports(dict(PROFILE, monitored_interfaces=ports)),
                         ["lan1", "lan0", "br-other"])

    def test_wan_layers_are_excluded_but_dsa_switch_ports_are_independent(self):
        self.device("eth0")
        self.device("wan0", lowers=("eth0",))
        self.device("eth0.10", lowers=("eth0",))
        self.device("wan0.20", lowers=("wan0",))
        self.device("lan0")
        ports = ["eth0", "eth0.10", "wan0.20", "lan0", "wan0"]
        self.assertEqual(traffic.aggregate_ports(dict(PROFILE, monitored_interfaces=ports)), ["lan0"])

        (self.root / "eth0" / "dsa").mkdir()
        (self.root / "wan0" / "phys_switch_id").write_text("abcd")
        (self.root / "lan0" / "phys_switch_id").write_text("abcd")
        (self.root / "lan0" / "lower_eth0").symlink_to(self.root / "eth0")
        self.assertEqual(traffic.aggregate_ports(dict(PROFILE, monitored_interfaces=ports)), ["lan0"])

    def test_snapshot_refreshes_membership_without_changing_port_counters(self):
        self.device("wan0")
        self.device("lan0")
        self.device("br-lan", members=("lan0",))
        profile = dict(PROFILE, monitored_interfaces=["wan0", "lan0", "br-lan"])
        history = traffic.TrafficHistory(profile)
        first = tick(history, 0, (100, 40, 200, 100))
        self.assertEqual(first["accounting"]["aggregate"], ["lan0"])
        (self.root / "br-lan" / "brif" / "lan0").unlink()
        earlier = tick(history, 29, (120, 80, 300, 200))
        self.assertEqual(earlier["accounting"]["aggregate"], ["lan0"])
        updated = tick(history, 30, (130, 90, 320, 220))
        self.assertEqual(updated["accounting"]["aggregate"], ["lan0", "br-lan"])
        self.assertEqual(updated["ports"]["lan0"]["rates"], [0, 0, 0, 0])


class AccountingContinuityTests(unittest.TestCase):
    def test_directional_reset_gap_clock_and_restart_change_tokens(self):
        history = traffic.TrafficHistory(PROFILE)
        first = tick(history, 0, (100, 40, 200, 100))
        later = tick(history, 1, (110, 45, 220, 120))
        self.assertEqual(tokens(first), tokens(later))

        reset = tick(history, 2, (1, 50, 5, 140))
        self.assertNotEqual(tokens(reset)[0], tokens(later)[0])
        self.assertEqual(tokens(reset)[1], tokens(later)[1])

        self.assertEqual(tick(history, 3, None)["accounting"]["ports"], {})
        rebuilt = tick(history, 4, (500, 600, 700, 800))
        self.assertNotEqual(tokens(rebuilt)[1], tokens(reset)[1])
        gap = tick(history, 7, (600, 700, 800, 900))
        self.assertNotEqual(tokens(gap)[1], tokens(rebuilt)[1])
        adjusted = tick(history, 8, (650, 750, 900, 1000), wall_offset=1)
        self.assertNotEqual(tokens(adjusted)[1], tokens(gap)[1])
        restarted = tick(traffic.TrafficHistory(PROFILE), 9, (660, 760, 920, 1020))
        self.assertNotEqual(tokens(adjusted)[1], tokens(restarted)[1])


@unittest.skipUnless(UCODE, "ucode is required to verify the minute collector")
class ScopeCollectorTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.data = self.root / "data"
        self.history = self.root / "history"
        self.net = self.root / "net"
        self.data.mkdir()
        self.history.mkdir()
        for index, port in enumerate(PROFILE["monitored_interfaces"], start=2):
            interface = self.net / port
            (interface / "statistics").mkdir(parents=True)
            for name, value in {"carrier": "1", "speed": "1000", "duplex": "full",
                                "ifindex": str(index), "carrier_changes": "1"}.items():
                (interface / name).write_text(value)
        (self.data / "profile.sha256").write_text(native.measurement_id(PROFILE))
        self.reading = self.root / "traffic.json"
        self.command = [UCODE]
        if module_dir := os.environ.get("UCODE_TEST_MODULE_DIR"):
            self.command.extend(["-L", module_dir])
        self.source = native.templates(PROFILE)["compute.uc"].replace(
            "'/sys/class/net/'+label+'/'", json.dumps(str(self.net) + "/") + "+label+'/'")
        self.history_source = traffic.TrafficHistory(PROFILE)

    def read(self, elapsed, device, *, startup=False, uptime=None):
        for port, (rx, tx) in device.items():
            stats = self.net / port / "statistics"
            (stats / "rx_bytes").write_text(str(rx))
            (stats / "tx_bytes").write_text(str(tx))
        flag = self.data / "startup"
        if startup:
            flag.touch()
        else:
            flag.unlink(missing_ok=True)
        source = self.source.replace("let now = time(),", f"let now = {START + elapsed},")
        source = source.replace("let monotonic=clock(true);", f"let monotonic=[{100 + elapsed},250000000];")
        source = source.replace("num(split(text('/proc/uptime'),' ')[0])",
                                str(100 + elapsed if uptime is None else uptime))
        path = self.root / "compute.uc"
        path.write_text(source)
        result = subprocess.run([*self.command, str(path), str(self.data), str(self.history)],
                                cwd=self.data, capture_output=True, text=True, timeout=8)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        report = json.loads((self.data / "status.json").read_text())
        self.sample = report["sample"]
        return self.sample["traffic_usage"]

    def put(self, second, *, wan, all_bytes, profile=None, wall_offset=0, clock_offset=0, aggregate=None):
        data = {
            "ts": START + second + wall_offset,
            "monotonic": 100 + second + clock_offset,
            "accounting": {
                "profile": native.measurement_id(PROFILE) if profile is None else profile,
                "ports": {"lan0": [["1" * 32, str(wan[i]), str(all_bytes[i])] for i in range(2)]},
            },
        }
        if aggregate is not None:
            data["accounting"]["aggregate"] = aggregate
        self.reading.write_text(json.dumps(data))

    def test_journal_preserves_exact_totals_and_scales_large_unsigned_deltas(self):
        large = 2**64 - 15
        self.put(0, wan=(4, 4), all_bytes=(5, 5))
        self.read(0, {"wan0": (1000, 4000), "lan0": (1, 10)})
        self.put(60, wan=(large - 4, 10), all_bytes=(large, 14))
        row = self.read(60, {"wan0": (1015, 4000), "lan0": (large, 111)})
        self.assertEqual(row, {
            "v": 1, "from": START,
            "ports": {"wan0": ["15", "0"], "lan0": [str(large - 1), "101"]},
            "wan": {"wan0": ["15", "0"],
                    "lan0": [str((large - 1) * (large - 8) // (large - 5)), "67"]},
        })
        journal = next(self.history.glob("*.jsonl"))
        self.assertEqual(json.loads(journal.read_text().splitlines()[-1])["traffic_usage"], row)

    def test_journal_accepts_only_valid_fresh_topology(self):
        counters = {"wan0": (20, 30), "lan0": (40, 50)}
        for index, (aggregate, age, accepted) in enumerate((
                (["lan0"], 0, True), ([], 0, True), (["wan0"], 0, False),
                (["lan0", "lan0"], 0, False), (["missing"], 0, False),
                (["lo"], 0, False), (["lan0"], 5, False))):
            with self.subTest(aggregate=aggregate, age=age):
                elapsed = index * 60
                self.put(elapsed - age, wan=(100, 100), all_bytes=(200, 200), aggregate=aggregate)
                self.read(elapsed, counters)
                if accepted:
                    self.assertEqual(self.sample["traffic_aggregate"], aggregate)
                else:
                    self.assertNotIn("traffic_aggregate", self.sample)

    def test_preview_keeps_prior_split_and_restart_rejects_it(self):
        def publish(second):
            sample = tick(self.history_source, second, (second * 5, second * 2, second * 10, second * 8))
            self.reading.write_text(json.dumps(sample))

        publish(0)
        self.read(0, {"wan0": (20, 30), "lan0": (40, 50)})
        for second in range(1, 61):
            publish(second)
            if second == 40:
                self.assertEqual(self.read(40, {"wan0": (50, 80), "lan0": (80, 90)},
                                           startup=True)["wan"], {})
        self.assertEqual(self.read(60, {"wan0": (80, 120), "lan0": (140, 250)})["wan"],
                         {"wan0": ["60", "90"], "lan0": ["50", "50"]})
        self.history_source = traffic.TrafficHistory(PROFILE)
        publish(119)
        row = self.read(120, {"wan0": (80, 121), "lan0": (150, 250)})
        self.assertEqual(row["wan"], {"wan0": ["0", "1"], "lan0": [None, "0"]})

    def test_rejects_stale_wrong_profile_malformed_and_clock_mismatch(self):
        for invalid in ("stale", "profile", "malformed", "missing", "clock", "no_accounting_bytes"):
            with self.subTest(invalid=invalid):
                (self.data / "state.json").unlink(missing_ok=True)
                self.put(0, wan=(100, 100), all_bytes=(200, 200))
                self.read(0, {"wan0": (20, 30), "lan0": (40, 50)})
                self.put(
                    50 if invalid == "stale" else 60,
                    wan=(100, 100) if invalid == "no_accounting_bytes" else (500, 500),
                    all_bytes=(200, 200) if invalid == "no_accounting_bytes" else (1000, 1000),
                    profile="f" * 64 if invalid == "profile" else None,
                    clock_offset=-10 if invalid == "clock" else 0,
                )
                if invalid == "malformed":
                    self.reading.write_text("{partial JSON")
                if invalid == "missing":
                    self.reading.unlink()
                row = self.read(60, {"wan0": (80, 120), "lan0": (140, 50)})
                self.assertEqual(row["ports"]["lan0"], ["100", "0"])
                self.assertEqual(row["wan"], {"wan0": ["60", "90"], "lan0": [None, "0"]})
