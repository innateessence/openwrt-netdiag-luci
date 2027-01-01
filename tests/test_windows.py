"""Live windows use measured attempts and valid timing pairs from this worker."""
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
            for span in (1, 5, 15, 60):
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
