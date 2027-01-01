"""Shared profile validation, discovery and filesystem operations on the router."""

from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import socket
import subprocess
import tempfile
import time

from .assets import collector_sources
from .config import INTERFACE_NAME, validate_config

CONFIG = Path("/etc/netdiag/config.json")
RUNTIME = Path("/tmp/netdiag-app")
DISK = Path("/root/netdiag-app")
NETWORK = Path("/sys/class/net")
DEFAULTS = {
    "enabled": False,
    "wan_interface": "eth0",
    "lan_bridge": "br-lan",
    "lan_uplink": "eth1",
    "monitored_interfaces": ["eth0", "eth1"],
    "wan_expected_mbps": 0,
    "lan_expected_mbps": 0,
    "access_point_ipv4": None,
    "speedtest_enabled": False,
    "nvme_controller": "",
    "storage": "ram",
    "min_free_mib": 4096,
}


def private_dir(path):
    path.mkdir(mode=0o700, exist_ok=True)
    st = path.lstat()
    if path.is_symlink() or not path.is_dir() or st.st_uid != 0 or st.st_mode & 0o077:
        raise ValueError(f"Expected a private root-owned directory: {path}")


def secure_config_dir():
    """Sysupgrade may recreate the parent with default directory permissions."""
    parent = CONFIG.parent
    parent.mkdir(mode=0o700, exist_ok=True)
    st = parent.lstat()
    if parent.is_symlink() or not parent.is_dir() or st.st_uid != 0 or st.st_mode & 0o022:
        raise ValueError("Unexpected ownership or permissions on the profile directory.")
    if st.st_mode & 0o077:
        parent.chmod(0o700)
    if CONFIG.is_symlink():
        raise ValueError("Unexpected configuration symlink.")
    if CONFIG.exists():
        st = CONFIG.lstat()
        if not CONFIG.is_file() or st.st_uid != 0 or st.st_nlink != 1:
            raise ValueError("Expected a root-owned configuration file.")
        if st.st_mode & 0o077:
            CONFIG.chmod(0o600)


def atomic(path, data, mode=0o600):
    """Write under a fresh name on the same filesystem and atomically replace."""
    if path.is_symlink():
        raise ValueError(f"Unexpected symlink: {path}")
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            os.fchmod(f.fileno(), mode)
            f.write(data.encode() if isinstance(data, str) else data)
            f.flush()
            os.fsync(f.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


@contextmanager
def locked(name, timeout=6, cancelled=None):
    """Bound lock waits so a blocked operation cannot hang the LuCI caller."""
    flags = os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW
    with os.fdopen(os.open(RUNTIME / name, flags, 0o600), "w") as handle:
        end = time.monotonic() + timeout
        while True:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if cancelled and cancelled():
                    raise InterruptedError('Worker stopping.')
                if time.monotonic() >= end:
                    raise TimeoutError("Diagnostics is busy. Please retry.")
                time.sleep(0.05)
        yield handle.fileno()


def service_status(state, message):
    try:
        profile = read_config()
    except (OSError, ValueError, RecursionError):
        profile = None
    info = {"state": state, "message": message, "ts": int(time.time()), "profile": profile}
    atomic(RUNTIME / "service.json", json.dumps(info))


def get_uci(key):
    result = subprocess.run(
        ["uci", "-q", "get", key], text=True, capture_output=True, timeout=1
    )
    return result.stdout.strip() if result.returncode == 0 else ""


def _reading(path):
    try:
        return path.read_text().strip()
    except OSError:
        return ""


def wired_port(port):
    """Exclude radios, tunnels and virtual links while keeping DSA switch ports."""
    if any((port / marker).exists() for marker in ("wireless", "phy80211", "bridge", "bonding")):
        return False
    if _reading(port / "type") not in ("", "1"):  # ARPHRD_ETHER
        return False
    # DSA interfaces can share an underlying MAC or lack a separate device symlink.
    if (port / "dsa").exists() or _reading(port / "phys_switch_id"):
        return True
    return "virtual" not in port.resolve().parts


def interfaces():
    """Expose physical names, bridge membership and current link readings."""
    names = sorted(p for p in NETWORK.iterdir() if INTERFACE_NAME.fullmatch(p.name))
    members = {}
    for bridge in names:
        try:
            for member in (bridge / "brif").iterdir():
                members[member.name] = bridge.name
        except OSError:
            continue

    result = []
    for port in names:
        if port.name == "lo" or not wired_port(port):
            continue
        carrier = {"1": True, "0": False}.get(_reading(port / "carrier"))
        speed = _reading(port / "speed")
        result.append({
            "name": port.name,
            "bridge": members.get(port.name),
            "carrier": carrier,
            "mbps": int(speed) if carrier and speed.isdecimal() and int(speed) > 0 else None,
        })
    return result


def suggested(links):
    profile = DEFAULTS.copy()
    for key, network in (("wan_interface", "wan"), ("lan_bridge", "lan")):
        device = get_uci(f"network.{network}.device")
        if INTERFACE_NAME.fullmatch(device):
            profile[key] = device

    wan = profile["wan_interface"]
    candidates = [p for p in links if p["bridge"] == profile["lan_bridge"] and p["name"] != wan]
    active = [p["name"] for p in candidates if p["carrier"]]
    ports = [p["name"] for p in candidates]
    # This is a suggestion. LuCI shows all candidates so ambiguous links can be reviewed.
    lan = (active or ports or ["eth1" if wan != "eth1" else "eth0"])[0]
    profile["lan_uplink"] = lan
    profile["monitored_interfaces"] = list(dict.fromkeys([wan, lan, *ports]))[:32]
    return profile


def collector_profile(profile):
    host = re.sub("[^A-Za-z0-9_-]", "-", socket.gethostname())[:63]
    if not host or not host[0].isalnum():
        host = "OpenWrt"
    values = {k: v for k, v in profile.items() if k not in ("enabled", "storage")}
    values.update(target="root@localhost", hostname=host, architecture=platform.machine(),
                  root_device="unused", root_filesystem="ext4")
    return values


def validate(profile):
    if type(profile) is not dict or profile.keys() != DEFAULTS.keys():
        raise ValueError("Configuration has missing or unknown fields.")
    if type(profile["enabled"]) is not bool:
        raise ValueError("Enabled must be a boolean.")
    if profile["storage"] not in ("ram", "disk"):
        raise ValueError("Invalid storage mode.")
    # JavaScript reads 1000, 1000.0 and 1e3 as the same integer.
    for key in ("wan_expected_mbps", "lan_expected_mbps", "min_free_mib"):
        value = profile[key]
        if type(value) is float and value.is_integer():
            profile[key] = int(value)
    validate_config(collector_profile(profile))
    return profile


def read_config():
    if CONFIG.is_symlink():
        raise ValueError("Unexpected configuration symlink.")
    return validate(json.loads(CONFIG.read_bytes()))


def check_device(profile, *, require_storage=True):
    """Check dynamic conditions. A booting worker retries these checks."""
    # Optional counters may disappear independently of the two required links.
    for name in (profile["wan_interface"], profile["lan_uplink"]):
        if not (NETWORK / name).is_dir():
            raise ValueError(f"Interface {name} is missing.")
        if not wired_port(NETWORK / name):
            raise ValueError(f"Interface {name} must be a wired Ethernet port.")
    if get_uci("network.wan.device") != profile["wan_interface"]:
        raise ValueError("WAN must match network.wan.device (direct Ethernet).")
    if not (NETWORK / profile["lan_bridge"] / "brif" / profile["lan_uplink"]).is_dir():
        raise ValueError("LAN uplink must belong to the selected bridge.")
    for command in ("ip", "ping", "nslookup", "ucode", "flock"):
        if not shutil.which(command):
            raise ValueError(f"Missing required command: {command}")

    if require_storage and profile["storage"] == "disk":
        check_storage()


def check_storage():
    """Disk mode requires a supported writable filesystem, even after boot."""
    mounts = [line.split() for line in Path("/proc/mounts").read_text().splitlines()]
    native = any(
        len(row) >= 4 and row[1] == "/" and row[0].startswith("/dev/")
        and row[2] in ("ext4", "f2fs", "btrfs") and "rw" in row[3].split(",")
        for row in mounts
    )
    if not native or os.stat("/root").st_dev != os.stat("/").st_dev:
        raise ValueError("Disk mode needs a writable ext4/f2fs/btrfs block-device root.")
    # Low space suspends history only. Live readings stay in RAM.
    private_dir(DISK)
    private_dir(DISK / "history")


def fingerprint(profile):
    return hashlib.sha256(json.dumps(profile, sort_keys=True).encode()).hexdigest()


def history_path(profile):
    root = DISK if profile["storage"] == "disk" else RUNTIME / "data"
    return root / "history"


def templates(profile):
    persistent = profile["storage"] == "disk"
    return collector_sources(
        collector_profile(profile),
        history_dir=str(history_path(profile)) + "/",
        chart_dir=str(RUNTIME / "charts") + "/",
        history_days=30 if persistent else 2,
        disk_alert=persistent,
    )
