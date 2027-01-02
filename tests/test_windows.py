"""Rolling coverage, weighted measurements and restart recovery."""
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from netdiag.windows import LiveWindows


def reading(n=60, received=60, avg=10, jitter=1, **extra):
    return {"sent": n, "received": received, "avg_ms": avg, "jitter_ms": jitter, **extra}


class Windows(unittest.TestCase):
    def setUp(self):
        self.live = LiveWindows()

    def at(self, seconds, sample, initial=False):
        with patch("netdiag.windows.time.monotonic", return_value=seconds):
            return self.live.update(sample, initial=initial)

    def test_starts_with_quick_reading_then_counts_only_completed_batches(self):
        startup = self.at(0, {"probes": {"cf": reading(5, 5)}}, initial=True)
        self.assertEqual(startup["5"]["minutes"], 0)
        self.assertEqual(startup["5"]["probes"]["cf"]["sent"], 5)
        sample = {"probes": {"cf": reading()}}
        for minute in range(1, 63):
            windows = self.at(minute * 60, sample)
            for span in (1, 5, 10, 15, 30, 60):
                actual = windows[str(span)]
                self.assertEqual(actual["minutes"], min(minute, span))
                self.assertEqual(actual["probes"]["cf"]["sent"], 60 * min(minute, span))
        self.assertEqual(len(self.live.batches), 60)
        self.assertEqual(self.at(62 * 60 + 300, sample)["5"]["minutes"], 1)
        self.assertEqual(self.at(62 * 60 + 3900, sample)["60"]["minutes"], 1)
        self.assertEqual(LiveWindows().update(sample)["60"]["minutes"], 1)

    def test_sparse_timing_and_missing_route_never_create_fictional_pairs(self):
        self.at(60, {"probes": {"cf": reading(received=2, jitter=10), "cf6": reading()}})
        for t in (120, 180, 240, 300):
            data = self.at(t, {"probes": {"cf": reading(received=1, avg=40, jitter=None)}})
        self.assertNotIn("cf6", data["1"]["probes"])
        self.assertEqual(data["5"]["probes"]["cf6"]["sent"], 60)
        row = data["5"]["probes"]["cf"]
        self.assertEqual((row["jitter_ms"], row["jitter_pairs"]), (10, 1))
        self.assertEqual((row["avg_ms"], row["rtt_samples"]), (30, 6))
        self.assertEqual(row["loss_pct"], 98)
        row = self.at(360, {"probes": {"cf": reading(received=3, rtt_samples=1)}})["5"]["probes"]["cf"]
        self.assertEqual((row["received"], row["rtt_samples"]), (7, 5))
        self.assertIsNone(row["jitter_ms"])
        self.assertEqual(row["jitter_pairs"], 0)

    def test_dns_weights_answer_times_and_omits_aaaa_nodata_from_failure_count(self):
        self.at(60, {"dns": {"google": {"sent": 3, "received": 1, "elapsed_ms": 9}},
                     "dns6": {"google": {"sent": 0, "received": 0, "nodata": 3}}})
        result = self.at(120, {"dns": {"google": {"sent": 3, "received": 3, "elapsed_ms": 1}},
                               "dns6": {"google": {"sent": 1, "received": 0, "nodata": 2}}})
        v4 = result["5"]["dns"]["google"]
        v6 = result["5"]["dns6"]["google"]
        self.assertEqual((v4["received"], v4["sent"], v4["elapsed_ms"]), (4, 6, 3))
        self.assertEqual((v6["received"], v6["sent"], v6["nodata"]), (0, 1, 5))
        self.assertIsNone(v6["elapsed_ms"])
        self.assertFalse(v6["ok"])

    def test_invalid_and_unavailable_results_do_not_distort_counts(self):
        rows = {"cf": reading(received=0), "ap": reading(n=0, received=0),
                "cf6": reading(received=61), "google6": reading(received=True), "bad": None}
        result = self.live.update({"probes": rows})["5"]["probes"]
        self.assertEqual(set(result), {"cf", "ap"})
        self.assertEqual(result["cf"]["loss_pct"], 100)
        self.assertIsNone(result["cf"]["avg_ms"])
        self.assertIsNone(result["ap"]["loss_pct"])

    def test_coverage_counts_valid_measurements_by_minute_family_and_metric(self):
        dns = {name: {"sent": 6, "received": 6} for name in ("google", "cloudflare", "openwrt")}
        dns6 = dict(dns, openwrt={"sent": 0, "received": 0, "nodata": 6})
        for minute in range(4):
            self.at(minute * 60, {"probes": {}, "dns": {}, "dns6": {}})
        data = self.at(240, {"probes": {"cf": reading(), "google": reading()},
                             "dns": dns, "dns6": dns6})["5"]
        self.assertEqual(data["minutes"], 5)
        self.assertEqual(data["coverage"]["4"], dict(loss=1, latency=1, jitter=1, dns=1))
        self.assertEqual(data["coverage"]["6"], dict(loss=0, latency=0, jitter=0, dns=1))
        self.assertEqual(data["probes"]["cf"]["sent"], 60)
        # Total loss is measured. An absent probe or unavailable timing is not.
        data = self.at(300, {"probes": {"cf": reading(received=0), "google": reading(),
                                        "cf6": reading(received=1), "google6": reading()},
                             "dns": {"google": dns["google"]}})["5"]
        self.assertEqual(data["coverage"]["4"], dict(loss=2, latency=1, jitter=1, dns=1))
        self.assertEqual(data["coverage"]["6"], dict(loss=1, latency=1, jitter=0, dns=1))

    def test_asynchronous_target_failures_cannot_form_a_complete_pair(self):
        self.at(60, {"probes": {"cf": reading()}})
        result = self.at(120, {"probes": {"google": reading()}})["5"]
        self.assertEqual(result["coverage"]["4"]["loss"], 0)
        self.assertEqual(set(result["probes"]), {"cf", "google"})


class JournalWindows(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.history = Path(temp.name)
        self.profile = dict(wan_interface="eth6", lan_bridge="br-lan",
                            access_point_ipv4="192.0.2.1", access_point_ipv6="fe80::1")
        self.now = 86400 + 30 * 60
        self.live = LiveWindows()

    def path(self, ts):
        return self.history / time.strftime("%Y-%m-%d.jsonl", time.gmtime(ts))

    def sample(self, ts, **kwargs):
        sample = dict(ts=ts, system={}, wan_interface="eth6",
                      probes={"cf": reading(), "google": reading()})
        sample.update(kwargs)
        return sample

    def append(self, sample):
        with self.path(sample["ts"]).open("a") as stream:
            stream.write(json.dumps(sample) + "\n")

    def restore(self, now=None):
        now = self.now if now is None else now
        self.live.restore(self.history, self.profile, now)
        return self.live.update(self.sample(now, startup=True), initial=True)

    def test_upgrade_preserves_spike_across_midnight_and_16_clean_minutes(self):
        # The first spike has left the hour. The other should survive restart.
        for age in range(60, 15, -1):
            row = self.sample(self.now - age * 60)
            if age in (60, 22):
                row["probes"]["cf"]["received"] -= 1
            self.append(row)
        self.append(self.sample(self.now - 955, startup=True))
        self.append(self.sample(self.now - 948, startup=True))
        self.restore(self.now - 945)
        for age in range(15, -1, -1):
            data = self.live.update(self.sample(self.now - age * 60))
        self.assertEqual(data["60"]["coverage"]["4"]["loss"], 60)
        for span, expected in (("60", (7199, 7200)), ("30", (3599, 3600)), ("15", (1800, 1800)), ("10", (1200, 1200)), ("5", (600, 600))):
            probes = data[span]["probes"].values()
            self.assertEqual(tuple(sum(p[k] for p in probes) for k in ("received", "sent")), expected)

    def test_mixed_intervals_duplicate_seconds_and_quick_snapshots(self):
        five = {"cf": reading(5, 4, avg=20), "google": reading(5, 5)}
        self.append(self.sample(self.now, probes=five, startup=True))
        self.assertTrue(self.restore()["5"]["initial"])
        self.append(self.sample(self.now - 60, probes=five))  # A valid 12-second interval.
        self.append(self.sample(self.now - 60))
        self.append(self.sample(self.now - 12))
        for _ in range(2):
            data = self.restore()
            self.assertTrue(data["1"]["initial"])
            self.assertFalse(data["5"]["initial"])
            self.assertEqual(data["5"]["minutes"], 1)
            self.assertEqual(data["5"]["coverage"]["4"]["loss"], 1)
            cf = data["5"]["probes"]["cf"]
            self.assertEqual((cf["received"], cf["sent"], cf["jitter_pairs"]), (124, 125, 121))
            self.assertEqual(cf["loss_pct"], 100 / 125)
        current = self.live.update(self.sample(self.now - 12))["5"]["probes"]["cf"]
        self.assertEqual((current["received"], current["sent"], current["jitter_pairs"]), (184, 185, 180))

    def test_legacy_and_current_ap_bridge_wan_identity(self):
        probes = {key: reading() for key in ("cf", "google", "ap", "ap6")}
        legacy = self.sample(self.now - 300, probes=probes)
        del legacy["wan_interface"]
        self.append(legacy)
        info = dict(probes=probes, ap_id="192.0.2.1", ap6_id="fe80::1", lan_bridge="br-lan")
        for i, change in enumerate(({}, {"ap_id": "192.0.2.2"}, {"ap6_id": "fe80::2"},
                                    {"lan_bridge": "br-other"}, {"wan_interface": "eth0"})):
            self.append(self.sample(self.now - 60 * i, **{**info, **change}))
        result = self.restore()["60"]["probes"]
        self.assertEqual({k: v["sent"] for k, v in result.items()},
                         {"cf": 300, "google": 300, "ap": 180, "ap6": 180})

    def test_legacy_dns_booleans_retain_the_single_observed_query(self):
        self.append(self.sample(self.now - 60, dns={"openwrt": {"ok": True, "elapsed_ms": 5},
                                                    "google": {"ok": False}, "cloudflare": {"ok": None}}))
        dns = self.restore()["5"]["dns"]
        self.assertEqual((dns["openwrt"]["sent"], dns["openwrt"]["received"],
                          dns["openwrt"]["elapsed_ms"]), (1, 1, 5))
        self.assertEqual((dns["google"]["sent"], dns["google"]["received"]), (1, 0))
        self.assertNotIn("cloudflare", dns)

    def test_merge_on_storage_recovery_then_skip_future_rows_on_clock_rollback(self):
        self.live.update(self.sample(self.now - 120))
        self.live.restore(None, self.profile, self.now)
        self.append(self.sample(self.now - 120, probes={"cf": reading(received=0), "google": reading()}))
        self.append(self.sample(self.now - 60))
        self.append(self.sample(self.now + 5))
        self.assertEqual(self.restore()["60"]["probes"]["cf"]["received"], 120)
        self.assertEqual(self.restore(self.now - 70)["60"]["minutes"], 1)
        self.assertEqual(self.restore(self.now + 5)["60"]["minutes"], 3)
        self.assertEqual(self.restore(self.now + 3600)["60"]["minutes"], 0)

    def test_revisit_on_clock_catchup_skips_only_the_newly_appended_row(self):
        # Old records are out of order, including one at exactly the time
        # the returning collector will deliver its next sample.
        for offset in (30, 90, 60):
            row = self.sample(self.now + offset)
            row["probes"]["cf"]["received"] = 59
            self.append(row)
        self.assertEqual(self.restore()["60"]["minutes"], 0)
        self.assertEqual(self.live.revisit_at, self.now + 30)
        current = self.sample(self.now + 60)
        self.append(current)
        self.live.restore(self.history, self.profile, current["ts"], skip_last=True)
        self.assertEqual(self.live.revisit_at, self.now + 90)
        cf = self.live.update(current)["60"]["probes"]["cf"]
        self.assertEqual((cf["received"], cf["sent"]), (178, 180))
        cf = self.restore(self.now + 90)["60"]["probes"]["cf"]
        self.assertEqual((cf["received"], cf["sent"]), (237, 240))
        self.assertIsNone(self.live.revisit_at)

    def test_torn_oversized_and_malformed_records_are_ignored(self):
        path = self.path(self.now)
        self.append(self.sample(self.now - 120, pad="x" * 100000))
        self.append(self.sample(self.now - 60, pad="x" * 300000))
        self.append(self.sample(self.now - 45, probes=None))
        self.append(self.sample(self.now - 30, dns6="invalid", probes={
            "cf": reading(received=99), "google": reading(rtt_samples={"invalid": 1})}))
        with path.open("ab") as stream:
            stream.write(b"[\xff\ninvalid\n[]\n" + json.dumps(self.sample(self.now)).encode())
        data = self.restore()["60"]
        self.assertEqual(data["minutes"], 2)
        self.assertEqual(data["probes"]["cf"]["sent"], 60)
        self.assertEqual(data["probes"]["google"]["rtt_samples"], 60)
        self.assertEqual(data["probes"]["google"]["sent"], 120)

    def test_recovery_is_bounded_and_skips_symlinks_and_impossible_dates(self):
        old, current = self.now - 60, self.now
        self.append(self.sample(old))
        self.append(self.sample(current))
        with patch("netdiag.windows.MAX_ROWS", 1):
            self.assertEqual(self.restore()["60"]["minutes"], 1)
            self.assertIn(current, self.live.batches)
        self.live = LiveWindows()
        with patch("netdiag.windows.MAX_TAIL", 32):
            self.assertTrue(self.restore()["60"]["initial"])
        path = self.path(self.now)
        other = path.rename(self.history / "unrelated")
        path.symlink_to(other)
        self.assertEqual(self.restore()["5"]["minutes"], 0)
        for now in (-1, None, float("nan"), 10**200):
            self.live.restore(self.history, self.profile, now)
        self.assertEqual(self.live.batches, {})
