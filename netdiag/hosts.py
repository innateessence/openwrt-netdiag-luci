"""Match locally known peer names to ports without an active network scan."""

from collections import defaultdict
import json
from pathlib import Path
import re
import struct
import subprocess
import time

# The kernel's bridge sysfs ABI, struct __fdb_entry in linux/if_bridge.h.
FDB = struct.Struct("=6sBB4xB3x")
MAC = re.compile(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}")


def lines(path):
    try:
        with path.open(encoding="utf-8", errors="replace") as stream:
            for line in stream:
                yield line.split()
    except OSError:
        return


def clean_name(value):
    if isinstance(value, str):
        name = value.strip().rstrip(".")
        if name and name != "*" and name.isprintable() and not any(c.isspace() for c in name):
            return name[:64]
    return None


def known_names(leases):
    """Use LuCI's local host hints and fall back to dnsmasq on limited images."""
    names = {}
    now = time.time()
    for row in lines(leases):
        if len(row) < 4 or not row[0].isdigit() or len(row[0]) > 12:
            continue
        expires, address, name = int(row[0]), row[1].lower(), clean_name(row[3])
        if MAC.fullmatch(address) and name and (not expires or expires > now):
            names[address] = name

    try:
        result = subprocess.run(["ubus", "call", "luci-rpc", "getHostHints"],
                                check=True, capture_output=True, timeout=2)
        hints = json.loads(result.stdout)
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
        return names
    if isinstance(hints, dict):
        for address, info in hints.items():
            if isinstance(info, dict) and MAC.fullmatch(address.lower()):
                name = clean_name(info.get("name"))
                if name:
                    names[address.lower()] = name
    return names


def learned_ports(bridge):
    """Yield the bridge port on which each non-local address was learned."""
    members = {}
    try:
        for member in (bridge / "brif").iterdir():
            try:
                number = int((member / "port_no").read_text().strip(), 0)
                members[number] = member.name
            except (OSError, ValueError):
                continue
        with (bridge / "brforward").open("rb") as entries:
            while record := entries.read(FDB.size):
                if len(record) != FDB.size:
                    break
                address, low, local, high = FDB.unpack(record)
                port = members.get(low + (high << 8))
                if port and not local:
                    yield port, address.hex(":")
    except OSError:
        return


def port_hostnames(network, ports, *, leases=Path("/tmp/dhcp.leases"), arp=Path("/proc/net/arp")):
    """A switch can have several learned clients. Never guess a single owner."""
    names = known_names(leases)
    peers = defaultdict(set)
    for row in lines(arp):
        if len(row) == 6 and row[2] in ("0x2", "0x6") and row[3].lower() in names:
            peers[row[5]].add(names[row[3].lower()])
    try:
        bridges = [entry for entry in network.iterdir() if (entry / "brif").is_dir()]
    except OSError:
        bridges = []
    for bridge in bridges:
        for port, address in learned_ports(bridge):
            if address in names:
                peers[port].add(names[address])
                peers[bridge.name].add(names[address])
    # Bound the LuCI response even on busy bridges. No addresses leave the worker.
    return {port: sorted(peers[port], key=str.casefold)[:8] for port in ports if peers[port]}
