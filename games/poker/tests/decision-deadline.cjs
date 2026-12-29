'use strict';
// Distinguish cache retries from searches using each request's own HTTP timing.
const assert=require('node:assert/strict');
const {setTimeout:sleep}=require('node:timers/promises');
const {run}=require('./service.cjs');
const {checkpoints}=require('./checkpoint-validation.cjs');
const {indices,deck,sum}=require('./equity-oracles.cjs');
const stages=['acquire','queue','search','validate','commit'];
const search='x-pokerlab-search',timeout='x-pokerlab-timeout-stage';
const key=({seq,decision_id})=>({seq,decision_id});
const close=(x,y,eps=1e-7)=>assert(Number.isFinite(x)&&Number.isFinite(y)&&Math.abs(x-y)<=eps,x+' vs '+y);
const integer=x=>Number.isSafeInteger(x)&&x>=0;

function timing(raw) {
  const result={};
  for(const part of raw.split(',')) {
    const match=/^([a-z]+);dur=(\d+(?:\.\d+)?)$/.exec(part.trim());
    assert(match&&!(match[1] in result),raw);
    result[match[1]]=Number(match[2]);
  }
  assert.deepEqual(Object.keys(result),[...stages.slice(0,Object.keys(result).length-1),'total']);
  close(sum(Object.values(result)),2*result.total,.004);
  return result;
}
function parseSearch(raw,q,t) {
  const r={};
  for(const part of raw.split(';')) {
    const match=/^([a-z_]+)=(\w+)$/.exec(part.trim());
    assert(match&&!(match[1] in r),raw);
    const [,name,value]=match;
    if(name!=='outcome')assert(/^\d+$/.test(value));
    r[name]=name==='outcome'?value:Number(value);
  }
  assert(Object.keys(r).every(k=>['outcome','allowance_us','active','elapsed_us','samples'].includes(k)));
  assert(['complete','deadline','timeout','prefix'].includes(r.outcome));
  assert(r.active>=1&&r.active<=16&&r.allowance_us>=1000);
  const used=(t.acquire+t.queue)*1000,budget=q.budget_ms;
  const reserve=r.active>1?Math.min(18,Math.floor(budget/12)):Math.min(5,Math.floor(budget/20));
  const max=Math.max(1000,(budget-Math.max(1,reserve))*1000-used);
  assert(r.allowance_us<=max+2&&used+r.allowance_us<=budget*1000+2);
  if('samples' in r)assert(r.samples<=q.max_samples);
  return r;
}
function checkMoves(reply,state,included) {
  const h=state.hand,l=h.legal,me=h.seats[h.actor],rows=reply.actions,seen=new Set();
  assert(l&&me.roster_index===state.me);
  for(const {action:a,to,frequency} of rows) {
    assert(integer(to)&&!seen.has(a+to));
    seen.add(a+to);
    if(a==='raise_to')assert(l.min_raise_to&&to>=l.min_raise_to&&to<=l.max_raise_to);
    else {
      assert(!to&&['check','all_in','fold','call'].includes(a));
      assert(a==='check'?l.check:a==='all_in'?l.all_in:!l.check&&l.call_add>0);
    }
    assert(Number.isFinite(frequency)&&frequency>=0&&frequency<=1);
  }
  close(sum(rows.map(r=>r.frequency)),1);
  if(included!=null) {
    if(included===me.stack+me.bet)assert(seen.has('all_in0')&&!seen.has('raise_to'+included));
    else assert(seen.has('raise_to'+included));
  }
  const selected=rows[reply.selected];
  assert(integer(reply.selected)&&selected.frequency>0);
  assert.equal(reply.action,selected.action);assert.equal(reply.to,selected.to);
  if(reply.source==='study')return;
  assert(l.check?seen.has('check0'):seen.has('fold0')&&seen.has('call0'));
  const {samples:n,baseline}=reply;
  assert(integer(baseline)&&baseline<rows.length);
  assert.equal(reply.fallback,n<8);
  assert.equal(reply.source,n<8?'baseline':'rollout');
  if(n<8)assert(reply.selected===baseline&&selected.frequency===1);
  assert.equal(reply.ev,selected.ev);
  for(const [i,r] of rows.entries()) {
    assert.equal(r.visits,n);
    if(n) {
      assert(Number.isFinite(r.ev)&&r.ev>=-me.stack-1e-7);
      if(r.action==='fold')close(r.ev,0);
    } else assert.equal(r.ev,null);
    if(n<2) {
      assert(r.se===null&&r.paired_se===null&&!('difference_se' in r));
      continue;
    }
    assert(Number.isFinite(r.se)&&r.se>=0);
    const diff=r.difference_se;
    assert(diff.length===rows.length&&diff[i]===0);
    close(r.paired_se,diff[baseline]);
    for(const [j,b] of rows.entries()) {
      assert(Number.isFinite(diff[j])&&diff[j]>=0);
      close(diff[j],b.difference_se[i]);
      assert(diff[j]>=Math.abs(r.se-b.se)-1e-7&&diff[j]<=r.se+b.se+1e-7);
    }
  }
  if(n<8)return;
  // Reconstruct policy probabilities from the published, possibly partial batch.
  const risk=rows.map(r=>({all_in:me.stack,raise_to:r.to-me.bet,call:l.call_add})[r.action]??0);
  const decay=Math.min(1,Math.sqrt(32/n)),penalty=h.seats.length===2?.8:1.64;
  const temp=(.12*state.bb+.005*h.pot)*decay;
  const scores=rows.map((r,i)=>r.ev-penalty*r.paired_se-Math.max(0,risk[i]-risk[baseline])/n+
    (reply.book_action===i?.15*state.bb*decay:0));
  const mass=scores.map(v=>Math.exp((v-Math.max(...scores))/temp));
  rows.forEach((r,i)=>close(r.frequency,mass[i]/sum(mass),1e-9));
}
async function audit(service) {
  const {base,api,state,send}=service,version=(await api('health')).version;
  let searches=0,cached=0,timeouts=0,applies=0,rejections=0;
  async function http(q,who,expected=[200,408],route='decisions') {
    const response=await fetch(base+'/api/'+route,{
      method:'POST',headers:{'Content-Type':'application/json','X-Room':who.room,'X-Token':who.token},
      body:JSON.stringify(q),signal:AbortSignal.timeout(8000),redirect:'error',
    });
    const {headers:h,status}=response,raw=await response.text();
    assert(expected.includes(status),route+' expected '+expected+' received '+status+' '+raw.slice(0,160));
    if(route!=='decisions'||![200,408].includes(status))assert(!h.has(search));
    if(status!==408)assert(!h.has(timeout));
    if(![200,408].includes(status))assert(!h.has('server-timing'));
    return {status,h,raw,b:status===200?JSON.parse(raw):null};
  }
  async function reject(q,who,status=409,apply=false) {
    await http(q,who,[status],apply?'decisions/apply':'decisions');rejections++;
  }
  async function table(capacity,river=false) {
    const host=await api('create',{name:'P0',capacity,bots:0,sb:2,bb:5,min_buy_in:20,max_buy_in:800,buy_in:500});
    const seats=[host];
    for(let i=1;i<capacity;i++)seats.push(await api('join',{room:host.room,name:'P'+i,buy_in:500-i*10}));
    let current=await send(host,'start');
    for(let i=0;i<=4*capacity;i++) {
      const h=current.hand,who=seats[h.seats[h.actor].roster_index],s=await state(who);
      if(!river||h.street==='river')return {who,s,seats};
      current=await send(who,s.hand.legal.check?'check':'call',200,{seq:s.seq});
    }
    assert.fail('Failed to reach river');
  }
  function check({status,h,b,raw},q,s,prior=null) {
    const t=timing(h.get('server-timing')),r=h.has(search)?parseSearch(h.get(search),q,t):null;
    if(status===408) {
      timeouts++;
      const stage=h.get(timeout);
      assert(!prior&&stages.includes(stage));
      assert.equal(Object.keys(t).at(-2),stage);
      if(['acquire','queue'].includes(stage))assert(!r);
      if(stage==='validate')assert(r);
      if(r)assert.equal(r.outcome,'timeout');
      return;
    }
    assert(b.seq===q.seq&&b.decision_id===q.decision_id&&b.version===version);
    if(prior) {
      cached++;
      assert.equal(raw,prior.raw);
      assert(!r);
      assert.deepEqual(Object.keys(t),['acquire','total']);
      return;
    }
    assert.deepEqual(Object.keys(t),[...stages,'total']);
    assert(Number.isFinite(b.server_ms)&&b.server_ms>=0&&b.server_ms<q.budget_ms&&b.server_ms<=t.total+.004);
    checkMoves(b,s,q.include_to);
    if(q.job) {assert(!r&&b.source==='study'&&b.study.job===q.job);return;}
    searches++;
    assert(['cards','seats','token','hole'].every(k=>!(k in b)));
    assert(integer(b.seed));
    if(q.use_book)assert(integer(b.book_action)&&b.book_action<b.actions.length);
    else assert(!('book_action' in b));
    assert(integer(b.samples)&&b.samples<=q.max_samples);
    assert.equal(b.stop_reason,b.samples===q.max_samples?'samples':'deadline');
    assert.equal(b.range_model,q.range_model??(q.conditioned?'conditioned_v1':'legacy_v1'));
    assert(Number.isFinite(b.elapsed_ms)&&b.elapsed_ms>=0&&b.elapsed_ms<=b.server_ms+.002);
    assert.equal(r.samples,b.samples);
    close(r.elapsed_us,b.elapsed_ms*1000,.501);
    if(r.outcome==='prefix')assert(b.samples>=8&&r.elapsed_us<=r.allowance_us+1);
    else assert.equal(r.outcome,b.samples===q.max_samples?'complete':'deadline');
  }
  async function query(q,{who,s},complete=true) {
    const r=await http(q,who);
    check(r,q,s);
    if(r.status===408) {
      assert(!complete);
      await reject(key(q),who,409,true);
      return;
    }
    if(complete&&!q.job)assert.equal(r.b.samples,q.max_samples);
    check(await http(q,who),q,s,r);
    return r;
  }
  async function apply(q,{who,s},reply) {
    const results=await Promise.all(indices(4).map(()=>http(key(q),who,[200,409],'decisions/apply')));
    assert.deepEqual(results.map(r=>r.status).sort(),[200,409,409,409]);
    const committed=results.find(r=>r.status===200).b;
    assert.equal(committed.seq,s.seq+1);
    assert.equal((await state(who)).seq,committed.seq);
    const old=s.hand.events,moves=committed.hand.events,first=moves[old.length];
    assert.deepEqual(moves.slice(0,old.length),old);
    assert.equal(first.seat,s.hand.actor);
    const {action,to}=reply.b;
    if(action==='raise_to')assert(['bet','raise'].includes(first.kind)&&first.to===to);
    else if(action==='all_in')assert(first.all_in);
    else assert.equal(first.kind,action);
    await reject(key(q),who,409,true);
    await reject(q,who);
    applies++;
  }
  {
    const t=await table(2),{who,s,seats}=t,other=seats.find(x=>x!==who),invalid={...who,token:'invalid'};
    const q={seq:s.seq,decision_id:'race',budget_ms:1000,max_samples:128,include_to:73};
    for(const change of [{seed:42},{budget_ms:1},{max_samples:10001}])await reject({...q,...change},who,422);
    for(const change of [{include_to:6},{seq:s.seq-1},{conditioned:true,range_model:'conditioned_v2'}])
      await reject({...q,...change},who);
    await reject(q,other);await reject(q,invalid,401);
    const burst=await Promise.all(indices(6).map(()=>http(q,who)));
    const fresh=burst.filter(r=>'search' in timing(r.h.get('server-timing')));
    assert.equal(fresh.length,1);
    assert.equal(fresh[0].b.samples,q.max_samples);
    for(const r of burst)check(r,q,s,r===fresh[0]?null:fresh[0]);
    for(const [actor,code] of [[other,409],[invalid,401]]) {
      await reject(q,actor,code);await reject(key(q),actor,code,true);
    }
    for(const change of [{include_to:74},{range_model:'conditioned_v2'},{budget_ms:999}])await reject({...q,...change},who);
    const variants=[{max_samples:1},{max_samples:7},{max_samples:8},{conditioned:true},{range_model:'conditioned_v1'},
      {range_model:'conditioned_v2',include_to:500},{range_model:'conditioned_v3',use_book:true}];
    for(const [i,opts] of variants.entries())await query({...q,decision_id:'v'+i,max_samples:32,...opts},t);
    await reject({...q,decision_id:'ninth'},who,429);
    check(await http(q,who),q,s,fresh[0]);
    assert.deepEqual((await state(who)).hand,s.hand);
    await apply(q,t,fresh[0]);
  }
  const trial={max_samples:10000,range_model:'conditioned_v2',include_to:73};
  {
    const {who,s}=await table(3);
    const q={...trial,seq:s.seq,decision_id:'manual',budget_ms:180};
    const pending=http(q,who,[200,408,409]);
    await sleep(10);
    const result=await send(who,'raise_to',200,{to:73,seq:q.seq}),estimate=await pending;
    assert.equal(result.seq,q.seq+1);assert.equal((await state(who)).seq,result.seq);
    assert.equal(result.hand.events.at(-1).to,73);
    if(estimate.status!==409)check(estimate,q,s);
    await reject(q,who);await reject(key(q),who,409,true);
  }
  let delivered=0;
  const scenarios=[];
  for(const [size,budget_ms] of [[2,40],[3,50],[6,70],[9,90]]) {
    const t=await table(size);
    scenarios.push({t,q:{...trial,seq:t.s.seq,decision_id:'parallel_'+size,budget_ms}});
  }
  const replies=await Promise.all(scenarios.map(({t,q})=>http(q,t.who)));
  for(const [i,r] of replies.entries()) {
    const {q,t}=scenarios[i],{who,s}=t;
    check(r,q,s);
    assert.deepEqual((await state(who)).hand,s.hand);
    if(r.status===408){await reject(key(q),who,409,true);continue;}
    check(await http(q,who),q,s,r);
    if(r.b.samples<q.max_samples) {
      delivered+=Number(r.b.samples>=8);
      await apply(q,t,r);
    }
  }
  {
    const t=await table(9),{who,s}=t;
    const q={...trial,seq:s.seq,decision_id:'long',budget_ms:150};
    const short={...q,decision_id:'short',budget_ms:2};
    const pending=http(q,who);
    await sleep(12);
    const quick=await http(short,who),long=await pending;
    check(long,q,s);check(quick,short,s);
    if(quick.status===408) {
      await reject(key(short),who,409,true);
      await query(short,t,false);
    } else check(await http(short,who),short,s,quick);
    if(long.status===408)await reject(key(q),who,409,true);
    else {
      check(await http(q,who),q,s,long);
      delivered+=Number(long.b.samples>=8&&long.b.samples<q.max_samples);
      await apply(q,t,long);
    }
    assert(delivered,'No early stop delivered a usable sample');
  }
  {
    const t=await table(2,true),{who,s}=t,h=s.hand,cards=h.seats[h.actor].cards;
    const q={seq:s.seq,decision_id:'river',budget_ms:1000,max_samples:32,include_to:37,range_model:'conditioned_v2'};
    await reject({...q,range_model:'conditioned_v3'},who);
    await query(q,t);
    const free=deck.filter(c=>!cards.concat(h.board).includes(c)),combo=cards.toReversed().join('');
    const c=checkpoints(service);
    const job=await c.submit({board:h.board,oop:[combo],ip:[free.slice(0,2).join('')],pot:h.pot,
      stack:Math.min(...h.seats.map(x=>x.stack)),min_bet:s.bb,bets:[100],iterations:50,algorithm:'dcfr',
      locks:[{node:0,combo,strategy:[0,1]}]});
    await c.wait(job);
    const study={seq:s.seq,decision_id:'study',budget_ms:1000,job};
    await reject({...study,include_to:10},who);
    const r=await query(study,t);
    assert.equal(r.b.action,'raise_to');assert.equal(r.b.to,h.pot);
  }
  console.log('PASS deadline, single computation, atomic application and matched study',
    JSON.stringify({searches,cached,delivered,timeouts,applies,rejections}));
}
if(require.main===module)run(audit);
