/** Attach fresh saves to published exercise IDs after matching every decision,
 * value and range. Work in a new directory and leave all source saves intact. */
import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {basename,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {sha256} from './archive.mjs';
import {publish} from './stored.mjs';
import {catalog,checked,digest,encode,index,MAGIC,projection} from '../scripts/curriculum.mjs';
import {PAIRED} from '../scripts/practice_catalog.mjs';

const hex=bytes=>{
  assert(Array.isArray(bytes) && bytes.length===32 && bytes.every(n=>Number.isInteger(n) && n>=0 && n<=255));
  return Buffer.from(bytes).toString('hex');
};

export function bind(ref,record,raw){
  const item=structuredClone(record);
  const {info}=item;
  assert.equal(digest(raw),hex(item.flop.sha256),'Projection checksum mismatch');
  assert.equal(hex(item.sha256),ref.archive,'Unexpected checkpoint');
  if(!ref.paired){
    assert.deepEqual(info,{...ref.row.info,bytes:info.bytes});
    assert(raw.equals(ref.raw),'Unknown legacy exercise');
    return {item,raw};
  }
  const [key,request,result]=JSON.parse(raw);
  assert(key===info.entry && /^[a-f0-9]{32}$/.test(key) && raw.subarray(0,36).toString()==='["'+key+'",');
  assert.deepEqual(info,{...ref.row.info,entry:key,bytes:info.bytes});
  projection(ref,request,result);
  info.entry=ref.key;
  const bound=Buffer.concat([Buffer.from('["'+ref.key),raw.subarray(34)]);
  assert.deepEqual(JSON.parse(bound),[ref.key,request,result]);
  item.flop.sha256=[...Buffer.from(digest(bound),'hex')];
  return {item,raw:bound};
}

export function parts(folder,record){
  const {info,flop,seek,sha256}=record;
  assert(flop && seek,'Missing projection or branch index');
  return [['flop',flop,64<<20],['seek',seek,112<<20],['rrcp',{bytes:info.bytes,sha256},10*2**30]]
    .map(([ext,meta,max])=>{
      assert(Number.isSafeInteger(meta.bytes));
      const source=checked(join(folder,info.entry+'.'+ext),max,meta.bytes);
      return {file:'practice-library/'+basename(source),source,checksum:hex(meta.sha256),ext};
    });
}

export async function metadata(folder){
  const source=join(folder,'practice.rri');
  const license=fileURLToPath(new URL('../LICENSE',import.meta.url));
  return [
    {file:'practice-library/practice.rri',source,checksum:await sha256(source)},
    {file:'LICENSE',source:license,checksum:await sha256(license)}
  ];
}

async function assemble({paired,previous,directory,only}){
  const target=resolve(directory);
  assert(!existsSync(target),'Choose a new directory');
  const fresh=index(paired),old=previous && index(previous);
  mkdirSync(dirname(target),{recursive:true});
  const temp=mkdtempSync(join(dirname(target),'assemble-'));
  const build=join(temp,'practice-library');
  try{
    mkdirSync(build);
    const records=[];
    for(const ref of catalog()){
      if(ref.paired?!only.includes(ref.name):!old) continue;
      const record=(ref.paired?fresh:old).get(ref.row.info.line);
      assert(record,'Missing public exercise '+ref.name);
      const [flop,...archives]=parts(ref.paired?paired:previous,record);
      const {item,raw}=bind(ref,record,readFileSync(flop.source));
      writeFileSync(join(build,ref.key+'.flop'),raw,{flag:'wx'});
      for(const {source,ext,checksum} of archives){
        const dest=join(build,ref.key+'.'+ext);
        copyFileSync(source,dest);
        assert.equal(await sha256(dest),checksum,ref.name+' '+ext);
      }
      records.push(item);
      console.log(records.length,'bound',ref.key);
    }
    const payload=encode({records,garbage:null});
    writeFileSync(join(build,'practice.rri'),Buffer.concat([MAGIC,Buffer.from(digest(payload),'hex'),payload]));
    assert.equal(index(build).size,records.length);
    renameSync(build,target);
  }finally{rmSync(temp,{recursive:true,force:true});}
}

async function pack({directory,archive,only,previous}){
  const records=index(directory);
  const inputs=await metadata(directory);
  for(const ref of catalog()){
    if(ref.paired?!only.includes(ref.name):!previous) continue;
    const record=records.get(ref.row.info.line);
    assert(record,'Missing public exercise '+ref.name);
    const [flop,...archives]=parts(directory,record);
    assert.deepEqual(bind(ref,record,readFileSync(flop.source)).item,record,'Unbound projection');
    inputs.push(flop,...archives.map(file=>({...file,projection:ref.row.sha256})));
    records.delete(ref.row.info.line);
  }
  assert.equal(records.size,0,'Unexpected exercises in the index');
  await publish(archive,inputs,true);
}

export function argumentsWithOnly(options){
  const args=process.argv.slice(2);
  const start=args.indexOf('--only');
  const only=[];
  if(start>=0){
    args.splice(start,1);
    while(start<args.length && !args[start].startsWith('--')) only.push(args.splice(start,1)[0]);
    assert(only.length && only.every(name=>Object.hasOwn(PAIRED,name)) && only.length===new Set(only).size,'Unknown or duplicate exercise');
  }
  const {values}=parseArgs({args,options:Object.fromEntries(options.map(k=>[k,{type:'string'}]))});
  return {...values,only:start>=0?only:Object.keys(PAIRED),subset:start>=0};
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const args=argumentsWithOnly(['directory','paired','previous','archive']);
  assert(args.directory && (args.paired||args.archive),'Supply --directory with --paired to assemble or --archive to package');
  if(args.paired) await assemble(args);
  if(args.archive) await pack({...args,previous:args.previous||(!args.paired && !args.subset)});
}
