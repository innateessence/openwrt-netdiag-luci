import base64
import json
import unittest
import zlib

from netdiag import insights, native


class InsightsTests(unittest.TestCase):
    def test_reachability_does_not_assume_silence_is_an_outage(self):
        row = dict(wan_interface="wan", ts=86400, probes={})
        ping = dict(sent=10, received=0)
        row["probes"] = dict(cf=ping, google=ping)
        self.assertEqual(insights.verdict(row, "wan", False), 2)
        self.assertEqual(insights.verdict(row, "wan", True), 0)
        self.assertEqual(insights.verdict(row, "other", False), 0)
        self.assertEqual(insights.verdict(dict(row, https_fallback=1), "wan", False), 1)
        self.assertEqual(insights.verdict(dict(row, startup=True), "wan", False), 0)
        self.assertEqual(insights.verdict(dict(row, probes={"cf": ping}), "wan", False), 0)

    def test_success_is_independent_of_target_order(self):
        no_route = dict(wan_interface="wan", route4=False, route6=False, probes={})
        self.assertEqual(insights.verdict(no_route, "wan", False), 2)
        self.assertEqual(insights.verdict(no_route, "wan", True), 0)
        ok = dict(sent=5, received=1)
        for target in ("cf", "google"):
            self.assertEqual(insights.verdict({"wan_interface":"wan", "probes":{target: ok}}, "wan", False), 1)
        self.assertEqual(insights.verdict({"wan_interface":"wan","https_fallback":1}, "wan", False), 1)

    def test_partial_batch_cannot_erase_an_observation_in_the_same_minute(self):
        slots = bytearray(insights.DAY_MINUTES)
        success = dict(sent=60, received=60)
        failure = dict(sent=60, received=0)
        insights.record(slots, dict(ts=60, wan_interface="wan", probes={"cf": success,
                        "cf6": failure, "google6": failure}), "wan")
        insights.record(slots, dict(ts=63, wan_interface="wan", probes={"cf6": success}), "wan")
        insights.record(slots, dict(ts=65, wan_interface="other", probes={"cf": success}), "wan")
        insights.record(slots, dict(ts=69, wan_interface="wan", startup=True, probes={
                        "cf": failure, "google": failure}), "wan")
        self.assertEqual(slots[1], insights.UP + 4 * insights.UP)

    def test_midnight_and_gaps_split_runs(self):
        days = [(0, "0"*1438+"22"), (1, "616220"+"0"*1434)]
        data = insights.availability(days, 86400 + 240)
        summary = {k: data["4"]["1"][k] for k in ("known", "missing", "lost", "outages", "longest")}
        self.assertEqual(summary, dict(known=7, missing=1433, lost=6, outages=2, longest=3))
        self.assertEqual(data["6"]["30"]["known"], 2)
        self.assertEqual(data["6"]["30"]["lost"], 0)
        days = [(0, "0"*1438+"22"), (1, "606220"+"0"*1434)]
        self.assertEqual(insights.availability(days, 86400+240)["4"]["1"]["missing"], 1434)

    def test_segments_count_coverage_and_outage_onsets_independently(self):
        at = 3 * 86400 - 1
        packed = "0" * 28 + "6aa065" + "0" * (1440 - 34)
        data = insights.availability([(2, packed)], at)
        first, second = data["4"]["1"]["segments"][:2]
        start = 2 * 86400
        self.assertEqual(first, dict(start=start, end=start + 1800, known=2, missing=28,
                                     lost=2, first_outage=start + 28 * 60))
        self.assertEqual(second, dict(start=start + 1800, end=start + 3600, known=3,
                                      missing=27, lost=2, first_outage=start + 32 * 60))
        first, second = data["6"]["1"]["segments"][:2]
        self.assertEqual((first["lost"], first["first_outage"]), (1, start + 29 * 60))
        self.assertEqual((second["lost"], second["first_outage"]), (1, None))
        for family in data.values():
            for length, count in ((1, 48), (7, 42), (30, 60)):
                window = family[str(length)]
                segments = window["segments"]
                self.assertEqual(len(segments), count)
                self.assertEqual(segments[0]["start"], at + 1 - length * 86400)
                self.assertEqual(segments[-1]["end"], at + 1)
                for metric in ("known", "missing", "lost"):
                    self.assertEqual(sum(s[metric] for s in segments), window[metric])

    def test_cold_and_corrupt_minute_cache_is_unobserved(self):
        at = 31 * 86400 + 42
        days = [(29, "f"), (30, "5" * 1439 + "x"), (31, "０" * 1440)]
        data = insights.availability(days, at)
        for family in data.values():
            for window in family.values():
                self.assertEqual(window["known"], 0)
                self.assertEqual(window["lost"], 0)
                self.assertEqual(window["segments"][-1]["end"], at - 42 + 60)

    def test_target_counts_keep_matches_gaps_partial_loss_and_no_address(self):
        cutoff = 8 * 86400 + 27
        profile = dict(native.DEFAULTS, access_point_ipv4="192.0.2.5")
        root = dict(wan_interface=profile["wan_interface"], lan_bridge=profile["lan_bridge"],
                    ap_id=profile["access_point_ipv4"])
        good = {"sent": 60, "received": 60}
        mixed = {"sent": 60, "received": 57}
        nodata = {"sent": 0, "received": 0, "nodata": 6}
        previous, today = insights.TargetDay(), insights.TargetDay()
        previous.record(dict(root, ts=cutoff - 60, probes={"cf": good, "ap": good}), profile)
        today.record(dict(root, ts=cutoff - 5, probes={"cf": mixed}), profile)
        today.record(dict(root, ts=cutoff, probes={"cf": good, "cf6": mixed},
                          dns={"openwrt": {"ok": True}, "google": {"ok": False}, "cloudflare": {"ok": None}},
                          dns6={"openwrt": nodata, "google": {"sent": 4, "received": 2, "nodata": 2}}), profile)
        today.record(dict(root, ts=cutoff, wan_interface="eth-other", lan_bridge="other",
                          probes={"google": good, "ap": good}), profile)
        today.record(dict(root, ts=cutoff + 60, probes={"cf": good}), profile)
        data = insights.target_windows([(7, previous.packed()), (8, today.packed())], cutoff)
        self.assertEqual(set(data), set(map(str, native.INTERVAL_CHOICES["rolling_minutes"])))
        one = data["1"]
        self.assertEqual(one["start"], cutoff - 27)
        self.assertEqual(one["probes"]["cf"], [[120, 117, 0, 0]])
        self.assertEqual(one["probes"]["cf6"], [[60, 57, 0, 0]])
        self.assertEqual(one["probes"]["google"], [[0, 0, 0, 1]])
        self.assertEqual(one["probes"]["ap"], [[0, 0, 0, 1]])
        self.assertEqual(one["dns"]["openwrt"], [[1, 1, 0, 0]])
        self.assertEqual(one["dns"]["google"], [[1, 0, 0, 0]])
        self.assertEqual(one["dns"]["cloudflare"], [[0, 0, 0, 1]])
        self.assertEqual(one["dns6"]["openwrt"], [[0, 0, 6, 0]])
        self.assertEqual(one["dns6"]["google"], [[4, 2, 2, 0]])
        self.assertEqual(one["dns6"]["cloudflare"], [[0, 0, 0, 1]])
        self.assertEqual(data["5"]["probes"]["cf"][-2:], [[60, 60, 0, 0], [120, 117, 0, 0]])
        for duration, span in ((10080, 10021), (43200, 43021)):
            window = data[str(duration)]
            self.assertEqual(window["start"], cutoff - 27 + 60 - span * 60)
            bins = window["probes"]["cf"]
            self.assertEqual(len(bins), 30)
            self.assertEqual(bins[0], [0, 0, 0, span // 30])
            self.assertEqual(bins[-1], [180, 177, 0, span - 29 * span // 30 - 2])
        self.assertLess(len(json.dumps(data, separators=(",", ":"))), 64 * 1024)

    def test_archived_target_bands_start_at_bucket_boundary_and_clip_current_bucket(self):
        through = 10 * 86400 + 3 * 3600 + 17 * 60 + 50
        week_start = 3 * 86400 + 4 * 3600
        archived, today = insights.TargetDay(), insights.TargetDay()
        ping = {"sent": 60, "received": 59}
        profile = native.DEFAULTS
        for at in (week_start - 60, week_start):
            archived.record(dict(ts=at, probes={"cf": ping}), profile)
        for at in (through, through + 60):
            today.record(dict(ts=at, probes={"cf": ping}), profile)
        result = insights.target_windows([(3, archived.packed()), (10, today.packed())], through)
        week = result["10080"]
        self.assertEqual(week["start"], week_start)
        bins = week["probes"]["cf"]
        self.assertEqual(sum(part[0] for part in bins), 120)
        self.assertEqual(sum(part[3] for part in bins), 10080 - 42 - 2)
        self.assertEqual(bins[0][:3], [60, 59, 0])
        self.assertEqual(bins[-1][:3], [60, 59, 0])
        self.assertEqual(result["360"]["start"], through // 300 * 300 - (360 - 5) * 60)
        self.assertEqual(result["60"]["start"], (through // 60 - 59) * 60)

    def test_target_cache_rejects_corrupt_and_oversized_day_counts(self):
        for packed in (None, "not encoded", "a" * (insights.TARGET_TEXT_LIMIT + 1),
                       base64.b64encode(zlib.compress(bytes(insights.TARGET_BYTES + 1))).decode()):
            with self.subTest(value_type=type(packed)):
                result = insights.target_windows([(0, packed)], 60)
                self.assertEqual(result["1"]["probes"]["cf"], [[0, 0, 0, 1]])

    def test_passive_comparison_requires_sufficient_synchronous_observations(self):
        self.assertEqual(insights.load_latency({}, 100)["state"], "unconfigured")
        rows = []
        for t in range(40):
            row = [t]+[float('nan')]*20
            row[1:3] = [5, 7] if t < 10 else [18, 22]
            row[13:15] = [10 if t < 20 else 100, 2 if t < 10 or 20 <= t < 29 else 10]
            rows.append(row)
        data = insights.summarize_load(rows, 42, 100, 10)
        self.assertEqual(data["4"]["idle"], {"n": 10, "ms": 6})
        self.assertEqual(data["4"]["up"]["ms"], 20)
        self.assertEqual(data["4"]["down"], {"n": 9, "ms": None})
        self.assertEqual(data["6"]["idle"]["n"], 0)
