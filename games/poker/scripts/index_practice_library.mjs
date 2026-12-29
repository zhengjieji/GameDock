import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {withServer} from './build_preflop_library.mjs';
import {LIB,api,elapsed,job} from './practice.mjs';

const {values:args}=parseArgs({options:{
  binary:{type:'string'},directory:{type:'string'},entry:{type:'string',multiple:true},'high-memory':{type:'boolean'}
}});
const folder=resolve(args.directory);
assert(existsSync(resolve(folder,'practice.rri')));
const flags=[args['high-memory']?'--high-memory':'--workstation','--practice-library',folder];
const {entries}=await withServer(args.binary,flags,url=>api(url,LIB));
assert(!args.entry || args.entry.every(id=>entries.some(e=>e.entry===id)));
for(const {entry,line,iterations,bytes} of entries){
  if(args.entry && !args.entry.includes(entry)) continue;
  assert(/^[0-9a-f]{32}$/.test(entry));
  if(existsSync(resolve(folder,entry+'.seek'))){console.log(entry,'already indexed');continue;}
  // Use a clean process for each checkpoint to release the prior optimizer.
  await withServer(args.binary,flags,async url=>{
    const {path,result,seconds}=await job(url,null,{saved:{entry,line,runout:[]}});
    assert.equal(result.iterations,iterations);
    const start=performance.now(),index=await api(url,path+'/practice-index',{entry,line});
    const duration=elapsed(start);
    assert(index.indexed && index.bytes>0);
    assert.deepEqual((await api(url,LIB)).entries,entries);
    console.log(JSON.stringify({entry,line,archive_bytes:bytes,open_s:seconds,index_bytes:index.bytes,index_s:duration}));
  });
}
