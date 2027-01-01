'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createView, paths, profile} = require('./harness.js');

test('WAN jitter and latency use measured pairs and timings across both targets', async () => {
  const probes = {
    cf: {sent:300,received:6,rtt_samples:4,avg_ms:10,jitter_ms:10,jitter_pairs:1},
    google: {sent:300,received:3,rtt_samples:3,avg_ms:80,jitter_ms:100,jitter_pairs:2},
  };
  const ts = Math.floor(Date.now()/1000);
  const status = {
    schema:1, host:'router', ts, active:{}, events:[], profile, windows:{5:{minutes:5, probes}},
    sample:{wan_interface:'eth0', route4:true, route6:false, probes,
      ports:{eth0:{up:true,mbps:1000,duplex:'full'}}, system:{}},
  };
  const service = {state:'running',message:'',ts,profile};
  const root = await createView('dashboard-native',{
    [paths.config]:profile,[paths.status]:status,[paths.service]:service,
  }).render();
  assert.match(root.visibleText,/Jitter\s*70\s*ms/);
  assert.match(root.visibleText,/WAN latency\s*40\s*ms/);
  assert.match(root.visibleText,/9 of 600 WAN replies/);
});
