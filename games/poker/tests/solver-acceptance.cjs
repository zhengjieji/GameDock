'use strict';

// Product acceptance on a disposable server or an explicitly selected loopback container.
const assert = require('node:assert/strict');
const {setTimeout: sleep} = require('node:timers/promises');
const {run} = require('./service.cjs');

const river = {
  board: ['2c','5d','8s','Jh','Kc'], oop: ['AsAd','7h6h',{combo:'KdQd',weight:0.4}],
  ip: ['QcQd','8h8d','AhTs'], pot:100, stack:450,
  bets:[50,100], raises:[70,100], max_raises:2, iterations:300,
};
const flop = {board:['As','Kd','2h'], oop:['AhAc','3c4c'], ip:['KsKh'],
  pot:100, stack:50, bets:[50], iterations:60};
const turn = {...flop, board:[...flop.board,'7s'], ip:['KsKh','QdQh'],
  stack:100, raises:[100], max_raises:1, iterations:250};
const sum = values => values.reduce((x,y) => x+y,0);
function near(a,b,tolerance=5e-8) {
  assert.ok(Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= tolerance,
    'expected '+a+' to be within '+tolerance+' of '+b);
}

// Independent five-card ordering. Encode a category followed by five base-15
// digits, so that ordinary numeric comparisons handle every kicker and tie.
function rank5(cards) {
  assert.equal(cards.length,5);
  const ranks = cards.map(c => '..23456789TJQKA'.indexOf(c[0])).sort((x,y) => y-x);
  const groups = Object.entries(Object.groupBy(ranks,r => r)).map(([r,g])=>[g.length,Number(r)])
    .sort(([n,r],[m,s]) => m-n || s-r);
  const flush = new Set(cards.map(c=>c[1])).size === 1;
  const wheel = ranks.join() === '14,5,4,3,2';
  const straight = groups.length===5 && (ranks[0]-ranks[4]===4 || wheel);
  const pattern = groups.map(([n])=>n).join('');
  const category = straight ? (flush ? 8 : 4) : flush ? 5 :
    ({41:7,32:6,311:3,221:2,2111:1}[pattern] || 0);
  const digits = straight ? [wheel ? 5 : ranks[0]] : groups.map(([,r])=>r);
  let score=category;
  for (let i=0;i<5;i++) score = score*15 + (digits[i]||0);
  return score;
}

function* pairs(deck) {
  for (let i=0;i<deck.length-1;i++)
    for (let j=i+1;j<deck.length;j++) yield [deck[i],deck[j]];
}

const split = combo => [combo.slice(0,2),combo.slice(2)];
function showdown(combo,board) {
  const pool = [...split(combo),...board];
  let best=-1;
  for (const skip of pairs(pool)) best=Math.max(best,rank5(pool.filter(c=>!skip.includes(c))));
  return best;
}

// Enumerate legal deals. At a decision, the player knows their hand but not
// which opposing hand reached the node, even in the best-response pass.
function checkRiver(config,result) {
  const pot=config.pot;
  const fee=matched=>Math.min(config.rake_cap||0,Math.floor((pot+2*matched)*(config.rake_bps||0)/10000));
  const tree = new Map(result.nodes.map(n=>[n.id,n]));
  const rows = new Map(result.nodes.map(n=>[n.id,new Map(n.combos.map(c=>[c.combo,c]))]));
  const weights = new Map(result.nodes.map(n=>[n.id,new Map()]));
  const ranges = [config.oop,config.ip].map(range=>
    range.map(x=>typeof x==='string' ? [x,1] : [x.combo,x.weight]));
  const ranks = new Map(ranges.flat().map(([hand])=>[hand,showdown(hand,config.board)]));
  const mass = space=>sum(space.map(([,w])=>w));

  function utility(me,optimize) {
    let total=0, deals=0;
    for (const [mine,weight] of ranges[me]) {
      const other = ranges[1-me].filter(([c])=>split(c).every(card=>!split(mine).includes(card)));
      deals += weight*mass(other);
      function walk(id,reach,paid,mineReach) {
        const node = tree.get(id);
        const actor = Number(node.actor==='ip');
        const hands = rows.get(id);
        const scores = node.actions.map((action,k)=>{
          const after = actor===me ? reach : reach.map(([c,v])=>[c,v*hands.get(c).strategy[k]]);
          const put = [...paid];
          if (action.to>0) put[actor]=action.to;
          if (action.child!==null) {
            const frequency = actor===me ? hands.get(mine).strategy[k] : 1;
            return walk(action.child,after,put,mineReach*frequency);
          }
          if (action.label==='Fold') return mass(after)*(actor===me ? -put[me] : pot+put[actor]-fee(put[actor]));
          assert.equal(put[0],put[1]);
          const prize=pot+put[0]+put[1]-fee(put[0]);
          return sum(after.map(([c,v])=>{
            const cmp = ranks.get(mine)-ranks.get(c);
            return v*(prize*(cmp>0 ? 1 : cmp<0 ? 0 : 0.5)-put[me]);
          }));
        });
        if (actor!==me) return sum(scores);
        if (optimize) return Math.max(...scores);
        const here=mass(reach);
        weights.get(id).set(mine,mineReach*here);
        const row=hands.get(mine);
        assert.equal(row.strategy.length,scores.length);
        assert.equal(row.action_ev.length,scores.length);
        // Compare even unused actions. Entirely unreachable hands have no EV.
        if (!mineReach || !here) assert.deepEqual(row.action_ev,scores.map(()=>null));
        else scores.forEach((score,i)=>near(row.action_ev[i],score/here,1e-7));
        return sum(scores.map((score,i)=>score*row.strategy[i]));
      }
      total += weight*walk(0,other,[0,0],weight);
    }
    return total/deals;
  }
  const oop=utility(0,false), ip=utility(1,false);
  if(config.rake_bps){
    assert.equal(result.rake_bps,config.rake_bps);
    assert.equal(result.rake_cap,config.rake_cap);
    near(result.expected_rake,pot-oop-ip,1e-7);
  }else near(oop+ip,pot,1e-7);
  for (const [id,combos] of weights) {
    const total=sum([...combos.values()]);
    for (const [hand,row] of rows.get(id)) near(row.reach,total ? combos.get(hand)/total : 0,1e-8);
  }
  near(oop,result.oop_ev);
  near(ip,result.ip_ev);
  near(utility(0,true)-oop+utility(1,true)-ip,result.gap);
  near(result.oop_ev+result.ip_ev+(result.expected_rake||0),pot);
}

async function submit(api,config) {
  return 'jobs/'+(await api('jobs',config,null,202)).id;
}
async function solve(api,config,timeout=20000) {
  const job=await submit(api,config);
  const until=performance.now()+timeout;
  while (performance.now()<until) {
    const info=await api(job+'?summary=true');
    if (['done','error','cancelled'].includes(info.status)) return [job,await api(job)];
    await sleep(20);
  }
  assert.fail('job did not complete');
}

async function rivers(api) {
  // Include a split against the other two aces, a blocked Qd and both
  // capped and uncapped terminals on the same tree. Re-price every action
  // and both best responses directly from public strategy frequencies.
  for(const [algorithm,rake_bps,rake_cap] of [['cfr_plus',375,7],['dcfr',550,31],['dcfr',10000,2000]]){
    const q={...river,ip:[...river.ip,'AhAc'],pot:101,algorithm,rake_bps,rake_cap};
    const [,done]=await solve(api,q);
    assert.equal(done.status,'done',done.error);
    checkRiver(q,done.result);
  }
  // Deterministic spread of pot and stack sizes, paired with all raise caps.
  let seed=471;
  function draw(limit) {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed>>>0)%limit;
  }
  for (let i=0;i<12;i++) {
    const config={...river, pot:20+draw(281), stack:50+draw(501), iterations:10+20*i,
      allow_all_in:i%2===0,max_raises:i%3};
    const [job,done]=await solve(api,config);
    assert.equal(done.status,'done',done.error);
    const result=done.result;
    checkRiver(config,result);
    assert.deepEqual(await api(job+'/nodes/0'),result.nodes[0]);
    const query={combo:'AsAd',node:0,board:config.board};
    assert.deepEqual((await api(job+'/strategy',query)).row,result.nodes[0].combos[0]);
    await api(job+'/strategy',{...query,board:[]},null,409);
  }
  const config={...river,pot:258,stack:610,bets:[50],raises:[],max_raises:0,iterations:50,
    exact_actions:[{path:[0],to:[97]},{path:[0,97],to:[211]},{path:[0,97,211],to:[325,610]}]};
  const plan=await api('jobs/estimate',config);
  assert.ok(plan.complete && plan.fits);
  const [,done]=await solve(api,config);
  assert.equal(done.status,'done',done.error);
  const result=done.result;
  for (const field of ['node_count','strategy_cells']) assert.equal(result[field],plan[field]);
  let node=result.nodes[0];
  for (const amount of [0,97,211]) {
    const match=node.actions.filter(a=>a.to===amount && a.child!==null);
    assert.equal(match.length,1);
    node=result.nodes[match[0].child];
  }
  assert.deepEqual(node.actions.filter(a=>a.to>211).map(a=>a.to),[325,610]);
  checkRiver(config,result);
  console.log('PASS independent river strategy, reach, EV, gap and precise wagers');
}

function normalization(config,result) {
  near(result.oop_ev+result.ip_ev,config.pot);
  result.nodes.forEach((node,i)=>{
    assert.equal(node.id,i);
    assert.equal(new Set(node.board).size,node.board.length);
    for (const c of node.combos) {
      near(sum(c.strategy),1);
      if (c.reach>0) {
        assert.equal(c.strategy.length,c.action_ev.length);
        assert.ok(c.action_ev.every(Number.isFinite));
        near(sum(c.strategy.map((p,k)=>p*c.action_ev[k])),c.ev);
      }
    }
  });
}

async function projectedTrees(api) {
  const plan=await api('jobs/estimate',flop);
  assert.deepEqual(plan.reasons,['export_bytes']);
  assert.deepEqual([plan.exported_nodes,plan.export_bytes],[8808,61015770]);
  const [,oversized]=await solve(api,flop);
  assert.match(oversized.error,/output exceeds/);
  for (const config of [{...flop,export_runout:['7s','9d']},turn]) {
    const [job,out]=await solve(api,config);
    assert.equal(out.status,'done',out.error);
    const {result}=out;
    normalization(config,result);
    assert.deepEqual(new Set(Object.keys(result.turn_quality)),
      new Set(result.nodes.filter(n=>n.board.length===4).map(n=>String(n.id))));
    const root={...config,root_only:true};
    delete root.export_runout;
    const [,summary]=await solve(api,root);
    assert.equal(summary.result.nodes.length,1);
    near(result.oop_ev,summary.result.oop_ev);
    assert.equal((await api(job+'?summary=true')).result.nodes,result.nodes.length);
    if (config.board.length!==3) continue;
    assert.equal(result.node_count,8808);
    assert.ok(Object.keys(result.river_quality).length);
    if (!process.env.POKERLAB_URL) await run(async ({api:large})=>{
      const health=await large('health');
      assert.ok(health.workstation && !health.high_memory);
      const [,all]=await solve(large,{...flop,large_tree:true},345000);
      assert.equal(all.status,'done',all.error);
      const full=all.result;
      assert.equal(full.nodes.length,8808);
      normalization(flop,full);
      for (const node of result.nodes) {
        const original=node.source_id;
        assert.deepEqual(node.combos,full.nodes[original].combos);
        const key={3:'flop_quality',4:'turn_quality',5:'river_quality'}[node.board.length];
        assert.deepEqual(result[key][node.id],full[key][original]);
      }
    },['--workstation']);
  }
  console.log('PASS flop and turn normalization, export bounds and projection');
}

async function cacheAndRanges(api) {
  const [,original]=await solve(api,river);
  const permute = s=>s.replace(/[cdhs]/g,x=>'shdc'['cdhs'.indexOf(x)]);
  const changed={...river, board:river.board.map(permute), ip:river.ip.map(permute),
    oop:river.oop.map(x=>typeof x==='string' ? permute(x) : {...x,combo:permute(x.combo)})};
  const [,permuted]=await solve(api,changed);
  assert.equal(permuted.source,'memory');
  assert.equal(permuted.result.gap,original.result.gap);
  assert.deepEqual(permuted.result.nodes[0].board,changed.board);
  assert.equal(permuted.result.nodes[0].combos[0].combo,changed.oop[0]);
  for (const invalid of [{...river,oop:['2cAh']},{...flop,iterations:20000}]) {
    const [,bad]=await solve(api,invalid);
    assert.equal(bad.status,'error');
  }
  const deck=[...'23456789TJQKA'].flatMap(rank=>[...'cdhs'].map(s=>rank+s)).filter(c=>!river.board.includes(c));
  const combos=[...pairs(deck)].map(pair=>pair.join(''));
  const [,full]=await solve(api,{...river,oop:combos,ip:combos,iterations:3,root_only:true});
  assert.equal(full.status,'done',full.error);
  assert.equal(full.result.pairs,(47*46/2)*(45*44/2));
  near(full.result.oop_ev+full.result.ip_ev,100,5e-7);
  console.log('PASS suit-isomorphic cache, dead cards and full ranges');
}

async function jobs(api) {
  const pause=(job,on)=>api(job,{pause:on},null,200,'PATCH');
  const cancel=job=>api(job,null,null,200,'DELETE');
  const job=await submit(api,{...flop,iterations:1301,root_only:true});
  assert.equal((await pause(job,true)).status,'paused');
  await sleep(80);
  const first=await api(job);
  await sleep(80);
  assert.equal((await api(job)).current,first.current);
  await pause(job,false);
  await cancel(job);
  assert.equal((await api(job)).status,'cancelled');
  const paused=[];
  try {
    for (const iterations of [1241,1242]) {
      const path=await submit(api,{...flop,iterations,root_only:true});
      paused.push(path);
      assert.equal((await pause(path,true)).status,'paused');
    }
    const third=await submit(api,{...river,iterations:311});
    for (let i=0;i<100;i++) {
      if ((await api(third+'?summary=true')).status==='done') break;
      await sleep(20);
    }
    assert.equal((await api(third)).status,'done');
  } finally {
    for (const path of paused) await cancel(path);
  }
  console.log('PASS cancellation, pause, resume and worker release');
}

async function concurrent({api,base,host,send,state}) {
  const h=await host();
  await api('join',{room:h.room,name:'Guest',buy_in:200});
  const {seq}=await send(h,'start');
  const headers={'X-Room':h.room,'X-Token':h.token,'Content-Type':'application/json'};
  const results=await Promise.all(Array.from({length:16},async()=>{
    const response=await fetch(base+'/api/command',{headers,method:'POST',redirect:'error',
      body:JSON.stringify({seq,action:'call'}),signal:AbortSignal.timeout(5000)});
    const result=await response.json();
    if (response.status===409) return false;
    assert.equal(response.status,200);
    assert.equal(result.seq,seq+1);
    return true;
  }));
  assert.equal(results.filter(Boolean).length,1);
  assert.equal((await state(h)).hand.pot,10);
  const invalid=await fetch(base+'/api/state',{headers:{...headers,Origin:'https://cross-origin.invalid'},
    redirect:'error',signal:AbortSignal.timeout(5000)});
  assert.equal(invalid.status,403);
  await invalid.body.cancel();
}

async function tournament({api,send,state}) {
  const a=await api('create',{name:'A',capacity:2,bots:0,sb:1,bb:2,ante:1,min_buy_in:100,
    buy_in:100,max_buy_in:100,mode:'tournament',levels:[{sb:1,bb:2,ante:1,hands:1},{sb:2,bb:4,ante:2,hands:2}]});
  const b=await api('join',{name:'B',room:a.room,buy_in:100});
  const start=await send(a,'start');
  assert.equal(start.hand.pot,5);
  assert.deepEqual(start.replay,[]);
  await send(a,'call');
  for(let i=0;i<7;i++) await send(i===0 || i%2 ? b : a,'check');
  for(const who of [a,b]) {
    const v=await state(who);
    assert.equal(v.replay.at(-1).street,'finished');
    assert.deepEqual(v.replay.flatMap(f=>f.log),v.hand.log);
    for(const f of v.replay.slice(0,-1)) {
      assert.deepEqual(f.seats[1-v.me].cards,[]);
      assert.ok(!f.payouts.some(Boolean));
      assert.equal(sum(f.seats.map(p=>p.stack))+f.pot,200);
    }
  }
  await send(b,'rebuy',409,{buy_in:100});
  const v=await send(a,'start');
  assert.deepEqual([v.level,v.sb,v.bb,v.ante],[2,2,4,2]);
}

async function acceptance(service) {
  const {api}=service;
  await rivers(api);
  await projectedTrees(api);
  await cacheAndRanges(api);
  await jobs(api);
  await concurrent(service);
  await tournament(service);
  assert.deepEqual((await api('study/icm',{stacks:[1,1,1],payouts:[60,30]})).ev,[30,30,30]);
  await api('study/equity',{hero:'AsAs',board:[],players:3,samples:100,seed:3},null,422);
  const match=await api('study/match',{players:9,rounds:3,kind:'loose',baseline:'loose',seed:4,sb:1,bb:3,buy_in:600});
  near(match.bb100,0);
  console.log('PASS concurrent commands, origin policy, tournament visibility, ICM, equity and match study');
}

module.exports={rank5,checkRiver,solve};
if(require.main===module) run(acceptance);
