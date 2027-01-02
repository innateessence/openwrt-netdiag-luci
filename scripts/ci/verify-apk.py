"""Verify OpenWrt APKv3 metadata, payload, modes and lifecycle scripts."""
import hashlib
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile

import yaml

ROOT = Path(__file__).resolve().parents[2]
NAME = 'luci-app-netdiag'
EXECUTABLES = {'etc/init.d/netdiag', 'usr/libexec/netdiag-run', 'usr/sbin/netdiagctl'}
DEPENDENCIES = {
    'luci-base', 'luci-mod-status', 'rpcd-mod-file', 'ucode',
    'ucode-mod-fs', 'python3', 'flock', 'jsonfilter', 'ca-bundle',
}
HOOKS = {
    'post-install': 'post-install.sh',
    'post-upgrade': 'post-install.sh',
    'pre-deinstall': 'pre-deinstall.sh',
    'post-deinstall': 'post-deinstall.sh',
}


def expect(condition, message):
    if not condition:
        raise SystemExit(f'Invalid APK: {message}')


def inspect_package(package, apk):
    with package.open('rb') as stream:
        expect(stream.read(4) == b'ADBd', 'expected OpenWrt-compatible APKv3 with deflate')
    subprocess.run([apk, '--allow-untrusted', 'verify', package], check=True)
    dump = subprocess.check_output([apk, '--allow-untrusted', 'adbdump', package], text=True)
    expect(dump.startswith('#%SCHEMA: 676B6370\n'), 'expected APKv3 package schema')
    metadata = yaml.safe_load(dump)
    info = metadata['info']
    version = (ROOT / 'VERSION').read_text().strip()
    expected = {
        'name': NAME,
        'version': f'{version}-r1',
        'arch': 'noarch',
        'license': 'MIT',
        'origin': NAME,
        'description': 'Diagnostic Dashboard for LuCI',
        'url': 'https://github.com/innateessence/openwrt-netdiag-luci',
        'maintainer': 'OpenWrt Diagnostic Dashboard contributors',
    }
    for key, value in expected.items():
        expect(info.get(key) == value, f'{key} must be {value!r}')
    expect(set(info['depends']) == DEPENDENCIES, f'unexpected dependencies: {info["depends"]}')
    expect(info['installed-size'] > 0 and bool(info['hashes']), 'missing size or package digest')

    scripts = metadata['scripts']
    expect(scripts.keys() == HOOKS.keys(), 'unexpected lifecycle hooks')
    for hook, source in HOOKS.items():
        script = (ROOT / 'package' / source).read_text()
        expect(scripts[hook].rstrip() == script.rstrip(), f'{hook} script differs from {source}')
        subprocess.run(['sh', '-n'], input=scripts[hook], text=True, check=True)

    archive_files = {}
    for directory in metadata['paths']:
        path = Path(directory.get('name', ''))
        acl = directory.get('acl', {})
        expect(acl.get('mode', 0o755) == 0o755, f'wrong mode on directory {path}')
        expect(acl.get('user', 'root') == acl.get('group', 'root') == 'root',
               f'{path} must be owned by root:root')
        for entry in directory.get('files', []):
            name = (path / entry['name']).as_posix()
            expect(name not in archive_files, f'duplicate file {name}')
            acl = entry['acl']
            expect(acl['user'] == acl['group'] == 'root', f'{name} must be owned by root:root')
            mode = 0o755 if name in EXECUTABLES else 0o644
            expect(acl['mode'] == mode, f'{name} must have mode {mode:04o}')
            archive_files[name] = mode
    return archive_files


def check_payload(package, apk, archive_files):
    checkouts = {
        entry.relative_to(ROOT / 'package/files').as_posix(): entry
        for entry in (ROOT / 'package/files').rglob('*')
        if entry.is_file() and not {'__pycache__'} & set(entry.parts)
        and entry.suffix not in ('.pyc', '.pyo')
    }
    sources = {
        f'usr/share/netdiag/{entry.relative_to(ROOT).as_posix()}': entry
        for entry in (ROOT / 'netdiag').rglob('*')
        if entry.is_file() and not {'__pycache__'} & set(entry.parts)
        and entry.suffix not in ('.pyc', '.pyo')
    }
    sources.update(checkouts)
    sources['usr/share/netdiag/LICENSE'] = ROOT / 'LICENSE'
    view_base = 'www/luci-static/resources/view/status'
    bookkeeping = f'lib/apk/packages/{NAME}.list'
    generated = {f'{view_base}/netdiag-app.js', f'{view_base}/netdiag-app.css', bookkeeping}
    expected = set(sources) | generated
    required = EXECUTABLES | {
        'lib/upgrade/keep.d/netdiag',
        'usr/share/luci/menu.d/luci-app-netdiag-native.json',
        'usr/share/rpcd/acl.d/luci-app-netdiag-native.json',
        'usr/share/netdiag/netdiag/controller.py',
        'usr/share/netdiag/netdiag/native.py',
        'usr/share/netdiag/netdiag/worker.py',
        'usr/share/netdiag/netdiag/alerts.py',
        'usr/share/netdiag/netdiag/hosts.py',
        'usr/share/netdiag/netdiag/port_series.py',
        'usr/share/netdiag/netdiag/preferences.py',
        'usr/share/netdiag/netdiag/retention.py',
        'usr/share/netdiag/netdiag/resources/collector/compute.uc',
        'usr/share/netdiag/netdiag/resources/charts/rollup.uc',
        f'{view_base}/netdiag-settings.js',
        f'{view_base}/netdiag-settings.css',
    }
    expect(required.issubset(archive_files), f'missing required files: {sorted(required - archive_files.keys())}')
    expect(archive_files.keys() == expected,
           f'payload difference: {sorted(archive_files.keys() ^ expected)}')

    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        subprocess.run([apk, '--allow-untrusted', 'extract', '--destination', root, package],
                       check=True)
        extracted = {entry.relative_to(root).as_posix() for entry in root.rglob('*')
                     if entry.is_file()}
        expect(extracted == expected, f'extracted payload difference: {sorted(extracted ^ expected)}')
        for name in extracted:
            entry = root / name
            attrs = entry.lstat()
            expect(stat.S_ISREG(attrs.st_mode), f'{name} must be a regular file')
            expect(stat.S_IMODE(attrs.st_mode) == archive_files[name], f'wrong extracted mode for {name}')
            expect(attrs.st_uid == attrs.st_gid == 0, f'wrong extracted owner for {name}')
        styles = ROOT / 'netdiag/resources/luci'
        palette = (styles / 'theme.css').read_bytes()
        parts = ('theme', 'dashboard', 'chart-interaction', 'statistics', 'ports', 'insights',
                 'connectivity', 'dashboard-layout', 'usage', 'navigation')
        bundled = b'\n'.join((styles / f'{part}.css').read_bytes() for part in parts)
        expect((root / view_base / 'netdiag-app.css').read_bytes() == bundled,
               'wrong dashboard theme or stylesheet')
        for name, source in sources.items():
            content = source.read_bytes()
            if name == f'{view_base}/netdiag-settings.css':
                content = palette + content
            if name == f'{view_base}/netdiag-settings.js':
                content = content.replace(b'// INSERT TIME DISPLAY', (styles / 'time-display.js').read_bytes())
                content = content.replace(b'// INSERT DISPLAY PREFERENCES', (styles / 'preferences.js').read_bytes())
                digest = hashlib.sha256(palette + source.with_suffix('.css').read_bytes()).hexdigest()[:16]
                content = content.replace(b'@ND_CSS_REVISION@', digest.encode())
            expect((root / name).read_bytes() == content, f'wrong content for {name}')
        for view in ('netdiag-app', 'netdiag-settings'):
            stem = root / view_base / view
            digest = hashlib.sha256(stem.with_suffix('.css').read_bytes()).hexdigest()[:16]
            script = stem.with_suffix('.js').read_text()
            expect(f'?v={digest}' in script and '@ND_' not in script,
                   f'{view} must use the cache key for its packaged CSS')
        for name in generated:
            expect((root / name).stat().st_size > 0, f'{name} must have content')
        paths = (root / bookkeeping).read_text().splitlines()
        expect(paths == sorted('/' + name for name in expected - {bookkeeping}),
               'OpenWrt package file list differs from the packaged files')
        keep = (root / 'lib/upgrade/keep.d/netdiag').read_text().splitlines()
        expect(keep == ['/etc/netdiag/config.json', '/etc/netdiag/display.json',
                        '/etc/netdiag/ntfy.url', '/etc/netdiag/alert-rules.json'],
               'firmware backups must include the profile, display preferences and notification settings')
        for name in ('usr/libexec/netdiag-run', 'usr/sbin/netdiagctl'):
            with (root / name).open('rb') as stream:
                expect(stream.readline() == b'#!/usr/bin/python3\n',
                       f'{name} must use OpenWrt Python 3')


def main():
    package = Path(sys.argv[1]).resolve()
    apk = os.environ.get('APK', 'apk')
    archive_files = inspect_package(package, apk)
    check_payload(package, apk, archive_files)
    print(f'Verified {package.name}: APKv3 metadata, {len(archive_files)} files, permissions and hooks')


if __name__ == '__main__':
    main()
