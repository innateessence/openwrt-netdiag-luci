"""Summarize WAN availability, probe coverage and latency under natural load."""

from array import array
import base64
import math
import re
from statistics import median
import sys
import zlib

from . import live, native, windows

UNKNOWN, UP, DOWN = 0, 1, 2
DAY_MINUTES = 1440
HISTORY_DAYS = 30
SEGMENT_MINUTES = {1: 30, 7: 240, HISTORY_DAYS: 720}
ARCHIVE_WINDOW_STEPS = {360: 5, 720: 5, 1440: 5, 4320: 60, 10080: 60, 43200: 180}
MIN_READINGS = 10
HEX_DIGITS = b"0123456789abcdefABCDEF"
UNPACK = bytes.maketrans(HEX_DIGITS, bytes(range(16)) + bytes(range(10, 16)))
FAMILY_STATES = tuple(bytes((value >> shift) & 3 for value in range(256)) for shift in (0, 2))
DOWN_RUN = re.compile(bytes([DOWN]) + b"+")
DOWN_START = re.compile(b"(?<!" + bytes([DOWN]) + b")" + bytes([DOWN]))

TARGETS = tuple((group, key) for group, keys in windows.TARGETS.items() for key in keys)
TARGET_OFFSETS = {target: i * 3 * DAY_MINUTES for i, target in enumerate(TARGETS)}
TARGET_VALUES = len(TARGETS) * 3 * DAY_MINUTES
TARGET_BYTES = TARGET_VALUES * array("I").itemsize
# A valid compressed day may be slightly larger than its uncompressed data.
TARGET_TEXT_LIMIT = 4 * ((TARGET_BYTES + 256 + 2) // 3)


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
    previous = bins[index]
    v4 = verdict(row, wan, False) or previous & 3
    v6 = verdict(row, wan, True) or previous >> 2
    bins[index] = v4 + 4 * v6


def _window(states, start, minutes, width):
    left = len(states) - minutes
    observed = states[left:]
    outages = longest = 0
    for run in DOWN_RUN.finditer(observed):
        outages += 1
        longest = max(longest, run.end() - run.start())

    segments = []
    known = lost = 0
    for a in range(left, len(states), width):
        b = a + width
        down = states.count(DOWN, a, b)
        seen = states.count(UP, a, b) + down
        first = DOWN_START.search(states, a, b) if down else None
        known += seen
        lost += down
        segments.append({"start": (start + a) * 60, "end": (start + b) * 60,
                         "known": seen, "missing": width - seen, "lost": down,
                         "first_outage": (start + first.start()) * 60 if first else None})
    return {"known": known, "missing": minutes - known, "lost": lost,
            "outages": outages, "longest": longest, "segments": segments}


def availability(days, through):
    """Report coverage and outage durations from cached, UTC minute observations."""
    # Keep the minute before the oldest window to distinguish an outage onset
    # from a continuation at the very first segment boundary.
    start = through // 60 - DAY_MINUTES * HISTORY_DAYS
    slots = bytearray(DAY_MINUTES * HISTORY_DAYS + 1)
    for day, text in days:
        if not isinstance(text, str) or len(text) != DAY_MINUTES:
            continue
        left = day * DAY_MINUTES - start
        a, b = max(0, left), min(len(slots), left + DAY_MINUTES)
        if b <= a:
            continue
        try:
            encoded = text[a-left:b-left].encode("ascii")
        except UnicodeError:
            continue
        if not encoded.translate(None, HEX_DIGITS):
            slots[a:b] = encoded.translate(UNPACK)

    results = {}
    for family, encoding in zip(("4", "6"), FAMILY_STATES):
        states = slots.translate(encoding)
        results[family] = {str(days): _window(states, start, days * DAY_MINUTES, width)
                           for days, width in SEGMENT_MINUTES.items()}
    return results


class TargetDay:
    """Bounded minute counters for every ping or DNS target in one UTC day."""

    def __init__(self):
        self.counts = array("I", [0]) * TARGET_VALUES

    def record(self, row, profile):
        minute = row["ts"] // 60 % DAY_MINUTES
        for group, key, record, sent, received in windows.measured_targets(row, profile):
            nodata = windows.no_address(record) if group == "dns6" else 0
            if sent or nodata:
                # Track total observed attempts in the first column so that a
                # genuine DNS no-address result is never treated as a gap.
                offset = TARGET_OFFSETS[group, key] + minute
                self.counts[offset] += sent + nodata
                self.counts[offset + DAY_MINUTES] += received
                self.counts[offset + 2 * DAY_MINUTES] += nodata

    def packed(self):
        if sys.byteorder == "big":
            self.counts.byteswap()
        try:
            compressed = zlib.compress(self.counts, 1)
        finally:
            if sys.byteorder == "big":
                self.counts.byteswap()
        return base64.b64encode(compressed).decode("ascii")


def target_day_present(text):
    return isinstance(text, str) and 0 < len(text) <= TARGET_TEXT_LIMIT and text.isascii()


def _target_day(text):
    if not target_day_present(text):
        return None
    try:
        decoder = zlib.decompressobj()
        raw = decoder.decompress(base64.b64decode(text, validate=True), TARGET_BYTES + 1)
    except (ValueError, zlib.error):
        return None
    if len(raw) != TARGET_BYTES or not decoder.eof or decoder.unused_data:
        return None
    counts = array("I")
    counts.frombytes(raw)
    if sys.byteorder == "big":
        counts.byteswap()
    return counts


def target_windows(days, through):
    """Roll up exact counts and unobserved minutes without keeping a month in RAM."""
    results, bands = {}, []
    end = through // 60 + 1
    for minutes in native.INTERVAL_CHOICES["rolling_minutes"]:
        # Match the leading UTC bucket selected by rollup.uc. The trailing
        # bucket is partial: no collected interval extends past the sample.
        step = ARCHIVE_WINDOW_STEPS.get(minutes, 1)
        start = (end - 1) // step * step + step - minutes
        span = end - start
        bins = min(30, minutes)
        series = {group: {key: [] for key in keys} for group, keys in windows.TARGETS.items()}
        for i in range(bins):
            a = start + i * span // bins
            b = start + (i + 1) * span // bins
            totals = [[0, 0, 0, b - a] for _ in TARGETS]
            for (group, key), total in zip(TARGETS, totals):
                series[group][key].append(total)
            bands.append((a, b, totals))
        results[str(minutes)] = {"start": start * 60, **series}

    for day, text in days:
        start = day * DAY_MINUTES
        clips = [(max(0, a - start), min(DAY_MINUTES, b - start), totals)
                 for a, b, totals in bands if a < start + DAY_MINUTES and start < b]
        if not clips:
            continue
        counts = _target_day(text)
        if counts is None:
            continue
        for a, b, totals in clips:
            for target, total in zip(TARGETS, totals):
                offset = TARGET_OFFSETS[target]
                sent = counts[offset + a:offset + b]
                observed = len(sent) - sent.count(0)
                if not observed:
                    continue
                replies = offset + DAY_MINUTES
                nodata = replies + DAY_MINUTES
                no_address = sum(counts[nodata + a:nodata + b]) if target[0] == "dns6" else 0
                total[0] += sum(sent) - no_address
                total[1] += sum(counts[replies + a:replies + b])
                total[2] += no_address
                total[3] -= observed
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
