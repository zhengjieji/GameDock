'use strict';
// node summarize_prices.cjs [DIRECTORY] [--version 0151] [--output NEW_REPORT.json]
const {check,near,equal,sum,read,main}=require('./trial_stats.cjs');
const phases={holdout:0x5341320000000000n,replica:0x5341330000000000n};
const seats=[3,4,6,8,9],streets={preflop:0,flop:3,turn:4,river:5};
const families=['multi','live','elastic','sticky','field','reserve'];
const stakes=[[1,2,0],[2,5,1],[5,10,0],[10,25,2]],rake=[0,250,500],depth=[15,35,75,140,220];
const N=16,arms=['hybrid','fixed','candidate','guarded_fixed','guarded_candidate'];
const pairs=[
  ['vs_hybrid_bb',2,0],['vs_fixed_bb',2,1],['fixed_vs_hybrid_bb',1,0],
  ['guarded_candidate_vs_hybrid_bb',4,0],['guarded_fixed_vs_hybrid_bb',3,0],
  ['guarded_candidate_vs_guarded_fixed_bb',4,3],['guarded_candidate_vs_candidate_bb',4,2],
  ['guarded_fixed_vs_fixed_bb',3,1],
];
const names=pairs.map(([,a,b])=>arms[a]+'_vs_'+arms[b]);
const counts=['changed','effective_changed','improved','worsened'];
const model='model_validation_vs_fixed_bb',above='above_largest_live_stack',SE='unstratified_paired_se';
const Z=2.2414027276049464; // Standard normal quantile at 1 − .05 / (2 × 2).
const interval=(mean,se)=>se?[mean-Z*se,mean+Z*se]:null;
const guards=[[0,3,6],[2,4,7]];
const tags={};
const partitions=[
  ['table','seats',seats],['street','street',Object.keys(streets)],['opponent','opponents',families],
].map(([prefix,field,values])=>values.map(v=>{
  const key=prefix+'_'+v;
  tags[key]=[field,v];
  return key;
}));
const nonjam=['candidate_at_most_half','candidate_half_to_pot','candidate_overbet'];
partitions.push(depth.map(d=>'depth_'+d),stakes.map(s=>'stakes_'+s.join('_')),rake.map(r=>'rake_bps_'+r),
  ['buy_in_short_25_or_less','buy_in_medium_26_60','buy_in_regular_61_120','buy_in_deep_over_120'],
  ['opening','facing_raise'],['multiway','one_opponent'],['multiple_can_act','one_can_act'],
  ['all_coverable','any_above_cover'],['candidate_above_cover','candidate_coverable'],['candidate_all_in',...nonjam]);
const count=(x,n)=>Number.isInteger(x) && x>=0 && x<=n;
function moments(row,j) {
  const r=row[pairs[j][0]],{n}=row;
  return [n*r.mean,n*(r.mean**2+(n-1)*(r[SE]??0)**2)];
}
function checkRow(row,label) {
  const {n}=row;
  check(count(n,120*N) && n>0 && count(row.off_menu,n),label);
  check(row.profit_bb.length===arms.length && row[above].length===arms.length,label);
  check(row[above].every(x=>count(x,n)) && Number.isFinite(row[model]),label);
  for(const [key,a,b] of pairs) {
    const r=row[key];
    near(r.mean,row.profit_bb[a]-row.profit_bb[b],label+'/'+key);
    check(counts.every(f=>count(r[f],n)) && r.improved+r.worsened<=r.changed && r.effective_changed<=r.changed,label);
    check(n===1?r[SE]===null:Number.isFinite(r[SE]) && r[SE]>=0,label);
    if(!r.improved && !r.worsened) check(r.mean===0 && !r[SE],label);
  }
  check(row.vs_fixed_bb.changed===row.off_menu && row.guarded_candidate_vs_guarded_fixed_bb.changed<=row.off_menu,label);
  // Rejected and accepted changes concern disjoint sets of decisions.
  for(const [raw,accepted,correction] of guards) {
    const [r,a,c]=[raw,accepted,correction].map(i=>row[pairs[i][0]]);
    for(const [i,f] of counts.entries()) {
      const reverse=['changed','effective_changed','worsened','improved'][i];
      check(r[f]===a[f]+c[reverse],label+'/guard '+f);
    }
    near(moments(row,raw)[1],moments(row,accepted)[1]+moments(row,correction)[1],label+'/guard moment');
  }
}
function checkPartition(parent,parts,label) {
  for(const k of ['n','off_menu']) check(sum(parts,p=>p[k])===parent[k],label);
  for(const i of arms.keys()) {
    check(sum(parts,p=>p[above][i])===parent[above][i],label);
    near(sum(parts,p=>p.profit_bb[i]*p.n),parent.profit_bb[i]*parent.n,label);
  }
  near(sum(parts,p=>p[model]*p.n),parent[model]*parent.n,label);
  for(const [j,[k]] of pairs.entries()) {
    for(const f of counts) check(sum(parts,p=>p[k][f])===parent[k][f],label+'/'+k+'/'+f);
    for(const [i,x] of moments(parent,j).entries()) near(sum(parts,p=>moments(p,j)[i]),x,label+'/'+k+'/moment '+i);
  }
}
function checkCells(cells,row,label) {
  for(const k of ['n','off_menu']) check(sum(cells,c=>c[k])===row[k],label);
  for(const i of arms.keys()) near(sum(cells,c=>c.profit_sum_bb[i]),row.profit_bb[i]*row.n,label);
  for(const j of pairs.keys()) {
    const [s,q]=moments(row,j);
    near(sum(cells,c=>c.delta_sum_bb[j]),s,label);
    near(sum(cells,c=>c.delta_sum_squares_bb2[j]),q,label);
  }
}
function stratified(cells,j) {
  const mean=sum(cells,c=>c.delta_sum_bb[j]/c.n)/cells.length;
  const variance=sum(cells,c=>{
    const residual=c.delta_sum_squares_bb2[j]-c.delta_sum_bb[j]**2/c.n;
    check(residual>=-1e-8,'variance at '+c.first_id);
    return Math.max(0,residual)/(c.n*(c.n-1));
  });
  return [mean,Math.sqrt(variance)/cells.length];
}
function pooled(rows,key) {
  const n=sum(rows,r=>r.n),mean=sum(rows,r=>r.n*r[key].mean)/n;
  const ss=sum(rows,r=>r.n*((r.n-1)*(r[key][SE]??0)**2+(r[key].mean-mean)**2));
  return [mean,n>1?Math.sqrt(ss/(n*(n-1))):null];
}
function verify(data,phase,seen) {
  const expected={protocol:'sizing-audit-v2',phase,arms,paired_deltas:pairs,per_cell:N,budget_ms:2000,
    validation_samples:256,pilot_samples_per_round:64,plain_menu_checks:120,stakes,depths_bb:depth,rake_bps:rake,
    eligible:'hi - lo >= 8 and largest active opponent bet + stack > lo',include_to:'original hybrid amount',
    guard:'switch only when validation gain over hybrid > 3 paired SE and minimum leave-one-out gain > 0'};
  for(const [k,v] of Object.entries(expected)) check(equal(data[k],v),phase+'/'+k);
  const {cells,overall,diagnostics:g}=data;
  check(cells.length===120,phase);
  for(const c of cells) {
    const {seats:t,street,opponents:family,first_id:id}=c;
    check(seats.includes(t) && Object.hasOwn(streets,street) && families.includes(family),phase+'/'+id);
    const first=phases[phase] | (BigInt(families.indexOf(family))<<32n) | (BigInt(t)<<24n) | (BigInt(streets[street])<<16n);
    check(id===String(first),phase+'/seed '+id);
    for(let i=0;i<N;i++) {
      const deal=first+BigInt(i);
      check(!seen.has(deal),phase+'/duplicate seed '+deal);
      seen.add(deal);
    }
    check(c.n===N && count(c.off_menu,N) && Number.isInteger(c.deals) && c.deals>=N,id);
    const {profit_sum_bb:p,delta_sum_bb:s,delta_sum_squares_bb2:q}=c;
    check(p.length===arms.length && s.length===pairs.length && q.length===pairs.length,id);
    check([...p,...s,...q].every(Number.isFinite),id);
    for(const [j,[,a,b]] of pairs.entries()) near(s[j],p[a]-p[b],id+'/profit '+j);
    for(const [raw,a,b] of guards) near(q[raw],q[a]+q[b],id+'/guard');
    if(!c.off_menu) check(q[1]===0 && q[5]===0,id+'/fixed');
  }
  check(sum(cells,c=>c.deals)===data.deals,phase);
  checkRow(overall,phase);
  checkCells(cells,overall,phase);
  for(const [tag,r] of Object.entries(g)) checkRow(r,phase+'/'+tag);
  for(const [tag,[k,v]] of Object.entries(tags)) checkCells(cells.filter(c=>c[k]===v),g[tag],phase+'/'+tag);
  for(const parts of partitions) checkPartition(overall,parts.map(k=>g[k]),phase+'/'+parts);
  checkPartition(g.off_menu,Object.keys(streets).map(k=>g['off_menu_'+k]),phase+'/off-menu streets');
  check(!g.all_coverable[above].some(Boolean) && !g.candidate_all_in.off_menu,phase+'/coverage');
  check(g.candidate_above_cover.n===overall[above][2] && g.candidate_coverable[above][2]===0,phase+'/overhang');
  check(g.multiple_can_act.n<=g.multiway.n && g.off_menu_multiway.n===g.multiway.off_menu,phase);
  for(const [tag,j] of [['off_menu',1],['guarded_strategies_differ',5],['guarded_candidate_changed',3],['guarded_fixed_changed',4]]) {
    const r=g[tag],key=pairs[j][0];
    check(r.n===r[key].changed && r.n===overall[key].changed,tag);
    for(const [i,x] of moments(r,j).entries()) near(x,moments(overall,j)[i],phase+'/'+tag+'/unchanged');
  }
  for(const [j,[key]] of pairs.entries()) {
    const [mean,se]=stratified(cells,j);
    if(j<2) {
      const result=data['primary_'+key];
      near(mean,result.mean,key);
      near(se,result.stratified_paired_se,key);
      const ci=result.approx_joint_ci95;
      check(ci.length===2,key);
      for(const [i,v] of interval(mean,se).entries()) near(v,ci[i],phase+'/'+key+'/interval');
    } else near(se,data.diagnostic_stratified_paired_se[key],key);
  }
}
function summary(rows,cells,full=false) {
  const n=sum(rows,r=>r.n);
  const out={n,off_menu:sum(rows,r=>r.off_menu),[model]:sum(rows,r=>r[model]*r.n)/n,
    profit_bb:arms.map((_,i)=>sum(rows,r=>r.profit_bb[i]*r.n)/n),
    se_method:cells?'stratified':'pooled_unstratified'};
  if(full) {
    out[above]=arms.map((_,i)=>sum(rows,r=>r[above][i]));
    out.primary_joint_ci95_bb={};
  }
  const paired=out.paired_bb={};
  for(const [j,[key,a,b]] of pairs.entries()) {
    const [mean,se]=cells?stratified(cells,j):pooled(rows,key);
    near(mean,out.profit_bb[a]-out.profit_bb[b],key);
    if(full) {
      const pair=paired[names[j]]={mean,paired_se:se};
      for(const f of counts) pair[f]=sum(rows,r=>r[key][f]);
      if(j<2) out.primary_joint_ci95_bb[names[j]]=interval(mean,se);
    } else paired[names[j]]=[mean,se];
  }
  return out;
}
function collect(folder,version='0150') {
  const reports=[],rounds={},seen=new Set();
  for(const phase of Object.keys(phases)) {
    const src='price-'+phase+'-'+version;
    const {data:d,hash}=read(folder,src);
    verify(d,phase,seen);
    reports.push(d);
    rounds[phase]={source:src+'.json',sha256_utf8_lf:hash,cells:d.cells.length,deals:d.deals,model_us:d.model_us,
      ...summary([d.overall],d.cells,true)};
  }
  const cells=reports.flatMap(d=>d.cells);
  check(seen.size===N*cells.length,'decision IDs');
  const combined={...summary(reports.map(r=>r.overall),cells,true),cells:cells.length,deals:sum(reports,d=>d.deals)};
  const diagnostics={},keys=reports.map(r=>Object.keys(r.diagnostics).sort());
  check(equal(...keys),'subgroup availability');
  for(const tag of keys[0]) {
    const [k,v]=tags[tag]??[];
    diagnostics[tag]=summary(reports.map(r=>r.diagnostics[tag]),k?cells.filter(c=>c[k]===v):null);
  }
  diagnostics.candidate_nonjam=summary(reports.flatMap(r=>nonjam.map(t=>r.diagnostics[t])));
  return {protocol:'sizing-audit-v2',arms,units:'BB per eligible decision from current stack',
    samples_per_cell:N,pilot_samples_per_round:64,validation_samples:256,budget_ms:2000,
    primary_comparisons:names.slice(0,2),joint_normal_critical_value:Z,subgroup_paired_bb_columns:['mean','paired_se'],
    notes:[
      'Cells fix the phase, seat count, street and external policy family. Every cell carries equal weight.',
      'The two primary comparisons use paired cell variances with a Bonferroni correction. The combined estimate includes both phases.',
      'Other comparisons are exploratory. Overlapping subsets without per-cell moments use pooled, unstratified errors.',
      'Only paired differences have archived second moments. Arm profits and model predictions have no uncertainty estimates.',
      'Each observation covers the first eligible aggressive wager on the target street, with one simulated external deal.',
      'Multiway includes all-in opponents. Multiple_can_act counts at least two active opponents.',
      'All_coverable requires every wager to fit the largest opposing stack. Settlement refunds any excess.',
      'The guard switches only above three paired standard errors with a positive gain after every single-deal deletion.',
    ],rounds,combined,diagnostics};
}
if(require.main===module) main(collect,true);
module.exports={collect,verify,phases,arms,pairs,names,model,above,moments,tags,N,stratified,interval};
