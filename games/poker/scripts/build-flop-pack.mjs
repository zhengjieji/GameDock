/** Rebuild and verify the 40 original public flop projections independently
 * of the server's catalog. Without --source this only reads the baked assets. */
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {BENCHMARKS,PACK,publicLine} from './practice_catalog.mjs';
import {LEGACY_SHA,checked,digest,encode,index,rawNumbers} from './curriculum.mjs';

const eq=assert.deepEqual;
function extract(input){
  const chunks=[];
  let start=0,depth=0,quoted=false;
  for(let i=0;i<input.length;i++){
    const byte=input[i];
    if(quoted && byte===92){i++;continue;}
    if(byte===34) quoted=!quoted;
    if(quoted) continue;
    if(byte===91) depth++;
    if(byte===93 && --depth===0){
      chunks.push(input.subarray(start,i+1));
      start=i+1;
    }
  }
  eq(start,input.length);
  return chunks;
}

function describe(row,raw){
  const [id,request,result]=JSON.parse(raw);
  const {entry:info,after:[first]}=row;
  assert(id===info.entry && info.line===publicLine(row.case) && row.flop_available);
  const nodes=result.nodes;
  eq(digest(encode(rawNumbers(raw)[2].nodes)),row.flop_sha256);
  eq(row.flop_sha256,first.sha256);
  for(const [k,v] of Object.entries(row.saved_settings)) eq(request[k],v);
  for(const k of ['board','pot','stack']) eq(request[k],info[k]);
  for(const k of ['oop','ip']) eq(request[k].length,info[k]);
  for(const k of ['iterations','mean_gap_pct']) eq(result[k],info[k]);
  eq(request.export_runout,[]);
  eq(result.export_runout,[]);
  assert(!('save_checkpoint' in request));
  eq(result.node_count,row.nodes);
  eq(nodes[0].pot,info.pot);
  eq(result.exported_nodes,nodes.length);
  eq(nodes.length,first.nodes);
  eq(nodes.reduce((n,node)=>n+node.combos.length,0),first.combos);
  const paths=[[]];
  const spots=nodes.map(({actor,id,board,actions,combos},i)=>{
    assert(id===i && paths[i] && ['oop','ip'].includes(actor));
    eq(board,info.board);
    eq(combos.length,info[actor]);
    for(const a of actions){
      eq(a.runouts,[]);
      if(a.child!==null){
        assert(a.child>i && a.child<nodes.length && !paths[a.child]);
        paths[a.child]=[...paths[i],a.label];
      }
    }
    return {id,actor,path:paths[i],combos:combos.filter(c=>c.reach>0).length};
  });
  return {info:{...info,bytes:raw.length},spots,sha256:digest(raw)};
}

const {values:{source,output,check}}=parseArgs({options:{
  source:{type:'string'},output:{type:'string',default:fileURLToPath(PACK)},check:{type:'boolean'}
}});
assert(source||check,'Supply --source to regenerate or --check to verify');
const report=JSON.parse(readFileSync(new URL('practice-build-0380.json',BENCHMARKS)));
eq(report.length,40);
eq(new Set(report.map(r=>r.entry.entry)).size,40);
let chunks;
if(source){
  const records=index(source);
  eq(records.size,40);
  chunks=report.map(({entry})=>{
    const item=records.get(entry.line);
    eq(item.info,entry);
    assert(/^[a-f0-9]{32}$/.test(entry.entry));
    const raw=readFileSync(checked(join(source,entry.entry+'.flop'),1<<20));
    eq(item.flop,{bytes:raw.length,sha256:[...Buffer.from(digest(raw),'hex')]});
    return raw;
  });
}else chunks=extract(readFileSync(checked(join(output,'flops.bin'),10<<20)));
eq(chunks.length,40);
const data=Buffer.concat(chunks);
eq(digest(data),LEGACY_SHA);
const rows=report.map((r,i)=>describe(r,chunks[i]));
if(!check) mkdirSync(output,{recursive:true});
for(const [name,bytes] of [['flops.bin',data],['manifest.json',encode(rows)]]){
  const path=join(output,name);
  if(check) assert(readFileSync(checked(path,bytes.length)).equals(bytes),path);
  else{
    const previous=lstatSync(path,{throwIfNoEntry:false});
    assert(!previous||previous.isFile(),path);
    if(!existsSync(path)||!readFileSync(path).equals(bytes)) writeFileSync(path,bytes);
  }
}
const spots=rows.flatMap(r=>r.spots);
console.log('PASS',rows.length,'entries',spots.length,'spots',spots.reduce((n,s)=>n+s.combos,0),'combos',LEGACY_SHA);
