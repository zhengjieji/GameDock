/** Compare full live and stored preflop policies with identical evaluation seeds. */
import assert from 'node:assert/strict';
import {PUBLIC_DIGEST,generate,replay,withServer} from '../scripts/build_preflop_library.mjs';
import {catalog,fingerprint,measure,run} from './library_common.mjs';
import {checkPolicy,checkRange} from './library_policy.mjs';

const small=['hu-10-first','three-sb-vs-btn-85','sdk-4-sb-19','ante-5-sb-jam',
  'cash-6-btn-hj-100','uneven-7-bb-face','uneven-8-sb-flat','cash-9-btn-flat'];
const standard=['p2-four-s2','p3-face6-s9','p4-cold-s6','p5-isolate-s9',
  'p6-cold-s6','p7-isolate-s9','p8-cold-s6','p9-cold-s6'];
const full=['p2-face-s13','p3-flat-s19','p4-isolate-s25','p5-face-s31',
  'p6-three-s37','p7-isolate-s25','p8-three-s37','p9-face15-s13'];
const eq=assert.deepEqual;
function trials(tier,samples,extended){
  assert(Number.isInteger(samples) && samples>=8 && samples<=10000);
  assert(typeof extended==='boolean' && (!extended||tier!=='small'));
  const tags=[...small,...(extended?standard:[]),...(extended && tier==='full'?full:[])];
  const source=new Map(generate(tier).map(r=>[r.id,r.request]));
  const base=id=>({...source.get(id),hero:'AsKh',inspect:true,adaptive:true,seed:42,max_samples:samples,budget_ms:2000});
  const list=[];
  for(const [i,id] of tags.entries()){
    const q=source.get(id);
    eq(q.players,2+i%8);
    const add=(kind,request)=>list.push({id,kind,request,hit:true});
    add('first',base(id));
    add('suits',{...base(id),hero:'AcKd',seed:807923+i,training_seed:42});
    const answer={action:replay(q).position.legal.check?'check':'call',to:0};
    const changed={...base(id),hero:'9h8h',seed:7246159+i,training_seed:42,answer};
    delete changed.inspect;
    add('answer',changed);
    if([0,2,4].includes(i)) add('range',{...q,hero:'AdQs',seed:405843+i,training_seed:42,
      adaptive:true,inspect:true,range_samples:256});
  }
  for(const [id,kind,patch] of [
    [small[0],'implicit_training',{seed:71}],[small[1],'explicit_training',{training_seed:71}],
    [small[2],'new_price',{include_to:20}],[small[1],'new_history',{history:[{action:'raise_to',to:25}]}]
  ]) list.push({id,kind,hit:false,request:{...base(id),...patch}});
  return list;
}

async function collect(binary,library,meta,rows,samples,extended){
  const records=[],tables={},models={};
  await withServer(binary,['--no-preflop-library'],async live=>{
    await withServer(binary,['--preflop-library',library],async disk=>{
      await catalog(live,[]);
      await catalog(disk,rows);
      for(const {id,kind,request,hit} of trials(meta.tier,samples,extended)){
        const a=await measure(live,request,false);
        const b=await measure(disk,request,hit);
        eq(a.model,b.model,id+' '+kind);
        records.push({id,kind,request,disabled:a.info,enabled:b.info});
        const {table,...body}=a.model;
        const hash=fingerprint(table);
        tables[hash]=table;
        models[a.info.sha256]={table:hash,body};
        if(kind==='first'||!hit||kind==='range')
          console.log(id,kind,'match',a.info.elapsed_ms,b.info.elapsed_ms);
      }
    });
  });
  return {format:'preflop_library_parity_v2',extended,records,evidence:{tables,models}};
}

function median(values){
  const ordered=values.sort((a,b)=>a-b);
  return (ordered[Math.floor(values.length/2)]+ordered[Math.floor((values.length-1)/2)])/2;
}
function summarize(data){
  const {records,library:meta,samples,extended,evidence:{tables,models}}=data;
  eq(data.format,'preflop_library_parity_v2');
  eq(meta.public_sha256,PUBLIC_DIGEST[meta.tier]);
  for(const hash of [data.binary_sha256,meta.index_sha256]) assert(/^[0-9a-f]{64}$/.test(hash));
  const plan=trials(meta.tier,samples,extended);
  eq(records.length,plan.length);
  eq(new Set(Object.keys(tables)),new Set(Object.values(models).map(v=>v.table)));
  for(const [hash,table] of Object.entries(tables)) eq(hash,fingerprint(table));
  eq(new Set(Object.keys(models)),new Set(records.map(r=>r.disabled.sha256)));
  const trained=new Map();
  for(const [i,{id,kind,hit,request:q}] of plan.entries()){
    const row=records[i];
    eq([row.id,row.kind,row.request],[id,kind,q]);
    const key=row.disabled.sha256;
    const {table,body}=models[key];
    const model={...body,table:tables[table]};
    assert(!('elapsed_ms' in model) && !('policy_source' in model));
    eq(fingerprint(model),key);
    eq(row.enabled.sha256,key);
    for(const side of ['disabled','enabled']){
      const info=row[side];
      eq(info.source,hit && side==='enabled'?'library':null);
      assert(info.http_ns>0 && Number.isFinite(info.elapsed_ms) && info.elapsed_ms>=0);
    }
    eq(model.training_seed,q.training_seed??q.seed);
    eq(model.seed,q.seed);
    eq(model.train_samples,65536);
    eq(model.adjustment_per_class,256);
    if(kind==='range'){checkRange(q,model,trained.get(id));continue;}
    if(kind==='first') trained.set(id,model.table);
    if(hit) eq(trained.get(id),model.table);
    else assert.notDeepEqual(trained.get(id),model.table);
    checkPolicy(q,model);
  }
  const timings={};
  for(const kind of ['first','suits','answer','range']){
    const group=records.filter(r=>r.kind===kind);
    timings[kind]={};
    for(const side of ['disabled','enabled']) timings[kind][side]={
      median_http_ms:median(group.map(r=>r[side].http_ns))/1e6,
      median_model_ms:median(group.map(r=>r[side].elapsed_ms))
    };
  }
  const hits=plan.filter(t=>t.hit).length;
  return {positions:trained.size,comparisons:records.length,hits,misses:plan.length-hits,
    ranges:plan.filter(t=>t.kind==='range').length,range_samples:256,timings,measured_sha256:fingerprint(records)};
}
await run(collect,summarize,true);
