'use strict';
// Check disjoint hand support, observed first replies and independently rescored sizes.
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {cards,deck,sum,indices,near,choose}=require('./equity-oracles.cjs');
const {pick,query,call,chk,checks,move,key,reviewService,check}=require('./review-validation.cjs');
const columns=['fold','check','call','raise','unreached'];
const archive=require('../docs/benchmarks/review-0130.json').example;
const demo=require('../docs/benchmarks/review-0140.json').example;
const controls=require('./review-prices-layers.json');

function compare(a,b) {
  assert.deepEqual(pick(a,'position samples seed'),pick(b,'position samples seed'));
  const slots=a.actions.map(r=>b.actions.map(key).indexOf(key(r)));
  assert(slots.every(i=>i>=0));
  const errors={ev:0,se:0,difference_se:0,difference_loo:0};
  for(const [i,r] of a.actions.entries()) {
    const x=b.actions[slots[i]];
    for(const k of ['ev','se'])errors[k]=Math.max(errors[k],Math.abs(r[k]-x[k]));
    for(const [j,t] of slots.entries()) {
      errors.difference_se=Math.max(errors.difference_se,Math.abs(r.difference_se[j]-x.difference_se[t]));
      for(const u of [0,1])errors.difference_loo=Math.max(errors.difference_loo,
        Math.abs(r.difference_loo[j][u]-x.difference_loo[t][u]));
    }
  }
  return {exact:Object.values(errors).every(x=>x===0),max_absolute_errors:errors};
}
function ranges(q,r) {
  const d=r.explanation;
  assert(['exact','conditional'].includes(d.range_method));
  const opponents=new Set(indices(q.stacks.length).filter(i=>i!==q.viewer&&r.position.seats[i].state!=='folded'));
  const free=new Set(deck.filter(c=>!q.hole.concat(q.board).includes(c)));
  for(const {seat,combos} of d.ranges) {
    assert(opponents.delete(seat));
    const seen=new Set();
    for(const [name,p] of combos) {
      const a=name.slice(0,2),b=name.slice(2),hand=[a,b].sort().join('');
      assert(a!==b&&free.has(a)&&free.has(b)&&!seen.has(hand)&&p>=0&&p<=1);
      seen.add(hand);
    }
    assert.equal(seen.size,choose(free.size,2));
    near(sum(combos.map(([_,p])=>p)),1,1e-10);
  }
  assert(!opponents.size);
}
function responses(r) {
  const {samples:n,position:p}=r,rows=r.explanation.responses;
  assert.equal(rows.length,r.actions.length);
  const other=indices(p.seats.length).filter(i=>i!==p.actor),classes=new Map();
  for(const [i,row] of rows.entries()) {
    const {seats,branches,by_class}=row,a=r.actions[i];
    assert.deepEqual(seats.map(s=>s.seat),other);
    const eligible=new Map();
    for(const s of seats) {
      assert(columns.every(k=>Number.isInteger(s[k])&&s[k]>=0));
      assert.equal(sum(columns.map(k=>s[k])),n);
      if(['folded','all_in'].includes(p.seats[s.seat].state))assert.equal(s.unreached,n);
      if(['raise_to','all_in'].includes(a.action))assert.equal(s.check,0);
      if(s.unreached<n)eligible.set(s.seat,s);
    }
    assert.deepEqual(branches.map(b=>b.response).sort(),['call','check','fold','none','raise']);
    for(const b of branches) {
      assert(Number.isInteger(b.count)&&b.count>=0);
      assert(b.count?Number.isFinite(b.mean_ev):b.mean_ev===null);
    }
    assert.equal(sum(branches.map(b=>b.count)),n);
    near(sum(branches.map(b=>b.count*b.mean_ev))/n,a.ev);
    const groups=row.responder_counts;
    assert.equal(groups.length,p.seats.length);
    assert.equal(sum(groups.map(g=>g.count)),n);
    assert.equal(groups[0].count,sum(branches.filter(b=>!['call','raise'].includes(b.response)).map(b=>b.count)));
    for(const [k,g] of groups.entries()){
      assert(Number.isSafeInteger(g.count)&&g.count>=0);
      assert(g.count?Number.isFinite(g.mean_ev):g.mean_ev===null);
      if(k>eligible.size)assert.equal(g.count,0);
    }
    near(sum(groups.map(g=>g.count*g.mean_ev))/n,a.ev);
    for(const entry of by_class) {
      const {seat,counts}=entry,totals=eligible.get(seat);
      assert.deepEqual(Object.keys(entry).sort(),['counts','seat']);
      assert(eligible.delete(seat)&&counts.length===169);
      assert(counts.every(x=>x.length===5&&x.every(v=>Number.isInteger(v)&&v>=0&&v<=n)));
      columns.forEach((k,j)=>assert.equal(sum(counts.map(x=>x[j])),totals[k]));
      const draws=counts.map(sum);
      assert.equal(sum(draws),n);
      if(classes.has(seat))assert.deepEqual(draws,classes.get(seat));
      classes.set(seat,draws);
    }
    assert(!eligible.size);
  }
}
function prices(stacks,options={}) {
  return query({stacks,viewer:stacks.length>2?3%stacks.length:0,sb:1,bb:2,rake_cap:5,hole:['As','Kd'],
    seed:17,budget_ms:2000,max_samples:256,include_to:[],...options});
}
async function explanation(post) {
  const q={...archive.q,budget_ms:2000};
  assert.equal(q.max_samples,2000);assert.deepEqual(q.include_to,[49,55]);
  const plain=await post(q,false),r=await post(q),repeat=await post(q);
  assert.deepEqual(r.actions,plain.actions);assert.deepEqual(r.actions,repeat.actions);
  assert.deepEqual(r.explanation,repeat.explanation);
  assert.deepEqual(archive.result.actions.map(key),r.actions.map(key));
  assert.equal(r.explanation.range_method,'conditional');
  assert.equal(r.position.seats[1].state,'all_in');
  const include_to=[73,55,49,63,49,55,142],more=await post({...q,include_to});
  assert(compare(r,more).exact);
  assert.deepEqual(r.explanation.ranges,more.explanation.ranges);
  assert.deepEqual(new Set(more.actions.map(key)),new Set([...r.actions.map(key),'raise_to73','raise_to63']));
  for(const [i,a] of r.actions.entries()) {
    assert.deepEqual(r.explanation.responses[i],more.explanation.responses[more.actions.map(key).indexOf(key(a))]);
  }
  const amounts=more.actions.filter(x=>['raise_to','all_in'].includes(x.action)).map(x=>x.to||more.position.legal.max_raise_to);
  assert(amounts.length===new Set(amounts).size&&include_to.every(x=>amounts.includes(x)));
  const closed=await post({...q,viewer:0,max_samples:64,include_to:[17],hole:cards('As Ah'),board:cards('Ad Ac 9d'),
    history:[move(3,'fold'),call(0),call(1),chk(2),...checks('flop',1,2)]});
  const response=k=>closed.explanation.responses[closed.actions.map(key).indexOf(k)];
  assert.equal(closed.position.seats[3].state,'folded');
  assert(response('check0').seats.every(s=>s.unreached===64));
  assert(response('check0').branches.some(b=>b.response==='none'&&b.count===64));
  assert(response('raise_to17').seats.every(s=>s.seat===3||s.unreached===0));
  for(const row of closed.explanation.responses)for(const c of row.by_class)
    c.counts.forEach((counts,i)=>{if(i<13||i%13===0)assert.equal(sum(counts),0);});
  await post({...q,max_samples:7});
  for(const [steps,viewer] of [[0,3],[1,0]]) {
    const pre=await post({...q,viewer,board:[],history:q.history.slice(0,steps),include_to:[],max_samples:32});
    const d=pre.explanation;
    if(d.range_method!=='exact')continue;
    const prior=new Map(steps?d.ranges.find(x=>x.seat===3).combos:[]);
    const mass={};
    for(const [pair,p] of prior)for(const c of [pair.slice(0,2),pair.slice(2)])mass[c]=(mass[c]??0)+p;
    for(const {seat,combos} of d.ranges) {
      if(steps&&seat===3)continue;
      for(const [h,p] of combos) {
        const a=h.slice(0,2),b=h.slice(2);
        const compatible=1-(mass[a]??0)-(mass[b]??0)+(prior.get(a+b)??prior.get(b+a)??0);
        near(p,compatible/choose(50-steps*2,2),1e-12);
      }
    }
  }
}

async function contestable(post) {
  const opening=[call(0),call(1),chk(2)];
  for(const deep of [false,true])for(const action of ['call','fold']) {
    const docs=[];
    for(const amount of [25,400]) {
      const doc=await post(prices([1000,30,deep?500:30],{sb:2,bb:5,viewer:2,board:cards('2c 3d 4h'),
        hole:cards('Ac Ad'),history:[...opening,move(1,'raise_to',12,'flop'),move(2,'call',0,'flop'),
          move(0,'raise_to',amount,'flop'),move(1,action,0,'flop')]}));
      assert.equal(doc.position.seats[0].bet,amount);
      docs.push(doc);
    }
    assert.deepEqual(docs.map(x=>x.position.legal.call_add),deep?[13,388]:[13,13]);
    const at=i=>docs.map(d=>d.explanation.ranges.find(x=>x.seat===i).combos);
    if(deep)assert.notDeepEqual(...at(0));
    else {
      assert.deepEqual(...at(0));
      if(action==='call')assert.deepEqual(...at(1));
      assert.deepEqual(docs[0].actions,docs[1].actions);
    }
  }
  const river=await post(prices([1000,30,30],{sb:2,bb:5,viewer:0,rake_bps:0,rake_cap:0,
    hole:cards('2c 2d'),board:cards('As Ks Qs Js Ts'),seed:519,include_to:[25,400],max_samples:64,
    history:[...opening,...checks('flop',1,2,0),...checks('turn',1,2,0),...checks('river',1,2)]}));
  const rows=river.actions.filter(x=>[25,400].includes(x.to)||x.action==='all_in');
  assert(rows.length===3&&rows.every(r=>r.ev===5&&r.se===0));
}

// The archived digest distinguishes decimal estimates (including 0.0) from counts.
function canonical(x,k) {
  if(Array.isArray(x))return '['+x.map(v=>canonical(v,k)).join(',')+']';
  if(x&&typeof x==='object')return '{'+Object.keys(x).sort().map(f=>JSON.stringify(f)+':'+canonical(x[f],f)).join(',')+'}';
  if(typeof x==='number'&&(k==='mean_ev'||k==='combos')) {
    if(Number.isInteger(x))return (Object.is(x,-0)?'-0':String(x))+'.0';
    if(Math.abs(x)<1e-4)return x.toExponential().replace(/e-(\d)$/,'e-0$1');
  }
  return JSON.stringify(x);
}
function fingerprint(d,weights,digest) {
  assert.equal(d.ranges.length,weights.length);
  const ranges=d.ranges.map((row,i)=>{
    assert.equal(row.combos.length,weights[i].length);
    let drift=0;
    const combos=row.combos.map(([name,p],j)=>{
      const want=weights[i][j],error=Math.abs(p-want);
      assert(error<=Number.EPSILON,'Range probability drift');
      drift+=error;
      return [name,want];
    });
    assert(drift<=32*Number.EPSILON);
    return {...row,combos};
  });
  // Preserve the original benchmark and pin the additional response groups independently.
  const responses=d.responses.map(({responder_counts,...row})=>row);
  assert.equal(createHash('sha256').update(canonical({...d,ranges,responses})).digest('hex'),digest);
  return ranges;
}
async function priceSearch(post) {
  async function evaluate(q,status) {
    const r=await post({...q,optimize_sizes:true}),fixed=await post(q),s=r.sizing;
    const {seats,legal:l}=r.position,lo=l.min_raise_to,hi=l.max_raise_to;
    assert.equal(s.status,status);
    assert.deepEqual([s.min_to,s.max_to],[lo,hi]);
    const cap=Math.max(seats[q.viewer].bet+l.call_add,...seats.flatMap((x,i)=>i!==q.viewer&&x.state==='active'?[x.stack+x.bet]:[]));
    assert.equal(s.effective_to,hi?Math.min(hi,cap):null);
    assert(!fixed.sizing&&compare(fixed,r).exact);
    assert.deepEqual(r.explanation.ranges,fixed.explanation.ranges);
    const known=[...s.fixed_to,...q.include_to];
    const added=r.actions.filter(x=>x.action==='raise_to'&&!known.includes(x.to)).map(x=>x.to);
    assert(added.length<=2);
    if(status==='validated') {
      const span=Math.min(hi,cap)-lo;
      assert(q.max_samples>=128&&span>0);
      assert.equal(s.rounds.length,span<24?2:3);
      if(span<24)assert(indices(span+1).every(i=>s.rounds[0].amounts.includes(i+lo)));
      assert(s.fixed_to.includes(s.reference_to));
      for(const {amounts,samples} of s.rounds) {
        assert.deepEqual(amounts,[...new Set(amounts)].sort((a,b)=>a-b));
        assert(amounts[0]>=lo&&amounts.at(-1)<=hi&&known.every(v=>amounts.includes(v)));
        assert.equal(samples,Math.min(384,Math.floor(q.max_samples/4)));
      }
      assert(s.rounds.at(-1).amounts.includes(s.candidate_to));
      const explicit=[...new Set([...q.include_to,...added])];
      if(explicit.length<=8) {
        const frozen=await post({...q,include_to:explicit});
        assert.deepEqual(r.actions,frozen.actions);assert.deepEqual(r.explanation,frozen.explanation);
      } else for(const v of added)assert(compare(await post({...q,include_to:[v]}),r).exact);
    } else assert(!s.rounds.length&&!added.length&&s.candidate_to===null&&s.reference_to===null);
    if(hi&&cap<hi) {
      const over=r.actions.filter(x=>x.action==='all_in'||x.action==='raise_to'&&x.to>=cap);
      assert.equal(new Set(over.map(x=>JSON.stringify([x.ev,x.se]))).size,1);
    }
    return {r,added};
  }
  const q={...demo.q,budget_ms:2000};
  const {r,added}=await evaluate(q,'validated');
  const original=demo.result.explanation.ranges,weights=original.map(s=>s.combos.map(x=>x[1]));
  let short;
  for(const [name,stacks] of [['equal_200_v040',Array(4).fill(200)],['short_v041',[200,30,180,150]]]) {
    const control=controls[name],got=await post({...q,stacks});
    // The older price deducted rake only when a short seat split the pot.
    // Keep those fixtures as controls. Pin every action, error estimate and
    // response in the net-price policy, and measure the change on the same deals.
    const net=controls.net[name];
    const responders=got.explanation.responses.map(r=>r.responder_counts);
    assert.equal(createHash('sha256').update(canonical(responders)).digest('hex'),net.responder_counts_sha256);
    assert.deepEqual(compare(control,got),{exact:false,max_absolute_errors:net.max_absolute_errors});
    assert.equal(createHash('sha256').update(canonical(got.actions)).digest('hex'),net.actions_sha256);
    const archived=fingerprint(got.explanation,control.range_weights??weights,net.explanation_sha256);
    if(name==='short_v041') {
      short=got;
      assert.deepEqual(archived,original);
      const shifted=delta=>{
        const ranges=structuredClone(archived);
        ranges[0].combos[0][1]+=delta;ranges[0].combos[1][1]-=delta;
        fingerprint({...got.explanation,ranges},weights,net.explanation_sha256);
      };
      shifted(Number.EPSILON/2);assert.throws(()=>shifted(1e-12),/probability drift/);
    }
  }
  assert(compare(short,r).exact);
  assert.deepEqual(short.explanation.ranges,r.explanation.ranges);
  for(const [i,a] of short.actions.entries()) {
    const before=demo.result.explanation.responses[i],after=short.explanation.responses[i];
    before.by_class.forEach((b,j)=>{
      const cur=after.by_class[j];
      assert.equal(b.seat,cur.seat);assert.deepEqual(b.counts.map(sum),cur.counts.map(sum));
      if(b.seat===0&&['fold','call'].includes(a.action)){
        // Calling to 22 and folding both leave a single raked field.
        // Seat 0 now folds more often facing the same price and cards.
        const folds=[b,cur].map(x=>sum(x.counts.map(row=>row[0])));
        assert.deepEqual(folds,a.action==='fold'?[715,843]:[760,1003]);
      }
    });
    if(a.action==='raise_to'&&a.to===44)assert.deepEqual([before,after].map(x=>x.seats.find(y=>y.seat===0).call),[809,897]);
  }
  assert.deepEqual(compare(demo.result,r),controls.old_to_new);
  for(const d of [demo.result,r])assert.equal(d.actions.toSorted((a,b)=>b.ev-a.ev)[0].action,'fold');
  assert.equal(r.sizing.reference_to,44);assert.equal(r.sizing.candidate_to,44);
  assert(compare(r,await post({...q,include_to:[49,55,...added,88]})).exact);
  for(let n=2;n<=9;n++)await evaluate(prices(indices(n).map(i=>60+19*i),
    {sb:2,bb:5,ante:1,include_to:[13,27,45],seed:3020+n,max_samples:128}),'validated');
  await evaluate(prices([20,100],{include_to:[7,8,9,10,11,12,13,20]}),'validated');
  for(const n of [3,4])await evaluate(prices([n,100]),'no_choice');
  await evaluate(prices([90,140],{max_samples:127}),'insufficient_samples');
  await evaluate(prices([200,3],{include_to:[4,7,90]}),'no_choice');
  await evaluate(prices([200,4],{include_to:[4,5,7]}),'no_choice');
  await evaluate(prices([200,30],{include_to:[29,30,31,70,199,200]}),'validated');
  await evaluate(prices([300,80,17],{viewer:1,history:[move(0,'fold')],include_to:[17,18,41]}),'validated');
}
async function validate(service) {
  const request=reviewService(service);
  async function post(q,explain=true) {
    const r=await request({...q,explain});
    assert.equal(r.position.actor,q.viewer);
    assert.equal('explanation' in r,explain&&q.max_samples>=8);
    if(q.max_samples<8)assert(!r.review_ready&&!r.actions.length&&r.review_status==='insufficient_samples');
    else {
      check(q,r);
      if(explain) {ranges(q,r);responses(r);}
    }
    return r;
  }
  await explanation(post);
  await contestable(post);
  await priceSearch(post);
  console.log('PASS review range support, branch EV reconstruction, contestable pots and 17 sizing cases');
}
module.exports={validate,ranges,responses,compare};
if(require.main===module)require('./service.cjs').run(validate);
