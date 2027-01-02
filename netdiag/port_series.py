"""Per-interface chart readings from the native RAM sampler and retained journal."""

from contextlib import contextmanager
from datetime import date
import fcntl
import json
import math
import os
import stat
import struct
import time

from . import archives, native, traffic, usage
from .config import INTERFACE_NAME
from .live import traffic_rates
from .retention import _timestamp

GLOBAL = "@all"
INTERVAL = 30
MAX_WINDOW = 30 * archives.DAY
MAX_SCAN_BYTES = 96 * 1024**2
MAX_SCAN_SECONDS = 4
MAX_RING = 4 * 1024**2
MAX_CACHE = 1024 * 1024
MAX_LINK_ROWS = 12000
MAX_COUNT = 2**53 - 1
MISSING_COUNT = 2**64 - 1
MISSING_LINK = -2
COUNTERS = ("rx_errors", "tx_errors", "rx_dropped", "tx_dropped",
            "rx_crc_errors", "rx_missed_errors", "carrier_changes")
COUNTER_COLUMNS = {"Errors": slice(0, 2), "Drops": slice(2, 4), "Faults": slice(4, 7)}
HEADER = struct.Struct("<16s32sI")
RECORD = struct.Struct("<I6f7Qi")
NAN = math.nan


def object_value(value):
    return value if isinstance(value, dict) else {}


def number(value, maximum=MAX_COUNT):
    return value if type(value) is int and 0 <= value <= maximum else None


def rate(value):
    return value if type(value) in (int, float) and 0 <= value <= 2**64 - 1 else None


def span(since, at):
    return at - since if type(since) is int and 30 <= at - since <= 150 else None


def layout(profile):
    names = [*profile["monitored_interfaces"], GLOBAL]
    slots = min(archives.DAY // INTERVAL, MAX_RING // (RECORD.size * len(names)))
    return names, slots


def topology(profile, selection):
    allowed = set(profile["monitored_interfaces"]) - {profile["wan_interface"], "lo"}
    if (isinstance(selection, list) and all(type(name) is str and name in allowed for name in selection)
            and len(set(selection)) == len(selection)):
        return tuple(sorted(selection))
    return None


def complete_sum(values):
    values = list(values)
    if all(value is not None for value in values):
        return sum(values)
    return None


def scoped_rates(values, scope):
    amounts = []
    for total, wan in zip(values[:2], values[2:4]):
        total, wan = rate(total), rate(wan)
        if scope == "Both" or total == 0:
            amounts.append(total)
        elif total is None or wan is None or wan > total:
            amounts.append(None)
        else:
            amounts.append(wan if scope == "WAN" else total - wan)
    return tuple(amounts)


def global_rates(profile, values, aggregate):
    wan = profile["wan_interface"]
    totals = {name: reading[:2] for name, reading in values.items()}
    splits = {name: reading[2:] for name, reading in values.items()}
    lan_both = traffic_rates(profile, totals, splits, None if aggregate is None else list(aggregate))
    return (*totals.get(wan, (None, None)), *lan_both)


def sys_number(path):
    field = native._reading(path)
    if field.isascii() and field.isdigit() and len(field) <= 20:
        return number(int(field), MISSING_COUNT - 1)
    return None


def read_health(name):
    device = native.NETWORK / name
    index = sys_number(device / "ifindex")
    if not index:
        return None, (None,) * len(COUNTERS), None
    carrier = sys_number(device / "carrier")
    speed = sys_number(device / "speed") if carrier == 1 else None
    link = (speed if 0 < (speed or 0) < 2**31 else -1) if carrier == 1 else 0 if carrier == 0 else None
    counters = tuple(sys_number(device / (key if key == "carrier_changes" else f"statistics/{key}"))
                     for key in COUNTERS)
    if sys_number(device / "ifindex") != index:
        return None, (None,) * len(COUNTERS), None
    return index, counters, link


def delta(before, after):
    return number(after - before) if before is not None and after is not None and before <= after else None


@contextmanager
def open_ring(write=False):
    path = native.RUNTIME / "port-series.bin"
    flags = os.O_RDWR | os.O_CREAT if write else os.O_RDONLY
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1 or info.st_mode & 0o077:
            raise PermissionError("Unsafe interface history.")
        fcntl.flock(fd, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
        yield fd
    finally:
        os.close(fd)


class PortHistory:
    """Retain aligned 30-second observations without adding any flash writes."""

    def __init__(self, profile):
        self.profile = profile
        self.names, self.slots = layout(profile)
        self.digest = bytes.fromhex(native.fingerprint(profile))
        self.generation = self.bucket = self.latest = self.topology = self.previous_topology = None
        self.previous_health = {}
        self.sums = self.seconds = None
        self.selection, self.selected = object(), None

    def update(self, snapshot, aggregate):
        at = snapshot["at"]
        if not 0 < at < 2**32:
            return
        generation = bytes.fromhex(snapshot["generation"])
        if aggregate is not self.selection:
            self.selection = aggregate
            self.selected = topology(self.profile, aggregate)
        selected = self.selected
        bucket = (at - 1) // INTERVAL
        if generation != self.generation:
            self.previous_health = {}
            self.latest = self.bucket = self.previous_topology = None
            (native.RUNTIME / "port-series.bin").unlink(missing_ok=True)
        if generation != self.generation or bucket != self.bucket:
            self.generation, self.bucket = generation, bucket
            self.topology = selected
            self.sums = [[0.0] * 6 for _ in self.names]
            self.seconds = [[0.0] * 6 for _ in self.names]
            self.samples = [[0] * 6 for _ in self.names]
        if selected != self.topology:
            # Intervals involving different stacks cannot be compared.
            self.topology = None
        duration = snapshot["seconds"]
        if duration:
            values = {name: tuple(port["rates"]) for name, port in snapshot["ports"].items()}
            values[GLOBAL] = global_rates(self.profile, values, self.topology)
            for i, name in enumerate(self.names):
                for j, value in enumerate(values.get(name, ())):
                    if value is not None:
                        self.sums[i][j] += value * duration
                        self.seconds[i][j] += duration
                        self.samples[i][j] += 1
        if at % INTERVAL == 0:
            self.store(at, selected)

    def store(self, at, selected):
        health = {name: read_health(name) for name in self.names[:-1]}
        counters = {}
        for name, (index, values, _) in health.items():
            old_index, before, _ = self.previous_health.get(name, (None, (), None))
            if self.latest == at - INTERVAL and index is not None and index == old_index:
                counters[name] = tuple(delta(old, new) for old, new in zip(before, values))
            else:
                counters[name] = (None,) * len(COUNTERS)
        if selected is not None and selected == self.previous_topology == self.topology:
            sources = (self.profile["wan_interface"], *selected)
            counters[GLOBAL] = tuple(number(complete_sum(counters[name][i] for name in sources))
                                     for i in range(len(COUNTERS)))
        self.previous_health = health
        self.latest, self.previous_topology = at, selected
        space = os.statvfs(native.RUNTIME)
        if space.f_bavail * space.f_frsize < archives.RAM_RESERVE + 8192 * len(self.names):
            return
        with open_ring(write=True) as fd:
            if os.pread(fd, len(self.generation), 0) != self.generation:
                os.ftruncate(fd, 0)
            offset = HEADER.size + (at // INTERVAL % self.slots) * RECORD.size
            for i, name in enumerate(self.names):
                rates = [total / seconds if count == INTERVAL else NAN
                         for total, seconds, count in zip(self.sums[i], self.seconds[i], self.samples[i])]
                if name == GLOBAL and self.topology is None:
                    rates[2:] = (NAN,) * 4
                counts = counters.get(name, (None,) * len(COUNTERS))
                speed = health[name][2] if name in health else None
                reading = RECORD.pack(at, *rates, *(MISSING_COUNT if v is None else v for v in counts),
                                      MISSING_LINK if speed is None else speed)
                traffic.write_at(fd, reading, offset + i * self.slots * RECORD.size)
            traffic.write_at(fd, HEADER.pack(self.generation, self.digest, at), 0)


def read_ram(profile, metric, port, scope, after, now):
    names, slots = layout(profile)
    requested = names[:-1] if metric == "Link" and port == GLOBAL else [port]
    length = slots * RECORD.size
    try:
        with open_ring() as fd:
            header = os.pread(fd, HEADER.size, 0)
            if len(header) != HEADER.size:
                return None, {}
            generation, digest, at = HEADER.unpack(header)
            if digest.hex() != native.fingerprint(profile) or not 0 < at <= now + 2:
                return None, {}
            data = {name: os.pread(fd, length, HEADER.size + names.index(name) * length) for name in requested}
    except OSError:
        return None, {}
    result = {}
    for name, source in data.items():
        rows = []
        for row in RECORD.iter_unpack(source[:len(source) // RECORD.size * RECORD.size]):
            stamp, *values = row
            if not max(after, at - slots * INTERVAL) < stamp <= min(at, now):
                continue
            if metric == "Traffic":
                if port == GLOBAL:
                    i = {"WAN": 0, "LAN": 2, "Both": 4}[scope]
                    values = tuple(rate(v) for v in values[i:i+2])
                else:
                    values = scoped_rates(values, scope)
            elif metric == "Link":
                state = values[-1]
                values = (state if state >= -1 else None,)
            else:
                values = tuple(number(v) for v in values[6:13][COUNTER_COLUMNS[metric]])
            if any(value is not None for value in values):
                rows.append((stamp, 1, *values, INTERVAL) if metric == "Link" else (stamp, INTERVAL, *values))
        result[name] = sorted(rows)
    return generation.hex(), result


def read_fine(profile, port, scope, after, now):
    """Read the existing native per-second ring, avoiding a second copy in RAM."""
    names = profile["monitored_interfaces"]
    try:
        with traffic.ring() as fd:
            header = os.pread(fd, traffic.HEADER.size, 0)
            if len(header) != traffic.HEADER.size:
                return None, []
            generation, at, digest = traffic.HEADER.unpack(header)
            if digest.hex() != native.fingerprint(profile) or not 0 < at <= now + 2:
                return None, []
            data = os.pread(fd, traffic.SLICE, traffic.HEADER.size + names.index(port) * traffic.SLICE)
    except OSError:
        return None, []
    rows = []
    for ts, *raw in traffic.RECORD.iter_unpack(data[:len(data) // traffic.RECORD.size * traffic.RECORD.size]):
        if max(after, at - traffic.SECONDS) < ts <= min(at, now):
            values = scoped_rates(raw, scope)
            if any(value is not None for value in values):
                rows.append((ts, 1, *values))
    return generation.hex(), sorted(rows)


def saved_link(link):
    carrier = link.get("carrier")
    if carrier is False:
        return 0
    if carrier is True or ("carrier" not in link and link.get("up") is True):
        speed = number(link.get("mbps"), 2**31 - 1)
        return speed if speed else -1
    return None


def saved_traffic(row, profile, port, scope, since):
    stamp = row["ts"]
    item = usage.interval(row, stamp)
    historical_wan = row.get("wan_interface")
    # The UI reverses RX/TX for LAN ports. Do not invert a historical
    # measurement after a port switches between LAN and WAN roles.
    if port != GLOBAL and historical_wan and (port == historical_wan) != (port == profile["wan_interface"]):
        return None, ()
    if item is not None:
        start, counters = item
        duration = stamp - start
        attributed = {}
        for name, direction, total, wan in usage.split_readings(row, counters, set(profile["monitored_interfaces"])):
            values = attributed.setdefault(name, [None] * 4)
            values[direction] = total
            values[direction + 2] = wan
        if port == GLOBAL:
            if historical_wan != profile["wan_interface"]:
                return None, ()
            values = global_rates(profile, attributed, topology(profile, row.get("traffic_aggregate")))
            index = {"WAN": 0, "LAN": 2, "Both": 4}[scope]
            values = values[index:index+2]
        else:
            values = scoped_rates(attributed.get(port, (None,) * 4), scope)
        return duration, tuple(value * 8 / (duration * 1_000_000) if value is not None else None
                               for value in values)
    if "traffic_usage" in row:
        return None, ()
    duration = span(row.get("port_delta_from", since), stamp)
    if port == GLOBAL:
        if scope != "WAN" or historical_wan != profile["wan_interface"]:
            return None, ()
        port = historical_wan
    values = object_value(object_value(row.get("ports")).get(port))
    total = tuple(rate(values.get(key)) for key in ("rx_mbps", "tx_mbps"))
    return duration, scoped_rates((*total, *(total if port == historical_wan else (None, None))), scope)


def saved_readings(row, previous, profile, metric, port, scope):
    stamp = row["ts"]
    ports = object_value(row.get("ports"))
    since = previous.get("ts") if previous else None
    if metric == "Link":
        names = profile["monitored_interfaces"] if port == GLOBAL else [port]
        for name in names:
            state = saved_link(object_value(ports.get(name)))
            if state is not None:
                yield name, (stamp, 1, state, 60)
        return
    if metric == "Traffic":
        duration, values = saved_traffic(row, profile, port, scope, since)
    else:
        duration = span(row.get("port_delta_from", since), stamp)
        names = [port]
        if port == GLOBAL:
            wan = profile["wan_interface"]
            aggregate = topology(profile, row.get("traffic_aggregate"))
            if (aggregate is None or row.get("wan_interface") != wan or not previous
                    or previous["ts"] != stamp - (duration or 0)
                    or topology(profile, previous.get("traffic_aggregate")) != aggregate):
                return
            names = [wan, *aggregate]
        keys = COUNTERS[COUNTER_COLUMNS[metric]]
        counters = [object_value(object_value(ports.get(name)).get("delta")) for name in names]
        values = tuple(number(complete_sum(number(c.get(key)) for c in counters)) for key in keys)
    if duration and any(v is not None for v in values):
        yield port, (stamp, duration, *values)


def append_link(rows, point):
    at, duration, value, cadence = point
    if rows and at <= rows[-1][0]:
        if at == rows[-1][0]:
            rows[-1] = point
        return
    if rows:
        previous, span_before, state, previous_cadence = rows[-1]
        first = at - duration + 1
        if state == value and first - previous <= min(cadence, previous_cadence):
            rows[-1] = (at, span_before + at - previous, value, cadence)
            return
    rows.append(point)


def cache_path():
    return native.RUNTIME / "port-series-cache.json"


def read_cache(key):
    try:
        stream, info = archives._open(cache_path())
        with stream:
            if info.st_mode & 0o077 or info.st_size > MAX_CACHE:
                return {}
            data = object_value(json.loads(stream.read(MAX_CACHE + 1)))
        if data.get("key") == key:
            return object_value(data.get("days"))
    except (OSError, ValueError, RecursionError):
        pass
    return {}


def save_cache(key, days):
    try:
        prefix = json.dumps(dict(key=key), separators=(",", ":"))[:-1] + ',"days":{'
        parts = []
        size = len(prefix) + 2
        for day, value in sorted(days.items(), reverse=True):
            item = json.dumps({day: value}, separators=(",", ":"), allow_nan=False)[1:-1]
            if size + len(item) + 1 <= MAX_CACHE:
                parts.append(item)
                size += len(item) + 1
        if not parts:
            return
        encoded = prefix + ",".join(parts) + "}}"
        space = os.statvfs(native.RUNTIME)
        if len(encoded) <= MAX_CACHE and space.f_bavail * space.f_frsize >= archives.RAM_RESERVE + len(encoded):
            native.atomic(cache_path(), encoded)
    except (OSError, ValueError):
        pass


def read_saved(profile, metric, port, scope, first, end, live_starts, names):
    history = native.history_path(profile)
    if not usage.history_directory(history):
        return {}, False
    key = [2, native.fingerprint(profile), metric, port, scope]
    cached = read_cache(key)
    updated = {}
    outstanding = MAX_SCAN_BYTES
    deadline = time.monotonic() + MAX_SCAN_SECONDS
    limited = False
    results = {}
    cutoffs = {name: min(end, live_starts.get(name, end)) for name in names}
    last_day = max(cutoffs.values()) // archives.DAY
    first_day = max(0, first - 150) // archives.DAY
    cap = MAX_LINK_ROWS // len(names)
    for day in range(last_day, first_day - 1, -1):
        midnight = day * archives.DAY
        date_key = date.fromordinal(archives.EPOCH + day).isoformat()
        path = history / f"{date_key}.jsonl"
        try:
            source, info = archives._open(path)
        except FileNotFoundError:
            continue
        except OSError:
            limited = True
            continue
        with source:
            stamp = archives._stamp(info)
            saved = cached.get(date_key)
            whole_day = first <= midnight and min(cutoffs.values()) >= midnight + archives.DAY - 1
            if whole_day and isinstance(saved, list) and len(saved) == 2 and saved[0] == stamp:
                rows, clipped = saved[1]
                updated[date_key] = saved
                limited |= clipped
            else:
                size = info.st_size
                if size > outstanding or time.monotonic() >= deadline:
                    limited = True
                    continue
                outstanding -= size
                rows, previous, clipped = {}, None, False
                for line in archives._lines(source, size):
                    if time.monotonic() >= deadline:
                        limited = True
                        whole_day = False
                        break
                    ts = _timestamp(line)
                    if ts is None or ts // archives.DAY != day or not first - 150 <= ts <= end:
                        continue
                    try:
                        row = object_value(json.loads(line))
                    except (ValueError, RecursionError):
                        continue
                    if row.get("ts") != ts or not isinstance(row.get("ports"), dict):
                        continue
                    if row.get("startup") is True:
                        # An old collector's following delta may still base
                        # itself on this reading. Never return the preview.
                        previous = row
                        continue
                    for name, point in saved_readings(row, previous, profile, metric, port, scope):
                        if not first <= point[0] <= cutoffs[name]:
                            continue
                        lane = rows.setdefault(name, [])
                        if metric == "Link":
                            append_link(lane, point)
                            if len(lane) > cap:
                                lane.pop(0)
                                clipped = True
                        elif not lane or point[0] - point[1] >= lane[-1][0]:
                            lane.append(point)
                    previous = row
                limited |= clipped
                try:
                    current = path.lstat()
                except OSError:
                    limited = True
                    continue
                if (not os.path.samestat(current, info) or current.st_size < size
                        or (current.st_size == size and archives._stamp(current) != stamp)):
                    limited = True
                    continue
                if whole_day and day < last_day:
                    updated[date_key] = [stamp, [rows, clipped]]
            for name, lane in rows.items():
                result = results.setdefault(name, [])
                if metric == "Link" and len(result) + len(lane) > cap:
                    room = cap - len(result)
                    if room:
                        result.extend(tuple(row) for row in lane[-room:])
                    limited = True
                else:
                    result.extend(tuple(row) for row in lane)
    if updated and updated != cached:
        save_cache(key, updated)
    return results, limited


def rollup(points, step, is_traffic):
    """Sum counts and average rates with the actual duration as weight."""
    bucket = totals = weights = None
    at = observed = prior = 0

    def point():
        return (at, observed, *((value / weight if is_traffic else number(value)) if weight else None
                                for value, weight in zip(totals, weights)))

    for next_at, seconds, *values in points:
        if next_at - seconds < prior:
            continue
        prior = next_at
        key = (next_at - 1) // step
        if key != bucket:
            if totals is not None:
                yield point()
            bucket = key
            totals, weights = [0] * len(values), [0] * len(values)
            observed = 0
        at, observed = next_at, observed + seconds
        for i, value in enumerate(values):
            if value is not None:
                totals[i] += value * seconds if is_traffic else value
                weights[i] += seconds
    if totals is not None:
        yield point()


def choose_step(window, metric, port):
    if window <= 3600:
        return 1 if metric == "Traffic" and port != GLOBAL else 30
    if window <= archives.DAY:
        return 30
    return 180 if window <= 7 * archives.DAY else 900


def series(metric, port, scope, window, since="0"):
    if metric not in ("Traffic", "Link", *COUNTER_COLUMNS):
        raise ValueError("Choose Traffic, Errors, Drops, Faults or Link.")
    if scope not in usage.SCOPES or (metric != "Traffic" and scope != "Both"):
        raise ValueError("Choose a valid traffic scope.")
    profile = native.read_config()
    names = profile["monitored_interfaces"]
    if not profile["enabled"]:
        raise ValueError("Monitoring is disabled.")
    if port != GLOBAL and (not INTERFACE_NAME.fullmatch(port) or port not in names):
        raise ValueError("This interface is not monitored.")
    window, since = usage.epoch(window), usage.epoch(since)
    if not 0 < window <= MAX_WINDOW:
        raise ValueError("Choose an interface chart window of up to 30 days.")
    step = choose_step(window, metric, port)
    native.private_dir(native.RUNTIME)
    now = int(time.time())
    start = max(0, now - window)
    if start <= since <= now and since:
        overlap = max(step, 150)
        replace_from = max(start, ((since - overlap) // step) * step + 1)
    else:
        replace_from = start
    requested = names if metric == "Link" and port == GLOBAL else [port]
    if step == 1:
        generation, rows = read_fine(profile, port, scope, start - 1, now)
        ram = {port: rows}
    else:
        generation, ram = read_ram(profile, metric, port, scope, start - 1, now)
    # Avoid reusing a minute interval that overlaps a higher resolution row.
    # This is calculated from the entire available preceding window when the
    # chart is following the RAM buffer, so incremental reads cannot replace
    # already accepted fine points with a newly archived overlapping minute.
    live_starts = {name: rows[0][0] - rows[0][1] for name, rows in ram.items() if rows}
    saved, limited = {}, False
    if any(live_starts.get(name, now) > replace_from for name in requested):
        try:
            with native.locked("port-series.lock", timeout=MAX_SCAN_SECONDS + 0.5):
                saved, limited = read_saved(profile, metric, port, scope, replace_from, now, live_starts, requested)
        except TimeoutError:
            limited = True
    lanes = []
    for name in requested:
        points = sorted((*saved.get(name, ()), *(row for row in ram.get(name, ()) if row[0] >= replace_from)))
        if metric == "Link":
            rows = []
            for point in points:
                append_link(rows, point)
            cap = MAX_LINK_ROWS // len(requested)
            if len(rows) > cap:
                rows = rows[-cap:]
                limited = True
            rows = [(at, min(duration, at - start + 1), state) for at, duration, state, _ in rows]
        elif step > INTERVAL:
            rows = list(rollup(points, step, metric == "Traffic"))
        else:
            rows = []
            for row in points:
                if not rows or row[0] - row[1] >= rows[-1][0]:
                    rows.append(row)
        lanes.append(dict(name=name, rows=rows))
    return dict(metric=metric, port=port, scope=scope, start=start, at=now, step=step, profile=profile,
                limited=limited, generation=generation, replace_from=replace_from,
                live_from=min(live_starts.values(), default=None), lanes=lanes)
