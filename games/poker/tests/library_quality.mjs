/** Select one action per class using A, then evaluate it on independent deals B.
 * B to A reuses both batches. Neither comparison estimates external win rates. */
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PUBLIC_DIGEST,expectedMenu,generate,replay,withServer} from '../scripts/build_preflop_library.mjs';
import {catalog,fingerprint,measure,run} from './library_common.mjs';
import {checkRange} from './library_policy.mjs';

export const PANEL=['hu-10-first','three-sb-vs-btn-85','sdk-4-sb-19','ante-5-sb-jam',
  'cash-6-btn-hj-100','uneven-7-bb-face','uneven-8-sb-flat','cash-9-btn-flat'];
const STREAMS={256:[307610141,413215747],1024:[517105017,691313773]};
const FORMAT='preflop_library_quality_v2';
const eq=assert.deepEqual;
const sum=values=>values.reduce((a,b)=>a+b,0);
const near=(a,b)=>assert(Math.abs(a-b)<=Math.max(1e-7,Math.abs(a)*1e-9,Math.abs(b)*1e-9),a+' != '+b);
const dot=(a,b)=>{eq(a.length,b.length);return sum(a.map((v,i)=>v*b[i]));};
const square=x=>x*x;
export function pairs(n){
  const list=[];
  for(let i=0;i<n;i++) for(let j=i+1;j<n;j++) list.push([i,j]);
  return list;
}
const correction=(f,d)=>sum(pairs(f.length).map(([i,j])=>f[i]*f[j]*d[i][j]**2));

export function plan(samples){
  assert([256,1024].includes(samples));
  const requests=new Map(generate('small').map(x=>[x.id,x.request]));
  return PANEL.map((id,i)=>{
    const q=requests.get(id);
    eq(q.players,i+2);
    return {id,request:{...q,adaptive:true,inspect:true,hero:'AsKh',training_seed:42,range_samples:samples},
      choices:expectedMenu(q,replay(q).position),seeds:STREAMS[samples].map(s=>s+131071*q.players)};
  });
}

export function pack(model){
  const fit=[];
  const table=model.table.map(({class:label,frequencies,before_adjustment,difference_se,...row})=>{
    fit.push({class:label,frequencies,before_adjustment});
    return {...row,difference_se:difference_se.map((line,i)=>line.slice(0,i))};
  });
  return {fit,values:{...model,table}};
}
export function expand(fit,values){
  eq(fit.length,values.table.length);
  const table=values.table.map((row,k)=>{
    const common=fit[k],lower=row.difference_se;
    eq(Object.keys(common).sort(),['before_adjustment','class','frequencies']);
    assert(Object.keys(common).every(key=>!(key in row)));
    assert(lower.every((line,i)=>line.length===i));
    const matrix=lower.map((_,i)=>lower.map((_,j)=>i===j?0:lower[Math.max(i,j)][Math.min(i,j)]));
    return {...common,...row,difference_se:matrix};
  });
  return {...values,table};
}

async function collect(binary,library,meta,rows,samples){
  const cases=[];
  await withServer(binary,['--preflop-library',library],async url=>{
    await catalog(url,rows);
    for(const spec of plan(samples)){
      const current={...spec,batches:[]};
      for(const seed of spec.seeds){
        const {info,model}=await measure(url,{...spec.request,seed},true);
        const {fit,values}=pack(model);
        current.fit??=fit;
        eq(current.fit,fit,'Evaluation changed strategy');
        current.batches.push({info,values});
      }
      cases.push(current);
      console.log(spec.id,'both matrices collected');
    }
  },120000);
  return {format:FORMAT,cases};
}

export function validate({fit,request:q,choices},{info,values},seed){
  const model=expand(fit,values);
  assert(info.source==='library' && info.sha256===fingerprint(model),'Changed model or source');
  assert(model.seed===seed && model.training_seed===42 && model.train_samples===65536 &&
    model.adjustment_per_class===256 && model.reach_samples===(q.history.length?8192:0));
  checkRange(q,model,fit);
  const {seats,actor}=replay(q).position;
  const cover=Math.max(...seats.filter((s,i)=>i!==actor && s.state==='active').map(s=>s.bet+s.stack));
  const jam=choices.findIndex(c=>c.action==='all_in' && c.to===0);
  assert(jam>=0 && choices[0].action==='fold');
  const reps=choices.map((c,i)=>c.action==='raise_to' && c.to>=cover?jam:i);
  eq(model.representative_indices,reps);
  const keep=reps.filter((v,i)=>v===i);
  const n=choices.length;
  assert(model.ev.length===n && model.frequencies.length===n);
  return model.table.map(row=>{
    const {reach,mix_ev,ev,se,frequencies:f,difference_se:d,mix_se}=row;
    assert(reach>=0 && reach<=1 && Math.min(...se,mix_se)>=0);
    for(const p of [f,row.before_adjustment]){
      assert(p.length===n && p.every(v=>v>=0 && v<=1));
      near(sum(p),1);
    }
    assert(ev[0]===0 && se[0]===0);
    for(const [i,j] of pairs(n)){
      assert(d[i][j]>=0 && d[i][j]<=se[i]+se[j]+1e-7 && d[i][j]>=Math.abs(se[i]-se[j])-1e-7);
    }
    near(dot(f,se.map(square))-correction(f,d),mix_se**2);
    for(const [i,j] of reps.entries()) if(i!==j){
      assert(f[i]===0 && row.before_adjustment[i]===0);
      for(const v of [ev,se,d]) eq(v[i],v[j]);
    }
    return {reach,mix_ev,ev:keep.map(i=>ev[i]),frequencies:keep.map(i=>f[i]),difference_se:keep.map(i=>keep.map(j=>d[i][j]))};
  });
}

export const leader=row=>row.ev.indexOf(Math.max(...row.ev));
function separated(row){
  const i=leader(row);
  return row.ev.every((v,j)=>i===j || row.ev[i]-v>2*row.difference_se[i][j]);
}

function score(selection,test,bb){
  let gain=0,mix=0,weighted=0,naive=0,variance=0;
  for(const [k,b] of test.entries()){
    const a=selection[k],i=leader(a),p=b.frequencies,d=b.difference_se;
    const delta=(b.ev[i]-b.mix_ev)/bb;
    mix+=b.reach*b.mix_ev/bb;
    gain+=b.reach*delta;
    weighted+=a.reach*delta;
    naive+=a.reach*(a.ev[i]-a.mix_ev)/bb;
    const paired=dot(p,d[i].map(square))-correction(p,d);
    assert(paired>=-1e-8,'Negative paired variance');
    variance+=(b.reach/bb)**2*Math.max(0,paired);
  }
  return {mix_bb:mix,selected_bb:mix+gain,gain_bb:gain,conditional_se_bb:Math.sqrt(variance),
    gain_with_selection_reach_bb:weighted,in_sample_gain_bb:naive};
}
function metrics(a,b,bb){
  let same=0,both=0,order=0,tv=0;
  for(const [k,x] of a.entries()){
    const y=b[k],w=(x.reach+y.reach)/2;
    tv+=Math.abs(x.reach-y.reach)/2;
    if(leader(x)===leader(y)) same+=w;
    if(separated(x) && separated(y)) both+=w;
    const actions=pairs(x.ev.length);
    order+=w*actions.filter(([i,j])=>Math.sign(x.ev[i]-x.ev[j])===Math.sign(y.ev[i]-y.ev[j])).length/actions.length;
  }
  return {a_to_b:score(a,b,bb),b_to_a:score(b,a,bb),same_top:same,pair_order_agreement:order,both_separated:both,reach_tv:tv};
}

function aggregate(rows){
  const n=rows.length;
  const means=(records,keys)=>Object.fromEntries(keys.map(k=>[k,sum(records.map(r=>r[k]))/n]));
  const out=means(rows,['same_top','pair_order_agreement','both_separated','reach_tv']);
  for(const k of ['a_to_b','b_to_a']){
    const scores=rows.map(r=>r[k]);
    const values=means(scores,Object.keys(scores[0]));
    values.conditional_se_bb=Math.sqrt(sum(scores.map(r=>r.conditional_se_bb**2)))/n;
    const loo=scores.map(r=>(n*values.gain_bb-r.gain_bb)/(n-1));
    out[k]={...values,leave_one_out_bb:[Math.min(...loo),Math.max(...loo)]};
  }
  return out;
}
function summarize(data){
  const {library:meta,cases,samples}=data;
  assert(data.format===FORMAT && meta.public_sha256===PUBLIC_DIGEST[meta.tier]);
  for(const hash of [data.binary_sha256,meta.index_sha256]) assert(/^[a-f0-9]{64}$/.test(hash));
  const by_spot={};
  eq(cases.length,PANEL.length);
  for(const [i,spec] of plan(samples).entries()){
    const {fit,batches,...inputs}=cases[i];
    eq(inputs,spec);
    eq(batches.length,2);
    const [a,b]=batches.map((batch,j)=>validate(cases[i],batch,spec.seeds[j]));
    by_spot[spec.id]=metrics(a,b,spec.request.bb);
  }
  return {evidence_sha256:fingerprint(data),equal_spot_mean:aggregate(Object.values(by_spot)),by_spot,
    notes:['The first maximum on A selects the action. B measures gain over the library mix using B reach.',
      'Both directions reuse the same two batches. Paired errors condition on strategy, reach and continuations.',
      'The eight positions have equal weight. Rankings merge equivalent wagers. Separation uses two paired standard errors.']};
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) await run(collect,summarize,false,256);
