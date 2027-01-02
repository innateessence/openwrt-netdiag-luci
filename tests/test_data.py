"""Exercise rendered collector and chart sources with a real ucode runtime."""

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

from netdiag import native
from netdiag.assets import collector_sources


ROOT = Path(__file__).resolve().parents[1]
UCODE = shutil.which("ucode")
NOW = 1798876800  # 2027-01-01 16:00:00 UTC
RAM_LIMIT = 8 * 1024 * 1024


def dated_file(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).date().isoformat() + ".jsonl"


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise AssertionError(f"Expected one fixture hook for {old!r}")
    return source.replace(old, new, 1)


@unittest.skipUnless(UCODE, "ucode is required for collector and chart tests")
class DataTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.command = [UCODE]
        module_dir = os.environ.get("UCODE_TEST_MODULE_DIR")
        if module_dir:
            cls.command += ["-L", module_dir]
        cls.chart_uid = os.geteuid()
        if cls.chart_uid and shutil.which("unshare"):
            test = subprocess.run(["unshare", "-Ur", "true"], capture_output=True)
            if test.returncode == 0:
                cls.command = ["unshare", "-Ur", *cls.command]
                cls.chart_uid = 0

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.data = self.root / "live"
        self.history = self.root / "history"
        self.probes = self.root / "probes"
        self.charts = self.root / "charts"
        for path in (self.data, self.history, self.probes, self.charts):
            path.mkdir(mode=0o700)
        self.day = self.history / dated_file(NOW)
        self.state_path = self.data / "state.json"
        self.config = json.loads((ROOT / "config.example.json").read_text())
        self.config["min_free_mib"] = 512
        self.config["speedtest_enabled"] = True
        self.now = NOW

    def execute(self, script, source, args, **env):
        path = self.root / script
        path.write_text(source)
        result = subprocess.run(
            [*self.command, str(path), *map(str, args)], cwd=self.data,
            env={**os.environ, "TZ": "EST5", **env}, capture_output=True,
            text=True, timeout=15,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def collect(self, *, disk=False, stats=None, mem=(128, 112), history=None, profile=None, wan_up=False,
                alert_context=None, wan_rate=None, **env):
        sources = (native.templates(profile) if profile else
                   collector_sources(self.config, disk_alert=disk, history_days=30 if disk else 2))
        source = sources["compute.uc"]
        source = replace_once(source, "let now = time(),", f"let now = {self.now},")
        if wan_up:
            source = replace_once(source, "up=value(base+'carrier')", "up=1")
            source = replace_once(source, "text(base+'duplex')", "'full'")
            (self.probes / "r4").write_text("default dev eth0\n")
        source = replace_once(source, "fs.statvfs(persistent ? history : '/root')", json.dumps(stats))
        meminfo = f"MemTotal: {mem[0] * 1024} kB\nMemAvailable: {mem[1] * 1024} kB"
        source = replace_once(source, "let meminfo=text('/proc/meminfo');",
                              f"let meminfo={json.dumps(meminfo)};")
        if wan_rate is not None:
            source = replace_once(source, "let wan=ports['eth0'];", f"let wan={{...ports['eth0'],tx_mbps:{wan_rate}}};")
        arguments = [self.probes, history or self.history]
        if alert_context is not None:
            rules = self.root / "alert-rules.json"
            rules.write_text(json.dumps(alert_context))
            arguments.extend(["0", self.probes, rules])
        self.execute("compute.uc", source, arguments, **env)
        report = json.loads((self.data / "status.json").read_text())
        self.assertEqual(report["ts"], self.now)
        self.now += 60
        return report

    def rollup(self, history=None, profile=None, through=None):
        source = (native.templates(profile) if profile else collector_sources(self.config))["rollup.uc"]
        source = replace_once(source, "const now=time();", f"const now={self.now};")
        if self.chart_uid:
            # Test private fixture directories when the host disables user namespaces.
            source = replace_once(source, "root.uid==0", f"root.uid=={self.chart_uid}")
        args = [history or self.history, self.charts]
        spans = ["day", "week", "month"]
        if profile:
            args.append(json.dumps(profile))
            if through is not None:
                args.append(through)
            spans.append("hour")
        self.execute("rollup.uc", source, args)
        return {name: json.loads((self.charts / f"{name}.json").read_text())
                for name in spans}

    def row(self, timestamp, latency=1):
        return {"ts": timestamp, "probes": {"cf": {"received": 5, "avg_ms": latency},
                                             "google": {"received": 5}}, "system": {}}

    def history_row(self, timestamp, *, history=None, latency=1, newline=True):
        path = (history or self.history) / dated_file(timestamp)
        with path.open("a") as file:
            file.write(json.dumps(self.row(timestamp, latency)))
            if newline:
                file.write("\n")
        return path

    def sample_count(self, charts, span="week"):
        return sum(row[1] for row in charts[span]["rows"])

    def test_state_recovers_and_keeps_valid_journal(self):
        first = self.collect()
        self.assertIsNone(first["state_recovered_at"])
        event = dict(seq=8, ts=NOW, key="loss", action="open", message="Loss", since=NOW)
        self.state_path.write_text(json.dumps({"events": [event], "seq": 8}))
        reset = self.collect()
        self.assertEqual(reset["events"], [event])
        self.assertIsNone(reset["state_recovered_at"])

        bad = '{ "events":'
        self.state_path.write_text(bad)
        recovered = self.collect()
        self.assertEqual(recovered["events"], [event])
        self.assertEqual(recovered["state_recovered_at"], NOW + 120)
        self.assertEqual((self.data / "state.json.invalid").read_text(), bad)
        self.assertEqual(self.collect()["state_recovered_at"], NOW + 120)

        broken = json.loads(self.state_path.read_text())
        broken["streaks"] = {"loss": "invalid"}
        self.state_path.write_text(json.dumps(broken))
        self.assertEqual(self.collect()["events"], broken["events"])
        self.assertEqual(json.loads((self.data / "state.json.invalid").read_text())["streaks"], {"loss": "invalid"})

    def test_state_symlink_is_quarantined_without_following_it(self):
        target = self.root / "outside-state"
        target.write_text("untouched")
        self.state_path.symlink_to(target)
        self.assertEqual(self.collect()["state_recovered_at"], NOW)
        self.assertFalse(self.state_path.is_symlink())
        self.assertTrue((self.data / "state.json.invalid").is_symlink())
        self.assertEqual(target.read_text(), "untouched")

    def test_index_validation_and_rebuild(self):
        self.history_row(NOW)
        index = self.charts / "index.json"
        initial = self.rollup()
        self.assertEqual(self.sample_count(initial), 1)
        self.assertIsNone(initial["week"]["index_recovered_at"])
        old = dict(json.loads(index.read_text()), version=2, files={}, skipped=0)
        index.write_text(json.dumps(old))
        migrated = self.rollup()
        self.assertEqual(self.sample_count(migrated), 1)
        self.assertIsNone(migrated["week"]["index_recovered_at"])
        self.assertEqual(json.loads(index.read_text())["version"], 3)
        for corrupt in ("{", json.dumps({"version": 1, "at": NOW})):
            with self.subTest(corrupt=corrupt):
                index.write_text(corrupt)
                charts = self.rollup()
                self.assertEqual(self.sample_count(charts), 1)
                self.assertEqual(charts["week"]["index_recovered_at"], NOW)
                self.assertEqual((self.charts / "index.json.invalid").read_text(), corrupt)
        bad = json.loads(index.read_text())
        next(iter(bad["series"]["week"].values()))["counts"] = {"0": 1}
        index.write_text(json.dumps(bad))
        self.assertEqual(self.sample_count(self.rollup()), 1)

    def test_installer_accepts_the_current_chart_format(self):
        self.now = int(time.time())
        self.history_row(self.now)
        self.rollup()
        check = ROOT / "netdiag/resources/installer/check-charts.uc"
        self.execute("check-charts.uc", check.read_text(), [self.charts])

    def test_cache_tracks_deleted_restored_replaced_and_switched_data(self):
        yesterday = self.history_row(NOW - 86400)
        self.history_row(NOW)
        self.assertEqual(self.sample_count(self.rollup()), 2)
        yesterday_data = yesterday.read_text()
        yesterday.unlink()
        self.assertEqual(self.sample_count(self.rollup()), 1)
        yesterday.write_text(yesterday_data)
        self.assertEqual(self.sample_count(self.rollup()), 2)
        yesterday.write_text(yesterday_data.replace('"avg_ms": 1', '"avg_ms": 9'))
        st = yesterday.stat()
        os.utime(yesterday, (st.st_atime, st.st_mtime + 2))
        rows = self.rollup()["week"]["rows"]
        self.assertEqual([row[4] for row in rows], [9, 1])
        replacement = self.root / "replacement"
        replacement.write_text(yesterday_data.replace('"avg_ms": 1', '"avg_ms": 7'))
        replacement.replace(yesterday)
        self.assertEqual([row[4] for row in self.rollup()["week"]["rows"]], [7, 1])
        self.history_row(NOW)
        self.assertEqual(self.sample_count(self.rollup()), 3)

        fresh_source = self.root / "other-history"
        fresh_source.mkdir()
        self.history_row(NOW, history=fresh_source, latency=42)
        other = self.rollup(fresh_source)
        self.assertEqual(self.sample_count(other), 1)
        self.assertEqual(other["week"]["rows"][0][4], 42)
        self.config["wan_expected_mbps"] = 100
        self.assertEqual(self.sample_count(self.rollup(fresh_source)), 1)
        index = json.loads((self.charts / "index.json").read_text())
        self.assertEqual(index["source"]["path"], str(fresh_source))
        unavailable = self.rollup(self.root / "missing")
        self.assertEqual(self.sample_count(unavailable), 0)
        self.assertFalse(unavailable["week"]["history_available"])

    def test_in_place_rewrite_and_append_rebuilds_only_that_dates_buckets(self):
        self.history_row(NOW - 86400, latency=42)
        line = json.dumps(self.row(NOW)) + "\n"
        self.day.write_text(line * 100)
        initial = self.rollup()
        inode = self.day.stat().st_ino
        with self.day.open("r+") as file:
            offset = 20 * len(line) + line.index('"avg_ms": 1') + len('"avg_ms": ')
            file.seek(offset)
            file.write("9")
        self.history_row(NOW)
        self.assertEqual(self.day.stat().st_ino, inode)

        charts = self.rollup()
        for span in ("day", "week", "month"):
            with self.subTest(span=span):
                self.assertEqual(charts[span]["rows"][:-1], initial[span]["rows"][:-1])
                latest = charts[span]["rows"][-1]
                self.assertEqual(latest[1], 101)
                self.assertAlmostEqual(latest[4], 1.08)

    def test_clock_rollback_defers_and_recovers_future_rows_in_unchanged_history(self):
        # Keep the fixture date ahead of real filesystem timestamp granularity so
        # a cache with no pending revisit would reuse this unchanged file.
        now = (max(NOW, int(time.time())) // 86400 + 1) * 86400
        first, second = now + 300, now + 600
        self.history_row(second)
        self.history_row(first)
        self.history_row(now)
        self.now = second
        self.assertEqual(self.sample_count(self.rollup()), 3)

        self.now = now
        charts = self.rollup()
        self.assertEqual(self.sample_count(charts), 1)
        self.assertEqual(charts["week"]["skipped"], 0)
        self.now = first - 1
        self.assertEqual(self.sample_count(self.rollup()), 1)
        self.now = first
        self.assertEqual(self.sample_count(self.rollup()), 2)
        self.now = second
        self.assertEqual(self.sample_count(self.rollup()), 3)
        self.assertEqual(self.sample_count(self.rollup()), 3)

    def test_partial_history_does_not_consume_valid_rows(self):
        self.history_row(NOW, newline=True)
        with self.day.open("a") as file:
            file.write('{"ts":')
        self.assertEqual(self.sample_count(self.rollup()), 1)
        self.assertEqual(self.collect()["history"]["status"], "recording")
        charts = self.rollup()
        self.assertEqual(self.sample_count(charts), 2)
        self.assertEqual(charts["week"]["skipped"], 1)
        self.history_row(NOW, newline=False)
        self.assertEqual(self.sample_count(self.rollup()), 2)
        self.collect()
        charts = self.rollup()
        self.assertEqual(self.sample_count(charts), 4)
        self.assertEqual(charts["week"]["skipped"], 1)

    def test_disk_floor_suspend_resume_and_live_report(self):
        block = 4096
        floor = 512 * 1024 * 1024 // block
        stats = {"bavail": floor, "frsize": block, "freesize": (floor + 10000) * block}
        first = self.collect(disk=True, stats=stats)
        self.assertEqual(first["history"], {"mode": "disk", "status": "disk_floor"})
        self.assertFalse(self.day.exists())
        self.assertEqual(first["sample"]["system"]["disk_free_mib"], 512)
        stats["bavail"] += 1000
        self.assertEqual(self.collect(disk=True, stats=stats)["history"]["status"], "recording")
        before = self.day.read_bytes()
        stats["bavail"] = floor - 1
        self.assertEqual(self.collect(disk=True, stats=stats)["history"]["status"], "disk_floor")
        self.assertEqual(self.day.read_bytes(), before)
        self.assertEqual(self.collect(disk=True)["history"]["status"], "capacity_unknown")
        self.assertEqual(self.collect(history=self.root / "missing")["history"]["status"], "write_failed")

    def test_ram_history_keeps_recent_rows_and_respects_cap(self):
        yesterday = self.history_row(NOW - 86400)
        expired = self.history_row(NOW - 2 * 86400)
        row = dict(self.row(NOW), padding="x" * 8100)
        data = json.dumps(row) + "\n"
        self.day.write_text(data * (RAM_LIMIT // len(data) + 1))
        self.assertEqual(self.collect()["history"]["status"], "recording")
        self.assertFalse(expired.exists())
        self.assertFalse(yesterday.exists())
        self.assertLessEqual(self.day.stat().st_size, RAM_LIMIT)
        lines = self.day.read_text().splitlines()
        self.assertEqual(json.loads(lines[0]), row)
        self.assertEqual(json.loads(lines[-1])["ts"], NOW)
        self.assertEqual(self.sample_count(self.rollup()), len(lines))

    def test_relative_memory_threshold_and_override(self):
        for _ in range(5):
            healthy = self.collect(mem=(128, 112))
        self.assertNotIn("memory", healthy["active"])
        self.assertEqual(healthy["sample"]["system"]["ram_warning_mib"], 13)
        for _ in range(5):
            pressured = self.collect(mem=(128, 12))
        self.assertIn("memory", pressured["active"])
        for _ in range(2):
            healthy = self.collect(mem=(256, 28))
        self.assertNotIn("memory", healthy["active"])
        self.assertEqual(healthy["sample"]["system"]["ram_warning_mib"], 26)
        large = self.collect(mem=(8192, 239))
        self.assertEqual(large["sample"]["system"]["ram_warning_mib"], 256)
        override = self.collect(mem=(128, 31), NETDIAG_MIN_RAM_MIB="32")
        self.assertEqual(override["sample"]["system"]["ram_warning_mib"], 32)

    def test_speedtest_uses_local_measurement_time_and_rejects_future_rows(self):
        def result(epoch, down=120):
            local = datetime.fromtimestamp(epoch, timezone(timedelta(hours=-5)))
            return local.strftime("%Y-%m-%d %H:%M:%S") + f",ignored,5,2,0,{down},30,ignored\n"

        csv_path = self.probes / "csv"
        old = NOW - 365 * 86400
        csv_path.write_text(result(old))
        first = self.collect()
        self.assertIn("speedtest", first["sample"])
        self.assertEqual(json.loads(self.state_path.read_text())["lastSuccess"], old)
        duplicate = self.collect()
        self.assertIn("speedtest", duplicate["active"])
        self.assertNotIn("speedtest", duplicate["sample"])
        self.state_path.write_text(json.dumps({"events": duplicate["events"], "seq": duplicate["seq"]}))
        self.collect()
        self.assertIn("speedtest", self.collect()["active"])

        fresh = self.now - 30
        csv_path.write_text(result(old) + result(fresh) + result(self.now + 3600, 250)
                            + "2027-02-30 12:00:00,ignored,5,2,0,250,30,ignored\n")
        record = self.collect()["latest_speedtest"]
        self.assertEqual(record["download_mbps"], 120)
        self.assertEqual(json.loads(self.state_path.read_text())["lastSuccess"], fresh)
        self.assertNotIn("speedtest", self.collect()["active"])

    def test_three_dns_targets_and_failure_threshold(self):
        targets = {"openwrt": "openwrt.org", "google_dns": "google.com", "cloudflare": "cloudflare.com"}
        script = collector_sources(self.config)["collect.sh"]
        checks = [line.split()[1:4] for line in script.splitlines() if line.lstrip().startswith("dns ")]
        self.assertEqual(checks, [[key, name, "A"] for key, name in targets.items()] +
                         [[key + "6", name, "AAAA"] for key, name in targets.items()])
        self.assertIn("https://www.gstatic.com/generate_204", script)
        (self.probes / "cf").write_text("5 packets transmitted, 5 packets received\n")
        for index, (probe, domain) in enumerate(targets.items(), start=1):
            (self.probes / probe).write_text(f"0 10.00 10.0{index}")
            (self.probes / (probe + ".txt")).write_text(f"Name: {domain}\nAddress: 192.0.2.{index}\n")
        first = self.collect()
        self.assertEqual({key: value["elapsed_ms"] for key, value in first["sample"]["dns"].items()},
                         {"openwrt": 10, "google": 20, "cloudflare": 30})
        self.assertEqual(self.rollup()["day"]["rows"][-1][13:16], [10, 20, 30])
        (self.probes / "openwrt").write_text("1 10 11")
        (self.probes / "google_dns").write_text("1 10 11")
        for _ in range(4):
            partial = self.collect()
            self.assertNotIn("dns", partial["active"])
        (self.probes / "cloudflare").write_text("1 10 11")
        for _ in range(3):
            failed = self.collect()
        self.assertIn("dns", failed["active"])
        self.assertEqual(sum(row[3] for row in self.rollup()["day"]["rows"]), 3)
        (self.probes / "openwrt").write_text("0 10 10.25")
        self.collect()
        self.assertNotIn("dns", self.collect()["active"])

    def test_older_dns_data_keeps_only_matching_domains(self):
        row = self.row(NOW)
        row.update(ports={"eth0": {"rx_mbps": 0.000032, "tx_mbps": 8}}, wan_interface="eth0",
                   dns={"previous": {"ok": True, "elapsed_ms": 50}, "openwrt": {"ok": True, "elapsed_ms": 10}})
        self.day.write_text(json.dumps(row) + "\n")
        chart = self.rollup()["day"]
        self.assertEqual(chart["version"], 3)
        self.assertEqual(chart["rows"][0][13:18], [10, None, None, 0.000032, 8])
        self.assertEqual(chart["rows"][0][28:36], [None, None, None, 0, 0, 0, 0, 0])

    def stub_collector(self, profile):
        sources = native.templates(profile)
        clock = self.data / "uptime"
        script = self.root / "collect.sh"
        script.write_text(sources["collect.sh"].replace("/proc/uptime", str(clock)))
        compute = self.root / "compute.uc"
        compute.write_text(sources["compute.uc"])
        (self.root / "lookup.uc").write_text(sources["lookup.uc"])
        fake = self.root / "command"
        shutil.copyfile(ROOT / "tests/fixtures/probe-command.sh", fake)
        fake.chmod(0o700)
        for name in ("ping", "ip", "nslookup", "sleep"):
            (self.root / name).symlink_to(fake)
        return clock, script, compute

    def test_native_collector_spools_existing_probes_and_keeps_summaries(self):
        from netdiag.probe_stream import ProbeStream

        profile = native.DEFAULTS | {"ping_interval": 2, "dns_interval": 10}
        clock, script, compute = self.stub_collector(profile)
        clock.write_text("100.00 0\n")
        spool = self.root / "probe-live"
        for name in ("ping", "dns"):
            (self.data / f"{name}.log").write_text("")
        result = subprocess.run(
            ["sh", script, self.data, compute, self.history, "0", "2", "10", spool],
            env={**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"]},
            timeout=12, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        status = json.loads((self.data / "status.json").read_text())
        self.assertEqual(status["sample"]["probes"]["cf"]["sent"], 30)
        self.assertEqual(status["sample"]["probes"]["cf"]["avg_ms"], 2.14)
        self.assertEqual(status["sample"]["dns"]["openwrt"]["sent"], 6)
        self.assertEqual(len((self.data / "ping.log").read_text().splitlines()), 4)
        self.assertEqual(len((self.data / "dns.log").read_text().splitlines()), 36)
        epoch = int((spool / "current" / "batch").read_text().split("|")[0])
        changes = dict(ProbeStream(profile, spool).read(epoch + 60))
        self.assertEqual(changes[epoch][4], 2.14)
        self.assertGreater(changes[epoch + 11][13], 0)
        self.assertIn(" ns:", (spool / "current" / "openwrt").read_text())
        observed = [row[13] for row in changes.values() if 13 in row]
        self.assertEqual(len(observed), 6)
        self.assertAlmostEqual(status["sample"]["dns"]["openwrt"]["elapsed_ms"],
                               sum(observed) / len(observed), delta=0.0051)

    def test_collector_intervals_and_fast_startup(self):
        clock, script, compute = self.stub_collector(native.DEFAULTS)
        for args in ([], [1, 5], [2, 10], [5, 30], [12, 60]):
            with self.subTest(args=args):
                clock.write_text("100.00 0\n")
                pings = self.data / "ping.log"
                dns = self.data / "dns.log"
                for log in (pings, dns):
                    log.write_text("")
                result = subprocess.run(
                    ["sh", script, self.data, compute, self.history, "0", *map(str, args)],
                    env={**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"]},
                    timeout=12, capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                expected = 60 // args[0] if args else 5
                lookups = 60 // args[1] if args else 1
                self.assertEqual(len(pings.read_text().splitlines()), 4)
                for line in pings.read_text().splitlines():
                    self.assertIn(f"-i {args[0] if args else 1} -c {expected} -w {60 if args else 7}", line)
                calls = dns.read_text().splitlines()
                self.assertEqual(len(calls), lookups * 6)
                self.assertTrue(all(line.endswith(" 127.0.0.1") for line in calls))
                self.assertTrue(all("-retry=1 -timeout=2" in line for line in calls))
                if lookups > 2:
                    self.assertEqual(float(calls[-1].split()[0]), 100 + (lookups - 1) * args[1])
                self.assertEqual(clock.read_text().split()[0], "100.00" if not args else
                                 ("161.00" if lookups == 1 else "160.00"))
                sample = json.loads((self.data / "status.json").read_text())["sample"]
                self.assertEqual(sample["probes"]["google6"]["sent"], expected)
                for key in ("dns", "dns6"):
                    self.assertEqual([r["received"] for r in sample[key].values()], [lookups] * 3)

    def test_quick_start_does_not_displace_a_scheduled_five_ping_batch(self):
        clock, script, compute = self.stub_collector(native.DEFAULTS)
        def collect(*args):
            clock.write_text("100.00 0\n")
            subprocess.run(
                ["sh", script, self.data, compute, self.history, "0", *args],
                env={**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"]},
                timeout=12, capture_output=True, check=True,
            )
            return json.loads((self.data / "status.json").read_text())["sample"]
        scheduled = collect("12", "60")
        self.assertFalse(scheduled["startup"])
        before = {p.name: p.read_bytes() for p in self.history.glob("*.jsonl")}
        self.assertTrue(before)
        quick = collect("startup")
        self.assertTrue(quick["startup"])
        for sample in (scheduled, quick):
            self.assertEqual(sample["probes"]["cf"]["sent"], 5)
        self.assertEqual(before, {p.name: p.read_bytes() for p in self.history.glob("*.jsonl")})

    def test_dns_average_uses_successes_and_handles_no_aaaa_without_ipv6_wan(self):
        (self.probes / "dns_count").write_text("3")
        for suffix, timing in [("", "0 2 2.01"), (".1", "1 4 6"), (".2", "0 7 7.05")]:
            (self.probes / ("openwrt6" + suffix)).write_text(timing)
            (self.probes / ("openwrt6" + suffix + ".txt")).write_text(
                "Server: 127.0.0.1\nAddress: 127.0.0.1:53\nName: openwrt.org\nAddress 1: 2001:db8::1\n")
        (self.probes / "google_dns6").write_text("1 0 2")
        (self.probes / "google_dns6.txt").write_text("*** Can't find google.com: No answer\n")
        (self.probes / "cloudflare6").write_text("0 0 2")
        (self.probes / "cloudflare6.txt").write_text("Name: cloudflare.com\nAddress: 192.0.2.1\n")
        sample = self.collect()["sample"]
        self.assertFalse(sample["route6"])
        self.assertNotIn("cf6", sample["probes"])
        self.assertEqual(sample["dns6"]["openwrt"],
                         dict(ok=True, sent=3, received=2, nodata=0, elapsed_ms=30))
        for key in ("google", "cloudflare"):
            self.assertEqual(sample["dns6"][key],
                             dict(ok=None, sent=0, received=0, nodata=1, elapsed_ms=None))
        chart = self.rollup()["day"]["rows"][0]
        self.assertEqual(chart[22:31], [None] * 6 + [30, None, None])
        self.assertEqual(chart[31:], [0] * 5)

    def test_ipv6_jitter_loss_and_actual_reply_order(self):
        (self.probes / "r6").write_text("default via fe80::1 dev eth0\n")
        (self.probes / "cf6").write_text(
            "64 bytes from 2001:db8::1: seq=0 ttl=57 time=1 ms\n"
            "64 bytes from 2001:db8::1: seq=3 ttl=57 time=7 ms\n"
            "64 bytes from 2001:db8::1: seq=3 ttl=57 time=7 ms (DUP!)\n"
            "64 bytes from 2001:db8::1: seq=11 ttl=57 time=4 ms\n"
            "12 packets transmitted, 3 packets received\n")
        (self.probes / "google6").write_text(
            "64 bytes from 2001:db8::2: icmp_seq=2 ttl=57 time=2 ms\n"
            "5 packets transmitted, 1 received\n")
        sample = self.collect()["sample"]
        self.assertEqual(sample["probes"]["cf6"]["last_replies"],
                         [False, True] + [False] * 7 + [True])
        self.assertEqual(sample["probes"]["google6"]["last_replies"],
                         [False, True, False, False, False])
        self.assertNotIn("last_replies", self.day.read_text())
        self.assertEqual(sample["probes"]["cf6"]["rtt_samples"], 3)
        self.assertNotIn("rtt_samples", self.day.read_text())
        first = self.rollup()["day"]["rows"][0]
        self.assertEqual(len(first), 36)
        self.assertEqual(first[22:28], [4, 2, 4.5, None, 75, 80])
        for key in ("cf6", "google6"):
            (self.probes / key).write_text("5 packets transmitted, 0 received\n")
        for key in ("openwrt6", "cloudflare6", "google_dns6"):
            (self.probes / key).write_text("1 0 2")
        self.assertEqual(self.collect()["sample"]["probes"]["cf6"]["last_replies"], [False] * 5)
        chart = self.rollup()["day"]["rows"][0]
        # Three replies across 12 + 5 attempts yields 82.35% loss.
        self.assertEqual(chart[22:28], [4, 2, 4.5, None, 82.35, 90])
        self.assertEqual(chart[31:], [1, 1, 2, 1, 0])

    def test_wan_requires_attempts_and_preserves_http_fallback_and_pending_events(self):
        pending = self.data / "alerts.pending.json"
        (self.probes / "https").write_text("1")
        (self.probes / "cf").write_text("5 packets transmitted, 0 received\n")
        for _ in range(3):
            report = self.collect(profile=native.DEFAULTS, wan_up=True)
            self.assertNotIn("wan_v4", report["active"])
        (self.probes / "google").write_text("5 packets transmitted, 0 received\n")
        for _ in range(2):
            report = self.collect(profile=native.DEFAULTS, wan_up=True)
        self.assertIn("HTTPS worked", report["active"]["wan_v4"]["message"])
        self.assertEqual(report["active"]["wan_v4"]["wan_interface"], "eth0")
        self.assertEqual(json.loads(pending.read_text())["events"], report["sample"]["events"])
        pending.unlink()
        (self.probes / "cf").unlink()
        for _ in range(2):
            self.assertIn("wan_v4", self.collect(profile=native.DEFAULTS, wan_up=True)["active"])
        (self.probes / "google").write_text("5 packets transmitted, 5 received\n")
        for _ in range(2):
            report = self.collect(profile=native.DEFAULTS, wan_up=True)
        self.assertNotIn("wan_v4", report["active"])
        self.assertEqual(json.loads(pending.read_text())["events"][-1]["action"], "recovered")

    def test_missing_ipv6_results_are_unknown_but_missing_route_is_a_failure(self):
        (self.probes / "r6").write_text("default dev eth0\n")
        for target in ("cf", "cf6"):
            (self.probes / target).write_text("5 packets transmitted, 5 received\n")
        self.collect(profile=native.DEFAULTS, wan_up=True)
        (self.probes / "cf6").unlink()
        for _ in range(6):
            self.assertNotIn("wan_v6", self.collect(profile=native.DEFAULTS, wan_up=True)["active"])
        (self.probes / "r6").unlink()
        for _ in range(5):
            report = self.collect(profile=native.DEFAULTS, wan_up=True)
        self.assertIn("wan_v6", report["active"])

    def test_missing_metrics_do_not_recover_quality_incidents(self):
        bad = ("64 bytes from gateway: seq=0 ttl=57 time=60 ms\n"
               "64 bytes from gateway: seq=1 ttl=57 time=100 ms\n"
               "5 packets transmitted, 2 received\n")
        for target in ("cf", "google"):
            (self.probes / target).write_text(bad)
        for _ in range(3):
            report = self.collect(profile=native.DEFAULTS, wan_up=True)
        problems = {"loss", "latency", "jitter"}
        self.assertTrue(problems <= report["active"].keys())
        (self.probes / "google").unlink()
        for _ in range(3):
            self.assertTrue(problems <= self.collect(profile=native.DEFAULTS, wan_up=True)["active"].keys())
        (self.probes / "cf").write_text(bad.replace("60 ms", "10 ms").replace("100 ms", "30 ms")
                                      .replace("5 packets", "2 packets"))
        for _ in range(2):
            report = self.collect(profile=native.DEFAULTS, wan_up=True)
        self.assertFalse(problems.intersection(report["active"]))

    def live_wan_batch(self, start, misses=(), *, first="cf", second="google", second_misses=None, step=1, carrier=4):
        epoch = self.now - 60
        (self.probes / "batch").write_text(f"{epoch}|{start}|{step}|10|eth0|br-lan||\n")
        (self.probes / "batch.end").write_text(f"{start + 6000} {carrier}\n")
        (self.probes / "r4.end").write_text("default dev eth0\n")
        for target, lost in [(first, misses), (second, misses if second_misses is None else second_misses)]:
            (self.probes / (target + ".start")).write_text(str(start + 1))
            count = 60 // step
            replies = [f"64 bytes from target: seq={i} ttl=57 time=10 ms\n" for i in range(count) if i not in lost]
            (self.probes / target).write_text("".join(replies) + f"{count} packets transmitted, {len(replies)} received\n")

    def test_short_wan_incident_uses_real_paired_misses_across_the_batch_boundary(self):
        settings = {"rules": {"short_wan": {"enabled": True}}}
        self.live_wan_batch(100000, range(55, 60))
        first = self.collect(profile=native.DEFAULTS, wan_up=True, alert_context=settings)
        self.assertFalse(first["events"])
        self.live_wan_batch(106000, range(3))
        report = self.collect(profile=native.DEFAULTS, wan_up=True, alert_context=settings)
        opened, recovered = report["events"]
        self.assertEqual((opened["key"], opened["action"], opened["family"], opened["severity"], opened["since"]),
                         ("short_wan_v4", "open", "ipv4", "warning", NOW - 5))
        self.assertIn("8 paired probe slots missed", opened["evidence"])
        self.assertEqual((recovered["action"], recovered["ts"]), ("recovered", NOW + 3))
        self.assertEqual(report["sample"]["events"], [opened, recovered])
        self.live_wan_batch(112000)
        clean = self.collect(profile=native.DEFAULTS, wan_up=True, alert_context=settings)
        self.assertEqual(clean["events"], [opened, recovered])
        self.assertNotIn("events", clean["sample"])

    def test_short_wan_rejects_single_target_single_slot_unstable_link_and_unproven_edges(self):
        settings = {"rules": {"short_wan": {"enabled": True}}}
        cases = [
            (range(10, 25), [], 1, None), (range(1, 2), None, 12, None),
            (range(10, 25), None, 1, "r4.end"), (range(10, 25), None, 1, "google.start"),
            (range(10, 25), None, 1, "batch.end"), (range(0, 15), None, 1, None),
        ]
        for index, (misses, other, step, missing) in enumerate(cases):
            with self.subTest(misses=misses, other=other, step=step, missing=missing):
                # Separate batches by more than one cycle of monotonic time.
                self.live_wan_batch(100000 + index * 12000, misses, second_misses=other, step=step)
                if missing:
                    (self.probes / missing).unlink()
                report = self.collect(profile=native.DEFAULTS, wan_up=True, alert_context=settings)
                self.assertFalse(any(event["key"].startswith("short_") for event in report["events"]))
        self.live_wan_batch(178000, range(55, 60))
        self.collect(profile=native.DEFAULTS, wan_up=True, alert_context=settings)
        self.live_wan_batch(184000, range(3), carrier=6)
        report = self.collect(profile=native.DEFAULTS, wan_up=True, alert_context=settings)
        self.assertFalse(any(event["key"].startswith("short_") for event in report["events"]))

    def test_alert_thresholds_delay_escalation_hysteresis_and_disable(self):
        profile = dict(native.DEFAULTS, access_point_ipv4="192.0.2.1")
        rules = {"loss": {"warning": 30, "critical": 60, "recovery": 10,
                          "trigger_seconds": 60, "recovery_seconds": 60}}
        context = {"rules": rules, "wan_upload_mbps": 10}
        (self.probes / "ap").write_text("5 packets transmitted, 5 received\n")

        def observe(replies):
            for target in ("cf", "google"):
                (self.probes / target).write_text(f"10 packets transmitted, {replies} received\n")
            return self.collect(profile=profile, wan_up=True, alert_context=context, wan_rate=9)

        self.assertNotIn("loss", observe(6)["active"])
        opened = observe(6)["active"]["loss"]
        self.assertEqual(opened["severity"], "warning")
        self.assertIn("AP stayed reachable", opened["evidence"])
        self.assertIn("WAN averaged upload 90%", opened["evidence"])
        self.assertEqual(observe(3)["active"]["loss"]["severity"], "warning")
        escalated = observe(3)
        self.assertEqual(escalated["events"][-1]["action"], "escalated")
        self.assertEqual(escalated["active"]["loss"]["severity"], "critical")
        for _ in range(2):
            self.assertIn("loss", observe(8)["active"])
        self.assertIn("loss", observe(9)["active"])
        recovered = observe(9)
        self.assertNotIn("loss", recovered["active"])
        self.assertEqual(recovered["events"][-1]["action"], "recovered")
        self.assertEqual(recovered["events"][-1]["severity"], "critical")
        self.assertNotIn("Check for congestion", recovered["events"][-1]["evidence"])
        rules["loss"]["enabled"] = False
        for _ in range(3):
            self.assertNotIn("loss", observe(3)["active"])

    def test_opt_in_ipv6_quality_and_aaaa_rules_require_working_v6_and_exclude_nodata(self):
        context = {"rules": {"latency6": {"enabled": True, "trigger_seconds": 0},
                             "dns6": {"enabled": True, "trigger_seconds": 0, "recovery_seconds": 0}}}
        for target in ("cf6", "google6"):
            (self.probes / target).write_text("64 bytes from target: seq=0 ttl=57 time=70 ms\n5 packets transmitted, 1 received\n")
        for target in ("openwrt6", "google_dns6", "cloudflare6"):
            (self.probes / target).write_text("1 0 2")
        before = self.collect(profile=native.DEFAULTS, wan_up=True, alert_context=context)
        self.assertFalse(before["active"])
        (self.probes / "r6").write_text("default dev eth0\n")
        (self.probes / "openwrt6.txt").write_text("openwrt.org: No answer\n")
        with_route = self.collect(profile=native.DEFAULTS, wan_up=True, alert_context=context)
        self.assertEqual(with_route["active"]["latency6"]["family"], "ipv6")
        self.assertNotIn("dns6", with_route["active"])
        (self.probes / "openwrt6.txt").unlink()
        opened = self.collect(profile=native.DEFAULTS, wan_up=True, alert_context=context)
        self.assertEqual(opened["active"]["dns6"]["severity"], "critical")
        (self.probes / "openwrt6.txt").write_text("openwrt.org: No answer\n")
        recovered = self.collect(profile=native.DEFAULTS, wan_up=True, alert_context=context)
        self.assertNotIn("dns6", recovered["active"])

    def test_ap6_probe_is_bound_to_the_bridge_without_a_wan_route(self):
        profile = dict(native.DEFAULTS, access_point_ipv6="fe80::23", lan_bridge="br-local")
        clock, script, compute = self.stub_collector(profile)
        clock.write_text("100.00 0\n")
        (self.root / "ip").unlink()
        (self.root / "ip").symlink_to(shutil.which("true"))  # Empty routing tables.
        result = subprocess.run(
            ["sh", script, self.data, compute, self.history],
            env={**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"]},
            timeout=12, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        pings = (self.data / "ping.log").read_text().splitlines()
        self.assertEqual(len(pings), 3)
        self.assertIn("-6 -I br-local -i 1 -c 5 -w 7 -W 2 fe80::23", pings)
        sample = json.loads((self.data / "status.json").read_text())["sample"]
        self.assertFalse(sample["route6"])
        self.assertEqual(sample["probes"]["ap6"]["received"], 5)

    def test_ap6_measurements_are_independent_of_wan_ipv6(self):
        profile = dict(native.DEFAULTS, access_point_ipv6="fe80::23", lan_bridge="br-local")
        (self.probes / "ap6").write_text(
            "64 bytes from fe80::23: seq=0 ttl=64 time=1 ms\n"
            "64 bytes from fe80::23: seq=1 ttl=64 time=2 ms\n"
            "4 packets transmitted, 2 packets received\n")
        sample = self.collect(profile=profile)["sample"]
        self.assertFalse(sample["route6"])
        self.assertNotIn("cf6", sample["probes"])
        self.assertEqual(sample["probes"]["ap6"]["last_replies"], [True, True, False, False])
        for chart in self.rollup(profile=profile).values():
            row = chart["rows"][0]
            self.assertEqual(row[36:40], [1.5, 1, 50, 0])
            self.assertEqual(row[40], [0] * 10 + [4, 2])
            self.assertEqual(row[41][4:8], [1, 1, 1, 0])
            self.assertEqual(row[31:36], [0] * 5)
            self.assertIsNone(row[6])
        self.assertNotIn("ap6", self.collect(profile=native.DEFAULTS)["sample"]["probes"])

    def test_ap6_incidents_require_attempts_and_recover_separately(self):
        profile = dict(native.DEFAULTS, access_point_ipv6="fd00::2", access_point_ipv4="192.0.2.12")
        (self.probes / "ap").write_text("5 packets transmitted, 5 received\n")
        for _ in range(3):
            self.assertNotIn("ap6", self.collect(profile=profile)["active"])
        (self.probes / "ap6").write_text("5 packets transmitted, 0 received\n")
        for _ in range(2):
            self.assertNotIn("ap6", self.collect(profile=profile)["active"])
        report = self.collect(profile=profile)
        self.assertNotIn("ap", report["active"])
        since = report["active"]["ap6"]["since"]
        self.assertIn("IPv6", report["active"]["ap6"]["message"])
        self.assertEqual(report["active"]["ap6"]["ap_id"], "fd00::2")
        (self.probes / "ap6").write_text("5 packets transmitted, 5 received\n")
        self.assertIn("ap6", self.collect(profile=profile)["active"])
        report = self.collect(profile=profile)
        self.assertNotIn("ap6", report["active"])
        events = [e for e in report["events"] if e["key"] == "ap6"]
        for event in events:
            self.assertEqual((event["ap_id"], event["lan_bridge"]), ("fd00::2", "br-lan"))
            self.assertNotIn("fd00::2", event["message"])
        self.assertEqual([(e["action"], e["since"]) for e in events],
                         [("open", since), ("recovered", since)])

    def test_hour_upgrade_keeps_legacy_readings_and_tracks_port_history(self):
        self.history_row(NOW - 3600)
        self.history_row(NOW - 3540)
        first = self.rollup()["day"]["rows"]
        original = self.day.read_bytes()
        charts = self.rollup(profile=native.DEFAULTS)
        self.assertIsNone(charts["day"]["index_recovered_at"])
        self.assertEqual([row[:36] for row in charts["day"]["rows"]], first)
        self.assertEqual(self.day.read_bytes(), original)
        self.assertEqual(charts["hour"]["rows"][0][36:40], [None, None, None, 0])
        self.assertEqual(charts["hour"]["start"], NOW - 3540)
        self.assertEqual(charts["hour"]["slots"], 60)
        self.assertEqual(charts["hour"]["step"], 60)
        self.assertEqual(self.sample_count(charts, "hour"), 1)
        row = self.row(NOW)
        row["probes"]["cf"]["sent"] = row["probes"]["google"]["sent"] = 5
        port = dict(rx_mbps=1.123456, tx_mbps=0.000008, mbps=2500,
                    delta=dict(rx_errors=1, tx_errors=2, rx_dropped=3, tx_dropped=4,
                               rx_crc_errors=5, rx_missed_errors=6, carrier_changes=7))
        row["ports"] = {"eth0": port, "removed": port}
        with self.day.open("a") as output:
            output.write(json.dumps(row) + "\n")
            row["ports"]["eth0"] = {"mbps": 2500, "delta": {"rx_dropped": 2}}
            output.write(json.dumps(row) + "\n")
        hour = self.rollup(profile=native.DEFAULTS)["hour"]
        self.assertEqual(hour["ports"], {"eth0": [[NOW, 1.123456, 0.000008, 1, 2, 5, 4, 5, 6, 7, 2500]]})
        self.assertEqual([point[39] for point in hour["rows"]], [0, 2])
        self.assertEqual(hour["probes4"], 2)
        index = self.charts / "index.json"
        cache = json.loads(index.read_bytes())
        cache["series"]["hour"][str(NOW)]["links"]["eth0"][0] = NOW - 60
        index.write_text(json.dumps(cache))
        repaired = self.rollup(profile=native.DEFAULTS)["hour"]
        self.assertEqual(repaired["index_recovered_at"], NOW)
        self.assertEqual(repaired["ports"], hour["ports"])
        self.now += 3600
        self.assertEqual(self.rollup(profile=native.DEFAULTS)["hour"]["ports"], {})

    def test_weighted_probe_counts_and_explicit_startup_exclusion(self):
        # Five attempts can be a regular 12-second interval, or an untagged
        # historical snapshot. Only a positive startup marker excludes a row.
        fast = dict(sent=60, received=60, loss_pct=0, avg_ms=1, jitter_ms=2, rtt_samples=60)
        slow = dict(sent=5, received=4, loss_pct=20, avg_ms=11, jitter_ms=8, rtt_samples=2)
        rows = []
        profile = dict(native.DEFAULTS, access_point_ipv4="192.0.2.1", access_point_ipv6="fe80::1")
        for i, probe in enumerate((fast, slow, slow)):
            item = dict(ts=NOW+i, probes=dict.fromkeys(("cf", "google", "ap", "cf6", "google6", "ap6"), probe),
                        system={}, ap_id="192.0.2.1", ap6_id="fe80::1", lan_bridge=profile["lan_bridge"],
                        dns={"openwrt": dict(ok=True, sent=6, received=2 if i else 6, elapsed_ms=50 if i else 10)})
            if i == 2:
                item["startup"] = True
            rows.append(item)
        self.day.write_text("".join(json.dumps(r) + "\n" for r in rows))
        self.now += 10
        for name, chart in self.rollup(profile=profile).items():
            with self.subTest(name=name):
                self.assertEqual(len(chart["rows"]), 1)
                row = chart["rows"][0]
                self.assertEqual(len(row), 42)
                self.assertEqual(row[1], 2)
                self.assertEqual(row[4:13], [1.32] * 3 + [2.1] * 3 + [1.54] * 3)
                self.assertEqual(row[13], 20)
                self.assertEqual(row[22:28], [1.32, 1.32, 2.1, 2.1, 1.54, 1.54])
                self.assertEqual(row[36:39], [1.32, 2.1, 1.54])
                self.assertEqual(row[40], [65, 64] * 6)
                self.assertEqual(row[41], [2, 2, 2, 2, 2, 2, 2, 0, 0, 0, 0])

    def test_measurement_counts_ignore_expired_missing_and_invalid_results(self):
        expired = dict(ts=NOW, probes={"cf": {"avg_ms": 12, "rtt_samples": 4}, "google": {"jitter_ms": 2}},
                       system={"cpu_c": 50})
        invalid = dict(ts=NOW, probes={"cf": dict(sent=5, received=6, loss_pct=-20),
                                      "google": dict(sent=0, received=0, loss_pct=0)},
                       system={}, dns6={"cloudflare": dict(ok=None, nodata=1, sent=0, received=0)})
        measured = dict(ts=NOW, probes={"cf": dict(sent=5, received=3, loss_pct=0), "google": {}},
                        system={"cpu_busy_pct": 25}, dns={"cloudflare": dict(ok=False, sent=1, received=0)})
        self.day.write_text("".join(json.dumps(r) + "\n" for r in (expired, invalid, measured)))
        row = self.rollup(profile=native.DEFAULTS)["hour"]["rows"][0]
        self.assertEqual(row[1], 3)
        self.assertEqual(row[4:13], [12, None, None, None, 2, None, 40, None, None])
        self.assertEqual(row[39], 0)  # No simultaneous test of both WAN targets.
        self.assertEqual(row[40], [5, 3] + [0] * 10)
        self.assertEqual(row[41], [1, 1, 1, 1, 0, 0, 0, 0, 0, 1, 1])

    def test_long_windows_match_chart_edges_and_packet_denominators(self):
        # An in-progress bucket covers only the minutes actually elapsed.
        through = NOW + 134
        self.now = through + 3700
        ranges = {"360": ("day", 72), "720": ("day", 144), "1440": ("day", 288),
                  "4320": ("week", 72), "10080": ("week", 168), "43200": ("month", 240)}
        timestamps = [through, through + 1, NOW + 60]
        for minutes, (_, slots) in ranges.items():
            step = int(minutes) * 60 // slots
            start = (through // step - slots + 1) * step
            timestamps.extend((start - 1, start))
        for i, ts in enumerate(timestamps):
            probe = dict(sent=60, received=60 - i, avg_ms=5, jitter_ms=1)
            row = dict(ts=ts, probes=dict(cf=probe, google=probe), system={})
            with (self.history / dated_file(ts)).open("a") as out:
                out.write(json.dumps(row) + "\n")
        charts = self.rollup(profile=native.DEFAULTS, through=through)
        path = self.charts / "windows.json"
        report = json.loads(path.read_text())
        self.assertEqual(report["at"], through)
        self.assertEqual(report["profile"], native.DEFAULTS)
        self.assertEqual(report["windows"].keys(), ranges.keys())
        for key, (span, slots) in ranges.items():
            summary, chart = report["windows"][key], charts[span]
            start = chart["start"] + (chart["slots"] - slots) * chart["step"]
            rows = [r for r in chart["rows"] if r[0] >= start]
            points = [t for t in timestamps if start <= t <= through]
            with self.subTest(key=key):
                self.assertEqual(summary["start"], start)
                self.assertEqual(summary["minutes"], len({t // 60 for t in points}))
                self.assertFalse(summary["initial"])
                for field, offset in (("sent", 0), ("received", 1)):
                    self.assertEqual(summary["probes"]["cf"][field], sum(r[40][offset] for r in rows))
                self.assertEqual(summary["probes"]["cf"]["sent"], len(points) * 60)
        self.assertLess(path.stat().st_size, 248000)
        for p in self.history.iterdir():
            p.unlink()
        self.rollup(profile=native.DEFAULTS, through=through)
        for summary in json.loads(path.read_text())["windows"].values():
            self.assertEqual(summary["minutes"], 0)
            self.assertTrue(summary["initial"])
            self.assertEqual(summary["probes"], {})

    def test_long_window_timing_dns_and_distinct_coverage_with_retention(self):
        profile = dict(native.DEFAULTS, access_point_ipv4="192.0.2.1", access_point_ipv6="fe80::1")
        first = dict(sent=60, received=59, avg_ms=10, jitter_ms=3, rtt_samples=55)
        last = dict(sent=5, received=4, avg_ms=20, jitter_ms=13, rtt_samples=3)
        expired = dict(avg_ms=85, jitter_ms=18, rtt_samples=4)
        domains = ("openwrt", "google", "cloudflare")
        rows = []
        for i, probe in enumerate((first, first, expired, last)):
            lookup = dict(ok=True, sent=6, received=1 if i == 3 else 6, elapsed_ms=80 if i == 3 else 10)
            checks = dict.fromkeys(domains, lookup)
            rows.append(dict(ts=NOW - (300, 300, 180, 0)[i], startup=i == 1, system={},
                             probes=dict.fromkeys(("cf", "google", "cf6", "google6", "ap", "ap6"), probe),
                             lan_bridge=profile["lan_bridge"], ap_id=profile["access_point_ipv4"],
                             ap6_id=profile["access_point_ipv6"], dns=checks,
                             dns6=dict(checks, openwrt=dict(sent=0, received=0, ok=None, nodata=6))))
        # Two batches in a minute contribute attempts but one minute of coverage.
        rows.append(dict(ts=NOW - 298, system={}, probes={"cf": last, "google": {}},
                         dns={"google": dict(ok=False, sent=2, received=0)}))
        del rows[2]["dns"]
        del rows[2]["dns6"]
        del rows[2]["probes"]["cf6"]
        self.day.write_text("".join(json.dumps(row) + "\n" for row in reversed(rows)))
        self.rollup(profile=profile)
        path = self.charts / "windows.json"
        for key, summary in json.loads(path.read_text())["windows"].items():
            with self.subTest(key=key):
                self.assertEqual(summary["minutes"], 3)
                self.assertEqual(summary["coverage"]["4"], dict(loss=2, latency=3, jitter=3, dns=2))
                self.assertEqual(summary["coverage"]["6"], dict(loss=2, latency=2, jitter=2, dns=2))
                self.assertEqual(summary["probes"]["cf"]["sent"], 70)
                for target in ("google", "google6", "ap", "ap6"):
                    result = summary["probes"][target]
                    self.assertEqual((result["sent"], result["received"]), (65, 63))
                    self.assertAlmostEqual(result["loss_pct"], 200 / 65)
                    self.assertEqual(result["rtt_samples"], 62)
                    self.assertEqual(result["jitter_pairs"], 59)
                    self.assertEqual(result["avg_ms"], round((10 * 55 + 85 * 4 + 20 * 3) / 62, 4))
                    self.assertEqual(result["jitter_ms"], round((3 * 54 + 18 * 3 + 13 * 2) / 59, 4))
                self.assertEqual(summary["dns"]["google"],
                                 dict(sent=14, received=7, elapsed_ms=20, ok=True, nodata=0))
                self.assertEqual(summary["dns6"]["openwrt"],
                                 dict(sent=0, received=0, elapsed_ms=None, ok=None, nodata=12))
        self.rollup(profile=dict(profile, access_point_ipv4=None, access_point_ipv6="fe80::2"))
        for summary in json.loads(path.read_text())["windows"].values():
            self.assertNotIn("ap", summary["probes"])
            self.assertNotIn("ap6", summary["probes"])

    def test_window_index_upgrade_and_validation(self):
        self.history_row(NOW)
        self.rollup()
        self.assertFalse((self.charts / "windows.json").exists())
        self.rollup(profile=native.DEFAULTS)
        path = self.charts / "index.json"
        cache = json.loads(path.read_text())
        cache["source"]["metrics"] = 6
        for series in cache["series"].values():
            for bucket in series.values():
                bucket.pop("minutes", None)
                bucket.pop("lookups", None)
        path.write_text(json.dumps(cache))
        self.assertIsNone(self.rollup(profile=native.DEFAULTS)["hour"]["index_recovered_at"])
        expected = json.loads((self.charts / "windows.json").read_text())
        self.assertEqual(expected["windows"]["43200"]["minutes"], 1)
        for field in ("lookups", "minutes"):
            with self.subTest(field=field):
                cache = json.loads(path.read_text())
                bucket = cache["series"]["day"][str(NOW)]
                bucket[field][1] = 12345
                path.write_text(json.dumps(cache))
                self.assertEqual(self.rollup(profile=native.DEFAULTS)["hour"]["index_recovered_at"], NOW)
                self.assertEqual(json.loads((self.charts / "windows.json").read_text()), expected)

    def test_ap_and_wan_identity_filter_does_not_remove_unrelated_history(self):
        profile = dict(native.DEFAULTS, access_point_ipv4="192.0.2.1", access_point_ipv6="fe80::1")
        probes = dict.fromkeys(("cf", "google", "ap", "ap6"), dict(sent=5, received=0, loss_pct=100))
        tagged = dict(ts=NOW, probes=probes, lan_bridge=profile["lan_bridge"], ap_id="192.0.2.1",
                      ap6_id="fe80::1", wan_interface="eth0", ports={"eth0": {"rx_mbps": 12}},
                      system={"cpu_c": 47})
        untagged = dict(ts=NOW, probes=probes, system={"cpu_c": 49})
        self.day.write_text(json.dumps(tagged) + "\n" + json.dumps(untagged) + "\n")
        original = self.day.read_bytes()
        def hour(**changes):
            return self.rollup(profile=dict(profile, **changes))["hour"]["rows"][0]
        self.assertEqual(hour()[40], [10, 0, 10, 0, 5, 0, 0, 0, 0, 0, 5, 0])
        self.assertIsNone(hour(access_point_ipv4="192.0.2.2")[12])
        self.assertIsNone(hour(access_point_ipv6="fe80::2")[38])
        moved = hour(lan_bridge="br-other")
        self.assertIsNone(moved[12])
        self.assertIsNone(moved[38])
        self.assertEqual(moved[10:12], [100, 100])
        changed = hour(wan_interface="eth1", monitored_interfaces=["eth1"])
        self.assertEqual(changed[40][:6], [5, 0, 5, 0, 5, 0])
        self.assertIsNone(changed[16])
        self.assertEqual(changed[18], 48)
        self.assertEqual(self.day.read_bytes(), original)

    def test_hour_totals_match_live_end_across_rollup_delay(self):
        start = NOW - 3540
        for minute in range(61):
            row = self.row(start + 60 * minute)
            for name, missed in (("google", 6), ("cf", 45)):
                row["probes"][name] = dict(sent=60, received=59 if minute == missed else 60)
            with (self.history / dated_file(row["ts"])).open("a") as output:
                output.write(json.dumps(row) + "\n")
        self.now = NOW + 62
        hour = self.rollup(profile=native.DEFAULTS, through=NOW)["hour"]
        self.assertEqual((hour["start"], hour["at"]), (start, NOW))
        self.assertEqual(len(hour["rows"]), 60)
        self.assertEqual(hour["rows"][6][10:12], [0, 1.67])
        self.assertEqual(hour["rows"][45][10:12], [1.67, 0])
        self.assertEqual(sum(r[40][0] + r[40][2] for r in hour["rows"]), 7200)
        self.assertEqual(sum(r[40][1] + r[40][3] for r in hour["rows"]), 7198)
        latest = self.rollup(profile=native.DEFAULTS, through=NOW+60)["hour"]
        self.assertEqual(latest["rows"][-1][0], NOW+60)

    def test_weighted_cache_invalidation_and_recovery(self):
        row = self.row(NOW)
        row["probes"]["cf"].update(sent=6, received=5, loss_pct=16.67)
        self.day.write_text(json.dumps(row) + "\n")
        index = self.charts / "index.json"
        self.rollup(profile=native.DEFAULTS)
        old = json.loads(index.read_text())
        old["source"]["metrics"] = 4
        for series in old["series"].values():
            bucket = next(iter(series.values()))
            bucket.pop("coverage")
            bucket["counts"] = [1 if n else None for n in bucket["counts"]]
            bucket["sums"][6] = 52
        index.write_text(json.dumps(old))
        upgraded = self.rollup(profile=native.DEFAULTS)["hour"]
        self.assertIsNone(upgraded["index_recovered_at"])
        self.assertEqual(upgraded["rows"][0][10], 16.67)
        for field, slot, invalid in (("coverage", 2, 100), ("sums", 6, 7), ("counts", 6, 0)):
            with self.subTest(field=field):
                cache = json.loads(index.read_text())
                cache["series"]["hour"][str(NOW)][field][slot] = invalid
                index.write_text(json.dumps(cache))
                repaired = self.rollup(profile=native.DEFAULTS)["hour"]
                self.assertEqual(repaired["index_recovered_at"], NOW)
                self.assertEqual(repaired["rows"], upgraded["rows"])

    def test_hour_budget_keeps_complete_newest_minutes_for_every_port(self):
        names = [f"eth{i}" for i in range(128)]
        profile = dict(native.DEFAULTS, monitored_interfaces=names)
        # Keep the file timestamps older than the simulated rollup clock so
        # the second read really reuses the cache on every CI host.
        self.now = (int(time.time()) // 86400 + 2) * 86400 + 3600
        port = dict(rx_mbps=12456.123456, tx_mbps=21876.654321, mbps=25000,
                    delta=dict(rx_errors=120000, tx_errors=224523, rx_dropped=321342, tx_dropped=442352,
                               rx_crc_errors=513212, rx_missed_errors=645605, carrier_changes=7))
        with (self.history / dated_file(self.now)).open("w") as output:
            for i in range(60):
                row = self.row(self.now - (59 - i) * 60)
                row["ports"] = dict.fromkeys(names, port)
                output.write(json.dumps(row) + "\n")
        first = self.rollup(profile=profile)["hour"]
        self.assertEqual(len(first["rows"]), 60)
        self.assertEqual(set(first["ports"]), set(names))
        self.assertTrue(0 < first["port_slots"] < 60)
        for points in first["ports"].values():
            self.assertEqual(len(points), first["port_slots"])
            self.assertEqual(points[-1][0], self.now)
        self.assertLess((self.charts / "hour.json").stat().st_size, 248000)
        self.assertLess((self.charts / "index.json").stat().st_size, 1048576)
        self.assertEqual(self.rollup(profile=profile)["hour"], first)

    def test_protocol_cache_upgrade_and_independent_metric_deletion(self):
        record = self.row(NOW)
        probe = dict(sent=5, received=0, loss_pct=100, jitter_ms=3, avg_ms=20)
        record["probes"] = {key: dict(probe) for key in ("cf", "google", "cf6", "google6")}
        record["dns"] = {key: {"ok": False} for key in ("openwrt", "google", "cloudflare")}
        self.day.write_text(json.dumps(record) + "\n")
        original = self.day.read_bytes()
        self.assertEqual(self.rollup()["day"]["rows"][0][31:], [1, 0, 1, 0, 1])
        cache_file = self.charts / "index.json"
        old = json.loads(cache_file.read_text())
        old["source"]["metrics"] = 2
        for series in old["series"].values():
            bucket = next(iter(series.values()))
            bucket["sums"] = bucket["sums"][:20]
            # Old caches counted one per measured batch, including loss.
            bucket["counts"] = [1 if n else None for n in bucket["counts"][:20]]
            bucket.pop("coverage")
            for field in ("probes4", "probes6", "queries4", "queries6", "dns6", "failed6"):
                bucket.pop(field)
        cache_file.write_text(json.dumps(old))
        upgraded = self.rollup()["day"]
        self.assertIsNone(upgraded["index_recovered_at"])
        self.assertEqual(upgraded["probes4"], 1)
        self.assertEqual(upgraded["rows"][0][22:28], [20, 20, 3, 3, 100, 100])
        self.assertEqual(self.day.read_bytes(), original)
        for target in record["probes"].values():
            for key in ("sent", "received", "loss_pct", "avg_ms"):
                del target[key]
        del record["dns"]
        self.day.write_text(json.dumps(record) + "\n")
        stripped = self.rollup()["day"]
        self.assertEqual(stripped["probes4"], 0)
        row = stripped["rows"][0]
        self.assertEqual(row[2:4], [0, 0])
        self.assertEqual(row[7:9], [3, 3])
        self.assertEqual(row[22:31], [None, None, 3, 3, None, None, None, None, None])
        self.assertEqual(row[31:], [0] * 5)

    def test_native_oversized_sample_keeps_history_and_updates_live_state(self):
        from netdiag import native, worker
        self.history_row(NOW - 86400)
        self.history_row(NOW - 60)
        previous = {path: path.read_bytes() for path in self.history.iterdir()}
        limit = sum(map(len, previous.values()))
        for storage in ("ram", "disk"):
            with self.subTest(storage=storage):
                profile = dict(native.DEFAULTS, storage=storage, retention_bytes=limit)
                source = native.templates(profile)["compute.uc"]
                source = replace_once(source, "let now = time(),", f"let now = {self.now},")
                self.execute("compute.uc", source, [self.probes, self.history, limit])
                report = json.loads((self.data / "status.json").read_text())
                self.assertEqual(report["history"], {"mode": storage, "status": "sample_too_large"})
                self.assertEqual(report["sample"]["ts"], self.now)
                self.assertEqual(json.loads(self.state_path.read_text())["ts"], self.now)
                worker.apply_retention(self.history, profile, report)
                self.assertEqual({path: path.read_bytes() for path in self.history.iterdir()}, previous)
                self.now += 60

    def test_native_cap_includes_newline_and_accepts_exact_fit(self):
        from netdiag import native
        source = native.templates(native.DEFAULTS)["compute.uc"]
        source = replace_once(source, "let now = time(),", f"let now = {NOW},")
        # Freeze the serialized row so its length is independent of host counters.
        line = json.dumps(self.row(NOW)) + "\n"
        source = replace_once(source, r"sprintf('%J\n',sample)", json.dumps(line))
        size = len(line.encode())
        self.execute("compute.uc", source, [self.probes, self.history, size - 1])
        self.assertFalse(self.day.exists())
        self.execute("compute.uc", source, [self.probes, self.history, size])
        self.assertEqual(self.day.read_bytes(), line.encode())

    def test_native_blank_limits_do_not_apply_legacy_cutoffs_or_require_a_lan(self):
        from netdiag import native, worker
        profile = dict(native.DEFAULTS, retention_bytes=None, retention_count=None, lan_bridge="")
        previous = self.history_row(NOW - 400 * 86400)
        source = native.templates(profile)["compute.uc"]
        source = replace_once(source, "let now = time(),", f"let now = {NOW},")
        self.execute("compute.uc", source, [self.probes, self.history])
        report = json.loads((self.data / "status.json").read_text())
        self.assertEqual(report["history"]["status"], "recording")
        worker.apply_retention(self.history, profile, report)
        self.assertTrue(previous.is_file())
        self.assertEqual(list(report["sample"]["ports"]), ["eth0"])
        self.assertNotIn("_link", report["active"])
        self.assertNotIn("ap", report["active"])


if __name__ == "__main__":
    unittest.main()
