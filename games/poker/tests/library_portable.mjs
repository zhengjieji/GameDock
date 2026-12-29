/** Capture identical on-disk fits on three native targets. Compare decoded
 * outputs exactly, including signed zero, without timing fields. */
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {machine,release} from 'node:os';
import {resolve} from 'node:path';
import {isDeepStrictEqual,parseArgs} from 'node:util';
import {sha256} from '../packaging/archive.mjs';
import {PUBLIC_DIGEST,withServer} from '../scripts/build_preflop_library.mjs';
import {catalog,fingerprint,measure,read,readIndex,serialize} from './library_common.mjs';
import {PANEL,expand,leader,pack,pairs,plan,validate} from './library_quality.mjs';

const FORMAT='preflop_library_portable_v2',TARGETS=['windows','linux-gnu','linux-musl'];
const eq=assert.deepEqual;
const load=path=>read(readFileSync(path));
const valid=h=>assert(/^[0-9a-f]{64}$/.test(h));
async function identify(binary){
  const data=readFileSync(binary);
  let target;
  if(process.platform==='win32'){
    assert.equal(data.toString('ascii',0,2),'MZ');
    target='windows';
  }else{
    assert(process.platform==='linux' && data.toString('ascii',0,4)==='\x7fELF');
    if(data.includes('GLIBC_') && data.includes('ld-linux-')) target='linux-gnu';
    else{
      assert(data.includes('musl') && !data.includes('GLIBC_'));
      target='linux-musl';
    }
  }
  return {target,machine:machine(),system:target==='windows'?'Windows':'Linux',release:release(),binary_sha256:await sha256(binary)};
}
async function libraryIdentity(folder){
  const {meta,rows}=readIndex(folder);
  const policies={};
  for(const {spot,key,bytes,sha256:checksum} of load(resolve(folder,'library.json')).entries){
    if(!PANEL.includes(spot.id)) continue;
    valid(key);
    const file=resolve(folder,key+'.rrpf');
    assert(readFileSync(file).length===bytes && await sha256(file)===checksum);
    policies[spot.id]=checksum;
  }
  eq(new Set(Object.keys(policies)),new Set(PANEL));
  return {library:{...meta,policies},rows};
}
const questions=samples=>plan(samples).map(({id,choices,request,seeds})=>({id,choices,request:{...request,seed:seeds[0]}}));
async function capture(binary,folder,samples){
  const host=await identify(binary);
  const {library,rows}=await libraryIdentity(folder);
  const cases=[],evidence={};
  await withServer(binary,['--preflop-library',resolve(folder)],async url=>{
    await catalog(url,rows);
    for(const spec of questions(samples)){
      const {info,model}=await measure(url,spec.request,true);
      evidence[info.sha256]=pack(model);
      cases.push({...spec,source:info.source,sha256:info.sha256});
    }
  },120000);
  eq(host,await identify(binary));
  eq(library,(await libraryIdentity(folder)).library);
  return {format:FORMAT,samples,library,captures:[{host,cases}],evidence};
}
function compare(left,right){
  const fields={};
  function observe(name,at,a,b){
    assert(Number.isFinite(a) && Number.isFinite(b));
    const row=fields[name]??={count:0,unequal:0,max_abs:0};
    row.count++;
    if(!Object.is(a,b)){
      row.unequal++;
      const diff=Math.abs(a-b);
      if(!row.example || diff>row.max_abs) Object.assign(row,{max_abs:diff,example:{at,left:a,right:b}});
    }
  }
  function vector(name,label,a,b){
    eq(a.length,b.length);
    a.forEach((v,i)=>observe(name,[...label,i],v,b[i]));
  }
  const changed_models=[];
  let changed_ev_leader=0,changed_ev_ranking=0;
  for(const id of PANEL){
    const a=left[id],b=right[id];
    if(!isDeepStrictEqual(a,b)) changed_models.push(id);
    for(const k of ['frequencies','ev']) vector('range_'+k,[id],a[k],b[k]);
    observe('range_mix_ev',[id],a.mix_ev,b.mix_ev);
    const reps=a.representative_indices.filter((j,i)=>i===j);
    for(const [index,x] of a.table.entries()){
      const y=b.table[index],key=[id,x.class];
      eq(x.class,y.class);
      for(const k of ['reach','mix_ev','mix_se']) observe(k,key,x[k],y[k]);
      for(const k of ['frequencies','before_adjustment','ev','se']) vector(k,key,x[k],y[k]);
      for(const [i,row] of x.difference_se.entries())
        vector('difference_se',[...key,i],row.slice(0,i),y.difference_se[i].slice(0,i));
      const [u,v]=[x,y].map(row=>reps.map(i=>row.ev[i]));
      if(pairs(u.length).some(([i,j])=>Math.sign(u[i]-u[j])!==Math.sign(v[i]-v[j]))) changed_ev_ranking++;
      if(leader({ev:u})!==leader({ev:v})) changed_ev_leader++;
    }
  }
  return {changed_models,classes:169*PANEL.length,changed_ev_leader,changed_ev_ranking,fields};
}
function summarize(doc){
  const {library:meta,evidence,samples}=doc;
  assert(doc.format===FORMAT && meta.public_sha256===PUBLIC_DIGEST[meta.tier]);
  eq(new Set(Object.keys(meta.policies)),new Set(PANEL));
  const models={},used=new Set(),binaries=new Set();
  for(const {host,cases} of doc.captures){
    const {target,binary_sha256}=host;
    assert(TARGETS.includes(target) && !(target in models) && !binaries.has(binary_sha256));
    eq(host.system,target==='windows'?'Windows':'Linux');
    binaries.add(binary_sha256);
    models[target]={};
    eq(cases.length,PANEL.length);
    for(const [i,spec] of questions(samples).entries()){
      const {source,sha256,...input}=cases[i];
      eq(input,spec);
      valid(sha256);
      const {fit,values}=evidence[sha256];
      validate({...spec,fit},{info:{source,sha256},values},spec.request.seed);
      models[target][spec.id]=expand(fit,values);
      used.add(sha256);
    }
  }
  for(const hash of [...binaries,meta.index_sha256,...Object.values(meta.policies)]) valid(hash);
  const targets=Object.keys(models);
  assert([1,3].includes(targets.length));
  eq(used,new Set(Object.keys(evidence)));
  const results={};
  if(targets.length===3) for(const [i,j] of pairs(3)){
    const a=TARGETS[i],b=TARGETS[j];
    results[a+'_vs_'+b]=compare(models[a],models[b]);
  }
  return {capture_sha256:fingerprint(doc),targets,policy_hits:targets.length*PANEL.length,unique_models:used.size,pairs:results,
    notes:['EV and standard errors use chips. Paired errors count one triangle.',
      'Rankings merge equivalent bets. The first maximum wins exact ties.']};
}
function verify(path){
  const {summary,...doc}=load(path);
  eq(summary,summarize(doc));
  return doc;
}
function merge(paths){
  const reports=paths.map(verify);
  const {library,samples}=reports[0];
  const captures=[],evidence={};
  for(const doc of reports){
    eq(doc.captures.length,1);
    eq(doc.library,library);
    eq(doc.samples,samples);
    captures.push(...doc.captures);
    Object.assign(evidence,doc.evidence);
  }
  captures.sort((a,b)=>TARGETS.indexOf(a.host.target)-TARGETS.indexOf(b.host.target));
  return {format:FORMAT,library,samples,captures,evidence};
}
const {values:args,positionals}=parseArgs({allowPositionals:true,options:{
  binary:{type:'string'},compare:{type:'boolean'},verify:{type:'string'},
  library:{type:'string'},output:{type:'string'},samples:{type:'string'}
}});
assert.equal([args.binary,args.compare,args.verify].filter(Boolean).length,1);
assert.equal(positionals.length,args.compare?3:0);
if(!args.binary) assert(!args.library && !args.samples);
if(args.binary) assert(args.library && args.output);
if(args.verify) assert(!args.output);
const doc=args.binary?await capture(args.binary,args.library,Number(args.samples??256)):args.compare?merge(positionals):verify(args.verify);
const summary=summarize(doc);
if(args.output) writeFileSync(args.output,serialize({...doc,summary})+'\n',{flag:'wx'});
console.log(JSON.stringify(summary,null,2));
