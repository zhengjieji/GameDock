'use strict';
// Reconstruct paired differences from controlled showdowns and one-deal prefixes.
const assert=require('node:assert/strict');
const {cards,sum,indices}=require('./equity-oracles.cjs');
const {query,move,checks,call,chk,reviewService,paired,check,key,pick}=require('./review-validation.cjs');
const {responses}=require('./review-statistics.cjs');
const royal=cards('Qs Js Ts 2h 3c'),field=cards('6s Tc 9d 3c 8h');
const columns=['call','check','fold','none','raise'];
const close=(a,b)=>assert(Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a-b)<1e-8,a+' vs '+b);
const request=(stacks,viewer,board,history,extra={})=>query({stacks,viewer,board,history,
  rake_bps:0,rake_cap:0,include_to:[],budget_ms:2000,max_samples:128,seed:45193,...extra});
const multiway={...require('../docs/benchmarks/review-0140.json').example.q,budget_ms:2000,max_samples:192,explain:false};
const profiles=doc=>doc.response_check.profiles.map(p=>p.actions);
function checked(stacks,board,extra={}) {
  const n=stacks.length,pre=n>2?indices(n).map(i=>(i+3)%n):[0,1];
  const line=pre.map((x,i)=>i===n-1?chk(x):call(x));
  for(const [i,street] of ['flop','turn','river'].entries()) {
    if(board.length>=i+3)line.push(...checks(street,...indices(n-1+(board.length>i+3)).map(x=>(x+1)%n)));
  }
  return request(stacks,0,board,line,extra);
}
function validateRows(rows,original,n) {
  assert.deepEqual(rows.map(key),original.map(key));
  paired(rows);
  rows.forEach((r,i)=>{
    const {se,shift_se:err,shift,replies}=r;
    assert(Number.isFinite(err)&&err>=0);
    close(shift,r.ev-original[i].ev);
    assert(err>=Math.abs(se-original[i].se)-1e-9&&err<=se+original[i].se+1e-9);
    assert.deepEqual(Object.keys(replies).sort(),columns);
    assert(Object.values(replies).every(x=>Number.isInteger(x)&&x>=0));
    assert.equal(sum(Object.values(replies)),n);
    if(r.action==='fold')assert(!shift&&!err);
    if(r.action==='all_in'||r.action==='raise_to')assert(!replies.none&&!replies.check);
    rows.forEach((other,j)=>{
      const d=r.difference_se[j];
      assert(d>=Math.abs(se-other.se)-1e-9&&d<=se+other.se+1e-9);
      if(!other.se)close(d,se);
    });
  });
}
function controls(left,right) {
  assert.deepEqual(pick(left,'position samples seed'),pick(right,'position samples seed'));
  const order=left.actions.map(a=>right.actions.map(key).indexOf(key(a)));
  profiles(left).forEach((before,i)=>{
    const after=profiles(right)[i];
    before.forEach((row,j)=>{
      const candidate={...after[order[j]]};
      for(const k of ['difference_se','difference_loo'])candidate[k]=order.map(pos=>candidate[k][pos]);
      assert.deepEqual(row,candidate);
    });
  });
}
async function exactRiver(review) {
  const gate=await review(checked([100,18],royal,{include_to:[7,8,9],max_samples:2048}));
  const [old,,guarded]=profiles(gate);
  const bySize=(rows,x)=>rows.find(a=>a.to===x).replies;
  assert(bySize(old,7).call>bySize(old,8).call&&bySize(old,8).call>bySize(old,9).call);
  assert.deepEqual(bySize(old,8),bySize(guarded,5));
  const q=checked([100,35],royal,{include_to:[13,14,15,16,25,30,31,86],max_samples:1024,rake_bps:500,rake_cap:4,explain:true});
  const doc=await review(q),free=await review({...q,rake_bps:0,rake_cap:0,explain:false});
  const n=q.max_samples,stakes=[10,...q.include_to,95],counts=[],raises=[];
  const se=values=>{
    const mean=sum(values)/n;
    return Math.sqrt(sum(values.map(x=>(x-mean)**2))/(n*(n-1)));
  };
  const subtract=(a,b)=>a.map((v,i)=>v-b[i]);
  assert.equal(doc.position.pot,10);
  let baseline;
  profiles(doc).forEach((rows,k)=>{
    const gross=profiles(free)[k];
    assert.deepEqual(rows.map(key),gross.map(key));
    // Matched samples and public action prices. Withdrawing rake from
    // the available prize must discourage some marginal calls.
    assert(rows.some((r,i)=>r.replies.fold>gross[i].replies.fold));
    const id=Object.fromEntries(rows.map((r,i)=>[r.action==='all_in'?95:r.to,i]));
    assert.equal(rows[id[0]].replies.none,n);
    const values={0:Array(n).fill(10)},c={};
    const raise=rows[id[10]].replies.raise;
    raises.push(raise);
    for(const x of stakes) {
      const {fold,call,raise:j}=rows[id[x]].replies;
      assert.equal(fold+call+j,n);
      assert(x<30?j>0&&j===raise:j===0);
      const m=Math.min(x,30),net=10+m-Math.min(4,Math.floor((10+2*m)*500/10000));
      values[x]=[...Array(j).fill(37),...Array(call).fill(net),...Array(fold).fill(10)];
      c[x]=call+j;
      const freeReply=gross[id[x]].replies;
      assert.equal(freeReply.raise,j);
      assert(freeReply.fold<=fold&&freeReply.call>=call);
      close(gross[id[x]].ev,10+(30*j+m*freeReply.call)/n);
    }
    counts.push(c);
    assert.deepEqual(Object.values(c),Object.values(c).sort((a,b)=>b-a));
    assert.equal(new Set([30,31,86,95].map(x=>c[x])).size,1);
    if(k===1){
      // These two jumps straddle the new net-price thresholds. The
      // same probes put both thresholds at higher sizes without fees.
      assert(c[10]===c[13]&&c[13]>c[14]&&c[14]===c[15]&&c[15]===c[16]&&c[16]>c[25]);
      const calls=x=>gross[id[x]].replies.call+gross[id[x]].replies.raise;
      assert(calls(10)>calls(13)&&calls(13)===calls(14)&&calls(14)===calls(15)&&calls(15)>calls(16)&&calls(16)===calls(25)&&calls(25)>calls(30));
    }
    assert.equal(c[25],c[30]);
    baseline??=values;
    for(const [x,deals] of Object.entries(values)) {
      const row=rows[id[x]],delta=subtract(deals,baseline[x]);
      close(row.ev,sum(deals)/n);close(row.se,se(deals));
      close(row.shift,sum(delta)/n);close(row.shift_se,se(delta));
      for(const [y,other] of Object.entries(values)) {
        const d=subtract(deals,other),[lo,hi]=row.difference_loo[id[y]];
        close(row.difference_se[id[y]],se(d));
        close(lo,(sum(d)-Math.max(...d))/(n-1));close(hi,(sum(d)-Math.min(...d))/(n-1));
      }
    }
  });
  for(const x of stakes) {
    const [b,p,g]=counts.map(c=>c[x]);
    assert(g>0&&g<b&&b<p&&p<n);
  }
  assert.equal(new Set(raises).size,1);
}
async function terminal(review) {
  const pots=request([20,60,100],2,royal,[move(0,'all_in'),call(1),call(2),...checks('flop',1,2),...checks('turn',1,2),
    move(1,'raise_to',40,'river')],{rake_bps:500,rake_cap:6});
  const capped=checked([100,30],royal,{viewer:1,rake_bps:500,rake_cap:6});
  capped.history.push(move(0,'all_in',0,'river'));
  const tie={...capped,board:cards('As Ks Qs Js Ts'),hole:cards('2h 3c')};
  const low={...capped,board:cards('Ah Kd 8c 7d 9c'),hole:cards('2h 3d')};
  const flop=checked([100,30],field.slice(0,3),{viewer:1});
  flop.history.push(move(0,'all_in',0,'flop'));
  for(const [q,value] of [[pots,94],[{...pots,rake_bps:0,rake_cap:0},100],[capped,32],[tie,4],[low],[flop]]) {
    const [a,b,c]=profiles(await review(q));
    assert.deepEqual(a,b);assert.deepEqual(b,c);
    assert(a.every(x=>x.replies.none===q.max_samples));
    assert.deepEqual(a.map(key),['fold0','call0']);
    if(value!=null)assert.deepEqual([a[1].ev,a[1].se],[value,0]);
    else if(q===low)assert(a[1].ev< -20);
    else assert(a[1].se>0&&!a[1].shift_se);
  }
}
async function prefixChecks(review) {
  const step=(mean,se,x,next,n)=>close(next,Math.sqrt(((n-1)*(n-2)*se**2+(x-mean)**2*(n-1)/n)/(n*(n-1))));
  let before=profiles(await review({...multiway,max_samples:8})),changed=0;
  for(let n=9;n<=24;n++) {
    const after=profiles(await review({...multiway,max_samples:n}));
    let baseline;
    before.forEach((old,k)=>{
      const rows=after[k],deals=rows.map((x,i)=>x.ev*n-old[i].ev*(n-1));
      assert.deepEqual(rows.map(key),old.map(key));
      baseline??=deals;
      old.forEach((a,i)=>{
        const b=rows[i];
        assert.deepEqual(columns.map(c=>b.replies[c]-a.replies[c]).sort(),[0,0,0,0,1]);
        close(8*deals[i],Math.round(8*deals[i]));
        step(a.ev,a.se,deals[i],b.se,n);
        const shift=deals[i]-baseline[i];
        step(a.shift,a.shift_se,shift,b.shift_se,n);
        changed+=Number(Math.abs(shift)>1e-7);
        deals.forEach((x,j)=>{
          const d=deals[i]-x,mean=a.ev-old[j].ev;
          step(mean,a.difference_se[j],d,b.difference_se[j],n);
          const [lo,hi]=a.difference_loo[j],[left,right]=b.difference_loo[j];
          close(left,Math.min(mean,((n-2)*lo+d)/(n-1)));
          close(right,Math.max(mean,((n-2)*hi+d)/(n-1)));
        });
      });
    });
    before=after;
  }
  assert(changed>0);
}
async function contracts(post,review,unchanged) {
  const q=multiway,r=await review(q);
  await unchanged(q,r);await unchanged({...q,response_check:false},r);
  assert.equal(r.position.seats[1].state,'all_in');
  for(const explain of [false,true])assert.deepEqual((await review({...q,explain})).response_check,r.response_check);
  const more=await review({...q,include_to:[73,55,49,63,49,55,142]});
  controls(r,more);
  assert.deepEqual(new Set(more.actions.map(key)),new Set([...r.actions.map(key),'raise_to73','raise_to63']));
  const opt={...q,explain:true,optimize_sizes:true},sized=await review(opt);
  await unchanged(opt,sized);controls(r,sized);
  assert.equal(sized.sizing.status,'validated');
  const added=sized.actions.filter(x=>!r.actions.map(key).includes(key(x))).map(x=>x.to);
  assert(added.length);
  const frozen=await review({...q,include_to:q.include_to.concat(added)});
  assert.deepEqual(frozen.response_check,sized.response_check);
  for(const n of [1,7,8])await review({...q,max_samples:n,explain:true});
  for(const bad of [{stress:true},{adaptive:true},{robust:true},{branch_check:true},{training_seed:0},
    {range_samples:256},{include_to:[43]},request([20,20],0,[],[])])await post({...q,...bad,response_check:true},422);
  for(const flag of [null,0,'true'])await post({...q,response_check:flag},[400,422]);
}
async function fields(review,unchanged) {
  const later=new Set();
  for(let n=2;n<=9;n++) {
    const start=n===3?30:n===7?1000:65;
    const q=checked(indices(n).map(i=>start+21*i),field.slice(0,3+n%3),{ante:1,include_to:[7,18],max_samples:64,seed:27180+n});
    const r=await review(q);
    await unchanged(q,r);
    const first=profiles(r).map(x=>x[0]);
    assert(first.every(x=>key(x)==='check0'&&x.replies.none===r.samples));
    if(r.position.street==='river')assert(first.every(x=>!x.shift_se&&!x.shift));
    else if(first.some(x=>Math.abs(x.shift)>1e-7))later.add(r.position.street);
  }
  assert.deepEqual(later,new Set(['flop','turn']));
  const q=checked([10,10],royal,{hole:cards('Kh 8c'),max_samples:1024,seed:42,viewer:1});
  q.history.pop();
  const rows=profiles(await review(q));
  for(const [r] of rows) {
    assert(key(r)==='check0'&&r.replies.raise&&r.replies.check&&!r.shift&&!r.shift_se);
    assert.deepEqual(r.replies,rows[0][0].replies);
  }
  const [b,p,g]=rows.map(x=>x[1].replies.call);
  assert(g<b&&b<p);
}
async function examples(post,review) {
  const {replay:frames,me}=require('../docs/examples/river-response.json'),final=frames.at(-1);
  assert(me===0&&frames.length===14&&final.street==='finished');
  assert.deepEqual(final.board,royal);
  assert.deepEqual(final.seats.map(x=>x.cards),[cards('Kh 8c'),cards('Ac Td')]);
  assert.deepEqual(final.seats.map(x=>x.rank),[[0,13,12,11,10,8],[1,10,14,12,11,0]]);
  assert.deepEqual(final.payouts,[0,30]);
  assert.deepEqual(final.seats.map(s=>s.stack),[5,35]);
  assert(final.pot===30&&!final.rake&&sum(final.seats.map(s=>s.paid))===30);
  const history=[];
  let decision;
  for(const [i,f] of frames.slice(0,-1).entries()) {
    assert.deepEqual(f.seats.map(s=>s.cards),[cards('Kh 8c'),[]]);
    assert.equal(f.pot,sum(f.seats.map(s=>s.paid)));
    assert(f.seats.every(s=>s.stack+s.paid===20));
    const actor=f.actor;
    if(actor==null)continue;
    const q=request([20,20],actor,f.board,[...history],{max_samples:8,hole:final.seats[actor].cards});
    const [event]=frames[i+1].events;
    assert.equal(frames[i+1].events.length,1);
    assert(event.seat===actor&&event.street===f.street);
    const bet=event.kind==='bet';
    if(bet)q.include_to=[event.to];
    const p=(await post(q)).position;
    assert.deepEqual(pick(p,'actor board pot street'),pick(f,'actor board pot street'));
    p.seats.forEach((s,j)=>assert.deepEqual(s,pick(f.seats[j],'bet paid stack state')));
    if(actor===me)assert.deepEqual(f.legal,p.legal);
    if(i===10)decision=q;
    history.push(move(actor,bet?'raise_to':event.kind,bet?event.to:0,event.street));
  }
  assert.equal(history.length,9);
  assert.deepEqual(history.slice(-2),[move(0,'raise_to',10,'river'),move(1,'call',0,'river')]);
  assert.deepEqual(decision,checked([20,20],royal,{hole:cards('Kh 8c'),include_to:[10],max_samples:8}));
  for(const [hole,leaders] of [[cards('Kh 8c'),['raise_to10','check0','raise_to10']],[cards('As Ks'),Array(3).fill('all_in0')]]) {
    for(const [seed,max_samples] of [[42,1024],[20261226,2000],[54815013,4096],[7753149,4096],[0,2048]]) {
      const doc=await review({...decision,hole,seed,max_samples});
      profiles(doc).forEach((rows,k)=>{
        const [i,j]=indices(rows.length).sort((u,v)=>rows[v].ev-rows[u].ev);
        assert.equal(key(rows[i]),leaders[k]);
        assert(rows[i].ev-rows[j].ev>3*rows[i].difference_se[j]&&rows[i].difference_loo[j][0]>0);
      });
    }
  }
}
async function validate(service) {
  const post=reviewService(service);
  async function review(q) {
    const r=await post({...q,response_check:true}),n=q.max_samples;
    assert.equal(r.samples,n);
    assert.equal(r.position.actor,q.viewer);
    assert.deepEqual(r.position.board,q.board);
    assert.equal('explanation' in r,Boolean(n>=8&&q.explain));
    if(n<8) {
      assert(!r.review_ready&&r.review_status==='insufficient_samples'&&!r.response_check&&!r.actions.length);
      return r;
    }
    check(q,r);
    const c=r.response_check;
    assert(c.method==='paired_call_thresholds'&&c.samples===n&&c.seed===q.seed);
    assert.deepEqual(c.profiles.map(p=>p.rule),['base','price','guarded']);
    for(const rows of profiles(r))validateRows(rows,r.actions,n);
    if(r.explanation)responses(r);
    profiles(r)[0].forEach((row,i)=>{
      assert.deepEqual(pick(row,Object.keys(r.actions[i]).join(' ')),r.actions[i]);
      assert(row.shift===0&&row.shift_se===0);
      if(r.explanation)assert.deepEqual(row.replies,Object.fromEntries(r.explanation.responses[i].branches.map(b=>[b.response,b.count])));
    });
    return r;
  }
  const core=({elapsed_ms,response_check,...rest})=>rest;
  async function unchanged(q,r) {
    const old=await post(q);
    assert(!old.response_check);
    assert.deepEqual(core(r),core(old));
  }
  await exactRiver(review);
  await terminal(review);
  await prefixChecks(review);
  await contracts(post,review,unchanged);
  await fields(review,unchanged);
  await examples(post,review);
  console.log('PASS paired opponent response profiles, exact river payoffs, prefix SE, synthetic replay and 10 fixed-seed runs');
}
module.exports={validate};
if(require.main===module)require('./service.cjs').run(validate);
