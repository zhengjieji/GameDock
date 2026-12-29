/** Compare cold indexed reads with projections from full optimizer reloads. */
import assert from 'node:assert/strict';
import {readFileSync,statSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {withServer} from '../scripts/build_preflop_library.mjs';
import {digest,encode,rawNumbers} from '../scripts/curriculum.mjs';
import {LIB,elapsed} from '../scripts/practice.mjs';

const eq=assert.deepEqual;
export const sum=values=>values.reduce((a,b)=>a+b,0);
export const hash=value=>digest(encode(value));

// Older benchmark exports distinguish integral floats from integer counts.
// Compare their exact spelling when the reference predates the Node writer.
export async function projection(url,path,query,expected){
  const start=performance.now();
  const response=await fetch(new URL(path,url),{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(query),signal:AbortSignal.timeout(180000)});
  const text=await response.text();
  assert(response.status===200 && response.headers.get('content-type')?.startsWith('application/json'),path+' '+text.slice(0,120));
  const doc=JSON.parse(text),seconds=elapsed(start);
  let sha256=hash(doc.result.nodes);
  if(expected && sha256!==expected) sha256=hash(rawNumbers(text).result.nodes);
  if(expected) eq(sha256,expected);
  return {...doc,seconds,sha256};
}

export function checkRivers({nodes,river_quality:quality={}}){
  const keys=nodes.filter(n=>n.board.length===5).map(n=>String(n.id));
  eq(new Set(Object.keys(quality)),new Set(keys),'Incomplete river report');
  if(!keys.length) return null;
  const table=nodes.map(n=>new Map(n.combos.map(h=>[h.combo,h])));
  const route=new Map([[0,[]]]),todo=[0];
  while(todo.length){
    const i=todo.pop();
    for(const [action,edge] of nodes[i].actions.entries()){
      const children=edge.runouts.map(d=>d.child);
      if(edge.child!==null) children.push(edge.child);
      for(const child of children){
        assert(!route.has(child),'Repeated child');
        route.set(child,[...route.get(i),[i,action]]);
        todo.push(child);
      }
    }
  }
  eq(route.size,nodes.length);
  const out={sha256:hash(quality),decisions:keys.length,supported:0,unsupported:0,rare:0,material:0,
    reversed:0,max_gain_error:0,max_path_error:0};
  for(const key of keys){
    const n=nodes[key],info=quality[key],parts=[];
    eq(info.source_id,n.source_id??n.id);
    eq(info.board,n.board);
    eq(info.actor,n.actor);
    eq(n.combos.length,info.rows.length);
    for(const [k,row] of n.combos.entries()){
      const entry=info.rows[k];
      if(row.reach===0){eq(entry,null);out.unsupported++;continue;}
      const [hand,path,...ev]=entry;
      eq(hand,row.combo);
      assert(ev.length===n.actions.length && row.action_ev.length===ev.length && row.strategy.length===ev.length);
      let expected=1;
      for(const [i,a] of route.get(n.id)) if(nodes[i].actor===n.actor) expected*=table[i].get(hand).strategy[a];
      const diff=Math.abs(path-expected);
      assert(path>0 && path<=1 && diff<=1e-9*Math.max(expected,path),'Conditional reach changed');
      out.max_path_error=Math.max(out.max_path_error,diff);
      const base=row.action_ev,delta=ev.map((v,i)=>v-base[i]);
      assert(delta.every(d=>Number.isFinite(d)&&d>=-1e-8));
      const best=row.locked?sum(ev.map((v,i)=>v*row.strategy[i])):Math.max(...ev);
      parts.push(row.reach*(best-row.ev));
      out.supported++;
      if(path<1e-4) out.rare++;
      if(Math.max(...delta)>.005*n.pot) out.material++;
      if(base.every((v,i)=>v<Math.max(...base)-1e-8 || ev[i]<Math.max(...ev)-1e-8)) out.reversed++;
    }
    for(const gain of [info.oop_gain,info.ip_gain]) assert(parts.length?Number.isFinite(gain)&&gain>=0:gain===null);
    if(parts.length){
      const diff=Math.abs(sum(parts)-info[n.actor+'_gain']);
      assert(diff<1e-8,'Local river gain changed');
      out.max_gain_error=Math.max(out.max_gain_error,diff);
    }
  }
  return out;
}
export function selective(io,bytes){
  assert(io.archive_bytes===bytes && io.read_bytes>0 && io.read_bytes<Math.floor(bytes/10) && io.spans>=3);
}
const measure=({result,sha256})=>({sha256,nodes:result.nodes.length,combos:sum(result.nodes.map(n=>n.combos.length))});
async function verify(binary,folder,record,quality){
  const row=record.entry;
  assert(/^[a-f0-9]{32}$/.test(row.entry));
  eq(statSync(join(folder,row.entry+'.rrcp')).size,row.bytes);
  const result={case:record.case,entry:row,after:[],projections:[],index_bytes:statSync(join(folder,row.entry+'.seek')).size};
  const id={entry:row.entry,line:row.line};
  for(const runout of [['Ac'],['Ac','Kd']]){
    await withServer(binary,['--workstation','--practice-library',folder],async url=>{
      const live=await projection(url,LIB+'/view',{...id,runout},record.after[runout.length].sha256);
      const {result:view,request,io,seconds}=live;
      assert(view.iterations===row.iterations && request.save_checkpoint && view.mean_gap_pct===row.mean_gap_pct);
      eq(request.export_runout,runout);
      eq(view.export_runout,runout);
      for(const side of ['oop','ip']) eq(request[side].length,row[side]);
      selective(io,row.bytes);
      const measured=measure(live);
      eq(measured,record.after[runout.length]);
      if(quality){
        const summary=checkRivers(view);
        if(runout.length===2){assert(summary);result.river_quality=summary;}
      }
      const flop=await projection(url,LIB+'/flop',{...id,runout:[]},record.after[0].sha256);
      eq(measure(flop),record.after[0]);
      if(!result.after.length){
        result.after.push(measure(flop));
        result.flop_sha256=flop.sha256;
      }
      result.after.push(measured);
      eq(flop.request,{...request,export_runout:[]});
      eq(view.nodes[0].combos,flop.result.nodes[0].combos);
      result.projections.push({...measured,runout,seconds,...io});
      console.log(record.case,runout.join('/'),seconds,'s',io.read_bytes,'/',row.bytes,'bytes');
    },90000);
  }
  return result;
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {values:args}=parseArgs({options:{binary:{type:'string'},directory:{type:'string'},
    reference:{type:'string',default:'docs/benchmarks/practice-build-0380.json'},report:{type:'string'},
    only:{type:'string',multiple:true},'river-quality':{type:'boolean'}}});
  assert(args.binary && args.directory);
  const records=JSON.parse(readFileSync(args.reference));
  assert(records.length && (!args.only || args.only.every(name=>records.some(r=>r.case===name))));
  const results=[];
  for(const record of records) if(!args.only || args.only.includes(record.case))
    results.push(await verify(args.binary,resolve(args.directory),record,args['river-quality']));
  if(args.report) writeFileSync(args.report,JSON.stringify(results,null,2)+'\n',{flag:'wx'});
  console.log('PASS',results.length*2,'cold views, including all reach, EV and policy rows');
  if(args['river-quality']) for(const k of ['decisions','supported','unsupported','rare','material','reversed'])
    console.log(k,sum(results.map(r=>r.river_quality[k])));
}
