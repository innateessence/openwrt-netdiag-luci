"""Fine-grained UTC chart buckets derived from the retained native journal."""

from datetime import date
import hashlib
import json
import os
import stat

from . import native, insights

SLOTS = {180: 3360, 900: 2880}
DAY = 86400
EPOCH = date(1970, 1, 1).toordinal()
MAX_TIME = (date.max.toordinal() - EPOCH + 1) * DAY - 1
MAX_CACHE = 4 * 1024 * 1024
MAX_LINE = 1024 * 1024
RAM_RESERVE = 2 * 1024 * 1024 + 65536
VERSION = 4
DOMAINS = ("openwrt", "google", "cloudflare")
LOSS = (6, 7, 8, 22, 23, 29)
PROBES = (("cf", 0, 0, 3, 6), ("google", 0, 1, 4, 7), ("ap", 0, 2, 5, 8),
          ("cf6", 4, 18, 20, 22), ("google6", 4, 19, 21, 23), ("ap6", 4, 27, 28, 29))
SYSTEM = (("cpu_c", 9, 14), ("nvme_c", 9, 15),
          ("cpu_busy_pct", 10, 16), ("conntrack_pct", 10, 17))


def _chart_file(step):
    return native.RUNTIME / "charts" / f"archive-{step}.json"


def _open(path):
    # Refuse special files and links, including files swapped after discovery.
    reader = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb")
    try:
        info = os.fstat(reader.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1:
            raise PermissionError(f"Unsafe archive source: {path}")
    except BaseException:
        reader.close()
        raise
    return reader, info


def _read(step, fingerprint):
    try:
        reader, info = _open(_chart_file(step))
        with reader:
            if info.st_mode & 0o077 or info.st_size > MAX_CACHE:
                return {}
            data = json.loads(reader.read(MAX_CACHE + 1))
        if (isinstance(data, dict) and data.get("version") == VERSION
                and data.get("profile") == fingerprint and _counter(data.get("at"))
                and data["at"] <= MAX_TIME and _counter(data.get("reset_at"))
                and data["reset_at"] <= MAX_TIME
                and isinstance(data.get("days"), dict) and len(data["days"]) <= 31):
            return data
    except (OSError, ValueError, RecursionError):
        pass
    return {}


def _obj(value):
    return value if isinstance(value, dict) else {}


def _counter(value):
    return type(value) is int and value >= 0


def _measured(probe):
    sent, received = probe.get("sent"), probe.get("received")
    return _counter(sent) and 0 < sent <= 60 and _counter(received) and received <= sent


def _traffic(row, profile):
    from .live import traffic_rates
    from .usage import byte_count

    data = _obj(row.get("traffic_usage"))
    start = data.get("from")
    end = row.get("ts")
    if data.get("v") != 1 or not _counter(start) or not _counter(end) or not 30 <= end - start <= 150:
        return (None,) * 4, 0

    def counters(key):
        return {name: [byte_count(item) for item in pair]
                for name, pair in _obj(data.get(key)).items()
                if isinstance(pair, list) and len(pair) == 2}

    return traffic_rates(profile, counters("ports"), counters("wan"), row.get("traffic_aggregate")), end - start


class _Batch:
    def __init__(self, row, profile, probes, system):
        self.points = []
        self.coverage = set()
        self.attempts = [0] * 8

        wan = row.get("wan_interface")
        wan_matches = wan is None or wan == profile["wan_interface"]
        bridge_matches = row.get("lan_bridge") == profile["lan_bridge"]
        ap4, ap6 = profile["access_point_ipv4"], profile["access_point_ipv6"]
        for key, group, latency, jitter, loss in PROBES:
            if key == "ap":
                matches = bridge_matches and ap4 and row.get("ap_id") == ap4
            elif key == "ap6":
                matches = bridge_matches and ap6 and row.get("ap6_id") == ap6
            else:
                matches = wan_matches
            if matches:
                self.ping(_obj(probes.get(key)), group, latency, jitter, loss)
        self.traffic, self.traffic_seconds = _traffic(row, profile) if wan_matches else ((None,) * 4, 0)
        if wan_matches:
            for names, failure, count in ((("cf", "google"), 0, 7), (("cf6", "google6"), 2, 4)):
                first, second = (_obj(probes.get(key)) for key in names)
                if _measured(first) and _measured(second):
                    self.attempts[count] = 1
                    self.attempts[failure] = int(first["received"] == second["received"] == 0)
            port = _obj(_obj(row.get("ports")).get(profile["wan_interface"]))
            self.point(8, 12, port.get("rx_mbps"))
            self.point(8, 13, port.get("tx_mbps"))
        self.dns(_obj(row.get("dns")), 3, 9, 1, 6)
        self.dns(_obj(row.get("dns6")), 7, 24, 3, 5)
        for key, group, slot in SYSTEM:
            self.point(group, slot, system.get(key))

    def point(self, group, slot, value, weight=1):
        if type(value) in (int, float) and 0 <= value <= 1e15 and weight:
            self.points.append((slot, value * weight, weight))
            self.coverage.add(group)

    def ping(self, probe, group, latency, jitter, loss):
        sent, received = probe.get("sent"), probe.get("received")
        if _measured(probe):
            self.points.append((loss, sent - received, sent))
            self.coverage.add(group + 2)
        elif sent is not None:
            return
        count = probe.get("rtt_samples")
        if count is None:
            count = received
        if count is not None and (not _counter(count) or not 0 < count <= 60):
            return
        if count is not None and received is not None and (
                not _counter(received) or count > received):
            return
        self.point(group, latency, probe.get("avg_ms"), 1 if count is None else count)
        self.point(group + 1, jitter, probe.get("jitter_ms"), 1 if count is None else count - 1)

    def dns(self, checks, group, slot, failure, count):
        attempts = successes = 0
        for index, domain in enumerate(DOMAINS):
            item = _obj(checks.get(domain))
            ok, sent, received = item.get("ok"), item.get("sent"), item.get("received")
            if type(ok) is not bool:
                continue
            if sent is not None and (not _measured(item) or ok != (received > 0)):
                continue
            self.coverage.add(group)
            attempts += 1
            if ok:
                successes += 1
                weight = 1 if received is None else received
                if _counter(weight) and weight <= 60:
                    self.point(group, slot + index, item.get("elapsed_ms"), weight)
        if attempts == len(DOMAINS):
            self.attempts[count] = 1
            self.attempts[failure] = int(successes == 0)


class _Bucket:
    def __init__(self):
        self.n = 0
        self.sums = [0] * 30
        self.weights = [0] * 30
        self.coverage = [0] * 11
        self.attempts = [0] * 8
        self.traffic_sums = [0.0] * 4
        self.traffic_weights = [0] * 4

    def add(self, batch):
        self.n += 1
        for slot, value in enumerate(batch.traffic):
            if value is not None:
                self.traffic_sums[slot] += value * 8 / 1_000_000
                self.traffic_weights[slot] += batch.traffic_seconds
        for slot, numerator, weight in batch.points:
            self.sums[slot] += numerator
            self.weights[slot] += weight
        for group in batch.coverage:
            self.coverage[group] += 1
        for i, count in enumerate(batch.attempts):
            self.attempts[i] += count

    def row(self, timestamp):
        means = []
        for slot, weight in enumerate(self.weights):
            if not weight:
                means.append(None)
                continue
            scale = 100 if slot in LOSS else 1
            value = self.sums[slot] * scale / weight
            mean = round(value, 6 if slot in (12, 13) else 2)
            means.append(int(mean) if mean.is_integer() else mean)
        packets = []
        for slot in LOSS:
            packets.extend((self.weights[slot], self.weights[slot] - self.sums[slot]))
        a = self.attempts
        row = [timestamp, self.n, *a[:2], *means[:27], *a[2:7], *means[27:],
               a[7], packets, self.coverage]
        if any(self.traffic_weights):
            row.append([round(total / weight, 6) if weight else None
                        for total, weight in zip(self.traffic_sums, self.traffic_weights)])
        return row


def _stamp(info):
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def _lines(reader, end):
    # Stream a bounded snapshot. A partial append and records larger than one
    # MiB cannot be measurements produced by the native collector.
    pos = 0
    truncated = False
    while pos < end:
        line = reader.readline(min(MAX_LINE, end - pos))
        if not line:
            break
        pos += len(line)
        if line.endswith(b"\n"):
            if not truncated:
                yield line
            truncated = False
        else:
            truncated = True


def _build(path, start, through, info, steps, profile, cancelled, active):
    from .usage import UsageDay

    usage = UsageDay(start // DAY, profile.get("monitored_interfaces", ())) if 900 in steps else None
    buckets = {step: {} for step in steps}
    observation = bytearray(insights.DAY_MINUTES) if 900 in steps else None
    targets = insights.TargetDay() if 900 in steps else None
    revisit = None
    try:
        reader, opened = _open(path)
        with reader:
            if _stamp(opened) != _stamp(info):
                return {}
            for line in _lines(reader, opened.st_size):
                if cancelled is not None and cancelled():
                    return {}
                try:
                    row = json.loads(line)
                except (ValueError, RecursionError):
                    continue
                if not isinstance(row, dict):
                    continue
                timestamp = row.get("ts")
                if not _counter(timestamp) or not start <= timestamp < start + DAY:
                    continue
                if usage is not None:
                    usage.record(row, timestamp)
                if timestamp > through:
                    revisit = timestamp if revisit is None else min(revisit, timestamp)
                    continue
                probes, system = row.get("probes"), row.get("system")
                if (row.get("startup") is True or not isinstance(system, dict)
                        or not isinstance(probes, dict) or not isinstance(probes.get("cf"), dict)
                        or not isinstance(probes.get("google"), dict)):
                    continue
                if observation is not None:
                    insights.record(observation, row, profile["wan_interface"])
                    targets.record(row, profile)
                batch = _Batch(row, profile, probes, system)
                for step, points in buckets.items():
                    key = timestamp // step * step
                    bucket = points.get(key)
                    if bucket is None:
                        bucket = points[key] = _Bucket()
                    bucket.add(batch)
            # Retention can replace a date while a background refresh scans.
            # An append preserves these bytes; a replacement must be reread.
            current = path.lstat()
            if (not os.path.samestat(current, opened) or current.st_size < opened.st_size
                    or (current.st_size == opened.st_size and _stamp(current) != _stamp(opened))):
                return {}
    except OSError:
        return {}
    if usage is not None:
        usage.save(info)
    built = {}
    for step, points in buckets.items():
        # Hand the open interval to the RAM sampler with its original
        # weights. No extra history read or second copy of the journal.
        key = through // step * step
        if key in points:
            active[step] = (through, points[key])
        # Retain serialized dates so routine refreshes need not materialize
        # thousands of unchanged rows and their nested lists in the worker.
        rows = json.dumps([bucket.row(key) for key, bucket in sorted(points.items())],
                          separators=(",", ":"))
        built[step] = {"stamp": _stamp(info), "revisit": revisit,
                       "rows": rows, "digest": hashlib.sha256(rows.encode()).hexdigest()}
        if step == 900:
            built[step]["observation"] = "".join(format(code, "x") for code in observation)
            counts = targets.packed()
            built[step]["target_counts_v1"] = counts
            built[step]["target_digest"] = hashlib.sha256(counts.encode()).hexdigest()
    return built


def _edge(step, through):
    return through // step * step - (SLOTS[step] - 1) * step


def _intact(value):
    rows = value.get("rows") if isinstance(value, dict) else None
    return (isinstance(rows, str) and rows.isascii()
            and hashlib.sha256(rows.encode()).hexdigest() == value.get("digest"))


def _targets_intact(value):
    counts = value.get("target_counts_v1")
    return (insights.target_day_present(counts)
            and hashlib.sha256(counts.encode()).hexdigest() == value.get("target_digest"))


def _valid_rows(rows, start, at, step):
    if not isinstance(rows, list) or len(rows) > DAY // step:
        return False
    previous = start - 1
    for row in rows:
        if (not isinstance(row, list) or len(row) not in (42, 43) or not _counter(row[0])
                or not previous < row[0] < start + DAY or row[0] > at or row[0] % step
                or not isinstance(row[40], list) or len(row[40]) != 12
                or not isinstance(row[41], list) or len(row[41]) != 11):
            return False
        if len(row) == 43 and (
                not isinstance(row[42], list) or len(row[42]) != 4
                or any(v is not None and (type(v) not in (int, float) or not 0 <= v <= 2e16)
                       for v in row[42])):
            return False
        previous = row[0]
    return True


def _points(value):
    if _intact(value):
        try:
            return json.loads(value["rows"])
        except (ValueError, RecursionError):
            pass
    return []


def _affected(old, days, through, step):
    """Detect changes outside the client's one-bucket overlap."""
    edge = _edge(step, through)
    overlap = old["at"] // step * step - step
    if edge >= overlap:
        return False

    def prefix(value, name, at):
        start = (date.fromisoformat(name).toordinal() - EPOCH) * DAY
        points = _points(value)
        if _valid_rows(points, start, at, step):
            return [row for row in points if edge <= row[0] < overlap]
        return []

    for name in old["days"].keys() | days.keys():
        before, after = old["days"].get(name), days.get(name)
        if before is after:
            continue
        try:
            if before and not _intact(before):
                return True
            if before and after and before["rows"] == after["rows"]:
                continue
            if prefix(before, name, old["at"]) != prefix(after, name, through):
                return True
        except (KeyError, ValueError, TypeError, AttributeError):
            return True
    return False


def refresh(history, profile, through, *, cancelled=None):
    """Update both caches from regular UTC date files in the retained journal."""
    if not _counter(through) or through > MAX_TIME:
        raise ValueError("Invalid history archive timestamp")
    native.private_dir(native.RUNTIME / "charts")
    fingerprint = native.fingerprint(profile)
    try:
        root = history.lstat()
        if not stat.S_ISDIR(root.st_mode) or root.st_uid != os.geteuid():
            raise PermissionError(f"Unsafe history directory: {history}")
        source = [str(history), root.st_dev, root.st_ino]
    except FileNotFoundError:
        source = None
    active = {}
    cached, days = {}, {step: {} for step in SLOTS}
    earliest = {step: max(0, _edge(step, through) // DAY) for step in SLOTS}
    # The oldest availability minutes can precede the first 15-minute chart
    # bucket. Keep the preceding minute too, for outages already in progress.
    earliest[900] = min(earliest[900], max(0, through // DAY - insights.HISTORY_DAYS))
    for step in SLOTS:
        old = _read(step, fingerprint)
        if old and old.get("source") == source and old["at"] <= through:
            cached[step] = old

    if source is not None:
        for day in range(min(earliest.values()), through // DAY + 1):
            if cancelled is not None and cancelled():
                return
            name = date.fromordinal(EPOCH + day).isoformat()
            start = day * DAY
            path = history / f"{name}.jsonl"
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_uid != root.st_uid or info.st_nlink != 1:
                continue
            stamp = _stamp(info)
            steps = []
            for step in SLOTS:
                if day < earliest[step]:
                    continue
                old = cached.get(step)
                value = old["days"].get(name) if old else None
                if (_intact(value) and value.get("stamp") == stamp
                        and (step != 900 or _targets_intact(value))
                        and (value.get("revisit") is None or
                             (_counter(value["revisit"]) and value["revisit"] > through))):
                    days[step][name] = value
                else:
                    steps.append(step)
            if steps:
                built = _build(path, start, through, info, steps, profile, cancelled, active)
                for step, value in built.items():
                    days[step][name] = value

    for step in SLOTS:
        if cancelled is not None and cancelled():
            return
        old = cached.get(step)
        reset_at = through if not old or _affected(old, days[step], through, step) else old["reset_at"]
        payload = json.dumps({"version": VERSION, "profile": fingerprint, "source": source,
                              "at": through, "reset_at": reset_at,
                              "days": days[step]}, separators=(",", ":"))
        if len(payload) > MAX_CACHE:
            raise ValueError("Fine history archive exceeds its cache size limit")
        space = os.statvfs(native.RUNTIME)
        if space.f_bavail * space.f_frsize < RAM_RESERVE + len(payload):
            raise OSError("Insufficient space for fine history archives")
        if cancelled is not None and cancelled():
            return
        native.atomic(_chart_file(step), payload)
    # Reuse the existing incremental journal scan. Read only the compact
    # minute states when updating coverage and reconciling missing dates.
    if cancelled is None or not cancelled():
        dated = [(date.fromisoformat(name).toordinal() - EPOCH, value)
                 for name, value in days[900].items()]
        result = dict(profile=profile, at=through,
                      availability=insights.availability(
                          ((day, value.get("observation")) for day, value in dated), through),
                      targets=insights.target_windows(
                          ((day, value.get("target_counts_v1")) for day, value in dated), through),
                      load=insights.load_latency(profile, through))
        native.atomic(native.RUNTIME / "charts" / "insights.json",
                      json.dumps(result, separators=(",", ":"), allow_nan=False))
    return active


def series(profile, step, *, since=None):
    """Return sorted v3 rows, optionally flagging changes before a client's overlap."""
    data = _read(step, native.fingerprint(profile))
    if not data:
        return (0, [], bool(since)) if since is not None else (0, [])
    at = data["at"]
    rows = []
    edge = _edge(step, at)
    for day in range(max(0, edge // DAY), at // DAY + 1):
        value = data["days"].get(date.fromordinal(EPOCH + day).isoformat())
        points = _points(value)
        if _valid_rows(points, day * DAY, at, step):
            rows.extend(row for row in points if row[0] >= edge)
    if since is None:
        return at, rows
    reset = bool(since and (since > at or since <= data["reset_at"]))
    return at, rows, reset
