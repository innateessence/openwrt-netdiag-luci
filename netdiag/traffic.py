"""One hour of per-second port rates in a bounded, RAM-only ring."""

import base64
from contextlib import contextmanager
import fcntl
import math
import os
import struct

from . import native as router
from .config import INTERFACE_NAME

SECONDS = 3600
# A fixed slice for each port in monitored_interfaces order. No paths are
# constructed from client input. At 20 bytes/second each slice uses 72 kB.
HEADER = struct.Struct("<16sI32s")  # generation, latest second, profile digest
RECORD = struct.Struct("<Iffff")  # epoch, RX, TX, WAN RX, WAN TX in decimal Mbps
SLICE = SECONDS * RECORD.size


def split_rate(rate, old, new, direction):
    """Use the WAN share of traffic observed at the same netdev hook.

    Interface and netfilter counters can include different link headers.
    Subtracting one directly from the other would invent local traffic.
    """
    if rate is None or old is None or new is None:
        return None
    internet = new[direction] - old[direction]
    total = new[direction + 2] - old[direction + 2]
    if not 0 <= internet <= total:
        return None  # A counter reset or inconsistent sample.
    if total == 0:
        return 0 if rate == 0 else None
    return rate * (internet / total)


def port_rates(old, new, seconds, wan, before, after):
    if old is None or seconds is None:
        return [None] * 4
    rates = []
    for key in ("rx_bytes", "tx_bytes"):
        delta = int(new[key]) - int(old[key])
        rates.append(delta * 8 / (seconds * 1_000_000) if delta >= 0 else None)
    if wan:
        return rates + rates
    return rates + [split_rate(rate, before, after, i) for i, rate in enumerate(rates)]


@contextmanager
def ring(*, write=False):
    flags = (os.O_CREAT | os.O_RDWR) if write else os.O_RDONLY
    fd = os.open(router.RUNTIME / "traffic.bin", flags | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+b" if write else "rb", buffering=0) as stream:
        # Lock only for the in-memory read or update. A slow LuCI connection
        # never holds the lock during encoding or while sending the response.
        fcntl.flock(fd, fcntl.LOCK_EX if write else fcntl.LOCK_SH)
        yield fd


def write_at(fd, data, offset):
    if os.pwrite(fd, data, offset) != len(data):
        raise OSError("Incomplete traffic history write.")


class TrafficHistory:
    def __init__(self, profile):
        self.digest = bytes.fromhex(router.fingerprint(profile))
        self.indices = {name: i for i, name in enumerate(profile["monitored_interfaces"])}
        self.wan = profile["wan_interface"]
        self.previous = None
        self.splits = {}

    def update(self, snapshot, splits, warning=None):
        """Measure on the monotonic clock and assign one stable wall-clock slot."""
        now, clock = snapshot["ts"], snapshot["monotonic"]
        old = self.previous
        if old is not None:
            # Avoid duplicate or skipped seconds when a tick lands a few
            # milliseconds either side of a wall-clock second boundary.
            # A delayed wakeup can be followed by a short catch-up tick.
            # Leave a gap rather than resetting the entire hour in this case.
            at = max(old["at"] + 1, round(clock + self.offset))
            if abs(at - now) > 1.5 or clock <= old["monotonic"]:
                old = None
        if old is None:
            at = int(now)
            self.offset = at - clock
            self.generation = os.urandom(16)
        seconds = clock - old["monotonic"] if old else None
        if old and (at != old["at"] + 1 or not 0.5 <= seconds <= 1.5):
            seconds = None  # Do not turn a long interruption into a rate spike.
        snapshot.update(at=at, seconds=seconds, generation=self.generation.hex(), warning=warning)
        for name, port in snapshot["ports"].items():
            previous = old["ports"].get(name) if old else None
            port["rates"] = port_rates(previous, port, seconds, name == self.wan,
                                       self.splits.get(name), splits.get(name))
            # Polling once a second can miss a publication by milliseconds.
            # Let LuCI bridge short gaps without fetching the whole ring.
            recent = []
            if previous and at - old["at"] <= 3:
                recent = [row for row in previous["recent"] if row[0] >= at - 3]
                recent.append([old["at"], *previous["rates"]])
            port["recent"] = recent
        self.previous, self.splits = snapshot, splits

    def store(self):
        snapshot = self.previous
        at = snapshot["at"]
        if not 0 < at < 2**32:
            raise OSError("Router clock is outside the traffic timestamp range.")
        # Leave space for core router services and the latest JSON snapshot
        # even when every per-port write straddles a page boundary.
        space = os.statvfs(router.RUNTIME)
        if space.f_bavail * space.f_frsize < 2 * 1024**2 + 8192 * len(self.indices):
            raise OSError("Insufficient tmpfs space for interface history.")
        with ring(write=True) as fd:
            if os.pread(fd, 16, 0) != self.generation:
                os.ftruncate(fd, 0)
            slot = HEADER.size + (at % SECONDS) * RECORD.size
            for name, port in snapshot["ports"].items():
                values = (math.nan if v is None else v for v in port["rates"])
                write_at(fd, RECORD.pack(at, *values), slot + self.indices[name] * SLICE)
            write_at(fd, HEADER.pack(self.generation, at, self.digest), 0)


def history(port):
    """Return a single authorized port, oldest first, with gaps left intact."""
    if not INTERFACE_NAME.fullmatch(port):
        raise ValueError("Invalid interface name.")
    profile = router.read_config()
    names = profile["monitored_interfaces"]
    if not profile["enabled"] or port not in names:
        raise ValueError("This interface is not monitored.")
    if not router.RUNTIME.is_dir():
        raise ValueError("Waiting for traffic history.")
    router.private_dir(router.RUNTIME)
    with ring() as fd:
        header = os.pread(fd, HEADER.size, 0)
        if len(header) != HEADER.size:
            raise ValueError("Waiting for traffic history.")
        generation, at, digest = HEADER.unpack(header)
        if digest.hex() != router.fingerprint(profile):
            raise ValueError("Waiting for the active monitoring profile.")
        data = os.pread(fd, SLICE, HEADER.size + names.index(port) * SLICE)
    if len(data) % RECORD.size:
        raise ValueError("Incomplete traffic history.")
    cut = ((at + 1) % SECONDS) * RECORD.size
    ordered = data[cut:] + data[:cut]
    records = bytearray()
    for offset in range(0, len(ordered), RECORD.size):
        ts = RECORD.unpack_from(ordered, offset)[0]
        if ts and at - SECONDS < ts <= at:
            records.extend(ordered[offset:offset + RECORD.size])
    return {"generation": generation.hex(), "port": port, "at": at,
            "data": base64.b64encode(records).decode("ascii")}
