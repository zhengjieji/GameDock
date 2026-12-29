'use strict';

// Offline validation only. Progress reports cannot certify a completed run.
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const fs=require('node:fs');

function median(series){
  const sorted=[...series].sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);
  return sorted.length%2 ? sorted[mid] : (sorted[mid-1]+sorted[mid])/2;
}

function audit(d,digest,progress=false){
  assert.equal(d.sha256,digest,'executable mismatch');
  const passed=d.status==='passed';
  assert.ok(passed || (progress && d.status==='running'),'failed or incomplete record');
  assert.ok(d.seconds>=86400,'less than one day requested');
  assert.equal(d.required_expiries,Math.floor(d.seconds/43200),'unexpected cycle count');
  assert.ok(d.interval>=0.15 && d.interval<=10 && d.max_tick_s>0 && d.max_tick_s<55,'unexpected tick interval');
  assert.ok(d.server_pid>0 && d.harness_pid>0 && d.server_pid!==d.harness_pid,'invalid process identifiers');
  const duration=d.elapsed_s,observed=(Date.parse(d.updated)-Date.parse(d.start))/1000;
  assert.ok(Math.abs(duration-observed)<55,'wall time disagrees with elapsed time');
  const samples=d.samples,last=samples.at(-1);
  assert.ok(samples[0]?.t<55 && samples[0].moves===0,'missing initial sample');
  assert.ok(duration>=last.t && duration-last.t<55 && last.moves===d.moves,'missing last sample or movements');
  for(let i=1;i<samples.length;i++){
    const a=samples[i-1],b=samples[i];
    assert.ok(b.t>a.t && b.t-a.t<356,'sampling interrupted');
    assert.ok(a.moves<b.moves,'sample without play');
  }
  assert.ok(d.frames>d.moves && d.moves>=d.hands && d.hands>=0,'inconsistent counts');
  assert.ok(d.fallbacks>=0 && d.fallbacks<=d.moves,'invalid fallback count');
  assert.ok(samples.every(row=>row.bytes>0),'missing encrypted snapshot');
  if(d.moves){
    const times=[50,95,99,100].map(p=>d.decision_ms['p'+p]);
    assert.ok(times.every((n,i)=>Number.isFinite(n) && n>=0 && (!i || n>=times[i-1])),'invalid latency quantiles');
  }
  assert.equal(d.auth_expiries,d.auth_events.length,'missing expiry events');
  let previous=0;
  for(const event of d.auth_events){
    for(const key of ['issued_after_s','issued_before_s','http_401_s','lifetime_s','expires_unix_s']){
      assert.equal(event[key].length,2,'missing seat event');
    }
    for(const i of [0,1]){
      const at=event.issued_after_s[i],before=event.issued_before_s[i],after=event.http_401_s[i];
      assert.ok(previous<=at && at<=before && before<after && after<=event.ws_closed_s &&
        event.ws_closed_s<=duration+0.01,'invalid session timeline');
      assert.ok(after-at>=43199 && after-at<43255 && Math.abs(after-at-event.lifetime_s[i])<0.003,
        'expiry not supported by monotonic timestamps');
    }
    previous=event.ws_closed_s;
  }
  if(duration>11000 || d.idle_file_removed){
    assert.ok(d.idle_expired && [404,410].includes(d.idle_http_status),'idle table still accessible');
    assert.ok(d.idle_file_removed && d.idle_rejected_s>=10810 && d.idle_rejected_s+119.999<=d.idle_file_checked_s &&
      d.idle_file_checked_s<=duration+0.01,'missing two-sweep cleanup evidence');
  }
  if(passed){
    assert.ok(d.seconds<=d.continuous_s && d.continuous_s<=duration+0.01,'duration includes final restart');
    assert.ok(last.t>=d.seconds-0.01 && d.final_restart_verified,'missing end-of-day sample or restart');
    assert.ok(d.auth_expiries>=d.required_expiries,'not enough expiry cycles');
  }
  const resources={};
  for(const key of ['rss','private','handles','bytes']){
    if(!(key in samples[0]))continue;
    const series=samples.map(row=>row[key]);
    assert.ok(series.every(n=>Number.isInteger(n) && n>0),key+' not recorded');
    const width=Math.min(12,Math.max(1,Math.floor(series.length/2)));
    resources[key]={first:series[0],last:series.at(-1),peak:Math.max(...series),
      end_minus_start_medians:median(series.slice(-width))-median(series.slice(0,width))};
  }
  return {record_complete:passed,sha256:digest,updated:d.updated,elapsed_s:duration,continuous_s:d.continuous_s,
    samples:samples.length,moves:d.moves,hands_started:d.hands,frames:d.frames,fallbacks:d.fallbacks,
    decision_ms:d.decision_ms,max_tick_s:d.max_tick_s,auth_expiries:d.auth_expiries,
    idle_file_removed:d.idle_file_removed,resources};
}

if(require.main===module){
  const [report,binary,option]=process.argv.slice(2);
  assert.ok(binary && (!option || option==='--progress'),'Usage: node tests/audit_longrun.cjs REPORT BINARY [--progress]');
  const digest=createHash('sha256').update(fs.readFileSync(binary)).digest('hex');
  console.log(JSON.stringify(audit(JSON.parse(fs.readFileSync(report,'utf8')),digest,option==='--progress'),null,2));
}
module.exports={audit};
