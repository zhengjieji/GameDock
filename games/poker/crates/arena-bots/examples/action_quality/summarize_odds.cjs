'use strict';
// node summarize_odds.cjs [DIRECTORY] [--version 0151]
// Pair archived decisions by exact decimal ID before measuring the effect
// of capping simulated callers' exposure at the contestable amount.
const {check,near,equal,sum,read,main}=require('./trial_stats.cjs');
const prices=require('./summarize_prices.cjs');
const {arms,pairs,names,model,above,N}=prices;

function verifyDeal(r,seats) {
  const {id,amounts,effective_to:effective}=r;
  for(const k of ['amounts','effective_to','affected','original','contestable']) {
    const values=r[k];
    check(Array.isArray(values) && values.length===arms.length,id+'/'+k);
    if(['original','contestable'].includes(k)) check(values.every(Number.isFinite),id);
    else check(values.every(x=>Number.isInteger(x) && x>=(k==='affected'?0:1)),id);
  }
  check(Number.isFinite(r.predicted) && typeof r.off_menu==='boolean',id);
  check(Number.isInteger(r.responders) && Number.isInteger(r.opponents) && r.responders>=1
    && r.responders<=r.opponents && r.opponents<seats,id+'/opponents');
  check(r.off_menu===(amounts[2]!==amounts[1]),id+'/menu');
  check([amounts[0],amounts[1]].includes(amounts[3]) && [amounts[0],amounts[2]].includes(amounts[4]),id+'/guard');
  if(!r.off_menu) check(amounts[3]===amounts[4] && !r.predicted,id+'/matched choices');
  const cap=Math.max(...effective);
  check(equal(effective,amounts.map(x=>Math.min(x,cap))),id+'/effective exposure');
  const prior=new Map();
  for(const [i,price] of amounts.entries()) {
    const result=[r.original[i],r.contestable[i],r.affected[i]];
    if(prior.has(price)) check(equal(prior.get(price),result),id+'/same price diverged');
    prior.set(price,result);
    check(result[2] || result[0]===result[1],id+'/changed without clipping');
  }
}
function checkBlock(rows,src,label,cell=false) {
  const n=rows.length;
  check(n===src.n && sum(rows,r=>r.off_menu)===src.off_menu,label);
  for(const [i,name] of arms.entries()) {
    near(sum(rows,r=>r.original[i]),cell?src.profit_sum_bb[i]:src.profit_bb[i]*n,label+'/'+name);
    if(!cell) check(sum(rows,r=>r.effective_to[i]<r.amounts[i])===src[above][i],label+'/excess');
  }
  if(!cell) near(sum(rows,r=>r.predicted)/n,src[model],label+'/model');
  for(const [j,[key,a,b]] of pairs.entries()) {
    const gaps=rows.map(r=>r.original[a]-r.original[b]);
    const [total,squares]=cell?[src.delta_sum_bb[j],src.delta_sum_squares_bb2[j]]:prices.moments(src,j);
    if(!cell) {
      const counts={changed:sum(rows,r=>r.amounts[a]!==r.amounts[b]),
        effective_changed:sum(rows,r=>r.effective_to[a]!==r.effective_to[b]),
        improved:sum(gaps,x=>x>0),worsened:sum(gaps,x=>x<0)};
      for(const [f,v] of Object.entries(counts)) check(src[key][f]===v,label+'/'+key+'/'+f);
    }
    near(sum(gaps),total,label+'/'+key+'/sum');
    near(sum(gaps,x=>x*x),squares,label+'/'+key+'/squares');
  }
}
function* groups(rows) {
  const filters={
    multiway:r=>r.opponents>=2,one_opponent:r=>r.opponents===1,
    multiple_can_act:r=>r.responders>=2,one_can_act:r=>r.responders===1,
    off_menu:r=>r.off_menu,off_menu_multiway:r=>r.off_menu && r.opponents>=2,
    all_coverable:r=>equal(r.amounts,r.effective_to),any_above_cover:r=>!equal(r.amounts,r.effective_to),
    candidate_above_cover:r=>r.amounts[2]!==r.effective_to[2],
    candidate_coverable:r=>r.amounts[2]===r.effective_to[2],
    guarded_strategies_differ:r=>r.amounts[3]!==r.amounts[4],
  };
  for(const [tag,test] of Object.entries(filters)) yield [tag,rows.filter(test)];
  for(const [tag,[k,v]] of Object.entries(prices.tags)) yield [tag,rows.filter(r=>r.cell[k]===v)];
}
function load(folder,phase,version,seen) {
  const {data:archive,hash:priceHash}=read(folder,'price-'+phase+'-'+version);
  const {data:replay,hash:oddsHash}=read(folder,'odds-'+phase+'-'+version);
  prices.verify(archive,phase,seen);
  for(const [key,value] of Object.entries(archive)) {
    if(key!=='model_us') check(equal(replay[key],value),phase+'/'+key+' differs from archived price audit');
  }
  const records=replay.odds_rows;
  const byId=new Map(records.map(r=>[r.id,r]));
  check(records.length===byId.size && byId.size===archive.overall.n,phase+'/duplicate ID');
  const rows=[];
  for(const cell of archive.cells) {
    const start=BigInt(cell.first_id),block=[];
    for(let i=0;i<cell.n;i++) {
      const id=String(start+BigInt(i));
      check(byId.has(id),phase+'/missing ID '+id);
      const r=byId.get(id);
      byId.delete(id);
      verifyDeal(r,cell.seats);
      block.push({...r,cell});
    }
    checkBlock(block,cell,phase+'/'+start,true);
    rows.push(...block);
  }
  check(!byId.size,phase+'/extra IDs');
  checkBlock(rows,archive.overall,phase);
  for(const [tag,subset] of groups(rows)) checkBlock(subset,archive.diagnostics[tag],phase+'/'+tag);
  return {rows,info:{price_sha256_utf8_lf:priceHash,odds_sha256_utf8_lf:oddsHash,
    deals:archive.deals,matched_historical_fields:Object.keys(archive).length-1}};
}
function estimate(values,size) {
  check(size>0 && values.length%size===0,'unequal cell sizes');
  const means=[],variances=[];
  for(let i=0;i<values.length;i+=size) {
    const cell=values.slice(i,i+size),mean=sum(cell)/size;
    means.push(mean);
    if(size>1) variances.push(sum(cell,x=>(x-mean)**2)/(size*(size-1)));
  }
  return {mean:sum(means)/means.length,se:size>1?Math.sqrt(sum(variances))/means.length:null};
}
function effects(before,after,size) {
  // Differences are taken inside each deal to retain the paired covariance.
  const change=after.map((x,i)=>x-before[i]);
  return {original:estimate(before,size),contestable:estimate(after,size),
    change:estimate(change,size),changed_count:sum(change,x=>x!==0)};
}
function frequencies(rows) {
  function count(index) {
    let n=0,clips=0,affected=0,changed=0;
    for(const r of rows) for(const [i,amount] of r.amounts.entries()) {
      if(index===undefined?r.amounts.indexOf(amount)!==i:i!==index) continue;
      n++;
      clips+=r.affected[i];
      affected+=Number(r.affected[i]>0);
      changed+=Number(r.original[i]!==r.contestable[i]);
    }
    return {branches:n,clipping_events:clips,clipped_branches:affected,payoff_changed_branches:changed,
      fraction_clipped:affected/n,fraction_payoff_changed:changed/n};
  }
  const clipped=sum(rows,r=>r.affected.some(Boolean)),changed=sum(rows,r=>!equal(r.contestable,r.original));
  return {decisions_with_clipping:clipped,decisions_with_payoff_change:changed,
    fraction_decisions_clipped:clipped/rows.length,fraction_decisions_payoff_changed:changed/rows.length,
    unique_decision_amount:count(),by_arm:Object.fromEntries(arms.map((name,i)=>[name,count(i)]))};
}
function summarize(rows,stratified) {
  const n=rows.length,size=stratified?N:n;
  const result={n,se_method:stratified?'stratified':'unstratified',off_menu:sum(rows,r=>r.off_menu),
    frequency:frequencies(rows),predicted_vs_fixed_bb:sum(rows,r=>r.predicted)/n};
  const cells=rows.filter((_,i)=>i%size===0).map(r=>r.cell);
  if(stratified) {
    result.cells=n/size;
    result.profit_bb=Object.fromEntries(arms.map((name,i)=>[name,
      effects(rows.map(r=>r.original[i]),rows.map(r=>r.contestable[i]),size)]));
    result.contestable_joint_ci95_bb={};
  }
  result.paired_bb={};
  for(const [j,[,a,b]] of pairs.entries()) {
    if(!stratified && ![0,1,3,5].includes(j)) continue;
    const pair=effects(rows.map(r=>r.original[a]-r.original[b]),rows.map(r=>r.contestable[a]-r.contestable[b]),size);
    result.paired_bb[names[j]]=pair;
    if(stratified) {
      const [mean,se]=prices.stratified(cells,j);
      near(pair.original.mean,mean,names[j]);
      near(pair.original.se,se,names[j]);
      if(j<2) result.contestable_joint_ci95_bb[names[j]]=prices.interval(pair.contestable.mean,pair.contestable.se);
    }
  }
  return result;
}
function collect(folder,version='0150') {
  const phases={},seen=new Set(),all=[];
  for(const phase of Object.keys(prices.phases)) {
    const {rows,info}=load(folder,phase,version,seen);
    all.push(...rows);
    phases[phase]={...info,...summarize(rows,true)};
  }
  check(all.length===seen.size && all.length===240*N,'combined ID coverage');
  return {analysis:'post_hoc_contestable_call_odds',units:'BB per eligible decision',
    notes:[
      'Replay fields other than model_us must match the archived price audit. Original payoffs reproduce the archived moments.',
      'Only the simulated callers’ odds change. Deal selection, amounts, earlier bets and the hero policy stay fixed.',
      'Each cell fixes phase, table size, street and external policy family for 16 paired decisions. Cells carry equal weight.',
      'Changes compare candidate-minus-control gains within each deal. Each pair of primary intervals uses a Bonferroni correction.',
      'Clipping events count opponent decisions. Unique branches count each amount once per deal.',
      'Subgroups overlap and use unstratified errors. Multiway includes all-in opponents. This sensitivity check reuses the original deals.',
    ],phases,combined:summarize(all,true),
    subgroups:Object.fromEntries([...groups(all)].map(([name,rows])=>[name,summarize(rows,false)]))};
}
if(require.main===module) main(collect,true);
module.exports={collect,verifyDeal,estimate,effects};
