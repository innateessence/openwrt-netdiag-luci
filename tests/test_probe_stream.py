"""Live outcomes must use observed replies and completed DNS checks."""

from pathlib import Path
import tempfile
import unittest

from netdiag.native import DEFAULTS
from netdiag.probe_stream import ProbeStream


class ProbeStreamTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.current = self.root / "current"
        self.current.mkdir(mode=0o700)
        self.profile = {
            **DEFAULTS, "access_point_ipv4": "192.0.2.3", "access_point_ipv6": "fe80::3",
            "ping_interval": 2, "dns_interval": 5,
        }
        self.stream = ProbeStream(self.profile, self.root)
        self.put("batch", "1000|50000|2|5|eth0|br-lan|192.0.2.3|fe80::3\n")

    def put(self, name, content, *, append=False):
        path = self.current / name
        with path.open("a" if append else "w") as handle:
            handle.write(content)
        path.chmod(0o600)

    def test_live_gap_late_reply_and_jitter_revision(self):
        self.put("cf.start", "50000\n")
        self.put("cf", "64 bytes from 1.1.1.1: seq=0 ttl=63 time=10.5 ms\n")
        self.assertEqual(self.stream.read(1000), [(1000, {4: 10.5, 7: None, 10: 0})])
        self.assertEqual(self.stream.read(1003), [])
        self.put("cf", "64 bytes from 1.1.1.1: seq=2 ttl=63 time=19.5 ms\n", append=True)
        self.assertEqual(self.stream.read(1004), [(1004, {4: 19.5, 7: 9.0, 10: 0})])
        self.assertEqual(self.stream.read(1005), [(1002, {10: 100})])
        self.put("cf", "64 bytes from 1.1.1.1: seq=1 ttl=63 time=13.5 ms\n", append=True)
        self.assertEqual(self.stream.read(1006), [(1002, {4: 13.5, 7: 3.0, 10: 0}), (1004, {7: 6.0})])

    def test_completed_totals_and_unknown_failures(self):
        self.put("cf.start", "50000\n")
        self.put("cf", "ping: permission denied\n")
        self.put("google.start", "50000\n")
        self.put("google", "2 packets transmitted, 1 packets received\n")
        self.put("cf6.start", "50000\n")
        self.put("cf6", "2 packets transmitted, 0 packets received\n")
        self.assertEqual(self.stream.read(1059), [(1000, {26: 100}), (1002, {26: 100})])
        self.assertEqual(self.stream.read(1060), [])

    def test_ap_dual_stack_iputils_and_duplicate_busybox(self):
        self.put("ap.start", "50000\n")
        self.put("ap", "64 bytes from 192.0.2.3: icmp_seq=1 ttl=63 time=1.2 ms\n")
        self.put("ap6.start", "50102\n")
        self.put("ap6", "64 bytes from fe80::3: seq=0 ttl=63 time=0.200 ms\n"
                        "64 bytes from fe80::3: seq=0 ttl=63 time=12.2 ms (DUP!)\n"
                        "64 bytes from fe80::3: seq=1 ttl=63 time=1.8 ms")
        self.assertEqual(self.stream.read(1003), [
            (1000, {6: 1.2, 9: None, 12: 0}), (1001, {36: .2, 37: None, 38: 0}),
        ])
        self.put("ap6", "\n", append=True)
        self.assertEqual(self.stream.read(1003), [(1003, {36: 1.8, 37: 1.6, 38: 0})])

    def test_dns_keeps_submillisecond_results_and_distinguishes_failures(self):
        self.put("openwrt.txt", "Name: openwrt.org\nAddress: 192.0.2.1\n")
        self.put("openwrt", "0 501.09 ns:450000\n")
        self.put("google_dns", "1 501.10 ns:2000000000\n")
        self.put("cloudflare.txt", "Name: cloudflare.com\nAddress: 192.0.2.2\n")
        self.put("cloudflare", "0 501.10 ns:0\n")
        self.put("openwrt6", "0 501.09 ns:357123\n")
        self.put("openwrt6.txt", "*** Can't find openwrt.org: No answer\n")
        self.assertEqual(self.stream.read(1004), [(1001, {13: 0.45, 14: -1, 28: None})])

    def test_dns_finish_time_latency_and_failure(self):
        self.put("openwrt.txt", "Address: 127.0.0.1:53\nName: openwrt.org\nAddress: 192.0.2.1\n")
        self.put("openwrt", "0 501.09 501.13")
        self.assertEqual(self.stream.read(1002), [])
        self.put("openwrt", "\n", append=True)
        self.put("google_dns", "1 501.10 502.10\n")
        self.put("cloudflare", "0 501.10 501.10\n")
        self.put("cloudflare.txt", "Name: cloudflare.com\nAddress: 192.0.2.2\n")
        self.put("openwrt6", "1 501.09 502.00\n")
        self.put("openwrt6.txt", "*** Can't find openwrt.org: No answer\n")
        self.assertEqual(self.stream.read(1003), [(1001, {13: 40, 14: -1, 15: 0, 28: None, 35: 33.33})])

    def test_cycle_rotation_mismatch_and_spool_permissions(self):
        self.put("cf.start", "50000\n")
        self.put("cf", "1 packets transmitted, 0 packets received\n")
        self.current.rename(self.root / "previous")
        self.current.mkdir(mode=0o700)
        self.put("batch", "1060|56000|2|5|eth1|br-lan|192.0.2.3|fe80::3\n")
        self.put("cf.start", "56000\n")
        self.put("cf", "64 bytes from 1.1.1.1: seq=0 ttl=63 time=10.5 ms\n")
        self.assertEqual(self.stream.read(1060), [(1000, {10: 100})])
        self.assertEqual(self.stream.read(1061), [])
        self.put("batch", "1060|56000|2|5|eth0|br-lan|192.0.2.3|fe80::3\n")
        self.root.chmod(0o755)
        self.assertEqual(self.stream.read(1061), [])
        self.root.chmod(0o700)
        self.assertEqual(self.stream.read(1061), [(1060, {4: 10.5, 7: None, 10: 0})])

    def rotate(self, epoch, uptime, *, step=2):
        previous = self.root / "previous"
        if previous.exists():
            for path in previous.iterdir():
                path.unlink()
            previous.rmdir()
        self.current.rename(previous)
        self.current.mkdir(mode=0o700)
        self.put("batch", f"{epoch}|{uptime}|{step}|5|eth0|br-lan|192.0.2.3|fe80::3\n")

    def test_ten_warm_minutes_have_600_jitter_and_60_dns_readings(self):
        stream = ProbeStream(dict(self.profile, ping_interval=1, dns_interval=10), self.root)
        series = {}
        for minute in range(11):
            at = 1000 + minute * 60
            # Cross a whole-second wall-clock boundary by 20 milliseconds.
            uptime = 50000 + minute * 6000 - 2 * (minute % 2)
            epoch = at - minute % 2
            if minute:
                self.rotate(epoch, uptime, step=1)
            self.put("batch", f"{epoch}|{uptime}|1|10|eth0|br-lan|192.0.2.3|fe80::3\n")
            self.put("cf.start", f"{uptime}\n")
            self.put("cf", "".join(f"64 bytes from 1.1.1.1: seq={seq} ttl=63 time={5 + seq%2} ms\n"
                                   for seq in range(60)))
            for i in range(6):
                name = f"google_dns.{i}" if i else "google_dns"
                anchor = uptime + i * 1000 - 25 * (i % 2)
                self.put(name, f"0 {anchor//100}.{anchor%100:02d} ns:450000\n")
                self.put(name + ".txt", "Name: google.com\nAddress: 192.0.2.1\n")
            for ts, row in stream.read(at + 59):
                series.setdefault(ts, {}).update(row)
        self.assertIsNone(series[1000][7])
        self.assertEqual([series[t][7] for t in range(1060,1660)], [1] * 600)
        self.assertEqual([series[t][14] for t in range(1060,1660,10)], [0.45] * 60)

    def test_jitter_continues_across_adjacent_one_and_two_second_batches(self):
        for step, epoch in ((1, 1000), (2, 1240)):
            with self.subTest(step=step):
                self.profile["ping_interval"] = step
                stream = ProbeStream(self.profile, self.root)
                uptime = 50000 + (epoch - 1000) * 100
                self.put("batch", f"{epoch}|{uptime}|{step}|5|eth0|br-lan|192.0.2.3|fe80::3\n")
                self.put("cf.start", f"{uptime}\n")
                self.put("cf", f"64 bytes from 1.1.1.1: seq={60 // step - 1} ttl=63 time=10 ms\n")
                self.rotate(epoch + 60, uptime + 6000, step=step)
                self.put("cf.start", f"{uptime + 6000}\n")
                self.put("cf", "64 bytes from 1.1.1.1: seq=0 ttl=63 time=13 ms\n")
                changes = dict(stream.read(epoch + 60))
                self.assertEqual(changes[epoch + 60], {4: 13, 7: 3, 10: 0})
                self.rotate(epoch + 120, uptime + 12000, step=step)
                self.assertNotIn(epoch + 60, dict(stream.read(epoch + 120)))

    def test_late_final_reply_updates_the_next_batch_without_inventing_a_sample(self):
        self.put("cf.start", "50000\n")
        self.put("cf", "64 bytes from 1.1.1.1: seq=28 ttl=63 time=9 ms\n")
        self.rotate(1060, 56000)
        self.put("cf.start", "56000\n")
        self.put("cf", "64 bytes from 1.1.1.1: seq=0 ttl=63 time=13 ms\n")
        self.assertEqual(dict(self.stream.read(1060))[1060], {4: 13, 7: None, 10: 0})
        with (self.root / "previous" / "cf").open("a") as file:
            file.write("64 bytes from 1.1.1.1: seq=29 ttl=63 time=11 ms\n")
        self.assertEqual(self.stream.read(1061), [(1058, {4: 11, 7: 2, 10: 0}), (1060, {7: 2})])

    def test_jitter_does_not_cross_an_outage_delayed_target_or_clock_jump(self):
        self.put("cf.start", "50000\n")
        self.put("cf", "64 bytes from 1.1.1.1: seq=29 ttl=63 time=10 ms\n")
        self.put("google.start", "50000\n")
        self.put("google", "64 bytes from 8.8.8.8: seq=28 ttl=63 time=11 ms\n"
                           "30 packets transmitted, 1 packets received\n")
        self.rotate(1060, 56000)
        self.put("cf.start", "56110\n")
        self.put("cf", "64 bytes from 1.1.1.1: seq=0 ttl=63 time=13 ms\n")
        self.put("google.start", "56000\n")
        self.put("google", "64 bytes from 8.8.8.8: seq=0 ttl=63 time=13 ms\n")
        changes = dict(self.stream.read(1061))
        self.assertEqual(changes[1061], {4: 13, 7: None, 10: 0})
        self.assertEqual(changes[1060], {5: 13, 8: None, 11: 0})
        self.put("google", "64 bytes from 8.8.8.8: seq=29 ttl=63 time=17 ms\n", append=True)
        self.rotate(1124, 62000)
        self.put("google.start", "62000\n")
        self.put("google", "64 bytes from 8.8.8.8: seq=0 ttl=63 time=13 ms\n")
        self.assertEqual(dict(self.stream.read(1124))[1124], {5: 13, 8: None, 11: 0})
