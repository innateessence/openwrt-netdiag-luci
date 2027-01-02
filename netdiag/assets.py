"""Shared filesystem resources for the native APK and legacy SSH installer."""

import hashlib
import json
from pathlib import Path

from .config import renderer, substitute

RESOURCES = Path(__file__).resolve().parent / "resources"
LEGACY_DASHBOARD = {
    "STATUS_FILE": "/root/netdiag/status.json",
    "CHART_DIR": "/tmp/netdiag-luci/",
    "DASHBOARD_CONFIG": "/root/netdiag/dashboard.json",
    "STYLESHEET": "netdiag.css",
}
NATIVE_DASHBOARD = {
    "STATUS_FILE": "/tmp/netdiag-app/status.json",
    "CHART_DIR": "/tmp/netdiag-app/charts/",
    "DASHBOARD_CONFIG": "/etc/netdiag/config.json",
    "STYLESHEET": "netdiag-app.css",
}


def read_resource(relative_path):
    return (RESOURCES / relative_path).read_text(encoding="utf-8")


def dashboard_source(*, native=False):
    paths = NATIVE_DASHBOARD if native else LEGACY_DASHBOARD
    script = read_resource("luci/dashboard.js")
    # LuCI loads a single view. Keep its data source and control modules independently editable.
    script = script.replace("// INSERT TRAFFIC FEED", read_resource("luci/traffic.js"))
    script = script.replace("// INSERT DISPLAY PREFERENCES", read_resource("luci/preferences.js"))
    script = script.replace("// INSERT PORT SERIES", read_resource("luci/port-series.js"))
    script = script.replace("// INSERT PERFORMANCE CONTROLS", read_resource("luci/inspector.js"))
    script = script.replace("// INSERT PERFORMANCE FEED", read_resource("luci/performance.js"))
    script = script.replace("// INSERT PORT TABLE", read_resource("luci/ports.js"))
    script = script.replace("// INSERT CHART INTERACTION", read_resource("luci/chart-interaction.js"))
    script = script.replace("// INSERT STATISTICS", read_resource("luci/statistics.js"))
    script = script.replace("// INSERT RELIABILITY", read_resource("luci/insights.js"))
    script = script.replace("// INSERT CONNECTIVITY", read_resource("luci/connectivity.js"))
    script = script.replace("// INSERT DASHBOARD LAYOUT", read_resource("luci/dashboard-layout.js"))
    script = script.replace("// INSERT TIME DISPLAY", read_resource("luci/time-display.js"))
    script = script.replace("// INSERT USAGE", read_resource("luci/usage.js"))
    return view_source(script, dashboard_styles(), **paths)


def view_source(script, stylesheet, **paths):
    """LuCI versions JS modules, but links created by those modules need their own cache key."""
    revision = hashlib.sha256(stylesheet.encode("utf-8")).hexdigest()[:16]
    return substitute(script, {**paths, "CSS_REVISION": revision})


def settings_styles(directory):
    """Inline the shared palette so LuCI needs just one stylesheet per page."""
    return read_resource("luci/theme.css") + (directory / "netdiag-settings.css").read_text(encoding="utf-8")


def settings_source(directory):
    return view_source(
        (directory / "netdiag-settings.js").read_text(encoding="utf-8").replace(
            "// INSERT TIME DISPLAY", read_resource("luci/time-display.js")
        ).replace("// INSERT DISPLAY PREFERENCES", read_resource("luci/preferences.js")),
        settings_styles(directory),
    )


def dashboard_styles():
    parts = ("theme", "dashboard", "chart-interaction", "statistics", "ports", "insights",
             "connectivity", "dashboard-layout", "usage", "navigation")
    return "\n".join(read_resource(f"luci/{part}.css") for part in parts)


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
        elif name == "dashboard.css":
            text = dashboard_styles()
        else:
            text = render(read_resource(item["source"]))
        assets.append((name, item["target"], item["mode"], text))
    return assets


def collector_sources(config, *, history_dir="/root/netdiag/history/",
                      chart_dir="/tmp/netdiag-luci/", history_days=30,
                      disk_alert=True, native=False):
    """Render each language-specific collector source independently."""
    render = renderer(config, history_dir=history_dir, chart_dir=chart_dir,
                      history_days=history_days, disk_alert=disk_alert, native=native)
    return {
        "collect.sh": render(read_resource("collector/collect.sh")),
        "lookup.uc": read_resource("collector/lookup.uc"),
        "compute.uc": render(read_resource("collector/compute.uc")),
        "rollup.uc": render(read_resource("charts/rollup.uc")),
    }
