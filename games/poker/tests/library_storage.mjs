/** Exercise the shipped CLI against real, interrupted and malformed libraries.
 * The interprocess writer lock is tested by arena-server/tests/library_lock.rs. */
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync,copyFileSync,mkdirSync,readFileSync,readdirSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {scratch} from '../packaging/archive.mjs';

const {values:args}=parseArgs({options:{binary:{type:'string'}}});
const binary=resolve(args.binary||process.env.POKERLAB_BIN);
const eq=assert.deepEqual;
const position=(id,fields={})=>({id,name:'单挑 '+id,request:{players:2,sb:1,bb:2,buy_in:20,history:[],...fields}});
const all=[position('open'),position('custom',{include_to:17}),position('facing',{history:[{action:'all_in'}]})];
const index='library.json';
const digest=raw=>createHash('sha256').update(raw).digest('hex');
const save=(path,data)=>writeFileSync(path,JSON.stringify(data));
function contents(dir){
  return Object.fromEntries(readdirSync(dir).map(file=>{
    const path=join(dir,file);
    return [file,[statSync(path,{bigint:true}).mtimeNs,digest(readFileSync(path))]];
  }));
}

scratch(tmpdir(),'pokerlab-storage-',base=>{
  function cli(fail,...cmd){
    const result=spawnSync(binary,cmd,{cwd:base,encoding:'utf8',timeout:fail?10000:60000,windowsHide:true});
    if(result.error) throw result.error;
    assert.equal(result.status,fail?1:0,cmd.join(' ')+' '+result.stderr);
    if(fail){
      assert(result.stderr.trim() && !result.stderr.includes('panicked') && !result.stdout);
      return;
    }
    return JSON.parse(result.stdout);
  }
  function build(dir,rows,fail=false){
    const manifest=join(base,'public positions.json');
    save(manifest,rows);
    return cli(fail,'--build-preflop-library',manifest,'--preflop-library',dir);
  }
  const verify=(dir,fail=false)=>cli(fail,'--verify-preflop-library',dir);
  const source=join(base,'trained');
  const initial=build(source,all);
  const original=JSON.parse(readFileSync(join(source,index)));
  const entries=original.entries,files=entries.map(r=>r.key+'.rrpf');
  function fresh(name){
    const dir=join(base,name);
    mkdirSync(dir);
    for(const file of [index,...files]) copyFileSync(join(source,file),join(dir,file));
    return dir;
  }
  function report(info,count,reused){
    const sum=k=>entries.slice(0,count).reduce((v,r)=>v+r[k],0);
    const expected={version:1,training_seed:42,train_samples:65536,count,classes:169*count,reused,
      by_players_2_to_9:[count,0,0,0,0,0,0,0],response_cells:sum('cells'),bytes:sum('bytes')};
    for(const [key,value] of Object.entries(expected)) eq(info[key],value,key);
  }
  report(initial,3,0);
  eq(entries.map(r=>r.spot),all);
  eq(new Set(files).size,3);
  for(const [i,e] of entries.entries()){
    const raw=readFileSync(join(source,files[i]));
    eq(raw.length,e.bytes);
    eq(raw.subarray(0,8),Buffer.from('RRPF\0\0\0\x01'));
    eq(raw.subarray(8,40).toString('hex'),e.key);
    eq(raw.subarray(40,72).toString('hex'),digest(raw.subarray(72)));
    eq(digest(raw),e.sha256);
  }
  const readOnly=fresh('readonly');
  writeFileSync(join(readOnly,'0'.repeat(64)+'.rrpf'),'unpublished');
  writeFileSync(join(readOnly,'library.incomplete.tmp'),'unfinished index');
  const before=contents(readOnly);
  try{
    for(const file of Object.keys(before)) chmodSync(join(readOnly,file),0o400);
    chmodSync(readOnly,0o500);
    report(verify(readOnly),3,3);
    eq(contents(readOnly),before);
  }finally{
    chmodSync(readOnly,0o700);
    for(const file of Object.keys(before)) chmodSync(join(readOnly,file),0o600);
  }

  const dir=fresh('corrupt'),first=join(dir,files[0]);
  const raw=readFileSync(first),other=readFileSync(join(dir,files[1]));
  function overwrite(bytes){
    const bad=structuredClone(original);
    Object.assign(bad.entries[0],{bytes:bytes.length,sha256:digest(bytes)});
    save(join(dir,index),bad);
    writeFileSync(first,bytes);
    verify(dir,true);
  }
  const wrongKey=Buffer.from(raw),changed=Buffer.from(raw);
  other.copy(wrongKey,8,8,40);
  changed[changed.length-1]^=1;
  for(const bytes of [raw.subarray(0,-1),changed,wrongKey,other,
    Buffer.concat([raw,Buffer.from('x')]),Buffer.concat([Buffer.from('X'),raw.subarray(1)])]){
    overwrite(bytes);
    const published=readFileSync(join(dir,index));
    build(dir,all,true);
    eq(readFileSync(join(dir,index)),published);
    eq(readFileSync(first),bytes);
  }
  writeFileSync(first,raw);
  for(const [field,value] of Object.entries({version:99,model:'old-model',training_seed:43,train_samples:65535,
    key:'0'.repeat(64),sha256:'0'.repeat(64),cells:entries[0].cells+1,bytes:1,include_to:13,buy_in:23,
    hero:'AsKh',history:[{action:'call',cards:'AsKh'}]})){
    const bad=structuredClone(original);
    const e=bad.entries[0];
    (field in bad?bad:field in e?e:e.spot.request)[field]=value;
    save(join(dir,index),bad);
    verify(dir,true);
  }
  const body=raw.subarray(72);
  const uint=value=>{const b=Buffer.alloc(4);b.writeUInt32LE(value);return b;};
  const float=value=>{const b=Buffer.alloc(8);b.writeDoubleLE(value);return b;};
  for(const [offset,data] of [[3,uint(0xffffffff)],[7,uint(65537)],[11,float(NaN)],[19,float(Infinity)],
    [19+8*body[0],float(-0.25)],[body.length,Buffer.from('extra')],[body.length-1,Buffer.alloc(0)]]){
    const payload=Buffer.concat([body.subarray(0,offset),data,body.subarray(offset+Math.max(1,data.length))]);
    overwrite(Buffer.concat([raw.subarray(0,40),Buffer.from(digest(payload),'hex'),payload]));
  }

  const invalid=fresh('nonregular'),member=join(invalid,files[0]);
  unlinkSync(member);
  verify(invalid,true);
  mkdirSync(member);
  verify(invalid,true);
  const linked=fresh('linked'),link=join(linked,files[0]);
  unlinkSync(link);
  try {
    symlinkSync(join(source,files[0]),link,'file');
    verify(linked,true);
  }catch(e){
    if(process.platform!=='win32'||e.code!=='EPERM') throw e;
    console.warn('Windows denied file symlink creation');
  }
  const edit=fresh('changes'),published=contents(edit);
  for(const rows of [all.slice(0,-1),[...all.slice(0,-1),position('facing',{buy_in:27})],
    [...all,position('copy')],[...all,position('open',{buy_in:27})],
    [...all,position('private',{hero:'AsKh'})],[...all,position('bad',{include_to:3})]]){
    build(edit,rows,true);
    const after=contents(edit);
    delete after['.build.lock'];
    eq(after,published);
  }
  report(verify(edit),3,3);

  const incremental=join(base,'incremental');
  mkdirSync(incremental);
  const [a,b,c]=files;
  copyFileSync(join(source,a),join(incremental,a));
  report(build(incremental,[all[0]]),1,1);
  const saved=readFileSync(join(incremental,index));
  copyFileSync(join(source,b),join(incremental,b));
  writeFileSync(join(incremental,c),'partial');
  build(incremental,all,true);
  eq(readFileSync(join(incremental,index)),saved);
  report(verify(incremental),1,1);
  unlinkSync(join(incremental,c));
  const reused=contents(incremental);
  report(build(incremental,all),3,2);
  report(verify(incremental),3,3);
  eq(readFileSync(join(incremental,index)),readFileSync(join(source,index)));
  for(const key of [a,b]) eq(contents(incremental)[key],reused[key]);
  report(build(incremental,all),3,3);
  console.log('PASS preflop publication, integrity, read-only use, rejected edits and interrupted extension');
});
