"""Exercise per-measurement expiry against actual UTC history files."""

from datetime import datetime, timezone
import errno
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from netdiag import retention


DAY = 86400
NOW = int(datetime(2027, 1, 5, 12, tzinfo=timezone.utc).timestamp())


def sample(ts):
    """A minute of dual-stack probes with unrelated measurements and events."""
    probes = {
        name: dict(sent=60, received=59, avg_ms=8 + i, jitter_ms=0.3, loss_pct=1.67, rtt_samples=59)
        for i, name in enumerate(("cf", "google", "ap", "cf6", "google6", "ap6"))
    }
    dns = {
        name: dict(ok=True, sent=6, received=6, nodata=0, elapsed_ms=12)
        for name in ("openwrt", "google", "cloudflare")
    }
    return dict(wan_interface="eth6", ts=ts, route4=True, route6=True,
                probes=probes, dns=dns, dns6=dns, system={"cpu_c": 51},
                ports={"eth6": {"rx_mbps": 125.375, "tx_mbps": 14}},
                changes=[], events=[{"action": "open", "ts": ts, "key": "loss"}],
                speedtest={"loss_pct": 0, "jitter_ms": 1, "download_mbps": 890})


def encode(record):
    return json.dumps(record, separators=(",", ":")).encode() + b"\n"


class MetricRetentionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.history = Path(temp.name)

    def write(self, ts, content=None):
        day = datetime.fromtimestamp(ts, timezone.utc).date().isoformat()
        path = self.history / (day + ".jsonl")
        path.write_bytes(encode(sample(ts)) if content is None else content)
        return path

    def enforce(self, days, *, now=NOW, size=None, age=None):
        policy = dict(metric_days=days, retention_count=age, retention_unit="days", retention_bytes=size)
        return retention.enforce(self.history, policy, now)

    def test_independent_limits_keep_other_measurements_and_incident_data(self):
        limits = {"latency": 1, "jitter": 2, "loss": 3, "dns": 4}
        records = {age: self.write(NOW - age * DAY - 1) for age in range(5)}
        self.assertTrue(self.enforce(limits))
        for age, path in records.items():
            with self.subTest(age=age):
                expected = sample(NOW - age * DAY - 1)
                for probe in expected["probes"].values():
                    if age >= 1:
                        del probe["avg_ms"]
                    if age >= 2:
                        del probe["jitter_ms"], probe["rtt_samples"]
                    if age >= 3:
                        for key in ("loss_pct", "sent", "received"):
                            del probe[key]
                if age >= 4:
                    del expected["dns"], expected["dns6"]
                self.assertEqual(json.loads(path.read_bytes()), expected)
        self.assertFalse(self.enforce(limits))
        # Returning to the global policy cannot recreate expired measurements.
        self.assertFalse(self.enforce({}))
        self.assertNotIn("dns", json.loads(records[4].read_bytes()))

    def test_exact_utc_midnight_and_legacy_sample(self):
        midnight = NOW - 12 * 3600
        boundary = midnight - DAY
        old = sample(boundary - 1)
        del old["dns6"], old["probes"]["cf6"], old["probes"]["google6"], old["probes"]["ap6"]
        prior = self.write(boundary - 1, encode(old))
        exact = self.write(boundary)
        self.assertTrue(self.enforce({"dns": 1}, now=midnight))
        del old["dns"]
        self.assertEqual(json.loads(prior.read_bytes()), old)
        self.assertEqual(exact.read_bytes(), encode(sample(boundary)))

    def test_damaged_oversized_and_torn_rows_survive_a_partial_rewrite(self):
        ts = NOW - 2 * DAY
        broken = b"not json\n\xff\n" + b"?" * (1024 * 1024 + 42) + b"\n"
        torn = encode(sample(ts + 180))[:-7]
        before = json.dumps(sample(ts)).encode() + b"\n"
        middle = sample(ts - 60)
        middle["probes"]["cf"]["last_replies"] = [True, False]
        path = self.write(ts, broken + before + encode(middle) + broken + torn)
        self.assertTrue(self.enforce({"loss": 2}))
        for probe in middle["probes"].values():
            for key in ("sent", "received", "loss_pct", "last_replies"):
                probe.pop(key, None)
        self.assertEqual(path.read_bytes(), broken + before + encode(middle) + broken + torn)
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_global_age_wins_even_when_metric_limit_is_longer(self):
        whole = self.write(NOW - 3 * DAY)
        cutoff = NOW - 2 * DAY
        path = self.write(cutoff, encode(sample(cutoff - 1)) + encode(sample(cutoff)))
        self.assertTrue(self.enforce({"dns": 30, "latency": 1}, age=2))
        self.assertFalse(whole.exists())
        kept = sample(cutoff)
        for probe in kept["probes"].values():
            del probe["avg_ms"]
        self.assertEqual(json.loads(path.read_bytes()), kept)

    def test_global_size_counts_remaining_bytes_after_expiry(self):
        older = sample(NOW - 2 * DAY)
        previous = self.write(older["ts"])
        latest = self.write(NOW)
        del older["dns"], older["dns6"]
        budget = len(encode(older)) + latest.stat().st_size
        self.assertTrue(self.enforce({"dns": 1}, size=budget))
        self.assertEqual(json.loads(previous.read_bytes()), older)
        self.assertTrue(self.enforce({"dns": 1}, size=budget - 1))
        self.assertFalse(previous.exists())
        self.assertEqual(latest.read_bytes(), encode(sample(NOW)))

    def test_full_volume_can_free_a_day_before_retrying_metric_expiry(self):
        old = sample(NOW - 4 * DAY)
        new = sample(NOW - 2 * DAY)
        for reading in (old, new):
            reading["extra"] = "x" * 4096
        expired = self.write(old["ts"], encode(old))
        kept = self.write(new["ts"], encode(new))
        # One whole reading fits. Even after removing DNS, two cannot fit.
        budget = len(encode(new))
        del new["dns"], new["dns6"]
        self.assertGreater(2 * len(encode(new)), budget)
        original_fsync = os.fsync

        def limited_space(fd):
            if expired.exists():
                raise OSError(errno.ENOSPC, "No room for a staging file")
            original_fsync(fd)

        with patch.object(os, "fsync", side_effect=limited_space):
            self.assertTrue(self.enforce({"dns": 1}, size=budget))
        self.assertEqual(list(self.history.iterdir()), [kept])
        self.assertEqual(json.loads(kept.read_bytes()), new)

    def test_full_volume_keeps_days_that_fit_after_metric_expiry(self):
        before = {}
        after = {}
        for age in (3, 2):
            reading = sample(NOW - age * DAY)
            path = self.write(reading["ts"])
            before[path] = path.read_bytes()
            del reading["dns"], reading["dns6"]
            after[path] = encode(reading)
        budget = sum(map(len, after.values()))
        self.assertLess(budget, sum(map(len, before.values())))
        with patch.object(os, "fsync", side_effect=OSError(errno.ENOSPC, "No room for staging")):
            with self.assertRaises(OSError) as error:
                self.enforce({"dns": 1}, size=budget)
        self.assertEqual(error.exception.errno, errno.ENOSPC)
        self.assertEqual({path: path.read_bytes() for path in self.history.iterdir()}, before)
        self.assertTrue(self.enforce({"dns": 1}, size=budget))
        self.assertEqual({path: path.read_bytes() for path in self.history.iterdir()}, after)

    def test_full_volume_reclaims_only_days_that_exceed_the_compacted_budget(self):
        after = {}
        expired = self.write(NOW - 4 * DAY)
        for age in (3, 2):
            reading = sample(NOW - age * DAY)
            path = self.write(reading["ts"])
            del reading["dns"], reading["dns6"]
            after[path] = encode(reading)
        budget = sum(map(len, after.values()))
        original_fsync = os.fsync

        def limited_space(fd):
            if expired.exists():
                raise OSError(errno.ENOSPC, "No room for staging")
            original_fsync(fd)

        with patch.object(os, "fsync", side_effect=limited_space):
            self.assertTrue(self.enforce({"dns": 1}, size=budget))
        self.assertEqual({path: path.read_bytes() for path in self.history.iterdir()}, after)

    def test_full_volume_can_trim_a_partial_day_by_age_before_expiring_metrics(self):
        cutoff = NOW - 2 * DAY
        expired = encode(sample(cutoff - 60))
        kept = sample(cutoff)
        kept_size = len(encode(kept))
        path = self.write(cutoff, expired * 4 + encode(kept))
        original_fsync = os.fsync

        def limited_space(fd):
            if os.fstat(fd).st_size > kept_size:
                raise OSError(errno.ENOSPC, "No room for staging")
            original_fsync(fd)

        with patch.object(os, "fsync", side_effect=limited_space):
            self.assertTrue(self.enforce({"dns": 1}, age=2))
        del kept["dns"], kept["dns6"]
        self.assertEqual(path.read_bytes(), encode(kept))

    def test_hourly_cache_rechecks_edited_files_and_new_limits_immediately(self):
        ts = NOW - DAY + 60
        path = self.write(ts)
        self.assertFalse(self.enforce({"dns": 1}))
        with patch.object(Path, "open", side_effect=AssertionError("Reread an unchanged day")):
            self.assertFalse(self.enforce({"dns": 1}, now=NOW + 3599))
        self.assertTrue(self.enforce({"dns": 1}, now=NOW + 3600))
        self.assertNotIn("dns", json.loads(path.read_bytes()))
        self.assertTrue(self.enforce({"dns": 1, "jitter": 1}, now=NOW + 3601))
        self.assertNotIn("jitter_ms", json.loads(path.read_bytes())["probes"]["cf"])
        with path.open("ab") as stream:
            stream.write(encode(sample(ts + 60)))
        self.assertTrue(self.enforce({"dns": 1, "jitter": 1}, now=NOW + 3602))
        for line in path.read_bytes().splitlines():
            self.assertNotIn("dns", json.loads(line))

    def test_failed_rewrite_is_atomic_and_immediately_retryable(self):
        original = encode(sample(NOW - 2 * DAY))
        for operation in ("fsync", "replace"):
            with self.subTest(operation=operation):
                path = self.write(NOW - 2 * DAY, original)
                with patch.object(os, operation, side_effect=OSError(errno.EIO, "Write failed")):
                    with self.assertRaises(OSError):
                        self.enforce({"dns": 1})
                self.assertEqual(path.read_bytes(), original)
                self.assertEqual(list(self.history.iterdir()), [path])
                self.assertTrue(self.enforce({"dns": 1}))
                self.assertNotIn("dns", json.loads(path.read_bytes()))
