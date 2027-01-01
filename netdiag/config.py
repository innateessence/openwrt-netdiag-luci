"""Validate router profiles and substitute trusted template values."""

import hashlib
import ipaddress
import json
import re
from pathlib import Path

INTERFACE_NAME = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}")
PROFILE_KEYS = {
    "target", "hostname", "architecture", "root_device", "root_filesystem",
    "wan_interface", "lan_bridge", "lan_uplink", "monitored_interfaces",
    "wan_expected_mbps", "lan_expected_mbps", "access_point_ipv4",
    "min_free_mib", "nvme_controller", "speedtest_enabled",
}
TOKEN = re.compile(r"@ND_([A-Z0-9_]+)@")


def load_config(path):
    """Read and validate the legacy workstation installer profile."""
    return validate_config(json.loads(Path(path).read_text(encoding="utf-8")))


def validate_config(config, *, native=False):
    if not isinstance(config, dict):
        raise ValueError("Config must be an object.")
    keys = set(config)
    if native:
        keys.discard("access_point_ipv6")
    if keys != PROFILE_KEYS:
        raise ValueError("Config must contain exactly the keys in config.example.json")

    def require_pattern(key, pattern):
        value = config[key]
        if not isinstance(value, str) or re.fullmatch(pattern, value) is None:
            raise ValueError(f"Invalid {key}")

    require_pattern("target", r"root@[A-Za-z0-9][A-Za-z0-9.-]{0,252}")
    require_pattern("hostname", r"[A-Za-z0-9][A-Za-z0-9_-]{0,62}")
    require_pattern("architecture", r"[A-Za-z0-9_]{1,32}")
    require_pattern("root_device", r"[A-Za-z0-9_]{1,32}")
    require_pattern("root_filesystem", r"(ext4|f2fs|btrfs)")
    for key in ("wan_interface", "lan_bridge", "lan_uplink"):
        if native and config[key] == "":
            if key == "lan_uplink":
                continue
            if (key == "lan_bridge" and not config["lan_uplink"]
                    and config["access_point_ipv4"] is None and config.get("access_point_ipv6") is None):
                continue
        require_pattern(key, INTERFACE_NAME)

    ports = config["monitored_interfaces"]
    minimum, maximum = (1, 128) if native else (2, 32)
    if not isinstance(ports, list) or not minimum <= len(ports) <= maximum:
        raise ValueError(f"Choose {minimum}–{maximum} monitored interfaces.")
    if not all(isinstance(p, str) and INTERFACE_NAME.fullmatch(p) for p in ports):
        raise ValueError("Invalid monitored interface name")
    wan, lan = config["wan_interface"], config["lan_uplink"]
    if len(set(ports)) != len(ports) or wan == lan or wan not in ports or (lan and lan not in ports):
        raise ValueError("Use unique interfaces including distinct WAN and LAN uplink")

    for key in ("wan_expected_mbps", "lan_expected_mbps"):
        if type(config[key]) is not int or not 0 <= config[key] <= 400000:
            raise ValueError(f"Invalid {key}")
    free_mib = config["min_free_mib"]
    if not native and (type(free_mib) is not int or not 512 <= free_mib <= 1048576):
        raise ValueError("min_free_mib must be between 512 and 1048576")

    ap = config["access_point_ipv4"]
    if ap is not None:
        if not isinstance(ap, str):
            raise ValueError("access_point_ipv4 must be an IPv4 address or null")
        ipaddress.IPv4Address(ap)
    ap6 = config.get("access_point_ipv6")
    if ap6 is not None:
        # The bridge, never a user-supplied zone identifier, scopes link-local ICMP.
        if not isinstance(ap6, str) or not re.fullmatch(r"[A-Fa-f0-9:.]{2,45}", ap6):
            raise ValueError("Use a plain IPv6 address without a zone or prefix.")
        address = ipaddress.IPv6Address(ap6)
        if address.is_unspecified or address.is_loopback or address.is_multicast or address.ipv4_mapped:
            raise ValueError("Choose a unicast IPv6 address for the access point.")
    require_pattern("nvme_controller", r"(nvme[0-9]+)?")
    if type(config["speedtest_enabled"]) is not bool:
        raise ValueError("speedtest_enabled must be a boolean")
    return config


def substitute(text, values):
    """Replace template markers with validated data; never evaluate source."""
    def replace(match):
        key = match[1]
        if key not in values:
            raise ValueError(f"Missing template value: {key}")
        return str(values[key])

    rendered = TOKEN.sub(replace, text)
    if TOKEN.search(rendered):
        raise ValueError("Unresolved template marker")
    return rendered


def renderer(config, *, history_dir="/root/netdiag/history/",
             chart_dir="/tmp/netdiag-luci/", history_days=30, disk_alert=True, native=False):
    """Return a renderer for collector, chart and legacy installer templates."""
    validate_config(config, native=native)
    profile = {key: value for key, value in config.items() if key != "target"}
    values = {
        "HOST": config["hostname"],
        "ARCH": config["architecture"],
        "ROOT_DEVICE": config["root_device"],
        "ROOT_FS": config["root_filesystem"],
        "WAN": config["wan_interface"],
        "WAN_PATTERN": config["wan_interface"].replace(".", "[.]"),
        "NATIVE": json.dumps(native),
        "LAN": config["lan_uplink"],
        "BRIDGE": config["lan_bridge"],
        "PORTS": json.dumps(config["monitored_interfaces"]),
        "PORTS_SH": " ".join(config["monitored_interfaces"]),
        "WAN_RATE": config["wan_expected_mbps"],
        "LAN_RATE": config["lan_expected_mbps"],
        "AP_IP": config["access_point_ipv4"] or "",
        "AP_ENABLED": json.dumps(config["access_point_ipv4"] is not None),
        "AP_IPV6": config.get("access_point_ipv6") or "",
        "AP_IPV6_ENABLED": json.dumps(config.get("access_point_ipv6") is not None),
        "SPEEDTEST": json.dumps(config["speedtest_enabled"]),
        "SPEEDTEST_SH": "yes" if config["speedtest_enabled"] else "no",
        "NVME": config["nvme_controller"],
        "MIN_DISK_MIB": config["min_free_mib"],
        "MIN_DISK_KIB": config["min_free_mib"] * 1024,
        "PROFILE": hashlib.sha256(json.dumps(profile, sort_keys=True).encode()).hexdigest(),
        "HISTORY_DIR": history_dir,
        "CHART_DIR": chart_dir,
        "HISTORY_DAYS": history_days,
        "DISK_ALERT": json.dumps(disk_alert),
    }
    return lambda text: substitute(text, values)
