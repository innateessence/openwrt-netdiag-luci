"""Run one immutable collector generation under procd and publish its results."""

import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time

from . import native as router
from . import alert_rules, alerts, archives
from .live import Feed
from .probe_stream import ProbeStream
from . import retention
from .accounting import Accounting
from .hosts import port_hostnames
from .traffic import TrafficHistory
from .port_series import PortHistory
from .windows import LiveWindows

STOP = threading.Event()
ERRORS = (ValueError, OSError, subprocess.SubprocessError, RecursionError)


class Stopping(Exception):
    """The worker was asked to exit, or a new generation has taken over."""


def terminate_group(child):
    """Keep the leader unreaped until the whole group has been signaled."""
    try:
        os.killpg(child.pid, signal.SIGTERM)
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            if os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None:
                break
            time.sleep(0.05)
        # The shell can exit before its helpers. Its unreaped PID prevents
        # reuse of the process group ID before we signal any survivors.
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    child.wait()


def run_child(argv, lock_fd, timeout):
    """Own the entire probe group. An orphan also retains the lifecycle lock."""
    if STOP.is_set():
        raise Stopping()
    with subprocess.Popen(argv, start_new_session=True, pass_fds=(lock_fd,)) as child:
        deadline = time.monotonic() + timeout
        while child.poll() is None:
            if STOP.wait(0.1) or time.monotonic() > deadline:
                terminate_group(child)
                if STOP.is_set():
                    raise Stopping()
                raise TimeoutError(f"{argv[0]} timed out.")
        if STOP.is_set():
            raise Stopping()
        if child.returncode:
            raise subprocess.CalledProcessError(child.returncode, argv)


def read_object(path):
    try:
        value = json.loads(path.read_bytes())
        return value if isinstance(value, dict) else {}
    except (FileNotFoundError, ValueError, RecursionError):
        return {}


def counter(value):
    return type(value) is int and 0 <= value < 2**63 - 1


def journal(state):
    """Match the collector's event schema before comparing sequence numbers."""
    events, seq = state.get("events"), state.get("seq")
    if not counter(seq) or not isinstance(events, list) or len(events) > 40:
        return {}
    last = 0
    for event in events:
        if (not isinstance(event, dict) or not counter(event.get("seq"))
                or not last < event["seq"] <= seq
                or not counter(event.get("ts")) or not counter(event.get("since"))
                or not isinstance(event.get("key"), str) or not isinstance(event.get("message"), str)
                or event.get("action") not in ("open", "escalated", "recovered")):
            return {}
        last = event["seq"]
    return {"events": events, "seq": seq}


def matches(path, identity):
    """A malformed marker invalidates the baseline, never the whole service."""
    try:
        return path.read_bytes().strip() == identity.encode("ascii")
    except FileNotFoundError:
        return False


def disk_baseline(identities):
    checkpoint = read_object(router.DISK / "checkpoint.json")
    if checkpoint:
        state = checkpoint.get("state")
        return (state if isinstance(state, dict) else {}, checkpoint.get("profile") in identities)
    # v0.1.1 maintained independent state directories for RAM and disk.
    marker = router.DISK / "profile.sha256"
    return read_object(router.DISK / "state.json"), any(matches(marker, key) for key in identities)


def prepare_state(profile, data, disk_available=True):
    """Restore matching counters and keep the newest valid incident transitions."""
    state_file = data / "state.json"
    marker = data / "profile.sha256"
    identity = router.measurement_id(profile)
    if not disk_available and matches(marker, "pending-" + identity) and state_file.is_file():
        return
    if matches(marker, identity) and state_file.is_file():
        return

    identities = [identity]
    old = router.read_migration(router.migration_path(profile), identity)
    if old:
        identities.append(old)
    elif profile["storage"] == "disk":
        # v0.2.0 could lose its RAM marker before the first new checkpoint.
        # Accept the old default profile only on an exact fingerprint match.
        identities.append(router.legacy_id(profile, router.LEGACY_DEFAULT_FREE_MIB))
    previous = read_object(state_file)
    candidates = [previous, read_object(router.RUNTIME / "events.json"),
                  read_object(data / "status.json")]
    resume = any(matches(marker, key) or matches(marker, "pending-" + key) for key in identities)
    saved = previous if resume else {}
    if profile["storage"] == "disk" and disk_available:
        persisted, same_profile = disk_baseline(identities)
        candidates.append(persisted)
        # Live polling may have begun with an empty journal while disk was
        # unavailable. Restore the newer checkpoint's active incidents too.
        if (same_profile and journal(persisted)
                and persisted["seq"] > journal(saved).get("seq", -1)):
            saved = persisted
            candidates.insert(0, persisted)

    # A stop between the collector's state write and publication of events.json
    # must not roll the journal back. Never carry counters across profiles.
    newest = max(map(journal, candidates), key=lambda item: item.get("seq", -1))
    if newest != journal(saved):
        saved = newest
    if saved or previous:
        router.atomic(state_file, json.dumps(saved))
    if profile["storage"] != "disk" or disk_available:
        router.atomic(marker, identity + "\n")
    else:
        # Revisit disk state once storage comes back without losing live counters.
        router.atomic(marker, "pending-" + identity + "\n")


def persist(profile, state, report):
    """Never require a persistent write for live status or when below the floor."""
    events = journal(state)
    if events:
        router.atomic(router.RUNTIME / "events.json", json.dumps(events))
    if profile["storage"] != "disk" or report.get("history", {}).get("status") != "recording":
        return
    try:
        payload = json.dumps({"profile": router.measurement_id(profile), "state": state})
        usage = os.statvfs(router.DISK)
        if usage.f_bavail * usage.f_frsize > router.DISK_RESERVE_MIB * 1048576 + len(payload) + 65536:
            router.atomic(router.DISK / "checkpoint.json", payload)
    except OSError as exc:
        print(f"Could not save disk checkpoint: {exc}", file=sys.stderr, flush=True)


def browser_counter(field):
    value = int(field)
    # Keep exact byte totals when a browser would round a JSON number.
    return value if value <= 2**53 - 1 else str(value)


def counters(profile, source=Path("/proc/net/dev")):
    """Read only selected byte counters. No probes or history writes."""
    selected = set(profile["monitored_interfaces"])
    ports = {}
    with source.open(encoding="ascii", errors="replace") as stream:
        for line in stream:
            name, _, values = line.partition(":")
            name = name.strip()
            if name not in selected:
                continue
            fields = values.split()
            if len(fields) >= 9 and fields[0].isdigit() and fields[8].isdigit():
                ports[name] = {"rx_bytes": browser_counter(fields[0]), "tx_bytes": browser_counter(fields[8])}
    return {"ts": time.time(), "monotonic": time.monotonic(), "ports": ports, "profile": profile}


def stream_traffic(profile, identity, scripts=None, extended=None):
    """Take one sample per second independently of the slower checks and LuCI."""
    history = TrafficHistory(profile)
    series = PortHistory(profile)
    feed = Feed(profile, ProbeStream(profile, scripts / "probe-live" if scripts else None))
    accounting = Accounting(profile)
    deadline = time.monotonic()
    try:
        while not STOP.is_set():
            try:
                if read_object(router.RUNTIME / "ready.json") != identity:
                    return
                try:
                    splits, warning = accounting.read()
                except ERRORS:
                    splits, warning = {}, "LAN and WAN breakdown unavailable."
                # Sample as close to the nft counter read as possible. Device
                # discovery and address refresh happen before that read.
                snapshot = counters(profile)
                if STOP.is_set() or read_object(router.RUNTIME / "ready.json") != identity:
                    return
                history.update(snapshot, splits, warning)
                try:
                    series.update(snapshot, (snapshot.get("accounting") or {}).get("aggregate"))
                except ERRORS + (ArithmeticError,):
                    snapshot["warning"] = "Port history unavailable. Check free RAM."
                try:
                    history.store()
                except OSError:
                    snapshot["warning"] = "Recent history unavailable. Check free RAM."
                router.atomic(router.RUNTIME / "traffic.json", json.dumps(snapshot, separators=(",", ":")))
                try:
                    feed.publish(snapshot, extended.active if extended else None)
                except (OSError, ValueError, ArithmeticError):
                    # A chart failure must never stop the port sampler.
                    pass
            except ERRORS:
                # A missing counter or a full tmpfs must not stop probes.
                pass
            deadline += 1
            now = time.monotonic()
            if deadline <= now:
                deadline = now + 1
            STOP.wait(deadline - now)
    finally:
        accounting.close()


def apply_retention(history, profile, report):
    """Allow an updated policy to free space even after writes have paused."""
    if history is None or report["history"]["status"] not in ("recording", "storage_full"):
        return
    try:
        # Only the collector knows the serialized size. A clock rollback
        # can evict the current day even when the new reading fits by itself.
        retention.enforce(history, profile, report["ts"])
    except (OSError, ValueError, OverflowError) as exc:
        report["history"]["status"] = "retention_error"
        print(f"History retention failed: {exc}", file=sys.stderr, flush=True)


class WorkerWindows(LiveWindows):
    """Restore on first access, storage recovery or a router clock correction."""

    def __init__(self):
        super().__init__()
        self.history_ready = False
        self.clock_offset = None
        self.day = None

    def prepare(self, history, profile, *, initial, now, recorded):
        offset = now - time.monotonic()
        corrected = self.clock_offset is not None and abs(offset - self.clock_offset) > 5
        self.clock_offset = offset
        new_day = self.day != now // 86400
        self.day = now // 86400
        due = self.revisit_at is not None and now >= self.revisit_at
        if history is None:
            self.history_ready = False
        elif initial or corrected or due or new_day or not self.history_ready:
            try:
                # The current reading is added by update(), even if the
                # collector could not write it to the history filesystem.
                self.restore(history, profile, now, skip_last=recorded)
                self.history_ready = True
            except ERRORS as exc:
                self.history_ready = False
                print(f"Could not restore recent measurements: {exc}", file=sys.stderr, flush=True)


def boot_time(path=Path("/proc/stat")):
    """Use the kernel boot timestamp. A collector restart is not a reboot."""
    try:
        with path.open() as lines:
            for line in lines:
                if line.startswith("btime "):
                    return int(line[6:].strip())
    except (OSError, ValueError):
        pass
    return None


def sample(profile, scripts, lock_fd, refresh, windows=None, initial=False):
    data = router.RUNTIME / "data"
    history = router.history_path(profile)
    router.private_dir(data)
    try:
        alerts.recover_batch()
    except (ValueError, OSError, OverflowError, RecursionError, TypeError, KeyError):
        print("Could not recover the previous alert batch.", file=sys.stderr, flush=True)
    if profile["storage"] == "disk":
        try:
            router.check_storage()
        except ERRORS as exc:
            # Never redirect disk writes onto an unintended mount or into RAM.
            print(f"History paused: {exc}", file=sys.stderr, flush=True)
            history = None
    else:
        router.private_dir(history)
    prepare_state(profile, data, disk_available=history is not None)
    command = ["/bin/sh", scripts / "collect.sh", data, scripts / "compute.uc", history or "-"]
    if history is not None and profile["retention_bytes"] is not None:
        command.append(str(profile["retention_bytes"]))
    timed = windows is not None and not initial
    if timed or initial:
        if len(command) == 5:
            command.append("0")
        if initial:
            command.append("startup")
        else:
            command.extend([str(profile["ping_interval"]), str(profile["dns_interval"]),
                            str(scripts / "probe-live")])
    run_child(command, lock_fd, timeout=78 if timed else 45)
    report = read_object(data / "status.json")
    if not report.get("ts") or report.get("sample", {}).get("wan_interface") != profile["wan_interface"]:
        raise ValueError("Collector returned an incomplete or mismatched sample.")
    try:
        if not alerts.recover_batch():
            alerts.enqueue(report)
    except (ValueError, OSError, OverflowError, RecursionError, TypeError, KeyError):
        # A malformed or full runtime filesystem must not stop monitoring.
        print("Unable to queue incident alerts. Check RAM and notification settings.", file=sys.stderr, flush=True)
    recorded = not initial and report.get("history", {}).get("status") == "recording"
    apply_retention(history, profile, report)
    if windows is not None:
        windows.prepare(history, profile, initial=initial, now=report["ts"], recorded=recorded)
        report["windows"] = windows.update(report["sample"], initial=initial)
    report["profile"] = profile
    report["boot_at"] = boot_time()
    report["port_hosts"] = port_hostnames(router.NETWORK, profile["monitored_interfaces"])
    router.atomic(router.RUNTIME / "status.json", json.dumps(report))
    persist(profile, read_object(data / "state.json"), report)
    router.service_status("running", "Monitoring active.")
    if refresh and history is not None:
        charts = router.RUNTIME / "charts"
        try:
            router.private_dir(charts)
            run_child(["ucode", scripts / "rollup.uc", str(history) + "/",
                       str(charts) + "/", json.dumps(profile), str(report["ts"])],
                      lock_fd, timeout=120)
        except ERRORS as exc:
            print(f"Could not refresh history charts: {exc}", file=sys.stderr, flush=True)


    return (history, report["ts"]) if refresh and history is not None else None


class ArchiveWorker:
    """Coalesce updates while rebuilding the cache after boot or retention changes."""

    def __init__(self, profile):
        self.profile = profile
        self.pending = None
        self.active = {}
        self.wake = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)

    def schedule(self, request):
        self.pending = request
        self.wake.set()

    def run(self):
        while not STOP.is_set():
            self.wake.wait()
            self.wake.clear()
            if STOP.is_set():
                break
            history, through = self.pending
            try:
                self.active = archives.refresh(history, self.profile, through, cancelled=STOP.is_set) or {}
            except (OSError, ValueError, RecursionError, ArithmeticError) as exc:
                print(f"Could not refresh extended charts: {exc}", file=sys.stderr, flush=True)


def loop(profile, scripts, identity, traffic=None, sender=None, extended=None):
    retry = 2
    windows = WorkerWindows()
    deadline = None
    initial = True
    while not STOP.is_set():
        start = time.monotonic()
        with router.locked("cycle.lock", timeout=20, cancelled=STOP.is_set) as fd:
            if STOP.is_set() or read_object(router.RUNTIME / "ready.json") != identity:
                raise Stopping()
            if router.read_config() != profile:
                raise Stopping()
            # The controller retires the old reports while holding this lock.
            # Start publishing counters only after this profile has committed.
            if traffic is not None and traffic.ident is None:
                traffic.start()
            if sender is not None and sender.ident is None:
                sender.start()
            try:
                router.check_device(profile, require_storage=False)
            except ERRORS as exc:
                router.service_status("waiting", f"Waiting for the router: {exc} Retrying in {retry}s.")
                deadline = None
                delay = retry
                retry = min(60, retry * 2)
            else:
                retry = 2
                try:
                    # A loss just observed on a card must also reach its chart.
                    completed = sample(profile, scripts, fd, True, windows, initial)
                    if extended and completed:
                        extended.schedule(completed)
                    # Do not add journal and chart processing time to every
                    # minute. Allow small overruns to recover on the next tick.
                    now = time.monotonic()
                    if initial:
                        deadline, delay = None, 0
                    else:
                        slot = start if deadline is None or start - deadline >= 1 else deadline
                        deadline = slot + 60
                        delay = max(0, deadline - now)
                    initial = False
                except ERRORS as exc:
                    router.service_status("error", f"Diagnostics update failed: {exc} Retrying.")
                    print(str(exc), file=sys.stderr, flush=True)
                    deadline = None
                    delay = max(2, 60 - (time.monotonic() - start))
        STOP.wait(delay)


def main():
    os.umask(0o077)
    os.environ["PATH"] = "/usr/sbin:/usr/bin:/sbin:/bin"
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda *_: STOP.set())
    try:
        router.private_dir(router.RUNTIME)
        router.secure_config_dir()
        profile = router.read_config()
        if not profile["enabled"]:
            return 0
        with tempfile.TemporaryDirectory(prefix="worker-", dir=router.RUNTIME) as directory:
            scripts = Path(directory)
            for name, content in router.templates(profile).items():
                router.atomic(scripts / name, content)
            router.atomic(scripts / "alert-rules.json", json.dumps({
                "rules": alert_rules.effective()["rules"],
                "wan_download_mbps": profile["wan_download_mbps"],
                "wan_upload_mbps": profile["wan_upload_mbps"],
            }))
            identity = {"pid": os.getpid(), "profile": router.fingerprint(profile)}
            router.atomic(router.RUNTIME / "ready.json", json.dumps(identity))
            extended = ArchiveWorker(profile)
            traffic = threading.Thread(target=stream_traffic, args=(profile, identity, scripts, extended),
                                       daemon=True)
            sender = threading.Thread(target=alerts.run, args=(STOP,), daemon=True)
            try:
                extended.thread.start()
                loop(profile, scripts, identity, traffic, sender, extended)
            finally:
                STOP.set()
                alerts.WAKE.set()
                extended.wake.set()
                extended.thread.join(timeout=1)
                if sender.is_alive():
                    sender.join(timeout=0.25)
                if traffic.is_alive():
                    traffic.join(timeout=3)
    except (Stopping, InterruptedError):
        return 0
    except ERRORS as exc:
        print(str(exc), file=sys.stderr, flush=True)
        return 1
    return 0
