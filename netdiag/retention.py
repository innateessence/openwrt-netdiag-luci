"""Trim native UTC history under the collector's exclusive cycle lock."""

from calendar import monthrange
from datetime import date, datetime, timezone
import errno
import json
import os
from pathlib import Path
import re
import stat

DAY_FILE = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2})\.jsonl(\.trim)?")
# The collector writes these first. Avoid decoding every port's counters just
# to find timestamps in a boundary date. Older formats use the JSON fallback.
SAMPLE_TIME = re.compile(
    rb'^\s*\{\s*(?:"wan_interface"\s*:\s*"[^"]*"\s*,\s*)?'
    rb'"ts"\s*:\s*([0-9]{1,18})\s*[,}]'
)
BLOCK = 65536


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
            yield day, path, info.st_size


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


def _live_ranges(source, cutoff):
    """Keep contiguous byte ranges, even if a clock change reordered samples."""
    ranges = []
    start = 0
    while line := source.readline(BLOCK):
        ts = _timestamp(line)
        # Bound memory even for a large or damaged line. Keep an unknown timestamp
        # until the entire date expires or its bytes exceed the size budget.
        while line and not line.endswith(b"\n"):
            line = source.readline(BLOCK)
        end = source.tell()
        if ts is None or ts >= cutoff:
            if ranges and ranges[-1][1] == start:
                ranges[-1] = (ranges[-1][0], end)
            else:
                ranges.append((start, end))
        start = end
    return ranges


def _fit(source, ranges, budget):
    """Keep the newest suffix of whole records that fits in the remaining bytes."""
    keep = []
    for start, end in reversed(ranges):
        if budget >= end - start:
            keep.append((start, end))
            budget -= end - start
            continue
        if budget:
            source.seek(end - budget - 1)
            while source.tell() < end:
                part = source.readline(min(BLOCK, end - source.tell()))
                if not part:
                    raise OSError("History changed during retention")
                if part.endswith(b"\n"):
                    break
            if source.tell() < end:
                keep.append((source.tell(), end))
        break
    return keep[::-1]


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
    if not ranges:
        path.unlink()
        return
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


def enforce(history: Path, profile: dict, now: int) -> bool:
    """Return whether records were evicted from the selected storage location."""
    remaining = profile["retention_bytes"]
    cutoff = _cutoff(now, profile["retention_count"], profile["retention_unit"])
    if remaining is None and cutoff is None:
        return False
    boundary = datetime.fromtimestamp(cutoff, timezone.utc).date() if cutoff else None
    changed = False
    # Charge the newest dates first. The size and time boundaries are the only
    # files that can need reading, regardless of how many years are retained.
    for day, path, size in sorted(_files(history), reverse=True):
        if remaining == 0 or (boundary and day < boundary):
            path.unlink()
            changed = True
            continue
        check_age = day == boundary and cutoff % 86400 != 0
        if not check_age and (remaining is None or remaining >= size):
            if remaining is not None:
                remaining -= size
            continue
        with path.open("rb") as source:
            ranges = _live_ranges(source, cutoff) if check_age else [(0, size)]
            if remaining is not None:
                length = sum(end - start for start, end in ranges)
                if length > remaining:
                    ranges = _fit(source, ranges, remaining)
                remaining = max(0, remaining - length)
            if ranges != [(0, size)]:
                _replace(path, source, ranges)
                changed = True
    return changed
