import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {bookQuery,definition,publicLine} from './practice_catalog.mjs';

export const LIB='/api/study/practice-library';
export const elapsed=start=>Number(((performance.now()-start)/1000).toFixed(6));
export const percent=(n,d)=>d?Number((100*n/d).toFixed(6)):null;
export async function api(url,path,data,expected=[200,202],legacy=false){
  const response=await fetch(new URL(path,url),{
    method:data?'POST':'GET',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(data),signal:AbortSignal.timeout(360000)
  });
  const text=await response.text();
  if(legacy && response.status===410) return null;
  assert(expected.includes(response.status) && text.trim(),path+' returned '+response.status+' '+text.slice(0,180));
  if(response.status>=400) return;
  assert(response.headers.get('content-type')?.startsWith('application/json'));
  return JSON.parse(text);
}
export async function exercise(url,name){
  const {values,board,settings}=definition(name);
  const book=await api(url,'/api/study/book_ranges',bookQuery(values,board));
  const {pot,stack,min_bet,oop,ip}=book;
  const request={board:book.board,pot,stack,min_bet,oop,ip,bets:[50],raises:[],max_raises:0,allow_all_in:false,
    threads:8,iterations:650,collect_curve:true,large_tree:true,backend:'auto',algorithm:'dcfr',export_runout:[],
    target_gap:pot*.002,save_checkpoint:true};
  if(settings.length) request.street_menus=settings;
  return {line:publicLine(name,book.version),request};
}

export async function job(url,request,{saved,previous,timeout=1800}={}){
  const start=performance.now();
  let data;
  if(previous){
    data=await api(url,previous.path+'/resume',{iterations:request.iterations});
    assert.equal(data.resumed_from,previous.result.iterations);
    assert.deepEqual(data.request,request);
  }else data=saved?await api(url,LIB+'/open',saved):await api(url,'/api/jobs',request);
  const path='/api/jobs/'+data.id;
  for(;;){
    const {status}=await api(url,path+'?summary=true');
    if(status==='done') break;
    assert(['queued','running'].includes(status) && elapsed(start)<timeout,'Unexpected job state or timeout '+status);
    await sleep(120);
  }
  const doc=await api(url,path);
  const {result}=doc;
  if(saved||request?.save_checkpoint) assert(doc.checkpoint_ready && doc.checkpoint_iteration===result.iterations);
  if(saved) assert(data.opened_at===result.iterations && doc.opened_at===result.iterations);
  return {path,result,seconds:elapsed(start),request:saved?data.request:request};
}

// Independent showdown ranking solely for excluding forced river chops.
export function five(cards){
  const ranks=cards.map(c=>'23456789TJQKA'.indexOf(c[0])+2).sort((a,b)=>b-a);
  const groups=[...new Set(ranks)].map(r=>[ranks.filter(x=>x===r).length,r]).sort(([a,x],[b,y])=>b-a||y-x);
  const shape=groups.map(g=>g[0]).join('');
  const flush=new Set(cards.map(c=>c[1])).size===1;
  const straight=ranks.join(',')==='14,5,4,3,2'?5:groups.length===5 && ranks[0]-ranks[4]===4?ranks[0]:0;
  const tuple=straight?[flush?8:4,straight]:flush?[5,...ranks]:
    [({'41':7,'32':6,'311':3,'221':2,'2111':1})[shape]??0,...groups.map(g=>g[1])];
  while(tuple.length<6) tuple.push(0);
  return tuple.reduce((n,v)=>15*n+v,0);
}
const pocket=hand=>[hand.slice(0,2),hand.slice(2)];
function opponents(q,n,route){
  if(n.board.length!==5 || !n.actions.some(a=>a.label==='Check')) return [];
  const side=n.actor==='oop'?'ip':'oop';
  let live=q[side].filter(h=>h.weight>0).map(h=>h.combo);
  for(const [parent,i] of route){
    if(parent.actor!==side) continue;
    const allowed=new Set(parent.combos.filter(h=>h.strategy[i]>0).map(h=>h.combo));
    live=live.filter(c=>allowed.has(c));
  }
  return live.filter(h=>pocket(h).every(c=>!n.board.includes(c)));
}

export function scoring(request,result,board){
  const ranks=new Map();
  function rank(combo){
    if(!ranks.has(combo)){
      const cards=[...board,...pocket(combo)];
      let best=-1;
      for(let a=0;a<6;a++) for(let b=a+1;b<7;b++) best=Math.max(best,five(cards.filter((_,i)=>i!==a&&i!==b)));
      ranks.set(combo,best);
    }
    return ranks.get(combo);
  }
  const good=Number.isFinite(result.gap) && result.gap>=0 && .5*result.gap/request.pot<=.005 && result.iterations>0;
  const paths=[{mass:1,rare:false,route:[]}];
  let eligible=0,scoreable=0,common=0,scored=0,total=0,weight=0;
  for(const [idx,n] of result.nodes.entries()){
    assert(idx===n.id && paths[idx]);
    const {mass,rare,route}=paths[idx];
    for(const [i,a] of n.actions.entries()){
      const p=n.combos.reduce((sum,h)=>sum+h.reach*h.strategy[i],0);
      const children=a.runouts.map(r=>[r.child,[...n.board,r.card]]);
      if(a.child!==null) children.push([a.child,n.board]);
      for(const [child,expected] of children){
        assert(child>idx && child<result.nodes.length && !paths[child]);
        assert.deepEqual(result.nodes[child].board,expected);
        paths[child]={mass:mass*p,rare:rare||p<1e-6,route:[...route,[n,i]]};
      }
    }
    if(mass<=0 || !isDeepStrictEqual(n.board,board)) continue;
    const villains=opponents(request,n,route);
    for(const h of n.combos){
      const {action_ev:ev,strategy:p,reach}=h;
      if(h.locked || !Number.isFinite(reach) || reach<=1e-8 || !Number.isFinite(h.ev) || ev.length<2
        || !ev.every(Number.isFinite) || !p.every(x=>Number.isFinite(x)&&x>=0&&x<=1+1e-8)
        || Math.abs(p.reduce((a,b)=>a+b,0)-1)>=1e-7) continue;
      const conflict=p.some((x,i)=>x>=.01 && (Math.max(...ev)-ev[i])/n.pot>.005);
      const live=villains.filter(v=>pocket(v).every(c=>!pocket(h.combo).includes(c)));
      const chop=live.length && live.every(v=>rank(v)===rank(h.combo));
      const ok=good && !rare && !conflict && !chop;
      eligible++;
      if(ok) scoreable++;
      if(board.length===3 && mass>.005){
        common++;
        total+=mass*reach;
        if(ok){scored++;weight+=mass*reach;}
      }
    }
  }
  const stats={board,eligible,scoreable,coverage_pct:percent(scoreable,eligible)};
  if(board.length===3) stats.default_pool={eligible:common,scoreable:scored,coverage_pct:percent(scored,common),
    weighted_coverage_pct:percent(weight,total)};
  return stats;
}
