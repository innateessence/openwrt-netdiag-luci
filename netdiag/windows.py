"""Live summaries from scheduled measurements, including recent retained history."""

from itertools import islice
import json
import os
from pathlib import Path
import stat
import time

from .retention import BLOCK, SAMPLE_TIME


DOMAINS = ("openwrt", "google", "cloudflare")
TARGETS = {"probes": ("cf", "google", "ap", "cf6", "google6", "ap6"),
           "dns": DOMAINS, "dns6": DOMAINS}
# A native minute with all 128 ports is well under 256 KiB. Bound both the
# allocation per line and the work to resume from a large or damaged journal.
MAX_LINE = 256 * 1024
MAX_TAIL = 8 * 1024 * 1024
MAX_ROWS = 4096


def _tail(stream, end):
    """Read newest-first, bounding even a single unterminated record."""
    first = max(0, end - MAX_TAIL)
    fragment = b""
    while end > first:
        size = min(BLOCK, end - first)
        end -= size
        stream.seek(end)
        lines = (stream.read(size) + fragment).split(b"\n")
        while len(lines) > 1:
            yield lines.pop()
        fragment = lines[0][:MAX_LINE + 1]
    if not first:
        yield fragment


def _read_day(path, first, last):
    """Yield complete records in the requested part of one UTC day."""
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1:
            return
        with path.open("rb") as stream:
            lines = _tail(stream, info.st_size)
            next(lines, None)  # Empty suffix or a torn final line.
            for line in islice(lines, MAX_ROWS):
                if not line or len(line) > MAX_LINE:
                    continue
                # Avoid decoding ports, events and other data for older rows.
                prefix = SAMPLE_TIME.match(line)
                if prefix and not first <= int(prefix[1]) <= last:
                    continue
                try:
                    sample = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                ts = sample.get("ts") if isinstance(sample, dict) else None
                if type(ts) is not int or not first <= ts <= last:
                    continue
                probes = sample.get("probes")
                if (isinstance(sample.get("system"), dict) and isinstance(probes, dict)
                        and all(isinstance(probes.get(k), dict) for k in ("cf", "google"))):
                    yield sample
    except OSError:
        # An absent history file or disconnected disk must not interrupt probes.
        return


def _duration(value):
    return type(value) in (int, float) and 0 <= value <= 1e15


def _timing(row, field, subtract=0):
    """Count actual timings, excluding the first RTT in each jitter batch."""
    if row.get(field) is None:
        return 0
    samples = row["received"] if field == "elapsed_ms" else row.get("rtt_samples", row["received"])
    if type(samples) is not int or not 0 < samples <= row["received"]:
        return 0
    if subtract and "jitter_pairs" in row:
        return row["jitter_pairs"]
    return max(0, samples - subtract)


def _mean(rows, field, subtract=0):
    """Weight latency and DNS by replies, and jitter by within-batch RTT pairs."""
    total = 0
    weight = 0
    for row in rows:
        n = _timing(row, field, subtract)
        if n:
            weight += n
            total += row[field] * n
    return (round(total / weight, 4) if weight else None), weight


def measured_targets(sample, profile=None):
    """Yield target counters within the configured WAN and LAN measurement scope."""
    same_wan = profile is None or sample.get("wan_interface") in (None, profile["wan_interface"])
    for group, targets in TARGETS.items():
        source = sample.get(group)
        if not isinstance(source, dict):
            continue
        for key in targets:
            row = source.get(key)
            if not isinstance(row, dict):
                continue
            if profile is not None and key in ("ap", "ap6"):
                # Legacy AP measurements have no reliable identity.
                address = profile.get("access_point_ipv6" if key == "ap6" else "access_point_ipv4")
                if (not address or sample.get(key + "_id") != address
                        or sample.get("lan_bridge") != profile.get("lan_bridge")):
                    continue
            elif group == "probes" and not same_wan:
                continue
            sent, received = row.get("sent"), row.get("received")
            # Older DNS samples recorded a single result as a boolean.
            if group != "probes" and sent is None and received is None and type(row.get("ok")) is bool:
                sent, received = 1, int(row["ok"])
            if type(sent) is not int or type(received) is not int or not 0 <= received <= sent <= 60:
                continue
            yield group, key, row, sent, received


def no_address(row):
    value = row.get("nodata", 0)
    return value if type(value) is int and 0 <= value <= 12 else 0


def _record(sample, profile=None):
    """Keep only measured targets, without retaining interfaces or raw replies."""
    record = {name: {} for name in TARGETS}
    for group, key, row, sent, received in measured_targets(sample, profile):
        item = {"sent": sent, "received": received}
        if group == "probes":
            samples = row.get("rtt_samples", received)
            item["rtt_samples"] = samples if type(samples) is int and 0 <= samples <= received else 0
            for field in ("avg_ms", "jitter_ms"):
                if _duration(row.get(field)):
                    item[field] = row[field]
        else:
            item["nodata"] = no_address(row)
            if _duration(row.get("elapsed_ms")):
                item["elapsed_ms"] = row["elapsed_ms"]
        record[group][key] = item
    return record


def _combine(records, group):
    results = {}
    for key in TARGETS[group]:
        rows = [r[group][key] for r in records if key in r[group]]
        if not rows:
            continue
        sent = sum(row["sent"] for row in rows)
        received = sum(row["received"] for row in rows)
        result = {"sent": sent, "received": received}
        if group == "probes":
            result["avg_ms"], result["rtt_samples"] = _mean(rows, "avg_ms")
            result["jitter_ms"], result["jitter_pairs"] = _mean(rows, "jitter_ms", 1)
            result["loss_pct"] = 100 * (sent - received) / sent if sent else None
        else:
            elapsed, _ = _mean(rows, "elapsed_ms")
            result.update(elapsed_ms=elapsed,
                          nodata=sum(row["nodata"] for row in rows),
                          ok=bool(received) if sent else None)
        results[key] = result
    return results


def _coverage(batches, suffix):
    """Count measured minutes, never inferring coverage from the worker uptime."""
    covered = {key: set() for key in ("loss", "latency", "jitter", "dns")}
    for ts, record in batches:
        minute = ts // 60
        pair = [record["probes"].get(key + suffix, {}) for key in ("cf", "google")]
        if all(p.get("sent") for p in pair):
            covered["loss"].add(minute)
            if all(_timing(p, "avg_ms") for p in pair):
                covered["latency"].add(minute)
            if all(_timing(p, "jitter_ms", 1) for p in pair):
                covered["jitter"].add(minute)
        queries = record["dns" + suffix]
        if all(k in queries and (queries[k]["sent"] or (suffix and queries[k]["nodata"]))
               for k in DOMAINS):
            covered["dns"].add(minute)
    return {key: len(minutes) for key, minutes in covered.items()}


class LiveWindows:
    """One hour of UTC minute slots, matching the native hour chart."""

    def __init__(self):
        self.batches = {}
        self.revisit_at = None

    def _trim(self, now):
        first = max(0, (now // 60 - 59) * 60)
        self.batches = {ts: row for ts, row in self.batches.items() if first <= ts <= now}
        return first

    def _add(self, ts, record):
        # Different batches can share an epoch second after a clock
        # adjustment. Preserve both, as the charts do.
        if ts in self.batches:
            pair = (self.batches[ts], record)
            record = {group: _combine(pair, group) for group in TARGETS}
        self.batches[ts] = record

    def restore(self, history, profile, now, *, skip_last=False):
        """Resume without double-counting a live batch when disk access returns."""
        self.revisit_at = None
        if type(now) not in (int, float) or not 0 <= now < 253402300800:
            return  # Outside years 1970–9999, or no usable clock.
        now = int(now)
        first = self._trim(now)
        if history is None:
            return
        in_memory = set(self.batches)
        for day in range(first // 86400, now // 86400 + 1):
            start = day * 86400
            path = Path(history) / time.strftime("%Y-%m-%d.jsonl", time.gmtime(start))
            for sample in _read_day(path, max(first, start), start + 86399):
                ts = sample["ts"]
                # Newest first. Only skip the just-appended batch, since an
                # older one at the same second may now be due after rollback.
                if skip_last and ts == now:
                    skip_last = False
                    continue
                if ts in in_memory or sample.get("startup") is True:
                    continue
                if ts > now:
                    if self.revisit_at is None or ts < self.revisit_at:
                        self.revisit_at = ts
                    continue
                # Pre-0.4.1 rows lack a startup flag. A five-ping sample can
                # also be a full minute at a 12-second cadence, so never guess.
                record = _record(sample, profile)
                if any(record.values()):
                    self._add(ts, record)

    def update(self, sample, *, initial=False):
        ts = sample.get("ts")
        now = ts if type(ts) is int else int(time.monotonic())
        self._trim(now)
        record = _record(sample)
        if not initial and not sample.get("startup"):
            self._add(now, record)
        windows = {}
        for minutes in (1, 5, 10, 15, 30, 60):
            first = (now // 60 - minutes + 1) * 60
            recent = [(ts, row) for ts, row in self.batches.items() if ts >= first]
            # A quick snapshot is useful only while the selected range is empty.
            records = [row for _, row in recent] or [record]
            windows[str(minutes)] = {
                "minutes": len({ts // 60 for ts, _ in recent}),
                "initial": not recent,
                "coverage": {"4": _coverage(recent, ""), "6": _coverage(recent, "6")},
                **{group: _combine(records, group) for group in TARGETS},
            }
        return windows
