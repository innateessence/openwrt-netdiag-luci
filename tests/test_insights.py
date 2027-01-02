import unittest

from netdiag import insights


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

    def test_midnight_and_gaps_split_runs(self):
        days = [(0, "0"*1438+"22"), (1, "616220"+"0"*1434)]
        data = insights.availability(days, 86400 + 240)
        self.assertEqual(data["4"]["1"], dict(known=7, missing=1433, lost=6, outages=2, longest=3))
        self.assertEqual(data["6"]["30"]["known"], 2)
        self.assertEqual(data["6"]["30"]["lost"], 0)
        days = [(0, "0"*1438+"22"), (1, "606220"+"0"*1434)]
        self.assertEqual(insights.availability(days, 86400+240)["4"]["1"]["missing"], 1434)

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
