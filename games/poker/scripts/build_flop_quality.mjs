/** Compile response vectors from the Rust flop_export example and a closed library. */
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {parseArgs,promisify} from 'node:util';
import {PACK} from './practice_catalog.mjs';
import {catalog,checked,digest,encodeQuality,index,RESPONSE_MAGIC} from './curriculum.mjs';

const {values:args}=parseArgs({options:{
  directory:{type:'string'},exporter:{type:'string'},output:{type:'string'},workers:{type:'string',default:'2'},
  cache:{type:'string'},write:{type:'boolean'}
}});
const workers=Number(args.workers);
assert(Number.isInteger(workers) && workers>=1 && workers<=4);
const records=index(args.directory);
assert.equal(records.size,120);
const refs=[...catalog()];
if(args.cache) mkdirSync(args.cache,{recursive:true});
const chunks=[];
let next=0;
async function worker(){
  while(next<refs.length){
    const i=next++,ref=refs[i],key=ref.key;
    const record=records.get(ref.row.info.line);
    assert.equal(record.info.entry,key);
    const raw=readFileSync(checked(join(args.directory,key+'.flop'),64<<20,record.flop.bytes));
    assert.equal(digest(raw),Buffer.from(record.flop.sha256).toString('hex'));
    const [saved,query,stored]=JSON.parse(raw);
    assert.equal(saved,key);
    assert.deepEqual(query,ref.request);
    for(const field of ['nodes','iterations','oop_ev','ip_ev','node_count','gap','mean_gap_pct'])
      assert.deepEqual(stored[field],ref.result[field],key+' '+field);
    const cache=args.cache && join(args.cache,key+'.json');
    let stdout;
    if(cache && existsSync(cache)) stdout=readFileSync(cache);
    else{
      ({stdout}=await promisify(execFile)(resolve(args.exporter),[args.directory,key],{maxBuffer:64<<20,windowsHide:true}));
      if(cache) writeFileSync(cache,stdout,{flag:'wx'});
    }
    const doc=JSON.parse(stdout);
    assert.equal(doc.id,key);
    assert.equal(doc.initial,digest(raw));
    assert.equal(doc.archive,Buffer.from(record.sha256).toString('hex'));
    const body=encodeQuality(ref.result,doc.flop_quality);
    const size=Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    chunks[i]=Buffer.concat([Buffer.from(ref.row.sha256+doc.initial+doc.archive,'hex'),size,body]);
  }
}
await Promise.all(Array.from({length:workers},worker));
const output=Buffer.concat([RESPONSE_MAGIC,...chunks]);
const path=args.output??new URL('responses.bin',PACK);
if(args.write) writeFileSync(path,output);
else assert(output.equals(readFileSync(path)),'Different flop response bytes');
console.log(refs.length,'response vectors, SHA256',digest(output));
