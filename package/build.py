#!/usr/bin/env python3
"""Stage the native OpenWrt package and generate its shared dashboard."""
import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from netdiag.assets import dashboard_source, dashboard_styles, settings_source, settings_styles

VERSION = (ROOT / 'VERSION').read_text().strip()
NAME = 'luci-app-netdiag'
URL = 'https://github.com/innateessence/openwrt-netdiag-luci'
EXECUTABLES = {'etc/init.d/netdiag', 'usr/libexec/netdiag-run', 'usr/sbin/netdiagctl'}


def native_view():
    """Build the native view from the shared JavaScript source."""
    return dashboard_source(native=True)


def stage(dest):
    ignore = shutil.ignore_patterns('__pycache__', '*.pyc', '*.pyo')
    shutil.copytree(ROOT / 'package/files', dest, ignore=ignore)
    (dest / 'usr/share/netdiag').mkdir(parents=True, exist_ok=True)
    shutil.copytree(ROOT / 'netdiag', dest / 'usr/share/netdiag/netdiag', ignore=ignore)
    shutil.copyfile(ROOT / 'LICENSE', dest / 'usr/share/netdiag/LICENSE')
    view_dir = dest / 'www/luci-static/resources/view/status'
    (view_dir / 'netdiag-app.js').write_text(native_view(), encoding='utf-8')
    (view_dir / 'netdiag-app.css').write_text(dashboard_styles(), encoding='utf-8')
    settings = ROOT / 'package/files/www/luci-static/resources/view/status'
    (view_dir / 'netdiag-settings.js').write_text(settings_source(settings), encoding='utf-8')
    (view_dir / 'netdiag-settings.css').write_text(settings_styles(settings), encoding='utf-8')

    # OpenWrt package bookkeeping. The first install creates the mutable profile.
    package_lists = dest / 'lib/apk/packages'
    package_lists.mkdir(parents=True)
    paths = sorted('/' + entry.relative_to(dest).as_posix()
                   for entry in dest.rglob('*') if entry.is_file())
    (package_lists / f'{NAME}.list').write_text('\n'.join(paths) + '\n', encoding='utf-8')
    for entry in dest.rglob('*'):
        executable = entry.relative_to(dest).as_posix() in EXECUTABLES
        entry.chmod(0o755 if entry.is_dir() or executable else 0o644)
    dest.chmod(0o755)
    print(f'Staged {len(paths)} files in {dest}', flush=True)


def build(stage_dir, output_dir):
    apk = os.environ.get('APK', 'apk')
    filename = output_dir / f'{NAME}-{VERSION}-r1.apk'
    metadata = {
        'name': NAME,
        'version': f'{VERSION}-r1',
        'arch': 'noarch',
        'license': 'MIT',
        'description': 'Diagnostic Dashboard for LuCI',
        'origin': NAME,
        'url': URL,
        'maintainer': 'OpenWrt Diagnostic Dashboard contributors',
        'depends': 'luci-base luci-mod-status rpcd-mod-file ucode ucode-mod-fs python3 flock jsonfilter ca-bundle',
    }
    hooks = {
        'post-install': 'post-install.sh',
        'post-upgrade': 'post-install.sh',
        'pre-deinstall': 'pre-deinstall.sh',
        'post-deinstall': 'post-deinstall.sh',
    }
    command = [apk, 'mkpkg', '--compression', 'deflate', '--files', str(stage_dir)]
    for key, value in metadata.items():
        command.extend(['--info', f'{key}:{value}'])
    for hook, source in hooks.items():
        command.extend(['--script', f'{hook}:{ROOT / "package" / source}'])
    output_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.netdiag-', dir=output_dir) as temporary:
        pending = Path(temporary) / filename.name
        subprocess.run([*command, '--output', str(pending)], check=True,
                       env={**os.environ, 'SOURCE_DATE_EPOCH': '0'})
        subprocess.run([apk, '--allow-untrusted', 'adbdump', str(pending)], check=True)
        pending.replace(filename)
    print(filename)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--stage-only', action='store_true',
                        help='keep and print the staged files without building an APK')
    parser.add_argument('--build-dir', default='build/native',
                        help='directory for isolated staging')
    parser.add_argument('--output', default='dist')
    args = parser.parse_args()
    if not re.fullmatch(r'\d+\.\d+\.\d+', VERSION):
        parser.error('Invalid VERSION')

    build_dir = Path(args.build_dir).resolve()
    build_dir.parent.mkdir(parents=True, exist_ok=True)
    if args.stage_only and not build_dir.exists():
        stage(build_dir)
    else:
        build_dir.mkdir(exist_ok=True)
        if args.stage_only:
            stage(Path(tempfile.mkdtemp(prefix='stage-', dir=build_dir)) / 'package')
        else:
            with tempfile.TemporaryDirectory(prefix='stage-', dir=build_dir) as temporary:
                stage_dir = Path(temporary) / 'package'
                stage(stage_dir)
                build(stage_dir, Path(args.output).resolve())


if __name__ == '__main__':
    main()
