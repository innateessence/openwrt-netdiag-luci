"""Persist display choices independently of the collector profile and history."""

import json
import os
import stat

from . import native as router

LIMIT = 4096
LOCK = "display.lock"
INHERITED_WINDOWS = ("summaryMinutes", "reachabilityMinutes", "dnsMinutes")
WINDOWS = router.INTERVAL_CHOICES["rolling_minutes"]
UNITS = (
    "auto-bits", "auto-bytes", "auto-binary-bytes", "auto-binary-bits",
    "b/s", "Kb/s", "Mb/s", "Gb/s", "Tb/s",
    "B/s", "KB/s", "MB/s", "GB/s", "TB/s",
    # The bare units need distinct identifiers to retain the binary format.
    "binary-b/s", "Kib/s", "Mib/s", "Gib/s", "Tib/s",
    "binary-B/s", "KiB/s", "MiB/s", "GiB/s", "TiB/s",
)
USAGE_RANGES = ("today", "yesterday", "week", "month", "last-month", "billing", *map(str, WINDOWS))
CHOICES = {
    **{key: (None, *WINDOWS) for key in INHERITED_WINDOWS},
    "performanceMinutes": WINDOWS,
    "reliabilityDays": (1, 7, 30),
    "usageRange": USAGE_RANGES,
    "usageBillingDay": range(1, 32),
    "interfaceRefreshSeconds": (0, 1, 2, 3, 5, 10, 15, 30, 60),
    "trafficUnit": UNITS,
    "linkUnit": UNITS,
}


class ConflictError(ValueError):
    """A submitted choice differs from a concurrent saved change."""


def path():
    return router.CONFIG.with_name("display.json")


def validate(values, *, allow_missing=False):
    if not isinstance(values, dict) or values.keys() - CHOICES.keys():
        raise ValueError("Invalid display preferences.")
    for key, value in values.items():
        if value is None and allow_missing:
            continue
        if type(value) not in (int, str, type(None)) or value not in CHOICES[key]:
            raise ValueError(f"Invalid display preference: {key}.")
    return values


def prepare(request):
    """Compare each changed key under the display lock and retain bytes for rollback."""
    if not isinstance(request, dict) or request.keys() != {"changes", "expected"}:
        raise ValueError("Invalid display preference update.")
    changes = validate(request["changes"])
    expected = validate(request["expected"], allow_missing=True)
    if not changes or changes.keys() != expected.keys():
        raise ValueError("Expected a saved value for each changed display preference.")
    try:
        saved = path().lstat()
    except FileNotFoundError:
        original = None
        current = {}
    else:
        if (not stat.S_ISREG(saved.st_mode) or saved.st_uid != os.geteuid() or saved.st_nlink != 1
                or saved.st_size > LIMIT or saved.st_mode & 0o077):
            raise ValueError("Expected a private display preferences file.")
        original = path().read_bytes()
        current = validate(json.loads(original))
    replacement = dict(current)
    for key, value in changes.items():
        saved = current.get(key)
        if saved != expected[key] and saved != value:
            raise ConflictError("Display preferences changed in another session. Review the current settings and try again.")
        if value is None:
            replacement.pop(key, None)
        else:
            replacement[key] = value
    return original, replacement, current != replacement


def write(values):
    router.atomic(path(), json.dumps(values, indent=2, sort_keys=True) + "\n")


def restore(original):
    if original is None:
        path().unlink(missing_ok=True)
    else:
        router.atomic(path(), original)


def update(request):
    router.private_dir(router.RUNTIME)
    router.secure_config_dir()
    with router.locked(LOCK):
        _, replacement, changed = prepare(request)
        if changed:
            write(replacement)
        return replacement
