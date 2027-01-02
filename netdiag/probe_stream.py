"""Read individual outcomes from the worker's existing scheduled probes."""

import os
import re
import stat
from pathlib import Path


PING = {
    "cf": (4, 7, 10), "google": (5, 8, 11), "ap": (6, 9, 12),
    "cf6": (22, 24, 26), "google6": (23, 25, 27), "ap6": (36, 37, 38),
}
DNS = {
    "openwrt": 13, "google_dns": 14, "cloudflare": 15,
    "openwrt6": 28, "google_dns6": 29, "cloudflare6": 30,
}
REPLY = re.compile(rb"^[0-9]+ bytes from .*? (icmp_)?seq=([0-9]+)\b.*? time[=<]([0-9]+(?:\.[0-9]+)?) ms")
SUMMARY = re.compile(rb"^([0-9]+) packets transmitted, ([0-9]+) (?:packets )?received\b")
ADDRESS4 = re.compile(rb"^Address[ 0-9]*:[ \t]*[0-9]+\.")
ADDRESS6 = re.compile(rb"^Address[ 0-9]*:[ \t]*[0-9a-fA-F]*:")
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
MAX_AGE = 70


def _private(info):
    return info.st_uid == os.geteuid() and not info.st_mode & 0o077


def _open_dir(path, parent=None):
    fd = os.open(path, DIR_FLAGS, dir_fd=parent)
    if not _private(os.fstat(fd)):
        os.close(fd)
        raise PermissionError(path)
    return fd


def _read(directory, name, limit, cache=None):
    """Read bounded, private files only. Reuse unchanged ping output."""
    try:
        with os.fdopen(os.open(name, FILE_FLAGS, dir_fd=directory), "rb") as handle:
            st = os.fstat(handle.fileno())
            if not stat.S_ISREG(st.st_mode) or not _private(st) or st.st_size > limit:
                return b""
            signature = (st.st_mtime_ns, st.st_size)
            if cache is not None:
                previous = cache.get(name)
                if previous is not None and signature == previous[0]:
                    return previous[1]
            data = handle.read(limit + 1)
            if len(data) > limit:
                return b""
            if cache is not None:
                cache[name] = signature, data
            return data
    except OSError:
        return b""


def _lines(raw):
    # A collector can append while this reader has the file open.
    return raw.split(b"\n")[:-1]


def _uptime(value):
    seconds, fraction = value.split(b".")
    if not seconds.isdigit() or len(fraction) != 2 or not fraction.isdigit():
        raise ValueError("invalid uptime")
    return int(seconds) * 100 + int(fraction)


def _ping_result(raw, count):
    replies = {}
    summary = None
    for line in _lines(raw):
        parsed = REPLY.match(line)
        if parsed is not None and b"DUP" not in line:
            seq = int(parsed[2]) - bool(parsed[1])
            if 0 <= seq < count:
                replies.setdefault(seq, float(parsed[3]))
        elif (parsed := SUMMARY.match(line)) is not None:
            summary = int(parsed[1]), int(parsed[2])
    # A failed or truncated command may still have known replies. Accept a
    # final count only when all received replies have identifiable sequences.
    if summary is not None:
        sent, received = summary
        if not (0 <= received == len(replies) <= sent <= count and max(replies, default=-1) < sent):
            summary = None
    return replies, summary


def _dns_result(raw, answer, ipv6):
    lines = _lines(raw)
    if len(lines) != 1:
        return None
    try:
        rc, a, b = lines[0].split()
        if not rc.isdigit():
            return None
        start = _uptime(a)
        if b.startswith(b"ns:"):
            raw_ns = b[3:]
            if not raw_ns.isdigit() or len(raw_ns) > 15 or not int(raw_ns):
                return None
            elapsed = int(raw_ns) / 1_000_000
        else:
            # A batch already in progress may still use uptime endpoints.
            elapsed = (_uptime(b) - start) * 10
    except ValueError:
        return None
    if elapsed < 0:
        return None
    record = ADDRESS6 if ipv6 else ADDRESS4
    seen = found = empty = False
    for line in _lines(answer):
        if re.match(rb"^Name[ \t]*:", line):
            seen = True
        if line.endswith(b": No answer"):
            empty = True
        if seen and record.match(line):
            found = True
    if ipv6 and not found and (empty or rc == b"0"):
        return start, None, None
    ok = rc == b"0" and found
    return start, elapsed if ok else None, ok


class _Batch:
    def __init__(self, epoch, start, predecessor=None):
        # The shell timestamps batches with whole wall seconds. A wakeup just
        # before or after a second boundary must not drop or repeat a slot.
        # Compare with the original monotonic schedule to bound total drift.
        self.scheduled = start
        if (predecessor is not None and abs(epoch - predecessor.epoch - 60) <= 1
                and abs(start - predecessor.scheduled - 6000) < 50):
            epoch = predecessor.epoch + 60
            self.scheduled = predecessor.scheduled + 6000
        self.epoch = epoch
        self.start = start
        self.files = {}
        self.pings = {}
        self.lookups = {}

    def time_at(self, uptime):
        return self.epoch + (uptime - self.start) // 100

    def ping(self, fd, names, target, step, now, output, predecessor=None):
        if target not in names:
            return
        raw = _read(fd, target, 16384, self.files)
        previous = self.pings.get(target)
        if previous is None or previous[0] is not raw:
            start = _read(fd, target + ".start", 32, self.files).strip()
            if not start.isdigit():
                return
            anchor = int(start)
            if not self.start <= anchor < self.start + 6000:
                return
            epoch = self.time_at(anchor)
            replies, summary = _ping_result(raw, 60 // step)
            boundary = previous[5] if previous is not None and anchor == previous[2] else None
            previous = raw, epoch, anchor, replies, summary, boundary
        _, epoch, anchor, replies, summary, boundary = previous
        if predecessor is not None:
            # Use adjacent scheduled replies only when both wall-clock slots and
            # the monotonic schedule agree. A reply before a missed final slot
            # cannot establish continuity across the rotation.
            boundary = None
            before = predecessor.pings.get(target)
            if (before is not None and self.epoch - predecessor.epoch == 60
                    and abs(self.start - predecessor.start - 6000) < 100
                    and epoch - before[1] == 60 and abs(anchor - before[2] - 6000) < 100):
                boundary = before[3].get(60 // step - 1)
        # Once a batch rotates to "previous", its predecessor drops out of the
        # spool. Preserve any real boundary reply already observed.
        self.pings[target] = raw, epoch, anchor, replies, summary, boundary
        latency, jitter, loss = PING[target]
        last = None
        for seq, rtt in sorted(replies.items()):
            ts = epoch + seq * step
            if ts > now:
                break
            row = output.setdefault(ts, {})
            row[latency] = rtt
            baseline = boundary if seq == 0 else last
            row[jitter] = None if baseline is None else round(abs(rtt - baseline), 3)
            row[loss] = 0
            last = rtt
        sent = summary[0] if summary is not None else max(replies, default=-1) + 1
        for seq in range(sent):
            ts = epoch + seq * step
            # A later reply proves that the sequence was sent. Give any
            # reordered reply two full seconds before reporting it missing.
            if seq not in replies and (ts <= now - 3 or summary is not None and ts <= now):
                output.setdefault(ts, {})[loss] = 100

    def dns(self, fd, names, step, now, output):
        for index in range(60 // step):
            suffix = f".{index}" if index else ""
            for family, loss_column in ((False, 35), (True, 34)):
                outcomes = []
                for target, column in DNS.items():
                    if target.endswith("6") != family:
                        continue
                    name = target + suffix
                    if name not in names:
                        continue
                    if name not in self.lookups:
                        result = _dns_result(_read(fd, name, 64), _read(fd, name + ".txt", 8192), family)
                        if result is None:
                            continue
                        self.lookups[name] = result
                    start, elapsed, ok = self.lookups[name]
                    # Whole-second sleep may wake a fraction early. Preserve
                    # the scheduled slot for on-time results, including all
                    # domains in the same round. Never manufacture a result.
                    slot = index * step
                    drift = start - self.start - slot * 100
                    ts = self.epoch + slot if -50 <= drift < 100 else self.time_at(start)
                    if not self.epoch <= ts < self.epoch + 60 or ts > now:
                        continue
                    # Keep confirmed failures separate from missing or NODATA
                    # replies. The one-second chart decoder removes the marker.
                    output.setdefault(ts, {})[column] = -1 if ok is False else elapsed
                    outcomes.append((ts, ok))
                if len(outcomes) == 3:
                    attempted = [ok for _, ok in outcomes if ok is not None]
                    ts = min(ts for ts, _ in outcomes)
                    output.setdefault(ts, {})[loss_column] = (
                        round(100 * attempted.count(False) / len(attempted), 2) if attempted else None
                    )


class ProbeStream:
    """Read a worker-private spool and emit changes to per-second chart rows."""

    def __init__(self, profile, directory=None):
        self.directory = Path(directory) if directory is not None else None
        self.ping_step = profile["ping_interval"]
        self.dns_step = profile["dns_interval"]
        self.profile = "|".join(str(value or "") for value in (
            self.ping_step, self.dns_step, profile["wan_interface"], profile["lan_bridge"],
            profile.get("access_point_ipv4"), profile.get("access_point_ipv6"),
        )).encode()
        self.targets = [target for target in PING if target not in ("ap", "ap6") or profile.get(
            "access_point_ipv6" if target == "ap6" else "access_point_ipv4"
        )]
        self.batches = {}
        self.emitted = {}

    def _read_batch(self, root, name, now, output, predecessor=None):
        try:
            fd = _open_dir(name, root)
        except OSError:
            return
        try:
            lines = _lines(_read(fd, "batch", 512))
            if len(lines) != 1:
                return
            fields = lines[0].split(b"|", 2)
            if len(fields) != 3 or fields[2] != self.profile or not all(field.isdigit() for field in fields[:2]):
                return
            epoch, start = map(int, fields[:2])
            if not now - (MAX_AGE + 60) <= epoch <= now:
                return
            batch = self.batches.get((epoch, start))
            if batch is None:
                batch = self.batches[epoch, start] = _Batch(epoch, start, predecessor)
            names = set(os.listdir(fd))
            for target in self.targets:
                batch.ping(fd, names, target, self.ping_step, now, output, predecessor)
            batch.dns(fd, names, self.dns_step, now, output)
            return batch
        except (OSError, ValueError):
            return
        finally:
            os.close(fd)

    def read(self, now):
        if self.directory is None:
            return []
        cutoff = now - MAX_AGE
        self.emitted = {ts: row for ts, row in self.emitted.items() if cutoff <= ts <= now}
        self.batches = {key: batch for key, batch in self.batches.items() if cutoff - 60 <= key[0] <= now}
        try:
            root = _open_dir(self.directory)
        except OSError:
            return []
        output = {}
        try:
            previous = self._read_batch(root, "previous", now, output)
            self._read_batch(root, "current", now, output, previous)
        finally:
            os.close(root)
        changes = []
        for ts, row in sorted(output.items()):
            if ts < cutoff:
                continue
            last = self.emitted.setdefault(ts, {})
            changed = {column: value for column, value in row.items() if column not in last or value != last[column]}
            if changed:
                last.update(changed)
                changes.append((ts, changed))
        return changes
