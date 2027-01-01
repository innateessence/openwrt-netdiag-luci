# OpenWrt Network Diagnostics for LuCI

A lightweight, self-hosted diagnostic dashboard under **Status → Network Diagnostics** in LuCI. The Python installer runs from a Linux or macOS workstation and deploys a shell/ucode collector, LuCI view, read permissions and two cron entries over SSH. It does not require Python on the router.

- Per-minute WAN/LAN link status, utilization, Ethernet errors, CRC errors, drops, and carrier changes.
- IPv4/IPv6 reachability, packet loss, latency, jitter, local DNS timing, and optional LAN access-point probes.
- CPU, temperature (where exposed by the kernel), RAM, root storage, and conntrack utilization.
- Debounced incident detection and recovery history; day/week/month charts refreshed every two minutes.
- Up to 30 UTC dates of local JSONL history, with bounded-size chart summaries in RAM.
- Optional integration with an existing compatible speed-test collector (not installed by this project).

## Requirements and limitations

- Targeted at OpenWrt 25.12 with standard LuCI status module, rpcd file plugin, ucode (including fs), working root SSH access, and running/enabled cron.
- Designed for a router with a sufficiently large writable **block-device root filesystem** (originally x86-64/ext4 on an SSD). Do not install on a small internal flash/overlay squashfs device: the minute-by-minute persistent samples may cause wear. Custom hardware, filesystems, and configurations need validation with the preflight. The installer deliberately rejects unexpected mounts.
- WAN must be a physical Ethernet interface configured directly as the UCI WAN device; LAN uplink must be a member of the selected LAN bridge. PPPoE/tunnel, VLAN/switch-only, wireless WAN, and other layouts are not yet supported as separate route/probe interfaces.
- Workstation: Python 3.9+ and OpenSSH. Router: BusyBox shell, ip, nslookup, ping, ucode, flock, crontab, mktemp, grep, tail, cmp, sha256sum, ubus, and standard LuCI components.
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

## Development

Run local tests without connecting to a router:

```sh
python3 -m unittest discover -s tests -v
```

The tests validate profile rejection, generated shell syntax, template substitutions, and (if Node is installed) LuCI JavaScript syntax. They do not replace a real-device installation test.

## License

MIT.
