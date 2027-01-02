"""Private ntfy configuration and an ordered outbox in OpenWrt's RAM filesystem."""

from email.utils import parsedate_to_datetime
import http.client
import json
import math
import os
from pathlib import Path
import re
import ssl
import stat
import sys
import tempfile
import threading
import time

from . import alert_rules, native as router

CAPACITY = 1024
MAX_BACKOFF = 60
CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt"
TOPIC = re.compile(r"https://ntfy[.]sh/([a-zA-Z0-9_-]{1,64})")
WAKE = threading.Event()
IO_ERRORS = (ValueError, OSError, RecursionError, OverflowError)


def destination_path():
    return router.CONFIG.parent / "ntfy.url"


def private_read(path, limit):
    """Refuse unexpected objects in either of the two private directories."""
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
            or info.st_nlink != 1 or info.st_size > limit or info.st_mode & 0o077):
        raise ValueError("Invalid private notification file.")
    return path.read_bytes()


def validate_url(url):
    if not isinstance(url, str) or not TOPIC.fullmatch(url):
        raise ValueError("Enter an HTTPS ntfy.sh URL with a single topic name.")
    return url


def destination_bytes():
    try:
        return private_read(destination_path(), 4096)
    except FileNotFoundError:
        return None


def destination():
    raw = destination_bytes()
    if raw is None:
        return ""
    return validate_url(raw.decode("ascii", errors="replace").rstrip("\n"))


def staged_destination(change):
    """Only a one-use identifier crosses the controller's command line."""
    if change == "disable":
        return ""
    if not isinstance(change, str) or not re.fullmatch("[a-f0-9]{32}", change):
        raise ValueError("Invalid alert configuration request.")
    try:
        with tempfile.TemporaryDirectory(dir=router.RUNTIME) as directory:
            path = Path(directory) / "request"
            os.replace(router.RUNTIME / "ntfy.input", path)
            value = json.loads(private_read(path, 512))
    except (OSError, ValueError, RecursionError):
        raise ValueError("Could not read the new ntfy topic. Please try again.") from None
    if not isinstance(value, dict) or value.get("id") != change:
        raise ValueError("Another save replaced this change. Please try again.")
    return validate_url(value.get("url"))


def set_destination(url, *, redirect=False):
    """The controller calls this with the old service stopped and the cycle locked."""
    if not url:
        destination_path().unlink(missing_ok=True)
        return
    validate_url(url)
    queue = read_queue()
    if queue["items"] and queue["topic"] != router.fingerprint(url) and not redirect:
        raise ValueError("Queued alerts belong to another topic. Resume that topic and let it drain first.")
    router.atomic(destination_path(), url + "\n")


def redirect_pending(url):
    """Only called after explicit confirmation, before releasing the cycle lock."""
    queue = read_queue()
    if queue["items"] and queue["topic"] != router.fingerprint(url):
        queue.update(topic=router.fingerprint(url), failures=0, due=0, http_status=0)
        save_queue(queue)


def read_queue():
    try:
        raw = private_read(router.RUNTIME / "alerts.json", 2 * 1024 * 1024)
    except FileNotFoundError:
        return {"topic": "", "items": [], "overflow": 0, "failures": 0, "due": 0}
    state = json.loads(raw)
    if (not isinstance(state, dict) or not isinstance(state.get("topic"), str)
            or not isinstance(state.get("items"), list) or len(state["items"]) > CAPACITY
            or not all(item_valid(item) for item in state["items"])
            or any(type(state.get(k)) is not int or state[k] < 0 for k in ("overflow", "failures"))
            or type(state.get("due")) not in (float, int) or not math.isfinite(state["due"])):
        raise ValueError("Invalid alert queue in RAM.")
    return state


def item_valid(item):
    if isinstance(item, dict):
        if set(item) != {"body", "severity"} or item["severity"] not in alert_rules.SEVERITY:
            return False
        item = item["body"]
    return isinstance(item, str) and 0 < len(item) <= 512


def save_queue(state):
    router.atomic(router.RUNTIME / "alerts.json", json.dumps(state, ensure_ascii=False))


def status():
    """Only this small, non-sensitive summary is exposed to LuCI settings."""
    result = dict(configured=False, pending=0, capacity=CAPACITY, overflow=0, state="error", retry_seconds=0)
    try:
        queue = read_queue()
        result.update(pending=len(queue["items"]), overflow=queue["overflow"])
        result["configured"] = destination_path().is_file()
        url = destination()
        if not url or not router.read_config()["enabled"]:
            result["state"] = "paused"
        elif not queue["items"]:
            result["state"] = "idle"
        elif queue["topic"] == router.fingerprint(url):
            wait = max(0, math.ceil(queue["due"] - time.monotonic()))
            if wait and queue["failures"]:
                result.update(state="retrying", retry_seconds=wait, http_status=queue.get("http_status", 0))
            else:
                result["state"] = "sending"
    except IO_ERRORS:
        pass
    return result


def message(host, event):
    """Keep the original time and diagnosis even if delivery is delayed."""
    when = time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime(event["ts"]))
    if event["action"] == "recovered":
        elapsed = max(0, event["ts"] - event["since"])
        transition = f"Recovered after {elapsed // 60}m {elapsed % 60}s"
    elif event["action"] == "escalated":
        transition = "Incident escalated"
    else:
        transition = "Incident"
    detail = " ".join(event["message"].split())[:300]
    if event.get("severity") in alert_rules.SEVERITY:
        transition += " · " + event["severity"].capitalize()
    body = f"{host[:63]} · {transition} · {when}\n{detail}"
    evidence = event.get("evidence")
    if isinstance(evidence, str) and evidence:
        body += "\n" + " ".join(evidence.split())
    return body[:512]


def selected(event, prefs):
    family = event.get("family")
    if family in ("ipv4", "ipv6") and prefs["ntfy_family"] not in ("both", family):
        return False
    return prefs["ntfy_severity"] == "warning" or event.get("severity") == "critical"


def enqueue(report, batch_id=None):
    """Only the new transitions from this sample belong in the outbox."""
    events = report["sample"].get("events")
    if not events:
        return
    preferences = alert_rules.effective()
    events = [event for event in events if selected(event, preferences)]
    if not events:
        return
    try:
        url = destination()
    except ValueError:
        # A damaged saved topic must not prevent LuCI from repairing it.
        # Hold these messages until an administrator confirms a destination.
        url = None
    if url == "":
        return
    with router.locked("alerts.lock", timeout=1):
        queue = read_queue()
        topic = router.fingerprint(url) if url else queue["topic"]
        if batch_id and queue.get("last_batch") == batch_id:
            return
        if queue["items"] and topic != queue["topic"]:
            raise ValueError("Alert destination mismatch.")
        queue["topic"] = topic
        queue["last_batch"] = batch_id
        for event in events:
            if len(queue["items"]) == CAPACITY:
                # Never evict an unacknowledged item. Summarize the excess
                # in a single new entry when the next slot becomes available.
                queue["overflow"] += 1
            else:
                body = message(report.get("host", "OpenWrt"), event)
                severity = event.get("severity")
                queue["items"].append({"body": body, "severity": severity}
                                      if severity in alert_rules.SEVERITY else body)
        save_queue(queue)
    WAKE.set()


def test_notification():
    """Queue a test through the same sender and destination checks as an incident."""
    with router.locked("config.lock", timeout=2), router.locked("alerts.lock", timeout=1):
        url = destination()
        if not url or not router.read_config()["enabled"]:
            raise ValueError("Save an ntfy topic and enable monitoring before sending a test.")
        queue = read_queue()
        topic = router.fingerprint(url)
        if queue["items"] and queue["topic"] != topic:
            raise ValueError("Queued alerts belong to another topic.")
        if len(queue["items"]) >= CAPACITY:
            raise ValueError("The notification queue is full. Try again after it drains.")
        now = time.monotonic()
        last = queue.get("last_test")
        if type(last) in (int, float) and 0 <= now - last < 15:
            raise ValueError("Wait 15 seconds before queuing another test notification.")
        timestamp = time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime())
        queue["items"].append(f"OpenWrt Diagnostic Dashboard · Test notification · {timestamp}")
        queue.update(topic=topic, last_test=now)
        save_queue(queue)
    WAKE.set()


def recover_batch():
    """Complete a handoff interrupted by procd between collection and enqueue."""
    path = router.RUNTIME / "data" / "alerts.pending.json"
    try:
        raw = private_read(path, 512 * 1024)
    except FileNotFoundError:
        return False
    batch = json.loads(raw)
    if not isinstance(batch, dict) or not isinstance(batch.get("events"), list):
        raise ValueError("Invalid alert handoff.")
    enqueue({"sample": batch, "host": batch.get("host", "OpenWrt")}, router.fingerprint(batch))
    path.unlink()
    return True


def retry_after(header):
    if not header:
        return 0
    try:
        if header.isdecimal():
            seconds = int(header)
        else:
            seconds = math.ceil(parsedate_to_datetime(header).timestamp() - time.time())
        return max(0, min(86400, seconds))
    except (ValueError, TypeError, OverflowError, OSError):
        return 0


def post(url, body, severity=None):
    """Make one direct, verified HTTPS POST. Never follow a redirect."""
    topic = TOPIC.fullmatch(validate_url(url)).group(1)
    context = ssl.create_default_context(cafile=CA_BUNDLE)
    connection = http.client.HTTPSConnection("ntfy.sh", timeout=8, context=context)
    try:
        headers = {
            "Content-Type": "text/plain; charset=utf-8",
            "Title": "OpenWrt Diagnostic Dashboard",
        }
        if severity in alert_rules.SEVERITY:
            headers["Priority"] = "5" if severity == "critical" else "3"
        connection.request("POST", "/" + topic, body.encode("utf-8"), headers)
        with connection.getresponse() as response:
            if not 200 <= response.status < 300:
                return False, retry_after(response.getheader("Retry-After")), response.status
            # An interrupted download of the acknowledgement is ambiguous.
            reply = response.read(16385)
            return len(reply) <= 16384 and not response.length, 0, response.status
    finally:
        connection.close()


def deliver(url):
    """Peek, send outside the queue lock, then acknowledge only the same head."""
    queue = read_queue()
    if not queue["items"]:
        return 60
    if router.fingerprint(url) != queue["topic"]:
        raise ValueError("Alert destination mismatch.")
    remaining = queue["due"] - time.monotonic()
    if remaining > 0:
        return remaining
    head = queue["items"][0]
    try:
        sent, retry, code = post(url, **head) if isinstance(head, dict) else post(url, head)
    except (OSError, http.client.HTTPException, ValueError, OverflowError):
        sent, retry, code = False, 0, 0

    with router.locked("alerts.lock", timeout=1):
        current = read_queue()
        if current["topic"] != queue["topic"] or current["items"][:1] != [head]:
            raise ValueError("Alert queue changed during delivery.")
        if sent:
            current["items"].pop(0)
            if current["overflow"]:
                missed = current["overflow"]
                current["items"].append(f"Queue was full. {missed} additional incident updates could not be stored.")
                current["overflow"] = 0
            current["failures"] = 0
            delay = 1 if current["items"] else 0
        else:
            current["failures"] = min(current["failures"] + 1, 6)
            delay = max(retry, min(MAX_BACKOFF, 2 ** current["failures"]))
        current["http_status"] = 0 if sent or code < 300 else code
        current["due"] = time.monotonic() + delay
        save_queue(current)
    return delay or 60


def run(stop):
    """One sender per procd generation. Network waits never block sampling."""
    while not stop.is_set():
        WAKE.clear()
        try:
            url = destination()
            if not url:
                return
            with router.locked("sender.lock", timeout=0):
                delay = deliver(url)
        except IO_ERRORS:
            print("Alert delivery unavailable. Retrying in 60s.", file=sys.stderr, flush=True)
            delay = 60
        WAKE.wait(delay)
