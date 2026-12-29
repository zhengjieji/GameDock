'use strict';
// node summarize_fixed.cjs DIRECTORY
const {check,equal,near,sum,read,seed,trials,pooled,stratified,main}=require('./trial_stats.cjs');
const groups=['builtin','live','multi','sticky','elastic'];
const modes=[['regular','confirm'],['deep','larger']];
const keys=['free_vs_hybrid','free_vs_menu','menu_vs_hybrid'];
const combine=parts=>pooled(parts,keys);
const pool=(parts,n=trials)=>stratified(parts.map(p=>[p,n]),keys);

function verify(row,mode,group,rule) {
  const label=mode+'-'+group;
  const close=(x,y)=>near(x,y,label,2e-9,2e-9);
  const {conditional:a,per_hand:b,deep}=row,s=a.segments;
  check(row.mode===mode && row.group===group && deep===modes[1].includes(mode) && equal(row.rule,rule),label);
  check(a.spots===row.eligible && b.spots===trials && row.dealt===trials,label);
  check(s.multiway.spots===row.multiway && s.nonstandard.spots===row.count_nonstandard,label);
  close(a.nonstandard*a.spots,row.count_nonstandard);
  const changed=s.larger.spots+s.smaller.spots;
  close(a.changed*a.spots,changed);
  check(s.nonstandard_larger.spots+s.nonstandard_smaller.spots===row.count_nonstandard
    && row.count_nonstandard<=changed && changed<=row.eligible,label);
  for(const block of [a,b,...Object.values(s)]) {
    const [x,y,z]=keys.map(k=>block[k].delta);
    close(x-y,z);
  }
  for(const k of keys) close(a[k].delta*a.spots,b[k].delta*trials);
  const dims={seats:deep?[7,8,9]:[3,5,9],depth:deep?[80,120,160]:[17,42,91],bb:[4,7,25]};
  for(const [name,values] of Object.entries(dims)) {
    for(const prefix of name==='bb'?['']:['','nonstandard_']) {
      const result=combine(values.map(v=>s[prefix+name+'_'+v]));
      const target=prefix?s.nonstandard:a;
      check(result.spots===target.spots,label);
      for(const k of keys) for(const f of ['delta','paired_se']) close(result[k][f],target[k][f]);
    }
  }
}
function summarize(rows,method) {
  const result={};
  for(const k of ['per_hand','conditional']) result[k]=method(rows.map(r=>r[k]));
  for(const k of ['nonstandard','nonstandard_multiway','nonstandard_interior','nonstandard_larger','nonstandard_smaller']) {
    result[k]=method(rows.map(r=>r.conditional.segments[k]));
  }
  return result;
}
function collect(folder) {
  const get=name=>read(folder,name).data;
  const trained=get('coefs'),seen=new Set();
  check(trained.version===3 && trained.training_raises===73728,'coefs');
  seed(seen,trained.training_seed,0x4555C01346100000n);
  seen.add(trained.training_seed+1n);
  check(equal(trained.models.map(m=>m.stress),[false,true]),'stress groups');
  for(const m of trained.models) check(m.raises===36864 && m.weights.length===81,'training sample');
  const base=0x32CA3740F06E7A20n;
  const screening=['screen','screenlarge'].map((label,i)=>{
    const row=get(label);
    seed(seen,row.seed,base+BigInt(i*16));
    check(row.group==='mix' && row.mode===label && row.dealt===trials,label);
    check(Object.keys(row.conditional.segments).length===12,label);
    return row.conditional.segments;
  });
  const names=Object.keys(screening[0]);
  const minima=Object.fromEntries(names.map(name=>[name,Math.min(...screening.flatMap(
    s=>keys.slice(0,2).map(k=>s[name].segments.nonstandard[k].delta)))]));
  const best=names.sort((a,b)=>minima[b]-minima[a])[0];
  check(best==='mix50_cost20',best);
  const rule={cost:0.2,stress:0.5,minimum:0.005};
  const report={development_selection:best,development_minima:minima,rule};
  const all=[];
  for(const pair of modes) {
    const out=report[pair[0]]={};
    for(const [i,group] of groups.entries()) {
      const rows=pair.map(mode=>{
        const row=get(mode+'-'+group);
        const stage=['regular','deep','confirm','larger'].indexOf(mode)+2;
        seed(seen,row.seed,base+BigInt(stage*16+i+1));
        verify(row,mode,group,rule);
        return row;
      });
      out[group]=summarize(rows,combine);
      all.push(...rows);
    }
  }
  const result=report.all=summarize(all,pool);
  result.changed=sum(all,r=>Math.round(r.conditional.changed*r.eligible));
  result.select_micros_p95=all.map(r=>r.conditional.micros.select.p95);
  report.untrained_groups=summarize(all.filter(r=>['multi','live','elastic'].includes(r.group)),pool);
  result.nonstandard_by={};
  const keysBy=new Set(all.flatMap(r=>Object.keys(r.conditional.segments)));
  for(const k of [...keysBy].sort()) if(/^nonstandard_(depth|seats)_/.test(k)) {
    // Seat count cycles evenly. Stack depth is sampled independently each hand.
    result.nonstandard_by[k]=pool(all.map(r=>r.conditional.segments[k]).filter(Boolean),
      k.startsWith('nonstandard_seats_')?trials/3:trials);
  }
  return report;
}
if(require.main===module) main(collect);
module.exports={collect,verify};
