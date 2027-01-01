"""Legacy SSH installer: validate a profile, bundle resources, and run preflight."""

import argparse
import hashlib
import io
import shlex
import subprocess
import sys
import tarfile

from .assets import RESOURCES, collector_sources, legacy_assets, read_resource
from .config import load_config, renderer

MODES = ("check", "install", "remove")


def bundle_files(config):
    """Build a flat archive manifest with distinct shell, ucode, JS, CSS and JSON files."""
    render = renderer(config)
    files = collector_sources(config)
    # Preview runs under /tmp. Its seed sample must not be subject to
    # the persistent root's minimum-free-space requirement.
    files["preview-compute.uc"] = collector_sources(config, disk_alert=False)["compute.uc"]
    for source in sorted((RESOURCES / "installer").iterdir()):
        if source.suffix in (".sh", ".uc") and source.name != "bootstrap.sh":
            files[source.name] = render(source.read_text(encoding="utf-8"))

    manifest = []
    for name, target, permissions, text in legacy_assets(config):
        files[name] = text
        manifest.append(f"{name} {target} {permissions}")
    files["list"] = "\n".join(manifest) + "\n"

    checksums = []
    for name, text in files.items():
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        checksums.append(f"{digest}  {name}")
    files["checksums.sha256"] = "\n".join(checksums) + "\n"
    return files


def bundle(config):
    """Prepare a tar stream; no generated multilingual shell script is used."""
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as archive:
        for name, text in sorted(bundle_files(config).items()):
            data = text.encode("utf-8")
            member = tarfile.TarInfo(name)
            member.size = len(data)
            member.mode = 0o700 if name.endswith(".sh") else 0o600
            archive.addfile(member, io.BytesIO(data))
    return stream.getvalue()


def remote_command(mode):
    if mode not in MODES:
        raise ValueError(f"Unknown installer mode: {mode}")
    return shlex.join(["sh", "-c", read_resource("installer/bootstrap.sh"), "--", mode])


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    for mode in MODES:
        modes.add_argument(f"--{mode}", action="store_true")
    parser.add_argument("--config", required=True, help="JSON router profile (copy config.example.json)")
    args = parser.parse_args(argv)
    try:
        config = load_config(args.config)
    except (OSError, ValueError) as exc:
        parser.error(str(exc))

    mode = "install" if args.install else "remove" if args.remove else "check"
    target = config["target"]
    print(f"OpenWrt Diagnostic Dashboard | {target} | {mode}", flush=True)
    if mode == "install":
        print("Install or reuse the collector and read-only LuCI dashboard.", flush=True)
    elif mode == "remove":
        print("Remove the dashboard and chart job, leaving the collector and history.", flush=True)
    try:
        result = subprocess.run(
            ["ssh", "-T", "-o", "ConnectTimeout=10", target, remote_command(mode)],
            input=bundle(config),
            timeout=210,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        parser.exit(1, f"SSH interrupted. Verify the installation before retrying. {exc}\n")
    if result.returncode:
        parser.exit(1, f"STOP: SSH or setup exited with code {result.returncode}. Review the output above.\n")
    if mode == "install":
        host = target.split("@", 1)[1]
        print(f"Open Status > Diagnostic Dashboard\nhttps://{host}/cgi-bin/luci/admin/status/netdiag")
