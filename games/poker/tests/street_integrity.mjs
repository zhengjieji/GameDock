/** Audit all installed street exports, including independent reach, utility
 * and showdown reconstruction along a deterministic runout for each entry. */
import assert from 'node:assert/strict';
import {existsSync,statSync,writeFileSync} from 'node:fs';
import {join,resolve,relative,sep,isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {withServer} from '../scripts/build_preflop_library.mjs';
import {index} from '../scripts/curriculum.mjs';
import {api,LIB,elapsed,five} from '../scripts/practice.mjs';
import {parts} from '../packaging/street_pack.mjs';
import {sha256} from '../packaging/archive.mjs';
import {checkRivers,hash,projection,selective,sum} from './practice_seek.mjs';

export const PACK='/api/study/practice-pack';
const SIDES=['oop','ip'];
const eq=assert.deepEqual;
const split=h=>[h.slice(0,2),h.slice(2)];
const both=f=>Object.fromEntries(SIDES.map(side=>[side,f(side)]));

export function prefix(before,after){
  const source=new Map(after.nodes.map(n=>[n.source_id,n]));
  eq(source.size,after.nodes.length);
  const same=(i,j)=>eq(before.nodes[i].source_id,after.nodes[j].source_id);
  for(const n of before.nodes){
    const m=source.get(n.source_id);
    for(const k of ['actor','board','pot','combos']) eq(n[k],m[k]);
    eq(n.actions.length,m.actions.length);
    for(const [i,a] of n.actions.entries()){
      const b=m.actions[i];
      eq([a.label,a.to],[b.label,b.to]);
      if(a.child!==null){
        assert(b.child!==null);
        same(a.child,b.child);
      }else if(a.needs_card) assert(b.child===null && b.runouts.length===1);
      else{
        assert(b.child===null && a.runouts.length===b.runouts.length);
        for(const [j,draw] of a.runouts.entries()){
          eq(draw.card,b.runouts[j].card);
          same(draw.child,b.runouts[j].child);
        }
      }
    }
  }
}
function disjoint(weights){
  let total=0;
  const single=new Map(),pairs=new Map();
  for(const [h,w] of weights){
    total+=w;
    for(const card of split(h)) single.set(card,(single.get(card)??0)+w);
    pairs.set(split(h).sort().join(''),w);
  }
  return h=>{
    const [a,b]=split(h).sort();
    const compatible=total-(single.get(a)??0)-(single.get(b)??0)+(pairs.get(a+b)??0);
    if(compatible>total*1e-10) return compatible;
    return sum([...pairs].filter(([k])=>split(k).every(c=>c!==a&&c!==b)).map(([,w])=>w));
  };
}

function riverRanker(board){
  const memo=new Map();
  return h=>{
    if(!memo.has(h)){
      const all=[...board,...split(h)];
      let value=0;
      for(let i=0;i<6;i++) for(let j=i+1;j<7;j++) value=Math.max(value,five(all.filter((_,k)=>k!==i&&k!==j)));
      memo.set(h,value);
    }
    return memo.get(h);
  };
}
export function verifyTree(request,result){
  const {nodes}=result,{pot,stack}=request;
  const board=[...request.board,...result.export_runout];
  assert(board.length===5 && new Set(board).size===5);
  const rank=riverRanker(board),zero={oop:0,ip:0};
  const weights=both(s=>new Map(request[s].map(h=>[h.combo,h.weight])));
  const pending=new Map([[0,{side:'oop',cards:board.slice(0,3),paid:zero,bets:zero,weights,expected:result.oop_ev}]]);
  const counts={},errors={};
  const add=(k,n=1)=>counts[k]=(counts[k]??0)+n;
  for(const [i,n] of nodes.entries()){
    const {side,cards,paid,bets,weights,expected}=pending.get(i);
    pending.delete(i);
    const opp=side==='ip'?'oop':'ip';
    function near(key,a,b){
      const diff=Math.abs(a-b);
      assert(Number.isFinite(a) && Number.isFinite(b) && diff<=1e-8,key+' at node '+i+' '+a+' vs '+b);
      errors[key]=Math.max(errors[key]??0,diff);
    }
    eq([n.id,n.actor,n.board,n.pot],[i,side,cards,pot+paid.oop+paid.ip]);
    const street=['flop','turn','river'][cards.length-3];
    add(street+'_nodes');
    const {combos:rows,actions}=n;
    eq(rows.map(r=>r.combo),[...weights[side].keys()]);
    const legal=disjoint(weights[opp]);
    const reach=rows.map(r=>weights[side].get(r.combo)*legal(r.combo));
    const mass=sum(reach);
    near('reach_total',sum(rows.map(r=>r.reach)),Number(mass>0));
    const labels=actions.map(a=>a.label),fold=labels.indexOf('Fold');
    assert(labels.length>=2 && new Set(labels).size===labels.length);
    for(const [k,h] of rows.entries()){
      const {strategy:p,action_ev:ev}=h;
      assert(!h.locked && p.length===actions.length && ev.length===p.length && p.every(x=>x>=0&&x<=1+1e-12));
      near('strategy',sum(p),1);
      near('reach',h.reach,mass?reach[k]/mass:0);
      if(!reach[k]){
        assert(h.reach===0 && h.ev===null && ev.every(v=>v===null));
        add('unreachable');
        continue;
      }
      assert(h.reach>0 && ev.every(v=>Number.isFinite(v)&&v>=-stack-1e-8&&v<=pot+stack+1e-8));
      near('hand_ev',h.ev,sum(ev.map((v,j)=>v*p[j])));
      add(street+'_hands');
      add(street+'_actions',ev.length);
      if(fold>=0){
        near('fold_ev',ev[fold]+paid[side],0);
        add('folds');
        add('folds_after_payment',Number(paid[side]>0));
      }
    }
    if(expected!==null){
      assert(mass>0);
      near('edge_ev',sum(reach.map((w,k)=>w?w*rows[k].ev:0))/mass,expected);
    }
    for(const [j,a] of actions.entries()){
      if(a.label==='Fold'){assert(a.child===null && !a.runouts.length);continue;}
      const target=a.to,total=paid[side]+target-bets[side];
      const nextPaid={...paid,[side]:total};
      assert(target>=bets[opp] && bets[opp]>=bets[side] && total<=stack);
      let child=a.child;
      if(!a.runouts.length && child===null){
        assert(total===paid[opp] && (cards.length===5 || paid[opp]===stack));
        if(cards.length===5 && mass){
          for(const row of rows.toSorted((x,y)=>y.reach-x.reach).slice(0,2)){
            if(!row.reach) continue;
            const own=split(row.combo),strength=rank(row.combo);
            let all=0,won=0;
            for(const [h,w] of weights[opp]){
              if(!w || split(h).some(c=>own.includes(c))) continue;
              const other=rank(h);
              all+=w;
              won+=w*(strength>other?1:strength===other?.5:0);
            }
            near('river_showdown',row.action_ev[j],won/all*(pot+2*total)-total);
            add('river_showdowns');
          }
        }
        continue;
      }
      const updated={...weights,[side]:new Map(rows.map(h=>[h.combo,weights[side].get(h.combo)*h.strategy[j]]))};
      let next;
      if(a.runouts.length){
        const [draw]=a.runouts;
        assert(child===null && a.runouts.length===1 && draw.card===board[cards.length] && total===paid[opp]);
        child=draw.child;
        next={side:'oop',cards:[...cards,draw.card],paid:nextPaid,bets:zero,expected:null,
          weights:both(s=>new Map([...updated[s]].filter(([h])=>!split(h).includes(draw.card))))};
      }else{
        const edge=reach.map((w,k)=>w*rows[k].strategy[j]),support=sum(edge);
        next={side:opp,cards,paid:nextPaid,weights:updated,bets:{...bets,[side]:target},
          expected:support?pot-sum(edge.map((w,k)=>w?w*rows[k].action_ev[j]:0))/support:null};
      }
      assert(i<child && child<nodes.length && !pending.has(child));
      pending.set(child,next);
    }
  }
  assert(!pending.size && counts.flop_hands && counts.turn_hands && counts.river_hands && counts.river_showdowns);
  return {counts,max_abs:errors};
}

async function checkEntry(url,folder,record,embedded){
  const {info}=record;
  for(const k of ['entry','line','board','oop','ip','pot','stack','iterations','mean_gap_pct']) eq(info[k],embedded[k]);
  const selector={entry:info.entry,line:info.line,runout:[]};
  const expected=await api(url,PACK+'/flop',selector);
  const {request,result,seconds:flop_seconds}=await projection(url,LIB+'/flop',selector);
  assert(expected.request.save_checkpoint===false && request.export_runout.length===0);
  eq(request,{...expected.request,save_checkpoint:true});
  eq(result.nodes,expected.result.nodes);
  const metrics=['gap','mean_gap_pct','iterations','node_count','oop_ev','ip_ev','strategy_cells','pairs','algorithm'];
  for(const key of metrics) eq(result[key],expected.result[key]);
  const path=['Ac','Kd','9h','5s','2d'].filter(c=>!info.board.includes(c));
  const views=[];
  let last=result;
  for(const count of [1,2]){
    const runout=path.slice(0,count);
    const view=await projection(url,LIB+'/view',{...selector,runout});
    const {result:r,io,seconds,sha256}=view;
    eq(view.request,{...request,export_runout:runout});
    eq(r.export_runout,runout);
    assert(r.exported_nodes===r.nodes.length && r.nodes.length>last.nodes.length);
    for(const key of metrics) eq(r[key],result[key]);
    selective(io,info.bytes);
    prefix(last,r);
    views.push({runout,seconds,nodes:r.nodes.length,sha256,...io});
    last=r;
  }
  const {counts,max_abs}=verifyTree(request,last);
  const river_quality=checkRivers(last);
  eq(river_quality.decisions,counts.river_nodes);
  const files={};
  for(const {source,ext,checksum} of parts(folder,record)){
    eq(await sha256(source),checksum);
    files[ext]={bytes:statSync(source).size,sha256:checksum};
  }
  return {entry:info.entry,line:info.line,flop_sha256:hash(result.nodes),flop_seconds,views,counts,max_abs,river_quality,files};
}

async function audit(binary,folder,report,partial){
  const destination=relative(folder,resolve(report));
  assert(isAbsolute(destination)||destination.startsWith('..'+sep),'Keep reports outside the library');
  const manifest=join(folder,'practice.rri');
  assert(!existsSync(manifest+'.pending'));
  const index_sha256=await sha256(manifest);
  const entries=[...index(folder).values()];
  assert(entries.length && (partial || entries.length===120));
  const results=[],counts={},max_abs={};
  const start=performance.now();
  let version;
  await withServer(binary,['--workstation','--no-preflop-library','--practice-library',folder],async url=>{
    const health=await api(url,'/api/health');
    assert(health.workstation && !health.high_memory);
    version=health.version;
    const installed=await api(url,LIB),embedded=await api(url,PACK);
    const inventory=rows=>new Map(rows.map(r=>[r.entry,r]));
    const lessons=inventory(embedded.entries);
    assert(installed.enabled && embedded.enabled && embedded.entries.length===120 && lessons.size===120);
    eq(installed.entries.length,entries.length);
    eq(inventory(installed.entries),inventory(entries.map(r=>r.info)));
    for(const record of entries){
      const result=await checkEntry(url,folder,record,lessons.get(record.info.entry));
      results.push(result);
      for(const [key,n] of Object.entries(result.counts)) counts[key]=(counts[key]??0)+n;
      for(const [key,n] of Object.entries(result.max_abs)) max_abs[key]=Math.max(max_abs[key]??0,n);
      console.log(results.length,'/',entries.length,result.entry);
    }
    eq(await sha256(manifest),index_sha256);
  },120000);
  const views=results.flatMap(r=>r.views);
  const summary={version,binary_sha256:await sha256(binary),index_sha256,complete:entries.length===120,
    entries_checked:entries.length,elapsed_s:elapsed(start),profile:'workstation',counts,max_abs,
    indexed_views:views.length,view_seconds:sum(views.map(v=>v.seconds)),max_view_seconds:Math.max(...views.map(v=>v.seconds)),
    total_request_bytes:sum(views.map(v=>v.read_bytes)),max_fraction:Math.max(...views.map(v=>v.read_bytes/v.archive_bytes)),
    archive_bytes:Object.fromEntries(['rrcp','seek','flop'].map(ext=>[ext,sum(results.map(r=>r.files[ext].bytes))]))};
  writeFileSync(report,JSON.stringify({...summary,entries:results},null,2)+'\n',{flag:'wx'});
  console.log('PASS',summary);
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {values:args}=parseArgs({options:{binary:{type:'string'},directory:{type:'string'},report:{type:'string'},partial:{type:'boolean'}}});
  assert(args.binary && args.directory && args.report);
  await audit(args.binary,resolve(args.directory),args.report,args.partial);
}
