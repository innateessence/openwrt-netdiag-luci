"""Summarize observed WAN availability and latency under natural load."""

import math
from statistics import median

from . import live

UNKNOWN, UP, DOWN = 0, 1, 2
DAY_MINUTES = 1440
MIN_READINGS = 10


def verdict(row, wan, six):
    """An absent measurement cannot establish an outage or a recovery."""
    if row.get("wan_interface") != wan or row.get("startup"):
        return UNKNOWN
    if not six and row.get("https_fallback") == 1:
        return UP
    probes = row.get("probes")
    if not isinstance(probes, dict):
        return UNKNOWN
    attempted = 0
    for key in (("cf6", "google6") if six else ("cf", "google")):
        p = probes.get(key)
        if not isinstance(p, dict):
            continue
        sent, got = p.get("sent"), p.get("received")
        if type(sent) is not int or type(got) is not int or not 0 <= got <= sent <= 60 or not sent:
            continue
        attempted += 1
        if got:
            return UP
    return DOWN if attempted == 2 or (not six and row.get("route4") is False) else UNKNOWN


def record(bins, row, wan):
    """Pack two independent two-bit family states into one UTC minute slot."""
    index = row["ts"] // 60 % DAY_MINUTES
    bins[index] = verdict(row, wan, False) + 4 * verdict(row, wan, True)


def availability(days, through):
    end = through // 60
    start = end - DAY_MINUTES * 30 + 1
    slots = bytearray(30 * DAY_MINUTES)
    for day, text in days:
        if not isinstance(text, str) or len(text) != DAY_MINUTES:
            continue
        left = day * DAY_MINUTES - start
        a, b = max(0, left), min(len(slots), left + DAY_MINUTES)
        if b <= a:
            continue
        try:
            slots[a:b] = bytes(int(c, 16) for c in text[a-left:b-left])
        except ValueError:
            continue
    results = {}
    for six in (False, True):
        windows = {}
        known = lost = runs = longest = streak = 0
        for count, value in enumerate(reversed(slots), 1):
            state = (value >> (2 if six else 0)) & 3
            if state in (UP, DOWN):
                known += 1
            if state == DOWN:
                lost += 1
                runs += int(streak == 0)
                streak += 1
                longest = max(longest, streak)
            else:
                streak = 0
            if count in (1440, 10080, 43200):
                windows[str(count // 1440)] = {
                    "known": known, "missing": count - known, "lost": lost,
                    "outages": runs, "longest": longest,
                }
        results["6" if six else "4"] = windows
    return results


def _finite(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def load_latency(profile, through):
    """Use synchronous WAN rates and ping pairs from the last hour only."""
    down, up = profile.get("wan_download_mbps"), profile.get("wan_upload_mbps")
    if not all(_finite(n) and n for n in (down, up)):
        return {"state": "unconfigured"}
    try:
        _, at, rows = live.buffered(profile, 1)
    except (ValueError, OSError):
        return {"state": "unavailable"}
    if abs(at - through) > 120:
        return {"state": "unavailable"}
    return summarize_load(rows, through, down, up)


def summarize_load(rows, through, down, up):
    samples = {f: {k: [] for k in ("idle", "down", "up")} for f in ("4", "6")}
    for r in rows:
        if not through - 3600 < r[0] <= through or not all(map(_finite, r[13:15])):
            continue
        rx, tx = r[13]/down, r[14]/up
        if max(rx, tx) <= .2:
            kind = "idle"
        elif rx >= .8 and tx <= .2:
            kind = "down"
        elif tx >= .8 and rx <= .2:
            kind = "up"
        else:
            continue
        for family, offset in (("4", 1), ("6", 19)):
            a, b = r[offset:offset + 2]
            if _finite(a) and _finite(b):
                samples[family][kind].append((a + b) / 2)
    result = {"state": "ready"}
    for family, values in samples.items():
        result[family] = {k: {"n": len(v), "ms": round(median(v), 2) if len(v) >= MIN_READINGS else None}
                          for k, v in values.items()}
    return result
