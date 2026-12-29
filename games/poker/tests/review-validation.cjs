'use strict';
// Review only the acting seat's information before each chosen action.
const assert=require('node:assert/strict');
const {isDeepStrictEqual:equal}=require('node:util');
const {run}=require('./service.cjs');
const {indices,cards,sum}=require('./equity-oracles.cjs');
const move=(seat,action,to=0,street='preflop')=>({seat,action,to,street});
const checks=(street,...seats)=>seats.map(i=>move(i,'check',0,street));
const call=i=>move(i,'call'),chk=i=>move(i,'check'),raise=(i,x)=>move(i,'raise_to',x);
const query=(overrides={})=>({stacks:[100,130],button:0,sb:2,bb:5,ante:0,rake_bps:500,rake_cap:6,
  viewer:0,hole:['As','Ks'],board:[],history:[],max_samples:16,budget_ms:1500,seed:10538,...overrides});
const key=r=>r.action+r.to;
const byAction=r=>Object.fromEntries(r.actions.map(a=>[key(a),a]));
const pick=(obj,keys)=>Object.fromEntries(keys.split(' ').map(k=>[k,obj[k]]));
const position=h=>({...pick(h,'actor board legal pot street'),seats:h.seats.map(s=>pick(s,'stack bet paid state'))});

function reviewService({base}) {
  return async function post(q,status=200,route='study/review') {
    const res=await fetch(base+'/api/'+route,{method:'POST',body:JSON.stringify(q),
      headers:{'Content-Type':'application/json'},redirect:'error',signal:AbortSignal.timeout(15000)});
    const raw=await res.text();
    assert([status].flat().includes(res.status),route+' returned '+res.status+' expected '+status+' '+raw.slice(0,180));
    if(res.status!==200){assert(!raw.includes('"actions":'));return;}
    const r=JSON.parse(raw);
    if(route==='study/review') {
      const eligible=Boolean(q.stress&&!q.board.length&&r.review_ready&&byAction(r).all_in0);
      assert.equal(Number('jam_check' in r)+Number('jam_check_error' in r),Number(eligible));
      if(r.jam_check_error)assert(r.jam_check_error.trim()&&r.actions.length);
      if(!q.explain)assert(!('explanation' in r));
    }
    return r;
  };
}
function paired(rows) {
  assert.equal(new Set(rows.map(key)).size,rows.length);
  for(const [i,r] of rows.entries()) {
    assert(Number.isFinite(r.ev)&&Number.isFinite(r.se)&&r.se>=0);
    if(r.action==='fold')assert(r.ev===0&&r.se===0);
    assert.equal(r.difference_se.length,rows.length);
    assert.equal(r.difference_loo.length,rows.length);
    assert(r.difference_se[i]===0&&r.difference_loo[i].every(x=>x===0));
    for(const [j,t] of rows.entries()) {
      const se=r.difference_se[j],[lo,hi]=r.difference_loo[j],[lo2,hi2]=t.difference_loo[i];
      assert(Number.isFinite(se)&&se>=0&&se===t.difference_se[i]);
      assert(lo===-hi2&&hi===-lo2);
      assert(lo-1e-8<=r.ev-t.ev&&r.ev-t.ev<=hi+1e-8);
    }
  }
}
function check(q,r) {
  assert.equal(r.method,'paired_rollout');
  assert.equal(r.range_model,'conditioned_v2');
  assert.equal(r.range_basis,q.history.some(a=>a.seat!==q.viewer)?'public_actions':'uniform');
  assert(r.review_ready&&r.review_status==='ready'&&r.stop_reason==='samples');
  assert.equal(r.samples,q.max_samples);assert.equal(r.seed,q.seed);
  for(const k of 'frequencies frequency strategy selected ev action hole deck payouts token room'.split(' '))assert(!(k in r));
  const {actions,position:p}=r,legal=p.legal,hero=p.seats[p.actor];
  const required=new Set(legal.check?['check']:['fold','call']);
  if(legal.all_in&&hero.stack>legal.call_add)required.add('all_in');
  assert.deepEqual(new Set(actions.filter(x=>x.action!=='raise_to').map(x=>x.action)),required);
  for(const row of actions) {
    assert.deepEqual(Object.keys(row).sort(),['action','difference_loo','difference_se','ev','se','to']);
    if(row.action==='raise_to')assert(row.to>=legal.min_raise_to&&row.to<legal.max_raise_to);
    else assert.equal(row.to,0);
  }
  paired(actions);
  return r;
}

async function rooms(service,post) {
  const {state,api,send}=service;
  async function room(stacks) {
    const host=await api('create',{name:'P0',capacity:stacks.length,bots:0,sb:3,bb:7,ante:2,
      rake_bps:450,rake_cap:9,min_buy_in:7,max_buy_in:500,buy_in:stacks[0]});
    const users=[host];
    for(let i=1;i<stacks.length;i++)users.push(await api('join',{room:host.room,buy_in:stacks[i],name:'P'+i}));
    return {users,current:await send(host,'start')};
  }
  async function replay(t,before,include_to=[]) {
    const {actor}=before,frames=(await state(t.users[actor])).replay;
    const indexes=indices(frames.length).filter(i=>equal(position(frames[i]),position(before))&&equal(before.seats,frames[i].seats));
    assert.equal(indexes.length,1);
    assert.equal(t.current.hand.actor,null);
    const deal=frames[0],history=[];
    for(const frame of frames.slice(1,indexes[0]+1)) {
      for(const {seat,kind,to,street} of frame.events) {
        if(['raise','bet'].includes(kind))history.push(move(seat,'raise_to',to,street));
        else if(['call','fold','check'].includes(kind))history.push(move(seat,kind,0,street));
      }
    }
    const q=query({...pick(deal,'button sb bb ante rake_bps rake_cap'),history,viewer:actor,
      hole:before.seats[actor].cards,board:before.board,stacks:deal.seats.map(x=>x.stack+x.paid),max_samples:8,include_to});
    const report=check(q,await post(q));
    assert.deepEqual(report.position,position(before));
    return [q,report];
  }
  for(let n=2;n<=9;n++) {
    const stacks=indices(n).map(i=>183+11*i),t=await room(stacks),saved={};
    const sizes={preflop:19,flop:11,turn:0,river:23};
    for(let i=0;i<n*4;i++) {
      const who=t.users[t.current.hand.actor],own=(await state(who)).hand;
      const to=saved[own.street]?0:sizes[own.street];
      saved[own.street]??=own;
      t.current=await send(who,to?'raise_to':own.legal.check?'check':'call',200,{to,seq:t.current.seq});
    }
    assert.equal(t.current.hand.rake,Math.min(9,Math.floor(55*n*450/10000)));
    for(const [street,size] of Object.entries(sizes)) {
      const [q,r]=await replay(t,saved[street],size?[size]:[]);
      assert.deepEqual(q.stacks,stacks);
      assert(byAction(r)[size?'raise_to'+size:'check0']);
    }
  }
  const t=await room([13,21,42,131]),frames=[];
  for(const [i,action,to=0] of [[3,'raise_to',19],[0,'call'],[1,'call'],[2,'call'],[2,'check'],[3,'raise_to',14],[2,'all_in'],[3,'call']]) {
    assert.equal(t.current.hand.actor,i);
    frames.push((await state(t.users[i])).hand);
    t.current=await send(t.users[i],action,200,{to,seq:t.current.seq});
  }
  const h=t.current.hand;
  assert.deepEqual([h.pot,h.rake,sum(h.payouts)],[118,5,113]);
  assert.deepEqual(new Set(h.events.filter(x=>x.kind==='payout').map(x=>x.pot_index)),new Set([0,1,2]));
  const [qs,short]=await replay(t,frames[1]),[qj,jam]=await replay(t,frames[6],[21]),[qf,facing]=await replay(t,frames[7]);
  assert.equal(short.position.legal.call_add,11);
  assert.deepEqual(short.actions.map(key).sort(),['call0','fold0']);
  await post({...qs,include_to:[11]},422);
  assert.equal(jam.position.legal.min_raise_to,null);
  assert.deepEqual(jam.actions.map(key).sort(),['all_in0','call0','fold0']);
  await post({...qj,include_to:[20]},422);
  assert.deepEqual(qf.history.at(-1),move(2,'raise_to',21,'flop'));
  qf.history[qf.history.length-1]=move(2,'all_in',0,'flop');
  const alias=await post(qf);
  assert.deepEqual(alias.actions,facing.actions);assert.deepEqual(alias.position,facing.position);
  console.log('PASS review of 35 actor-specific replay positions in 2–9 player rooms');
}

async function exactValues(post) {
  const board=cards('Qs Js Ts 2h 3c');
  const side=query({stacks:[20,60,100],viewer:2,board,history:[move(0,'all_in'),call(1),call(2),
    ...checks('flop',1,2),...checks('turn',1,2),move(1,'raise_to',40,'river')]});
  const short=query({stacks:[100,30],viewer:1,board,history:[call(0),chk(1),
    ...checks('flop',1,0),...checks('turn',1,0),...checks('river',1),move(0,'all_in',0,'river')]});
  const tie={...short,board:cards('As Ks Qs Js Ts'),hole:cards('2h 3c')};
  // Winner gets 140 less a single rake cap. At 30 effective the excess
  // 70 is returned. With a tied board BB receives the odd chip.
  for(const [q,value] of [[side,94],[{...side,rake_bps:0,rake_cap:0},100],[short,32],[tie,4]]) {
    const r=check(q,await post(q)),c=byAction(r).call0,i=r.actions.findIndex(x=>x.action==='fold');
    assert.deepEqual(r.actions.map(key).sort(),['call0','fold0']);
    assert.deepEqual([c.ev,c.se,c.difference_se[i],c.difference_loo[i]],[value,0,0,[value,value]]);
  }
  const folded=query({stacks:Array(4).fill(100),viewer:1,board:cards('8c 5s Th'),
    history:[raise(3,17),move(0,'fold'),call(1),move(2,'fold')]});
  const r=check(folded,await post(folded));
  assert.equal(r.position.pot,39);
  assert.deepEqual(r.position.seats.map(s=>s.state),['folded','active','folded','active']);
  const flop=query({viewer:1,board:folded.board,max_samples:64,history:[raise(0,20),call(1)]});
  const limp={...flop,history:[call(0),raise(1,20),call(0)]};
  const a=check(flop,await post(flop)),b=check(limp,await post(limp));
  assert.deepEqual(a.position,b.position);
  assert.notEqual(byAction(a).check0.ev,byAction(b).check0.ev);
  assert(a.actions.some(x=>x.se>0));
  const extras=[17,31,37,54,59,71],more={...flop,include_to:[...extras,17,110]};
  const rich=check(more,await post(more)),keys=rich.actions.map(key);
  assert.deepEqual(rich.position,a.position);
  assert.deepEqual(new Set(keys),new Set([...a.actions.map(key),...extras.map(v=>'raise_to'+v)]));
  for(const row of a.actions) {
    const other=byAction(rich)[key(row)];
    for(const k of ['ev','se'])assert.equal(row[k],other[k]);
    for(const k of ['difference_se','difference_loo'])
      assert.deepEqual(row[k],a.actions.map(x=>other[k][keys.indexOf(key(x))]));
  }
  assert.deepEqual((await post(more)).actions,rich.actions);
}

async function stress(post) {
  async function checked(q) {
    const r=check(q,await post(q)),j=r.jam_check,h=r.position.seats[q.viewer];
    assert(j,r.jam_check_error);
    assert.equal(j.method,'prefix_jam_self_play');
    assert.deepEqual([j.seed,j.samples,j.to],[q.seed,q.max_samples,h.bet+h.stack]);
    assert(Number.isFinite(j.ev)&&Number.isFinite(j.se)&&j.se>=0);
    if(r.position.legal.check)assert(Number.isFinite(j.check_ev)&&!('fold_ev' in j));
    else assert(j.fold_ev===0&&!('check_ev' in j));
    if(q.explain) {
      const idx=r.actions.findIndex(x=>x.action==='all_in'),branches=r.explanation.responses[idx].branches;
      assert.equal(j.base_all_fold_frequency,branches.find(b=>b.response==='fold').count/r.samples);
    }
    return r;
  }
  const q=query({viewer:1,history:[call(0)],rake_bps:0,rake_cap:0,max_samples:128,budget_ms:2000});
  const drill=await post({...pick(q,'stacks sb bb max_samples budget_ms seed'),players:2,hero:'AsKs',history:[{action:'call'}],
    answer:{action:'raise_to',to:17},stress:true},200,'study/preflop_drill');
  q.include_to=drill.choices.filter(a=>a.action==='raise_to').map(a=>a.to);
  const base=await post(q),r=await checked({...q,stress:true,explain:false});
  assert.deepEqual((await post({...q,stress:false})).actions,base.actions);
  assert.deepEqual(r.actions,base.actions);
  assert.deepEqual(r.position,drill.position);
  assert.deepEqual(r.jam_check,drill.jam_check);
  assert.equal(r.jam_check.training,'full_hu_cfr_plus');
  assert(!('sizing' in r));
  assert.equal((await checked({...q,stress:true,explain:true,optimize_sizes:true})).sizing.status,'validated');
  const pairs=j=>j.responses.map(x=>[x.seat,x.call_add]);
  const rotated=await checked(query({stacks:[125,40,100,10],button:2,viewer:0,sb:1,bb:2,ante:1,
    history:[move(1,'fold'),raise(2,6),move(3,'all_in')],stress:true,explain:true}));
  const j=rotated.jam_check;
  assert.deepEqual([j.to,pairs(j),j.uncontested_frequency,j.showdown_frequency],[124,[[2,93]],0,1]);
  const short=await checked(query({stacks:[100,9,100],sb:1,bb:2,viewer:1,history:[raise(0,6)],stress:true}));
  assert.equal(short.position.legal.min_raise_to,null);
  assert.deepEqual(pairs(short.jam_check),[[2,7],[0,3]]);
  const odd=await checked(query({stacks:[20,20],button:1,viewer:1,sb:1,bb:2,rake_bps:250,rake_cap:1,stress:true}));
  assert.equal(odd.jam_check.training,'sampled');
  assert(odd.jam_check.train_samples>0&&odd.jam_check.train_iterations===0);
  assert.deepEqual(pairs(odd.jam_check),[[0,18]]);
  for(const cfg of [{stacks:[100,9],viewer:1,history:[move(0,'all_in')]},
    {stacks:[100,9,100],history:[raise(0,6),move(1,'all_in'),call(2)]}]) {
    const test=query({...cfg,sb:1,bb:2,stress:true});
    assert.deepEqual(check(test,await post(test)).actions.map(key).sort(),['call0','fold0']);
  }
  console.log('PASS odd chips, side pots, capped rake, paired EV, stress and independent preflop cross-check');
}

async function invalid(post) {
  for(const n of [1,7,8]) {
    const q=query({max_samples:n,stress:n===7}),r=await post(q);
    if(n>=8)check(q,r);
    else {
      assert.equal(r.samples,n);
      assert(!r.review_ready&&r.review_status==='insufficient_samples');
      assert.deepEqual(r.actions,[]);
      assert(['selected','action','frequency','ev','strategy'].every(k=>!(k in r)));
    }
  }
  const q=query({viewer:1,history:[call(0),chk(1)],board:cards('3c 5s Th')});
  check(q,await post(q));
  const flop={...q,stress:true};
  assert(byAction(check(flop,await post(flop))).all_in0);
  await post({...q,hole:cards('As Qh Js')},[400,422]);
  const bad=[{opponent_hole:cards('Ad Ac')},{deck:['7h']},{runout:cards('Qd 2s')},{room:'ROOM'},{token:'fake'},
    {payouts:[90,0]},{original:'call'},...['cards','river'].map(k=>({history:[{...call(0),[k]:k==='cards'?['Ad','Ac']:'2s'},chk(1)]})),
    ...['3c 5s Th Qd','3c 5s Th Qd 2s','','2c 2h','As 5h 6h','2c 2c 2h','1s Js Kh'].map(s=>({board:cards(s)})),
    {hole:cards('As As')},{hole:cards('Xx 3d')},{stacks:[100]},{stacks:Array(10).fill(100)},{stacks:[100,0]},
    {viewer:0},{viewer:2},{button:2},{sb:6},{bb:0},{rake_bps:10001},{rake_cap:0},{ante:1000000001},
    ...[[call(0),...checks('flop',1)],[call(1),chk(0)],[move(0,'call',3),chk(1)],[raise(0,9),call(1)],
      [move(0,'small_blind'),chk(1)],[move(0,'fold'),chk(1)],Array(257).fill(call(0))].map(history=>({history})),
    {seed:2**53},{seed:-1},{max_samples:0},{max_samples:10001},{budget_ms:0},{budget_ms:2001},{include_to:Array(9).fill(5)},
    {stress:null},{stress:1},{stress:'true'},{include_to:[5,4]},{include_to:[126]},{include_to:[true]}];
  for(const change of bad)await post({...q,...change},422);
  console.log('PASS review sample threshold, prohibited private fields and',bad.length+1,'invalid payloads');
}
async function validate(service) {
  const post=reviewService(service);
  await rooms(service,post);
  await exactValues(post);
  await stress(post);
  await invalid(post);
  await require('./hu-values.cjs').validate(service);
  await require('./review-statistics.cjs').validate(service);
  await require('./response-validation.cjs').validate(service);
}
module.exports={move,checks,call,chk,raise,query,key,byAction,pick,reviewService,paired,check};
if(require.main===module)run(validate);
