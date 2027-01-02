"""Check that router display choices are independent, validated and merged safely."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from netdiag import controller, native, preferences


def request(changes, **expected):
    return {"changes": changes, "expected": {key: expected.get(key) for key in changes}}


class PreferencesTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.enterContext(patch.multiple(native, CONFIG=root / "etc/config.json", RUNTIME=root / "runtime"))
        self.enterContext(patch.object(native, "secure_config_dir", side_effect=lambda: native.CONFIG.parent.mkdir(exist_ok=True)))
        self.enterContext(patch.object(native, "private_dir", side_effect=lambda path: path.mkdir(exist_ok=True)))
        native.secure_config_dir()
        native.private_dir(native.RUNTIME)
        self.profile = dict(native.DEFAULTS, enabled=True, rolling_minutes=60, traffic_auto_base="bytes")
        native.atomic(native.CONFIG, json.dumps(self.profile))

    def test_display_patch_leaves_live_files_service_and_profile_untouched(self):
        report = native.RUNTIME / "port-series.bin"
        report.write_bytes(b"history")
        original = native.CONFIG.read_bytes()
        with patch.object(controller, "stop") as stop, patch.object(native, "check_device") as device:
            saved = controller.apply(self.profile, display_patch=request({"summaryMinutes": 720, "linkUnit": "auto-bytes"}))
        self.assertEqual(saved, {"summaryMinutes": 720, "linkUnit": "auto-bytes"})
        stop.assert_not_called()
        device.assert_not_called()
        self.assertEqual(report.read_bytes(), b"history")
        self.assertEqual(native.CONFIG.read_bytes(), original)
        self.assertEqual(preferences.path().stat().st_mode & 0o777, 0o600)

    def test_stale_writes_merge_disjoint_keys_and_reject_overlaps_atomically(self):
        preferences.update(request({"summaryMinutes": 60, "interfaceRefreshSeconds": 0}))
        prefs = preferences.update(request({"usageRange": "billing", "usageBillingDay": 31}))
        self.assertEqual(prefs, {"summaryMinutes": 60, "interfaceRefreshSeconds": 0,
                                 "usageRange": "billing", "usageBillingDay": 31})
        before = preferences.path().read_bytes()
        with self.assertRaises(preferences.ConflictError):
            preferences.update(request({"trafficUnit": "Gb/s", "summaryMinutes": 15}))
        self.assertEqual(preferences.path().read_bytes(), before)
        self.assertEqual(preferences.update(request({"summaryMinutes": 60})), prefs)
        self.assertEqual(preferences.path().read_bytes(), before)
        self.assertNotIn("summaryMinutes", preferences.update(request({"summaryMinutes": None}, summaryMinutes=60)))

    def test_invalid_fields_never_create_a_file(self):
        for key, value in (("summaryMinutes", True), ("dnsMinutes", 25), ("performanceMinutes", None),
                           ("reliabilityDays", 2), ("reliabilityDays", "7"), ("reliabilityDays", True),
                           ("usageRange", 43200), ("usageBillingDay", 32), ("trafficUnit", "Auto"),
                           ("trafficUnit", "binary-MB/s"), ("linkUnit", "kib/s"),
                           ("interfaceRefreshSeconds", 4), ("history_dir", "/etc")):
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                preferences.update(request({key: value}))
        self.assertFalse(preferences.path().exists())

    def test_reliability_range_persists_without_changing_other_ranges(self):
        preferences.update(request({"performanceMinutes": 60, "usageRange": "week"}))
        previous = None
        for days in (7, 30, 1):
            preferences.update(request({"reliabilityDays": days}, reliabilityDays=previous))
            self.assertEqual(json.loads(preferences.path().read_text()), {
                "reliabilityDays": days, "performanceMinutes": 60, "usageRange": "week"})
            previous = days

    def test_all_rate_formats_and_scales_can_be_saved_for_traffic_and_links(self):
        before = None
        self.assertEqual(len(set(preferences.UNITS)), 24)
        for unit in preferences.UNITS:
            changes = {"trafficUnit": unit, "linkUnit": unit}
            self.assertEqual(preferences.update(request(changes, trafficUnit=before, linkUnit=before)), changes)
            before = unit

    def test_combined_profile_save_stops_before_service_when_display_changed_elsewhere(self):
        preferences.update(request({"dnsMinutes": 360}))
        patch_request = request({"dnsMinutes": 720})
        with patch.object(controller, "stop") as stop, self.assertRaises(preferences.ConflictError):
            controller.apply(dict(self.profile, wan_expected_mbps=2500), display_patch=patch_request)
        stop.assert_not_called()
        self.assertEqual(native.read_config(), self.profile)

    def test_combined_profile_save_restores_previous_display_if_retiring_reports_fails(self):
        preferences.update(request({"dnsMinutes": 360}))
        patch_request = request({"dnsMinutes": 720}, dnsMinutes=360)
        with patch.object(controller, "running_pids"), patch.object(controller, "stop"), \
                patch.object(controller, "start"), patch.object(native, "check_device"), \
                patch.object(controller, "retire_reports", side_effect=OSError("Could not retire reports")), \
                self.assertRaisesRegex(OSError, "Could not retire reports"):
            controller.apply(dict(self.profile, wan_expected_mbps=2500), display_patch=patch_request)
        self.assertEqual(native.read_config(), self.profile)
        self.assertEqual(json.loads(preferences.path().read_bytes()), {"dnsMinutes": 360})
