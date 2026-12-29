/** Publish only deterministic public prompts and their verified records. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {constants,copyFileSync,lstatSync,mkdirSync,readFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {generate} from '../scripts/build_preflop_library.mjs';
import {compress,inspect,scratch,sha256} from './archive.mjs';

const digest=data=>createHash('sha256').update(data).digest('hex');
export function members(source){
  const index=join(source,'library.json');
  const metadata=lstatSync(index);
  assert(metadata.isFile() && metadata.size<=48<<20,'Invalid index');
  const data=JSON.parse(readFileSync(index));
  const {entries}=data;
  assert.deepEqual(data,{version:1,training_seed:42,train_samples:65536,
    model:'riverroom-nlhe-adaptive-v27-r2',entries},'Unexpected library model');
  const tier=({32:'small',256:'standard',2560:'full'})[entries.length];
  assert(tier,'Expected a published panel');
  const expected=generate(tier);
  const paths=new Map([['library.json',index]]);
  for(const [i,row] of entries.entries()){
    assert.deepEqual(Object.keys(row).sort(),['bytes','cells','key','sha256','spot']);
    assert.deepEqual(row.spot,expected[i],'Unexpected position at '+i);
    assert(Number.isSafeInteger(row.cells) && row.cells>=0 && /^[0-9a-f]{64}$/.test(row.key));
    const name=row.key+'.rrpf',file=join(source,name);
    const info=lstatSync(file);
    assert(!paths.has(name) && info.isFile() && info.size===row.bytes && row.bytes>72 && row.bytes<=(64<<20)+72,name);
    const blob=readFileSync(file);
    assert(blob.subarray(0,8).equals(Buffer.from('RRPF\0\0\0\x01')),name);
    assert.equal(blob.subarray(8,40).toString('hex'),row.key,name);
    assert.equal(blob.subarray(40,72).toString('hex'),digest(blob.subarray(72)),name);
    assert.equal(digest(blob),row.sha256,name);
    paths.set(name,file);
  }
  return paths;
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {positionals:[source,output],values:{verify}}=parseArgs({allowPositionals:true,options:{verify:{type:'boolean'}}});
  assert(output?.endsWith('.zip'),'Expected source directory and output.zip');
  const paths=members(source);
  const name='preflop-library';
  if(!verify) scratch(tmpdir(),'pokerlab-pack-',cwd=>{
    mkdirSync(join(cwd,name));
    for(const [key,path] of paths) copyFileSync(path,join(cwd,name,key));
    const packed=join(cwd,'pack.zip');
    compress(cwd,name,packed);
    copyFileSync(packed,output,constants.COPYFILE_EXCL);
  });
  inspect(resolve(output),name,list=>{
    assert.deepEqual(new Set(list.keys()),new Set(paths.keys()));
    for(const [key,path] of paths) assert(readFileSync(list.get(key)).equals(readFileSync(path)),key);
  });
  console.log(JSON.stringify({records:paths.size-1,bytes:statSync(output).size,
    sha256:await sha256(output),index_sha256:await sha256(paths.get('library.json'))}));
}
