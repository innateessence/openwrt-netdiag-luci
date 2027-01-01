"""Live summaries computed from bounded, in-memory batches, never from chart averages."""

from collections import deque
from math import isfinite
import time


def _mean(rows, field, subtract=0):
    """Weight latency and DNS by replies, and jitter by within-batch RTT pairs."""
    total = 0
    weight = 0
    for row in rows:
        value = row.get(field)
        if type(value) not in (int, float) or not isfinite(value):
            continue
        samples = row["received"] if field == "elapsed_ms" else row.get("rtt_samples", row["received"])
        if type(samples) is not int or not 0 < samples <= row["received"]:
            continue
        n = max(0, samples - subtract)
        weight += n
        total += value * n
    return (round(total / weight, 4) if weight else None), weight


def _combine(records, group):
    by_target = {}
    for record in records:
        for key, row in record.get(group, {}).items():
            if not isinstance(row, dict):
                continue
            sent, received = row.get("sent"), row.get("received")
            if type(sent) is int and type(received) is int and 0 <= received <= sent:
                by_target.setdefault(key, []).append(row)

    results = {}
    for key, rows in by_target.items():
        sent = sum(row["sent"] for row in rows)
        received = sum(row["received"] for row in rows)
        result = {"sent": sent, "received": received}
        if group == "probes":
            result["avg_ms"], result["rtt_samples"] = _mean(rows, "avg_ms")
            # Never create an extra jitter measurement between two batches.
            result["jitter_ms"], result["jitter_pairs"] = _mean(rows, "jitter_ms", 1)
            result["loss_pct"] = 100 * (sent - received) / sent if sent else None
        else:
            elapsed, _ = _mean(rows, "elapsed_ms")
            result.update(elapsed_ms=elapsed,
                          nodata=sum(row.get("nodata", 0) for row in rows),
                          ok=bool(received) if sent else None)
        results[key] = result
    return results


class LiveWindows:
    """Keep up to an hour of minute batches for one collector generation."""

    def __init__(self):
        self.batches = deque(maxlen=60)

    def update(self, sample, *, initial=False):
        now = time.monotonic()
        groups = ("probes", "dns", "dns6")
        record = {key: sample.get(key, {}) for key in groups}
        # A quick startup reading makes the page useful immediately. It must
        # never be added on top of a full minute's worth of measurements.
        if not initial:
            self.batches.append((now, record))
        windows = {}
        for minutes in (1, 5, 15, 60):
            recent = [r for at, r in self.batches if now - at < minutes * 60][-minutes:]
            windows[str(minutes)] = {
                "minutes": len(recent),
                **{group: _combine(recent or [record], group) for group in groups},
            }
        return windows
