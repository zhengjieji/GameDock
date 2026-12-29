'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {trials,seed,read,sum,near,pooled,stratified}=require('./trial_stats.cjs');
const fixed=require('./summarize_fixed.cjs');
const deep=require('./summarize_deep.cjs');
const prices=require('./summarize_prices.cjs');
const odds=require('./summarize_odds.cjs');
const benchmarks=path.resolve(__dirname,'../../../../docs/benchmarks');

for(const version of ['0150','0151']) test('reconstruct price and odds reports '+version,()=>{
  const archive=prices.collect(benchmarks,version),replay=odds.collect(benchmarks,version);
  assert.equal(archive.combined.n,3840);
  assert.equal(replay.combined.n,3840);
  for(const phase of Object.keys(archive.rounds)) {
    assert.equal(archive.rounds[phase].sha256_utf8_lf,replay.phases[phase].price_sha256_utf8_lf);
  }
  for(const key of prices.names) {
    const pair=archive.combined.paired_bb[key],effects=replay.combined.paired_bb[key];
    near(pair.mean,effects.original.mean,key);
    near(pair.paired_se,effects.original.se,key);
    near(effects.change.mean,effects.contestable.mean-effects.original.mean,key);
  }
  assert.equal(replay.combined.frequency.unique_decision_amount.branches,7669);
  assert.equal(replay.combined.paired_bb.candidate_vs_fixed.changed_count,5);
  const {data}=read(benchmarks,'price-holdout-'+version);
  data.cells[0].first_id=String(BigInt(data.cells[0].first_id)+1n);
  assert.throws(()=>prices.verify(data,'holdout',new Set()),/seed/);
});
test('variance includes between-replicate differences and unchanged hands',()=>{
  assert.equal(sum([1e24,1,-1e24]),1);
  // Values [1,3] and [5,7] split across two trials.
  const first={spots:2,x:{delta:2,paired_se:1}},second={spots:2,x:{delta:6,paired_se:1}};
  const combined=pooled([first,second],['x']);
  assert.equal(combined.x.delta,4);
  near(combined.x.paired_se,Math.sqrt(20/12),'pooled');
  const strata=[[first,4],[second,4]];
  const conditional=stratified(strata,['x']);
  assert.equal(conditional.x.delta,4);
  near(conditional.x.paired_se,1,'conditional');
  const perHand=stratified(strata,['x'],true);
  assert.equal(perHand.x.delta,2);
  const centered=odds.estimate([1,3,0,0,5,7,0,0],4);
  near(perHand.x.paired_se,centered.se,'per hand');
  assert.equal(odds.effects([0,1,2,3],[1,2,3,4],2).change.se,0);
});
function fixture(t) {
  const base=fs.realpathSync(os.tmpdir());
  const dir=fs.mkdtempSync(path.join(base,'pokerlab-summary-'));
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync(dir)),base);
    assert.ok(path.basename(dir).startsWith('pokerlab-summary-'));
    fs.rmSync(dir,{recursive:true,maxRetries:3});
  });
  function save(name,row) {
    fs.writeFileSync(path.join(dir,name+'.json'),JSON.stringify(row,(_,v)=>
      typeof v==='bigint'?JSON.rawJSON(String(v)):v));
  }
  return {dir,save};
}
const block=(keys,spots)=>({spots,...Object.fromEntries(keys.map(k=>[k,{delta:0,paired_se:0}]))});
test('fixed trials validate every stratum and exact adjacent training seeds',t=>{
  const {dir,save}=fixture(t);
  const training=0x4555C01346100000n,base=0x32CA3740F06E7A20n;
  save('coefs',{version:3,training_raises:73728,training_seed:training,
    models:[false,true].map(stress=>({stress,raises:36864,weights:Array(81).fill(0)}))});
  const keys=['free_vs_hybrid','free_vs_menu','menu_vs_hybrid'];
  const part=n=>block(keys,n);
  const segments=Object.fromEntries(Array.from({length:12},(_,i)=>[i?'other'+i:'mix50_cost20',
    {segments:{nonstandard:part(1)}}]));
  for(const [i,mode] of ['screen','screenlarge'].entries()) {
    save(mode,{mode,group:'mix',seed:base+BigInt(16*i),dealt:trials,conditional:{segments}});
  }
  for(const [j,mode] of ['regular','deep','confirm','larger'].entries()) {
    for(const [i,group] of ['builtin','live','multi','sticky','elastic'].entries()) {
      const deep=j%2===1;
      const s={multiway:part(12),nonstandard:part(12),larger:part(6),smaller:part(6),
        nonstandard_larger:part(6),nonstandard_smaller:part(6),nonstandard_multiway:part(6),nonstandard_interior:part(6)};
      for(const [k,values] of Object.entries({seats:deep?[7,8,9]:[3,5,9],depth:deep?[80,120,160]:[17,42,91],bb:[4,7,25]})) {
        for(const v of values) {
          s[k+'_'+v]=part(8);
          if(k!=='bb') s['nonstandard_'+k+'_'+v]=part(4);
        }
      }
      save(mode+'-'+group,{mode,group,deep,seed:base+BigInt((j+2)*16+i+1),
        rule:{cost:0.2,stress:0.5,minimum:0.005},eligible:24,dealt:trials,multiway:12,count_nonstandard:12,
        conditional:{...part(24),segments:s,nonstandard:0.5,changed:0.5,micros:{select:{p95:1}}},
        per_hand:part(trials)});
    }
  }
  assert.equal(fixed.collect(dir).all.changed,240);
  const seen=new Set();
  seed(seen,training,training);
  seed(seen,training+1n,training+1n);
  assert.throws(()=>seed(seen,training,training),/repeated/);
  const bad=read(dir,'regular-live').data;
  bad.conditional.segments.seats_3.spots++;
  save('regular-live',bad);
  assert.throws(()=>fixed.collect(dir),/regular-live/);
});
test('deep reports keep the reserve population out of development selection',t=>{
  const {dir,save}=fixture(t);
  save('deep',{fits:[0n,1n].map(i=>({seed:0x4065CD915DB72310n+i,beta:Array(32).fill(0),rows:12288}))});
  const keys=['new_vs_hybrid','new_vs_previous','new_vs_dense','dense_vs_previous_dense','previous_vs_hybrid',
    'previous_vs_dense','dense_vs_hybrid','sensitive_vs_hybrid','sensitive_vs_previous','sensitive_vs_dense',
    'new_vs_sensitive','local_vs_hybrid','new_vs_local'];
  const part=n=>block(keys,n);
  for(const [i,name] of ['validate','stress'].entries()) {
    save(name,{stress:!!i,dealt:trials,seed:0x41905572C8C26100n+BigInt(i),conditional:{
      segments:Object.fromEntries(Array.from({length:18},(_,i)=>[i?'other'+i:'0-10-8',part(1)]))}});
  }
  for(const [j,phase] of ['first','repeat','closed','replica'].entries()) {
    const groups=['builtin','live','multi','sticky','elastic','field'];
    if(j>=2) groups.push('reserve');
    for(const [i,group] of groups.entries()) {
      const depth=group==='reserve'?[95,145,200]:[80,120,160];
      const tags=['multiway','off_grid','previous_off_grid','changed','heads_up','off_grid_multiway',
        'previous_larger','previous_smaller','seats_7','seats_8','seats_9','bb_4','bb_7','bb_25',
        ...depth.map(n=>'depth_'+n)];
      const segments=Object.fromEntries(tags.map(k=>[k,part(10)]));
      if(j>=2) Object.assign(segments,{override:part(15),fallback:part(15)});
      save(phase+'-'+group,{phase,group,seed:0x588D3041C8CFFEF0n+BigInt(j*16+i+1),dealt:trials,
        rule:[0,0.1,0.08],sensitive_minimum:0.01,
        pot_percent:[25,33,40,50,60,65,67,75,80,90,100,110,125,133,150,175,200,250,300],
        raise_percent:[200,220,250,300,350,400,500],conditional:{...part(30),segments,off_grid:1/3,new_changed:1/3,
          options:4,micros:{new:{p95:1}}},per_hand:part(trials)});
    }
  }
  const result=deep.collect(dir);
  assert.equal(result.exploratory.all.conditional.spots,360);
  assert.equal(result.final.all.conditional.spots,420);
  assert.equal(result.final.all.depth_95.spots,20);
  const bad=read(dir,'deep').data;
  bad.fits[1].seed=bad.fits[0].seed;
  save('deep',bad);
  assert.throws(()=>deep.collect(dir),/seed/);
});
