"""Render dark-mode screenshots from the package's actual LuCI views using simulated data."""
from pathlib import Path
import base64
import random
import struct
import json
import math
import tempfile
import shutil
import functools
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import time
from playwright.sync_api import expect, sync_playwright
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from package.build import stage
from netdiag.live import LIMITS, SCOPED_POINTS, grouped, traffic_rates
from netdiag.windows import LiveWindows
from netdiag import alert_rules, insights
PROFILE=dict(enabled=True,wan_interface='eth0',lan_bridge='br-lan',lan_uplink='eth1',
             monitored_interfaces=['eth0','eth1','eth2','eth3'],wan_expected_mbps=10000,
             lan_expected_mbps=2500,access_point_ipv4='192.0.2.10',storage='disk',
             access_point_ipv6='fe80::2',wan_download_mbps=5000,wan_upload_mbps=5000,
             retention_bytes=10000000000,retention_count=3,retention_unit='months',
             metric_days={'loss':30, 'dns':14},traffic_auto_base='bits',
             ping_interval=1,dns_interval=10,rolling_minutes=5,
             port_names={'eth2':'Media server'},nvme_controller='nvme0',speedtest_enabled=True)
now=int(time.time())
def port(speed,rx,tx):
    return dict(up=bool(speed),mbps=speed,duplex='full' if speed else None,rx_mbps=rx,tx_mbps=tx,
                delta={k:0 for k in ['rx_errors','tx_errors','rx_crc_errors','rx_dropped','tx_dropped','rx_missed_errors','carrier_changes']})
def probe(ms):
    return dict(sent=60,received=60,avg_ms=ms,jitter_ms=.25,loss_pct=0,last_replies=[True]*10)
sample=dict(ts=now,route4=True,route6=True,speedtest_running=False,https_fallback=None,
            wan_interface=PROFILE['wan_interface'],
            ports={'eth0':port(10000,1426.4,18.3),'eth1':port(2500,18,1030),'eth2':port(1000,.3,396.4),'eth3':port(None,None,None)},
            changes=[],probes={k:probe(v) for k,v in [('cf',5.4),('google',6.7),('ap',.4),('cf6',5.8),('google6',7.5),('ap6',.46)]},
            dns={k:dict(sent=6,received=6,ok=True,elapsed_ms=v) for k,v in [('openwrt',20),('google',10),('cloudflare',12)]},
            dns6={k:dict(sent=6,received=6,ok=True,elapsed_ms=v) for k,v in [('openwrt',21),('google',11),('cloudflare',13)]},
            system=dict(cpu_c=44,nvme_c=37,ram_available_mib=7000,disk_free_mib=480000,conntrack=4488,conntrack_max=262144,conntrack_pct=1.71,cpu_busy_pct=3.2))
hosts = {'eth0': ['gateway'], 'eth1': ['living-room-ap', 'laptop'], 'eth2': ['nas']}
status=dict(schema=1,port_hosts=hosts,host='demo-router',ts=now,seq=2,active={},profile=PROFILE,events=[
    dict(seq=1,ts=now-1600,since=now-1600,key='lan_link',action='open',message='LAN uplink renegotiated'),
    dict(seq=2,ts=now-1500,since=now-1600,key='lan_link',action='recovered',message='LAN uplink recovered')],
    latest_speedtest=dict(local_time='Demo result',ok=True,idle_ms=4.45,jitter_ms=.2,loss_pct=0,download_mbps=4899,upload_mbps=4590,down_added_ms=.8,up_added_ms=.2),sample=sample)
windows=LiveWindows()
target_days = {}
for age in range(4, -1, -1):
    reading = dict(sample, ts=now-age*60, ap_id=PROFILE["access_point_ipv4"],
                   ap6_id=PROFILE["access_point_ipv6"], lan_bridge=PROFILE["lan_bridge"])
    if age == 2:
        reading["probes"] = dict(sample["probes"], google=dict(sample["probes"]["google"], received=59))
    if age == 3:
        reading["dns"] = dict(sample["dns"], openwrt=dict(sample["dns"]["openwrt"], received=5))
    status["windows"] = windows.update(reading)
    day = reading["ts"] // 86400
    if day not in target_days:
        target_days[day] = insights.TargetDay()
    target_days[day].record(reading, PROFILE)


def insight_fixtures():
    # Use the same bin boundaries as retained history, including across midnight.
    day = now // 86400
    states = {d: ["5"] * 1440 for d in range(day-30, day+1)}
    for age in (412, 413, 414, 415, 2480, 2481, 16440):
        d, m = divmod(now//60-age, 1440)
        states[d][m] = "a"
    for age in range(990, 1020):
        d, m = divmod(now//60-age, 1440)
        states[d][m] = "0"
    return dict(profile=PROFILE, at=now, load={family: {
        "idle": dict(ms=6.1, n=2160), "down": dict(ms=7.6, n=185), "up": dict(ms=9.2, n=74)}
        for family in ("4", "6")},
        availability=insights.availability([(d, "".join(s)) for d, s in states.items()], now),
        targets=insights.target_windows([(d, v.packed()) for d, v in target_days.items()], now))



charts={}
for k,step,slots in [('hour',60,60),('day',300,288),('week',3600,168),('month',10800,240)]:
    start=now//step*step-step*(slots-1)
    rows=[]
    for i in range(slots):
        w=.7*math.sin(i/13)+.2*math.sin(i*1.9)
        spike=max(0,1-abs(i-110)/10)*3
        metrics=[5.3+w+spike,7.0+w+spike,.4,.4,.5,.2,0,0,0,20,10,12,102+16*w+21*spike,20+6*w,44,37,3.2,1.71,5.8,7.5]
        n=step//60
        rows.append([start+i*step,n,0,0,*metrics,.3,.4,0,0,21,11,13,0,0,n,n,n,.46,.08,0,n,
                     [60*n, 60*n]*6, [n]*11])
    charts[k]=dict(version=3,at=now,start=start,step=step,slots=slots,rows=rows,skipped=0,profile=PROFILE)
charts['hour']['ports'] = {
    name: [[row[0], data['rx_mbps'], data['tx_mbps'], 0,0,0,0,0,0,0,data['mbps']]
           for row in charts['hour']['rows']] for name, data in sample['ports'].items()
}


def interface_fixtures():
    rng = random.Random(17)
    traffic = dict(at=now, ts=now, seconds=1, generation='demo', ports={}, profile=PROFILE)
    histories = {}
    for name in PROFILE['monitored_interfaces']:
        records = bytearray()
        for age in reversed(range(3600)):
            local = max(0, 1 - abs(age - 340) / 23) ** 0.5 * rng.uniform(340, 580)
            internet = max(0, 1 - abs(age - 140) / 15) * rng.uniform(175, 260)
            up = 4 + rng.random() * 10 + max(0, 1 - abs(age - 211) / 8) * 78
            down = 10 + rng.random() * 16 + internet
            if name == 'eth0':
                rates = [down, up, down, up]
            elif name == 'eth1':
                rates = [up + 3, down + local + 8, up, down]
            elif name == 'eth2':
                rates = [local + 8, 3, 0, 0]
            else:
                rates = [0, 0, 0, 0]
            records.extend(struct.pack('<Iffff', now - age, *rates))
        traffic['ports'][name] = dict(rates=rates)
        histories[name] = dict(generation='demo', at=now, port=name,
                               data=base64.b64encode(records).decode('ascii'))
    return traffic, histories


def performance_fixtures(traffic):
    fields = dict(zip((16, 17), traffic['ports']['eth0']['rates']))
    rates = {name: port['rates'] for name, port in traffic['ports'].items()}
    fields.update(zip(SCOPED_POINTS, traffic_rates(PROFILE, rates, {key:v[2:] for key,v in rates.items()},
                                                   ['eth1', 'eth2', 'eth3'])))
    feed = dict(at=now, started=now-86400, generation=traffic['generation'], profile=PROFILE, buffered=True,
                changes=['1'] * 5, updates={
                    str(step): [grouped({now: fields}, now // step * step, step)] for step in LIMITS
                })
    series = {}
    record = struct.Struct('<ff3H')
    for step, slots in LIMITS.items():
        end = now // step * step
        start = end - (slots - 1) * step
        by_scope = {key:bytearray() for key in ('4', 'LAN', 'Both')}
        rng = random.Random(step)
        for tick in range(start, end + 1, step):
            elapsed = (tick - now) / 60
            baseline = 22 + 7 * math.sin(elapsed / 31) + 3 * rng.random()
            burst = max(0, math.sin(elapsed / 63))**9 * (64 + 52 * rng.random())
            upload = 4 + 4 * rng.random() + max(0, math.sin(elapsed / 43))**15 * 24
            local = max(0, math.cos(elapsed / 29))**9 * (144 + 49 * rng.random())
            by_scope['4'].extend(record.pack(baseline + burst, upload, 1, 0, 0))
            by_scope['LAN'].extend(record.pack(local + 11, local + 8, 1, 0, 0))
            by_scope['Both'].extend(record.pack(local + 11 + baseline + burst, local + 8 + upload, 1, 0, 0))
        for family, data in by_scope.items():
            series[f'{family}/{step}'] = dict(portion='Traffic', family=family, step=step, at=now, start=start,
                                              generation=traffic['generation'] if step < 180 else None,
                                              profile=PROFILE, data=base64.b64encode(data).decode('ascii'))
    return feed, series


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, _format, *args):
        pass


def main():
    dest = ROOT / 'docs/screenshots'
    dest.mkdir(parents=True, exist_ok=True)
    check_layout = (ROOT / 'scripts/preview/check-layout.js').read_text(encoding='utf-8')
    check_theme = (ROOT / 'scripts/preview/check-theme.js').read_text(encoding='utf-8')
    with tempfile.TemporaryDirectory() as temp, sync_playwright() as pw:
        package = Path(temp) / 'package'
        stage(package)
        directory = package / 'www'
        shutil.copytree(ROOT / 'scripts/preview', directory, dirs_exist_ok=True)
        interfaces = [
            dict(name='eth0', bridge=None, carrier=True, mbps=10000),
            dict(name='eth1', bridge='br-lan', carrier=True, mbps=2500),
            dict(name='eth2', bridge='br-lan', carrier=True, mbps=1000),
            dict(name='eth3', bridge='br-lan', carrier=False, mbps=None),
        ]
        for item in interfaces:
            item.update(wired=True, hostnames=hosts.get(item['name'], []))
        traffic, histories = interface_fixtures()
        feed, series = performance_fixtures(traffic)
        fixtures = dict(
            traffic=traffic, histories=histories, live=feed, series=series,
            insights=insight_fixtures(), display=dict(usageRange="60"),
            windows=dict(profile=PROFILE, at=now, windows={
                str(minutes): dict(status['windows']['5'], start=now-(minutes-1)*60)
                for minutes in (360, 720, 1440, 4320, 10080, 43200)
            }),
            status=status,
            service=dict(state='running', ts=now, message='', profile=PROFILE),
            suggestions=dict(alert_rules=dict(spec=alert_rules.SPEC, config=alert_rules.validate({}),
                                             defaults={k:alert_rules.defaults(k) for k in alert_rules.SPEC}),
                             profile={**PROFILE, 'enabled': False}, interfaces=interfaces,
                             alerts=dict(configured=False, pending=0, capacity=1024, overflow=0,
                                         state='paused', retry_seconds=0)),
            **charts,
        )
        handler = functools.partial(QuietHandler, directory=directory)
        server = ThreadingHTTPServer(('127.0.0.1', 0), handler)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        browser = pw.chromium.launch()
        try:
            for tab, uplink, speedtest in (
                ('dashboard', True, True), ('settings', True, True),
                ('dashboard', True, False), ('dashboard', False, False), ('dashboard', False, True),
            ):
                # Keep every simulated RPC response in sync with the selected profile.
                PROFILE.update(lan_uplink='eth1' if uplink else '', speedtest_enabled=speedtest,
                               lan_expected_mbps=2500 if uplink else 0)
                (directory / 'profile.json').write_text(json.dumps(PROFILE), encoding='utf-8')
                (directory / 'fixtures.json').write_text(json.dumps(fixtures), encoding='utf-8')
                page = browser.new_page(viewport={'width': 1280, 'height': 1000},
                                        color_scheme='dark')
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.clock.set_fixed_time(now + 1.5)
                page.goto(f'http://127.0.0.1:{server.server_port}/index.html?tab={tab}')
                page.locator('#site > *').first.wait_for()
                if tab == 'dashboard':
                    page.get_by_text('Operational', exact=True).wait_for()
                    live = page.get_by_role('button', name='Live dashboard updates')
                    expect(live).to_have_text('Live')
                    expect(live).to_have_attribute('aria-pressed', 'true')
                    live.click()
                    expect(live).to_have_text('Paused')
                    expect(live).to_have_attribute('aria-pressed', 'false')
                    live.click()
                    expect(live).to_have_text('Live')
                    expect(live).to_have_attribute('aria-pressed', 'true')
                else:
                    page.get_by_role('button', name='Save & Apply').click()
                    page.get_by_text('Configuration saved.', exact=True).wait_for()
                    page.get_by_text('Collector running', exact=True).wait_for()
                page.wait_for_load_state('networkidle')
                for width in (1280, 1024, 760, 390, 320):
                    page.set_viewport_size({'width': width, 'height': 1000})
                    page.evaluate(check_layout, dict(tab=tab, uplink=uplink, speedtest=speedtest))
                    if width == 1280 and uplink and speedtest:
                        page.screenshot(path=str(dest / (tab + '-dark.png')), full_page=True)
                if tab == 'settings' and uplink and speedtest:
                    page.locator('.nd-alert-rules > summary').click()
                    page.locator('.nd-alert-rule > summary').first.click()
                    for width in (320, 390, 768, 1280):
                        page.set_viewport_size({'width': width, 'height': 1000})
                        page.evaluate(check_layout, dict(tab=tab, uplink=uplink, speedtest=speedtest))
                    page.locator('.nd-alert-rules > summary').click()
                if tab == 'dashboard' and uplink and speedtest:
                    # Wheel input is owned by the element where the gesture began.
                    page.set_viewport_size({'width': 1280, 'height': 1000})
                    plot = page.locator('.performance .plot:not(.comparison)')
                    follow = page.get_by_role('button', name='Return to live range', exact=True)
                    plot.hover()
                    page.mouse.wheel(-120, 0)
                    expect(follow).to_be_visible()
                    follow.click()
                    expect(follow).to_be_hidden()
                    page.wait_for_timeout(300)
                    page.locator('.headrow').hover()
                    page.mouse.wheel(0, 40)
                    plot.hover()
                    page.mouse.wheel(0, -60)
                    page.wait_for_timeout(120)
                    expect(follow).to_be_hidden()
                    page.wait_for_timeout(280)
                    plot.hover()
                    page.mouse.wheel(0, -120)
                    expect(follow).to_be_visible()
                    plot.dblclick()
                    expect(follow).to_be_hidden()
                    # Exercise the expanded states on phone, tablet and desktop.
                    page.locator('.layout-customize').click()
                    for width in (320, 390, 768, 1280):
                        page.set_viewport_size({'width': width, 'height': 1000})
                        page.evaluate(check_layout, dict(tab=tab, uplink=uplink, speedtest=speedtest, editing=True))
                        expect(page.locator('.layout-toolbar').first).to_be_visible()
                    page.locator('.layout-customize').click()
                    usage_range = page.locator('.usage-range')
                    usage_range.select_option('billing')
                    expect(page.locator('.usage-billing-day')).to_be_visible()
                    for width in (320, 390, 768, 1280):
                        page.set_viewport_size({'width': width, 'height': 1000})
                        page.evaluate(check_layout, dict(tab=tab, uplink=uplink, speedtest=speedtest))
                    usage_range.select_option('60')
                    page.locator('.usage-port[data-port="eth1"]').click()
                    expect(page.locator('.usage-day-result')).to_be_visible()
                    for text, filename in [('Usage CSV', 'netdiag-usage.csv'), ('Chart CSV', 'netdiag-chart.csv'),
                                           ('Shareable diagnostics', 'netdiag-diagnostics.json'),
                                           ('Daily usage CSV', 'netdiag-daily-usage.csv'),
                                           ('WAN history CSV', 'netdiag-wan-history.csv')]:
                        page.locator('.usage-export').click()
                        with page.expect_download() as event:
                            page.get_by_role('button', name=text, exact=True).click()
                        download = event.value
                        assert download.suggested_filename == filename and download.path().stat().st_size > 40
                        expect(page.locator('.usage-menu')).to_be_hidden()
                    page.locator('.stats-open').click()
                    expect(page.locator('.stats-box .stats-table')).to_be_visible()
                    page.locator('.reliability-details summary').click()
                    expect(page.locator('.probe-last').first).to_be_visible()
                    slider = page.locator('.reach .probe-slider').first
                    slider.focus()
                    slider.press('Home')
                    expect(page.locator('.reach .probe-result')).to_contain_text('Cloudflare')
                    slider.press('Escape')
                    expect(page.locator('.reach .probe-result')).to_contain_text('WAN')
                    reliability = page.get_by_label('WAN reliability window', exact=True)
                    reliability.select_option('7')
                    expect(page.locator('.reliability-strip > *')).to_have_count(42)
                    expect(page.locator('.reach-range select')).to_have_value('5')
                    expect(page.locator('.dns-range select')).to_have_value('5')
                    page.locator('.reliability-families').get_by_text('IPv6').click()
                    expect(page.locator('.probe-kind')).to_have_text('AAAA records')
                    page.locator('.reliability-families').get_by_text('IPv4').click()
                    reliability.select_option('1')
                    page.get_by_role('button', name='Zoom in', exact=True).click()
                    restore = page.get_by_role('button', name='Return to live range', exact=True)
                    expect(restore).to_be_visible()
                    for width in (320, 390, 768, 1280):
                        page.set_viewport_size({'width': width, 'height': 1000})
                        page.evaluate(check_layout, dict(tab=tab, uplink=uplink, speedtest=speedtest))
                    page.locator('.unit-trigger').click()
                    traffic_format = page.get_by_label('Traffic format', exact=True)
                    traffic_scale = page.get_by_label('Traffic scale', exact=True)
                    link_format = page.get_by_label('Link speed format', exact=True)
                    link_scale = page.get_by_label('Link speed scale', exact=True)
                    traffic_format.select_option('dB')
                    traffic_scale.select_option('2')
                    link_format.select_option('db')
                    link_scale.select_option('3')
                    for width in (320, 390, 768, 1280):
                        page.set_viewport_size({'width': width, 'height': 1000})
                        expect(page.locator('.unit-choices')).to_be_in_viewport(ratio=1)
                        for field in (traffic_format, traffic_scale, link_format, link_scale):
                            expect(field).to_be_visible()
                    page.locator('.unit-trigger').click()
                    scope = page.get_by_role('group', name='Traffic scope', exact=True)
                    for value, series in [('LAN', 'LAN'), ('Both', 'Total'), ('WAN', 'WAN')]:
                        mirror = page.locator('.usage-scope')
                        (mirror if value == 'LAN' else scope).get_by_role('button', name=value, exact=True).click()
                        for group in (scope, mirror):
                            expect(group.get_by_role('button', name=value, exact=True)).to_have_attribute('aria-pressed', 'true')
                        expect(page.get_by_role('button', name=series + ' download', exact=True)).to_be_visible()
                        label = 'Both (WAN + LAN)' if value == 'Both' else value
                        expect(page.locator('.usage-port[data-port="eth1"]')).to_have_attribute('title', label + ' daily usage for eth1')
                        expect(page.locator('.usage-day-result')).to_be_visible()
                        expect(page.get_by_text('Daily usage CSV', exact=True)).to_be_enabled()
                        expect(page.locator('.plot:not(.comparison):not(.port-plot) .axis-rate').last).to_contain_text('MB/s')
                        expect(restore).to_be_visible()
                        for width in (320, 390, 768, 1280):
                            page.set_viewport_size({'width': width, 'height': 1000})
                            page.evaluate(check_layout, dict(tab=tab, uplink=uplink, speedtest=speedtest))
                    page.locator('.unit-trigger').click()
                    traffic_format.select_option('iB')
                    expect(traffic_scale).to_have_value('2')
                    expect(link_format).to_have_value('db')
                    expect(link_scale).to_have_value('3')
                    page.locator('.unit-trigger').click()
                    page.get_by_role('button', name='Pan earlier', exact=True).click()
                    restore.click()
                    expect(restore).to_be_hidden()
                    page.locator('.stats-open').click()
                    page.get_by_role('button', name='View history for eth1').click()
                    port = page.get_by_label('Performance interface', exact=True)
                    expect(port).to_have_value('eth1')
                    performance = page.get_by_label('Chart range', exact=True)
                    performance.select_option('10')
                    expect(page.locator('.plot:not(.comparison) .axis-rate').last).to_contain_text('MiB/s')
                    for width in (1280, 1024, 760, 390, 320):
                        page.set_viewport_size({'width': width, 'height': 1000})
                        page.evaluate(check_layout, dict(tab=tab, uplink=uplink, speedtest=speedtest))
                        if width == 1280:
                            page.locator('.performance').screenshot(path=str(dest / 'traffic-dark.png'))
                    for metric in ('Errors', 'Drops', 'Faults', 'Link'):
                        page.locator('.tabsx').get_by_role('button', name=metric, exact=True).click()
                        expect(page.locator('.plot:not(.comparison) svg').first).to_be_visible()
                    port.select_option('@all')
                    expect(page.locator('.port-link-segment').first).to_be_visible()
                    page.locator('.tabsx').get_by_role('button', name='Traffic', exact=True).click()
                    rolling = page.get_by_label('Health summary window', exact=True)
                    reach = page.get_by_label('Reachability window', exact=True)
                    dns = page.get_by_label('Local DNS window', exact=True)
                    rolling.select_option('360')
                    performance.select_option('4320')
                    reach.select_option('60')
                    dns.select_option('30')
                    assert [menu.input_value() for menu in (rolling, performance, reach, dns)] == [
                        '360', '4320', '60', '30']
                    for width in (320, 518, 1280):
                        page.set_viewport_size({'width': width, 'height': 1000})
                        page.evaluate(check_layout, dict(tab=tab, uplink=uplink, speedtest=speedtest))
                if uplink and speedtest:
                    page.evaluate(check_theme, tab)
                if errors:
                    raise RuntimeError(errors)
                page.close()
        finally:
            browser.close()
            server.shutdown()
            server.server_close()


if __name__ == '__main__':
    main()
