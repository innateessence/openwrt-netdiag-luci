# OpenWrt Network Diagnostics for LuCI

A self-hosted diagnostic dashboard under **Status → Network Diagnostics** in LuCI. The native OpenWrt APK includes a LuCI configuration page and a supervised collector; no SSH is required to configure or operate the installed app. A separate workstation-based installer remains available for legacy deployments.

- Per-minute WAN/LAN link status, utilization, Ethernet errors, CRC errors, drops, and carrier changes.
- IPv4/IPv6 reachability, packet loss, latency, jitter, local DNS timing, and optional LAN access-point probes.
- CPU, temperature (where exposed by the kernel), RAM, root storage, and conntrack utilization.
- Debounced incident detection and recovery history; day/week/month charts refreshed every two minutes.
- Up to 30 UTC dates of local JSONL history, with bounded-size chart summaries in RAM.
- Optional integration with an existing compatible speed-test collector (not installed by this project).

## Screenshots (dark mode)

The screenshots show the actual application views with simulated data.

![Network Diagnostics dashboard in dark mode](docs/screenshots/dashboard-dark.png)

![Network Diagnostics settings in dark mode](docs/screenshots/settings-dark.png)

## Quick start — native APK (recommended)

1. Download the `luci-app-netdiag-*.apk` and `SHA256SUMS` from [GitHub Releases](https://github.com/innateessence/openwrt-netdiag-luci/releases). The package is architecture-independent (`noarch`), but its dependencies must be available for your OpenWrt 25.12 device.
2. In LuCI, open **System → Software**, update package lists, and try **Upload Package…**. Verify the downloaded package checksum first. Some stock OpenWrt 25.12 builds reject third-party unsigned APK uploads ([upstream issue](https://github.com/openwrt/luci/issues/8482)); if so, install the verified local file once using `apk add --allow-untrusted /tmp/upload.apk` from a trusted administrative session. Do not disable signature verification globally. The first release is a prerelease and has not been tested on physical hardware.
3. Refresh LuCI or sign in again. Open **Status → Network Diagnostics Settings**. Review the detected WAN and LAN interfaces, expected speeds, and history location. Enable monitoring and click **Save & Apply**.
4. Visit **Status → Network Diagnostics**. The first sample should appear within a minute. The collector runs under procd and starts automatically on reboot when enabled.

The native package initializes a private `/etc/netdiag/config.json` (editable through the web UI). It defaults to disabled monitoring and RAM history (up to two UTC dates). For persistent 30-date history, select disk mode only on a sufficiently large writable native block-device root. The collector writes JSONL history to `/root/netdiag-app` in disk mode and to RAM otherwise. Removing the package stops the service and retains saved configuration and disk history. The native package uses Python 3 for its local profile-validation/templating controller and shell/ucode for collection. It does not require a separate computer or SSH after installation.

The native package and legacy SSH installer use separate paths: remove the legacy dashboard and stop its collection before enabling native collection to avoid duplicate probes and duplicate Status entries. Existing legacy history is not automatically migrated.

## Building an APK locally

GitHub Actions runs two independent CI checks, **Tests** and **Build APK**, on pull requests and relevant pushes. Both must succeed before a versioned release is published on main. The build inspects the APKv3 metadata and verifies a SHA-256 checksum. A release is not overwritten; increment `VERSION` for a new release. On a Linux build host with Python 3 and apk-tools v3 including `mkpkg`:

```sh
python3 -m unittest discover -s tests -v
python3 package/build.py
```

## Legacy workstation installer

The instructions below apply only to the optional SSH installer, not the native package.

## Requirements and limitations

- Targeted at OpenWrt 25.12 with standard LuCI status module, rpcd file plugin, ucode (including fs), working root SSH access, and running/enabled cron.
- Designed for a router with a sufficiently large writable **block-device root filesystem** (originally x86-64/ext4 on an SSD). Do not install on a small internal flash/overlay squashfs device: the minute-by-minute persistent samples may cause wear. Custom hardware, filesystems, and configurations need validation with the preflight. The installer deliberately rejects unexpected mounts.
- WAN must be a physical Ethernet interface configured directly as the UCI WAN device; LAN uplink must be a member of the selected LAN bridge. PPPoE/tunnel, VLAN/switch-only, wireless WAN, and other layouts are not yet supported as separate route/probe interfaces.
- Workstation: Python 3.9+ and OpenSSH. Router: BusyBox shell and tar, ip, nslookup, ping, ucode, flock, crontab, mktemp, grep, tail, cmp, sha256sum, ubus, and standard LuCI components.
- No real router has been tested with this generalized version yet. Run the preflight first; report hardware-specific failures through GitHub issues without posting private network data.

## Configure

Clone or download the repository and run from the workstation:

```sh
cp config.example.json config.json
```

Check your router's actual settings via its trusted SSH connection. These commands are read-only:

```sh
hostname
uname -m
uci -q get network.wan.device
ip link show
ls /sys/class/net/br-lan/brif/
cat /proc/self/mountinfo
df -h /root
```

Edit `config.json` (gitignored). The example assumes an illustrative two-port x86-64 Ethernet router and root on `sda2`, not a universal default.

| Setting | Meaning |
| --- | --- |
| `target` | Root SSH destination, e.g. `root@192.168.1.1` or `root@router.example`. SSH keys/known hosts stay with your normal SSH client. |
| `hostname`, `architecture` | Expected output of `hostname` and `uname -m`. |
| `root_device`, `root_filesystem` | Expected root block device basename and filesystem; e.g. `nvme0n1p2`, `ext4`. |
| `wan_interface`, `lan_bridge`, `lan_uplink` | WAN Ethernet interface, LAN bridge, and a physical LAN uplink. |
| `monitored_interfaces` | Unique list of physical interfaces, including both WAN and LAN uplink. |
| `wan_expected_mbps`, `lan_expected_mbps` | Expected negotiated full-duplex rates in Mbps; use 0 to ignore the expected rate. |
| `access_point_ipv4` | Optional reachable LAN AP address or `null` to disable AP probing. |
| `min_free_mib` | Minimum free root space before install (at least 512 MiB; example 4096 MiB). |
| `nvme_controller` | NVMe controller such as `nvme0`; empty string accepts an available NVMe sensor. |
| `speedtest_enabled` | Leave false unless using a compatible external speed-test collector. It looks for `/root/website/speedtest-results.csv`, `/tmp/speedtest-cgi.log` and `/tmp/speedtest.lock`; it does not start speed tests. |

## Install / remove

First verify your target and run the preview. It checks the router, assets, report schema, and all three chart rollups with temporary files. It makes network probes but does not install persistent files or change cron.

```sh
python3 openwrt-netdiag-luci.py --config config.json --check
python3 openwrt-netdiag-luci.py --config config.json --install
```

Sign in to LuCI again if necessary, then open **Status → Network Diagnostics**. Install verifies asset hashes and refuses to overwrite conflicting files. It reloads rpcd and modifies the root crontab; it attempts rollback on interrupted installation. It does not change WAN/LAN configuration or firewall rules. 

To remove just the dashboard and chart cron job, using the original profile:

```sh
python3 openwrt-netdiag-luci.py --config config.json --remove
```

The collector, its per-minute job, and history remain in `/root/netdiag`. To stop collection, review the root crontab and remove only the marked `# openwrt-netdiag` entry. Back up history before a firmware upgrade. This installer does not automatically migrate a legacy collector or change its profile; it fails closed instead. A fresh configurable installation requires an unused `/root/netdiag` and no conflicting LuCI assets. Existing deployments should use their original installer for removal and back up their original monitoring directory before migration. Do not re-run install with a changed profile over an existing installation.

## Privacy and safety

The router initiates periodic small pings to Cloudflare and Google, sends local resolver queries for example.com and openwrt.org, and may try an HTTPS fallback to example.com if both IPv4 probes fail. Optional AP probes stay on the LAN. No traffic payloads, raw DNS responses or client identities are retained; diagnostic history contains timestamps, aggregated counters, and host/interface labels. History is stored locally and the authenticated LuCI status view receives read-only access to the report and chart summaries. Do not expose LuCI directly to the internet. Keep SSH host-key verification enabled.

## Source layout

The entry point is a small Python CLI. Python validates profile data and transmits an archive of independently checksummed files over SSH; no shell, ucode, CSS or JavaScript is embedded in Python.

| Path | Responsibility |
| --- | --- |
| `openwrt-netdiag-luci.py` | Legacy installer CLI |
| `netdiag/config.py` | Profile validation and template data |
| `netdiag/installer.py` | Tar archive transport and CLI logic |
| `netdiag/assets.py` | Shared resource loader |
| `netdiag/resources/collector/` | Separate shell sampler and ucode report computation |
| `netdiag/resources/charts/` | ucode chart processing and shell refresh wrapper |
| `netdiag/resources/luci/` | JavaScript dashboard, CSS and JSON menu/ACL |
| `netdiag/resources/installer/` | Standalone shell steps, ucode validation and JSON manifest |
| `package/` | Native APK staging, LuCI settings and procd service |
| `scripts/preview/` | Separate HTML, CSS and JavaScript offline preview harness |
| `tests/` | Python tests and source syntax checks |

The native package uses the same collector and dashboard sources. The legacy installer still refuses to overwrite existing differing assets: if upgrading a legacy deployment from v0.1.0 or earlier, remove the old dashboard with that exact older installer/profile before installing this version. The legacy collector and history are kept. Upgrade the native APK normally.

## Development

Run local tests without connecting to a router:

```sh
python3 -m unittest discover -s tests -v
```

The tests validate profile rejection, archive checksums, standalone shell syntax, template substitutions, and (if Node is installed) LuCI JavaScript syntax. They do not replace a real-device installation test.

## License

MIT.
