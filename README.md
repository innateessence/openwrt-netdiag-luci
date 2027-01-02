# Diagnostic Dashboard for OpenWrt

Open **Status → Diagnostic Dashboard** in LuCI. The **Dashboard** tab shows live interface rates, link health, latency, packet loss, DNS timing and incident history. Use **Settings** to change monitoring without SSH. The [prebuilt package](https://github.com/innateessence/openwrt-netdiag-luci/releases) retains the name `luci-app-netdiag` so existing installations can upgrade in place.

- **Appearance** — Dashboard and Settings follow LuCI’s Bootstrap light and dark modes, including automatic changes. Green marks downloads and blue marks uploads across the interface table, traffic charts and comparisons.
- **Live charts** — Click **Live** to pause the dashboard where it is. Click **Paused** to catch up. The collector keeps measuring while you inspect the chart. Browser polling pauses when the tab is hidden.
- **Monitored interfaces** — The table has its own refresh menu with Off, 1, 2, 3, 5, 10, 15, 30 and 60 seconds. It defaults to 2 seconds. Selecting a port opens its history in Performance. The live chart runs independently of the table, even with the table set to Off.
- **Sort interfaces** — Click a heading or use **Sort by** on mobile. Click again to reverse the order. Live updates maintain the selected order across units. Unavailable values sort last. **Errors** and **Drops** can rank combined counts, RX only or TX only. **Reset order** restores the configured order. The browser remembers sorting when local storage is available.
- **Download and upload** — Green ↓ is traffic arriving from the WAN or going out to a LAN device. Blue ↑ is traffic sent to the WAN or coming in from a LAN device. Every monitored interface except the configured WAN uses the LAN convention. Choose **LAN**, **WAN** or **Both** to see local, internet or combined rates for each port. Error, missed packet, drop and carrier counters stay visible.
- **Units** — Choose a format and scale separately for **Traffic** and **Link speed**. Each offers decimal or binary bits or bytes. **Auto** picks a prefix from the current rate or the highest visible chart value. Pick a fixed scale to keep the same unit across readings. To see traffic in KiB/s, MiB/s and GiB/s while a 10 Gb/s link stays in Gb/s, use **Binary bytes → Auto** for traffic and **Decimal bits → Auto** for links.
- **IPv4 and IPv6** — Switch the live results and the Latency, Jitter, Loss and DNS charts together. DNS switches between A and AAAA records. The optional LAN access point supports either or both address families.
- **[Connectivity](#connectivity)** — Check WAN outages, latency under load, individual ping targets and local DNS in one panel. Each window has its own range. IPv4 and IPv6 follow the dashboard selection.
- **Investigate a problem** — Select a metric tile or a linked incident time to open its history. Compare two metrics with a synchronized cursor. Choose a range from one minute to 30 days. The cursor stays on the selected timestamp as new readings arrive.
- **Incident alerts** — Send openings and recoveries to [ntfy.sh](#incident-alerts) with an ordered RAM queue that retries through outages.
- **Router health** — Inspect CPU, available RAM, root storage, connection tracking and supported temperature sensors. An optional integration reads results from an existing speed-test collector.

## Screenshots (dark mode)

The screenshots show the actual application views with simulated data.

![Diagnostic Dashboard in dark mode](docs/screenshots/dashboard-dark.png)

![Performance for a single port in dark mode](docs/screenshots/traffic-dark.png)

![Diagnostic Dashboard settings in dark mode](docs/screenshots/settings-dark.png)

## Install through LuCI

Use the [signed GitHub release](https://github.com/innateessence/openwrt-netdiag-luci/releases) on OpenWrt 25.12 with LuCI and APK. The package is architecture-independent. Allow room for Python 3 and the other dependencies from your OpenWrt feeds. Use a directly connected Ethernet WAN. A LAN uplink and external access point are optional.

1. Download the APK, its matching `netdiag-<version>.pem` **public** key and `SHA256SUMS`. Choose the release assets. The build artifact in GitHub Actions is unsigned.
2. Verify both files on a trusted computer. Check the public key fingerprint against an independently trusted copy before granting package trust. The release notes give the SHA-256 fingerprint of the DER-encoded public key. Checksums downloaded from the same location alone do not authenticate a publisher.
3. In **System → Software**, update the package lists. If the key is not already trusted, install `luci-app-filemanager` from the official feeds and refresh LuCI. As an administrator, open **System → File Manager**, browse to `/etc/apk/keys/` and upload the verified PEM using its unique filename. Never overwrite OpenWrt's keys. Skip this step if your router already trusts this key.
4. Return to **System → Software → Upload Package** and select the matching APK. Confirm its checksum and install. Refresh LuCI or sign in again. If you imported a one-time key, remove just that PEM after installation. Remove File Manager too if you no longer need it. It grants broad file access to authorized users.
5. Go to **Status → Diagnostic Dashboard → Settings**. Confirm the WAN, review the interface checkboxes and history limits, then choose **Enable monitoring → Save & Apply**. Wait for **Collector running** and open **Dashboard**.

**Upgrading to v0.14.0** — Install the new APK in place and reload LuCI. No reboot is required. The installer keeps settings and history files. The collector applies retention limits starting with its first reading. Rebooting clears RAM history.

- The collector rebuilds recent summaries from compatible saved data. Versions before v0.4.1 did not record the AP address and bridge with each reading. Those AP readings remain in the files. The dashboard starts a new AP series to avoid mixing results from different devices. A change of WAN interface, AP address or LAN bridge also separates the affected measurements.

- v0.1.x profiles replace the free-space setting with 8 MiB and two days for RAM, or 30 days and no size cap for disk. v0.2.x and later profiles keep their existing limits.
- When upgrading from before v0.3.0, the new limits for individual measurements start blank. Older samples contribute the values they contain. Missing measurements such as historical AAAA timings stay blank. New readings can take more space, so a size cap may cover less time after the upgrade. Previously deleted history cannot be recovered.
- Upgrades from before v0.3.0 use the new default probe intervals. Upgrading v0.3.x or later keeps your chosen intervals. See [Live measurements](#live-measurements) to adjust them.

To check the v0.14.0 files on a computer with OpenSSL, run these commands in the download directory (macOS also supports `shasum -a 256 -c SHA256SUMS`).

```sh
sha256sum -c SHA256SUMS
openssl pkey -pubin -in netdiag-0.14.0.pem -outform DER | openssl dgst -sha256
```

The project key is separate from OpenWrt's keys. Importing a key trusts packages signed by its holder. Without a configured project key each release gets its own temporary signing key, so use the matching PEM for each upgrade. If your firmware restricts file uploads or the official File Manager is unavailable, have an administrator provision the verified key first. [LuCI removes its temporary upload](https://github.com/openwrt/luci/blob/4574ce50db23612dffab7edd4ea2c3ac4bdc72c6/applications/luci-app-package-manager/htdocs/luci-static/resources/view/package-manager.js#L1105-L1136) after an install attempt. For a retry, select the original local APK again after correcting the trust or dependency error. Keep signature verification enabled.

## Choosing interfaces and names

New profiles select all discovered interfaces by default. Uncheck interfaces you do not want to track, including virtual devices. The WAN and any explicitly selected uplink stay checked. A bridge and its members may count the same traffic, so avoid adding their rates together.

Leave **LAN uplink** blank if you do not want a dedicated LAN link check. Otherwise select the physical bridge member connected to your AP or switch. Under **Access point**, enter an optional IPv4 or IPv6 address. The router probes each configured address through the LAN bridge, even without a WAN IPv6 route. Omit the interface suffix from link-local addresses.

Use the negotiated WAN and LAN speeds for link checks. Set either to zero to accept any speed. Separately, set **Internet download** and **Internet upload** to your plan speeds in Mb/s to display WAN utilization. Zero hides that direction's utilization bar.

### Monitored interfaces

Choose **WAN**, **LAN** or **Both** next to the traffic units. The browser remembers your choice and starts on WAN if you have no saved choice. It applies to Performance, comparisons, Monitored interfaces, Traffic usage, daily breakdowns and their exports. Each view keeps its own time range and refresh schedule.

- **WAN** measures internet traffic on the configured WAN port. Each LAN port shows its estimated share of internet traffic.
- **LAN** shows local traffic on the selected LAN ports. The WAN port contributes zero. Performance counts traffic toward devices as download and traffic from devices as upload. A local transfer between two ports can therefore appear once in each direction.
- **Both** shows full counters per port. Performance adds the WAN rate once to the local rates. It excludes duplicate bridge and stacked interface layers where the router exposes their relationships. Missing classification or topology can leave gaps. Speed tests, internet plan utilization and link speeds keep their original meaning.

The collector starts saving the split with v0.11.0. Old WAN performance and full per-port totals remain available where recorded. Select **Both** in Traffic usage to review the original port totals. New LAN and combined Performance history builds from measured intervals. The dashboard leaves unavailable intervals blank.

Select an interface name to open **Performance → Ports**. Click a rate, link speed or diagnostic counter for its specific chart. **All interfaces** shows network totals for the chosen traffic scope. Error, drop and fault bars sum measured deltas across the WAN and distinct LAN interfaces. Link shows one lane per port. Select one port to see a speed graph instead. A link can be down, up with an unknown speed, or unmeasured. The filter also applies to port comparisons. Connectivity and Router charts keep their own data.

Rates use byte counter changes divided by elapsed time on a monotonic clock. One MB/s is 1,000,000 bytes per second. One MiB/s is 1,048,576 bytes per second. To compare with another tool, match the units, traffic scope, device and timestamps. A port includes traffic from every device behind it and can include protocol overhead. An application limit applies to a different measurement. The **Units** preview shows the highest current rate in either direction across monitored ports in the selected scope and the fastest active link. **Settings → Display** uses labeled examples. The two selectors for each measurement also support fixed scales from the base unit through tera or tebi. Switching formats preserves the scale. Speed tests use the traffic format.

The scale runs from zero to the highest visible rate, with ticks at 25%, 50% and 75%. Every tick includes its unit. Hiding a direction rescales to the remaining series. Missing readings leave gaps.

The worker keeps up to an hour of per-second traffic in RAM, about 72 kB per monitored port. A separate 30-second buffer for rates, port counters and link state uses up to 4 MiB in total. It covers up to a day, less with many interfaces. The collector restarts these buffers on upgrade. Longer ranges use compatible saved minute records. Per-port archive scans stop at 96 MiB or four seconds and flag partial history. **CRC Errors** counts new receive-side CRC errors since the previous valid reading. A dash means no measurement.

Pin a port to keep it above the sorted rows. Use **Columns** to select visible fields or reset widths. Drag a header divider or focus it and press the arrow keys to resize. Changes stay in this browser. The table holds its order while you interact with a row. Rates keep updating.

The split uses passive counters in a separate nftables table named `netdev netdiag_luci`. On LAN ports it compares the remote IPv4 or IPv6 address with directly attached local networks and the router’s own addresses, then applies the measured WAN share to each direction’s byte rate. The counters do not change forwarding decisions. Remote subnets, VPNs or tagged traffic can affect classification. Traffic switched entirely outside the measured interface is invisible. Where counters are unavailable or hardware flow offloading is detected, use **Both** for interface totals.

### Hostnames

The dashboard combines LuCI host hints and DHCP names with local neighbor and bridge forwarding tables. A port behind a switch or AP may show several devices, up to eight names per port. Silent devices and peers without a known name may appear as **Unknown**. Set a **Display name** beside any interface to override the detected names. Clear it and save to restore automatic labeling. These names only affect this app.

## Customize your dashboard

Click **Customize**. Drag sections by the handle or use the up and down buttons. **Collapse** leaves a heading you can open, while **Hide** removes the section until you show it again in Customize. Click **Done** to return. **Restore defaults** resets the section layout. Following an incident can temporarily reveal a hidden chart without changing your saved layout.

Set the clock in **Settings → Display → Time format**. The layout, traffic scope and time format are local to this browser. With write access, changes to section windows, usage range, billing day, interface refresh and both units save on the router in `/etc/netdiag/display.json`. Display-only changes leave the collector running. Read-only users can explore temporary choices. The clock defaults to 24 hours. Open **Advanced settings** for the NVMe controller or external speed test. Use **Save & Apply** for router settings. The page warns before unloading with unsaved changes.

## Traffic usage and exports

Choose a range in **Traffic usage**. The WAN interface stays at the top while you sort the other rows. Click a column heading to reverse the sort. The green and blue portions of the bar below each total show the download and upload shares. The scope buttons here and at the top of the dashboard stay in sync.

**Today**, **Yesterday**, **This week** (Monday onward), month and billing periods use your browser's time zone. A billing day beyond the end of a month uses its last day. Rolling ranges end at the latest recent scheduled reading. Use **Export → Refresh usage** to update the report. The live charts and interface table keep their own schedules.

- **Download** and **Upload** follow the same direction as Monitored interfaces. On a WAN port, downloads are RX and uploads are TX. On a LAN port, downloads to the connected device are TX and uploads from it are RX. The dashboard uses the WAN assignment recorded with each interval, falling back to the current assignment when absent. The display uses decimal units. Hover over a scaled amount or export CSV for the exact byte count. Count the WAN port once for internet usage. Adding its traffic to the LAN ports can count the same transfers twice.
- **Coverage** shows how much of the requested time has valid counters for each direction. A 75% upload coverage figure means uploads were measured for three quarters of the time. Missing intervals contribute no bytes to the total. Gaps, resets, overlapping intervals and partial intervals at the range edges can reduce coverage. A dash means no measured interval. Rates recorded before v0.10.0 cannot reconstruct exact byte totals. The displayed port name and role reflect your current settings.
- Select an interface to see **daily usage** in UTC. An interval spanning two dates appears under **Across midnight**. The app caches daily totals in RAM and checks the underlying journal for changes. Reads of uncached data stop at 192 MiB or 10 seconds. The report flags an incomplete scan. For long ranges, check that your retention limits cover the period.
- Open **Export** for the CSV files. **Usage CSV** and **Daily usage CSV** include interface names, traffic scope and UTC bounds. The original Received and Sent columns remain raw router RX and TX. The last four columns give download and upload byte counts and covered seconds in the same direction as the dashboard. LAN port splits are estimates. **Chart CSV** exports the current Performance metric and viewport with timestamps, resolution and units. Traffic chart values use Mb/s and identify the selected scope.
- **Shareable diagnostics** downloads a JSON file locally. It includes timestamps, numeric health and network readings, categorized incidents, up to 120 recent points from the selected chart and any loaded usage totals. The report substitutes interface aliases and omits hostnames, addresses, topic URLs and raw incident messages. Review the file before sharing it.

## Inspect a chart

Scroll up over the plot to go back in time or down to move forward. Horizontal trackpad scrolling, touch swipes and the **←** and **→** buttons also move the visible interval. A gesture that starts on the page keeps scrolling the page when the pointer crosses a chart. A new downward scroll at the live edge scrolls the page. Browser zoom gestures stay available.

Drag across a time interval with a mouse to zoom, or use **+**. The selected time stays in place while collection continues. Use **Previous zoom** to step back, or choose **Go live** or double-click to return to the latest readings. The chart loads finer readings where available and can browse up to 30 days subject to retention. Temporary navigation leaves your saved range unchanged.

Click or tap a reading to pin it. With keyboard focus on the chart, use the arrow keys to inspect a point, Enter to pin it, Escape to dismiss it and Shift with the arrow keys to pan. Click a legend entry to hide a line or double-click to isolate it. **Events** shows known incidents, the last recorded speed test, boot time and gaps. A gap means measurements are absent.

On a Traffic chart with mixed intervals, pointing inside a saved interval shows its measured mean and duration. The cursor shows **No sample** only where no visible series covers that time. A saved minute cannot reconstruct the individual seconds.

Expand **Statistics** for the visible interval. A one-second view can show individual readings, nearest-rank P95 and P99, per-domain DNS failures, longest consecutive packet loss and estimated traffic volume. DNS lookups without AAAA records are excluded from failures. Where only averages survive, the table summarizes plotted values and leaves unavailable observation-level statistics blank.

## Live measurements

**Settings → General** controls how often the router sends probes. The native app reads a small update every second while the dashboard is live. Opening more browser tabs adds no pings or DNS queries.

**Health summary**, **Reachability**, **Local DNS** and **Performance** have independent dropdowns with the 12 ranges below. The first three inherit the previous default window on upgrade, or five minutes on a fresh install. Performance opens on **Traffic** at 24 hours. Use **Settings → Display** or change a range directly on the dashboard to save it.

| Range | Time per Performance point |
| --- | --- |
| 1m, 5m, 10m, 15m, 30m, 1h | 1 second, where measured |
| 6h, 12h, 24h | 30 seconds |
| 3d, 7d | 3 minutes |
| 30d | 15 minutes |

**Performance** updates the newest point as measurements arrive. Short-range traffic updates every second. Port errors, drops, faults and negotiated speeds use 30-second observations or the available saved summaries. CPU and connection tracking update every two seconds, and supported temperature sensors every five seconds. Latency, jitter, loss and DNS follow the configured probe intervals. A missing reply can take a few seconds to confirm. If a target stops responding completely, the final ping count becomes available when the batch ends.

The worker keeps one hour of one-second data and 24 hours of 30-second averages in a shared RAM buffer of about 1 MiB. These buffers start fresh after a collector restart. Where available, older saved averages appear as individual points marked **saved** in the tooltip. The 3d, 7d and 30d charts use the retained minute records and an in-progress point. The additional buffers and chart caches live in RAM. Disk recording still writes one summary per minute.

Health summary, Reachability and Local DNS use completed measurements for their respective windows. The cards and the incident list update when the collector publishes a report. A chart can show a missed ping before it enters the rolling total. Totals use actual attempts and replies, so a short batch carries less weight. The coverage label shows how much data is available. Selecting a longer window leaves retention limits unchanged.

| Setting | Choices | Default |
| --- | --- | --- |
| Ping interval per target | 1, 2, 5 or 12 seconds | 1 second |
| DNS interval per domain and record type | 5, 10, 30 or 60 seconds | 10 seconds |

At full coverage the defaults send 120 WAN pings per minute per routed family, plus 60 LAN pings per configured access point address. DNS sends 36 local queries per minute, including both A and AAAA even on IPv4-only WANs. These measure the local resolver including cache hits. A successful response with no AAAA record is shown separately and excluded from the success rate.

After an upgrade, a settings change or a restart, the collector restores up to one hour of compatible measurements from the selected history location. A quick startup reading fills an empty window until its first scheduled result. Older releases did not mark startup readings, so their recorded attempts still count. Missing data, time corrections and retention limits can reduce coverage. Cards flag incomplete minutes for the selected protocol.

**Packet loss** combines Cloudflare and Google for the selected protocol. It divides missing replies by actual pings sent. **Loss** shows the rate per target in each time bucket, plus a **WAN total** for the chart range. The LAN access point is separate. A WAN check loses all replies only when both targets were probed and neither replied. A single missed ping out of 60 produces a 1.67% spike for that target, yet just 0.014% across an hour with 7,200 WAN pings.

**Last 10 pings** shows the five most recent outcomes from each WAN target for the selected family. At the defaults five full minutes can include 600 WAN pings and 90 DNS queries for one family. Jitter measures the absolute change between successive round-trip times for the same target. The live series carries the last reply into the next consecutive minute. A fresh start, missing boundary reply or break in collection needs a new baseline. Saved minute summaries use reply pairs within each batch.

**DNS timing** measures the elapsed time for a local lookup, including starting `nslookup` and any resolver cache hits. The collector uses a monotonic clock with sub-millisecond precision. Earlier versions measured in 10 ms increments. A historical zero appears as **<10 ms** because its precise duration is unknown. A failed lookup has no latency value.

## Connectivity

Change the IP family here or at the top of the dashboard. **WAN reliability** has its own 24-hour, 7-day or 30-day window, saved under **Settings → Display**. **Reachability** and **Local DNS** each keep their own range. **Latency under load** always covers the last hour.

Hover, tap or use the arrow keys on a history strip to inspect an interval. On the WAN strip, red marks an outage and hatching marks missing measurements. The ping and DNS strips show missed replies in amber. An IPv6 lookup without an AAAA record is excluded from failures. The WAN reply total excludes the access point. Use **Details** for route status, all three reliability windows, recent pings and sample counts. Choose **Traffic usage → Export → WAN history CSV** for the selected WAN window and family.

On upgrade, the collector rebuilds the strips from retained records in the background. A row can show its totals before the matching history is ready. Earlier dashboard layouts keep the first position of the two former sections. Connectivity stays hidden or collapsed if both sections were hidden or collapsed, respectively.

**Availability** uses completed one-minute observations from retained history. A reply to a WAN probe, or a successful IPv4 HTTPS fallback, indicates reachability. A minute with attempts to both WAN targets and no response counts as unreachable. A confirmed missing IPv4 default route also counts as unreachable unless a probe succeeded. ICMP filtering can affect this estimate. The access point is excluded. Missing or expired observations and startup checks contribute no uptime or downtime. A gap breaks an outage run. A brief interruption can trigger an incident while the minute still contains a successful reply.

**Latency under load** compares the median of simultaneous Cloudflare and Google round-trip readings in the last hour. Set both internet plan speeds to enable this passive estimate. Idle means both directions at or below 20% of plan speed. A loaded reading requires at least 80% in one direction and at most 20% in the other. Each group needs 10 measured pairs. A rise of 20 ms or more suggests possible queueing. Other traffic and remote network conditions can influence this result.

## Incident alerts

1. Subscribe in ntfy to a hard-to-guess topic that accepts publishing without authentication. Anyone who knows an unprotected topic may be able to read or publish messages. See [ntfy topic names](https://docs.ntfy.sh/publish/#picking-a-topic).
2. Open **Status → Diagnostic Dashboard → Settings → Incident alerts**. Enter the full URL in the form `https://ntfy.sh/<topic>`, enable monitoring and choose **Save & Apply**. Use 1–64 letters, digits, underscores or hyphens for the topic. Keep the URL secret. Only the hosted HTTPS endpoint is supported.
3. Settings shows the pending count and retry status. Leave the URL blank to keep it. Disabling alerts removes the saved URL and pauses the queue. Re-enter the same topic to resume or explicitly confirm moving pending notifications to a different topic.

Expand **Alert rules** to enable or disable individual checks and set trigger and recovery delays. Blank delays use the original check counts. Ordinary rules evaluate completed samples about once per minute. Numeric rules support a warning, optional critical threshold and separate recovery point. The incident timeline groups an escalation with its original opening and recovery. Expand a message for supporting observations and troubleshooting guidance.

Additional IPv6 quality checks and detection of brief dual-target ping interruptions are opt-in. An interruption needs a known connection before the missing replies and confirmed recovery. These checks run against the scheduled measurements and report at batch completion. AAAA records with no answer do not count as DNS failures.

Choose the minimum notification severity and IP family for new ntfy messages. These filters leave existing queued messages and the dashboard timeline intact. The test button queues a message using the saved destination. Rules live in `/etc/netdiag/alert-rules.json`, separate from the topic and main profile.

Alerts are off by default. Each newly opened or recovered incident sends the router hostname, UTC event time and diagnosis. Recovery messages include duration. The router stores the URL separately in `/etc/netdiag/ntfy.url` with root-only access. It is included in sysupgrade backups. Protect those backups.

The sender handles one message at a time. An outage and its recovery remain in order even if both occur offline. The sender removes a message only after a complete HTTP 2xx response. Network errors, timeouts, redirects and HTTP failures trigger retries after 2, 4, 8, 16, 32 and then 60 seconds, subject to a longer server retry request. If the server accepted a post but its response was lost, retrying can deliver a duplicate.

The queue holds up to **1,024 notifications** in RAM. When full, existing items stay queued and the sender adds a count of further events when space becomes available. The queue survives service restarts and Settings saves. **Rebooting clears pending alerts**, including when measurement history uses disk.

## History and recovery

Choose RAM or persistent disk in **Settings**. Set either or both limits, or leave both blank for no automatic eviction. **Save & Apply** takes effect on the next collection. A lower limit can permanently remove old samples from the selected location.

| Maximum size | Maximum age | What the worker keeps |
| --- | --- | --- |
| 10 GB | 1 year | Newest complete records within both limits |
| 10 GB | Blank | Up to 10 billion bytes of history |
| Blank | 3 months | A rolling three calendar months |
| Blank | Blank | All recorded history until you remove it or storage is exhausted |

**Settings → History by measurement** lets you enter separate maximum ages in whole days for latency, jitter, packet loss and DNS. Blank fields follow the shared limits above. For example, set the shared maximum age to three months and DNS to seven days to keep longer traffic and ping history. A shared size or age limit can remove a reading sooner.

History contains scheduled minute summaries. Startup readings, individual ping outcomes and DNS replies stay out of those files. The collector checks measurement ages hourly, removing only expired fields from both families. A shorter limit can permanently delete those measurements. This leaves unrelated values in the same minute intact, subject to the shared limits. Chart sample counts include only retained measurements for the selected metric. Timing averages use the available reply or jitter-pair counts. Incident history is separate.

- The size budget covers daily JSONL files. If a single reading exceeds the whole budget, the dashboard still shows it live. The collector skips that write and leaves existing history untouched. Raise or clear the size limit to resume recording larger readings.
- Age uses UTC days, calendar months or calendar years. The collector keeps the newest timestamps even if the clock moves backward. It removes fully expired files before trimming partial days. Trimming still needs temporary room for the retained portion of a file.
- RAM history disappears on reboot. New installations default to a two-day, 8 MiB RAM history. Disk mode uses `/root/netdiag-app/history` on a writable ext4, f2fs or btrfs block-device root. Review the limits when switching locations. Existing history stays in its original location.
- To protect the router, the collector pauses writes near filesystem exhaustion (2 MiB reserve for RAM, 16 MiB for disk, plus write headroom). This does not delete data when limits are blank. Current readings continue in RAM when disk history is unavailable. The chart window remains 30 days even if raw history is retained longer.
- The private profile at `/etc/netdiag/config.json` is included in sysupgrade backups. Repair a damaged profile in **Settings**. Invalid originals are backed up under `/etc/netdiag/config.broken-*`. Package removal preserves the profile and disk history. Back up history separately before firmware upgrades.
- Stop any legacy collector and remove its dashboard before enabling the native app to avoid duplicate probes and menu entries. The native package does not import the older SSH installer's history.

## Building an APK locally

GitHub Actions runs **Tests** and **Build APK** on pull requests and relevant pushes. The tests use the ucode revision from OpenWrt 25.12.7. The build inspects APKv3 metadata, dependencies, hooks, permissions and extracted files. On main, Chromium checks the packaged views at five widths from 320 to 1280 pixels, including configurations with and without the optional LAN uplink and speed test. A new version is signed and published as a prerelease after the checks pass. Existing releases are never overwritten.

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

Sign in to LuCI again if necessary, then open **Status → Diagnostic Dashboard**. Install verifies asset hashes and refuses to overwrite conflicting files. It reloads rpcd and modifies the root crontab; it attempts rollback on interrupted installation. It does not change WAN/LAN configuration or firewall rules. 

To remove just the dashboard and chart cron job, using the original profile:

```sh
python3 openwrt-netdiag-luci.py --config config.json --remove
```

The collector, its per-minute job, and history remain in `/root/netdiag`. To stop collection, review the root crontab and remove only the marked `# openwrt-netdiag` entry. Back up history before a firmware upgrade. This installer does not automatically migrate a legacy collector or change its profile; it fails closed instead. A fresh configurable installation requires an unused `/root/netdiag` and no conflicting LuCI assets. Existing deployments should use their original installer for removal and back up their original monitoring directory before migration. Do not re-run install with a changed profile over an existing installation.

## Privacy and safety

The router sends small ICMP probes to Cloudflare and Google and asks its local DNS resolver for A and AAAA records for `openwrt.org`, `google.com` and `cloudflare.com`. A failed lookup appears individually. The DNS outage alert requires all three A checks to fail repeatedly while IPv4 ping works. If neither IPv4 echo target responds, the collector also tries `https://www.gstatic.com/generate_204`. AP probes use the selected bridge.

Detected hostnames appear in the current LuCI report. The worker keeps packet contents, raw DNS replies and client names out of the daily history. Saved display names are part of the private configuration. Only grant dashboard access to users who should see those details.

## Source layout

The entry point is a small Python CLI. Python validates profile data and transmits an archive of independently checksummed files over SSH; no shell, ucode, CSS or JavaScript is embedded in Python.

| Path | Responsibility |
| --- | --- |
| `openwrt-netdiag-luci.py` | Legacy installer CLI |
| `netdiag/config.py` | Profile validation and template data |
| `netdiag/native.py` | Router profile checks, interface discovery and filesystem operations |
| `netdiag/controller.py` | LuCI apply, repair and service registration |
| `netdiag/accounting.py` | Passive per-port IPv4 and IPv6 counters |
| `netdiag/usage.py` | Verified counter intervals, daily summaries and usage queries |
| `netdiag/preferences.py` | Validated display choices and concurrent update checks |
| `netdiag/port_series.py` | Port history, link intervals and scoped aggregation |
| `netdiag/traffic.py` | Per-second rates and bounded RAM history |
| `netdiag/worker.py` | Supervised collection, counter snapshots, retries, cancellation and checkpoints |
| `netdiag/insights.py` | Availability and passive latency comparison |
| `netdiag/alert_rules.py` | Rule defaults and validation |
| `netdiag/alerts.py` | Private ntfy destination, RAM queue and HTTPS delivery |
| `netdiag/live.py` | Shared live readings, RAM buffers and chart requests |
| `netdiag/probe_stream.py` | Individual results from scheduled ping and DNS probes |
| `netdiag/archives.py` | Three-minute and 15-minute averages from retained records |
| `netdiag/windows.py` | Live measurements over the last 1, 5, 10, 15, 30 and 60 minutes |
| `netdiag/hosts.py` | Local hostname and bridge-port matching |
| `netdiag/retention.py` | Calendar and size limits for native history |
| `netdiag/installer.py` | Tar archive transport and CLI logic |
| `netdiag/assets.py` | Shared resource loader |
| `netdiag/resources/collector/` | Separate shell sampler and ucode report computation |
| `netdiag/resources/charts/` | ucode chart processing and shell refresh wrapper |
| `netdiag/resources/luci/` | JavaScript dashboard, CSS and JSON menu/ACL |
| `netdiag/resources/installer/` | Standalone shell steps, ucode validation and JSON manifest |
| `package/` | Native APK staging, LuCI settings and procd service |
| `scripts/preview/` | Separate HTML, CSS and JavaScript offline preview harness |
| `tests/` | Python tests and source syntax checks |

The legacy installer refuses to reuse a collector with different probes. To migrate from an older SSH installation, remove its dashboard using the matching old installer and profile, stop its marked cron job, then back up and move the old collector directory before running a fresh preview. Native APK upgrades do not require those steps.

## Development

Run local tests without connecting to a router:

```sh
python3 -m unittest discover -s tests -v
```

Install Node.js and ucode with the fs module to include view and collector tests. The suite also covers configuration rollback, worker cancellation, history recovery and repeated staging. Local test doubles simulate LuCI and procd. A clean-device installation and firmware restore still need verification on real hardware.

## License

MIT.
