"""Exercise fine chart rollups against retained journal files."""

from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from netdiag import archives, live, native


NOW = int(datetime(2027, 1, 5, 12, tzinfo=timezone.utc).timestamp())


def sample(ts, **extras):
    return {"ts": ts, "probes": {"cf": {}, "google": {}}, "system": {}, **extras}


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        runtime = Path(scratch.name)
        self.history = runtime / "history"
        self.history.mkdir()
        paths = patch.object(native, "RUNTIME", runtime)
        paths.start()
        self.addCleanup(paths.stop)
        private = patch.object(native, "private_dir",
                               side_effect=lambda path: path.mkdir(mode=0o700, exist_ok=True))
        private.start()
        self.addCleanup(private.stop)
        self.profile = dict(native.DEFAULTS, access_point_ipv4="10.0.0.1",
                            access_point_ipv6="fd00::1")

    def write(self, timestamp, rows):
        name = datetime.fromtimestamp(timestamp, timezone.utc).date().isoformat()
        path = self.history / (name + ".jsonl")
        path.write_bytes(b"".join(
            json.dumps(row).encode() + b"\n" if isinstance(row, dict) else row for row in rows))
        return path

    def refresh(self, through=NOW):
        archives.refresh(self.history, self.profile, through)

    def insights(self):
        return json.loads((native.RUNTIME / "charts" / "insights.json").read_bytes())

    def test_open_bucket_keeps_pre_restart_totals_and_adds_only_new_probes(self):
        ping = {"sent": 60, "received": 59, "avg_ms": 3}
        self.write(NOW, [sample(NOW + 60, probes={"cf": ping, "google": ping})])
        active = archives.refresh(self.history, self.profile, NOW + 60)
        points = {t: {4: 63, 10: 0, 11: 100} for t in (NOW + 59, NOW + 60, NOW + 61)}
        for step in archives.SLOTS:
            row = live.grouped(points, NOW, step, active[step])
            self.assertEqual(row[1], 4)
            self.assertEqual(row[31:35], [61, 60, 61, 59])
            self.assertEqual(row[43:45], [2, 0])
            self.assertEqual(row[51], NOW + 60)
            self.assertEqual(live.grouped(points, NOW + step, step, active[step])[31], 0)

    def test_bucket_rolls_up_counts_weights_and_v3_layout(self):
        checks = {key: {"ok": False, "sent": 3, "received": 0}
                  for key in ("openwrt", "google", "cloudflare")}
        v6 = dict(checks, google={"ok": None, "sent": 0, "received": 0, "nodata": 3})
        fast = {"sent": 6, "received": 6, "rtt_samples": 3, "avg_ms": 2, "jitter_ms": 1}
        slow = {"sent": 2, "received": 2, "avg_ms": 10, "jitter_ms": 4}
        failed = {"sent": 6, "received": 0}
        first = sample(NOW - 120, lan_bridge="br-lan", ap_id="10.0.0.1", ap6_id="fd00::1",
                       probes={"cf": fast, "google": failed, "ap": fast,
                               "cf6": failed, "google6": failed, "ap6": slow},
                       dns=checks, dns6=checks, ports={"eth0": {"rx_mbps": 0.2345678}},
                       system={"cpu_c": 61, "cpu_busy_pct": 18})
        second = sample(NOW - 60, lan_bridge="br-wrong", ap_id="10.0.0.1", ap6_id="fd00::1",
                        probes={"cf": slow, "google": failed, "ap": slow, "ap6": fast},
                        dns=v6, dns6=v6)
        third = sample(NOW - 60, wan_interface="eth9", probes={"cf": fast, "google": fast})
        self.write(NOW, [first, second, third, sample(NOW, startup=True)])
        self.refresh()

        for step in archives.SLOTS:
            at, rows = archives.series(self.profile, step)
            self.assertEqual(at, NOW)
            self.assertEqual(len(rows), 1)
            row = rows[0]
            self.assertEqual(len(row), 42)
            self.assertEqual(row[:4], [NOW - step, 3, 0, 1])
            self.assertEqual(row[4:13], [5.2, None, 2, 2, None, 1, 0, 100, 0])
            self.assertEqual(row[16:22], [0.234568, None, 61, None, 18, None])
            self.assertEqual(row[31:40], [1, 1, 1, 1, 1, 10, 4, 0, 2])
            self.assertEqual(row[40], [8, 8, 12, 0, 6, 6, 6, 0, 6, 0, 2, 2])
            self.assertEqual(row[41], [2, 2, 2, 2, 1, 1, 1, 2, 1, 1, 1])

    def test_reuses_closed_dates_and_refreshes_replaced_or_deleted_dates(self):
        yesterday = NOW - archives.DAY
        old = self.write(yesterday, [sample(yesterday)])
        today = self.write(NOW, [sample(NOW, probes={"cf": {"avg_ms": 14}, "google": {}})])
        self.refresh()
        replacement = today.with_suffix(".jsonl.trim")
        projected = sample(NOW, probes={"cf": {"jitter_ms": 5}, "google": {}})
        replacement.write_bytes(json.dumps(projected).encode() + b"\n")
        replacement.replace(today)
        with patch.object(archives, "_build", wraps=archives._build) as build:
            self.refresh(NOW + 60)
            self.assertEqual([call.args[0] for call in build.call_args_list], [today])
        old.unlink()
        self.refresh(NOW + 120)
        rows = archives.series(self.profile, 180)[1]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][4], None)
        self.assertEqual(rows[0][7], 5)
        self.assertEqual(rows[0][40], [0] * 12)

    def test_inclusive_edges_future_rows_clock_reset_and_profile_change(self):
        shortest = NOW - (archives.SLOTS[180] - 1) * 180
        longest = NOW - (archives.SLOTS[900] - 1) * 900
        self.write(shortest, [sample(shortest - 60), sample(shortest)])
        self.write(longest, [sample(longest - 60), sample(longest)])
        self.write(NOW, [sample(NOW), sample(NOW + 180), b'{invalid}\n',
                         json.dumps(sample(NOW + 120)).encode()])
        self.refresh()
        self.assertEqual([r[0] for r in archives.series(self.profile, 180)[1]], [shortest, NOW])
        self.assertEqual([r[0] for r in archives.series(self.profile, 900)[1]],
                         [longest, shortest // 900 * 900, NOW])
        self.refresh(NOW + 180)
        self.assertEqual([r[0] for r in archives.series(self.profile, 180)[1]], [NOW, NOW + 180])
        self.assertEqual(archives.series(dict(self.profile, wan_interface="eth3"), 180), (0, []))
        self.refresh()
        self.assertEqual([r[0] for r in archives.series(self.profile, 180)[1]], [shortest, NOW])

    def test_insight_uses_oldest_available_minutes_before_chart_edge(self):
        through = NOW // archives.DAY * archives.DAY + archives.DAY - 900 + 23
        start = (through // 60 + 1) * 60 - 30 * archives.DAY
        failed = {"sent": 60, "received": 0}
        good = {"sent": 60, "received": 60}
        wan = self.profile["wan_interface"]

        def batch(at, counter, **extra):
            return sample(at, wan_interface=wan, probes={"cf": counter, "google": counter}, **extra)

        self.write(start, [batch(start - 60, failed), batch(start, failed), batch(start + 60, good)])
        self.write(through, [batch(through - 60, failed, startup=True), batch(through, good),
                             batch(through + 1, failed)])
        self.refresh(through)
        cache = self.insights()
        data = cache["availability"]["4"]
        self.assertEqual((data["1"]["known"], data["1"]["lost"]), (1, 0))
        self.assertEqual((data["30"]["known"], data["30"]["lost"]), (3, 1))
        first = data["30"]["segments"][0]
        self.assertEqual(first, dict(start=start, end=start + 43200, known=2, missing=718,
                                     lost=1, first_outage=None))
        month = cache["targets"]["43200"]
        self.assertEqual(month["start"], start + 14 * 60)
        self.assertEqual(month["probes"]["cf"][0], [0, 0, 0, 1439])
        self.assertEqual(cache["targets"]["1"]["probes"]["cf"], [[60, 60, 0, 0]])
        self.assertEqual([row[0] for row in archives.series(self.profile, 900)[1]], [through // 900 * 900])

    def test_target_history_rebuilds_legacy_and_corrupt_date_caches_then_reuses(self):
        past = NOW - 2 * archives.DAY
        good = {"sent": 6, "received": 6}
        source = self.write(past, [sample(past, wan_interface=self.profile["wan_interface"],
                                          probes={"cf": good, "google": good})])
        self.refresh()
        archive = native.RUNTIME / "charts" / "archive-900.json"
        day = source.stem
        for counts in (None, "misleading-cache"):
            with self.subTest(counts=counts):
                data = json.loads(archive.read_bytes())
                entry = data["days"][day]
                if counts is None:
                    del entry["target_counts_v1"], entry["target_digest"]
                else:
                    entry["target_counts_v1"] = counts
                archive.write_text(json.dumps(data))
                with patch.object(archives, "_build", wraps=archives._build) as build:
                    self.refresh(NOW + 60)
                    self.assertEqual([(call.args[0], call.args[4]) for call in build.call_args_list],
                                     [(source, [900])])
                bins = self.insights()["targets"]["10080"]["probes"]["cf"]
                self.assertEqual(sum(part[0] for part in bins), 6)
        with patch.object(archives, "_build", wraps=archives._build) as build:
            self.refresh(NOW + 120)
            build.assert_not_called()

        self.write(past, [sample(past, wan_interface=self.profile["wan_interface"],
                                 probes={"cf": {"avg_ms": 2}, "google": good})])
        self.refresh(NOW + 180)
        probes = self.insights()["targets"]["10080"]["probes"]
        self.assertTrue(all(part[:3] == [0, 0, 0] for part in probes["cf"]))
        self.assertEqual(sum(part[0] for part in probes["google"]), 6)

        source.unlink()
        self.refresh(NOW + 240)
        bins = self.insights()["targets"]["10080"]["probes"]["google"]
        self.assertTrue(all(part[:3] == [0, 0, 0] for part in bins))

    def test_corrupt_date_cache_recovers_and_files_are_private(self):
        self.write(NOW, [sample(NOW)])
        self.refresh()
        cache = native.RUNTIME / "charts" / "archive-180.json"
        permissions = cache.stat().st_mode & 0o777
        self.assertEqual(permissions, 0o600)
        contents = json.loads(cache.read_bytes())
        day = next(iter(contents["days"]))
        contents["days"][day]["rows"] = "[]"
        cache.write_text(json.dumps(contents))
        self.assertEqual(archives.series(self.profile, 180), (NOW, []))
        self.refresh()
        self.assertEqual(len(archives.series(self.profile, 180)[1]), 1)

    def test_incremental_request_resets_after_an_old_day_is_trimmed(self):
        yesterday = NOW - archives.DAY
        old = self.write(yesterday, [sample(yesterday), sample(yesterday + 900)])
        self.write(NOW, [sample(NOW)])
        self.refresh()
        self.refresh(NOW + 60)
        baseline = NOW + 60
        self.write(NOW, [sample(NOW), sample(NOW + 120)])
        self.refresh(NOW + 120)
        for step in archives.SLOTS:
            self.assertFalse(archives.series(self.profile, step, since=baseline)[2])

        old.unlink()
        self.refresh(NOW + 180)
        self.refresh(NOW + 240)
        for step in archives.SLOTS:
            self.assertTrue(archives.series(self.profile, step, since=NOW + 120)[2])
            self.assertFalse(archives.series(self.profile, step, since=NOW + 240)[2])

        self.refresh(NOW)
        self.assertTrue(archives.series(self.profile, 180, since=NOW + 240)[2])

    def test_cancellation_or_lack_of_ram_keeps_published_cache(self):
        self.write(NOW, [sample(NOW)])
        self.refresh()
        archives.refresh(self.history, self.profile, NOW + 60, cancelled=lambda: True)
        self.assertEqual(archives.series(self.profile, 180)[0], NOW)
        with patch("netdiag.archives.os.statvfs") as space:
            space.return_value.f_bavail = 0
            space.return_value.f_frsize = 4096
            with self.assertRaises(OSError):
                self.refresh(NOW + 60)
        self.assertEqual(archives.series(self.profile, 180)[0], NOW)
