'use strict';
// Deterministic protocol and classification fixtures. No server, browser or
// generated poker strategy. Reuse the production replay prefix and validators.
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const vm=require('node:vm');
const {replay,me}=require('../docs/examples/river-response.json');

const requests=[];
let build,seed=30;
global.window=Object.assign(new EventTarget(),{riverAccount:{username:'Lin',canStudy:true}});
global.matchMedia=()=>({matches:true});
Object.defineProperty(global,'crypto',{value:{getRandomValues:xs=>xs.fill(++seed)}});
global.fetch=async(url,{method,body,signal})=>{
  assert.equal(url,'/api/study/review');
  assert.equal(method,'POST');
  const query=JSON.parse(body);
  requests.push(query);
  const result=await build(query,signal);
  return {ok:true,status:200,json:async()=>result};
};
for(const file of ['table.js','history-study.js','review-response.js','review.js'])
  vm.runInThisContext(readFileSync(join(__dirname,'../apps/web',file),'utf8'),{filename:file});
const {evaluateOriginal:evaluate}=window.riverReview;
const pre=replay[0],river=replay[10];
const opening=window.historyStudy.prepare(replay,0,me),bet=window.historyStudy.prepare(replay,10,me);
const labels=['raise','call','fold','check','none'];

function menu(names,values,ids=values.map((_,i)=>i)){
  return names.map((x,i)=>({
    action:typeof x==='number'?'raise_to':x,to:typeof x==='number'?x:0,
    ev:values[i],se:x==='fold'?0:.5,
    difference_se:values.map((v,j)=>ids[i]===ids[j]?0:x==='fold'||names[j]==='fold'?.5:.25),
    difference_loo:values.map((v,j)=>{
      const d=values[i]-v,w=ids[i]===ids[j]?0:.01;
      return [d-w,d+w];
    })
  }));
}
function base(position,query,actions){
  return {position:structuredClone(position),actions,seed:query.seed,samples:query.max_samples,
    method:'paired_rollout',range_model:'conditioned_v2',review_ready:true};
}
function later(q,groups=[[5,1,3],[5,1,3],[5,1,3]]){
  const menus=groups.map(v=>menu(['check',10,'all_in'],v));
  const {seed,max_samples:samples}=q;
  const replies={none:0,check:0,fold:0,call:samples,raise:0};
  const branches=labels.map(response=>({response,count:replies[response]}));
  return {...base(river,q,menus[0]),explanation:{responses:menus[0].map(()=>({branches}))},
    response_check:{method:'paired_call_thresholds',seed,samples,
      profiles:['base','price','guarded'].map((rule,k)=>({rule,actions:menus[k].map((a,i)=>
        ({...a,replies,shift:a.ev-menus[0][i].ev,shift_se:0}))}))}};
}
function first(q,{frame=pre,adaptive=[0,2,5,1],cover=false}={}){
  const {seed,max_samples:samples}=q,ids=cover?[0,1,3,3]:[0,1,2,3];
  const actions=menu(['fold','call',10,'all_in'],adaptive,ids);
  const frequencies=cover?[0,0,0,1]:[0,0,1,0];
  const ranks=[...'AKQJT98765432'];
  const table=ranks.flatMap((a,i)=>ranks.map((b,j)=>({
    class:i===j?a+b:i<j?a+b+'s':b+a+'o',visits:1,frequencies
  })));
  return {...base(frame,q,menu(['fold','call',10,'all_in'],cover?[0,2,5,5]:[0,3,6,1],ids)),
    adaptive:{method:'preflop_mccfr',seed,training_seed:seed,train_samples:169,samples,table,
      representative_indices:ids,actions:actions.map((a,i)=>({...a,frequency:frequencies[i],all_fold_frequency:i?.1:0}))},
    jam_check:{method:'prefix_jam_self_play',samples,seed,to:20,ev:1,se:.1,fold_ev:0,
      difference_se:.1,difference_loo:[.99,1.01],all_fold_frequency:.2,base_all_fold_frequency:.2}};
}

(async()=>{
  build=laterQuery=>later(laterQuery);
  const a=await evaluate(river,bet);
  assert.deepEqual([a.index,a.best,a.se,a.gap,a.samples,a.confirmed,a.warning],[1,0,.25,4,2000,true,'']);
  assert.deepEqual(a.rows[1],{action:'raise_to',to:10,label:'下注 10',ev:1,se:.5});
  const q=requests[0];
  assert.deepEqual(q,{...bet.request,include_to:[10],response_check:true,explain:true,
    max_samples:2000,seed:31,budget_ms:1250});
  assert.equal((await evaluate(river,bet)).confirmed,true);
  assert.equal(requests[1].seed,q.seed);
  for(const [groups,reason] of [
    [[[5,1,3],[0,6,3],[5,1,3]],/优劣反转/],
    [[[5,1,3],[5,4.5,3],[5,1,3]],/明显优势/],
    [[[5,1,3],[5,1,7],[5,1,3]],/改变对手跟注规则后，最高项发生变化/],
    [[[5,5,3],[5,5,3],[5,5,3]],/并列/]
  ]){
    build=q=>later(q,groups);
    const r=await evaluate(river,bet);
    assert.equal(r.confirmed,false);
    assert.match(r.warning,reason);
    if(!r.gap)assert.equal(r.best,r.index);
  }
  build=q=>later(q,[[1,6,2],[1,6,2],[1,6,2]]);
  const lead=await evaluate(river,bet);
  assert.ok(lead.confirmed&&lead.gap===0&&lead.index===lead.best);
  for(const alter of [r=>delete r.response_check,r=>r.response_check.profiles[1].actions.reverse(),
                     r=>r.response_check.seed++,r=>r.samples--]){
    build=q=>{const r=later(q);alter(r);return r;};
    const r=await evaluate(river,bet);
    assert.ok(!r.confirmed&&r.warning&&r.gap===4);
  }
  for(const alter of [r=>r.position.pot++,r=>r.position.seats[0].paid++,r=>r.seed++,
      r=>r.actions[1].to++,r=>r.actions[1].difference_se[0]++,r=>r.review_ready=false]){
    build=q=>{const r=later(q);alter(r);return r;};
    await assert.rejects(evaluate(river,bet));
  }
  console.log('PASS exact price, paired SE, response changes, estimates without a verdict, invalid frames');

  build=q=>first(q);
  const b=await evaluate(pre,opening);
  assert.deepEqual([b.index,b.best,b.gap,b.confirmed,b.model],[1,2,3,true,'翻前自我对弈']);
  assert.equal(b.rows[1].label,'跟注 3');
  assert.deepEqual(b.rows.map(row=>row.frequency),[0,0,1,0]);
  assert.deepEqual(requests.at(-1),{...opening.request,include_to:[],explain:true,
    adaptive:true,stress:true,seed:32,max_samples:2000,budget_ms:1250});
  for(const alter of [r=>delete r.adaptive,r=>r.adaptive.seed++,r=>r.adaptive.training_seed++,
    r=>delete r.jam_check,r=>r.jam_check.ev=-1,r=>r.jam_check.to++,
    r=>r.adaptive.actions=first(requests.at(-1),{adaptive:[0,5,2,1]}).adaptive.actions]){
    build=q=>{const r=first(q);alter(r);return r;};
    const r=await evaluate(pre,opening);
    assert.ok(!r.confirmed&&r.warning);
    if(r.model==='翻前基础模拟')assert.ok(r.rows.every(row=>!Object.hasOwn(row,'frequency')));
  }
  const shove=await evaluate(pre,{...opening,original:{action:'raise_to',to:20}});
  assert.equal(shove.rows[shove.index].label,'全压至 20');
  assert.deepEqual(requests.at(-1).include_to,[]);
  const shorter=structuredClone(pre);
  shorter.seats[1].stack=5;
  build=q=>first(q,{frame:shorter,adaptive:[0,2,5,5],cover:true});
  const covered=await evaluate(shorter,{...opening,request:{...opening.request,stacks:[20,10]},
    original:{action:'raise_to',to:10}});
  assert.ok(!covered.confirmed&&covered.best===covered.index&&covered.gap===0);
  assert.match(covered.warning,/等效/);
  assert.deepEqual(covered.rows.map(row=>row.representative),[0,1,3,3]);
  assert.deepEqual(covered.rows.map(row=>row.frequency),[0,0,0,1]);
  console.log('PASS preflop fit, all-in normalization, coverage aliases and missing cross-checks');

  const stop=new AbortController();
  const release=[];
  build=q=>new Promise(resolve=>release.push(()=>resolve(later(q))));
  const one=evaluate(river,bet,{signal:stop.signal}),two=evaluate(river,bet);
  stop.abort();
  release.forEach(f=>f());
  await assert.rejects(one,{name:'AbortError'});
  assert.equal((await two).confirmed,true);
  const count=requests.length;
  await assert.rejects(evaluate(river,bet,{signal:stop.signal}),{name:'AbortError'});
  window.riverAccount.canStudy=false;
  await assert.rejects(evaluate(river,bet),/权限/);
  window.riverAccount.canStudy=true;
  await assert.rejects(evaluate(river,{...bet,request:{...bet.request,viewer:1}}),/座位/);
  assert.equal(requests.length,count);
  const reset=evaluate(river,bet);
  window.dispatchEvent(new Event('pokerlab-account-reset'));
  release.at(-1)();
  await assert.rejects(reset,{name:'AbortError'});
  const switched=evaluate(river,bet);
  window.riverAccount.username='Lee';
  release.at(-1)();
  await assert.rejects(switched,/结束|改变/);
  console.log('PASS independent cancellation, account reset, permission and ownership checks');
})().catch(e=>{console.error(e);process.exitCode=1;});
