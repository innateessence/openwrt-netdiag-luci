"""Generated netdev accounting commands and worker failover."""

from pathlib import Path
from contextlib import ExitStack
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from netdiag import accounting as acct

PROFILE = {"wan_interface": "eth6", "monitored_interfaces": ["eth6", "eth0", "eth1", "lo"]}
ADDRESSES = """1: lo    inet 127.0.0.1/8 scope host lo
2: eth6    inet 192.168.7.2/24 scope global eth6
2: eth6    inet6 2001:db8::2/64 scope global
3: br-lan    inet 192.168.1.1/24 scope global br-lan
3: br-lan    inet6 2001:db8:12::1/64 scope global
4: guest@eth0    inet 10.7.1.1/24 scope global
"""


class Rules(unittest.TestCase):
    def test_only_locally_attached_subnets_and_router_addresses(self):
        sets = acct.prefixes(ADDRESSES, "eth6")
        self.assertIn("192.168.1.0/24", sets[4])
        self.assertIn("10.7.1.0/24", sets[4])
        self.assertIn("192.168.7.2/32", sets[4])
        self.assertNotIn("192.168.7.0/24", sets[4])
        self.assertNotIn("10.0.0.0/8", sets[4])
        self.assertIn("2001:db8::2/128", sets[6])
        self.assertIn("2001:db8:12::/64", sets[6])
        self.assertIn("ff00::/8", sets[6])
        self.assertIn("224.0.0.0/4", sets[4])
        with self.assertRaises(ValueError):
            acct.prefixes("1: eth6 inet 192.168.7.2/24", "eth6")

    def test_directions_and_device_names(self):
        commands = list(acct.rules(["lan.10", "eth1"], acct.prefixes(ADDRESSES, "eth6"), "marker"))
        text = "\n".join(commands)
        self.assertIn('hook ingress device "lan.10" priority -500', text)
        self.assertIn('hook egress device "eth1" priority 0', text)
        self.assertIn("ip daddr != @local4 counter name wan_p1_rx", text)
        self.assertIn("ip6 saddr != @local6 counter name wan_p0_tx", text)
        self.assertIn("p0_rx counter name all_p0_rx", text)
        self.assertNotRegex(text, r"\b(drop|accept|reject|flush|mark|fw4)\b")
        with self.assertRaises(ValueError):
            list(acct.rules(['bad";'], {}, "marker"))

    def test_only_live_ethernet_devices_excluding_wan(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(acct.native, "NETWORK", Path(temp)):
            for i, name in enumerate(("eth0", "eth6", "lo")):
                root = Path(temp, name)
                root.mkdir()
                (root / "type").write_text("772" if name == "lo" else "1")
                (root / "ifindex").write_text(str(i + 10))
            self.assertEqual(acct.devices(PROFILE), {"eth0": 10})

    def test_nft_counter_text_preserves_large_totals(self):
        output = """table netdev netdiag_luci {
            counter nd_luci_v1_231 {
                packets 0 bytes 0
            }
            counter all_p0_tx {
                packets 1010 bytes 9007199254740993
            }
        }"""
        with patch.object(acct, "run", return_value=output) as run:
            self.assertEqual(acct.counters(), {"nd_luci_v1_231": 0, "all_p0_tx": 9007199254740993})
            run.assert_called_once_with("nft", "-n", "list", "counters", "table", "netdev", acct.TABLE)

    def test_active_flowtable_takes_precedence_over_requested_offload(self):
        with patch.object(acct, "run") as run, patch.object(acct.native, "get_uci", return_value="1") as get_uci:
            run.return_value = "table inet fw4 {\n flowtable ft {\n hook ingress priority 0\n }\n}"
            self.assertFalse(acct.hardware_offload())
            run.return_value = "table inet fw4 {\n flowtable ft {\n flags offload;\n }\n}"
            self.assertTrue(acct.hardware_offload())
            run.side_effect = subprocess.CalledProcessError(1, "nft")
            self.assertTrue(acct.hardware_offload())
            get_uci.side_effect = ["0", "1"]
            self.assertFalse(acct.hardware_offload())


class Lifecycle(unittest.TestCase):
    def setUp(self):
        self.monitor = acct.Accounting(PROFILE)
        self.values = {self.monitor.owner: 0, "wan_p0_rx": 3, "wan_p0_tx": 4,
                       "all_p0_rx": 10, "all_p0_tx": 20}
        mocks = ExitStack()
        self.addCleanup(mocks.close)
        self.clock = mocks.enter_context(patch.object(acct.time, "monotonic", return_value=0))
        self.hardware = mocks.enter_context(patch.object(acct, "hardware_offload", return_value=False))
        self.ports = mocks.enter_context(patch.object(acct, "devices", return_value={"eth0": 12}))
        self.counters = mocks.enter_context(patch.object(acct, "counters", return_value={}))
        self.run = mocks.enter_context(patch.object(acct, "run", return_value=ADDRESSES))

    def test_address_change_preserves_counters_device_change_resets(self):
        self.assertEqual(self.monitor.read(), ({}, None))
        self.assertIn("create table netdev netdiag_luci", self.run.call_args.kwargs["commands"])
        self.counters.return_value = self.values
        current = ({"eth0": (3, 4, 10, 20)}, None)
        self.assertEqual(self.monitor.read(), current)
        self.clock.return_value += acct.RECHECK_SECONDS
        self.run.return_value = ADDRESSES.replace("192.168.1.", "192.168.2.")
        self.assertEqual(self.monitor.read(), current)
        commands = self.run.call_args.kwargs["commands"]
        self.assertIn("flush set netdev netdiag_luci local4", commands)
        self.assertIn("192.168.2.0/24", commands)
        self.assertNotIn("delete table", commands)
        self.clock.return_value += acct.RECHECK_SECONDS
        self.ports.return_value = {"eth0": 37}
        self.assertEqual(self.monitor.read(), ({}, None))
        self.assertIn("delete table netdev netdiag_luci", self.run.call_args.kwargs["commands"])
        self.monitor.close()
        self.assertEqual(self.run.call_args.kwargs["commands"].splitlines(), acct.remove(self.monitor.owner))

    def test_foreign_table_never_replaced(self):
        self.counters.return_value = {"some_other_counter": 0}
        self.run.side_effect = [ADDRESSES, subprocess.CalledProcessError(1, "nft")]
        self.assertEqual(self.monitor.read(), ({}, acct.UNAVAILABLE))
        commands = self.run.call_args.kwargs["commands"]
        self.assertTrue(commands.startswith("create table "))
        self.assertNotIn("delete", commands)

    def test_lost_table_retries_without_stale_counters(self):
        self.monitor.read()
        self.counters.return_value = {self.monitor.owner: 0}
        self.assertEqual(self.monitor.read(), ({}, acct.UNAVAILABLE))
        self.run.reset_mock()
        self.assertEqual(self.monitor.read(), ({}, acct.UNAVAILABLE))
        self.run.assert_not_called()
        self.clock.return_value += acct.RECHECK_SECONDS
        self.assertEqual(self.monitor.read(), ({}, None))

    def test_hardware_offload_and_missing_tool(self):
        self.hardware.return_value = True
        self.assertEqual(self.monitor.read(), ({}, acct.OFFLOAD))
        self.run.assert_not_called()
        self.clock.return_value += acct.RECHECK_SECONDS
        self.hardware.return_value = False
        self.counters.side_effect = FileNotFoundError
        self.assertEqual(self.monitor.read(), ({}, acct.UNAVAILABLE))
