'use strict';
const {run}=require('./service.cjs');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {setTimeout:sleep}=require('node:timers/promises');
run(async ({api,state,send,base})=>{
  const spec=await api('openapi.json');
  assert.deepEqual(spec,JSON.parse(readFileSync(join(__dirname,'../apps/arena-server/openapi.json'))));
  assert.equal(spec.info.version,(await api('health')).version);
  assert.equal(spec.servers[0].url,'/api');
  const ops=Object.values(spec.paths).flatMap(p=>Object.values(p).map(x=>x.operationId));
  assert.equal(ops.length,new Set(ops).size);
  const buy={sb:2,bb:5,min_buy_in:100,max_buy_in:1000,buy_in:450};
  assert.equal((await api('buy-ins/check',buy)).depth_bb,90);
  for(const buy_in of [99,100,1000,1001])assert.equal((await api('buy-ins/check',{...buy,buy_in})).allowed,buy_in>=100&&buy_in<=1000);
  await api('buy-ins/check',{...buy,bb:0},null,422);
  async function table(n=2,rake=false){
    const h=await api('create',{name:'A',capacity:n,bots:0,sb:2,bb:5,min_buy_in:20,max_buy_in:800,buy_in:500,
      ...(rake?{rake_bps:500,rake_cap:15}:{})});
    const seats=[h];
    for(let i=1;i<n;i++)seats.push(await api('join',{room:h.room,name:String(i),buy_in:500-10*i}));
    return {seats,s:await send(h,'start')};
  }
  async function river(n=2,rake=false){
    const v=await table(n,rake);
    while(v.s.hand.street!=='river'){
      const who=v.seats[v.s.hand.actor];
      v.s=await send(who,(await state(who)).hand.legal.check?'check':'call',200,{seq:v.s.seq});
    }
    const who=v.seats[v.s.hand.actor];
    const s=await state(who);
    const {board,seats,actor,pot}=s.hand;
    const hand=seats[actor].cards;
    const unseen=[...'23456789TJQKA'].flatMap(rank=>[...'cdhs'].map(suit=>rank+suit)).filter(c=>![...board,...hand].includes(c));
    const oop=[hand.toReversed().join('')];
    const cfg={board,oop,ip:[unseen.slice(0,2).join('')],pot,stack:Math.min(...seats.map(p=>p.stack)),
      min_bet:s.bb,bets:[100],iterations:50,algorithm:'dcfr',locks:[{node:0,combo:oop[0],strategy:[0,1]}]};
    return {who,s,cfg};
  }
  async function solve(cfg){
    const {id}=await api('jobs',cfg,null,202);
    for(let i=0;i<500;i++){
      const v=await api('jobs/'+id);
      if(v.status==='done')return {job:id,result:v.result};
      assert.notEqual(v.status,'error');
      await sleep(30);
    }
    throw Error('solve timeout');
  }
  const decision=(who,q,status=200)=>api('decisions',q,who,status);
  const apply=(who,{seq,decision_id},status=200)=>api('decisions/apply',{seq,decision_id},who,status);
  {
    const {seats:[a,b],s}=await table();
    const q={seq:s.seq,decision_id:'first',budget_ms:250,max_samples:24};
    await decision(b,q,409);await decision({...a,token:'wrong'},q,401);
    await decision(a,{...q,seq:q.seq-1},409);
    for(const field of ['budget_ms','max_samples'])await decision(a,{...q,[field]:0},422);
    await decision(a,q);await decision(b,q,409);
    await decision(a,{...q,max_samples:25},409);
    await apply(b,q,409);await send(a,'call');await apply(a,q,409);await decision(a,q,409);
  }
  {
    const {seats:[who],s}=await table();
    const q={seq:s.seq,decision_id:'race',budget_ms:1000,max_samples:128};
    const rows=await Promise.all(Array.from({length:16},()=>decision(who,q)));
    rows.forEach(v=>assert.deepEqual(v,rows[0]));
    assert.equal((await state(who)).seq,q.seq);
    assert.equal((await apply(who,q)).seq,q.seq+1);
    await apply(who,q,409);
  }
  for(const n of [2,3,6,9]){
    const {seats,s}=await table(n),who=seats[s.hand.actor];
    const q={seq:s.seq,decision_id:'sample',budget_ms:1000,max_samples:24};
    const answer=await decision(who,q);
    assert.equal(answer.source,'rollout');
    assert.equal(answer.samples,24);
    assert(Math.abs(answer.actions.reduce((v,r)=>v+r.frequency,0)-1)<1e-7);
    for(const k of ['cards','seats','token'])assert(!(k in answer));
    assert.equal(answer.actions[answer.selected].action,answer.action);
    assert(answer.actions.every(r=>r.visits===24&&r.se>=0));
    const fallback=await decision(who,{...q,decision_id:'low',max_samples:1});
    assert(fallback.fallback && fallback.source==='baseline');
  }
  {
    const {seats:[a,b],s}=await table();
    const q={seq:s.seq,decision_id:'compare',budget_ms:1000,max_samples:32,include_to:73,use_book:true};
    await decision(b,q,409);
    const reply=await decision(a,q);
    await decision(a,{...q,include_to:74},409);
    await decision(a,{...q,conditioned:true},409);
    assert.deepEqual((await state(a)).hand,s.hand);
    assert('book_action' in reply && reply.range_model==='legacy_v1');
    const row=reply.actions.find(r=>r.action==='raise_to' && r.to===73);
    assert(row.se>=0 && row.paired_se>=0 && row.ev>=-s.hand.seats[0].stack);
    for(const [id,extra] of [['legacy_v1',{}],['conditioned_v1',{conditioned:true}],['conditioned_v2',{range_model:'conditioned_v2'}],['conditioned_v3',{range_model:'conditioned_v3'}]]){
      const request=id==='legacy_v1'?q:{...q,...extra,decision_id:id};
      const v=await decision(a,request);
      assert.deepEqual(v,await decision(a,request));
      assert.equal(v.range_model,id);
      assert.equal(v.samples,32);
      assert.equal(v.actions.filter(r=>r.to===73).length,1);
      v.actions.forEach((x,i)=>{
        assert.equal(x.visits,32);
        assert.equal(x.difference_se[i],0);
        v.actions.forEach((y,j)=>{
          assert.equal(x.difference_se[j],y.difference_se[i]);
          assert(x.difference_se[j]<=x.se+y.se+1e-8 && x.difference_se[j]>=Math.abs(x.se-y.se)-1e-8);
        });
      });
    }
    assert.equal((await send(a,'raise_to',200,{seq:q.seq,to:73})).hand.events.at(-1).to,73);
    await decision(a,q,409);
  }
  {
    const {seats:[a,b],s}=await table();
    const q={seq:s.seq,decision_id:'size',budget_ms:1000,max_samples:16};
    for(const include_to of [1,5,9,501])await decision(a,{...q,include_to},409);
    for(const bad of [...[0,-1,null,true,'73',73.25].map(include_to=>({include_to})),
      {conditioned:'true'},{conditioned:1},...[null,'missing',{},2].map(range_model=>({range_model}))]){
      const r=await fetch(base+'/api/decisions',{method:'POST',headers:{'Content-Type':'application/json','X-Room':a.room,'X-Token':a.token},body:JSON.stringify({...q,...bad})});
      assert.equal(r.status,422);await r.text();
    }
    await decision(a,{...q,include_to:73,job:'a'.repeat(32)},409);
    const answer=await decision(a,{...q,include_to:500});
    assert.deepEqual(answer.actions.filter(r=>r.action==='all_in').map(r=>r.to),[0]);
    assert(!answer.actions.some(r=>r.to===500));
    const jam=await send(a,'all_in');
    await decision(b,{...q,seq:jam.seq,include_to:490},409);
  }
  for(const [n,rake] of [[2,false],[2,true],[3,false]]){
    const {who,s,cfg}=await river(n,rake);
    const {job,result}=await solve(cfg);
    const q={seq:s.seq,decision_id:'study',job};
    if(n===3){await decision(who,q,409);continue;}
    if(rake){
      await decision(who,q,409);
      for(const [bps,cap] of [[501,15],[500,16],[500,15]]){
        const solved=await solve({...cfg,rake_bps:bps,rake_cap:cap});
        const expected=bps===500&&cap===15;
        const action=await decision(who,{...q,decision_id:'rake_'+bps+'_'+cap,job:solved.job},expected?200:409);
        if(expected)assert.equal(action.source,'study');
      }
      continue;
    }
    await decision(who,{seq:s.seq,decision_id:'late',range_model:'conditioned_v3'},409);
    for(const include_to of [5,37]){
      const reply=await decision(who,{seq:s.seq,decision_id:'bet_'+include_to,include_to,max_samples:16,budget_ms:1000});
      const matches=reply.actions.filter(r=>r.action==='raise_to'&&r.to===include_to);
      assert(matches.length===1&&matches[0].visits===16&&matches[0].se>=0);
    }
    assert.equal(result.algorithm,'dcfr');assert(result.nodes[0].combos[0].locked);
    await decision(who,{...q,include_to:s.hand.pot},409);
    const v=await decision(who,q);
    assert(v.action==='raise_to'&&v.to===s.hand.pot&&v.source==='study'&&v.lock_count===1);
    for(const change of [{pot:11},{min_bet:1},{stack:321},{rake_bps:500,rake_cap:15},{board:cfg.board.toReversed()},{ip:cfg.oop,oop:cfg.ip,locks:[]}]){
      const bad=await solve({...cfg,...change});
      await decision(who,{...q,job:bad.job,decision_id:'miss'},409);
    }
    assert.equal((await apply(who,q)).hand.pot,2*cfg.pot);
  }
  const cfg={board:['As','Kd','2h','7s'],oop:['AhAc','3c4c'],ip:['KsKh','QdQh'],pot:100,stack:50,bets:[50],iterations:25,algorithm:'dcfr',locks:[{node:0,combo:'AhAc',strategy:[.125,.875]}]};
  const a=(await solve(cfg)).result,b=(await solve({...cfg,threads:4})).result;
  for(const k of ['gap','oop_ev'])assert(Math.abs(a[k]-b[k])<1e-9);
  assert.deepEqual(a.nodes[0].combos[0].strategy,[.125,.875]);
  assert.equal(a.nodes[0].combos[0].combo,'AhAc');
  console.log('PASS decisions, binding, seats, stale actions, sizing, suit locks and parallel solves');
});
