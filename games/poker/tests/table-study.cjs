'use strict';

// Build reference trees from the two test seats' own views. No hidden game
// state is read from the server or sent with a request for a decision.
const assert = require('node:assert/strict');
const {run} = require('./service.cjs');
const {solve} = require('./solver-acceptance.cjs');

function near(actual,expected,tol=5e-8) {
  assert.ok(Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual-expected)<=tol,
    'Expected '+actual+' to be within '+tol+' of '+expected);
}

run(async ({api,base,send,state})=>{
  async function table() {
    const h=await api('create',{name:'A',capacity:2,bots:0,sb:2,bb:5,min_buy_in:20,max_buy_in:800,buy_in:500});
    const guest=await api('join',{name:'1',room:h.room,buy_in:490});
    return {seats:[h,guest],start:await send(h,'start')};
  }

  async function deal(street) {
    const {seats,start}=await table();
    let v=start;
    while(v.hand.street!==street) {
      const who=seats[v.hand.actor];
      const legal=(await state(who)).hand.legal;
      v=await send(who,legal.check?'check':'call');
    }
    const {actor,board,pot}=v.hand;
    const oop=seats[actor], ip=seats[1-actor];
    async function cards(i) {
      const own=(await state(seats[i])).hand.seats[i].cards;
      assert.equal(own.length,2);
      return [own.join('')];
    }
    const cfg={board,pot,stack:Math.min(...v.hand.seats.map(s=>s.stack)),min_bet:v.bb,
      bets:[100],raises:[50],max_raises:1,iterations:20,algorithm:'dcfr',
      oop:await cards(actor),ip:await cards(1-actor)};
    return {cfg,oop,ip};
  }

  async function study(config) {
    const [path,done]=await solve(api,config);
    assert.equal(done.status,'done',done.error);
    return {job:path.slice('jobs/'.length),tree:done.result};
  }

  async function bound(who,job,node,paid,unmatched=0) {
    const before=await state(who);
    const {seq}=before;
    const path='decisions/studies';
    assert.deepEqual((await api(path,{seq},who)).studies,[]);
    const {studies}=await api(path,{seq,jobs:[job]},who);
    assert.equal(studies.length,1);
    const match=studies[0];
    for (const key of ['actions','strategy','ev','combo','cards']) assert.ok(!Object.hasOwn(match,key));
    assert.equal(match.node,node.id);
    assert.equal(match.job,job);
    assert.equal(match.pot+unmatched,before.hand.pot);
    assert.equal(match.unmatched,unmatched);
    assert.equal(match.invested,paid);
    assert.equal(match.actor,node.actor);
    const query={seq,decision_id:'tree',job,budget_ms:1000};
    const advice=await api('decisions',query,who);
    assert.deepEqual(advice,await api('decisions',query,who));
    assert.equal(advice.source,'study');
    for (const [key,value] of Object.entries(match)) assert.deepEqual(advice.study[key],value);
    assert.equal(node.combos.length,1);
    const row=node.combos[0];
    assert.equal(advice.actions.length,node.actions.length);
    advice.actions.forEach((move,i)=>{
      near(move.frequency,row.strategy[i]);
      near(move.root_ev,row.action_ev[i]);
      near(move.ev,row.action_ev[i]+paid);
      if (move.action==='fold') near(move.ev,0);
    });
    assert.deepEqual((await state(who)).hand,before.hand);
    return advice;
  }

  async function reraise() {
    const {cfg,oop,ip}=await deal('river');
    const {job,tree:{nodes}}=await study(cfg);
    const root=nodes[0];
    await bound(oop,job,root,0);
    await send(oop,'check');
    const checked=nodes[root.actions[0].child];
    await bound(ip,job,checked,0);
    await send(ip,'raise_to',200,{to:10});
    const facing=nodes[checked.actions[1].child];
    await bound(oop,job,facing,0);
    const edge=facing.actions.find(e=>e.label.startsWith('Raise to '));
    await send(oop,'raise_to',200,{to:edge.to});
    const answer=await bound(ip,job,nodes[edge.child],10);
    assert.ok(Object.hasOwn(answer.study,'local_mean_gap_pct'));
    await send(ip,'call');
    await api('decisions/studies',{seq:answer.seq,jobs:[job]},ip,409);
  }

  async function excess() {
    const {cfg,oop,ip}=await deal('river');
    const {job,tree:{nodes}}=await study({...cfg,allow_all_in:true});
    const checked=nodes[nodes[0].actions[0].child];
    const jam=checked.actions.find(a=>a.to===cfg.stack);
    await send(oop,'check');
    await send(ip,'all_in');
    const answer=await bound(oop,job,nodes[jam.child],0,10);
    assert.deepEqual(answer.actions.map(a=>a.action),['fold','call']);
  }

  async function runout() {
    const {cfg,oop,ip}=await deal('turn');
    const {job,tree}=await study({...cfg,max_raises:0,raises:[],iterations:4});
    const {nodes}=tree;
    const bet=nodes[0].actions[1];
    await send(oop,'raise_to',200,{to:bet.to});
    const facing=nodes[bet.child];
    const {study:match}=await bound(ip,job,facing,0);
    const audit=tree.turn_quality[facing.id];
    near(match.own_path,1);
    near(match.local_mean_gap_pct,50*(audit.ip_gain+audit.oop_gain)/facing.pot);
    assert.ok(match.continuation_shift!=null);
    const v=await send(ip,'call');
    const river=v.hand.board.at(-1);
    const call=facing.actions.find(a=>a.label.startsWith('Call '));
    const {child}=call.runouts.find(e=>e.card===river);
    await bound(oop,job,nodes[child],10);
    await send(oop,'check');
    await bound(ip,job,nodes[nodes[child].actions[0].child],10);
  }

  async function post(path,who,payload,status) {
    const response=await fetch(base+'/api/'+path,{method:'POST',redirect:'error',
      headers:{'X-Room':who.room,'X-Token':who.token,'Content-Type':'application/json'},
      body:JSON.stringify(payload),signal:AbortSignal.timeout(4000)});
    assert.equal(response.status,status);
    return response;
  }

  async function exact() {
    const {cfg,oop,ip}=await deal('river');
    const {job:match}=await study(cfg);
    const {job:short}=await study({...cfg,root_only:true});
    const {job:blocked}=await study({...cfg,locks:[{node:0,combo:cfg.oop[0],strategy:[1,0]}]});
    const {job:wrong}=await study({...cfg,bets:[90]});
    const {seq}=await send(oop,'raise_to',200,{to:10});
    const query={seq,jobs:[short,blocked,wrong,match,match]};
    const path='decisions/studies';
    await api(path,query,oop,409);
    await api(path,query,{...ip,token:'no'},401);
    for(const jobs of [Array(33).fill(match),['bad']]) await api(path,{...query,jobs},ip,422);
    const rejected=await post(path,ip,{...query,unknown:1},422);
    await rejected.body.cancel();
    await api(path,{...query,seq:seq-1},ip,409);
    const {studies}=await api(path,query,ip);
    assert.deepEqual(studies.map(m=>m.job),[match]);
    for(const job of [wrong,short,blocked]) await api('decisions',{seq,job,decision_id:'miss'},ip,409);
  }

  async function timing() {
    const {seats:[who,other],start}=await table();
    const query={seq:start.seq,decision_id:'time',max_samples:24,budget_ms:1000};
    async function request(seat,status) {
      const res=await post('decisions',seat,query,status);
      const header=res.headers.get('server-timing');
      const entries=header ? Object.fromEntries(header.split(', ').map(t=>t.split(';dur='))) : {};
      return [entries,await res.json()];
    }
    assert.deepEqual((await request(other,409))[0],{});
    const [first,advice]=await request(who,200);
    assert.deepEqual(Object.keys(first),['acquire','queue','search','validate','commit','total']);
    const elapsed=Object.entries(first).reduce((n,[key,value])=>key==='total'?n:n+Number(value),0);
    near(elapsed,Number(first.total),.05);
    const [repeat,cached]=await request(who,200);
    assert.deepEqual(Object.keys(repeat),['acquire','total']);
    assert.deepEqual(cached,advice);
  }

  await reraise();
  await excess();
  await runout();
  await exact();
  await timing();
  console.log('PASS both seats, raise EVs, unmatched chips, real river runout, study eligibility, timing and retries');
});
