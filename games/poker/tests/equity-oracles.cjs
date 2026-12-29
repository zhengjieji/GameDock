'use strict';
// Independent HTTP references. Use exact integer masses for blockers, very small
// range weights and odd-chip settlements. Enumerate both orders of each runout.
const assert=require('node:assert/strict');
const {run}=require('./service.cjs');
const {rank5}=require('./solver-acceptance.cjs');
const deck=[...'23456789TJQKA'].flatMap(r=>[...'cdhs'].map(s=>r+s));
const sum=a=>a.reduce((x,y)=>x+y,0);
const add=a=>a.reduce((x,y)=>x+y,0n);
const cards=s=>s ? s.split(' ') : [];
const indices=n=>Array.from({length:n},(_,i)=>i);
const near=(a,b,eps=1e-9)=>{
  assert.ok(Number.isFinite(a)&&Math.abs(a-b)<=eps,'expected '+a+' to be within '+eps+' of '+b);
  if (b>0 && b<1e-8) assert.ok(Math.abs(a-b)/b<1e-7,'small weight lost');
};
function compare(got,want) {
  if (typeof want==='number') return near(got,want);
  if (!want || typeof want!=='object') return assert.equal(got,want);
  assert.equal(Array.isArray(got),Array.isArray(want));
  assert.deepEqual(Object.keys(got).sort(),Object.keys(want).sort());
  for(const [key,x] of Object.entries(want)) compare(got[key],x);
}
function choose(n,k) {
  let count=1;
  for(let i=1;i<=k;i++) count=count*(n-i+1)/i;
  return count;
}
function* deals(pool,n,ordered=false) {
  if(!n) {yield [];return;}
  for(let i=0;i<pool.length;i++) {
    const rest=ordered ? pool.filter((_,j)=>i!==j) : pool.slice(i+1);
    for(const tail of deals(rest,n-1,ordered)) yield [pool[i],...tail];
  }
}
function ranker() {
  const memo=new Map();
  return pool=>{
    const key=pool.toSorted().join('');
    if(!memo.has(key)) {
      let high=0;
      for(const hand of deals(pool,5)) high=Math.max(high,rank5(hand));
      memo.set(key,high);
    }
    return memo.get(key);
  };
}
const holes=h=>[h.slice(0,2),h.slice(2)];
const deal=(board,used,ordered)=>deals(deck.filter(c=>!board.includes(c)&&!used.includes(c)),5-board.length,ordered);
const suits='cdhs';
const weighted=(combo,weight)=>({combo,weight});
const label=x=>x.combo??x;
function scaled(rows) {
  // Decimal exponents may be far below the native product's subnormal range.
  const parts=rows.map(row=>{
    const [digits,exp]=(row.weight??1).toExponential().split('e');
    return [BigInt(digits.replace('.','')), Number(exp)-(digits.split('.')[1]?.length||0)];
  });
  const min=Math.min(...parts.map(([,exp])=>exp));
  return parts.map(([n,e])=>n*10n**BigInt(e-min));
}
function ratio(n,d) {
  if (!n) return 0;
  const exponent = (n<0n?-n:n).toString().length-d.toString().length;
  const scale=18-exponent;
  const value=scale>=0 ? n*10n**BigInt(scale)/d : n/(10n**BigInt(-scale)*d);
  return Number(value+'e'+(-scale));
}
function rangeOracle(q) {
  const sides=['oop','ip'];
  const rank=ranker();
  let pairs=0;
  const buckets=()=>[0n,0n,0n];
  const tally=sides.map(s=>q[s].map(buckets));
  const weights=sides.map(s=>scaled(q[s]));
  const next=new Map();
  const count=(row,x,y,mass)=>{
    row[0]+=mass;
    if(x>y) row[1]+=mass;
    if(x===y) row[2]+=mass;
  };
  q.oop.forEach((a,i)=>q.ip.forEach((b,j)=>{
    const left=holes(label(a)),right=holes(label(b));
    if(left.some(c=>right.includes(c))) return;
    pairs++;
    const weight=weights[0][i]*weights[1][j];
    for(const extra of deal(q.board,left.concat(right),true)) {
      const x=rank(q.board.concat(left,extra)),y=rank(q.board.concat(right,extra));
      count(tally[0][i],x,y,weight);count(tally[1][j],y,x,weight);
      if(extra.length) {
        if(!next.has(extra[0])) next.set(extra[0],buckets());
        count(next.get(extra[0]),x,y,weight);
      }
    }
  }));
  const result={board:q.board,pairs,runouts:choose(48-q.board.length,5-q.board.length)};
  const outcome=([d,w,t])=>d ? {equity:ratio(2n*w+t,2n*d),win:ratio(w,d),tie:ratio(t,d)}
    : {equity:null,win:null,tie:null};
  sides.forEach((side,i)=>{
    const totals=indices(3).map(k=>add(tally[i].map(row=>row[k])));
    result[side]={...outcome(totals),combos:tally[i].map((row,k)=>({
      combo:label(q[side][k]),reach:ratio(row[0],totals[0]),...outcome(row),
    }))};
  });
  const mass=add([...next.values()].map(r=>r[0]));
  result.next=deck.filter(c=>next.has(c)).map(card=>{
    const [d,w,t]=next.get(card);
    return {card,probability:ratio(d,mass),oop:ratio(2n*w+t,2n*d),ip:ratio(2n*(d-w)-t,2n*d)};
  });
  return result;
}

async function rangeChecks(api) {
  const w=weighted, board=cards('Kh 9s 4c 2d');
  const scaledExample=scale=>({board,oop:[w('JcAs',scale),w('9c9d',.5*scale)],ip:[w('AdJd',.25*scale),w('TdAs',scale)]});
  const cases={
    wheel:{board:cards('Ac 2h 3s'),oop:['4s5s'],ip:['AsAd']},
    overlap:{board:cards('Kd 8h 7d'),oop:['Qc7h',w('TsTh',.125),w('AdQs',.45)],ip:[w('KhQs',.375),'8s8d','ThTs','AcJs']},
    pair:{board,oop:['AsAd','AcJs'],ip:['AsAc','AdTc']},
    thin:{board,oop:['AsAd','JsJd'],ip:['AsKs',w('QcQd',1e-15)]},
    tiny:{board,oop:['AsAd',w('QhQd',1e-200)],ip:['AsKs',w('JsJd',1e-200)]},
    unit:scaledExample(1),small:scaledExample(1e-200),large:scaledExample(1e200),
    chop:{board:cards('As Ks Qs Js Ts'),oop:['KdAd','4h2c'],ip:['Qh6d',w('2cKc',.0625)]},
    mixed:{board:cards('3d 4d 5s 6c 7h'),oop:['2dAc','8s2c','9c8d'],ip:[w('8s9h',.25),'9c8c','ThTd','2cAs']},
  };
  cases.swap={board:cases.overlap.board,oop:cases.overlap.ip,ip:cases.overlap.oop};
  const explicit=x=>typeof x==='string'?w(x,1):x;
  cases.explicit={board:cases.overlap.board,oop:cases.overlap.oop.map(explicit),ip:cases.overlap.ip.map(explicit)};
  const post=q=>api('study/range-equity',q);
  let unit;
  for(const [name,q] of Object.entries(cases)) {
    const actual=await post(q);
    compare(actual,rangeOracle(q));
    near(actual.oop.equity+actual.ip.equity,1);
    near(actual.oop.tie,actual.ip.tie);
    if(actual.next.length) near(sum(actual.next.map(x=>x.probability)),1);
    for(const side of ['oop','ip']) {
      const row=actual[side];
      near(sum(row.combos.map(x=>x.reach)),1);
      for(const key of ['win','tie','equity']) near(sum(row.combos.map(x=>x.reach*x[key])),row[key]);
      if(actual.next.length) near(sum(actual.next.map(x=>x.probability*x[side])),row.equity);
    }
    if(name==='unit') {
      unit=actual;
      near(unit.oop.equity,6/7);near(unit.oop.tie,2/7);near(unit.oop.combos[0].reach,2/7);
      compare(unit.next.find(r=>r.card==='As'),{card:'As',probability:1/308,oop:1,ip:0});
    }
    if(['small','large'].includes(name)) compare(actual,unit);
    if(['overlap','thin','tiny'].includes(name)) for(const r of actual.next) {
      const keep=x=>!holes(label(x)).includes(r.card);
      const after=await post({board:[...q.board,r.card],oop:q.oop.filter(keep),ip:q.ip.filter(keep)});
      for(const s of ['oop','ip']) near(after[s].equity,r[s]);
    }
  }
  const invalid=[
    {board:[]},{board:['3c','Ad']},{board:cards('Ks Js 2c 3h Td Tc')},{board:['2d','3c','2d']},
    {board:['2d','3c','Xh']},{oop:['9sQc']},{ip:['AcAc']},{oop:['AsAd',w('AdAs',.5)]},{ip:['QxQh']},
    {ip:['AKs']},{ip:['AsAc','AdAc']},{oop:[]},{ip:[]},...[0,-1,null,'0.5',true].map(v=>({oop:[w('AsAd',v)]})),
    {oop:[{combo:'AsAd'}]},{oop:[{...w('AsAd',1),reach:.8}]},{stacks:[100,100]},
    {oop:[w('AsAd',1e-200),w('JdJh',1e200)]},{ip:undefined},
  ];
  for(const bad of invalid) await api('study/range-equity',{board,oop:['AsAd'],ip:['QsQh'],...bad},null,422);
  console.log('PASS 12 independently enumerated range matchups, conditional runouts and 23 invalid requests');
}

// Split at each live stack, then apply the cumulative rake cap. A folded
// stack contributes chips to every layer up to its height.
function potsFor(q) {
  const levels=[...new Set(q.seats.filter(s=>s.cards.length).map(s=>s.paid))].sort((a,b)=>a-b);
  let pot=0,rake=0,prev=0;
  const pots=levels.map(level=>{
    const gross=sum(q.seats.map(s=>Math.max(0,Math.min(level,s.paid)-prev)));
    pot+=gross;
    const fee=Math.min(q.rake_cap||0,Math.floor(pot*(q.rake_bps||0)/10000));
    const eligible=indices(q.seats.length).filter(i=>q.seats[i].cards.length&&q.seats[i].paid>=level);
    const layer={gross,rake:fee-rake,eligible};
    rake=fee;prev=level;
    return layer;
  });
  return {pot,rake,pots};
}

function awards(q,pot,ranks) {
  const high=Math.max(...pot.eligible.map(i=>ranks[i]));
  const n=q.seats.length;
  const order=i=>(i-q.button-1+n)%n;
  const win=pot.eligible.filter(i=>ranks[i]===high).sort((a,b)=>order(a)-order(b));
  const net=pot.gross-pot.rake;
  return win.map((seat,i)=>({seat,size:win.length,chips:Math.floor((net+win.length-1-i)/win.length)}));
}

function showdownOracle(q) {
  const {pot,rake,pots}=potsFor(q);
  const seats=q.seats.map(()=>({cash:0,scoop:0,payout:0,net:0}));
  for(const layer of pots) layer.seats=q.seats.map(()=>({win:0,tie:0,share:0,payout:0}));
  const next=new Map(),rank=ranker();
  const used=q.seats.flatMap(s=>s.cards);
  let count=0;
  for(const extra of deal(q.board,used,true)) {
    count++;
    const ranks=q.seats.map(s=>s.cards.length ? rank(q.board.concat(extra,s.cards)) : -1);
    const amounts=seats.map(()=>0), won=new Set();
    for(const layer of pots) for(const {seat,size,chips} of awards(q,layer,ranks)) {
      if(layer.gross>layer.rake) won.add(seat);
      const row=layer.seats[seat];
      row[size===1?'win':'tie']++;row.share+=1/size;row.payout+=chips;
      amounts[seat]+=chips;
    }
    if(extra.length&&!next.has(extra[0])) next.set(extra[0],{card:extra[0],boards:0,payouts:amounts.map(()=>0)});
    const bucket=next.get(extra[0]);
    if(bucket) bucket.boards++;
    seats.forEach((row,i)=>{
      row.cash+=Number(amounts[i]>0);
      row.scoop+=Number(won.size===1&&won.has(i));
      row.payout+=amounts[i];row.net+=amounts[i]-q.seats[i].paid;
      if(bucket) bucket.payouts[i]+=amounts[i];
    });
  }
  for(const row of seats.concat(pots.flatMap(p=>p.seats))) for(const k in row) row[k]/=count;
  for(const r of next.values()) r.payouts=r.payouts.map(v=>v/r.boards);
  return {boards:choose(52-q.board.length-used.length,5-q.board.length),pot,rake,pots,seats,next:[...next.values()]};
}

async function showdowns({api,state,send}) {
  const example=require('../sdk/examples/showdown.json');
  const spec=await api('openapi.json');
  assert.deepEqual(spec.paths['/study/{kind}'].post.requestBody.content['application/json'].examples.showdown.value,example);
  const post=(q,status)=>api('study/showdown',q,null,status);
  const base={button:0,board:cards('Ac 2h 3s'),seats:[{paid:44,cards:['4s','5s']},{paid:44,cards:['As','Ad']}]};
  const tied={button:1,board:cards('Ah Kh Qh Jh Th'),seats:[...base.seats,{paid:1,cards:[]}]};
  const many={button:6,board:cards('Jc Ts 8s'),rake_bps:375,rake_cap:16,
    seats:[21,48,70,95,71,100,110,120,120].map((paid,i)=>({paid,
      cards:cards(['Js Jh','Qh 9h','Qc Kc','As Ah','','7s 6s','5h 4s','5d 4d','8c 8h'][i])}))};
  for(const q of [example,base,many,tied,{...tied,button:0},{...many,board:[...many.board,'9s']},
    {...tied,rake_bps:10000,rake_cap:1000},{...base,board:cards('Ac 2h 3s 4c 5h'),rake_bps:375,rake_cap:2}]) {
    const result=await post(q);
    compare(result,showdownOracle(q));
    for(const entry of result.next) {
      const follow=await post({...q,board:[...q.board,entry.card]});
      compare(follow.seats.map(s=>s.payout),entry.payouts);
      assert.equal(follow.boards,entry.boards);
    }
  }
  for(const bad of [{board:['As','4c','5c']},{board:['2s']},{button:2},{rake_bps:100},
    {rake_bps:10001,rake_cap:10},{seats:base.seats.slice(0,1)},
    {seats:[base.seats[0],{paid:45,cards:['Kh','Ks']}]},{seats:[base.seats[0],{paid:44,cards:[]}]},
    {seats:base.seats.map(s=>({...s,paid:2**52}))},{room:'ignored'},
    {seats:base.seats.concat(Array(8).fill({paid:0,cards:[]}))}]) await post({...base,...bad},422);
  const rotate=rows=>[...rows.slice(1),rows[0]];
  for(const [n,lock] of [[2,0],[3,3],[6,4],[9,5]]) {
    const q={button:n-1,board:[],seats:indices(n).map(i=>({paid:100,cards:[deck[i],deck[51-i]]}))};
    const before=await post(q);
    assert.deepEqual(before.next,[]);
    assert.equal(before.boards,choose(52-2*n,5));
    near(sum(before.seats.map(s=>s.net)),0,1e-8);
    assert.deepEqual((await post({...q,seats:rotate(q.seats),button:n-2})).seats,rotate(before.seats));
    const stacks=indices(n).map(i=>230+30*i);
    stacks[lock?1:0]=660;
    const host=await api('create',{name:'Dealer',capacity:n,bots:0,sb:5,bb:10,ante:2,buy_in:stacks[0],
      min_buy_in:20,max_buy_in:700,rake_bps:375,rake_cap:22});
    const players=[host];
    for(let i=1;i<n;i++) players.push(await api('join',{room:host.room,name:'P'+i,buy_in:stacks[i]}));
    let {hand}=await send(host,'start'),shoved=false;
    for(let i=0;i<4*n+1&&hand.street!=='finished';i++) {
      assert.ok(!Object.hasOwn(hand,'locked_board'));
      const actor=hand.seats[hand.actor].roster_index,player=players[actor];
      let action=(await state(player)).hand.legal.check?'check':'call';
      if(hand.board.length===lock&&!shoved) {action='all_in';shoved=true;}
      else if(shoved&&actor===0&&n>3) action='fold';
      hand=(await send(player,action)).hand;
    }
    assert.equal(hand.street,'finished');assert.equal(hand.locked_board,lock);
    assert.ok(hand.events.some(e=>e.kind==='return'));
    for(const player of players) {
      const {replay}=await state(player);
      assert.equal(replay.at(-1).locked_board,lock);
      assert.ok(replay.slice(0,-1).every(f=>!Object.hasOwn(f,'locked_board')));
    }
    const table={button:hand.button,rake_bps:hand.rake_bps,rake_cap:hand.rake_cap,board:hand.board,
      seats:hand.seats.map(s=>({paid:s.paid,cards:s.state==='folded'?[]:s.cards}))};
    const closed=await post(table);
    assert.deepEqual(closed.seats.map(s=>s.payout),hand.payouts);
    assert.equal(closed.pot,hand.pot);assert.equal(closed.rake,hand.rake);
    const projected=await post({...table,board:table.board.slice(0,lock)});
    near(sum(projected.seats.map(s=>s.net)),-hand.rake);
  }
  console.log('PASS all-in settlements, rake, odd chips, 2–9 seat preflop counts and live table locks');
}

function scenario(hole,board,paid,call,ranges,{viewer=0,button=0,folded=[],bps=0,cap=0}={}) {
  return {model:'uniform',ranges,scenario:{hole:holes(hole),board:cards(board),viewer,button,call_add:call,
    rake_bps:bps,rake_cap:cap,seats:paid.map((paid,i)=>({paid,folded:folded.includes(i)}))}};
}
function callOracle(q,weights) {
  const s=q.scenario, hero=s.viewer;
  const paid=s.seats.map((p,i)=>p.paid+(i===hero?s.call_add:0));
  const ceiling=paid.toSorted((a,b)=>b-a)[1],refund=Math.max(...paid)-ceiling;
  const table={...s,seats:s.seats.map((p,i)=>({paid:Math.min(paid[i],ceiling),cards:p.folded?[]:[true]}))};
  const {pot,rake,pots}=potsFor(table);
  const blocked=s.hole.concat(s.board);
  const options=s.seats.map((p,i)=>{
    if(i===hero) return [[s.hole,1n]];
    if(p.folded) return [[[],1n]];
    return Object.entries(weights[i]).map(([h,w])=>[holes(h),BigInt(w)]).filter(([h])=>!h.some(c=>blocked.includes(c)));
  });
  const ranges=s.seats.map(({folded},i)=>({folded,source:i===hero?'viewer':folded?'uniform':'custom',
    combos:folded?choose(52-blocked.length,2):options[i].length}));
  const counts=pots.map(()=>({win:0n,tie:0n,share:0n,payout:0n}));
  let mass=0n,boards=0;
  const rank=ranker();
  function assign(selected,used,weight) {
    if(selected.length<options.length) {
      for(const [h,w] of options[selected.length]) if(!h.some(c=>used.includes(c)))
        assign([...selected,h],used.concat(h),weight*w);
      return;
    }
    for(const extra of deal(s.board,used,false)) {
      boards++;mass+=weight;
      const ranks=selected.map(h=>h.length ? rank(h.concat(s.board,extra)) : -1);
      pots.forEach((p,i)=>{
        const award=awards(table,p,ranks).find(a=>a.seat===hero);
        if(!award) return;
        const row=counts[i];
        row[award.size===1?'win':'tie']+=weight;
        row.share+=weight*2520n/BigInt(award.size);
        row.payout+=weight*BigInt(award.chips);
      });
    }
  }
  assign([],[],1n);
  const payout=add(counts.map(r=>r.payout)),delta=payout-BigInt(s.call_add)*mass;
  const net=sum(pots.filter(p=>p.eligible.includes(hero)).map(p=>p.gross-p.rake));
  pots.forEach((p,i)=>{for(const [k,v] of Object.entries(counts[i])) p[k]=ratio(v,mass*(k==='share'?2520n:1n));});
  return {viewer:hero,call_add:s.call_add,refund,pot,rake,contestable:net,method:'exact',samples:0,seed:q.seed??42,
    model:q.model,boards,pots,ranges,payout:ratio(payout,mass),required_share:net?s.call_add/net:null,
    received_share:net?ratio(payout,mass*BigInt(net)):null,call_ev:ratio(delta,mass),fold_ev:0,se:0,margin95:0,
    verdict:delta>0n?'call':delta<0n?'fold':'tie'};
}
const royal='As Ks Qs Js Ts';
function* exactCalls() {
  const pairs=(ranks,w)=>Object.fromEntries([...ranks].flatMap(r=>[...deals([...suits].map(s=>r+s),2)].map(h=>[h.join(''),w])));
  const suited=(a,b,w)=>Object.fromEntries([...suits].map(s=>[a+s+b+s,w]));
  yield [require('../sdk/examples/call-equity.json'),{1:{...pairs('K863',4),...suited('Q','J',2),...suited('J','T',1)}}];
  yield [scenario('QdQs','Js 8h 4c',[35,150],65,[null,'JcJh:.35 8s8d Ts9s:.8 Qd4d 4h4s:.000001'],{bps:375,cap:6}),
    {1:{JcJh:350000,'8s8d':1000000,Ts9s:800000,Qd4d:1000000,'4h4s':1}}];
  yield [scenario('QdQh','As Kh 7h 4d',[110,20,60,220,8],70,[
    'AcKd:.25 AcKs JcTc:.125',null,'AcQc Kh2d Ts9s:.333333','AcKs:1 JcTc:0.5 6h5h:0.25',null],
    {viewer:1,button:4,folded:[4],bps:375,cap:13}),{0:{AcKd:2,AcKs:8,JcTc:1},2:{AcQc:1000000,Kh2d:1000000,Ts9s:333333},3:{AcKs:4,JcTc:2,'6h5h':1}}];
  yield [scenario('Ac9s','4c 3s 7h 6c 2d',[120,210],90,[null,'KK+:0.125 ATs:.375 AQs:.375']),
    {1:{...pairs('KA',1),...suited('A','T',3),...suited('A','Q',3)}}];
  for(const button of [0,1]) yield [scenario('2c3h',royal,[0,101,1],101,[null,'4c5h',null],{folded:[2],button}),{1:{'4c5h':1}}];
  yield [scenario('2c3h',royal,[31,60],29,[null,'4c5h'],{bps:10000,cap:120}),{1:{'4c5h':1}}];
  yield [scenario('7s8s','As Ks Qs Js 9s',[0,101],101,[null,'2d3d Ts2h:.000001']),{1:{'2d3d':1000000,Ts2h:1}}];
  let x=336441;
  const rand=n=>{x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)%n;};
  for(let round=0;round<140;round++) {
    const n=2+rand(8),seats=indices(n),top=2+rand(4999),viewer=rand(n),bettor=(viewer+1+rand(n-1))%n;
    const paid=seats.map(i=>i===viewer?rand(top):i===bettor?top:1+rand(top));
    const folded=seats.filter(i=>i!==viewer&&i!==bettor&&rand(10)<3);
    const shuffled=[...deck];
    for(let j=51;j>0;j--) {const k=rand(j+1);[shuffled[j],shuffled[k]]=[shuffled[k],shuffled[j]];}
    const rest=shuffled.slice(7),weights={};
    const ranges=seats.map(i=>{
      if(i===viewer||folded.includes(i)) return null;
      const j=rand(rest.length),k=(j+1+rand(rest.length-1))%rest.length;
      const options=[rest.slice(2*i,2*i+2),[rest[j],rest[k]]];
      weights[i]=Object.fromEntries(options.map(h=>[h.sort().join(''),[1,500000,333333,999999,1000000][rand(5)]]));
      return Object.entries(weights[i]).map(([h,w])=>h+':'+(w/1e6).toFixed(6)).join(' ');
    });
    yield [scenario(shuffled.slice(5,7).join(''),shuffled.slice(0,5).join(' '),paid,1+rand(top-paid[viewer]),ranges,
      {viewer,button:rand(n),folded,bps:1+rand(10000),cap:1+rand(6000)}),weights];
  }
}

async function callChecks(api) {
  async function post(q,status=200) {
    const r=await api('study/call-equity',q,null,status);
    if(status===200) {
      assert.ok(r.elapsed_ms>=0);delete r.elapsed_ms;
      assert.equal(r.model,q.model);assert.equal(r.seed,q.seed??42);
    }
    return r;
  }
  for(const [q,weights] of exactCalls()) compare(await post(q),callOracle(q,weights));
  const board='As Ks Qs Js 9s';
  const rivers=[[3,25,32768],[4,87,32768],[5,82,32768],[5,25,131072],[9,87,32768]].map(([n,cost,samples])=>[
    {...scenario('2c3d',board,[100-cost,...Array(n-1).fill(100)],cost,Array(n).fill(null)),samples,seed:30301},
    1-2*(n-1)/45,n<=4?indices(n-1).reduce((v,i)=>v*choose(45-2*i,2),1):null]);
  for(const extra of [2,3]) rivers.push([
    {...scenario('2c3d',board,[85,...Array(2+extra).fill(100)],15,[null,'Ts8s:.25 Ac4h','Ts3c Ac5h:.5 KcQc:.1',...Array(extra).fill(null)]),seed:1127,samples:131072},
    .1/1.25*(41-2*extra)/41,extra===2?4*choose(41,2)*choose(39,2):null]);
  for(const [q,p,count] of rivers) {
    const r=await post(q),n=q.ranges.length;
    assert.deepEqual(r,await post(q));
    const {payout,se,margin95}=r,layer=r.pots[0];
    assert.equal(layer.win,0);
    near(layer.tie,payout/100,1e-11);near(layer.share,payout/(100*n),1e-11);
    near(layer.payout,payout,1e-10);near(r.call_ev,payout-q.scenario.call_add,1e-10);
    if(count!==null) {
      assert.equal(r.method,'exact');assert.equal(r.boards,count);
      near(payout,100*p);assert.equal(se,0);assert.equal(margin95,0);
    } else {
      assert.equal(r.method,'sampled');assert.equal(r.boards,q.samples);assert.equal(r.samples,q.samples);
      near(se,Math.sqrt(payout*(100-payout)/(q.samples-1)));
      near(payout,100*p,6*se);
      near(margin95,100*n*Math.sqrt(Math.log(40)/(2*q.samples)),1e-10);
      assert.equal(r.verdict,Math.abs(r.call_ev)<=margin95?'uncertain':r.call_ev>0?'call':'fold');
    }
  }
  const dead=['7s','8d'].flatMap(a=>deck.filter(c=>!cards(board+' 2c 3d 7s 8d').includes(c)).map(c=>a+c));
  for(const k of [62,70]) {
    const rows=[null,'8d7s',...['4s5d','4h5h','3h2h','Ts6d:.000001 3s5c:.000001'].map(h=>dead.slice(0,k).join(' ')+' '+h)];
    const r=await post(scenario('2c3d',board,[50,...Array(5).fill(100)],50,rows));
    assert.deepEqual([r.method,r.boards,r.verdict],['exact',2,'tie']);
    near(r.call_ev,0,1e-10);near(r.pots[0].tie,.5,1e-12);
  }
  const sdk=require('../sdk/examples/call-review.json');
  const pos=sdk.position,rank=ranker();
  const live=deck.filter(c=>!pos.hole.concat(pos.board).includes(c));
  let wins=0,ties=0,count=0;
  for(const triple of deals(live,3)) {
    const opponent=rank(pos.board.concat(triple));
    for(const r of triple) {
      const own=rank(pos.hole.concat(pos.board,r));
      wins+=Number(own>opponent);ties+=Number(own===opponent);count++;
    }
  }
  const uniform=await post({...sdk,model:'uniform'}),fitted=await post(sdk);
  assert.equal(count,45540);
  for(const x of [uniform,fitted]) assert.deepEqual([x.method,x.boards,x.call_add,x.contestable],['exact',count,213,746]);
  near(uniform.call_ev,746*(wins+ties/2)/count-213);
  assert.deepEqual([uniform.verdict,fitted.verdict,fitted.ranges[1].source],['call','fold','conditioned_v2']);
  const custom=await post({...sdk,ranges:[null,'*']});
  assert.equal(custom.ranges[1].source,'custom');assert.deepEqual(custom.pots,uniform.pots);
  const blind={button:0,viewer:0,board:[],hole:['As','Ks'],sb:10,bb:20,ante:36,rake_bps:0,rake_cap:0,history:[]};
  for(const [stack,cost,refund,pot] of [[40,4,6,120],[46,10,0,132],[47]]) {
    const q={position:{...blind,stacks:[stack,120,40]},model:'conditioned_v2',ranges:[null,'AdKd','AhKh']};
    if(stack===47) {await post(q,422);continue;}
    const r=await post(q);
    assert.deepEqual([r.method,r.boards,r.call_add,r.refund,r.pot,r.contestable],['exact',choose(46,5),cost,refund,pot,pot]);
    near(r.call_ev,36);
    if(stack===46) assert.deepEqual(r.pots.map(p=>p.gross),[120,12]);
  }
  const pre=await post(scenario('AdKd','',[38,100],62,[null,'AsKs']));
  assert.deepEqual([pre.method,pre.boards,pre.call_ev,pre.received_share],['exact',choose(48,5),38,.5]);
  const nuts=await post(scenario('AsKs','Qs Js Ts',[40,100,100],60,Array(3).fill(null)));
  assert.deepEqual([nuts.method,nuts.boards,nuts.verdict],['exact',choose(47,2)*choose(45,2)*choose(43,2),'call']);
  near(nuts.call_ev,240);
  const q=scenario('2c3d',royal,[10,100,100],90,[null,'AcKd','4d4h']);
  for(const bad of [{ranges:[null,'AcKd AcKh','AcQc AcQh']},{model:'conditioned_v2'},{ranges:[null,'3d8s',null]},
    {ranges:[null,'KK KdKh',null]},{ranges:['AA',null,null]},{ranges:[]},{seed:2**53},{samples:1},
    {scenario:{...q.scenario,call_add:91}},{scenario:{...q.scenario,board:['2c','3h','4h']}}]) await post({...q,...bad},422);
  const history=[[0,'preflop','fold'],[1,'preflop','raise_to',6],[2,'preflop','call'],[1,'flop','check'],
    [2,'flop','check'],[1,'turn','check'],[2,'turn','check'],[1,'river','all_in']]
    .map(([seat,street,action,to=0])=>({seat,street,action,to}));
  const position={button:0,viewer:2,board:cards(royal),hole:['2c','3d'],stacks:[100,150,80],sb:1,bb:2,
    ante:0,rake_bps:0,rake_cap:0,history};
  for(const model of ['uniform','conditioned_v2']) {
    const r=await post({position,model,ranges:[null,null,null]});
    assert.deepEqual([r.method,r.call_add,r.refund,r.pot,r.contestable],['exact',74,70,160,160]);
    near(r.call_ev,6);
    assert.deepEqual(r.ranges.map(r=>r.source),[model,model,'viewer']);
    assert.ok(r.ranges[0].folded);
  }
  for(const bad of [{history:history.slice(0,1),viewer:1,board:[]},{history:history.slice(0,-1)},
    {other_hole:['3h','7s']},{history:[...history.slice(0,-1),{...history.at(-1),street:'turn'}]}])
    await post({position:{...position,...bad},model:'conditioned_v2',ranges:[null,null,null]},422);
  console.log('PASS weighted call EV, 140 seeded river deals, 7 closed forms, uncertainty bounds, replays and short blinds');
}

module.exports={deck,cards,indices,sum,near,compare,choose,deals,ranker,potsFor,awards,showdownOracle};
if(require.main===module) run(async service=>{
  async function study(path,body,auth,status=200) {
    if(status!==422) return service.api(path,body,auth,status);
    const response=await fetch(service.base+'/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},
      redirect:'error',body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
    assert.equal(response.status,422);
    const detail=await response.text();
    if(response.headers.get('content-type')?.includes('application/json')) assert.ok(JSON.parse(detail).error);
    else assert.ok(detail.trim());
  }
  await rangeChecks(study);
  await showdowns({...service,api:study});
  await callChecks(study);
});
