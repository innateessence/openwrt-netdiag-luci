"""Apply settings transactionally and confirm the new procd instance is ready."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

from . import native as router
from . import alert_rules, alerts, preferences
from .traffic import history
from .live import series
from .usage import usage

SERVICE = "/etc/init.d/netdiag"
EXPECTED_ERRORS = (ValueError, OSError, subprocess.SubprocessError, RecursionError)
REQUEST_TIMEOUT = 18  # Leave time for the LuCI response before its default 20-second timeout.
RECOVERY_RESERVE = 7
COMMAND_TIMEOUT = 3


def remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError("Timed out while updating the monitor.")
    return seconds


def service(action, deadline):
    argv = [SERVICE, action]
    timeout = min(COMMAND_TIMEOUT, remaining(deadline))
    with subprocess.Popen(argv, start_new_session=True) as child:
        try:
            code = child.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            # A timed-out init script can leave flock or ubus holding the procd lock.
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
        if code:
            raise subprocess.CalledProcessError(code, argv)


def registered_services(deadline):
    result = subprocess.run(
        ["ubus", "call", "service", "list", json.dumps({"name": "netdiag"})],
        capture_output=True, check=True, text=True, timeout=min(2, remaining(deadline)),
    )
    services = json.loads(result.stdout)
    if not isinstance(services, dict):
        raise ValueError("Unexpected service list from procd.")
    return services


def running_pids(deadline):
    instances = registered_services(deadline).get("netdiag", {}).get("instances", {})
    return {item["pid"] for item in instances.values() if item.get("running") and item.get("pid")}


def wait_for_service(deadline, profile=None):
    """An init exit code alone cannot establish procd registration or readiness."""
    fingerprint = router.fingerprint(profile) if profile is not None else None
    action = "stop" if profile is None else "start"
    while True:
        pids = running_pids(deadline)
        if profile is None and not pids:
            return
        if profile is not None and pids:
            try:
                ready = json.loads((router.RUNTIME / "ready.json").read_bytes())
                if (isinstance(ready, dict) and type(ready.get("pid")) is int and ready["pid"] in pids
                        and ready.get("profile") == fingerprint):
                    return
            except (FileNotFoundError, ValueError, RecursionError):
                pass
        delay = deadline - time.monotonic()
        if delay <= 0:
            raise TimeoutError(f"Could not confirm monitor {action} with procd.")
        time.sleep(min(0.1, delay))


def stop(deadline):
    # A fresh install or a disabled profile may have no service to delete.
    # Check registration, not the PID alone. A respawning service can lack a PID.
    if "netdiag" in registered_services(deadline):
        service("stop", deadline)
        wait_for_service(deadline)
    (router.RUNTIME / "ready.json").unlink(missing_ok=True)


def start(profile, deadline):
    service("start", deadline)
    wait_for_service(deadline, profile)


def retire_reports():
    """Hide previous readings only after successful activation. Roll back on error."""
    root = router.RUNTIME
    paths = [root / "status.json", root / "traffic.json", root / "traffic.bin",
             root / "performance.bin", root / "live.json", root / "port-series.bin", root / "port-series-cache.json"]
    paths.extend(root / "charts" / f"{name}.json" for name in ("hour", "day", "week", "month", "windows", "index",
                                                     "archive-180", "archive-900", "insights"))
    with tempfile.TemporaryDirectory(dir=root) as directory:
        moved = []
        try:
            for path in paths:
                if path.is_file():
                    previous = Path(directory) / path.name
                    os.replace(path, previous)
                    moved.append((previous, path))
        except OSError:
            for previous, path in moved:
                os.replace(previous, path)
            raise


def previous_config(repair):
    """Keep exact old bytes for rollback. Never silently discard an unreadable profile."""
    if router.CONFIG.is_symlink():
        raise ValueError("Unexpected configuration symlink.")
    try:
        original = router.CONFIG.read_bytes()
    except FileNotFoundError:
        if repair:
            return None, None
        raise ValueError("Profile missing. Reload settings to restore it.") from None
    try:
        profile = router.validate(json.loads(original))
    except (ValueError, RecursionError):
        if not repair:
            raise ValueError("Invalid saved profile. Reload settings to repair it.") from None
        with tempfile.NamedTemporaryFile(dir=router.CONFIG.parent, prefix="config.broken-",
                                         delete=False) as backup:
            backup.write(original)
            backup.flush()
            os.fsync(backup.fileno())
        return original, None
    if repair:
        raise ValueError("Saved profile is now valid. Reload settings before editing.")
    return original, profile


def apply(profile, repair=False, ntfy_change=None, ntfy_redirect=False, rules=None, display_patch=None):
    deadline = time.monotonic() + REQUEST_TIMEOUT
    activate_by = deadline - RECOVERY_RESERVE
    router.private_dir(router.RUNTIME)
    topic = alerts.staged_destination(ntfy_change) if ntfy_change is not None else None
    if type(ntfy_redirect) is not bool or (ntfy_redirect and not topic):
        raise ValueError("Confirm a new topic to redirect pending alerts.")
    if rules is not None:
        rules = alert_rules.validate(rules)
    router.validate(profile)
    router.secure_config_dir()
    with router.locked("config.lock", timeout=remaining(activate_by)), ExitStack() as locks:
        original, old = previous_config(repair)
        previous_display, next_display, display_changed = None, None, False
        if display_patch is not None:
            locks.enter_context(router.locked(preferences.LOCK, timeout=remaining(activate_by)))
            previous_display, next_display, display_changed = preferences.prepare(display_patch)
            if old == profile and topic is None and rules is None:
                if display_changed:
                    preferences.write(next_display)
                return next_display
        if profile["enabled"]:
            router.check_device(profile)
            router.templates(profile)  # Fail before stopping a working instance.
        previous_topic = alerts.destination_bytes() if topic is not None else None
        previous_rules = None
        if rules is not None:
            try:
                previous_rules = alerts.private_read(alert_rules.path(), 65536)
            except FileNotFoundError:
                pass
        replacement = json.dumps(profile, indent=2) + "\n"
        restore_enabled = bool(old and old["enabled"])
        running_pids(activate_by)  # Verify ubus is available before stopping anything.
        written = False
        topic_written = False
        rules_written = False
        display_written = False
        try:
            stop(activate_by)
            locks.enter_context(router.locked("cycle.lock", timeout=remaining(activate_by)))
            remaining(activate_by)
            if topic is not None or rules is not None:
                alerts.recover_batch()
            if topic is not None:
                alerts.set_destination(topic, redirect=ntfy_redirect)
                topic_written = True
            if rules is not None:
                router.atomic(alert_rules.path(), json.dumps(rules, indent=2) + "\n")
                rules_written = True
            router.atomic(router.CONFIG, replacement)
            written = True
            if profile["enabled"]:
                start(profile, activate_by)
                router.service_status("starting", "Worker registered. Waiting for the first sample.")
            else:
                router.service_status("disabled", "Monitoring disabled.")
            if display_changed:
                preferences.write(next_display)
                display_written = True
            if old != profile:
                retire_reports()
            if ntfy_redirect:
                alerts.redirect_pending(topic)
        except EXPECTED_ERRORS as exc:
            # Keep an acquired cycle lock until recovery is complete. A worker for
            # the rejected profile must never get a turn to sample it.
            try:
                if display_written:
                    preferences.restore(previous_display)
                if topic_written:
                    if previous_topic is None:
                        alerts.destination_path().unlink(missing_ok=True)
                    else:
                        router.atomic(alerts.destination_path(), previous_topic)
                if rules_written:
                    if previous_rules is None:
                        alert_rules.path().unlink(missing_ok=True)
                    else:
                        router.atomic(alert_rules.path(), previous_rules)
                if written:
                    if original is None:
                        router.CONFIG.unlink(missing_ok=True)
                    else:
                        router.atomic(router.CONFIG, original)
                    if profile["enabled"]:
                        stop_by = deadline - COMMAND_TIMEOUT if restore_enabled else deadline
                        try:
                            stop(stop_by)
                        except EXPECTED_ERRORS:
                            if not restore_enabled:
                                raise
                if restore_enabled:
                    start(old, deadline)
                    if written:
                        router.service_status("starting", "Restored previous settings. Waiting for a sample.")
                else:
                    router.service_status("disabled", "Monitoring disabled.")
            except EXPECTED_ERRORS as rollback:
                try:
                    router.service_status("error", f"Apply failed. Check service recovery: {rollback}")
                except EXPECTED_ERRORS as report_error:
                    print(f"Could not publish recovery status: {report_error}", file=sys.stderr)
                raise ValueError(f"Apply failed ({exc}). Recovery failed ({rollback}).") from exc
            raise
        return next_display


def restart():
    """Re-register the service after an APK upgrade. Keep LuCI recovery available."""
    deadline = time.monotonic() + REQUEST_TIMEOUT
    router.private_dir(router.RUNTIME)
    with router.locked("config.lock", timeout=remaining(deadline)):
        try:
            stop(deadline)
            profile = router.read_config()
            if profile["enabled"]:
                with router.locked("cycle.lock", timeout=remaining(deadline)):
                    start(profile, deadline)
                    router.service_status("starting", "Worker registered. Waiting for the first sample.")
            else:
                router.service_status("disabled", "Monitoring disabled.")
        except EXPECTED_ERRORS as exc:
            message = f"Monitor unavailable after install: {exc}. Review LuCI settings."
            router.service_status("error", message)
            print(message, file=sys.stderr)


def dispatch(args):
    if args == ["init"]:
        router.secure_config_dir()
        router.private_dir(router.RUNTIME)
        with router.locked("config.lock"):
            router.initialize_profile()
    elif args == ["restart"]:
        restart()
    elif args == ["suggest"]:
        # A disabled service hasn't created its volatile directory after reboot.
        router.private_dir(router.RUNTIME)
        links = router.interfaces()
        print(json.dumps({"profile": router.suggested(links), "interfaces": links, "alerts": alerts.status(),
                          "alert_rules": alert_rules.settings()}))
    elif args == ["alerts"]:
        print(json.dumps(alerts.status()))
    elif args == ["test-alert"]:
        alerts.test_notification()
        print("Test notification queued.")
    elif len(args) == 5 and args[0] == "series":
        print(json.dumps(series(*args[1:]), separators=(",", ":"), allow_nan=False))
    elif len(args) in (5, 6) and args[0] == "port-series":
        from .port_series import series as port_series
        print(json.dumps(port_series(*args[1:]), separators=(",", ":"), allow_nan=False))
    elif len(args) == 2 and args[0] == "history":
        print(json.dumps(history(args[1])))
    elif len(args) in (3, 4, 5) and args[0] == "usage":
        print(json.dumps(usage(*args[1:]), separators=(",", ":"), allow_nan=False))
    elif len(args) == 2 and args[0] == "preferences":
        if len(args[1].encode()) > preferences.LIMIT:
            raise ValueError("Display preference update is too large.")
        print(json.dumps(preferences.update(json.loads(args[1])), separators=(",", ":")))
    elif len(args) == 2 and args[0] in ("apply", "repair"):
        if len(args[1].encode()) > 65536:
            raise ValueError("Profile too large.")
        profile = json.loads(args[1])
        change = profile.pop("ntfy_change", None) if isinstance(profile, dict) else None
        redirect = profile.pop("ntfy_redirect", False) if isinstance(profile, dict) else False
        rules = alert_rules.validate(profile.pop("alert_rules")) if isinstance(profile, dict) and "alert_rules" in profile else None
        display_patch = None
        if isinstance(profile, dict) and "display_preferences" in profile:
            display_patch = profile.pop("display_preferences")
            if not isinstance(display_patch, dict):
                raise ValueError("Invalid display preference update.")
        display = apply(profile, repair=args[0] == "repair", ntfy_change=change, ntfy_redirect=redirect, rules=rules,
                        display_patch=display_patch)
        if display is not None:
            print(json.dumps(display, separators=(",", ":")))
        elif profile["enabled"]:
            print("Configuration saved. Worker registered. Waiting for the first sample.")
        else:
            print("Configuration saved. Monitoring disabled.")
    else:
        raise ValueError("Usage: netdiagctl init | restart | suggest | alerts | test-alert | history PORT | "
                         "series METRIC FAMILY STEP SINCE | port-series METRIC PORT SCOPE WINDOW [SINCE] | "
                         "usage START END [@WAN|@LAN|@Both] [PORT] | preferences JSON | apply JSON | repair JSON")


def main(args):
    os.umask(0o077)
    try:
        if os.geteuid() != 0:
            raise ValueError("Run as root.")
        dispatch(args)
    except preferences.ConflictError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    except EXPECTED_ERRORS as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0
