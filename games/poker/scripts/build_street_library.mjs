/** Resume or create the 80 paired public exercises. Compare every range,
 * strategy and value with the published curriculum before accepting a save. */
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,statfsSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {argumentsWithOnly} from '../packaging/street_pack.mjs';
import {sha256} from '../packaging/archive.mjs';
import {catalog,checked,digest,encode,projection} from './curriculum.mjs';
import {LIB,api,exercise,job} from './practice.mjs';
import {withServer} from './build_preflop_library.mjs';
import {publicLine,PAIRED} from './practice_catalog.mjs';

const {binary,work,only}=argumentsWithOnly(['binary','work']);
assert(binary && work,'Supply --binary and --work');
const directory=resolve(work,'generation'),logs=resolve(work,'build');
for(const dir of [directory,logs]) mkdirSync(dir,{recursive:true});
const source=await sha256(binary);
const lines=new Set(Object.keys(PAIRED).map(name=>publicLine(name)));
assert.equal(lines.size,Object.keys(PAIRED).length);
const refs=new Map();
for(const ref of catalog()) if(ref.paired && only.includes(ref.name)) refs.set(ref.name,ref);
const flags=['--no-preflop-library','--high-memory','--practice-library',directory];
await withServer(binary,flags,async url=>{
  const {version}=await api(url,'/api/health');
  const {entries}=await api(url,LIB);
  const present=new Map(entries.map(e=>[e.line,e]));
  assert(present.size===entries.length && entries.every(e=>lines.has(e.line)),'Unrelated library');
  const priority=name=>Number(!name.split('_')[1].startsWith('Ts9'));
  only.sort((a,b)=>priority(a)-priority(b)||a.localeCompare(b,'en'));
  for(const [i,name] of only.entries()){
    const ref=refs.get(name);
    const {line,request}=await exercise(url,name);
    assert.equal(line,ref.row.info.line,'Preflop book changed');
    assert.deepEqual(request,{...ref.request,save_checkpoint:true},'Preflop range changed');
    let row=present.get(line),seconds=null;
    if(!row){
      const {bavail,bsize}=statfsSync(directory);
      assert(bavail*bsize>2*2**30,'Low disk space');
      const save=await job(url,request);
      projection(ref,ref.request,save.result);
      row=await api(url,save.path+'/practice',{line});
      seconds=save.seconds;
    }
    const first=await api(url,LIB+'/flop',{entry:row.entry,line,runout:[]});
    assert.deepEqual(first.request,request);
    projection(ref,ref.request,first.result);
    assert.equal(first.result.iterations,row.iterations);
    assert(/^[a-f0-9]{32}$/.test(row.entry));
    checked(join(directory,row.entry+'.seek'),112<<20);
    const file=join(logs,name+'.json');
    if(seconds!==null || !existsSync(file)){
      writeFileSync(file,encode({case:name,original_entry:row.entry,bytes:row.bytes,
        source_sha256:seconds===null?null:source,solver:seconds===null?null:version,
        seconds,nodes_sha256:digest(encode(first.result.nodes))}));
    }
    console.log(i+1,name,row.bytes,seconds??'verified');
  }
},300000);
