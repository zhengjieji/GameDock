'use strict';
// node summarize_deep.cjs DIRECTORY
const {check,equal,near,sum,read,seed,trials,stratified,main}=require('./trial_stats.cjs');
const groups=['builtin','live','multi','sticky','elastic','field'];
const phases=['first','repeat','closed','replica'];
const primary=['new_vs_hybrid','new_vs_previous'];
const metrics=[...primary,'new_vs_dense','dense_vs_previous_dense','previous_vs_hybrid','previous_vs_dense',
  'dense_vs_hybrid','sensitive_vs_hybrid','sensitive_vs_previous','sensitive_vs_dense','new_vs_sensitive'];
const final=phase=>phases.indexOf(phase)>=2;

function combine(parts,perHand=false) {
  const out=stratified(parts,metrics,perHand);
  for(const k of primary) {
    const {delta,paired_se:se}=out[k];
    out[k].ci_two=[delta-2.241403*se,delta+2.241403*se];
  }
  return out;
}
function validate(row,phase,group) {
  const label=phase+'-'+group;
  const close=(x,y)=>near(x,y,label,1e-9);
  check(row.phase===phase && row.group===group && row.dealt===trials,label);
  check(equal(row.rule,[0,0.1,0.08]) && row.sensitive_minimum===0.01,label);
  check(equal(row.pot_percent,[25,33,40,50,60,65,67,75,80,90,100,110,125,133,150,175,200,250,300]),label);
  check(equal(row.raise_percent,[200,220,250,300,350,400,500]),label);
  const b=row.conditional,s=b.segments;
  if(final(phase)) {
    const {override:used,fallback}=s;
    check(used.spots+fallback.spots===b.spots,label);
    check(fallback.new_vs_previous.delta===0 && fallback.new_vs_previous.paired_se===0,label);
    close(used.new_vs_hybrid.delta*used.spots,b.local_vs_hybrid.delta*b.spots);
    close(b.new_vs_hybrid.delta-b.local_vs_hybrid.delta,b.new_vs_local.delta);
  }
  check(row.per_hand.spots===trials,label);
  close(b.spots*b.off_grid,s.off_grid.spots);
  close(b.spots*b.new_changed,s.changed.spots);
  for(const part of [b,row.per_hand,...Object.values(s)]) {
    const d=k=>part[k].delta;
    close(d('new_vs_hybrid')-d('previous_vs_hybrid'),d('new_vs_previous'));
    close(d('new_vs_hybrid')-d('dense_vs_hybrid'),d('new_vs_dense'));
    close(d('dense_vs_hybrid')-d('previous_vs_hybrid')+d('previous_vs_dense'),d('dense_vs_previous_dense'));
    close(d('new_vs_previous')-d('sensitive_vs_previous'),d('new_vs_sensitive'));
    close(d('sensitive_vs_previous')+d('previous_vs_hybrid'),d('sensitive_vs_hybrid'));
  }
  const depth=group==='reserve'?[95,145,200]:[80,120,160];
  for(const k of metrics) {
    const total=b[k].delta*b.spots;
    close(total,row.per_hand[k].delta*trials);
    for(const [prefix,values] of Object.entries({seats:[7,8,9],bb:[4,7,25],depth})) {
      const rows=values.map(v=>s[prefix+'_'+v]);
      check(sum(rows,x=>x.spots)===b.spots,label);
      close(total,sum(rows,x=>x.spots*x[k].delta));
    }
  }
}
function summarize(data,detailed=false) {
  const tables=data.flatMap(r=>[7,8,9].map(n=>[r.conditional.segments['seats_'+n],trials/3]));
  const result={per_hand:combine(tables,true),conditional:combine(tables)};
  const tags=['multiway','off_grid','previous_off_grid','changed'];
  if(final(data[0].phase)) {
    tags.push('override','fallback');
    result.standalone=stratified(data.map(r=>[r.conditional,trials]),['local_vs_hybrid','new_vs_local']);
  }
  if(detailed) {
    tags.push('heads_up','off_grid_multiway','previous_larger','previous_smaller',
      'seats_7','seats_8','seats_9','depth_80','depth_120','depth_160');
    if(data.some(r=>r.group==='reserve')) tags.push('depth_95','depth_145','depth_200');
  }
  for(const k of tags) {
    const n=k.startsWith('seats_')?trials/3:trials;
    result[k]=combine(data.map(r=>r.conditional.segments[k]).filter(Boolean).map(p=>[p,n]));
  }
  return result;
}
function collect(folder) {
  const get=name=>read(folder,name).data;
  const seen=new Set(),{fits}=get('deep');
  check(fits.length===2,'fits');
  for(const [i,f] of fits.entries()) {
    seed(seen,f.seed,0x4065CD915DB72310n+BigInt(i));
    check(f.beta.length===32 && f.rows===12288,'training data');
  }
  const dev=['validate','stress'].map((name,i)=>{
    const row=get(name);
    seed(seen,row.seed,0x41905572C8C26100n+BigInt(i));
    check(row.stress===Boolean(i) && row.dealt===trials && Object.keys(row.conditional.segments).length===18,name);
    return row.conditional.segments;
  });
  const scores={},keys=Object.keys(dev[0]);
  for(const key of keys) {
    scores[key]=Math.min(...dev.flatMap(r=>primary.map(k=>r[key][k].delta-r[key][k].paired_se)));
  }
  const best=keys.sort((a,b)=>scores[b]-scores[a])[0];
  check(best==='0-10-8',best);
  function evaluate(rounds) {
    const out={},all=[],pops=final(rounds[0])?[...groups,'reserve']:groups;
    for(const [i,group] of pops.entries()) {
      const repeats=rounds.map(phase=>{
        const row=get(phase+'-'+group);
        seed(seen,row.seed,0x588D3041C8CFFEF0n+BigInt(phases.indexOf(phase)*16+i+1));
        validate(row,phase,group);
        return row;
      });
      out[group]=summarize(repeats);
      all.push(...repeats);
    }
    out.all=summarize(all,true);
    out.other_populations=summarize(all.filter(r=>!['builtin','sticky'].includes(r.group)));
    for(const phase of rounds) out[phase]=summarize(all.filter(r=>r.phase===phase));
    out.menu_mean_length=sum(all,r=>r.conditional.spots*r.conditional.options)/out.all.conditional.spots;
    out.select_us_p95=all.map(r=>r.conditional.micros.new.p95);
    return out;
  }
  return {selected:best,development_scores:scores,exploratory:evaluate(phases.slice(0,2)),final:evaluate(phases.slice(2))};
}
if(require.main===module) main(collect);
module.exports={collect,validate};
