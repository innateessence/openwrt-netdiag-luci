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
from .hosts import port_hostnames
from .config import INTERFACE_NAME, PROFILE_KEYS, validate_config

CONFIG = Path("/etc/netdiag/config.json")
RUNTIME = Path("/tmp/netdiag-app")
DISK = Path("/root/netdiag-app")
NETWORK = Path("/sys/class/net")
DISK_RESERVE_MIB = 16
V04_DEFAULTS = {
    "access_point_ipv6": None,
    "wan_download_mbps": 0,
    "wan_upload_mbps": 0,
}
V03_DEFAULTS = {
    "traffic_auto_base": "bits",
    "ping_interval": 1,
    "dns_interval": 10,
    "rolling_minutes": 5,
    "metric_days": {},
}
INTERVAL_CHOICES = {
    "ping_interval": (1, 2, 5, 12),
    "dns_interval": (5, 10, 30, 60),
    "rolling_minutes": (1, 5, 10, 15, 30, 60, 360, 720, 1440, 4320, 10080, 43200),
}
METRICS = {"latency", "jitter", "loss", "dns"}
DEFAULTS = {
    "enabled": False,
    "wan_interface": "eth0",
    "lan_bridge": "br-lan",
    "lan_uplink": "",
    "monitored_interfaces": ["eth0"],
    "wan_expected_mbps": 0,
    "lan_expected_mbps": 0,
    "access_point_ipv4": None,
    "speedtest_enabled": False,
    "nvme_controller": "",
    "storage": "ram",
    "retention_bytes": 8 * 1024 * 1024,
    "retention_count": 2,
    "retention_unit": "days",
    "port_names": {},
    **V03_DEFAULTS,
    **V04_DEFAULTS,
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


def interfaces(*, resolve=True):
    """Show all counters, keeping wired uplink candidates distinct from virtual links."""
    names = sorted(p for p in NETWORK.iterdir() if INTERFACE_NAME.fullmatch(p.name))
    members = {}
    for bridge in names:
        try:
            for member in (bridge / "brif").iterdir():
                members[member.name] = bridge.name
        except OSError:
            continue

    hosts = port_hostnames(NETWORK, [p.name for p in names]) if resolve else {}
    result = []
    for port in names:
        carrier = {"1": True, "0": False}.get(_reading(port / "carrier"))
        speed = _reading(port / "speed")
        result.append({
            "name": port.name,
            "wired": port.name != "lo" and wired_port(port),
            "hostnames": hosts.get(port.name, []),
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
    # Clients, switches and APs can all have carrier. Do not guess the role.
    profile["lan_uplink"] = ""
    profile["monitored_interfaces"] = list(dict.fromkeys([wan, *(p["name"] for p in links)]))[:128]
    profile["port_names"] = {}
    profile["metric_days"] = {}
    return profile


NON_MEASUREMENT_FIELDS = {"retention_bytes", "retention_count", "retention_unit", "port_names",
                          *V03_DEFAULTS, *V04_DEFAULTS}
V03_FIELDS = DEFAULTS.keys() - V04_DEFAULTS.keys()
V02_FIELDS = V03_FIELDS - V03_DEFAULTS.keys()
OLD_FIELDS = (DEFAULTS.keys() - NON_MEASUREMENT_FIELDS) | {"min_free_mib"}
LEGACY_DEFAULT_FREE_MIB = 4096


def legacy_id(profile, floor):
    legacy = {k: v for k, v in profile.items() if k in OLD_FIELDS}
    legacy["min_free_mib"] = int(floor)
    return fingerprint(legacy)


def migration_path(profile):
    # Disk checkpoints survive a reboot, so their profile mapping must too.
    directory = CONFIG.parent if profile["storage"] == "disk" else RUNTIME
    return directory / "migration.json"


def read_migration(path, identity):
    """Only accept an exact alias for the active measurement profile."""
    try:
        if path.is_symlink() or not path.is_file():
            return None
        marker = json.loads(path.read_bytes())
    except (OSError, ValueError, RecursionError):
        return None
    if isinstance(marker, dict) and marker.get("new") == identity:
        old = marker.get("old")
        if isinstance(old, str) and re.fullmatch("[0-9a-f]{64}", old):
            return old
    return None


def preserve_migration(profile):
    """Keep a v0.2.0 RAM marker through a reboot before the next disk write."""
    if profile["storage"] != "disk":
        return
    identity = measurement_id(dict(profile, enabled=True))
    old = read_migration(RUNTIME / "migration.json", identity)
    path = migration_path(profile)
    if old and read_migration(path, identity) is None:
        atomic(path, json.dumps({"old": old, "new": identity}))


def upgrade_v01(profile):
    """Save the old checkpoint identity before replacing the free-space setting."""
    floor = profile.pop("min_free_mib")
    if type(floor) not in (int, float) or not 512 <= floor <= 1048576 or int(floor) != floor:
        raise ValueError("Invalid disk free-space setting.")
    disk = profile["storage"] == "disk"
    profile.update(retention_bytes=None if disk else DEFAULTS["retention_bytes"],
                   retention_count=30 if disk else 2, retention_unit="days", port_names={})
    validate(profile)
    # Only enabled collectors write checkpoints. A profile can be disabled
    # during installation and re-enabled after a reboot.
    running = dict(profile, enabled=True)
    atomic(migration_path(profile), json.dumps({
        "old": legacy_id(running, floor), "new": measurement_id(running),
    }))


def initialize_profile():
    """Migrate only exact, recognized profile versions."""
    if not CONFIG.exists():
        profile = suggested(interfaces(resolve=False))
    else:
        try:
            profile = json.loads(CONFIG.read_bytes())
            if not isinstance(profile, dict):
                return
            legacy = profile.keys() == OLD_FIELDS
            if not legacy and profile.keys() not in (V02_FIELDS, V03_FIELDS):
                preserve_migration(validate(profile))
                return
            if legacy or profile.keys() == V02_FIELDS:
                profile.update(V03_DEFAULTS)
            profile.update(V04_DEFAULTS)
            if legacy:
                upgrade_v01(profile)
            else:
                # The new options leave v0.2.x checkpoint identities intact.
                preserve_migration(validate(profile))
        except (ValueError, RecursionError):
            # Preserve invalid bytes for explicit repair from the settings tab.
            return
    atomic(CONFIG, json.dumps(profile, indent=2) + "\n")


def collector_profile(profile):
    host = re.sub("[^A-Za-z0-9_-]", "-", socket.gethostname())[:63]
    if not host or not host[0].isalnum():
        host = "OpenWrt"
    values = {k: v for k, v in profile.items() if k in PROFILE_KEYS}
    values["access_point_ipv6"] = profile["access_point_ipv6"]
    values["min_free_mib"] = DISK_RESERVE_MIB
    values.update(target="root@localhost", hostname=host, architecture=platform.machine(),
                  root_device="unused", root_filesystem="ext4")
    return values


def normalize_integer(value):
    """JavaScript reads 1000, 1000.0 and 1e3 as the same integer."""
    return int(value) if type(value) is float and value.is_integer() else value


def validate(profile):
    if type(profile) is not dict or profile.keys() != DEFAULTS.keys():
        raise ValueError("Configuration has missing or unknown fields.")
    if type(profile["enabled"]) is not bool:
        raise ValueError("Enabled must be a boolean.")
    if profile["storage"] not in ("ram", "disk"):
        raise ValueError("Invalid storage mode.")
    if profile["traffic_auto_base"] not in ("bits", "bytes"):
        raise ValueError("Choose bits or bytes for automatic traffic units.")
    for key in ("wan_expected_mbps", "lan_expected_mbps", "retention_bytes", "retention_count", *INTERVAL_CHOICES):
        profile[key] = normalize_integer(profile[key])
    for key in ("wan_download_mbps", "wan_upload_mbps"):
        value = profile[key] = normalize_integer(profile[key])
        if type(value) is not int or not 0 <= value <= 400000:
            raise ValueError(f"Invalid {key}. Enter a whole number between 0 and 400000.")
    for key, choices in INTERVAL_CHOICES.items():
        value = profile[key]
        if type(value) is not int or value not in choices:
            raise ValueError(f"Invalid {key}. Choose one of {choices}.")
    days = profile["metric_days"]
    if not isinstance(days, dict) or not days.keys() <= METRICS:
        raise ValueError("History overrides can only set latency, jitter, loss and DNS.")
    profile["metric_days"] = {name: normalize_integer(value) for name, value in days.items()}
    for name, value in profile["metric_days"].items():
        if type(value) is not int or not 1 <= value <= 365000:
            raise ValueError(f"Set {name} history to 1–365000 whole days or leave it blank.")
    for key, maximum in (("retention_bytes", 2**53 - 1), ("retention_count", 365000)):
        value = profile[key]
        if value is not None and (type(value) is not int or not 1 <= value <= maximum):
            raise ValueError(f"Invalid {key}. Use a positive whole number or leave it blank.")
    if profile["retention_unit"] not in ("days", "months", "years"):
        raise ValueError("Choose days, months or years.")
    labels = profile["port_names"]
    if not isinstance(labels, dict) or len(labels) > 128:
        raise ValueError("Expected a map of up to 128 port names.")
    for port, label in labels.items():
        if (not isinstance(port, str) or not INTERFACE_NAME.fullmatch(port)
                or not isinstance(label, str) or not 1 <= len(label) <= 64
                or label != label.strip() or re.search(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]", label)):
            raise ValueError("Each port name must contain 1–64 printable characters.")
    validate_config(collector_profile(profile), native=True)
    return profile


def read_config():
    if CONFIG.is_symlink():
        raise ValueError("Unexpected configuration symlink.")
    return validate(json.loads(CONFIG.read_bytes()))


def check_device(profile, *, require_storage=True):
    """Check dynamic conditions. A booting worker retries these checks."""
    # Missing optional interfaces must not interrupt WAN monitoring.
    for name in (profile["wan_interface"], profile["lan_uplink"]):
        if not name:
            continue
        if not (NETWORK / name).is_dir():
            raise ValueError(f"Interface {name} is missing.")
        if not wired_port(NETWORK / name):
            raise ValueError(f"Interface {name} must be a wired Ethernet port.")
    if get_uci("network.wan.device") != profile["wan_interface"]:
        raise ValueError("WAN must match network.wan.device (direct Ethernet).")
    bridge = NETWORK / profile["lan_bridge"]
    if (profile["access_point_ipv4"] or profile["access_point_ipv6"]) and not bridge.is_dir():
        raise ValueError("Choose an existing LAN bridge for access point probes.")
    if profile["lan_uplink"] and not (bridge / "brif" / profile["lan_uplink"]).is_dir():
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


def measurement_id(profile):
    """Changing display, sampling or retention options keeps active incidents."""
    fields = {k: v for k, v in profile.items() if k not in NON_MEASUREMENT_FIELDS}
    if profile.get("access_point_ipv6"):
        fields["access_point_ipv6"] = profile["access_point_ipv6"]
    return fingerprint(fields)


def history_path(profile):
    root = DISK if profile["storage"] == "disk" else RUNTIME / "data"
    return root / "history"


def templates(profile):
    persistent = profile["storage"] == "disk"
    return collector_sources(
        collector_profile(profile),
        history_dir=str(history_path(profile)) + "/",
        chart_dir=str(RUNTIME / "charts") + "/",
        native=True,
        disk_alert=persistent,
    )
