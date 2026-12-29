/** Verify an archived two-server load run, or collect a new paired run. */
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs,isDeepStrictEqual} from 'node:util';
import {sha256} from '../packaging/archive.mjs';
import {withServer} from '../scripts/build_preflop_library.mjs';
import {checkSwitches} from './library_policy.mjs';
import {fingerprint,post} from './library_common.mjs';

const eq=assert.deepEqual;
const runs=[['answer',42,42],['redraw',(42+0xdaa66d2b)>>>0,42],
  ['refit_1',42,(42+0x9e3779b9)>>>0],['refit_2',42,(42+0x3c6ef372)>>>0]];
const read=path=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const modes=mode=>mode==='both'?['solo','concurrent']:[mode];
function fixture(tag){
  const [name,i]=({D10:['depth',9],P09:['positions',7],A09:['all-classes',7]})[tag];
  const raw=read(new URL('../docs/examples/preflop-'+name+'.json',import.meta.url))[i];
  const keys=['players','sb','bb','ante','buy_in','stacks','hero','history'];
  const q=Object.fromEntries(keys.filter(k=>k in raw).map(k=>[k,raw[k]]));
  assert(q.players===9 && raw.answer.action==='raise_to');
  if(tag==='D10') eq([q.sb,q.bb,q.ante,q.buy_in,q.hero,q.history,raw.answer.to],[5,10,1,2250,'JsJc',[],26]);
  return {q:{...q,seed:42},answer:raw.answer};
}
function requests(tag,choices){
  const {q,answer}=fixture(tag);
  const base={...q,adaptive:true,stress:true,max_samples:2000,budget_ms:2000};
  if(!choices.some(a=>isDeepStrictEqual(a,answer))) base.include_to=answer.to;
  return runs.map(([phase,seed,training_seed])=>phase==='answer'?{...base,answer,table:true}:{...base,seed,training_seed,inspect:true});
}
function timing(tag,group){
  const {phases,blind_choices}=group;
  eq(phases.length,runs.length);
  const queries=requests(tag,blind_choices);
  let last=0;
  for(const [i,p] of phases.entries()){
    eq(p.phase,runs[i][0]);
    eq(p.request,queries[i]);
    assert(p.samples===2000 && p.baseline_samples===2000 && p.train_samples===65536 && p.adjustment_per_class===256);
    assert(last<=p.start_ms && p.start_ms<p.end_ms && Number.isFinite(p.end_ms)
      && p.http_ms>0 && p.http_ms<=p.end_ms-p.start_ms+1e-6 && p.adaptive_ms>=0 && p.adaptive_ms<=p.http_ms+1);
    last=p.end_ms;
    eq(Object.keys(p.sha256).sort(),['actions','adaptive','position','table']);
    for(const h of Object.values(p.sha256)) assert(/^[0-9a-f]{64}$/.test(h));
    eq(p.sha256.position,phases[0].sha256.position);
  }
  eq(phases[0].sha256.table,phases[1].sha256.table);
  const answer_ms=phases[0].end_ms-phases[0].start_ms;
  const verification_ms=last-phases[0].end_ms;
  const all_four_ms=answer_ms+verification_ms;
  return {answer_ms,verification_ms,all_four_ms,answer_within_24s:answer_ms<=24000,
    verification_within_24s:verification_ms<=24000,all_four_within_24s:all_four_ms<=24000};
}
function summarize({mode,peer,limit_ms,runs:measured,schema},evidence){
  assert(['solo','concurrent','both'].includes(mode) && ['A09','P09'].includes(peer) && limit_ms===24000);
  assert(schema==='preflop-load-v33'?!!evidence:!schema && !evidence);
  eq(new Set(Object.keys(measured)),new Set(modes(mode)));
  const reference=new Map(),timings={},mismatches=[],used=new Set(),met={before:true,after:true};
  for(const name of modes(mode)){
    const tags=name==='solo'?['D10']:['D10',peer];
    const pair=measured[name];
    eq(Object.keys(pair).sort(),['after','before']);
    timings[name]={};
    for(const side of ['before','after']){
      const groups=pair[side],clocks={};
      eq(new Set(Object.keys(groups)),new Set(tags));
      for(const tag of tags){
        const group=groups[tag],t=timing(tag,group);
        clocks[tag]=t;
        met[side]&&=t.answer_within_24s && t.verification_within_24s;
        eq(group.blind_choices,pair.before[tag].blind_choices);
        for(const [i,step] of group.phases.entries()){
          const key=tag+'/'+step.phase;
          const sha=step.sha256;
          if(!reference.has(key)) reference.set(key,sha);
          for(const [k,hash] of Object.entries(sha)) if(hash!==reference.get(key)[k])
            mismatches.push([name,side,tag,step.phase,k]);
          assert(!('v27_sha256' in step));
          if(evidence){
            const model=evidence[sha.adaptive];
            used.add(sha.adaptive);
            eq(fingerprint(model),sha.adaptive);
            eq(fingerprint(model.table),sha.table);
            eq(fingerprint(model.actions),sha.actions);
            eq([model.seed,model.training_seed],runs[i].slice(1));
            assert(model.samples===2000 && model.train_samples===65536 && model.table.length===169);
            eq(model.table.reduce((s,r)=>s+r.visits,0),65536);
            checkSwitches(model);
          }
        }
      }
      if(tags.length>1){
        const overlaps=groups.D10.phases.flatMap(a=>groups[peer].phases.map(b=>
          Math.max(0,Math.min(a.end_ms,b.end_ms)-Math.max(a.start_ms,b.start_ms))));
        let sum=0,correction=0;
        for(const n of overlaps){
          const result=sum+n;
          correction+=sum>=n?(sum-result)+n:(n-result)+sum;
          sum=result;
        }
        clocks.D10.overlap_ms=sum+correction;
        assert(clocks.D10.overlap_ms>0);
      }
      timings[name][side]=clocks;
    }
  }
  if(evidence) eq(used,new Set(Object.keys(evidence)));
  return {timings,mismatches,identical:!mismatches.length,all_clients_met_both_waits:met};
}
function panels({binaries,schema},directory){
  assert(!schema,'Published seat panels belong to the archived 0.26/0.27 pair');
  assert.notEqual(binaries.before,binaries.after);
  const reports=name=>['0260','0270'].map(v=>read(join(directory,'preflop-'+name+'-'+v+'.json')));
  const [old,next]=reports('latency');
  assert(old.positions_sha256===next.positions_sha256 && old.samples===2000 && next.samples===2000);
  eq(old.cases.map(r=>r.players),[2,3,4,5,6,7,8,9]);
  eq(next.cases.length,8);
  for(const [i,r] of old.cases.entries()){
    for(const k of ['players','hero','inspected_hero','seed','include_to','retry','train_samples','table_sha256',
      'first_retry_sha256','warm_cold_inspect_sha256']) eq(r[k],next.cases[i][k],k);
    eq(r.train_samples,65536);
  }
  const [prior,candidate]=reports('matrix-latency');
  for(const [side,seat,matrix] of [['before',old,prior],['after',next,candidate]]){
    eq(binaries[side],seat.binary_sha256);
    eq(binaries[side],matrix.binary);
    eq(matrix.cases.length,4);
  }
  eq(new Set(prior.cases.map(row=>row.case)),new Set(['A02','A06','A09','BTN']));
  for(const [i,a] of prior.cases.entries()){
    const b=candidate.cases[i];
    for(const k of ['case','input','actions']) eq(a[k],b[k]);
    assert(a.repeat.length===3 && b.repeat.length===3);
    for(const [j,count] of [256,1024,4096].entries()){
      const x=a.repeat[j],y=b.repeat[j];
      eq(x.samples,count);eq(y.samples,count);
      eq(x.focus,y.focus);
      eq(x.range_mix_chips,y.range_mix_chips);
    }
  }
  console.log('PASS 8 seat counts, 24 fingerprints, 12 range mixtures');
}
async function measure(binary,tags,evidence){
  return withServer(binary,['--no-preflop-library'],async url=>{
    const questions={};
    for(const tag of tags){
      const {q}=fixture(tag);
      const [blind]=await post(url,'preflop_drill',q);
      eq(Object.keys(blind).sort(),['actors','choices','hero','position']);
      eq(blind.hero,q.hero);
      questions[tag]=blind;
    }
    const start=performance.now();
    const pending=await Promise.all(tags.map(async tag=>{
      const phases=[];
      for(const request of requests(tag,questions[tag].choices)){
        const start_ms=performance.now()-start;
        const [reply,ns]=await post(url,'preflop_drill',request);
        phases.push({request,reply,start_ms,end_ms:performance.now()-start,http_ms:ns/1e6});
      }
      return phases;
    }));
    return Object.fromEntries(tags.map((tag,i)=>{
      const blind=questions[tag];
      const phases=pending[i].map(({request,reply,...times},j)=>{
        const [phase,seed,fit]=runs[j];
        const {elapsed_ms,...model}=reply.adaptive;
        for(const k of ['actors','position','hero']) eq(reply[k],blind[k]);
        eq(reply.answer,request.answer);
        eq(!!reply.inspected,!!request.inspect);
        assert(reply.jam_check.samples===2000 && reply.jam_check.seed===seed);
        eq([model.seed,model.training_seed],[seed,fit]);
        eq(model.actions.map(({action,to})=>({action,to})),reply.choices);
        const sha={adaptive:fingerprint(model),position:fingerprint({...blind,choices:reply.choices}),
          actions:fingerprint(model.actions),table:fingerprint(model.table)};
        evidence[sha.adaptive]=model;
        return {phase,request,...times,adaptive_ms:elapsed_ms,samples:model.samples,baseline_samples:reply.evaluation.samples,
          train_samples:model.train_samples,adjustment_per_class:model.adjustment_per_class,sha256:sha};
      });
      return [tag,{blind_choices:blind.choices,phases}];
    }));
  });
}
const {values:args}=parseArgs({options:{
  verify:{type:'string'},panels:{type:'string'},before:{type:'string'},after:{type:'string'},
  mode:{type:'string',default:'both'},peer:{type:'string',default:'P09'},output:{type:'string'}
}});
let doc;
if(args.verify){
  assert(!args.output && !args.before && !args.after);
  doc=read(args.verify);
  eq(summarize(doc.raw,doc.evidence),doc.summary);
}else{
  const {before,after,mode,peer}=args;
  assert(before && after && args.output);
  const raw={schema:'preflop-load-v33',mode,peer,limit_ms:24000,runs:{},
    binaries:{before:await sha256(before),after:await sha256(after)}};
  const evidence={};
  for(const name of modes(mode)){
    const tags=name==='solo'?['D10']:['D10',peer];
    raw.runs[name]={};
    for(const side of name==='solo'?['before','after']:['after','before'])
      raw.runs[name][side]=await measure(args[side],tags,evidence);
  }
  doc={raw,evidence,summary:summarize(raw,evidence)};
  writeFileSync(args.output,JSON.stringify(doc)+'\n',{flag:'wx'});
}
if(args.panels) panels(doc.raw,args.panels);
assert(doc.summary.identical && doc.summary.all_clients_met_both_waits.after);
console.log('PASS preflop load, 24 s response and review checks');
