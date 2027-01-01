"""Trim native UTC history under the collector's exclusive cycle lock."""

from calendar import monthrange
from datetime import date, datetime, timezone
import errno
import json
import os
from pathlib import Path
import re
import stat
from contextlib import ExitStack

DAY_FILE = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2})\.jsonl(\.trim)?")
# The collector writes these first. Avoid decoding every port's counters just
# to find timestamps in a boundary date. Older formats use the JSON fallback.
SAMPLE_TIME = re.compile(
    rb'^\s*\{\s*(?:"wan_interface"\s*:\s*"[^"]*"\s*,\s*)?'
    rb'"ts"\s*:\s*([0-9]{1,18})\s*[,}]'
)
BLOCK = 65536
METRIC_BLOCK = 1024 * 1024


def _cutoff(now, count, unit):
    """Subtract calendar periods in UTC, clipping e.g. March 31 to February 28."""
    if count is None:
        return None
    if unit == "days":
        return max(0, now - count * 86400)
    current = datetime.fromtimestamp(now, timezone.utc)
    months = count * (12 if unit == "years" else 1)
    year, month = divmod(current.year * 12 + current.month - 1 - months, 12)
    if year < 1970:
        return 0
    month += 1
    day = min(current.day, monthrange(year, month)[1])
    return int(current.replace(year=year, month=month, day=day).timestamp())


def _files(history):
    """Find only our regular, unshared files. Recover interrupted compactions."""
    directory = history.lstat()
    if not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.geteuid():
        raise PermissionError("Unsafe history directory")
    for path in history.iterdir():
        name = DAY_FILE.fullmatch(path.name)
        if not name:
            continue
        try:
            day = date.fromisoformat(name[1])
        except ValueError:
            continue
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != directory.st_uid or info.st_nlink != 1:
            continue
        if name[2]:
            path.unlink()
        else:
            yield day, path, info


def _timestamp(line):
    match = SAMPLE_TIME.match(line)
    if match:
        return int(match[1])
    try:
        row = json.loads(line)
    except (ValueError, RecursionError):
        return None
    ts = row.get("ts") if isinstance(row, dict) else None
    return ts if type(ts) is int and ts >= 0 else None


def _records(source, cutoff, metric_cutoffs):
    """Index a day by timestamp and byte position, projecting retained lengths if needed."""
    start = 0
    read_size = METRIC_BLOCK if metric_cutoffs else BLOCK
    while line := source.readline(read_size):
        complete = line.endswith(b"\n")
        projected = _expire_metrics(line, metric_cutoffs) if metric_cutoffs and complete else line
        ts = _timestamp(projected[:BLOCK])
        while line and not line.endswith(b"\n"):
            line = source.readline(BLOCK)
        end = source.tell()
        # Preserve unknown timestamps until the day expires. Under size
        # pressure, evict damaged records before timestamped observations.
        if ts is None or cutoff is None or ts >= cutoff:
            length = len(projected) if complete else end - start
            yield ts if ts is not None else -1, start, end, length
        start = end


def _ranges(records):
    """Coalesce adjacent records, retaining their original bytes and file order."""
    ranges = []
    for start, end in sorted(records):
        if ranges and ranges[-1][1] == start:
            ranges[-1] = (ranges[-1][0], end)
        else:
            ranges.append((start, end))
    return ranges


def _select(source, cutoff, limit, remaining, metric_cutoffs):
    """Choose by sample time, breaking ties in favor of the later append."""
    records = _records(source, cutoff, metric_cutoffs)
    if remaining is None:
        return _ranges((start, end) for _, start, end, _ in records), None

    keep = []
    for _, start, end, length in sorted(records, reverse=True):
        if length > limit:
            # A pre-upgrade record may itself exceed a new cap. Discard only
            # that record, without consuming the budget for older readings.
            continue
        if length > remaining:
            # The next eligible record would cross the boundary. Skipping it
            # to fit smaller, older records would violate oldest-first eviction.
            remaining = 0
            break
        keep.append((start, end))
        remaining -= length
        if remaining == 0:
            break
    return _ranges(keep), remaining


def _copy(source, out, start, end):
    """Let the filesystem copy or clone the retained suffix when supported."""
    if hasattr(os, "copy_file_range"):
        out.flush()
        try:
            while start < end:
                length = min(1 << 30, end - start)
                copied = os.copy_file_range(source.fileno(), out.fileno(), length, offset_src=start)
                if not copied:
                    break
                start += copied
        except OSError as exc:
            if exc.errno not in (errno.ENOSYS, errno.EXDEV, errno.EINVAL, errno.EOPNOTSUPP):
                raise
    source.seek(start)
    while source.tell() < end:
        block = source.read(min(BLOCK, end - source.tell()))
        if not block:
            raise OSError("History changed during retention")
        out.write(block)


def _replace(path, source, ranges):
    """Publish a complete replacement or leave the original in place."""
    temp = path.with_suffix(".jsonl.trim")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as out:
            for start, end in ranges:
                _copy(source, out, start, end)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def _plan(history, cutoff, limit, *, days=None, now=None):
    """Account for newer days first, optionally sizing records after metric expiry."""
    remaining = limit
    boundary = datetime.fromtimestamp(cutoff, timezone.utc).date() if cutoff else None
    for day, path, info in sorted(_files(history), reverse=True):
        if remaining == 0 or (boundary and day < boundary):
            yield path, info, []
            continue
        check_age = day == boundary and cutoff % 86400 != 0
        metrics = _metric_cutoffs(day, days, now) if days and limit is not None else {}
        if metrics and _checked_days.get(path) == _day_stamp(metrics, info):
            metrics = {}
        if not check_age and not metrics and (remaining is None or remaining >= info.st_size):
            if remaining is not None:
                remaining -= info.st_size
            continue
        with path.open("rb") as source:
            ranges, remaining = _select(source, cutoff if check_age else None, limit, remaining, metrics)
            if source.tell() != info.st_size:
                raise OSError("History changed during retention")
        if ranges != [(0, info.st_size)]:
            yield path, info, ranges


def _check_file(path, expected):
    current = path.lstat()
    if (not os.path.samestat(current, expected) or current.st_nlink != 1
            or current.st_size != expected.st_size or current.st_mtime_ns != expected.st_mtime_ns):
        raise OSError("History changed during retention")


PROBE_FIELDS = {
    "latency": ("avg_ms",),
    "jitter": ("jitter_ms",),
    "loss": ("sent", "received", "loss_pct", "last_replies"),
}


def _expire_metrics(line, cutoffs):
    """Remove only the expired measurements, retaining the complete rest of the sample."""
    ts = _timestamp(line)
    if ts is None or ts >= max(cutoffs.values()):
        return line
    try:
        sample = json.loads(line)
        if not isinstance(sample, dict) or sample.get("ts") != ts:
            return line
        changed = False
        if ts < cutoffs.get("dns", 0):
            for key in ("dns", "dns6"):
                if key in sample:
                    del sample[key]
                    changed = True
        probes = sample.get("probes")
        if isinstance(probes, dict):
            for metric, fields in PROBE_FIELDS.items():
                if ts >= cutoffs.get(metric, 0):
                    continue
                for probe in probes.values():
                    if isinstance(probe, dict):
                        for key in fields:
                            if key in probe:
                                del probe[key]
                                changed = True
            for probe in probes.values():
                if (isinstance(probe, dict) and "rtt_samples" in probe and
                        "avg_ms" not in probe and "jitter_ms" not in probe):
                    del probe["rtt_samples"]
                    changed = True
        if changed:
            return json.dumps(sample, separators=(",", ":"), allow_nan=False).encode() + b"\n"
    except (ValueError, RecursionError):
        pass  # A malformed record must not damage the rest of the day.
    return line


def _rewrite_metrics(path, info, cutoffs):
    """Stage only changed days. A failed rewrite leaves the original intact."""
    temp = path.with_suffix(".jsonl.trim")
    output = None
    try:
        with path.open("rb") as source, ExitStack() as stack:
            while True:
                start = source.tell()
                line = source.readline(METRIC_BLOCK)
                if not line:
                    break
                # Never parse a fragment of a torn or unreasonably large row.
                if not line.endswith(b"\n"):
                    while line and not line.endswith(b"\n"):
                        if output:
                            output.write(line)
                        line = source.readline(BLOCK)
                    if output:
                        output.write(line)
                    continue
                updated = _expire_metrics(line, cutoffs)
                if output is None and updated != line:
                    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    output = stack.enter_context(os.fdopen(fd, "wb"))
                    _copy(source, output, 0, start)
                    source.seek(start + len(line))
                if output:
                    output.write(updated)
            if output is None:
                return False
            output.flush()
            os.fsync(output.fileno())
        _check_file(path, info)
        os.replace(temp, path)
        return True
    finally:
        if output is not None:
            temp.unlink(missing_ok=True)


# Only the collector holding cycle.lock touches this cache. Recheck a modified
# day, a newly changed policy, or a boundary advancing into the next UTC hour.
_checked_days = {}


def _metric_cutoffs(day, days, now):
    start = (day - date(1970, 1, 1)).days * 86400
    return {key: min(start + 86400, now - age * 86400) for key, age in days.items()
            if now - age * 86400 > start}


def _day_stamp(cutoffs, info):
    hours = {key: value // 3600 for key, value in cutoffs.items()}
    return hours, info.st_ino, info.st_size, info.st_mtime_ns


def _prune_metrics(history, days, now):
    if not days:
        return False
    changed = False
    checked = {}
    for day, path, info in _files(history):
        cutoffs = _metric_cutoffs(day, days, now)
        if not cutoffs:
            continue
        stamp = _day_stamp(cutoffs, info)
        if _checked_days.get(path) != stamp:
            if _rewrite_metrics(path, info, cutoffs):
                stamp = _day_stamp(cutoffs, path.lstat())
                changed = True
        checked[path] = stamp
    _checked_days.clear()
    _checked_days.update(checked)
    return changed


def enforce(history: Path, profile: dict, now: int) -> bool:
    """Return whether records were evicted from the selected storage location."""
    limit = profile["retention_bytes"]
    cutoff = _cutoff(now, profile["retention_count"], profile["retention_unit"])
    days = profile.get("metric_days", {})
    if limit is None and cutoff is None and not days:
        return False

    # Determine the complete policy before deleting anything. Free fully
    # expired files first so a partial day can be rewritten on a tight volume.
    # Reclaim entire days expired by age before rewriting individual fields.
    # Count the compacted records toward the shared byte limit.
    changed = False
    if days and cutoff:
        boundary = datetime.fromtimestamp(cutoff, timezone.utc).date()
        for day, path, info in _files(history):
            if day < boundary:
                _check_file(path, info)
                path.unlink()
                changed = True
    try:
        changed = _prune_metrics(history, days, now) or changed
    except OSError as exc:
        # A nearly full volume may have no space to stage even the first
        # rewrite. Reclaim only entire days the shared policy would evict
        # after metric compaction. Raw sizes can put eligible days over budget.
        if exc.errno != errno.ENOSPC or (limit is None and cutoff is None):
            raise
        changes = list(_plan(history, cutoff, limit, days=days, now=now))
        reclaimed = _remove_whole_days(changes)
        if not reclaimed and cutoff is not None:
            reclaimed = _enforce_shared(history, cutoff, None)
        if not reclaimed:
            raise
        changed = True
        _prune_metrics(history, days, now)
    if limit is None and cutoff is None:
        return changed
    return _enforce_shared(history, cutoff, limit) or changed


def _remove_whole_days(changes):
    removed = False
    for path, info, ranges in reversed(changes):
        if not ranges:
            _check_file(path, info)
            path.unlink()
            removed = True
    return removed


def _enforce_shared(history, cutoff, limit):
    """Free whole out-of-policy days first to leave room for partial trims."""
    changes = list(_plan(history, cutoff, limit))
    _remove_whole_days(changes)
    for path, info, ranges in reversed(changes):
        if ranges:
            _check_file(path, info)
            with path.open("rb") as source:
                _replace(path, source, ranges)
    return bool(changes)
