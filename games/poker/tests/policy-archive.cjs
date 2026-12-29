'use strict';
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {createHash}=require('node:crypto');
const {certificate,distribution,sum,near}=require('./preflop-validation.cjs');
const bench=name=>require('../docs/benchmarks/'+name+'.json');
function fixture(name,hash){
  const raw=readFileSync(join(__dirname,'../docs/examples',name+'.json'),'utf8').replaceAll('\r','');
  assert.equal(createHash('sha256').update(raw).digest('hex'),hash);
  return JSON.parse(raw);
}
const report=bench('preflop-openings-0210');
const openings=fixture('preflop-all-classes',report.panel_sha256);
const train=[201117,302777,404507];
const names=['previous','current','equal_weight'];
function verifySummary(rows,stats){
  names.forEach((name,i)=>{
    const deltas=rows.map(r=>r.scores[i].delta_bb);
    near(stats[name].delta_bb,sum(deltas)/rows.length);
    near(stats[name].min_bb,Math.min(...deltas));
    near(stats[name].max_bb,Math.max(...deltas));
  });
}
assert.equal(report.runs.length,24);
assert.equal(openings.length,8);
openings.forEach((q,i)=>{
  const runs=report.runs.filter(r=>r.players===i+2);
  assert.equal(runs.length,3);
  for(const [j,row] of runs.entries()){
    assert.equal(row.deal_seed,[973733,862177,751469][j]);
    assert.equal(row.reference_seed,train[j]);
    assert.deepEqual(row.opening_seeds,train.filter(s=>s!==train[j]));
    assert(row.class_counts.length===169&&row.class_counts.every(n=>Number.isInteger(n)&&n>0));
    assert.equal(sum(row.class_counts),32768);
    assert.equal(row.samples,32768);
    assert.deepEqual(row.actions,runs[0].actions);
    assert(row.actions.includes('Raise('+q.answer.to+')')&&row.actions.at(-1)==='Jam');
    assert.equal(new Set(row.actions).size,row.actions.length);
    for(const k of ['previous_frequency','current_frequency'])distribution(row[k],row.actions.length);
    assert.deepEqual(row.scores.map(r=>r.reference),names);
    row.scores.forEach((s,k)=>{
      const [lo,hi]=s.leave_one_out_bb;
      assert(lo<=s.delta_bb && s.delta_bb<=hi && s.paired_se_bb>=0);
      near(s.delta_bb,k===2?(row.scores[0].delta_bb+row.scores[1].delta_bb)/2:s.current_bb-s.previous_bb,1e-10);
    });
    const [a,b,joint]=row.scores.map(x=>x.paired_se_bb);
    assert(Math.abs(a-b)-1e-10<=2*joint&&2*joint<=a+b+1e-10);
  }
  verifySummary(runs,report.by_seats[i].scores);
});
verifySummary(report.runs,report.overall);
const refit=fixture('refit-positions','84c132e8f56770ec0e331d06852b74b8609e5b0ebff6e9df24701bf7e3de841e');
for(const panel of ['main','holdout','broadway']){
  const r=bench('refit-'+panel+'-0320');
  assert.equal(r.cases.length,r.summary.spots);
  if(panel!=='broadway')assert.equal(r.cases.length,refit[panel].length);
  assert.equal(new Set(r.cases.map(c=>c.id)).size,r.cases.length);
  for(const c of r.cases){
    const m=certificate(c.runs.robust.result,c.choices.length);
    for(const [key,prefix] of [['first_selection','selection_'],['first_validation','']]){
      const p=c.runs[key].result;
      assert.deepEqual(p.representative_indices,m.representative_indices);
      for(const field of ['se','ev'])assert.deepEqual(p.actions.map(a=>a[field]),m.profiles[0][prefix+field]);
    }
    for(const {result:v} of Object.values(c.runs)){
      if(!v.actions)continue;
      distribution(v.actions.map(x=>x.frequency),c.choices.length);
      near(sum(v.actions.map(x=>x.frequency*x.ev)),v.mix_ev);
      assert(v.actions.every(a=>a.se>=0));
    }
  }
}
const branches=bench('branch-check-0340');
assert.equal(branches.cases.length,28);
for(const pair of branches.cases)for(const {request:q,result:v} of [pair.source,pair.transfer]){
  assert(v.inspected && v.hero===q.hero && !('answer' in v));
  assert(v.choices.some(c=>c.action==='raise_to'&&c.to===q.include_to));
  assert(v.choices.some(c=>c.action==='all_in'));
  certificate(v.robust,v.choices.length,3);
  certificate(v.branch_check,v.choices.length,6);
}
console.log('PASS opening report, held-out positions, refit trials and branch transfer certificates');
