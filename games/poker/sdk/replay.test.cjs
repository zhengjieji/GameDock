'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {Client}=require('./client.cjs');
const {prepareReplay}=require('./replay.cjs');
const {fromPhh,fromStars}=require('./history.cjs');
const {run}=require('../tests/service.cjs');
const example=()=>structuredClone(require('../docs/examples/BB-replay.json'));
const multi=()=>structuredClone(require('../docs/examples/multiway.json'));

test('one-based frames, original total and visible prefix',()=>{
  const doc=example();
  const data=prepareReplay(doc,12,{include_to:[23,17,20,17],seed:0,max_samples:16,budget_ms:2000});
  const history=[[0,'preflop','raise_to',5],[1,'preflop','call'],[1,'flop','check'],[0,'flop','raise_to',5],
    [1,'flop','call'],[1,'turn','check'],[0,'turn','raise_to',10],[1,'turn','call']]
    .map(([seat,street,action,to=0])=>({seat,street,action,to}));
  assert.deepEqual(data,{assumed_rake:true,original:{action:'raise_to',to:20},
    request:{stacks:[200,200],button:0,viewer:1,sb:1,bb:2,ante:0,rake_bps:0,rake_cap:0,hole:['7d','5h'],
      board:doc.replay[11].board,include_to:[17,20,23],seed:0,max_samples:16,budget_ms:2000,history}});
  for(const [index,frame] of doc.replay.entries()){
    if(!frame.legal){assert.throws(()=>prepareReplay(doc,index+1));continue;}
    const {request}=prepareReplay(doc,index+1);
    assert.deepEqual(request.board,frame.board);
    const count=doc.replay.slice(0,index).filter(f=>f.actor!==null).length;
    assert.deepEqual(request.history,history.slice(0,count));
  }
  data.request.board.length=0;
  data.request.hole.length=0;
  assert.deepEqual(doc,example());
  doc.me=8;
  for(const f of doc.replay){
    Object.assign(f,{rake_bps:300,rake_cap:4});
    f.seats[0].roster_index=2;
    f.seats[1].roster_index=8;
  }
  const packet=prepareReplay(doc,2);
  assert.equal(packet.assumed_rake,false);
  assert.equal(packet.request.viewer,1);
  assert.equal(packet.request.rake_bps,300);
  assert.equal(packet.request.rake_cap,4);
  assert.ok(!('include_to' in packet.request));
  assert.deepEqual(packet.original,{action:'call',to:0});
  doc.me=1;
  assert.throws(()=>prepareReplay(doc,2));
});

test('never reads another hand, private fields, future cards, payouts or later events',()=>{
  const guarded=example();
  const expected=prepareReplay(guarded,4);
  function hide(obj,...keys){
    for(const key of keys)Object.defineProperty(obj,key,{get(){throw Error('Read protected field '+key);}});
  }
  hide(guarded,'room','token');
  for(const f of guarded.replay.slice(0,4)){
    hide(f,'log','rake','payouts','token');
    for(const player of f.seats){
      hide(player,'name','token','kind','rank');
      if(player.roster_index!==guarded.me)hide(player,'cards');
    }
  }
  hide(guarded.replay[4],'board','seats','log');
  hide(guarded.replay[4].events[0],'note');
  hide(guarded.replay[4].events,'1');
  for(let i=5;i<guarded.replay.length-1;i++)hide(guarded.replay,i);
  hide(guarded.replay.at(-1),'board','seats','payouts');
  assert.deepEqual(prepareReplay(guarded,4),expected);
});

test('malformed prefixes and illegal options fail before transport',()=>{
  for(const edit of [
    r=>r[0].events.reverse(),r=>r[0].seats[1].roster_index=0,r=>r[0].seats[0].stack=2**53-2,
    r=>r[1].actor=true,r=>r[1].legal.call_add=4,r=>r[1].events[0].amount=2,r=>r[3].events[0].amount=9,
    r=>r[3].seats[0].stack=0,r=>r[4].events=[],r=>r[5].seats[1].paid=7,r=>r[6].seats[1].state='all_in',
    r=>r[7].events.reverse(),r=>r[8].button=1,r=>r[8].seats[1].cards.reverse(),r=>r[9].pot=17,
    r=>Object.assign(r[9],{rake_bps:200,rake_cap:20}),r=>r[10].ante=true,r=>r[11].board.reverse(),
    r=>r[11].board[4]='7d',r=>r[12].events[0].all_in=true,r=>r[12].events[0].street='turn',
    r=>r[12].events.unshift({...r[12].events[0],seat:0}),r=>r[12].events=[],r=>r.pop(),
  ]){
    const doc=example();
    edit(doc.replay);
    assert.throws(()=>prepareReplay(doc,12),String(edit));
  }
  for(const n of [null,true,-1,0,1.5,'12',1000])assert.throws(()=>prepareReplay(example(),n));
  for(const [key,values] of Object.entries({include_to:[[true],[-1],[1],[181],17,[2,3,4,5,6,7,8,9]],
    seed:[-1,true,2**53],budget_ms:[0,2001],max_samples:[false,10001]})){
    for(const value of values)assert.throws(()=>prepareReplay(example(),12,{[key]:value}));
  }
});

test('training and response sensitivity are explicit options',()=>{
  const doc=multi();
  const options={include_to:[9],seed:42,max_samples:256,budget_ms:1250};
  const plain=prepareReplay(doc,1,options);
  Object.assign(doc,{training_seed:18,adaptive:true,stress:true,explain:true});
  assert.deepEqual(prepareReplay(doc,1,options),plain);
  assert.deepEqual(prepareReplay(doc,1,{...options,adaptive:true}).request,require('./examples/review-adaptive.json'));
  for(const key of ['stress','adaptive','explain','optimize_sizes','response_check']){
    for(const bad of [null,0,1,'true',[]])assert.throws(()=>prepareReplay(doc,1,{[key]:bad}));
  }
  for(const bad of [null,false,true,'0',2**53,-1]){
    assert.throws(()=>prepareReplay(doc,1,{adaptive:true,training_seed:bad}),/training_seed/);
  }
  assert.throws(()=>prepareReplay(doc,1,{training_seed:0}),/adaptive/);
  for(const training_seed of [0,Number.MAX_SAFE_INTEGER]){
    assert.equal(prepareReplay(doc,1,{adaptive:true,training_seed}).request.training_seed,training_seed);
  }
  assert.throws(()=>prepareReplay(doc,1,{response_check:true}));
  assert.throws(()=>prepareReplay(doc,8,{response_check:true,stress:true}));
  assert.ok(prepareReplay(doc,8,{response_check:true,explain:true}).request.response_check);
});

test('PHH NT showdown, hidden cards and balanced settlement',()=>{
  const phh="variant = 'NT'\nantes = [0, 0]\nblinds_or_straddles = [1, 2]\nmin_bet = 2\n"+
    'starting_stacks = [100, 100]\nfinishing_stacks = [98, 102]\n'+
    'actions = ["d dh p1 AhAd", "d dh p2 KcKd", "p2 cc", "p1 cc",\n'+
    ' "d db 2c5d7h", "p1 cc", "p2 cc", "d db Ts", "p1 cc", "p2 cc",\n'+
    ' "d db Kh", "p1 cc", "p2 cc", "p1 sm AhAd", "p2 sm KcKd"]\n';
  const result=fromPhh(phh,{hero:1});
  const first=result.replay[0];
  assert.deepEqual(first.seats.map(s=>s.bet),[2,1]);
  assert.equal(first.actor,1);
  assert.deepEqual(first.board,[]);
  assert.deepEqual(first.seats.map(s=>s.cards),[[],['Kc','Kd']]);
  assert.deepEqual(result.hand.payouts,[0,4]);
  assert.deepEqual(result.hand.seats[0].cards,['Ah','Ad']);
  assert.throws(()=>fromPhh(phh.replace('[98, 102]','[100, 104]')));
  assert.throws(()=>fromPhh(phh.replace('Kh','Kc')));
  assert.throws(()=>fromPhh(phh.replace(/finishing_stacks[^\n]+/,'')));
  assert.throws(()=>fromPhh(phh.repeat(2)));
});

test('PokerStars cash import uses exact cents and strips identities',()=>{
  const hand=[
    "PokerStars Hand #234: Hold'em No Limit ($0.50/$1.00 USD) - 2026",
    "Table 'Sample' 6-max Seat #5 is the button",'Seat 1: Ann ($100 in chips)','Seat 5: Ben ($100 in chips)',
    'Ben: posts small blind $0.50','Ann: posts big blind $1','*** HOLE CARDS ***','Dealt to Ben [As Td]',
    'Ben: raises $2 to $3','Ann: folds','Uncalled bet ($2) returned to Ben','Ben collected $2 from pot',
    '*** SUMMARY ***','Total pot $2 | Rake $0',
  ].join('\n');
  const result=fromStars(hand);
  assert.equal(result.me,1);
  assert.equal(result.hand.pot,200);
  assert.deepEqual(result.hand.seats.map(s=>s.stack),[9900,10100]);
  assert.doesNotMatch(JSON.stringify(result),/Ben|Ann/);
  for(const invalid of [hand.split('*** SUMMARY')[0],hand.replace('Rake $0','Rake $1'),hand.replace('blind $0.50','blind $0.501')]){
    assert.throws(()=>fromStars(invalid));
  }
});

test('loopback adaptive menu and real side-pot replays reconstruct all 17 decisions',async()=>{
  await run(async({base})=>{
    const clients=Array.from({length:4},()=>new Client(base));
    const pre=prepareReplay(multi(),1,{include_to:[9],seed:42,training_seed:1024,max_samples:128,
      budget_ms:2000,adaptive:true,stress:true,optimize_sizes:true});
    const trained=await clients[0].review(pre.request);
    assert.ok(trained.review_ready && trained.jam_check && trained.sizing && !trained.adaptive_error);
    const model=trained.adaptive;
    assert.deepEqual([model.seed,model.training_seed,model.samples],[42,1024,128]);
    const keys=list=>list.map(row=>[row.action,row.to]);
    assert.deepEqual(keys(model.actions),keys(trained.actions));
    for(const to of [7,9])assert.ok(trained.actions.some(a=>a.action==='raise_to' && a.to===to));
    const {room}=await clients[0].create({name:'First',capacity:4,bots:0,sb:2,bb:5,ante:1,
      min_buy_in:5,max_buy_in:500,buy_in:100,rake_bps:300,rake_cap:5});
    for(const [i,buy] of [45,150,190].entries())await clients[i+1].join(room,'Player'+(i+1),buy);
    for(const [seat,move] of [[0,'start'],[3,17],[0,'call'],[1,'all_in'],[2,'call'],[3,'call'],
      [0,'call'],[2,'check'],[3,33],[0,'all_in'],[2,'call'],[3,'call'],[2,'check'],[3,17],
      [2,'call'],[2,'check'],[3,55],[2,'all_in']]){
      const client=clients[seat],{seq}=await client.state();
      if(typeof move==='number')await client.command(seq,'raise_to',{to:move});
      else await client.command(seq,move);
    }
    let count=0;
    for(const [viewer,c] of clients.entries()){
      const doc=await c.state();
      assert.equal(doc.hand.street,'finished');
      for(const [index,frame] of doc.replay.entries()){
        if(frame.actor!==viewer)continue;
        const {request,original,assumed_rake}=prepareReplay(doc,index+1,{seed:7,budget_ms:1000,max_samples:12});
        assert.equal(assumed_rake,false);
        assert.deepEqual([request.rake_bps,request.rake_cap],[300,5]);
        assert.deepEqual(request.stacks,[100,45,150,190]);
        const {position,actions}=await c.review(request);
        for(const key of ['board','pot','actor','street','legal'])assert.deepEqual(position[key],frame[key]);
        assert.deepEqual(position.seats,frame.seats.map(({stack,paid,bet,state})=>({stack,paid,bet,state})));
        const k=request.history.length;
        if([2,8].includes(k)){
          const to=k===2?44:55;
          assert.deepEqual(original,{action:'raise_to',to});
          assert.deepEqual(request.include_to,[to]);
          assert.ok(actions.some(a=>a.action==='all_in' && !a.to));
        }
        if(k===16){
          assert.deepEqual(original,{action:'call',to:0});
          assert.equal(position.legal.call_add,33);
          assert.ok(!('include_to' in request));
        }
        count++;
      }
    }
    assert.equal(count,17);
  });
});
