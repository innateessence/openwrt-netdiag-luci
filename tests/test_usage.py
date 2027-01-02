"""Exercise exact interval accounting through the native read API."""

from contextlib import redirect_stdout
from datetime import datetime, timezone
from io import StringIO
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from netdiag import controller, native, usage, worker

MIDNIGHT = 21200 * usage.DAY
UCODE = shutil.which("ucode")


class UsageTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.history = self.root / "data/history"
        self.history.mkdir(parents=True, mode=0o700)
        self.profile = dict(native.DEFAULTS, enabled=True,
                            monitored_interfaces=["wan0", "lan0"], wan_interface="wan0",
                            lan_uplink="lan0")
        for stub in (patch.object(native, "RUNTIME", self.root),
                     patch.object(native, "read_config", return_value=self.profile)):
            stub.start()
            self.addCleanup(stub.stop)

    def write(self, when, since=None, ports=None, *, wan=None, **extra):
        path = self.history / (datetime.fromtimestamp(when, timezone.utc).date().isoformat() + ".jsonl")
        row = {"wan_interface": "wan0", "ts": when, **extra}
        if row["wan_interface"] is None:
            del row["wan_interface"]
        if since is not None:
            row["traffic_usage"] = {"v": 1, "from": since, "ports": ports or {}}
            if wan is not None:
                row["traffic_usage"]["wan"] = wan
        elif ports is not None:
            row["ports"] = ports
        with path.open("a") as stream:
            stream.write(json.dumps(row) + "\n")
        return path

    def rpc(self, start, end, port=None, *, scope=None):
        result = StringIO()
        args = ["usage", str(start), str(end)]
        if scope is not None:
            args.append("@" + scope)
        if port is not None:
            args.append(port)
        with redirect_stdout(result):
            controller.dispatch(args)
        self.assertLess(len(result.getvalue()), 32_000)
        return json.loads(result.getvalue())

    def test_all_interfaces_exact_and_separate_with_partial_boundaries(self):
        start, end = MIDNIGHT-90, MIDNIGHT+100
        self.write(start+10, start-50, {"wan0": ["99", "99"]})
        self.write(MIDNIGHT-30, MIDNIGHT-90,
                   {"wan0": ["9007199254740999", "0"], "lan0": ["752", "230"]})
        self.write(MIDNIGHT+30, MIDNIGHT-30,
                   {"wan0": ["12", None], "lan0": ["60", "0"]})
        self.write(MIDNIGHT+90, MIDNIGHT+30,
                   {"wan0": ["3", "10"], "lan0": [None, "18"]})
        self.write(MIDNIGHT+150, MIDNIGHT+90,
                   {"wan0": ["99", "99"], "lan0": ["99", "99"]})
        result = self.rpc(start, end)
        self.assertEqual(result["ports"], [
            ["wan0", ["9007199254741014", 180, False], ["10", 120, False]],
            ["lan0", ["812", 120, False], ["248", 180, False]],
        ])
        self.assertEqual(result["flows"], [
            result["ports"][0], ["lan0", ["248", 180, False], ["812", 120, False]],
        ])
        self.assertNotIn("days", result)
        self.assertNotIn("daily_flows", result)
        breakdown = self.rpc(start, end, "wan0")
        self.assertEqual([x[0] for x in breakdown["days"]], [
            datetime.fromtimestamp(start, timezone.utc).date().isoformat(),
            datetime.fromtimestamp(end, timezone.utc).date().isoformat(), None])
        self.assertEqual(breakdown["days"][-1][1:], [["12", 60, False], [None, 0, False]])
        self.assertEqual(breakdown["daily_flows"], breakdown["days"])
        lan = self.rpc(start, end, "lan0")
        self.assertEqual(lan["daily_flows"], [[day, tx, rx] for day, rx, tx in lan["days"]])

    def test_flows_reject_overlap_even_when_the_port_direction_changes(self):
        t = MIDNIGHT
        self.write(t+30, t-30, {"wan0": ["12", None]})
        self.write(t+50, t+10, {"wan0": [None, "7"]}, wan_interface="lan0")
        result = self.rpc(t-30, t+50, "wan0")
        self.assertEqual(result["ports"], [["wan0", ["12", 60, False], ["7", 40, False]]])
        self.assertEqual(result["flows"], [["wan0", ["12", 60, True], [None, 0, False]]])
        self.assertEqual(result["daily_flows"], [
            [result["days"][0][0], [None, 0, False], [None, 0, False]],
            [None, ["12", 60, False], [None, 0, False]],
        ])

    def test_legacy_rates_resets_missing_and_overlapping_intervals(self):
        t = MIDNIGHT
        self.write(t+60, ports={"wan0": {"rx_mbps": 1.25}})
        self.write(t+120, t+60)  # A verified interval without a valid counter delta.
        self.write(t+180, t+120, {"wan0": ["0", "0"]})
        self.write(t+180, t+120, {"wan0": ["999", "999"]})  # Clock replay.
        self.write(t+190, t+150, {"wan0": ["999", "999"]})  # Overlap, not a second total.
        self.write(t+240, t+180, {"wan0": ["18446744073709551616", "15"]})
        self.write(t+300, t+240, {"wan0": ["5", "-8"]})
        result = self.rpc(t, t+300)
        self.assertTrue(result["legacy"])
        self.assertEqual(result["ports"][0],
                         ["wan0", ["5", 120, True], ["15", 120, True]])
        self.assertEqual(result["ports"][1], ["lan0", [None, 0, False], [None, 0, False]])

    def test_limits_date_files_validates_requests_and_can_read_retained_suffix(self):
        start, end = MIDNIGHT+10, MIDNIGHT+180
        self.write(MIDNIGHT-60, MIDNIGHT-120, {"wan0": ["2", "1"]})
        current = self.write(MIDNIGHT+90, MIDNIGHT+30, {"wan0": ["20", "10"]})
        self.write(MIDNIGHT+150, MIDNIGHT+90, {"wan0": ["10", "4"]})
        self.write(MIDNIGHT+usage.DAY+90, MIDNIGHT+usage.DAY+30, {"wan0": ["4", "2"]})
        with patch.object(usage, "_open", wraps=usage._open) as opened:
            self.assertEqual(self.rpc(start, end)["ports"][0][1], ["30", 120, False])
            opened.assert_called_once_with(current)
        with patch.object(usage, "MAX_SCAN_BYTES", current.stat().st_size - 1):
            partial = self.rpc(start, end)
            self.assertTrue(partial["limited"])
            self.assertEqual(partial["ports"][0][1], ["20", 60, False])
        for args in [("../../tmp", end, None), (start, end, "../wan0"), (start, end, "other"),
                     (end, start, None), (start, start+33*usage.DAY, None)]:
            with self.subTest(args=args), self.assertRaises(ValueError):
                self.rpc(*args)

    def test_disjoint_out_of_order_and_real_overlap(self):
        t = MIDNIGHT
        for begin, value in [(120, "100"), (0, "200"), (60, "0"), (30, "101")]:
            self.write(t + begin + 60, t + begin, {"wan0": [value, None]})
        result = self.rpc(t, t+180, "wan0")
        self.assertEqual(result["ports"][0][1], ["300", 180, True])
        self.assertEqual(result["days"][0][1][:2], ["300", 180])

    def test_archive_summary_exact_boundaries_and_invalidation(self):
        t = MIDNIGHT
        self.write(t + 10, t - 50, {"wan0": ["27", "8"]})
        self.write(t + 70, t + 10, {"wan0": ["45", "42"]})
        current = self.write(t + 190, t + 130, {"wan0": ["180", None]})
        expected = self.rpc(t - 50, t + 190, "wan0")
        usage.archives._build(current, t, t + 190, current.stat(), [900], self.profile, None, {})
        with patch.object(usage, "MAX_SCAN_BYTES", 0):
            self.assertEqual(self.rpc(t-50, t+190, "wan0"), expected)
        # A partial boundary must fall back to the underlying journal.
        self.assertEqual(self.rpc(t, t+180, "wan0")["ports"][0][1], ["45", 60, False])
        self.write(t + 250, t + 190, {"wan0": ["444", "9"]})
        self.assertEqual(self.rpc(t-50, t+250)["ports"][0][1], ["696", 240, False])
        usage.cache_file(t//usage.DAY).write_bytes(b"bad cache")
        self.assertEqual(self.rpc(t-50, t+250)["ports"][0][2], ["59", 180, False])

    def test_clock_replay_across_midnight_keeps_earlier_intervals(self):
        t = MIDNIGHT
        self.write(t - 100, t - 160, {"wan0": ["30", "20"]})
        older = self.write(t - 10, t - 70, {"wan0": ["60", "10"]})
        newer = self.write(t + 10, t - 50, {"wan0": ["11", "6"]})
        expected = self.rpc(t-160, t+10, "wan0")
        for day, path in [(t-usage.DAY, older), (t, newer)]:
            usage.archives._build(path, day, t + 10, path.stat(), [900], self.profile, None, {})
        self.assertEqual(expected["ports"][0][1], ["41", 120, True])
        self.assertEqual(self.rpc(t-160, t+10, "wan0"), expected)

    def test_large_retained_month_uses_day_totals_for_all_ports(self):
        ports = {f"p{i}": ["1234567890", "987654321"] for i in range(128)}
        self.profile["monitored_interfaces"] = list(ports)
        for day in range(30):
            t = MIDNIGHT + day * usage.DAY
            path = self.write(t+60, t, ports)
            usage.archives._build(path, t, t+60, path.stat(), [900], self.profile, None, {})
        with patch.object(usage, "MAX_SCAN_BYTES", 0):
            result = self.rpc(MIDNIGHT, MIDNIGHT+30*usage.DAY)
            daily = self.rpc(MIDNIGHT, MIDNIGHT+30*usage.DAY, "p85")
        self.assertFalse(result["limited"])
        self.assertEqual(len(result["ports"]), 128)
        self.assertEqual(len(daily["days"]), 30)
        self.assertEqual(daily["ports"][0][1], [str(1234567890*30), 1800, False])
        self.assertEqual(daily["flows"][0][1], [str(987654321*30), 1800, False])

    def test_scope_preserves_exact_splits_historical_roles_and_cache(self):
        t = MIDNIGHT
        large = 9_007_199_254_740_999
        self.write(t+30, t-30, {"wan0": [str(large), "20"], "lan0": [str(large), "10"]},
                   wan={"lan0": [str(large-1), None]})
        self.write(t+90, t+30, {"wan0": ["20", "30"], "lan0": ["80", "15"]},
                   wan_interface="lan0", wan={"wan0": ["8", "31"]})
        path = self.write(t+150, t+90, {"lan0": ["30", "16"]})
        query = lambda scope, port=None: self.rpc(t-30, t+150, port, scope=scope)
        self.assertEqual(query("Both"), self.rpc(t-30, t+150))
        wan, lan = query("WAN"), query("LAN")
        self.assertEqual(wan["ports"], [
            ["wan0", [str(large+8), 120, False], ["20", 60, False]],
            ["lan0", [str(large+79), 120, False], ["15", 60, False]],
        ])
        self.assertEqual(lan["ports"], [
            ["wan0", ["12", 120, False], ["0", 60, False]],
            ["lan0", ["1", 120, False], ["0", 60, False]],
        ])
        self.assertEqual(wan["flows"], [
            ["wan0", [str(large), 60, False], ["28", 120, False]],
            ["lan0", ["80", 60, False], [str(large+14), 120, False]],
        ])
        self.assertEqual(lan["flows"], [
            ["wan0", ["0", 60, False], ["12", 120, False]],
            ["lan0", ["0", 60, False], ["1", 120, False]],
        ])
        self.assertEqual(query("Both")["flows"], [
            ["wan0", [str(large+30), 120, False], ["40", 120, False]],
            ["lan0", ["106", 180, False], [str(large+45), 180, False]],
        ])
        scoped_daily = query("WAN", "lan0")
        self.assertEqual(scoped_daily["daily_flows"], [
            [scoped_daily["days"][0][0], ["80", 60, False], ["15", 60, False]],
            [None, [None, 0, False], [str(large-1), 60, False]],
        ])
        self.assertTrue(lan["split_limited"])
        self.assertTrue(wan["split_limited"])
        self.assertFalse(query("Both")["split_limited"])
        scopes_and_ports = [(scope, port) for scope in usage.SCOPES for port in (None, "lan0", "wan0")]
        expected = [query(scope, port) for scope, port in scopes_and_ports]
        # The preceding midnight span and the ordinary daily rows both hit the cache.
        usage.archives._build(path, t, t+150, path.stat(), [900], self.profile, None, {})
        with patch.object(usage, "MAX_SCAN_BYTES", 0):
            self.assertEqual([query(scope, port) for scope, port in scopes_and_ports], expected)
        with self.assertRaises(ValueError):
            query("other")

    def test_missing_wan_uses_query_profile_with_the_same_cached_and_raw_counters(self):
        t = MIDNIGHT
        self.write(t+60, t, {"wan0": ["40", "10"], "lan0": ["60", "20"]}, wan_interface=None,
                   wan={"wan0": ["25", "3"], "lan0": ["12", "19"]})
        path = self.write(t+120, t+60, {"lan0": ["70", "30"]}, wan_interface="lan0")
        expected = {scope: self.rpc(t, t+120, "lan0", scope=scope) for scope in usage.SCOPES}
        self.assertEqual(expected["Both"]["flows"], [["lan0", ["90", 120, False], ["90", 120, False]]])
        self.assertEqual(expected["WAN"]["flows"], [["lan0", ["89", 120, False], ["42", 120, False]]])
        self.assertEqual(expected["LAN"]["flows"], [["lan0", ["1", 120, False], ["48", 120, False]]])
        usage.archives._build(path, t, t+120, path.stat(), [900], self.profile, None, {})
        with patch.object(usage, "MAX_SCAN_BYTES", 0):
            self.assertEqual({scope: self.rpc(t, t+120, "lan0", scope=scope) for scope in usage.SCOPES}, expected)
            self.profile["wan_interface"] = "lan0"
            for scope in usage.SCOPES:
                result = self.rpc(t, t+120, "lan0", scope=scope)
                self.assertFalse(result["limited"])
                self.assertEqual(result["ports"], expected[scope]["ports"])
                self.assertEqual(result["flows"], result["ports"])
                self.assertEqual(result["daily_flows"], result["days"])

    def test_unsafe_links_are_never_followed(self):
        t = MIDNIGHT
        path = self.write(t+60, t, {"wan0": ["2", "1"]})
        target = path.with_suffix(".backup")
        path.rename(target)
        path.symlink_to(target)
        result = self.rpc(t, t+60)
        self.assertTrue(result["limited"])
        self.assertEqual(result["ports"][0][1][0], None)


@unittest.skipUnless(UCODE, "ucode is required to test collector counter resets")
class UsageCollectorTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.data, self.history, self.net = (self.root / name for name in ("data", "history", "net"))
        for item in (self.data, self.history, self.net):
            item.mkdir(mode=0o700)
        self.interface = self.net / "eth0"
        self.counters = self.interface / "statistics"
        self.counters.mkdir(parents=True)
        (self.interface / "carrier").write_text("1\n")
        (self.interface / "speed").write_text("1000\n")
        (self.interface / "duplex").write_text("full\n")
        self.profile = dict(native.DEFAULTS, enabled=True)
        (self.data / "profile.sha256").write_text(native.measurement_id(self.profile) + "\n")
        self.command = [UCODE]
        if module_dir := os.environ.get("UCODE_TEST_MODULE_DIR"):
            self.command.extend(["-L", module_dir])

    def collect(self, offset, up, rx, tx, *, boot="a", index=2, carrier=4, startup=False):
        (self.counters / "rx_bytes").write_text(str(rx))
        (self.counters / "tx_bytes").write_text(str(tx))
        (self.interface / "ifindex").write_text(str(index))
        (self.interface / "carrier_changes").write_text(str(carrier))
        flag = self.data / "startup"
        if startup:
            flag.touch()
        else:
            flag.unlink(missing_ok=True)
        source = native.templates(self.profile)["compute.uc"]
        source = source.replace("'/sys/class/net/'+label+'/'", json.dumps(str(self.net)+"/")+"+label+'/'")
        self.assertIn(str(self.net), source)
        source = source.replace("let now = time(),", f"let now = {MIDNIGHT+offset},")
        source = source.replace("text('/proc/sys/kernel/random/boot_id')", json.dumps(boot))
        source = source.replace("num(split(text('/proc/uptime'),' ')[0])", str(up))
        path = self.root / "compute.uc"
        path.write_text(source)
        result = subprocess.run([*self.command, str(path), str(self.data), str(self.history)], cwd=self.data,
                                capture_output=True, text=True, timeout=8)
        self.assertEqual(result.returncode, 0, result.stdout+result.stderr)
        return json.loads((self.data / "status.json").read_text())["sample"]["traffic_usage"]

    def test_actual_unsigned_deltas_boot_interface_and_clock_resets(self):
        high = 18446744073709551000
        self.assertEqual(self.collect(0, 100, high, 20)["ports"], {})
        self.assertEqual(self.collect(60, 160, high+15, 45),
                         {"v": 1, "from": MIDNIGHT, "ports": {"eth0": ["15", "25"]},
                          "wan": {"eth0": ["15", "25"]}})
        self.assertEqual(self.collect(120, 220, 5, 88)["ports"], {})  # Any reset drops the interval.
        self.assertEqual(self.collect(180, 280, 8, "", index=2)["ports"], {"eth0": ["3", None]})
        self.assertEqual(self.collect(240, 340, 9, 90, index=3)["ports"], {})  # Recreated device.
        self.assertEqual(self.collect(300, 10, 10, 99, boot="b", index=3)["ports"], {})
        self.assertEqual(self.collect(360, 30, 13, 100, boot="b", index=3)["ports"], {})  # Wall step.
        self.assertEqual(self.collect(420, 90, 16, 111, boot="b", index=3)["ports"],
                         {"eth0": ["3", "11"]})

    def test_startup_previews_preserve_the_last_scheduled_endpoint(self):
        self.collect(0, 100, 20, 40)
        self.collect(60, 160, 30, 60)
        self.assertEqual(self.collect(70, 170, 38, 70, startup=True)["ports"], {})
        self.assertEqual(self.collect(90, 190, 40, 79, startup=True)["ports"], {})
        state = json.loads((self.data / "state.json").read_text())
        self.assertEqual(state["ts"], MIDNIGHT+90)
        self.assertEqual(state["traffic_baseline"]["ts"], MIDNIGHT+60)
        self.assertEqual(state["traffic_baseline"]["boot"], "a")
        self.assertEqual(self.collect(120, 220, 55, 95),
                         {"v": 1, "from": MIDNIGHT+60, "ports": {"eth0": ["25", "35"]},
                          "wan": {"eth0": ["25", "35"]}})
        self.collect(180, 280, 65, 115)
        result = usage.summarize(self.history, ["eth0"], MIDNIGHT, MIDNIGHT+180)
        self.assertEqual(result["ports"], [["eth0", ["45", 180, False], ["75", 180, False]]])

    def test_preview_is_only_a_new_endpoint_after_boot_or_profile_change(self):
        self.collect(0, 100, 20, 40)
        self.collect(40, 20, 300, 410, boot="b", startup=True)
        self.assertEqual(self.collect(100, 80, 320, 440, boot="b"),
                         {"v": 1, "from": MIDNIGHT+40, "ports": {"eth0": ["20", "30"]},
                          "wan": {"eth0": ["20", "30"]}})
        self.profile["wan_expected_mbps"] = 2500
        with patch.object(native, "RUNTIME", self.root):
            worker.prepare_state(self.profile, self.data)
        self.collect(140, 120, 410, 500, boot="b", startup=True)
        self.assertEqual(self.collect(200, 180, 420, 510, boot="b"),
                         {"v": 1, "from": MIDNIGHT+140, "ports": {"eth0": ["10", "10"]},
                          "wan": {"eth0": ["10", "10"]}})

    def test_preview_detects_a_reset_past_the_previous_scheduled_value(self):
        self.collect(0, 100, 20, 40)
        self.collect(40, 140, 300, 400, startup=True)
        self.assertEqual(self.collect(100, 200, 100, 120)["ports"], {})
        self.assertEqual(self.collect(160, 260, 125, 160)["ports"], {"eth0": ["25", "40"]})

    def test_preview_does_not_extend_the_age_limit_of_the_scheduled_endpoint(self):
        self.collect(0, 100, 20, 40)
        self.collect(100, 200, 30, 60, startup=True)
        self.assertEqual(self.collect(160, 260, 40, 75)["ports"], {})
        self.assertEqual(self.collect(220, 320, 50, 85)["ports"], {"eth0": ["10", "10"]})
