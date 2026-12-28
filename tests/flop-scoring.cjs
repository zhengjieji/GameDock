'use strict';
// Independent oracle for real flop snapshots, not browser code. For each
// action compare the most favourable and least favourable gaps possible
// when keeping the policy or best-responding on that branch alone.
const assert=require('node:assert/strict');

function flopScore(doc,n,c){
  assert.equal(n.board.length,3);
  assert.ok(!c.locked&&c.reach>1e-8&&c.action_ev.every(Number.isFinite));
  const {request,result}=doc;
  const reasons=[];
  const limit=.005+1e-12;
  const chips=n.pot*limit;
  if(result.gap>2*request.pot*limit)reasons.push('global gap');
  const values=c.action_ev,top=Math.max(...values);
  if(c.strategy.some((v,i)=>v>=.01&&top-values[i]>chips))reasons.push('mixed strategy');
  let own=1;
  for(let at=n.id;at;){
    const parent=result.nodes.find(p=>p.actions.some(a=>a.child===at));
    assert.ok(parent&&parent.id<at);
    const j=parent.actions.findIndex(a=>a.child===at);
    if(parent.combos.reduce((w,row)=>w+row.reach*row.strategy[j],0)<1e-6)reasons.push('rare line');
    if(parent.actor===n.actor)own*=parent.combos.find(row=>row.combo===c.combo).strategy[j];
    at=parent.id;
  }
  if(own<1e-4)reasons.push('rare hand');
  if(!result.flop_quality)return {scored:false,reasons:[...reasons,'legacy'],br:null};
  const info=result.flop_quality[n.id];
  assert.equal(info.source_id,n.source_id??n.id);
  assert.deepEqual(info.board,n.board);
  assert.equal(info.actor,n.actor);
  const [combo,prior,...br]=info.rows[n.combos.indexOf(c)];
  assert.equal(combo,c.combo);
  assert.ok(Math.abs(prior-own)<1e-8);
  assert.equal(br.length,values.length);
  assert.ok(br.every((v,i)=>Number.isFinite(v)&&v>=values[i]-1e-7*n.pot));
  if(info.ip_gain+info.oop_gain>2*chips)reasons.push('local gap');
  const bounds=values.map((v,i)=>{
    let low=0,high=0;
    for(let j=0;j<values.length;j++)if(i!==j){
      low=Math.max(low,values[j]-br[i]);
      high=Math.max(high,br[j]-v);
    }
    return {low,high};
  });
  if(bounds.some(b=>b.low<=chips&&b.high>chips))reasons.push('threshold');
  const margin=top-Math.max(...br.filter((_,j)=>j!==values.indexOf(top)));
  if(margin<=chips&&br.some((v,i)=>v-values[i]>chips))reasons.push('continuation');
  return {scored:!reasons.length,reasons,br};
}

module.exports={flopScore};
