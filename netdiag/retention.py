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


def _records(source, cutoff):
    """Index one boundary day by timestamp and byte position, without loading payloads."""
    start = 0
    while line := source.readline(BLOCK):
        ts = _timestamp(line)
        while line and not line.endswith(b"\n"):
            line = source.readline(BLOCK)
        end = source.tell()
        # Preserve unknown timestamps until the day expires. Under size
        # pressure, evict damaged records before timestamped observations.
        if ts is None or cutoff is None or ts >= cutoff:
            yield ts if ts is not None else -1, start, end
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


def _select(source, cutoff, limit, remaining):
    """Choose by sample time, breaking ties in favor of the later append."""
    records = _records(source, cutoff)
    if remaining is None:
        return _ranges((start, end) for _, start, end in records), None

    keep = []
    for _, start, end in sorted(records, reverse=True):
        length = end - start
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


def _plan(history, cutoff, limit):
    """Account for newer days first. Read only files that need a partial trim."""
    remaining = limit
    boundary = datetime.fromtimestamp(cutoff, timezone.utc).date() if cutoff else None
    for day, path, info in sorted(_files(history), reverse=True):
        if remaining == 0 or (boundary and day < boundary):
            yield path, info, []
            continue
        check_age = day == boundary and cutoff % 86400 != 0
        if not check_age and (remaining is None or remaining >= info.st_size):
            if remaining is not None:
                remaining -= info.st_size
            continue
        with path.open("rb") as source:
            ranges, remaining = _select(source, cutoff if check_age else None, limit, remaining)
            if source.tell() != info.st_size:
                raise OSError("History changed during retention")
        if ranges != [(0, info.st_size)]:
            yield path, info, ranges


def _check_file(path, expected):
    current = path.lstat()
    if (not os.path.samestat(current, expected) or current.st_nlink != 1
            or current.st_size != expected.st_size or current.st_mtime_ns != expected.st_mtime_ns):
        raise OSError("History changed during retention")


def enforce(history: Path, profile: dict, now: int) -> bool:
    """Return whether records were evicted from the selected storage location."""
    limit = profile["retention_bytes"]
    cutoff = _cutoff(now, profile["retention_count"], profile["retention_unit"])
    if limit is None and cutoff is None:
        return False

    # Determine the complete policy before deleting anything. Free fully
    # expired files first so a partial day can be rewritten on a tight volume.
    changes = list(_plan(history, cutoff, limit))
    for path, info, ranges in reversed(changes):
        if not ranges:
            _check_file(path, info)
            path.unlink()
    for path, info, ranges in reversed(changes):
        if ranges:
            _check_file(path, info)
            with path.open("rb") as source:
                _replace(path, source, ranges)
    return bool(changes)
