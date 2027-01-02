"""Regressions for the dashboard tabs, profile migration and live counter path."""

import json
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from netdiag import controller, hosts, native, worker


ROOT = Path(__file__).resolve().parents[1]


class DashboardUpgrade(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        paths = patch.multiple(native, RUNTIME=self.root, CONFIG=self.root / "config.json",
                               NETWORK=self.root / "net", DISK=self.root / "disk")
        paths.start()
        self.addCleanup(paths.stop)
        native.NETWORK.mkdir()

    def test_first_activation_avoids_deleting_an_absent_service(self):
        deadline = time.monotonic() + 10
        with patch.object(controller, "registered_services", return_value={}), \
                patch.object(controller, "service") as action:
            controller.stop(deadline)
            action.assert_not_called()
        # A registered instance can be waiting to respawn without a live PID.
        with patch.object(controller, "registered_services", return_value={"netdiag": {}}), \
                patch.object(controller, "service", side_effect=OSError("failed")):
            with self.assertRaisesRegex(OSError, "failed"):
                controller.stop(deadline)

    def test_old_configuration_migrates_without_losing_active_incidents(self):
        data = self.root / "data"
        data.mkdir()
        legacy = {key: value for key, value in native.DEFAULTS.items() if key in native.OLD_FIELDS}
        legacy.update(min_free_mib=4096, enabled=True, lan_uplink="lan2", storage="disk",
                      monitored_interfaces=["eth0", "lan2", "lan1"])
        native.CONFIG.write_text(json.dumps(legacy))
        (data / "profile.sha256").write_text(native.fingerprint(legacy))
        state = {"active": {"wan": {"since": 10, "message": "Down"}}, "seq": 0, "events": []}
        (data / "state.json").write_text(json.dumps(state))
        native.initialize_profile()
        profile = native.read_config()
        self.assertEqual(profile["monitored_interfaces"], legacy["monitored_interfaces"])
        self.assertEqual(profile["lan_uplink"], "lan2")
        self.assertEqual(profile["retention_count"], 30)
        self.assertIsNone(profile["retention_bytes"])
        self.assertTrue(profile["enabled"])
        self.assertNotIn("min_free_mib", profile)
        self.assertEqual({key: profile[key] for key in native.V03_DEFAULTS}, native.V03_DEFAULTS)
        worker.prepare_state(profile, data)
        edited = dict(profile, port_names={"lan2": "Living room AP"}, retention_count=None)
        worker.prepare_state(edited, data)
        self.assertNotEqual(native.fingerprint(profile), native.fingerprint(edited))
        self.assertEqual(worker.read_object(data / "state.json"), state)
        native.CONFIG.write_text(json.dumps(edited))
        native.initialize_profile()
        self.assertEqual(native.read_config(), edited)
        native.CONFIG.write_bytes(b"{bad")
        native.initialize_profile()
        self.assertEqual(native.CONFIG.read_bytes(), b"{bad")

    def test_disk_migration_survives_reboot_before_first_sample(self):
        runtime = self.root / "tmp"
        runtime.mkdir()
        native.DISK.mkdir()
        profile = dict(native.DEFAULTS, enabled=True, storage="disk", lan_uplink="lan2",
                       monitored_interfaces=["eth0", "lan2"], retention_bytes=None, retention_count=30)
        legacy = {k: v for k, v in profile.items() if k in native.OLD_FIELDS}
        legacy["min_free_mib"] = 512
        event = dict(seq=1, ts=10, since=10, message="Down", key="wan", action="open")
        state = {"active": {"wan": {"since": 10, "message": "Down"}}, "seq": 1, "events": [event]}
        checkpoint = native.DISK / "checkpoint.json"
        original = json.dumps({"profile": native.fingerprint(legacy), "state": state})
        checkpoint.write_text(original)
        with patch.object(native, "RUNTIME", runtime):
            # Disabled during upgrade, then re-enabled after /tmp is lost.
            native.CONFIG.write_text(json.dumps(dict(legacy, enabled=False)))
            native.initialize_profile()
            self.assertEqual(native.read_config(), dict(profile, enabled=False))
            self.assertFalse((runtime / "migration.json").exists())
            native.initialize_profile()
            data = runtime / "data"
            data.mkdir()
            worker.prepare_state(profile, data)
            self.assertEqual(worker.read_object(data / "state.json"), state)
            # A changed measurement profile can inherit only the event log.
            worker.prepare_state(dict(profile, wan_expected_mbps=1000), data)
            self.assertEqual(worker.read_object(data / "state.json"), worker.journal(state))
            # The worker can publish a live sample before the disk is ready.
            pending = runtime / "pending"
            pending.mkdir()
            worker.prepare_state(profile, pending, disk_available=False)
            (pending / "state.json").write_text(json.dumps({"seq": 0, "events": [], "active": {}}))
            worker.prepare_state(profile, pending)
            self.assertEqual(worker.read_object(pending / "state.json"), state)
            self.assertEqual(checkpoint.read_text(), original)

    def test_upgrade_from_v020_recovers_only_verified_legacy_checkpoints(self):
        profile = dict(native.DEFAULTS, enabled=True, storage="disk", lan_uplink="lan2",
                       monitored_interfaces=["eth0", "lan2"], retention_bytes=None, retention_count=30)
        native.DISK.mkdir()
        state = {"active": {"wan": {"since": 10, "message": "Down"}}, "seq": 0, "events": []}
        for floor, has_marker, restores in [(512, True, True), (4096, False, True), (512, False, False)]:
            with self.subTest(floor=floor, marker=has_marker), tempfile.TemporaryDirectory() as base, \
                    patch.object(native, "RUNTIME", Path(base)):
                native.migration_path(profile).unlink(missing_ok=True)
                native.CONFIG.write_text(json.dumps({k: v for k, v in profile.items() if k in native.V02_FIELDS}))
                legacy = {k: v for k, v in profile.items() if k in native.OLD_FIELDS}
                legacy["min_free_mib"] = floor
                old = native.fingerprint(legacy)
                (native.DISK / "checkpoint.json").write_text(json.dumps({"profile": old, "state": state}))
                marker = native.RUNTIME / "migration.json"
                if has_marker:
                    marker.write_text(json.dumps({"old": old, "new": native.measurement_id(profile)}))
                native.initialize_profile()
                self.assertEqual(native.read_config(), profile)
                marker.unlink(missing_ok=True)
                worker.prepare_state(profile, native.RUNTIME)
                restored = worker.read_object(native.RUNTIME / "state.json")
                self.assertEqual(restored, state if restores else worker.journal(state))

    def test_v02_profile_preserves_history_and_measurement_identity(self):
        previous = dict(enabled=True, storage="disk", wan_interface="eth6", lan_bridge="br-lan",
                        lan_uplink="eth0", monitored_interfaces=["eth6", "eth0", "eth1"],
                        wan_expected_mbps=10000, lan_expected_mbps=2500, access_point_ipv4=None,
                        speedtest_enabled=True, nvme_controller="nvme0", port_names={"eth0": "AP"},
                        retention_bytes=10000000000, retention_count=3, retention_unit="months")
        identity = native.fingerprint({key: value for key, value in previous.items()
                                       if key not in {"port_names", "retention_count", "retention_bytes", "retention_unit"}})
        native.CONFIG.write_text(json.dumps(previous))
        history = native.DISK / "history"
        history.mkdir(parents=True)
        saved = history / "2027-01-01.jsonl"
        saved.write_bytes(b'{"ts":1798761600}\n')
        state = {"active": {"wan": {"since": 10, "message": "Down"}}, "seq": 0, "events": []}
        checkpoint = native.DISK / "checkpoint.json"
        encoded = json.dumps({"profile": identity, "state": state})
        checkpoint.write_text(encoded)
        native.initialize_profile()
        current = native.read_config()
        self.assertEqual(current, dict(previous, **native.V04_DEFAULTS, traffic_auto_base="bits", ping_interval=1,
                                       dns_interval=10, rolling_minutes=5, metric_days={}))
        self.assertEqual(native.measurement_id(current), identity)
        self.assertEqual(saved.read_bytes(), b'{"ts":1798761600}\n')
        self.assertEqual(checkpoint.read_text(), encoded)
        changed = dict(current, traffic_auto_base="bytes", ping_interval=12, dns_interval=60,
                       rolling_minutes=15, metric_days={"latency": 1, "dns": 3})
        self.assertEqual(native.measurement_id(changed), identity)
        self.assertNotEqual(native.fingerprint(current), native.fingerprint(changed))
        data = self.root / "data"
        data.mkdir()
        worker.prepare_state(changed, data)
        self.assertEqual(worker.read_object(data / "state.json"), state)
        native.CONFIG.write_text(json.dumps(changed))
        with patch.object(native, "atomic", side_effect=AssertionError("Rewrote a current profile")):
            native.initialize_profile()
        self.assertEqual(native.read_config(), changed)

    def test_invalid_or_partial_profile_never_silently_migrates(self):
        old = {k: v for k, v in native.DEFAULTS.items() if k in native.V02_FIELDS}
        for value in (dict(old, retention_bytes=-1), dict(old, ping_interval=1),
                      dict(old, unknown=1), dict(native.DEFAULTS, metric_days={"dns": 0})):
            with self.subTest(keys=value.keys()):
                original = json.dumps(value).encode()
                native.CONFIG.write_bytes(original)
                native.initialize_profile()
                self.assertEqual(native.CONFIG.read_bytes(), original)
                with self.assertRaises(ValueError):
                    native.read_config()

    def test_interval_and_metric_validation(self):
        for key, choices in (("ping_interval", [1, 2, 5, 12]), ("dns_interval", [5, 10, 30, 60]),
                             ("rolling_minutes", [1, 5, 10, 15, 30, 60, 360, 720, 1440, 4320, 10080, 43200])):
            for value in choices:
                profile = native.validate(dict(native.DEFAULTS, **{key: float(value)}))
                self.assertIs(type(profile[key]), int)
                self.assertEqual(profile[key], value)
            for value in (None, "5", True, 0, 5.5, 4):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    native.validate(dict(native.DEFAULTS, **{key: value}))
        valid = {"latency": 1, "jitter": 30, "loss": 365000, "dns": 3.0}
        normalized = native.validate(dict(native.DEFAULTS, metric_days=valid))
        self.assertEqual(normalized["metric_days"], valid)
        self.assertIs(type(normalized["metric_days"]["dns"]), int)
        for invalid in (None, [], 3, {"other": 1}, {"latency": 0}, {"jitter": -1}, {"loss": 365001},
                        {"dns": False}, {"dns": "5"}, {"dns": 1.5}, {"dns": None}):
            with self.subTest(metric_days=invalid), self.assertRaises(ValueError):
                native.validate(dict(native.DEFAULTS, metric_days=invalid))
        for invalid in ("Bits", None, True, "MB/s", []):
            with self.subTest(traffic_auto_base=invalid), self.assertRaises(ValueError):
                native.validate(dict(native.DEFAULTS, traffic_auto_base=invalid))

    def test_optional_lan_and_all_discovered_interfaces(self):
        names = {"eth0", "lo", "br-lan", "lan1", "wlan0", "eth0.50", "wg0"}
        for name in names:
            (native.NETWORK / name).mkdir()
        with patch.object(native, "get_uci", side_effect=["eth0", "br-lan", "eth0"]), \
                patch.object(native.shutil, "which", return_value="found"):
            native.initialize_profile()
            profile = native.read_config()
            self.assertEqual(set(profile["monitored_interfaces"]), names)
            self.assertFalse(profile["lan_uplink"])
            wan_only = dict(profile, monitored_interfaces=["eth0"], lan_bridge="")
            native.check_device(native.validate(wan_only))
        for changes in ({"retention_bytes": True}, {"retention_unit": "fortnights"},
                        {"retention_count": -1}, {"port_names": {"eth0": "bad\nname"}},
                        {"port_names": {"bad/port": "bad"}}, {"port_names": {"eth0": "X" * 65}}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                native.validate(dict(profile, **changes))

    def test_multiple_learned_hosts_and_luci_name_precedence(self):
        bridge = native.NETWORK / "br-lan"
        port = bridge / "brif/lan1"
        port.mkdir(parents=True)
        (port / "port_no").write_text("0x101")
        leases = self.root / "leases"
        leases.write_text("0 00:11:22:33:44:55 192.0.2.1 old *\n"
                          "0 00:11:22:33:44:66 192.0.2.2 laptop *\n"
                          "1 00:11:22:33:44:77 192.0.2.3 expired *\n")
        arp = self.root / "arp"
        arp.write_text("192.0.2.2 0x1 0x2 00:11:22:33:44:66 * eth2\n")
        records = [(0x55, 0), (0x66, 0), (0x77, 0), (0x88, 1)]
        (bridge / "brforward").write_bytes(b"".join(
            hosts.FDB.pack(bytes.fromhex("0011223344") + bytes([tail]), 1, local, 1)
            for tail, local in records))
        hints = {"00:11:22:33:44:55": {"name": "access-point"},
                 "00:11:22:33:44:88": {"name": "self"}}
        with patch.object(subprocess, "run") as query:
            query.return_value.stdout = json.dumps(hints)
            result = hosts.port_hostnames(native.NETWORK, ["lan1", "eth2", "lo"], leases=leases, arp=arp)
            self.assertEqual(result, {"lan1": ["access-point", "laptop"], "eth2": ["laptop"]})
            query.side_effect = subprocess.TimeoutExpired("ubus", 2)
            fallback = hosts.port_hostnames(native.NETWORK, ["lan1"], leases=leases, arp=arp)
            self.assertEqual(fallback["lan1"], ["laptop", "old"])

    def test_live_readings_include_only_selected_interfaces(self):
        source = self.root / "netdev"
        source.write_text("header\neth0: 125 1 2 3 4 5 6 7 250 9 10 11 12 13 14 15\n"
                          "lo: 22 0 0 0 0 0 0 0 33\n")
        readings = worker.counters(native.DEFAULTS, source)
        self.assertEqual(readings["ports"], {"eth0": {"rx_bytes": 125, "tx_bytes": 250}})
        self.assertEqual(readings["profile"], native.DEFAULTS)

    def test_single_menu_with_dashboard_first_and_read_only_traffic(self):
        share = ROOT / "package/files/usr/share"
        menu = json.loads((share / "luci/menu.d/luci-app-netdiag-native.json").read_text())
        parent = "admin/status/netdiag-app"
        self.assertEqual(set(menu), {parent, parent + "/dashboard", parent + "/settings"})
        self.assertEqual(menu[parent]["title"], "Diagnostic Dashboard")
        self.assertEqual(menu[parent]["action"], {"type": "firstchild", "preferred": "dashboard"})
        self.assertLess(menu[parent + "/dashboard"]["order"], menu[parent + "/settings"]["order"])
        acl = json.loads((share / "rpcd/acl.d/luci-app-netdiag-native.json").read_text())
        files = acl["luci-app-netdiag-native"]["read"]["file"]
        self.assertEqual(files["/tmp/netdiag-app/traffic.json"], ["read"])
