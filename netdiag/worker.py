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

STOP = threading.Event()
ERRORS = (ValueError, OSError, subprocess.SubprocessError, RecursionError)


class Stopping(Exception):
    """The worker was asked to exit, or a new generation has taken over."""


def run_child(argv, lock_fd, timeout):
    """Own the entire probe group. An orphan also retains the lifecycle lock."""
    if STOP.is_set():
        raise Stopping()
    with subprocess.Popen(argv, start_new_session=True, pass_fds=(lock_fd,)) as child:
        deadline = time.monotonic() + timeout
        while child.poll() is None:
            if STOP.wait(0.1) or time.monotonic() > deadline:
                try:
                    os.killpg(child.pid, signal.SIGTERM)
                    child.wait(timeout=2)
                except ProcessLookupError:
                    pass
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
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
                or event.get("action") not in ("open", "recovered")):
            return {}
        last = event["seq"]
    return {"events": events, "seq": seq}


def matches(path, identity):
    """A malformed marker invalidates the baseline, never the whole service."""
    try:
        return path.read_bytes().strip() == identity.encode("ascii")
    except FileNotFoundError:
        return False


def disk_baseline(identity):
    checkpoint = read_object(router.DISK / "checkpoint.json")
    if checkpoint:
        state = checkpoint.get("state")
        return (state if isinstance(state, dict) else {}, checkpoint.get("profile") == identity)
    # v0.1.1 maintained independent state directories for RAM and disk.
    return read_object(router.DISK / "state.json"), matches(router.DISK / "profile.sha256", identity)


def prepare_state(profile, data, disk_available=True):
    """Restore matching counters and keep the newest valid incident transitions."""
    state_file = data / "state.json"
    marker = data / "profile.sha256"
    identity = router.fingerprint(profile)
    if not disk_available and matches(marker, "pending-" + identity) and state_file.is_file():
        return
    if matches(marker, identity) and state_file.is_file():
        return

    previous = read_object(state_file)
    candidates = [previous, read_object(router.RUNTIME / "events.json"),
                  read_object(data / "status.json")]
    saved = previous if matches(marker, "pending-" + identity) else {}
    if profile["storage"] == "disk" and disk_available:
        persisted, same_profile = disk_baseline(identity)
        candidates.append(persisted)
        if same_profile and journal(persisted) and not saved:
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
        payload = json.dumps({"profile": router.fingerprint(profile), "state": state})
        usage = os.statvfs(router.DISK)
        if usage.f_bavail * usage.f_frsize > profile["min_free_mib"] * 1048576 + len(payload) + 65536:
            router.atomic(router.DISK / "checkpoint.json", payload)
    except OSError as exc:
        print(f"Could not save disk checkpoint: {exc}", file=sys.stderr, flush=True)


def sample(profile, scripts, lock_fd, refresh):
    data = router.RUNTIME / "data"
    history = router.history_path(profile)
    router.private_dir(data)
    router.private_dir(router.RUNTIME / "charts")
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
    run_child(["/bin/sh", scripts / "collect.sh", data, scripts / "compute.uc", history or "-"],
              lock_fd, timeout=45)
    report = read_object(data / "status.json")
    if not report.get("ts") or report.get("sample", {}).get("wan_interface") != profile["wan_interface"]:
        raise ValueError("Collector returned an incomplete or mismatched sample.")
    report["profile"] = profile
    router.atomic(router.RUNTIME / "status.json", json.dumps(report))
    persist(profile, read_object(data / "state.json"), report)
    router.service_status("running", "Monitoring active.")
    if refresh and history is not None:
        run_child(["ucode", scripts / "rollup.uc", str(history) + "/",
                   str(router.RUNTIME / "charts") + "/", json.dumps(profile)],
                  lock_fd, timeout=120)


def loop(profile, scripts, identity):
    retry = 2
    next_chart = 0
    while not STOP.is_set():
        start = time.monotonic()
        with router.locked("cycle.lock", timeout=20, cancelled=STOP.is_set) as fd:
            if STOP.is_set() or read_object(router.RUNTIME / "ready.json") != identity:
                raise Stopping()
            if router.read_config() != profile:
                raise Stopping()
            try:
                router.check_device(profile, require_storage=False)
            except ERRORS as exc:
                router.service_status("waiting", f"Waiting for the router: {exc} Retrying in {retry}s.")
                delay = retry
                retry = min(60, retry * 2)
            else:
                retry = 2
                try:
                    refresh = start >= next_chart
                    sample(profile, scripts, fd, refresh)
                    if refresh:
                        next_chart = start + 120
                except ERRORS as exc:
                    router.service_status("error", f"Diagnostics update failed: {exc} Retrying.")
                    print(str(exc), file=sys.stderr, flush=True)
                delay = max(1, 60 - (time.monotonic() - start))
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
            identity = {"pid": os.getpid(), "profile": router.fingerprint(profile)}
            router.atomic(router.RUNTIME / "ready.json", json.dumps(identity))
            loop(profile, scripts, identity)
    except (Stopping, InterruptedError):
        return 0
    except ERRORS as exc:
        print(str(exc), file=sys.stderr, flush=True)
        return 1
    return 0
