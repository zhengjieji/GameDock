'use strict';

// Synthetic progress data stays in memory and cannot serve as a passing report.
const assert=require('node:assert/strict');
const {audit}=require('./audit_longrun.cjs');

const example={status:'running',sha256:'tag',server_pid:2,harness_pid:1,seconds:86460,interval:6,max_tick_s:0.2,
  start:'2026-01-01T00:00:00+00:00',elapsed_s:0.2,updated:'2026-01-01T00:00:00+00:00',
  samples:[{t:0.2,moves:0,bytes:90}],moves:0,frames:1,hands:0,fallbacks:0,required_expiries:2,
  auth_expiries:0,auth_events:[],idle_file_removed:false};

assert.equal(audit(example,'tag',true).record_complete,false);
assert.throws(()=>audit(example,'tag'),/incomplete/);
assert.throws(()=>audit(example,'wrong',true),/mismatch/);
for(const [key,value] of Object.entries({status:'failed',seconds:60,max_tick_s:55,auth_expiries:2,
  required_expiries:1,moves:1,frames:0,updated:'2026-01-02T00:00:00+00:00'})){
  assert.throws(()=>audit({...example,[key]:value},'tag',true));
}
assert.throws(()=>audit({...example,status:'passed',continuous_s:0.2,final_restart_verified:true},'tag'),/duration/);
const missing={...example,samples:[...example.samples,{t:370,moves:3,bytes:90}],
  elapsed_s:370,updated:'2026-01-01T00:06:10+00:00',moves:3};
assert.throws(()=>audit(missing,'tag',true),/sampling interrupted/);
console.log('PASS report integrity, executable binding, timestamps, counts, expiries and missing heartbeat');
