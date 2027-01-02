"""Offline ntfy and procd integration. No test sends a message to a public topic."""

import contextlib
import http.client
import io
import json
import os
from pathlib import Path
import socket
import ssl
import tempfile
import threading
import unittest
from unittest.mock import patch

from netdiag import alert_rules, alerts, controller, native, worker

URL = "https://ntfy.sh/unit-test-only"
CHANGE = "a" * 32


def event(seq=1, action="open"):
    return dict(ts=1000 + 60 * seq, seq=seq, key="wan_route", action=action,
                since=1060, message="No IPv4 default route on eth6")


def report(*events):
    return {"host": "router", "ts": 1060, "sample": {"wan_interface": "eth0", "events": list(events)}}


class Alerts(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.enter = stack.enter_context
        root = Path(self.enter(tempfile.TemporaryDirectory()))
        self.enter(patch.multiple(native, RUNTIME=root / "ram", CONFIG=root / "etc/config.json"))
        for directory in (native.RUNTIME, native.CONFIG.parent):
            directory.mkdir(mode=0o700)
        if os.getuid() != 0:
            self.enter(patch.object(native, "secure_config_dir"))
            self.enter(patch.object(native, "private_dir", side_effect=lambda p: p.mkdir(mode=0o700, exist_ok=True)))
        self.profile = dict(native.DEFAULTS, enabled=True)
        native.atomic(native.CONFIG, json.dumps(self.profile))
        alerts.set_destination(URL)
        self.enter(patch.object(alerts, "WAKE", threading.Event()))
        # Keep wall time, timestamps and lock deadlines independent of the test clock.
        self.clock = self.enter(patch.object(alerts, "time", wraps=alerts.time))
        self.clock.monotonic.return_value = 500
        self.enter(patch.object(http.client.HTTPSConnection, "connect", side_effect=AssertionError("network")))

    def stage(self, value):
        native.atomic(native.RUNTIME / "ntfy.input", json.dumps({"id": CHANGE, "url": value}))

    def test_only_new_transitions_and_no_replays(self):
        existing = report()
        existing.update(events=[event()], active={"wan_route": {"since": 1060}})
        alerts.enqueue(existing)
        self.assertFalse(alerts.read_queue()["items"])
        alerts.set_destination("")
        alerts.enqueue(report(event()))
        self.assertFalse(alerts.read_queue()["items"])
        alerts.set_destination(URL)
        alerts.enqueue(report(event(), event(2, "recovered")))
        one, two = alerts.read_queue()["items"]
        self.assertIn("1970-01-01 00:17:40 UTC", one)
        self.assertIn("Incident", one)
        self.assertIn("Recovered after 1m 0s", two)
        self.assertNotIn(URL, json.dumps(alerts.read_queue()))

    def test_fifo_survives_network_errors_restarts_and_recovery_during_send(self):
        alerts.enqueue(report(event()))
        head, = alerts.read_queue()["items"]

        def unavailable(url, body):
            # Enqueue concurrently while POST is in flight. The consumer must
            # never hold the writer lock across a network call.
            alerts.enqueue(report(event(2, "recovered")))
            raise socket.gaierror("No route")

        with patch.object(alerts, "post", side_effect=unavailable):
            self.assertEqual(alerts.deliver(URL), 2)
        self.assertEqual(alerts.status()["pending"], 2)
        self.assertEqual(alerts.status()["state"], "retrying")
        with patch.object(alerts, "post", side_effect=TimeoutError) as post:
            self.assertEqual(alerts.deliver(URL), 2)
            post.assert_not_called()
            for wait in (4, 8, 16, 32, 60, 60):
                self.clock.monotonic.return_value += 60
                self.assertEqual(alerts.deliver(URL), wait)
                post.assert_called_with(URL, head)
                self.assertEqual(alerts.status()["pending"], 2)
        # A new sender retrieves its state from RAM, even after a Settings save.
        self.clock.monotonic.return_value += 60
        with patch.object(alerts, "post", return_value=(True, 0, 200)) as post:
            self.assertEqual(alerts.deliver(URL), 1)
            post.assert_called_once_with(URL, head)
            self.clock.monotonic.return_value += 1
            alerts.deliver(URL)
            self.assertIn("Recovered", post.call_args.args[1])
            self.assertEqual(alerts.status()["pending"], 0)
            alerts.deliver(URL)
            self.assertEqual(post.call_count, 2)

    def test_real_http_parsing_rejects_redirects_rate_limits_and_partial_replies(self):
        # Use HTTPConnection's real request encoder and response parser over a
        # local socket pair. Replace only the TLS socket connection.
        for status, length, sent, retry in (
            (200, 2, True, 0), (201, 2, True, 0), (204, 0, True, 0), (200, 20, False, 0),
            (301, 2, False, 0), (403, 2, False, 0), (429, 2, False, 90), (503, 2, False, 0),
        ):
            with self.subTest(status=status, length=length), contextlib.ExitStack() as stack:
                client, peer = socket.socketpair()
                stack.callback(client.close)
                stack.callback(peer.close)
                client.settimeout(1)
                peer.settimeout(1)
                header = "Retry-After: 90\r\n" if status == 429 else ""
                peer.sendall(f"HTTP/1.1 {status} Reply\r\n{header}Content-Length: {length}\r\n\r\n".encode())
                if length:
                    peer.sendall(b"{}")
                peer.shutdown(socket.SHUT_WR)

                def connect(connection):
                    self.assertEqual(connection.host, "ntfy.sh")
                    self.assertTrue(connection._context.check_hostname)
                    self.assertEqual(connection._context.verify_mode, ssl.CERT_REQUIRED)
                    connection.sock = client

                with patch.object(http.client.HTTPSConnection, "connect", new=connect):
                    self.assertEqual(alerts.post(URL, "test body"), (sent, retry, status))
                request = peer.recv(4096)
                self.assertIn(b"POST /unit-test-only HTTP/1.1", request)
                self.assertIn(b"test body", request)

    def test_rate_limited_response_is_not_lost_or_immediately_retried(self):
        alerts.enqueue(report(event()))
        with patch.object(alerts, "post", return_value=(False, 90, 429)) as post:
            self.assertEqual(alerts.deliver(URL), 90)
            alerts.enqueue(report(event(2, "recovered")))
            self.assertEqual(alerts.deliver(URL), 90)
            self.assertEqual(post.call_count, 1)
        self.assertEqual(alerts.status()["pending"], 2)
        self.assertEqual(alerts.status()["retry_seconds"], 90)
        self.assertEqual(alerts.status()["http_status"], 429)

    def test_full_queue_never_evicts_unacknowledged_items(self):
        records = [event(i) for i in range(1, alerts.CAPACITY + 1)]
        alerts.enqueue(report(*records))
        before = alerts.read_queue()["items"]
        alerts.enqueue(report(event(2000), event(2001)))
        self.assertEqual(alerts.read_queue()["items"], before)
        self.assertEqual(alerts.status()["overflow"], 2)
        with patch.object(alerts, "post", return_value=(True, 0, 200)):
            alerts.deliver(URL)
        queue = alerts.read_queue()
        self.assertEqual(queue["items"][:-1], before[1:])
        self.assertIn("2 additional", queue["items"][-1])
        self.assertEqual(queue["overflow"], 0)

    def test_paused_queue_cannot_be_redirected(self):
        alerts.enqueue(report(event()))
        alerts.set_destination("")
        self.assertEqual(alerts.status()["state"], "paused")
        with self.assertRaisesRegex(ValueError, "another topic"):
            alerts.set_destination(URL + "-changed")
        alerts.set_destination(URL)
        self.assertEqual(alerts.status()["pending"], 1)
        native.atomic(native.CONFIG, json.dumps(native.DEFAULTS))
        self.assertEqual(alerts.status()["state"], "paused")

    def test_private_one_use_save_and_no_topic_in_readable_artifacts(self):
        self.stage(URL + "-new")
        with self.assertRaises(ValueError):
            alerts.staged_destination("b" * 32)
        self.stage(URL + "-new")
        changed = dict(native.DEFAULTS, ntfy_change=CHANGE)
        out = io.StringIO()
        with patch.object(controller, "running_pids", return_value=set()), patch.object(controller, "stop"), \
                contextlib.redirect_stdout(out):
            controller.dispatch(["apply", json.dumps(changed)])
            controller.dispatch(["alerts"])
        self.assertFalse((native.RUNTIME / "ntfy.input").exists())
        self.assertEqual(alerts.destination(), URL + "-new")
        self.assertEqual(alerts.destination_path().stat().st_mode & 0o777, 0o600)
        self.assertNotIn(URL, out.getvalue())
        self.assertNotIn(URL, (native.RUNTIME / "service.json").read_text())
        self.assertEqual(native.read_config(), native.DEFAULTS)
        with self.assertRaises(ValueError):
            alerts.staged_destination(CHANGE)

    def test_failed_apply_rolls_back_topic(self):
        self.stage(URL + "-new")
        with patch.object(controller, "running_pids", return_value=set()), patch.object(controller, "stop"), \
                patch.object(native, "check_device"), patch.object(controller, "start", side_effect=[TimeoutError, None]):
            with self.assertRaises(TimeoutError):
                controller.apply(self.profile, ntfy_change=CHANGE)
        self.assertEqual(alerts.destination(), URL)
        self.assertEqual(native.read_config(), self.profile)

    def test_rules_validate_and_rollback_without_replacing_the_profile_or_queue(self):
        settings = {"ntfy_severity": "critical", "ntfy_family": "ipv6", "rules": {
            "latency6": {"enabled": True, "warning": 70, "critical": 120, "recovery": 40},
            "short_wan": {"enabled": True, "trigger_seconds": 8},
        }}
        alerts.enqueue(report(event()))
        previous = alerts.read_queue()
        with patch.object(controller, "running_pids", return_value=set()), patch.object(controller, "stop"), \
                patch.object(native, "check_device"), patch.object(controller, "start") as start:
            controller.apply(self.profile, rules=settings)
            self.assertEqual(alert_rules.read(), settings)
            self.assertEqual(alert_rules.path().stat().st_mode & 0o777, 0o600)
            self.assertEqual(native.read_config(), self.profile)
            start.side_effect = [TimeoutError, None]
            with self.assertRaises(TimeoutError):
                controller.apply(self.profile, rules={})
        self.assertEqual(alert_rules.read(), settings)
        self.assertEqual(alerts.read_queue(), previous)
        for rules in ({"loss": {"warning": 101}}, {"latency": {"warning": 90, "critical": 80}},
                      {"memory": {"warning": 40, "recovery": 20}}, {"memory": {"critical": 12}},
                      {"short_wan": {"trigger_seconds": 1}}, {"short_wan": {"recovery_seconds": None}},
                      {"cpu": {"enabled": 1}}, {"jitter6": {"warning": float('nan')}}, {"nonexistent": {}}):
            with self.subTest(rules=rules), self.assertRaises(ValueError):
                alert_rules.validate({"rules": rules})

    def test_ntfy_filters_prioritizes_and_preserves_already_queued_alerts(self):
        alerts.enqueue(report(event()))
        legacy = alerts.read_queue()["items"][0]
        native.atomic(alert_rules.path(), json.dumps({"ntfy_severity": "critical", "ntfy_family": "ipv6"}))
        alerts.enqueue(report(
            dict(event(2), severity="warning", family="ipv6"),
            dict(event(3), severity="critical", family="ipv4"),
            dict(event(4, "escalated"), severity="critical", family="ipv6", evidence="Both IPv6 targets over 120 ms"),
            dict(event(5, "recovered"), severity="critical", family="ipv6", evidence="Both IPv6 targets recovered"),
            dict(event(6), severity="critical", key="cpu"),
        ))
        old, escalated, recovered, hardware = alerts.read_queue()["items"]
        self.assertEqual(old, legacy)
        self.assertEqual(escalated["severity"], "critical")
        self.assertIn("Incident escalated · Critical", escalated["body"])
        self.assertIn("Both IPv6 targets over 120 ms", escalated["body"])
        self.assertIn("Recovered", recovered["body"])
        self.assertEqual(hardware["severity"], "critical")
        with patch.object(alerts, "post", return_value=(True, 0, 200)) as post:
            alerts.deliver(URL)
            self.clock.monotonic.return_value += 1
            alerts.deliver(URL)
            post.assert_called_with(URL, **escalated)

    def test_test_notification_uses_existing_sender_and_has_no_incident_side_effects(self):
        alerts.enqueue(report(event()))
        native.atomic(alert_rules.path(), json.dumps({"ntfy_severity": "critical"}))
        with contextlib.redirect_stdout(io.StringIO()) as out:
            controller.dispatch(["test-alert"])
        self.assertIn("Test notification queued", out.getvalue())
        self.assertEqual(alerts.status()["pending"], 2)
        self.assertIn("Test notification", alerts.read_queue()["items"][1])
        self.assertFalse((native.RUNTIME / "events.json").exists())
        with self.assertRaisesRegex(ValueError, "15 seconds"):
            alerts.test_notification()
        self.clock.monotonic.return_value += 15
        native.atomic(native.CONFIG, json.dumps(native.DEFAULTS))
        with self.assertRaisesRegex(ValueError, "enable monitoring"):
            alerts.test_notification()
        self.assertEqual(alerts.status()["pending"], 2)

    def test_reboot_disabled_monitor_can_configure_notifications_and_repair_bad_url(self):
        native.RUNTIME.rmdir()
        native.atomic(native.CONFIG, json.dumps(native.DEFAULTS))
        native.atomic(alerts.destination_path(), "malformed")
        self.assertEqual(alerts.status()["state"], "error")
        with patch.object(native, "suggested", return_value=native.DEFAULTS), \
                patch.object(native, "interfaces", return_value=[]), contextlib.redirect_stdout(io.StringIO()):
            controller.dispatch(["suggest"])
        self.assertEqual(native.RUNTIME.stat().st_mode & 0o777, 0o700)
        self.stage(URL)
        with patch.object(controller, "running_pids", return_value=set()), patch.object(controller, "stop"):
            controller.apply(native.DEFAULTS, ntfy_change=CHANGE)
        self.assertEqual(alerts.destination(), URL)
        self.assertEqual(alerts.status()["state"], "paused")

    def test_explicit_move_keeps_queued_messages_and_never_leaks_a_topic(self):
        alerts.enqueue(report(event()))
        original = alerts.read_queue()["items"]
        self.stage(URL + "-new")
        changed = dict(native.DEFAULTS, ntfy_change=CHANGE, ntfy_redirect=True)
        with patch.object(controller, "running_pids", return_value=set()), patch.object(controller, "stop"), \
                contextlib.redirect_stdout(io.StringIO()):
            controller.dispatch(["apply", json.dumps(changed)])
        self.assertEqual(native.read_config(), native.DEFAULTS)
        self.assertEqual(alerts.destination(), URL + "-new")
        self.assertEqual(alerts.read_queue()["items"], original)
        self.assertEqual(alerts.read_queue()["topic"], native.fingerprint(URL + "-new"))

    def test_malformed_topic_while_an_incident_is_pending_can_be_repaired(self):
        native.atomic(alerts.destination_path(), "not-a-url")
        alerts.enqueue(report(event()))
        self.assertEqual(alerts.status()["state"], "error")
        self.assertEqual(alerts.status()["pending"], 1)
        self.stage(URL)
        with patch.object(controller, "running_pids", return_value=set()), patch.object(controller, "stop"):
            controller.apply(native.DEFAULTS, ntfy_change=CHANGE, ntfy_redirect=True)
        self.assertEqual(alerts.read_queue()["topic"], native.fingerprint(URL))
        self.assertEqual(alerts.status()["pending"], 1)

    def test_restart_handoff_is_idempotent_even_after_delivery(self):
        data = native.RUNTIME / "data"
        data.mkdir(mode=0o700)
        path = data / "alerts.pending.json"
        batch = json.dumps({"events": [event()], "host": "router"})
        native.atomic(path, batch)
        self.assertTrue(alerts.recover_batch())
        self.assertEqual(alerts.status()["pending"], 1)
        with patch.object(alerts, "post", return_value=(True, 0, 200)):
            alerts.deliver(URL)
        # A crash after queue commit but before removing the handoff.
        native.atomic(path, batch)
        self.assertTrue(alerts.recover_batch())
        self.assertEqual(alerts.status()["pending"], 0)
        self.assertFalse(path.exists())

    def test_only_direct_https_single_topics_are_allowed(self):
        for value in ("", "http://ntfy.sh/topic", "https://ntfy.sh/", "https://ntfy.sh/a/b",
                      URL + "?url=extra", URL + "#x", URL + "\n", URL + "/..", URL + "a" * 64,
                      "https://ntfy.sh@127.0.0.1/topic", "https://ntfy.sh.invalid/topic", 1, None):
            with self.subTest(value=value), self.assertRaises(ValueError):
                alerts.validate_url(value)

    def test_sample_queues_even_when_history_and_charts_are_unavailable(self):
        data = native.RUNTIME / "data"
        data.mkdir(mode=0o700)
        native.atomic(data / "status.json", json.dumps(report(event())))
        with patch.object(native, "check_storage", side_effect=ValueError("unavailable")), \
                patch.object(worker, "run_child"), patch.object(worker, "port_hostnames", return_value={}), \
                patch.object(worker, "prepare_state"), patch.object(native, "service_status"):
            worker.sample(dict(self.profile, storage="disk"), data, 0, True)
        self.assertEqual(alerts.status()["pending"], 1)
        self.assertNotIn(URL, (native.RUNTIME / "status.json").read_text())
