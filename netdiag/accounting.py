"""Passive per-device LAN/WAN accounting for OpenWrt's direct Ethernet WAN."""

import ipaddress
import os
import re
import subprocess
import time

from . import native
from .config import INTERFACE_NAME

TABLE = "netdiag_luci"
FAMILY = f"netdev {TABLE}"
RECHECK_SECONDS = 15
UNAVAILABLE = "LAN/WAN split unavailable. Check nftables netdev support and LAN addresses."
OFFLOAD = "Hardware flow offloading can bypass traffic counters. Only combined rates are available."
ERRORS = (OSError, ValueError, subprocess.SubprocessError)
COUNTER = re.compile(r"\bcounter\s+(\w+)\s*\{\s*packets\s+\d+\s+bytes\s+(\d+)\s*\}")


def run(*args, commands=None):
    """No shell. Bound each call so the combined stream survives tooling failures."""
    return subprocess.run(
        args, input=commands, capture_output=True, text=True, check=True, timeout=0.45,
    ).stdout


def prefixes(addresses, wan):
    """Group only directly attached non-WAN networks and router-owned addresses.

    Do not assume that all private IPv4 ranges or all IPv6 ULAs are local.
    The WAN's own address is local but its entire ISP-assigned subnet is not.
    """
    networks = [
        "0.0.0.0/32", "127.0.0.0/8", "169.254.0.0/16", "224.0.0.0/4",
        "255.255.255.255/32", "::/128", "::1/128", "fe80::/10", "ff00::/8",
    ]
    local = False
    for line in addresses.splitlines():
        fields = line.split()
        if len(fields) < 4 or fields[2] not in ("inet", "inet6"):
            continue
        device = fields[1].partition("@")[0]
        addr = ipaddress.ip_interface(fields[3])
        if device == wan or addr.network.prefixlen == 0:
            networks.append(str(addr.ip))
        else:
            networks.append(str(addr.network))
            if not (addr.ip.is_loopback or addr.ip.is_link_local or addr.ip.is_unspecified):
                local = True
    if not local:
        raise ValueError("Waiting for a non-WAN network")
    parsed = [ipaddress.ip_network(item) for item in networks]
    return {
        version: ", ".join(map(str, ipaddress.collapse_addresses(n for n in parsed if n.version == version)))
        for version in (4, 6)
    }


def address_rules(addresses, *, replace=False):
    """Refresh both sets in one transaction without resetting any counters."""
    for version, entries in addresses.items():
        name = f"{FAMILY} local{version}"
        if replace:
            yield f"flush set {name}"
        else:
            yield f"add set {name} {{ type ipv{version}_addr; flags interval; }}"
        yield f"add element {name} {{ {entries} }}"


def rules(ports, addresses, owner):
    """Observe before software flow offload and at device egress, including bridges."""
    yield f"create table {FAMILY}"
    yield f"add counter {FAMILY} {owner}"
    yield from address_rules(addresses)
    # Received LAN packets travel towards their destination, transmitted
    # packets arrive from their source. Non-IP frames count only in totals.
    directions = (("rx", "ingress", -500, "daddr"), ("tx", "egress", 0, "saddr"))
    for index, port in enumerate(ports):
        if not INTERFACE_NAME.fullmatch(port):
            raise ValueError("Invalid interface")
        for direction, hook, priority, field in directions:
            key = f"p{index}_{direction}"
            chain = f"{FAMILY} {key}"
            yield f"add counter {FAMILY} all_{key}"
            yield f"add counter {FAMILY} wan_{key}"
            yield (f'add chain {chain} {{ type filter hook {hook} device "{port}" '
                   f'priority {priority}; }}')
            yield f"add rule {chain} counter name all_{key}"
            for protocol, version in (("ip", 4), ("ip6", 6)):
                yield f"add rule {chain} {protocol} {field} != @local{version} counter name wan_{key}"


def remove(owner):
    # Both commands must succeed in the same transaction. An unrecognized
    # table or another worker's replacement does not contain our marker.
    return [f"delete counter {FAMILY} {owner}", f"delete table {FAMILY}"]


def apply(commands):
    run("nft", "-f", "-", commands="\n".join(commands) + "\n")


def counters():
    # Standard text works on both nftables-json and nftables-nojson.
    listing = run("nft", "-n", "list", "counters", "table", "netdev", TABLE)
    return {name: int(value) for name, value in COUNTER.findall(listing)}


def hardware_offload():
    # fw4 may have fallen back to software despite a hardware request.
    # Query just flowtable definitions, never the firewall rules or its flows.
    try:
        active = run("nft", "-n", "list", "flowtables")
    except subprocess.CalledProcessError:
        active = ""
    if active.strip():
        return bool(re.search(r"^\s*flags\s+offload\b", active, re.MULTILINE))
    enabled = ("1", "on", "yes", "true")
    return all(native.get_uci("firewall.@defaults[0]." + key).lower() in enabled
               for key in ("flow_offloading", "flow_offloading_hw"))


def devices(profile):
    """Bind by name and detect kernel device replacement even under the same name."""
    result = {}
    for name in profile["monitored_interfaces"]:
        if name == profile["wan_interface"] or not INTERFACE_NAME.fullmatch(name):
            continue
        path = native.NETWORK / name
        try:
            if (path / "type").read_text().strip() == "1":
                result[name] = int((path / "ifindex").read_text())
        except OSError:
            continue
    return result


class Accounting:
    """Manage one private counter table for the lifetime of the worker."""

    def __init__(self, profile):
        self.profile = profile
        self.owner = f"nd_luci_v1_{os.getpid()}"
        self.ports = {}
        self.addresses = {}
        self.check_at = 0
        self.warning = None
        self.installed = False

    def configure(self):
        ports = devices(self.profile)
        if not ports:
            self.close()
            return
        if hardware_offload():
            self.close()
            self.warning = OFFLOAD
            return
        addresses = prefixes(run("ip", "-o", "addr", "show"), self.profile["wan_interface"])
        if not self.installed or self.ports != ports:
            # A previously killed service can leave a table behind. Never
            # replace one just because its name matches.
            try:
                existing = counters()
            except subprocess.CalledProcessError:
                existing = {}
            old = next((name for name in existing if re.fullmatch(r"nd_luci_v1_\d+", name)), None)
            commands = remove(old) if old else []
            commands.extend(rules(ports, addresses, self.owner))
            apply(commands)
            self.installed = True
            self.ports = ports
        elif addresses != self.addresses:
            apply(address_rules(addresses, replace=True))
        self.addresses = addresses

    def read(self):
        """Return per-port (WAN RX, WAN TX, all RX, all TX) cumulative bytes."""
        now = time.monotonic()
        try:
            if now >= self.check_at:
                self.check_at = now + RECHECK_SECONDS
                self.warning = None
                previous = self.ports
                self.configure()
                if previous is not self.ports:
                    return {}, self.warning  # Discard the old generation's baseline.
            if self.warning or not self.installed:
                return {}, self.warning
            values = counters()
            if self.owner not in values:
                raise ValueError("Lost counter table")
            result = {}
            for index, port in enumerate(self.ports):
                keys = [f"{scope}_p{index}_{d}" for scope in ("wan", "all") for d in ("rx", "tx")]
                if not all(key in values for key in keys):
                    raise ValueError("Incomplete snapshot")
                result[port] = tuple(values[key] for key in keys)
            return result, None
        except ERRORS:
            self.close()
            self.check_at = now + RECHECK_SECONDS
            self.warning = UNAVAILABLE
            return {}, self.warning

    def close(self):
        if self.installed:
            try:
                apply(remove(self.owner))
            except ERRORS:
                pass  # A firewall reload may have already removed it.
            self.installed = False
            self.ports = {}
