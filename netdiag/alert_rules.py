"""Validate the separate incident settings used by the native collector."""

import json

from . import native as router

SECONDS_MAX = 86400
SEVERITY = ("warning", "critical")
FAMILIES = ("both", "ipv4", "ipv6")


def categorical(samples, recovery=2, *, short=False, enabled=True):
    return {"samples": samples, "recovery_samples": recovery, "short": short, "enabled": enabled}


def numeric(samples, recovery, warning, maximum, unit, *, low=False, enabled=True):
    return {**categorical(samples, recovery, enabled=enabled), "threshold": warning, "maximum": maximum,
            "unit": unit, "low": low}


SPEC = {
    "wan_route": categorical(2), "wan_v4": categorical(2), "wan_v6": categorical(5),
    "short_wan": categorical(None, None, short=True),
    "ap": categorical(3), "ap6": categorical(3), "dns": categorical(3),
    "loss": numeric(3, 2, 20, 100, "%"),
    "latency": numeric(3, 2, 50, 60000, "ms"),
    "jitter": numeric(3, 2, 20, 60000, "ms"),
    "slow_dns": numeric(3, 2, 500, 60000, "ms"),
    "loss6": numeric(3, 2, 20, 100, "%", enabled=False),
    "latency6": numeric(3, 2, 50, 60000, "ms", enabled=False),
    "jitter6": numeric(3, 2, 20, 60000, "ms", enabled=False),
    "dns6": categorical(3, enabled=False),
    "slow_dns6": numeric(3, 2, 500, 60000, "ms", enabled=False),
    "link": categorical(2),
    "errors": numeric(2, 3, 3, 1000000000, "packets"),
    "drops": numeric(3, 3, 100, 1000000000, "packets"),
    "flaps": numeric(1, 3, 4, 1000000000, "changes"),
    "cpu_load": numeric(5, 2, 90, 100, "%"),
    "cpu": numeric(5, 2, 90, 160, "°C"),
    "nvme": numeric(5, 2, 75, 160, "°C"),
    "conntrack": numeric(3, 2, 80, 100, "%"),
    "memory": numeric(5, 2, None, 1000000000, "MiB", low=True),
    "disk": numeric(3, 2, None, 1000000000, "MiB", low=True),
    "speedtest": categorical(2),
}


def path():
    return router.CONFIG.parent / "alert-rules.json"


def defaults(key):
    spec = SPEC[key]
    short = spec["short"]
    result = {"enabled": spec["enabled"] and not short, "trigger_seconds": 5 if short else None,
              "recovery_seconds": 2 if short else None}
    if "unit" in spec:
        result.update(warning=None, critical=None, recovery=None)
    else:
        result["severity"] = None
    return result


def validate(data):
    if not isinstance(data, dict) or set(data) - {"ntfy_severity", "ntfy_family", "rules"}:
        raise ValueError("Invalid alert settings.")
    severity = data.get("ntfy_severity", "warning")
    family = data.get("ntfy_family", "both")
    if severity not in SEVERITY or family not in FAMILIES:
        raise ValueError("Choose a notification severity and IP family.")
    rules = data.get("rules", {})
    if not isinstance(rules, dict) or rules.keys() - SPEC.keys():
        raise ValueError("Unknown alert rule.")
    normalized = {}
    for key, fields in rules.items():
        spec = SPEC[key]
        base = defaults(key)
        if not isinstance(fields, dict) or fields.keys() - base.keys():
            raise ValueError(f"Invalid fields for the {key} alert rule.")
        rule = {**base, **fields}
        if type(rule["enabled"]) is not bool:
            raise ValueError(f"Choose whether to enable the {key} alert rule.")
        minimum = 2 if spec["short"] else 0
        for name in ("trigger_seconds", "recovery_seconds"):
            value = rule[name]
            if value is None and not spec["short"]:
                continue
            maximum = 60 if spec["short"] else SECONDS_MAX
            if type(value) is not int or not minimum <= value <= maximum:
                raise ValueError(f"Use {minimum}–{maximum} whole seconds for the {key} alert rule.")
        if "unit" in spec:
            for name in ("warning", "critical", "recovery"):
                value = rule[name]
                if value is not None and (type(value) not in (int, float) or not 0 <= value <= spec["maximum"]):
                    raise ValueError(f"Invalid {name} threshold for the {key} alert rule.")
            warning = rule["warning"] if rule["warning"] is not None else spec["threshold"]
            crit, recovery = rule["critical"], rule["recovery"]
            if warning is None and (crit is not None or recovery is not None):
                raise ValueError(f"Set a warning threshold before customizing the {key} alert rule.")
            if warning is not None and ((crit is not None and (crit > warning if spec["low"] else crit < warning))
                    or (recovery is not None and (recovery < warning if spec["low"] else recovery > warning))):
                raise ValueError(f"Set the critical and recovery thresholds on the correct sides of the {key} warning threshold.")
        elif rule["severity"] is not None and rule["severity"] not in SEVERITY:
            raise ValueError(f"Choose an alert severity for the {key} alert rule.")
        changes = {name: value for name, value in rule.items() if value != base[name]}
        if changes:
            normalized[key] = changes
    return {"ntfy_severity": severity, "ntfy_family": family, "rules": normalized}


def read():
    from .alerts import private_read

    try:
        return validate(json.loads(private_read(path(), 65536)))
    except FileNotFoundError:
        return validate({})


def effective():
    """Keep default incident detection available if saved rules need repair."""
    try:
        return read()
    except (ValueError, OSError, RecursionError):
        return validate({})


def settings():
    metadata = {"spec": SPEC, "defaults": {key: defaults(key) for key in SPEC}}
    try:
        return {**metadata, "config": read()}
    except (ValueError, OSError, RecursionError):
        return {**metadata, "config": validate({}), "invalid": True}
