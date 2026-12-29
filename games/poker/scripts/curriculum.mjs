import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {PACK,publicLine,CATALOG,PAIRED} from './practice_catalog.mjs';

export const LEGACY_SHA='d921edf716bb60a5263dacce8a42e292a654f3caa72d2b95c1352e1f8baa2589';
export const PAIRED_SHA='015766ef3a2907b347d6f6ce9f904d67e88123bc3aca9207caeef9d06f058039';
export const INDEX_SHA='c5c29e3293bacc002c6e716bd43f260fa1721a27657668860fdc5a4587b1071f';
export const RESPONSES_SHA='c6137a515240399a8cba69d8609dd7f363456b1eaaf7181453dfd5fd57b8e26c';
export const MAGIC=Buffer.from('RRPI\x01\r\n\x1a');
export const RESPONSE_MAGIC=Buffer.from('RRBR\x01\r\n\x1a');
export const digest=data=>createHash('sha256').update(data).digest('hex');
export const asset=name=>readFileSync(new URL(name,PACK));
export function checked(path,bound,size){
  const st=lstatSync(path);
  assert(st.isFile() && st.size>0 && st.size<=bound && (size===undefined||size===st.size),path);
  return path;
}
export function index(folder){
  const raw=readFileSync(checked(join(folder,'practice.rri'),8<<20));
  assert(raw.subarray(0,8).equals(MAGIC));
  assert.equal(digest(raw.subarray(40)),raw.subarray(8,40).toString('hex'));
  const data=JSON.parse(raw.subarray(40));
  for(const field of ['garbage','garbage_flop','garbage_seek']) assert(!data[field]||data[field].length===0);
  const records=new Map(),ids=new Set();
  for(const item of data.records){
    const {entry,line}=item.info;
    assert(/^[a-f0-9]{32}$/.test(entry) && !ids.has(entry) && !records.has(line));
    ids.add(entry);
    records.set(line,item);
  }
  return records;
}

// Preserve the historical public archive's decimal and exponent spellings so
// its hashes are reproducible even for integral strategy weights and zero EV.
function decimal(n){
  assert(Number.isFinite(n));
  if(Object.is(n,-0)) return '-0.0';
  if(n && (Math.abs(n)<1e-4||Math.abs(n)>=1e16)) return n.toExponential().replace(/e([+-])(\d)$/,'e$10$2');
  return Number.isInteger(n)?n+'.0':String(n);
}
export function rawNumbers(source){
  return JSON.parse(source,(_key,value,context)=>{
    if(typeof value!=='number') return value;
    return JSON.rawJSON(/[.eE]/.test(context.source)?decimal(value):context.source);
  });
}
export function encode(value){
  return Buffer.from(JSON.stringify(value,(_,v)=>{
    if(typeof v==='number' && !Number.isInteger(v)) return JSON.rawJSON(decimal(v));
    if(!v || typeof v!=='object' || Array.isArray(v) || JSON.isRawJSON(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]]));
  }).replace(/[\u007f-\uffff]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')));
}

export function* catalog(){
  const refs=asset('responses.bin');
  assert(refs.subarray(0,8).equals(RESPONSE_MAGIC));
  assert.equal(digest(refs),RESPONSES_SHA);
  let at=8;
  const archives=new Set(),lines=new Set(),ids=new Set();
  for(const [dataFile,indexFile,hash,labels] of [
    ['flops.bin','manifest.json',LEGACY_SHA,CATALOG],['pairs.bin','pairs.json',PAIRED_SHA,PAIRED]
  ]){
    const data=asset(dataFile),metadata=asset(indexFile);
    assert.equal(digest(data),hash);
    if(labels===PAIRED) assert.equal(digest(metadata),INDEX_SHA);
    const rows=JSON.parse(metadata);
    const names=Object.keys(labels);
    assert.equal(rows.length,names.length);
    let start=0;
    for(const [i,row] of rows.entries()){
      const name=names[i],info=row.info;
      assert.equal(info.line,publicLine(name),name);
      assert(!lines.has(info.line) && !ids.has(info.entry));
      ids.add(info.entry);lines.add(info.line);
      const raw=data.subarray(start,start+info.bytes);
      assert.equal(raw.length,info.bytes);
      assert.equal(digest(raw),row.sha256);
      if(labels===PAIRED) assert.equal(digest(info.line).slice(0,32),info.entry);
      const [key,request,result]=JSON.parse(raw);
      assert.equal(key,info.entry);
      assert(!('flop_quality' in result) && !('save_checkpoint' in request));
      start+=raw.length;
      const initial=refs.toString('hex',at+32,at+64),archive=refs.toString('hex',at+64,at+96);
      assert.equal(row.sha256,refs.toString('hex',at,at+32));
      assert(!archives.has(archive) && initial!=='0'.repeat(64));
      archives.add(archive);
      const length=refs.readUInt32LE(at+96);
      at+=100;
      assert(length && at+length<=refs.length);
      const vectors=refs.subarray(at,at+length);
      at+=length;
      yield {name,row,raw,key,request,result,archive,initial,vectors,paired:labels===PAIRED};
    }
    assert.equal(start,data.length);
  }
  assert(archives.size===120 && refs.length===at);
}

export function decodeQuality(result,bytes){
  let pos=0;
  const read=()=>{const v=bytes.readDoubleLE(pos);pos+=8;assert(Number.isFinite(v));return v;};
  const quality={};
  for(const n of result.nodes){
    const {actor,board,source_id}=n;
    const oop_gain=read(),ip_gain=read();
    assert(oop_gain>=0 && ip_gain>=0);
    if(n.id===0) assert(Math.abs(oop_gain+ip_gain-result.gap)<1e-7);
    const rows=n.combos.map(hand=>{
      if(!hand.reach) return null;
      const own=read();
      assert(own>=0 && own<=1);
      return [hand.combo,own,...n.actions.map(read)];
    });
    quality[n.id]={actor,board,source_id,rows,oop_gain,ip_gain};
  }
  assert.equal(pos,bytes.length);
  return quality;
}
export function encodeQuality(result,quality){
  assert.deepEqual(Object.keys(quality),result.nodes.map(n=>String(n.id)),'incomplete flop');
  const values=[];
  for(const n of result.nodes){
    const q=quality[n.id];
    assert.deepEqual(Object.keys(q).sort(),['actor','board','ip_gain','oop_gain','rows','source_id']);
    for(const k of ['actor','board','source_id']) assert.deepEqual(q[k],n[k]);
    const gains=[q.oop_gain,q.ip_gain];
    assert(gains.every(v=>Number.isFinite(v)&&v>=0));
    if(n.id===0) assert(Math.abs(gains[0]+gains[1]-result.gap)<1e-7);
    values.push(...gains);
    assert.equal(q.rows.length,n.combos.length);
    let total=0;
    for(const [i,h] of n.combos.entries()){
      if(!h.reach){assert.equal(q.rows[i],null);continue;}
      const [label,own,...br]=q.rows[i];
      assert(label===h.combo && Number.isFinite(own) && own>=0 && own<=1 && !h.locked);
      assert(br.length===h.action_ev.length && br.every((v,j)=>Number.isFinite(v) && v>=h.action_ev[j]-1e-8));
      total+=h.reach*(Math.max(...br)-h.ev);
      values.push(own,...br);
    }
    assert(Math.abs(total-q[n.actor+'_gain'])<1e-7);
  }
  const bytes=Buffer.alloc(values.length*8);
  values.forEach((v,i)=>bytes.writeDoubleLE(v,8*i));
  return bytes;
}

export function projection(reference,request,result){
  assert.deepEqual(request,reference.request,'Request differs from the published lesson');
  const {flop_quality,...profile}=result;
  assert(Number.isFinite(profile.gpu?.setup_ms)&&profile.gpu.setup_ms>=0);
  profile.gpu={...profile.gpu,setup_ms:reference.result.gpu.setup_ms};
  for(const key of new Set([...Object.keys(profile),...Object.keys(reference.result)])){
    assert.deepEqual(profile[key],reference.result[key],'Unexpected '+key);
  }
  if(flop_quality!==undefined) assert(encodeQuality(profile,flop_quality).equals(reference.vectors),'flop_quality');
  // Rebuild the projection from the new solve. The original wire format
  // distinguishes integer counts from floats with an integral value.
  function wire(v,template){
    if(typeof v==='number') return JSON.rawJSON(/[.eE]/.test(template.rawJSON)?decimal(v):String(v));
    if(Array.isArray(v)) return v.map((item,i)=>wire(item,template[i]));
    if(v && typeof v==='object') return Object.fromEntries(Object.entries(v).map(([k,item])=>[k,wire(item,template[k])]));
    return v;
  }
  const raw=encode(wire([reference.key,request,profile],rawNumbers(reference.raw)));
  assert(raw.equals(reference.raw));
  return raw;
}
