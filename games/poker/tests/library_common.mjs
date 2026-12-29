import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {sha256} from '../packaging/archive.mjs';
import {expectedMenu,publicDigest,replay,validate} from '../scripts/build_preflop_library.mjs';
import {checkPolicy} from './library_policy.mjs';

const eq=assert.deepEqual;
const digest=data=>createHash('sha256').update(data).digest('hex');
export const serialize=value=>JSON.stringify(value,(_,v)=>{
  if(Object.is(v,-0)) return JSON.rawJSON('-0');
  if(typeof v==='number') assert(Number.isFinite(v));
  return v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v;
});
export const fingerprint=value=>digest(serialize(value));

// JSON.parse alone silently accepts repeated object keys. Reject ambiguous
// reports and manifests before comparing their decoded values.
export function read(raw){
  const input=raw.toString('utf8');
  const data=JSON.parse(input);
  const fields=[];
  for(const [token] of input.matchAll(/[{}]|"(?:[^"\\]|\\.)*"\s*:?/g)){
    if(token==='{') fields.push(new Set());
    else if(token==='}') fields.pop();
    else if(token.endsWith(':')){
      const key=JSON.parse(token.slice(0,-1));
      assert(!fields.at(-1).has(key),'Duplicate key '+key);
      fields.at(-1).add(key);
    }
  }
  return data;
}

export function readIndex(library){
  const bytes=readFileSync(resolve(library,'library.json'));
  const index=read(bytes);
  const rows=index.entries.map(r=>r.spot);
  const tier=({32:'small',256:'standard',2560:'full'})[rows.length];
  assert(tier,'Expected a complete tier');
  validate(rows,tier);
  assert(index.version===1 && index.training_seed===42 && index.train_samples===65536);
  return {meta:{index_sha256:digest(bytes),public_sha256:publicDigest(rows),model:index.model,tier},rows};
}

export async function post(url,endpoint,query){
  const start=process.hrtime.bigint();
  const response=await fetch(new URL('/api/study/'+endpoint,url),{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(query),signal:AbortSignal.timeout(120000)
  });
  const raw=await response.text();
  const elapsed=Number(process.hrtime.bigint()-start);
  assert.equal(response.status,200,endpoint+' '+raw.slice(0,200));
  return [read(raw),elapsed];
}
export async function catalog(url,rows){
  const [info]=await post(url,'preflop_library',{});
  assert(info.count===rows.length && info.entries.length===rows.length);
  assert(info.training_seed===42 && info.train_samples===65536);
  for(const [i,row] of rows.entries()){
    const {actors,position:{actor,pot}}=replay(row.request);
    eq(info.entries[i],{...row,actors,actor,pot});
  }
}

export async function measure(url,query,hit){
  const [data,http_ns]=await post(url,'preflop_drill',query);
  const {actors,position}=replay(query);
  eq(data.actors,actors);
  eq(data.position,position);
  eq(data.hero,query.hero);
  eq(data.choices,expectedMenu(query,position));
  eq(data.answer,query.answer);
  eq(data.inspected,query.inspect);
  const fit=query.range_samples?data.range_eval:data.adaptive;
  assert(fit && !('adaptive_error' in data),data.adaptive_error||'Missing fit');
  eq(fit.policy_source,hit?'library':undefined);
  if(!query.range_samples){
    const base=data.evaluation??data;
    assert(base.review_ready && base.samples===query.max_samples);
    eq(base.actions.map(({action,to})=>({action,to})),data.choices);
    checkPolicy(query,fit);
  }
  const {elapsed_ms,policy_source,...model}=fit;
  assert(Number.isFinite(elapsed_ms) && elapsed_ms>=0);
  return {info:{http_ns,elapsed_ms,source:policy_source??null,sha256:fingerprint(model)},model};
}

export async function run(collect,summarize,allowExtended=false,defaultSamples=2000){
  const {values:args}=parseArgs({options:{binary:{type:'string'},library:{type:'string'},
    samples:{type:'string'},output:{type:'string'},verify:{type:'string'},extended:{type:'boolean'}}});
  let data,summary;
  if(args.verify){
    assert(!args.output && !args.extended && !args.samples,'Verification is read-only');
    const {summary:saved,...evidence}=read(readFileSync(args.verify));
    data=evidence;
    if(args.binary) eq(data.binary_sha256,await sha256(args.binary));
    if(args.library) eq(data.library,readIndex(args.library).meta);
    summary=summarize(data);
    eq(summary,saved);
  }else{
    const binary=args.binary??process.env.POKERLAB_BIN;
    const samples=Number(args.samples??defaultSamples);
    assert(binary && args.library && Number.isInteger(samples) && samples>=8 && samples<=10000);
    assert(!args.extended||allowExtended);
    const before=await sha256(binary);
    const {meta,rows}=readIndex(args.library);
    const measured=await collect(binary,resolve(args.library),meta,rows,samples,!!args.extended);
    eq(before,await sha256(binary));
    eq(meta,readIndex(args.library).meta);
    data={binary_sha256:before,library:meta,samples,...measured};
    summary=summarize(data);
    if(args.output) writeFileSync(args.output,serialize({...data,summary})+'\n',{flag:'wx'});
  }
  console.log(JSON.stringify(summary));
}
