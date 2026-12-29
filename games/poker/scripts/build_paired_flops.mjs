/** Reproduce the two 40-board curricula, checking the complete solved strategy. */
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {sha256} from '../packaging/archive.mjs';
import {withServer} from './build_preflop_library.mjs';
import {BOOK,BOARDS,PAIRED} from './practice_catalog.mjs';
import {api,exercise,job,scoring} from './practice.mjs';
import {asset,catalog,digest,encode,INDEX_SHA,PAIRED_SHA,projection,rawNumbers} from './curriculum.mjs';

const {values:args,positionals}=parseArgs({allowPositionals:true,options:{
  binary:{type:'string'},work:{type:'string'},publish:{type:'boolean'},only:{type:'string',multiple:true}
}});
assert(!positionals.length||args.only);
mkdirSync(args.work,{recursive:true});
const refs=new Map([...catalog()].filter(r=>r.paired).map(r=>[r.name,r]));
const source=await sha256(args.binary);
const names=args.only?[...args.only,...positionals]:Object.keys(PAIRED);
assert(names.every(name=>refs.has(name)));
await withServer(args.binary,['--no-preflop-library','--high-memory'],async url=>{
  const {version}=await api(url,'/api/health');
  for(const name of names){
    const ref=refs.get(name);
    const path=join(args.work,name+'.flop'),meta=join(args.work,name+'.json');
    if(existsSync(path) && existsSync(meta)){
      const old=JSON.parse(readFileSync(meta));
      assert(old.binary_sha256===source && old.sha256===ref.row.sha256 && readFileSync(path).equals(ref.raw));
      continue;
    }
    const {line,request}=await exercise(url,name);
    assert.equal(line,ref.row.info.line);
    delete request.save_checkpoint;
    const {result,seconds}=await job(url,request,{timeout:900});
    const raw=projection(ref,request,result);
    const row={case:name,sha256:digest(raw),nodes_sha256:digest(encode(rawNumbers(raw)[2].nodes)),
      version,binary_sha256:source,backend:result.backend,seconds,iterations:result.iterations,
      mean_gap_pct:result.mean_gap_pct,scoring:scoring(request,result,request.board)};
    writeFileSync(path,raw);
    writeFileSync(meta,encode(row));
    console.log(name,row.backend,seconds,row.iterations,row.mean_gap_pct);
  }
});

if(args.publish){
  const chunks=[],rows=[],manifest=[];
  for(const [name,ref] of refs){
    const raw=readFileSync(join(args.work,name+'.flop'));
    const row=JSON.parse(readFileSync(join(args.work,name+'.json')));
    const [,request,result]=JSON.parse(raw);
    assert(raw.equals(ref.raw) && row.case===name && row.sha256===digest(raw) && row.binary_sha256===source);
    assert.equal(row.nodes_sha256,digest(encode(rawNumbers(raw)[2].nodes)));
    for(const k of ['iterations','backend','mean_gap_pct']) assert.equal(row[k],result[k]);
    assert.deepEqual(row.scoring,scoring(request,result,request.board));
    chunks.push(raw);rows.push(row);manifest.push(ref.row);
  }
  const data=Buffer.concat(chunks),index=encode(manifest);
  assert.equal(digest(data),PAIRED_SHA);
  assert.equal(digest(index),INDEX_SHA);
  assert(data.equals(asset('pairs.bin')) && index.equals(asset('pairs.json')));
  // The source assets are immutable. Publish the independently verified copy
  // and new solver provenance together in the caller's work directory.
  writeFileSync(join(args.work,'pairs.bin'),data);
  writeFileSync(join(args.work,'pairs.json'),index);
  const report={solver:rows[0].version,binary_sha256:source,book:BOOK,boards:BOARDS,count:rows.length,bytes:data.length,
    sha256:digest(data),index_sha256:digest(index),seconds:Number(rows.reduce((t,r)=>t+r.seconds,0).toFixed(3)),
    max_mean_gap_pct:Math.max(...rows.map(r=>r.mean_gap_pct)),entries:rows};
  writeFileSync(join(args.work,'reproduction.json'),JSON.stringify(report,null,2)+'\n');
  console.log('Published',data.length,'bytes',digest(data));
}
