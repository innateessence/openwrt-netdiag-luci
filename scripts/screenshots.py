"""Render dark-mode screenshots from the package's actual LuCI views using simulated data."""
from pathlib import Path
import importlib.util
import json
import math
import tempfile
import time
from playwright.sync_api import sync_playwright
ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('build',ROOT/'package/build.py')
build=importlib.util.module_from_spec(spec);spec.loader.exec_module(build)
PROFILE=dict(enabled=True,wan_interface='eth0',lan_bridge='br-lan',lan_uplink='eth1',
             monitored_interfaces=['eth0','eth1','eth2','eth3'],wan_expected_mbps=10000,
             lan_expected_mbps=2500,access_point_ipv4='192.0.2.10',storage='disk',
             min_free_mib=4096,nvme_controller='nvme0',speedtest_enabled=True)
now=int(time.time())
def port(speed,rx,tx):
    return dict(up=bool(speed),mbps=speed,duplex='full' if speed else None,rx_mbps=rx,tx_mbps=tx,
                delta={k:0 for k in ['rx_errors','tx_errors','rx_crc_errors','rx_dropped','tx_dropped','rx_missed_errors','carrier_changes']})
def probe(ms):
    return dict(sent=5,received=5,avg_ms=ms,jitter_ms=.25,loss_pct=0)
sample=dict(ts=now,route4=True,route6=True,speedtest_running=False,https_fallback=None,
            ports={'eth0':port(10000,126.4,18.3),'eth1':port(2500,18,80),'eth2':port(1000,1,2),'eth3':port(None,0,0)},
            changes=[],probes={k:probe(v) for k,v in [('cf',5.4),('google',6.7),('ap',.4),('cf6',5.8),('google6',7.5)]},
            dns={'example':dict(ok=True,elapsed_ms=10),'openwrt':dict(ok=True,elapsed_ms=20)},
            system=dict(cpu_c=44,nvme_c=37,ram_available_mib=7000,disk_free_mib=480000,conntrack=4488,conntrack_max=262144,conntrack_pct=1.71,cpu_busy_pct=3.2))
status=dict(schema=1,host='demo-router',ts=now,seq=2,active={},events=[
    dict(seq=1,ts=now-1600,since=now-1600,key='lan_link',action='open',message='LAN uplink link renegotiated'),
    dict(seq=2,ts=now-1500,since=now-1600,key='lan_link',action='recovered',message='LAN uplink link recovered')],
    latest_speedtest=dict(local_time='Demo result',ok=True,idle_ms=4.45,jitter_ms=.2,loss_pct=0,download_mbps=4899,upload_mbps=4590,down_added_ms=.8,up_added_ms=.2),sample=sample)
charts={}
for k,step,slots in [('day',300,288),('week',3600,168),('month',10800,240)]:
    start=now//step*step-step*(slots-1)
    rows=[]
    for i in range(slots):
        w=.7*math.sin(i/13)+.2*math.sin(i*1.9)
        spike=max(0,1-abs(i-110)/10)*3
        metrics=[5.3+w+spike,7.0+w+spike,.4,.4,.5,.2,0,0,0,10,20,102,20,44,37,3.2,1.71,5.8,7.5]
        rows.append([start+i*step,step//60,0,0,*metrics])
    charts[k]=dict(version=1,at=now,start=start,step=step,slots=slots,rows=rows,skipped=0)
common="""<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{background:#151d27;color:#f0f5fd;margin:0 auto;padding:24px;max-width:1240px;font:14px/1.5 system-ui,sans-serif}
a{color:#79b2ff}#demo{font-size:12px;color:#afbed1;margin-bottom:18px;border-bottom:1px solid #39475a;padding-bottom:9px}
.cbi-section{background:#1f2936;border:1px solid #39475a;border-radius:10px;padding:15px 22px;margin:16px 0}
h2{font-size:24px;margin:0 0 12px}h3{margin:0 0 14px}.cbi-value{display:grid;grid-template-columns:minmax(180px,34%) 1fr;gap:18px;padding:10px 0;border-top:1px solid #39475a}
.cbi-value-title{font-weight:600}.cbi-input-text,.cbi-input-select{background:#263447;color:#f0f5fd;border:1px solid #52627a;border-radius:5px;padding:8px;width: min(90%,370px);font:inherit}
.cbi-value-description{color:#afbed1;font-size:12px;margin-top:5px}.btn{background:#245ba1;color:white;padding:10px 18px;border:0;border-radius:6px;font:inherit;font-weight:600}
</style></head><body><div id="demo">OFFLINE PREVIEW · Simulated router data</div><main id="site"></main><script>"""
mock="""const fixtures=FIXTURES, profile=PROFILE;
const fs={read:async p=>JSON.stringify(p.includes('config.json')?profile:p.includes('status.json')?fixtures.status:fixtures[p.split('/').pop().split('.')[0]]),
 exec:async()=>({code:0,stdout:'Demo configuration saved.'})};
const view={extend:x=>x},poll={add:()=>{}},ui={addNotification:()=>{}},_=s=>s;
const L={url:s=>'#'+s};
function E(tag,a={},children=[]){const n=document.createElement(tag);Object.entries(a).forEach(([k,v])=>n.setAttribute(k,v));for(const child of [children].flat(Infinity))if(child!==null)n.append(child instanceof Node?child:document.createTextNode(String(child)));return n}
""".replace('FIXTURES',json.dumps(dict(status=status,**charts))).replace('PROFILE',json.dumps(PROFILE))
def make_html(js):
    return common+mock+"\nconst app=(function(){\n"+js+"\n})();app.load().then(p=>app.render(p)).then(n=>document.getElementById('site').append(n));</script></body></html>"
def main():
    dest=ROOT/'docs/screenshots';dest.mkdir(parents=True,exist_ok=True)
    views={'dashboard-dark':build.native_view(),'settings-dark':(ROOT/'package/files/www/luci-static/resources/view/status/netdiag-settings.js').read_text()}
    with tempfile.TemporaryDirectory() as t,sync_playwright() as pw:
        browser=pw.chromium.launch()
        for name,js in views.items():
            p=Path(t)/(name+'.html');p.write_text(make_html(js))
            page=browser.new_page(viewport={'width':1280,'height':1000},color_scheme='dark')
            errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
            page.goto(p.as_uri())
            page.locator('#site > *').first.wait_for()
            if name=='dashboard-dark':
                page.get_by_text('Operational',exact=True).wait_for()
            else:
                page.get_by_role('button',name='Save & Apply').wait_for()
                # Exercise the UI configuration path with simulated RPC.
                page.get_by_role('button',name='Save & Apply').click()
                page.get_by_text('Demo configuration saved.',exact=True).wait_for()
            if errors: raise RuntimeError(errors)
            page.screenshot(path=str(dest/(name+'.png')),full_page=True)
            page.close()
        browser.close()
if __name__=='__main__':main()
