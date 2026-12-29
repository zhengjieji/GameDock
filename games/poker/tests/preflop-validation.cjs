'use strict';
// Verify practice and review independently, including the paired-error matrix
// and a primal/dual certificate for robust preflop strategies.
const {run}=require('./service.cjs');
const assert=require('node:assert/strict');
const fixture=n=>require('../docs/examples/preflop-'+n+'.json');
const example=n=>require('../sdk/examples/'+n+'.json');
const sum=v=>v.reduce((a,b)=>a+b,0);
const near=(x,y,epsilon=1e-7)=>assert(Math.abs(x-y)<=epsilon,'Inconsistent values: '+x+' vs '+y);
const dot=(a,b)=>sum(a.map((x,i)=>x*b[i]));
function distribution(arr,n){
  assert.equal(arr.length,n);
  assert(arr.every(p=>p>=0&&p<=1));
  near(sum(arr),1,1e-9);
}
function certificate(m,n,profiles=3){
  assert.equal(m.profiles.length,profiles);
  assert.equal(m.selection_samples,32768);
  assert.equal(m.validation_samples,131072);
  const strategy=m.strategy,weights=m.model_weights;
  distribution(strategy,n);distribution(weights,profiles);
  const losses=[],validation=[];
  for(const row of m.profiles){
    const matrix=row.difference_se;
    distribution(row.frequencies,n);
    for(let i=0;i<n;i++){
      const rep=m.representative_indices[i];
      assert(Number.isInteger(rep)&&rep>=0&&rep<n&&m.representative_indices[rep]===rep);
      if(i!==rep)assert(strategy[i]===0&&row.frequencies[i]===0);
      assert(matrix[i].every((s,j)=>Number.isFinite(s)&&s>=0&&s===matrix[j][i]));
      assert.equal(matrix[i][i],0);
      assert(row.se[i]>=0&&row.selection_se[i]>=0);
    }
    const spread=matrix.map(v=>dot(strategy,v.map(e=>e*e)));
    const offset=dot(strategy,spread)/2;
    row.vs_strategy_se.forEach((se,i)=>near(se*se,spread[i]-offset));
    near(row.strategy_ev,dot(strategy,row.ev));
    losses.push(row.selection_ev.map(v=>Math.max(...row.selection_ev)-v));
    validation.push(Math.max(...row.ev)-row.strategy_ev);
  }
  const primal=Math.max(...losses.map(v=>dot(strategy,v)));
  const dual=Math.min(...strategy.map((_,i)=>dot(weights,losses.map(row=>row[i]))));
  near(m.max_regret,primal);near(m.lower_bound,dual);near(primal,dual);
  near(m.validated_max_regret,Math.max(...validation));
  return m;
}
const key=r=>r.action+':'+r.to;
const withoutTime=o=>JSON.parse(JSON.stringify(o,(k,v)=>k.endsWith('_ms')?undefined:v));
module.exports={certificate,near,distribution,dot,sum};
if(require.main===module)run(async({api,base})=>{
  const post=(data,path='preflop_drill')=>api('study/'+path,data);
  const reject=async (data,path='preflop_drill')=>{
    const reply=await fetch(base+'/api/study/'+path,{method:'POST',body:JSON.stringify(data),headers:{'Content-Type':'application/json'}});
    assert.equal(reply.status,422,path+' invalid request');await reply.text();
  };
  const spots=fixture('positions');
  assert.deepEqual(spots.map(q=>q.players),[2,3,4,5,6,7,8,9]);
  for(const q of spots){
    const {answer,seed,max_samples,budget_ms,...input}=q;
    const book=await post(input,'book');
    assert.equal(book.table.length,169);
    const question=await post({...input,seed});
    assert.deepEqual(Object.keys(question).sort(),['actors','choices','hero','position']);
    assert.deepEqual(question.choices.map(key),book.actions.map(key));
    assert.deepEqual(question.actors,book.actors);
    assert(!question.choices.some(r=>key(r)===key(answer)));
    const results=[];
    for(const seed of [42,109,42]){
      const result=await post({...q,max_samples:64,seed});
      results.push(result.evaluation);
      const {evaluation:e,position,choices,actors}=result;
      assert.deepEqual(position,question.position);
      assert.deepEqual(result.book,book);
      assert.deepEqual(result.answer,answer);
      assert.deepEqual(choices,[...question.choices,answer]);
      assert.equal(e.samples,64);
      assert(e.review_ready&&e.seed===seed&&e.stop_reason==='samples');
      assert(!('jam_check' in result));
      assert.deepEqual(e.actions.map(key),choices.map(key));
      const {sb,bb,stacks,ante,hero,players}=q;
      const review=await post({stacks,sb,bb,ante,rake_bps:0,rake_cap:0,viewer:position.actor,button:Math.max(0,players-3),board:[],
        hole:[hero.slice(0,2),hero.slice(2)],seed,max_samples:64,budget_ms,
        history:q.history.map((m,i)=>({...m,seat:actors[i],street:'preflop'})),explain:seed===42,
        include_to:choices.filter(r=>r.action==='raise_to').map(r=>r.to)},'review');
      assert.deepEqual(review.position,position);
      for(const f of ['method','range_model','range_basis','seed','samples','stop_reason','review_status','review_ready'])assert.deepEqual(review[f],e[f]);
      const ids=choices.map(r=>review.actions.findIndex(v=>key(v)===key(r)));
      for(const [i,j] of ids.entries()){
        assert(j>=0);
        const expected={...review.actions[j]};
        for(const f of ['difference_se','difference_loo'])expected[f]=ids.map(k=>expected[f][k]);
        assert.deepEqual(e.actions[i],expected);
      }
      if(review.explanation){
        const jam=review.actions.findIndex(a=>a.action==='all_in');
        const branches=review.explanation.responses[jam].branches;
        near(sum(branches.filter(b=>b.count).map(b=>b.count*b.mean_ev))/review.samples,review.actions[jam].ev);
      }
    }
    assert.deepEqual(withoutTime(results[0]),withoutTime(results[2]));
  }
  const move=(action,to=0)=>({action,to});
  const short={players:3,sb:1,bb:2,stacks:[100,9,100],hero:'QcQh',history:[move('raise_to',6)],max_samples:32};
  const partial=await post({...short,answer:move('raise_to',9)});
  assert.deepEqual(partial.answer,move('all_in'));assert.equal(partial.position.legal.min_raise_to,null);
  assert.deepEqual((await post({...short,history:[...short.history,move('all_in'),move('call')]})).choices,[move('fold'),move('call')]);
  assert.deepEqual((await post({...short,players:2,stacks:[100,9],history:[move('all_in')],answer:move('all_in')})).answer,move('call'));
  const low=await post({...short,answer:move('call'),max_samples:1});
  assert(!low.evaluation.review_ready && !low.evaluation.actions.length);
  assert((await post({...short,answer:move('call')})).evaluation.review_ready);
  const holdout=fixture('holdout');
  for(const q of [holdout[1],holdout[2],holdout[5],spots[7],...fixture('robustness').slice(0,2)]){
    const input={...q,seed:71,max_samples:128,budget_ms:2000,table:true};
    const a=await post(input),b=await post({...input,adaptive:true});
    assert.deepEqual(a.position,b.position);assert.deepEqual(a.choices,b.choices);
    assert.equal(b.adaptive.table.length,169);
    assert.deepEqual(withoutTime(b),withoutTime(await post({...input,adaptive:true})));
    assert.equal(b.evaluation.samples,128);
  }
  for(const [kind,file] of [['preflop_drill','preflop-adaptive'],['review','review-adaptive']]){
    const q={...example(file),seed:0,stress:true,max_samples:64};
    for(const training_seed of [null,true,false,-1,2**53,1.5,'0',[0]])await reject({...q,training_seed},kind);
    await reject({...q,adaptive:false,training_seed:0},kind);
    for(const training_seed of [0,42,Number.MAX_SAFE_INTEGER]){
      const v=await post({...q,training_seed},kind);
      assert.equal(v.adaptive.training_seed,training_seed);
      assert.equal(v.jam_check.seed,0);
      assert.equal((v.evaluation||v).samples,64);
      assert.deepEqual(v.adaptive.actions.map(key),(v.evaluation||v).actions.map(key));
    }
  }
  const q=example('preflop-robust');
  for(const fields of [{robust:1},{table:true},{max_samples:128},{adaptive:false},{precision_samples:32768},{seed:2**53}])await reject({...q,...fields});
  for(const input of [q,example('preflop-robust-mix'),{...q,branch_check:true},
    {players:3,sb:5,bb:10,stacks:[1000,15,20],hero:'AsKd',seed:Number.MAX_SAFE_INTEGER,inspect:true,adaptive:true,robust:true,include_to:57,second_to:73}]){
    const result=await post(input);
    const m=certificate(result.robust,result.choices.length);
    if(input.branch_check)certificate(result.branch_check,result.choices.length,6);
    if(input===q){
      for(const precision_samples of [32768,131072]){
        const v=await post({...q,robust:false,precision_samples});
        assert.deepEqual(v.choices,result.choices);
        assert.deepEqual(v.precision.representative_indices,m.representative_indices);
        for(const f of ['ev','se'])assert.deepEqual(v.precision.actions.map(r=>r[f]),m.profiles[0][(precision_samples===32768?'selection_':'')+f]);
      }
    }
  }
  console.log('PASS preflop practice, review EV and paired error parity, hidden answers, adaptive training seeds, precision and minimax certificates');
});
