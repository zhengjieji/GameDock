'use strict';
const assert=require('node:assert/strict');
const {run}=require('./service.cjs');
const {Client}=require('../sdk/client.cjs');
const near=(x,y)=>assert(Number.isFinite(x)&&Math.abs(x-y)<1e-7,'Expected '+y+', got '+x);
const AA='AsAd',KK='KsKh',board=['Ac','Ah','Kc','Kd','2d'];
const base={pot:100,stack:100,bets:[100],iterations:1,oop:[AA],ip:[KK],save_checkpoint:true,board};
const lock=(node,combo,p)=>({node,combo,strategy:[p,1-p]});
run(async({base:origin})=>{
  const client=new Client(origin);
  async function solve(cfg,profile,optimal,improvement){
    const job=await client.submit(cfg);
    const r=await client.wait(job);
    assert.equal(r.status,'done');
    const v=r.result;
    const key=['flop_quality','turn_quality','river_quality'][cfg.board.length-3];
    const quality=v[key][0];
    near(quality.oop_gain+quality.ip_gain,v.gap);
    const root=v.nodes[0];
    assert.deepEqual(root.board,cfg.board);
    for(const n of v.nodes){
      const k=['flop_quality','turn_quality','river_quality'][n.board.length-3];
      const q=v[k][n.id];
      assert.equal(q.rows.length,n.combos.length);
      n.combos.forEach((c,i)=>{
        assert.equal(c.strategy.length,n.actions.length);
        near(c.strategy.reduce((n,x)=>n+x,0),1);
        if(q.rows[i]!==null){
          assert.equal(q.rows[i][0],c.combo);
          assert.equal(q.rows[i].length,2+n.actions.length);
          assert(q.rows[i].slice(1).every(Number.isFinite));
        }
      });
    }
    for(const [i,x] of (profile||[]).entries())near(root.combos[0].action_ev[i],x);
    for(const [i,x] of (optimal||[]).entries())near(quality.rows[0][i+2],x);
    if(improvement!==undefined)near(quality.oop_gain,improvement);
    return {v,job,key};
  }
  const bet=lock(1,KK,0),call=lock(3,KK,.25);
  await solve({...base,locks:[bet,call]},[100,175],[200,175],62.5);
  await solve({...base,locks:[bet,call,lock(2,AA,.25)]},[150,175],[150,175],12.5);
  await solve({...base,board:['Kc','7h','6s','3h','2d'],oop:['KdJd'],ip:['AsAh','QsQd'],
    locks:['AsAh','QsQd'].map(h=>lock(1,h,0))},[25,75],[50,75],25);
  await solve({...base,oop:[{combo:AA,weight:.001},{combo:'3c4c',weight:1}],
    locks:[lock(0,'3c4c',0),bet,lock(3,KK,1)]},[100,100],[200,100],100/1001);
  for(const p of [0,.00001])await solve({...base,locks:[lock(0,AA,p),bet,lock(3,KK,1)]},[100,100],[200,100],100*p);
  const turn={...base,board:board.slice(0,4)};
  const tree=(await solve(turn)).v.nodes;
  const child=(n,index)=>tree[n.actions[index].child];
  const id=n=>n.source_id??n.id;
  const deals=child(tree[0],0).actions[0].runouts;
  assert.equal(deals.length,44);
  for(const jams of [44,22]){
    const locks=[lock(id(child(tree[0],0)),KK,1),lock(id(child(tree[0],1)),KK,.25)];
    for(const [i,d] of deals.entries()){
      const node=tree[d.child];
      locks.push(lock(id(child(node,0)),KK,Number(i>=jams)),lock(id(child(node,1)),KK,1));
    }
    const best=jams===44?200:150;
    const {v,job,key}=await solve({...turn,locks},[100,175],[best,175],Math.max(175,best)-137.5);
    const saved=await client.checkpoint(job);
    const card=deals[0].card;
    for(const r of [await client.viewCheckpoint(saved,[card]),await client.viewJob(job,[card])]){
      assert.deepEqual(r.result[key][0],v[key][0]);
    }
  }
  const {v,job,key}=await solve({...base,board:board.slice(0,3),large_tree:true,backend:'cpu',threads:2,
    locks:[lock(1,KK,1)]},[131.25,150],[175,150],34.375);
  near(v[key][0].ip_gain,40.625);
  for(const cards of [['2c','Ts'],['Ts','2c']]){
    const projection=(await client.viewJob(job,cards)).result;
    assert.deepEqual(projection[key][0],v[key][0]);
    assert(projection.nodes.some(n=>n.board.length===5&&n.board.slice(-2).join('')===cards.join('')));
  }
  console.log('PASS river, turn and flop values, locked continuation, blocked hands, zero reach and saved projections');
},['--workstation']);
