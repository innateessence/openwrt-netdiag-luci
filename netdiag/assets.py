"""Shared filesystem resources for the native APK and legacy SSH installer."""

import json
from pathlib import Path

from .config import renderer, substitute

RESOURCES = Path(__file__).resolve().parent / "resources"
LEGACY_DASHBOARD = {
    "STATUS_FILE": "/root/netdiag/status.json",
    "CHART_DIR": "/tmp/netdiag-luci/",
    "DASHBOARD_CONFIG": "/root/netdiag/dashboard.json",
    "SETTINGS_ROUTE": "admin/status/netdiag",
    "STYLESHEET": "netdiag.css",
}
NATIVE_DASHBOARD = {
    "STATUS_FILE": "/tmp/netdiag-app/status.json",
    "CHART_DIR": "/tmp/netdiag-app/charts/",
    "DASHBOARD_CONFIG": "/etc/netdiag/config.json",
    "SETTINGS_ROUTE": "admin/status/netdiag-settings",
    "STYLESHEET": "netdiag-app.css",
}


def read_resource(relative_path):
    return (RESOURCES / relative_path).read_text(encoding="utf-8")


def dashboard_source(*, native=False):
    paths = NATIVE_DASHBOARD if native else LEGACY_DASHBOARD
    return substitute(read_resource("luci/dashboard.js"), paths)


def dashboard_styles():
    return read_resource("luci/dashboard.css")


def dashboard_profile(config):
    """Expose only the dashboard settings, not the SSH destination or root device."""
    fields = (
        "hostname", "wan_interface", "lan_uplink", "monitored_interfaces",
        "wan_expected_mbps", "lan_expected_mbps", "access_point_ipv4",
        "speedtest_enabled",
    )
    return json.dumps(
        {"enabled": True, **{key: config[key] for key in fields}}, indent=2
    ) + "\n"


def legacy_assets(config):
    """Return (filename, target, permissions, text) entries for managed assets."""
    render = renderer(config)
    assets = []
    for item in json.loads(read_resource("installer/manifest.json")):
        name = item["name"]
        if name == "dashboard.json":
            text = dashboard_profile(config)
        elif name == "dashboard.js":
            text = dashboard_source()
        else:
            text = render(read_resource(item["source"]))
        assets.append((name, item["target"], item["mode"], text))
    return assets


def collector_sources(config, *, history_dir="/root/netdiag/history/",
                      chart_dir="/tmp/netdiag-luci/", history_days=30,
                      disk_alert=True):
    """Render each language-specific collector source independently."""
    render = renderer(config, history_dir=history_dir, chart_dir=chart_dir,
                      history_days=history_days, disk_alert=disk_alert)
    return {
        "collect.sh": render(read_resource("collector/collect.sh")),
        "compute.uc": render(read_resource("collector/compute.uc")),
        "rollup.uc": render(read_resource("charts/rollup.uc")),
    }
