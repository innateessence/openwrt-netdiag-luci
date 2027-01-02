"""Shared live performance samples. All high-frequency writes stay in tmpfs."""

from collections import deque
from contextlib import contextmanager
import base64
import fcntl
import json
import math
import os
from pathlib import Path
import stat
import struct

from . import native

# Indices are the v3 chart columns, in both the snapshot and RPC output.
COLUMNS = {
    "Traffic": (16, 17), "Temperature": (18, 19), "Utilization": (20, 21),
    "Latency": (4, 5, 6), "Jitter": (7, 8, 9), "Loss": (10, 11, 12), "DNS": (13, 14, 15),
}
IPV6 = {"Latency": (22, 23, 36), "Jitter": (24, 25, 37), "Loss": (26, 27, 38), "DNS": (28, 29, 30)}
LOSS = COLUMNS["Loss"] + IPV6["Loss"]
FIELDS = tuple(range(4, 31)) + (36, 37, 38)
LIMITS = {1: 3600, 30: 2880, 180: 3360, 900: 2880}
HEADER = struct.Struct("<16sI32s")
SLOT = struct.Struct("<I30f20H")
NAN = float("nan")


def text(path):
    try:
        return path.read_text().strip()
    except (OSError, UnicodeError):
        return ""


def temperatures(device, sys=Path("/sys/class")):
    def read(path):
        value = text(path)
        if value.isdigit() and 0 < int(value) < 160000:
            return int(value) / 1000
        return None

    cpu = nvme = None
    for hw in (sys / "hwmon").glob("hwmon*"):
        name = text(hw / "name")
        if name == "coretemp":
            for label in hw.glob("temp*_label"):
                if text(label).startswith("Package id"):
                    cpu = read(label.with_name(label.name.replace("_label", "_input")))
        elif name == "nvme" and (not device or device in hw.resolve().parts):
            nvme = read(hw / "temp1_input")
    if cpu is None:
        for zone in (sys / "thermal").glob("thermal_zone*"):
            if text(zone / "type") == "x86_pkg_temp":
                cpu = read(zone / "temp")
    return {18: cpu, 19: nvme}


def utilization(previous, proc=Path("/proc")):
    cpu = tracking = ticks = None
    try:
        with (proc / "stat").open() as stream:
            values = stream.readline().split()
        if len(values) >= 9 and values[0] == "cpu":
            fields = list(map(int, values[1:9]))
            ticks = sum(fields), fields[3] + fields[4]
            if previous:
                total, idle = ticks[0] - previous[0], ticks[1] - previous[1]
                if total > 0 and 0 <= idle <= total:
                    cpu = 100 * (total - idle) / total
    except (OSError, ValueError):
        pass
    directory = proc / "sys/net/netfilter"
    count, limit = (text(directory / ("nf_conntrack_" + name)) for name in ("count", "max"))
    if count.isdigit() and limit.isdigit() and int(limit):
        tracking = 100 * int(count) / int(limit)
    return ticks, {20: cpu, 21: tracking}


def grouped(points, start, step, prefix=None):
    """Average only measured values. Keep exact sent/reply counts for Loss."""
    sums, counts = [0.0] * 39, [0] * 39
    checks = [0] * 8  # attempts / all failed, for WAN4, WAN6, DNS A and DNS AAAA
    since = start
    if prefix and start <= prefix[0] < start + step:
        # A saved batch ends at 'through'. Only append newer observations.
        # Probes are weighted by replies / attempts in the archive. System
        # and traffic readings there represent one minute per observation.
        through, bucket = prefix
        since = through + 1
        a = bucket.attempts
        checks = [a[7], a[0], a[4], a[2], a[6], a[1], a[5], a[3]]
        for index, column in enumerate(FIELDS):
            weight = {16: 60, 17: 60, 18: 12, 19: 12, 20: 30, 21: 30}.get(column, 1)
            sums[column] = bucket.sums[index] * weight * (100 if column in LOSS else 1)
            counts[column] = bucket.weights[index] * weight
    for ts in range(since, start + step):
        row = points.get(ts)
        if not row:
            continue
        for offset, first, second in ((0, 10, 11), (2, 26, 27)):
            if row.get(first) is not None and row.get(second) is not None:
                checks[offset] += 1
                checks[offset+1] += int(row[first] == row[second] == 100)
        for offset, column in ((4, 35), (6, 34)):
            if row.get(column) is not None:
                checks[offset] += 1
                checks[offset+1] += int(row[column] == 100)
        for i, value in row.items():
            if step > 1 and value == -1 and i in (13, 14, 15, 28, 29, 30):
                continue
            if i in FIELDS and value is not None and math.isfinite(value):
                sums[i] += value
                counts[i] += 1
    rates = [sums[i] / counts[i] if counts[i] else None for i in FIELDS]
    packets = []
    for i in LOSS:
        packets.extend((counts[i], counts[i] - round(sums[i] / 100)))
    row = [start, *rates, *packets, *checks]
    if step >= 180:
        row.append(since - 1 if since > start else 0)
    return row


def position(step, ts):
    base = 0 if step == 1 else LIMITS[1]
    return HEADER.size + (base + ts // step % LIMITS[step]) * SLOT.size


@contextmanager
def ring(write=False):
    flags = os.O_RDWR | os.O_CREAT if write else os.O_RDONLY
    fd = os.open(native.RUNTIME / "performance.bin", flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "r+b" if write else "rb", buffering=0):
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != os.geteuid():
            raise ValueError("Invalid live performance ring.")
        fcntl.flock(fd, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
        yield fd


def put(fd, offset, data):
    if os.pwrite(fd, data, offset) != len(data):
        raise OSError("Short write to live history.")


def revision(path):
    try:
        return path.stat().st_mtime_ns
    except OSError:
        return 0


class Feed:
    """One writer for all dashboard sessions. Replay four ticks for browser jitter."""

    def __init__(self, profile, probes=None):
        self.profile = profile
        self.digest = bytes.fromhex(native.fingerprint(profile))
        self.probes = probes
        self.generation = None
        self.points = {}
        self.pending = deque(maxlen=4)
        self.ticks = None
        self.cpu_due = self.temp_due = 0

    def publish(self, snapshot, active=None):
        now, generation = snapshot["at"], snapshot["generation"]
        if self.generation != generation:
            self.points.clear()
            self.pending.clear()
            self.generation = generation
            self.started = now
            self.ticks = None
            self.cpu_due = self.temp_due = 0
        wan = snapshot["ports"].get(self.profile["wan_interface"], {})
        values = dict(zip((16, 17), wan.get("rates", [])))
        if now >= self.cpu_due:
            self.ticks, load = utilization(self.ticks)
            values.update(load)
            self.cpu_due = now + 2
        if now >= self.temp_due:
            values.update(temperatures(self.profile["nvme_controller"]))
            self.temp_due = now + 5
        self.points[now] = values
        changed = {now}
        if self.probes is not None:
            for t, fields in self.probes.read(now):
                if now - 90 <= t <= now:
                    self.points.setdefault(t, {}).update(fields)
                    changed.add(t)
        # A delayed ping can correct a prior bucket. Recompute that bucket
        # from original samples instead of counting the correction twice.
        for t in list(self.points):
            if t <= now - 1000:
                del self.points[t]
        batch = {}
        for step in LIMITS:
            batch[step] = [grouped(self.points, t, step, (active or {}).get(step))
                           for t in sorted({t // step * step for t in changed})]
        self.pending.append(batch)
        updates = {}
        for step in LIMITS:
            by_time = {row[0]: row for frame in self.pending for row in frame[step]}
            updates[step] = list(by_time.values())
        try:
            self.store(now, batch)
            available = True
        except (OSError, ValueError):
            available = False
        root = native.RUNTIME
        marker = [str(revision(root / name)) for name in
                  ("status.json", "service.json", "charts/index.json",
                   "charts/archive-180.json", "charts/archive-900.json")]
        native.atomic(root / "live.json", json.dumps(dict(
            at=now, started=self.started, generation=generation, profile=self.profile, changes=marker,
            buffered=available, updates=updates), separators=(",", ":"), allow_nan=False))

    def store(self, now, batch):
        space = os.statvfs(native.RUNTIME)
        if space.f_bavail * space.f_frsize < 2 * 1024**2 + 65536:
            raise OSError("Insufficient space for performance history.")
        gen = bytes.fromhex(self.generation)
        with ring(True) as fd:
            if os.pread(fd, 16, 0) != gen:
                os.ftruncate(fd, 0)
            for step in (1, 30):
                for row in batch[step]:
                    record = SLOT.pack(*(v if v is not None else NAN for v in row))
                    put(fd, position(step, row[0]), record)
            put(fd, 0, HEADER.pack(gen, now, self.digest))


def buffered(profile, step):
    with ring() as fd:
        header = os.pread(fd, HEADER.size, 0)
        if len(header) != HEADER.size:
            raise ValueError("Missing live history.")
        gen, at, digest = HEADER.unpack(header)
        if digest.hex() != native.fingerprint(profile):
            raise ValueError("Waiting for the current profile.")
        first = HEADER.size if step == 1 else HEADER.size + SLOT.size * LIMITS[1]
        data = os.pread(fd, SLOT.size * LIMITS[step], first)
    if len(data) % SLOT.size:
        raise ValueError("Truncated live history.")
    return gen.hex(), at, SLOT.iter_unpack(data)


def series(metric, family, stride, since):
    """One metric per request. Return a dense, bounded payload under rpcd limits."""
    if (metric not in COLUMNS or family not in ("4", "6") or stride not in ("1", "30", "180", "900")
            or not since.isascii() or not since.isdigit() or len(since) > 10):
        raise ValueError("Invalid performance request.")
    step = int(stride)
    profile = native.read_config()
    if not profile["enabled"]:
        raise ValueError("Monitoring is disabled.")
    native.private_dir(native.RUNTIME)
    columns = IPV6[metric] if family == "6" and metric in IPV6 else COLUMNS[metric]
    recent = step in (1, 30)
    if recent:
        generation, at, rows = buffered(profile, step)
    else:
        from .archives import series as retained
        at, rows, reset = retained(profile, step, since=int(since))
        since = "0" if reset or int(since) > at else since
        generation = None
    if not at:
        raise ValueError("Waiting for performance history.")
    end = at // step * step
    start = max(end - (LIMITS[step]-1)*step, min(end, int(since)//step*step-step))
    loss = metric == "Loss"
    pair = 6 if family == "6" else 0
    indices = [1+FIELDS.index(i) if recent else i for i in columns]
    # Loss uses exact integers. Other series include the number of samples
    # and (for diagnostics) how many checks failed together.
    record = struct.Struct("<6H2H" if loss else "<" + "f"*len(columns) + "3H")
    blank = (0,)*8 if loss else (NAN,)*len(columns)+(0, 0, 0)
    data = bytearray(record.pack(*blank) * ((end-start)//step + 1))
    for row in rows:
        ts = row[0]
        if not ts or ts < start or ts > end or ts % step:
            continue
        if loss:
            pairs = row[31+pair:37+pair] if recent else row[40][pair:pair+6]
            if recent:
                checks, failed = row[45:47] if pair else row[43:45]
            else:
                checks, failed = (row[33], row[31]) if pair else (row[39], row[2])
            packed = (*pairs, checks, failed)
        else:
            values = [row[i] if row[i] is not None else NAN for i in indices]
            count = int(any(math.isfinite(v) for v in values))
            checks = failed = 0
            if recent and metric in ("Latency", "Jitter", "DNS"):
                offset = 43 + (4 if metric == "DNS" else 0) + (2 if pair else 0)
                checks, failed = row[offset:offset+2]
                if metric == "DNS" and checks:
                    count = 1
            if not recent:
                index = {"Latency": 0, "Jitter": 1, "DNS": 3, "Traffic": 8,
                         "Temperature": 9, "Utilization": 10}[metric]
                count = row[41][index + (4 if pair and index < 4 else 0)]
                if metric == "DNS":
                    checks, failed = (row[34], row[32]) if pair else (row[35], row[3])
                elif index < 4:
                    checks, failed = (row[33], row[31]) if pair else (row[39], row[2])
            packed = (*values, count, checks, failed)
        try:
            record.pack_into(data, record.size*((ts-start)//step), *packed)
        except (struct.error, OverflowError) as exc:
            raise ValueError("Invalid chart history.") from exc
    return dict(portion=metric, family=family, step=step, at=at, start=start,
                generation=generation, profile=profile, data=base64.b64encode(data).decode("ascii"))
