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

## Install through LuCI

Use the [signed GitHub release](https://github.com/innateessence/openwrt-netdiag-luci/releases) on OpenWrt 25.12 with LuCI and APK. The package is architecture-independent. Allow room for Python 3 and the other dependencies from your OpenWrt feeds. Use a directly connected Ethernet WAN and a bridged LAN. The project has not yet been tested on a physical router.

1. Download the APK, its matching `netdiag-<version>.pem` **public** key and `SHA256SUMS`. Choose the release assets. The build artifact in GitHub Actions is unsigned.
2. Verify both files on a trusted computer. Check the public key fingerprint against an independently trusted copy before granting package trust. The release notes give the SHA-256 fingerprint of the DER-encoded public key. Checksums downloaded from the same location alone do not authenticate a publisher.
3. In **System → Software**, update the package lists. If the key is not already trusted, install `luci-app-filemanager` from the official feeds and refresh LuCI. As an administrator, open **System → File Manager**, browse to `/etc/apk/keys/` and upload the verified PEM using its unique filename. Never overwrite OpenWrt's keys. Skip this step if your router already trusts this key.
4. Return to **System → Software → Upload Package** and select the matching APK. Confirm its checksum and install. Refresh LuCI or sign in again. If you imported a one-time key, remove just that PEM after installation. Remove File Manager too if you no longer need it. It grants broad file access to authorized users.
5. Go to **Status → Network Diagnostics Settings**. Confirm WAN, LAN bridge, the actual LAN uplink and monitored ports. The form shows bridge members and carrier readings. Choose **Enable monitoring → Save & Apply**. A registered worker may still be waiting for network readiness. Check for a fresh sample under **Status → Network Diagnostics**.

To check the v0.1.2 files on a computer with OpenSSL, run these commands in the download directory (macOS also supports `shasum -a 256 -c SHA256SUMS`).

```sh
sha256sum -c SHA256SUMS
openssl pkey -pubin -in netdiag-0.1.2.pem -outform DER | openssl dgst -sha256
```

The project key is separate from OpenWrt's keys. Importing a key trusts packages signed by its holder. Without a configured project key each release gets its own temporary signing key, so use the matching PEM for each upgrade. If your firmware restricts file uploads or the official File Manager is unavailable, have an administrator provision the verified key first. [LuCI removes its temporary upload](https://github.com/openwrt/luci/blob/4574ce50db23612dffab7edd4ea2c3ac4bdc72c6/applications/luci-app-package-manager/htdocs/luci-static/resources/view/package-manager.js#L1105-L1136) after an install attempt. For a retry, select the original local APK again after correcting the trust or dependency error. Keep signature verification enabled.

### Storage, recovery and upgrades

- The app starts disabled. The private profile at `/etc/netdiag/config.json` is editable in LuCI. A damaged or missing profile can be explicitly repaired from suggested settings. The controller backs up invalid bytes under `/etc/netdiag/config.broken-*` before replacing them.
- Live readings and chart summaries use RAM. RAM history is limited to two UTC dates and 8 MiB of JSONL, whichever is reached first. Old rows may be discarded earlier on routers with many ports. The default memory alert threshold is 10% of detected RAM, rounded up and capped at 256 MiB.
- Disk history uses `/root/netdiag-app/history` on a writable, native ext4, f2fs or btrfs block-device root. It keeps up to 30 UTC dates. The free-space floor pauses history writes and disk checkpoints while current readings continue. History resumes when capacity recovers. The optional speed-test CSV timestamps use the router's local time.
- Changing settings resets counters as needed and preserves recent incident transitions. Each storage location has its own history. Invalid collector state or chart indexes are isolated where possible and rebuilt automatically.
- Install a newer signed APK through the same LuCI flow. Package removal retains the profile and disk history. The package registers the profile in the standard sysupgrade backup list. Back up any history you want separately. Reinstall the package and its dependencies after a firmware upgrade if they are missing.
- Stop legacy collection and remove its dashboard before enabling the native service to avoid duplicate probes and menu entries. Legacy history is not migrated automatically.

## Building an APK locally

GitHub Actions runs **Tests** and **Build APK** on pull requests and relevant pushes. The tests use the ucode revision from OpenWrt 25.12.7. The build inspects APKv3 metadata, dependencies, hooks, permissions and extracted files. On main, a new version is signed and published as a prerelease after the checks pass. Existing releases are never overwritten.

On Linux with Python 3 and apk-tools v3 including `mkpkg`, use the following commands to create a local unsigned build.

```sh
python3 -m unittest discover -s tests -v
python3 package/build.py
```

The release job accepts an optional GitHub Actions secret named `APK_SIGNING_KEY_PEM` with an unencrypted RSA private key in PEM format. Otherwise it generates a one-time RSA-3072 key on the runner. It verifies the signature with the public key, checks rejection with an empty trust directory and publishes only the signed APK, public PEM and checksums. Keep signing keys out of the repository and issue reports.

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
| `netdiag/native.py` | Router profile checks, interface discovery and filesystem operations |
| `netdiag/controller.py` | LuCI apply, repair and service registration |
| `netdiag/worker.py` | Supervised collection, retries, cancellation and checkpoints |
| `netdiag/installer.py` | Tar archive transport and CLI logic |
| `netdiag/assets.py` | Shared resource loader |
| `netdiag/resources/collector/` | Separate shell sampler and ucode report computation |
| `netdiag/resources/charts/` | ucode chart processing and shell refresh wrapper |
| `netdiag/resources/luci/` | JavaScript dashboard, CSS and JSON menu/ACL |
| `netdiag/resources/installer/` | Standalone shell steps, ucode validation and JSON manifest |
| `package/` | Native APK staging, LuCI settings and procd service |
| `scripts/preview/` | Separate HTML, CSS and JavaScript offline preview harness |
| `tests/` | Python tests and source syntax checks |

The native package uses the same collector and dashboard sources. The legacy installer still refuses to overwrite existing differing assets: if upgrading a legacy deployment from v0.1.1 or earlier, remove the old dashboard with that exact older installer/profile before installing this version. This updates only the dashboard and chart code. The old legacy collector and history are retained, so the updated sampling and storage safeguards require a fresh collector installation. To migrate, stop its cron job, back up and move the old collector directory out of the way, then run preview before a fresh install or switch to the native APK. Upgrade an existing native APK normally.

## Development

Run local tests without connecting to a router:

```sh
python3 -m unittest discover -s tests -v
```

Install Node.js and ucode with the fs module to include view and collector tests. The suite also covers configuration rollback, worker cancellation, history recovery and repeated staging. Local test doubles simulate LuCI and procd. A clean-device installation and firmware restore still need verification on real hardware.

## License

MIT.
