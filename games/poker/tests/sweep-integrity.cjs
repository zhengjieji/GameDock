'use strict';
// Validate every projected action by replaying the corresponding single-card view.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {parseArgs}=require('node:util');
const {server}=require('./checkpoint-validation.cjs');
const {deck,sum,near,compare}=require('./equity-oracles.cjs');
const sides=['oop','ip'];
const sha=buf=>createHash('sha256').update(buf).digest('hex');
const select=(obj,keys)=>Object.fromEntries(keys.map(k=>[k,obj[k]]));
const root=v=>select(v,['iterations','ip_ev','oop_ev']);
const inputs=v=>select(v,['board','oop','ip','pot','stack']);
const split=h=>[h.slice(0,2),h.slice(2)];
function weights(req,board) {
  return sides.map(s=>new Map(req[s].map(r=>[r.combo??r,r.weight??1])
    .filter(([h])=>split(h).every(c=>!board.includes(c)))));
}
function joint(w,seat) {
  const opponent=Array.from(w[1-seat],([h,p])=>[split(h),p]);
  return new Map(Array.from(w[seat],([h,p])=>{
    const own=split(h);
    return [h,p*sum(opponent.map(([other,q])=>other.some(c=>own.includes(c))?0:q))];
  }));
}
function project(req,view,steps) {
  const board=req.board.concat(view.export_runout),w=weights(req,board);
  let id=0,seat=0,street=req.board.length,pot=req.pot,bets=[0,0];
  for(const step of [...steps,null]) {
    const n=view.nodes[id];
    assert.deepEqual(n.board,board.slice(0,street));
    assert.equal(n.actor,sides[seat]);
    assert.equal(n.pot,pot);
    if(step===null) {
      assert.equal(street,board.length);
      return {n,mass:joint(w,seat)};
    }
    const action=n.actions[step];
    assert.notEqual(action.label,'Fold');
    for(const row of n.combos) {
      const range=w[seat];
      if(range.has(row.combo)) range.set(row.combo,range.get(row.combo)*row.strategy[step]);
    }
    pot+=action.to-bets[seat]; bets[seat]=action.to;
    if(action.runouts?.length) {
      assert.equal(action.runouts.length,1);
      assert.equal(bets[0],bets[1]);
      assert.equal(action.runouts[0].card,board[street++]);
      id=action.runouts[0].child; seat=0; bets=[0,0];
    } else {
      id=action.child; seat=1-seat;
    }
  }
}
function verify(report,n,actual,mass) {
  for (const key of ['source_id','actor','board','pot']) assert.deepEqual(actual[key],n[key]);
  assert.deepEqual(actual.actions,n.actions.map(({label,to})=>({label,to})));
  assert.deepEqual(actual.combos.map(r=>r.combo),[...mass.keys()]);
  compare(actual.combos,n.combos);
  const total=sum([...mass.values()]);
  for(const row of actual.combos) {
    report.hands++;
    const p=mass.get(row.combo);
    near(row.reach,total?p/total:0,1e-8);
    assert.equal(row.strategy.length,n.actions.length);
    assert.equal(row.action_ev.length,n.actions.length);
    assert(row.strategy.every(x=>x>=0&&x<=1+1e-12));
    near(sum(row.strategy),1,1e-8);
    if(!p) {
      report.unreachable_hands++;
      assert.equal(row.reach,0);
      assert.equal(row.ev,null);
      assert.deepEqual(row.action_ev,row.strategy.map(()=>null));
    } else {
      assert(row.reach>0&&row.action_ev.every(Number.isFinite));
      near(row.ev,sum(row.strategy.map((x,j)=>x*row.action_ev[j])),1e-8);
      report.action_evs+=row.action_ev.length;
    }
  }
  return total;
}
async function batch(api,route,identity,req,prefix,paths) {
  const board=req.board.concat(prefix);
  const all=deck.filter(c=>!board.includes(c));
  const blocked=all.filter(c=>![...joint(weights(req,[...board,c]),0).values()].some(Boolean));
  const cards=all.filter(c=>!blocked.includes(c));
  const reports=[];
  for(const path of paths) {
    const start=performance.now();
    const doc=await api(route+'/sweep',{...identity,runout:prefix,path});
    const result=doc.result;
    assert.deepEqual(inputs(doc.request),inputs(req));
    assert.deepEqual(doc.request.export_runout,prefix);
    assert.deepEqual(Object.keys(result).sort(),['export_runout','ip_ev','iterations','nodes','oop_ev','path']);
    assert.deepEqual(result.path,path);
    assert.deepEqual(result.export_runout,prefix);
    const nodes=new Map(result.nodes.map((n,i)=>{assert.equal(n.id,i);return [n.board.at(-1),n];}));
    assert.equal(result.nodes.length,cards.length);
    assert.deepEqual(new Set(nodes.keys()),new Set(cards));
    if(identity.entry) assert(doc.io.read_bytes>0&&doc.io.read_bytes<=doc.io.archive_bytes&&doc.io.spans>0);
    else assert.equal(doc.io,undefined);
    reports.push({path,nodes,root:root(result),masses:[],hands:0,action_evs:0,unreachable_hands:0,
      response_values:0,result_sha256:sha(JSON.stringify(result)),sweep_ms:performance.now()-start});
  }
  for(const card of blocked) await api(route+'/view',{...identity,runout:[...prefix,card]},null,422);
  for(const card of cards) {
    const runout=[...prefix,card],doc=await api(route+'/view',{...identity,runout}),v=doc.result;
    assert.deepEqual(inputs(doc.request),inputs(req));
    assert.deepEqual(v.export_runout,runout);
    for(const r of reports) {
      const {n,mass}=project(req,v,r.path),actual=r.nodes.get(card);
      assert.deepEqual(r.root,root(v));
      const quality=(n.board.length===4?v.turn_quality:v.river_quality)[n.id];
      assert.deepEqual(actual.response,quality);
      r.response_values+=sum(quality.rows.map(x=>x?x.length-2:0));
      r.masses.push(verify(r,n,actual,mass));
    }
  }
  for(const r of reports) {
    const z=sum(r.masses);
    for(const [i,c] of cards.entries()) {
      const x=r.nodes.get(c).weight,p=z?r.masses[i]/z:0;
      assert(x>=0&&x<=1&&(x>0)===(p>0));
      near(x,p,1e-8);
    }
    near(sum([...r.nodes.values()].map(n=>n.weight)),Number(z>0),1e-8);
    r.zero_cards=cards.filter((_,i)=>!r.masses[i]);
    delete r.masses; delete r.nodes;
  }
  console.log('PASS sweep projections',board.join(''),cards.length,'cards ×',paths.length,'paths',sum(reports.map(r=>r.action_evs)),'EVs');
  return {board,views:cards.length,blocked,paths:reports};
}
async function rejected(api,route,identity,board,other) {
  const good={...identity,runout:[],path:[0,0]};
  for(const path of [[0],Array(33).fill(0),[0,10],[1,0],[0,0,0,0]])
    await api(route+'/sweep',{...good,path},null,422);
  for(const runout of [[board[0]],['xx'],['Ac','Ad'],['Ac']])
    await api(route+'/sweep',{...good,runout},null,422);
  if(identity.entry) {
    await api(route+'/sweep',{...good,entry:'0'.repeat(32)},null,404);
    await api(route+'/sweep',{...good,line:other},null,409);
  }
}
async function smallJob({api,submit,wait}) {
  const cfg={board:['As','Kh','3s','7c'],pot:100,stack:210,bets:[50,75],
    oop:['QcQh',{combo:'Qc4d',weight:0.5},'QcTc'],ip:['8d8c','AhAc','Qh4d'],
    raises:[],max_raises:0,iterations:45,save_checkpoint:true,
    locks:['QcQh','Qc4d','QcTc'].map((combo,i)=>({node:0,combo,strategy:i?[0,0,1]:[1,0,0]}))};
  const id=await submit(cfg),route='jobs/'+id;
  await wait(id);
  const result=await batch(api,route,{},cfg,[],[[0,0],[1,1],[2,1,0]]);
  assert.deepEqual(result.blocked,['Qc']);
  assert.deepEqual(result.paths[0].zero_cards,['Qh']);
  assert.equal(result.paths[1].zero_cards.length,47);
  await rejected(api,route,{},cfg.board);
  return result;
}
function catalog(dir) {
  const file=path.join(dir,'practice.rri'),info=fs.lstatSync(file);
  assert(info.isFile()&&info.size>40&&info.size<=8<<20);
  const data=fs.readFileSync(file);
  assert.equal(data.toString('ascii',0,8),'RRPI\x01\r\n\x1a');
  assert.equal(sha(data.subarray(40)),data.toString('hex',8,40));
  const doc=JSON.parse(data.subarray(40));
  for(const field of ['garbage','garbage_flop','garbage_seek']) assert(!doc[field]?.length);
  assert(!fs.existsSync(file+'.pending'));
  return sha(data);
}
async function main() {
  const {values:o}=parseArgs({options:Object.fromEntries(['archive','directory','report','compare'].map(k=>[k,{type:'string'}]))});
  assert(!(o.archive&&o.directory));
  const args=['--no-preflop-library'],report={lessons:[]};
  if(o.directory) {
    report.catalog_sha256=catalog(o.directory);
    args.push('--workstation','--practice-library',path.resolve(o.directory));
  }
  if(o.archive) args.push('--street-pack',path.resolve(o.archive));
  await server(async c=>{
    report.job=await smallJob(c);
    if(!o.directory&&!o.archive)return;
    const route='study/practice-'+(o.archive?'pack':'library');
    const rows=(await c.api(route)).entries.filter(x=>o.directory||x.street_bytes);
    const lessons=[
      ['Ts9h8d',181,[],[[0,0],[0,0,0],[0,1,2,1],[1,2,1,1]]],
      ['Ts9h8d',181,['Ac'],[[0,0,1,1],[0,1,2,1,0,0,0]]],
      ['Ts9s8s',280,['Ah'],[[0,0,0,0,0,1],[1,1,0,0,1]]],
    ];
    for(const [board,pot,prefix,paths] of lessons) {
      const matches=rows.filter(x=>x.board.join('')===board&&x.pot===pot);
      assert.equal(matches.length,1);
      const key=select(matches[0],['entry','line']);
      const cfg=(await c.api(route+'/flop',{...key,runout:[]})).request;
      const rec=await batch(c.api,route,key,cfg,prefix,paths);
      report.lessons.push({...key,...rec});
      if(report.lessons.length===lessons.length)
        await rejected(c.api,route,key,cfg.board,rows.find(x=>x.line!==key.line).line);
    }
  },args);
  if(o.directory)assert.equal(report.catalog_sha256,catalog(o.directory));
  const digests=r=>[r.job,...r.lessons].flatMap(x=>x.paths.map(p=>p.result_sha256));
  if(o.compare) assert.deepEqual(digests(report),digests(JSON.parse(fs.readFileSync(o.compare))));
  if(o.report) {
    if(o.directory) assert(path.relative(path.resolve(o.directory),path.resolve(o.report)).startsWith('..'+path.sep));
    fs.writeFileSync(o.report,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  }
}
if(require.main===module) main();
