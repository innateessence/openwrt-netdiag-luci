"""Exact byte totals over retained, completed counter intervals."""

from bisect import bisect_left
from datetime import date
import hashlib
import json
import os
import re
import stat
import time

from . import archives, native
from .archives import DAY, EPOCH, _lines, _open
from .config import INTERFACE_NAME
from .retention import _timestamp

MAX_SUMMARY = 64 * 1024
MAX_SPAN = 32 * DAY
MAX_TIMESTAMP = 2**32 - 1
MAX_BYTES = 2**64 - 1
MAX_SCAN_BYTES = 192 * 1024 * 1024
MAX_SCAN_SECONDS = 10
DECIMAL = re.compile(r"[0-9]{1,20}")
SCOPES = ("Both", "WAN", "LAN")
SUMMARY_VERSION = 3


def epoch(value):
    if not value.isascii() or not value.isdigit() or len(value) > 10:
        raise ValueError("Invalid usage timestamp.")
    timestamp = int(value)
    if not 0 <= timestamp <= MAX_TIMESTAMP:
        raise ValueError("Invalid usage timestamp.")
    return timestamp


def byte_count(value):
    if isinstance(value, str) and DECIMAL.fullmatch(value):
        number = int(value)
        if number <= MAX_BYTES:
            return number
    return None


class CounterTotal:
    """Coalesce adjacent readings, accepting disjoint spans even after an NTP step."""

    def __init__(self):
        self.bytes = self.seconds = 0
        self.ranges = []
        self.overlap = False

    def add(self, number, start, end, seconds=None):
        items = self.ranges
        i = bisect_left(items, (start,))
        if (i and items[i-1][1] > start) or (i < len(items) and items[i][0] < end):
            self.overlap = True
            return False
        self.bytes += number
        self.seconds += end - start if seconds is None else seconds
        if i and items[i-1][1] == start:
            i -= 1
            start = items.pop(i)[0]
        if i < len(items) and items[i][0] == end:
            end = items.pop(i)[1]
        items.insert(i, (start, end))
        return True

    def result(self):
        return [str(self.bytes) if self.seconds else None, self.seconds, self.overlap]


def interval(row, until):
    data = row.get("traffic_usage")
    if not isinstance(data, dict) or data.get("v") != 1:
        return None
    since, ports = data.get("from"), data.get("ports")
    if (type(since) is int and 30 <= until - since <= 150 and isinstance(ports, dict)
            and row.get("startup") is not True):
        return since, ports
    return None


def readings(ports, names):
    for name in names & ports.keys():
        values = ports[name]
        if isinstance(values, list) and len(values) == 2:
            for direction, value in enumerate(values):
                number = byte_count(value)
                if number is not None:
                    yield name, direction, number


def split_readings(row, ports, names):
    """Yield total and WAN bytes, leaving unavailable splits as None."""
    wan = row["traffic_usage"].get("wan")
    historical_wan = row.get("wan_interface")
    for name, direction, total in readings(ports, names):
        if name == historical_wan:
            yield name, direction, total, total
            continue
        parts = wan.get(name) if isinstance(wan, dict) else None
        measured = byte_count(parts[direction]) if isinstance(parts, list) and len(parts) == 2 else None
        yield name, direction, total, measured if measured is not None and measured <= total else None


def recorded_wan(row):
    name = row.get("wan_interface")
    return name if isinstance(name, str) and INTERFACE_NAME.fullmatch(name) else None


def summary_part(part):
    since, until, scoped, missing, wan = part
    return [since, until, scoped, sorted(missing), wan]


def cache_file(day):
    # One bounded ring in /tmp, including the previous calendar month.
    return native.RUNTIME / f"usage-{day % 64}.json"


class UsageDay:
    """Summarize a journal date while the chart worker already has each row in memory.

    Keep the interval spanning UTC midnight separate and start a new part
    whenever the recorded WAN changes. Replay the journal if intervals overlap.
    """

    def __init__(self, day, names):
        self.day = day
        self.names = set(names)
        self.parts = []
        self.finished_size = 0
        self.legacy = self.invalid = False

    def record(self, row, until):
        if self.invalid or row.get("startup") is True:
            return
        if "traffic_usage" not in row:
            self.legacy |= isinstance(row.get("ports"), dict)
            return
        item = interval(row, until)
        if item is None:
            return
        since, ports = item
        if self.parts and self.parts[-1][1] > since:
            self.invalid = True
            return
        midnight = self.day * DAY
        wan_name = recorded_wan(row)
        if not self.parts or self.parts[-1][0] < midnight or self.parts[-1][4] != wan_name:
            if self.parts:
                self.finished_size += len(json.dumps(summary_part(self.parts[-1]), separators=(",", ":")))
                if self.finished_size >= MAX_SUMMARY:
                    self.invalid = True
                    return
            self.parts.append([since, until, {scope: {} for scope in SCOPES}, set(), wan_name])
        part = self.parts[-1]
        part[1] = until
        for name, direction, total, wan in split_readings(row, ports, self.names):
            scope_values = [("Both", total)]
            if wan is None:
                part[3].add(name)
            else:
                scope_values.extend((("WAN", wan), ("LAN", total - wan)))
            for scope, number in scope_values:
                values = part[2][scope].setdefault(name, [[0, 0], [0, 0]])[direction]
                values[0] += number
                values[1] += until - since

    def save(self, info):
        if self.invalid or not self.names:
            return
        parts = [summary_part(part) for part in self.parts]
        payload = json.dumps([SUMMARY_VERSION, self.day, archives._stamp(info), sorted(self.names),
                              self.legacy, parts], separators=(",", ":"))
        if len(payload) > MAX_SUMMARY:
            return
        try:
            space = os.statvfs(native.RUNTIME)
            if space.f_bavail * space.f_frsize >= archives.RAM_RESERVE + len(payload):
                digest = hashlib.sha256(payload.encode()).hexdigest()
                native.atomic(cache_file(self.day), digest + "\n" + payload)
        except (ValueError, OSError):
            pass  # Optional acceleration must never interrupt the collector.


def read_summary(day, info, names, start, end):
    try:
        reader, cached = archives._open(cache_file(day))
        with reader:
            if cached.st_mode & 0o077 or cached.st_size > MAX_SUMMARY + 65:
                return None
            digest, payload = reader.read(MAX_SUMMARY + 65).split(b"\n", 1)
        if hashlib.sha256(payload).hexdigest().encode() != digest:
            return None
        version, stamp_day, stamp, interfaces, legacy, parts = json.loads(payload)
        if (version != SUMMARY_VERSION or stamp_day != day or stamp != archives._stamp(info)
                or not names.issubset(interfaces)):
            return None
        if any(since < start or until > end for since, until, _, _, _ in parts):
            return None
        return legacy, parts
    except (TypeError, OSError, ValueError, RecursionError):
        return None


def history_directory(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise PermissionError("Usage history is not a private directory.")
    return True


def summarize(history, names, start, end, *, breakdown=False, scope="Both", wan_interface=None):
    totals = {name: [CounterTotal(), CounterTotal()] for name in names}
    flows = {name: [CounterTotal(), CounterTotal()] for name in totals}
    days = {}
    daily_flows = {}
    legacy = limited = split_limited = False
    outstanding = MAX_SCAN_BYTES
    deadline = time.monotonic() + MAX_SCAN_SECONDS

    def count(name, direction, number, since, until, seconds, wan):
        if not seconds:
            return
        # WAN download is router RX. Download toward a LAN client is router TX.
        flow = direction if name == (wan or wan_interface) else 1 - direction
        flow_total = flows[name][flow]
        if not totals[name][direction].add(number, since, until, seconds):
            flow_total.overlap = True
            return
        accepted = flow_total.add(number, since, until, seconds)
        if breakdown:
            key = since // DAY if since // DAY == (until - 1) // DAY else None
            bucket = days.setdefault(key, [CounterTotal(), CounterTotal()])
            bucket[direction].add(number, since, until, seconds)
            flow_bucket = daily_flows.setdefault(key, [CounterTotal(), CounterTotal()])
            if accepted:
                flow_bucket[flow].add(number, since, until, seconds)

    wanted = set(names)
    before = end
    if history_directory(history):
        for day in range(end // DAY, start // DAY - 1, -1):
            path = history / (date.fromordinal(EPOCH + day).isoformat() + ".jsonl")
            try:
                reader, info = _open(path)
            except FileNotFoundError:
                continue
            except OSError:
                limited = True
                continue
            with reader:
                summary = read_summary(day, info, wanted, start, end)
                # A correction spanning UTC dates can make an older day's
                # final interval intersect a newer day's first one. Replay
                # individual intervals there instead of skipping a whole day.
                if summary is not None and all(stop <= before for _, stop, _, _, _ in summary[1]):
                    old, parts = summary
                    legacy |= old
                    for since, until, scoped, missing, wan_name in parts:
                        split_limited |= scope != "Both" and not wanted.isdisjoint(missing)
                        ports = scoped[scope]
                        before = min(before, since)
                        for name in wanted & ports.keys():
                            for direction, (number, seconds) in enumerate(ports[name]):
                                count(name, direction, number, since, until, seconds, wan_name)
                    continue
                if not outstanding or time.monotonic() >= deadline:
                    limited = True
                    continue
                size = min(info.st_size, outstanding)
                limited |= size < info.st_size
                outstanding -= size
                # Warm older dates outside the chart worker's 30-day window.
                build = UsageDay(day, names) if not breakdown and size == info.st_size else None
                for line in _lines(reader, size):
                    if time.monotonic() >= deadline:
                        limited = True
                        break
                    until = _timestamp(line)
                    if until is None or until // DAY != day:
                        continue
                    if not start < until <= end:
                        build = None
                        continue
                    try:
                        row = json.loads(line)
                    except (ValueError, RecursionError):
                        continue
                    if not isinstance(row, dict) or row.get("ts") != until or row.get("startup") is True:
                        continue
                    if build is not None:
                        build.record(row, until)
                    if "traffic_usage" not in row:
                        legacy |= isinstance(row.get("ports"), dict)
                    item = interval(row, until)
                    if item is None or item[0] < start:
                        continue
                    since, ports = item
                    before = min(before, since)
                    wan_name = recorded_wan(row)
                    if scope == "Both":
                        for name, direction, total in readings(ports, wanted):
                            count(name, direction, total, since, until, until - since, wan_name)
                    else:
                        for name, direction, total, wan in split_readings(row, ports, wanted):
                            if wan is None:
                                split_limited = True
                            else:
                                number = wan if scope == "WAN" else total - wan
                                count(name, direction, number, since, until, until - since, wan_name)
                else:
                    if build is not None and day * DAY >= start and (day + 1) * DAY <= end:
                        build.save(info)
    result = {
        "start": start, "end": end, "scope": scope, "legacy": legacy, "limited": limited,
        "split_limited": split_limited,
        "ports": [[name, *(value.result() for value in pair)] for name, pair in totals.items()],
        "flows": [[name, *(value.result() for value in pair)] for name, pair in flows.items()],
    }
    if breakdown:
        dated = sorted(day for day in days if day is not None)
        if None in days:
            dated.append(None)
        for key, buckets in (("days", days), ("daily_flows", daily_flows)):
            result[key] = [[date.fromordinal(EPOCH + day).isoformat() if day is not None else None,
                            *(value.result() for value in buckets[day])] for day in dated]
    return result


def usage(from_text, to_text, port=None, scoped_port=None):
    scope = "Both"
    if port is not None and port.startswith("@"):
        scope, port = port[1:], scoped_port
        if scope not in SCOPES:
            raise ValueError("Choose WAN, LAN or Both traffic.")
    elif scoped_port is not None:
        raise ValueError("Choose a traffic scope before the interface.")
    start, end = epoch(from_text), epoch(to_text)
    if not 0 < end - start <= MAX_SPAN:
        raise ValueError("Choose a usage range of up to 32 days.")
    profile = native.read_config()
    names = profile["monitored_interfaces"]
    if not profile["enabled"]:
        raise ValueError("Monitoring is disabled.")
    if port is not None:
        if not INTERFACE_NAME.fullmatch(port) or port not in names:
            raise ValueError("This interface is not monitored.")
        names = [port]
    with native.locked("usage.lock", timeout=1):
        return summarize(native.history_path(profile), names, start, end, breakdown=port is not None,
                         scope=scope, wan_interface=profile["wan_interface"])
