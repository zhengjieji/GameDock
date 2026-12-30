import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {match,aceAttempts} from './match.mjs';
import {request,withServer} from './server.mjs';

const eq=assert.deepEqual;
const range=(n,start=0)=>Array.from({length:n},(_,i)=>start+i);
const seats=range(4);
const sorted=values=>[...values].sort((a,b)=>a-b);
const grouped=groups=>sorted(groups.flatMap(g=>g.cards));
const counts=(seat,held)=>seats.map(i=>i===seat?held.length:null);

class Table {
  constructor(url){this.url=url;this.tokens=[];}
  async post(path,actor=null,{status=200,origin,...data}={}){
    if(this.code) data.code??=this.code;
    if(actor!==null) data.token=this.tokens[actor];
    let value=await request(this.url,path,origin?{Origin:origin}:{},data,status);
    if(status===422) return;
    if(status!==200) {eq(Object.keys(value),['error']);assert(value.error);}
    if(['create','join'].includes(path) && status===200){
      const token=value.token;
      assert(token && !this.tokens.includes(token));
      value=value.state;
      this.code=value.code;
      this.tokens[value.me]=token;
    }
    const raw=JSON.stringify(value);
    assert(this.tokens.every(t=>!raw.includes(t)));
    if('me' in value){
      for(const field of ['hands','deck','token','players','decisions','tracked_counts']) assert(!(field in value));
      assert(value.autoplay.length===4 && value.autoplay.every((on,i)=>!on||value.humans[i]));
      const ended=value.phase.endsWith('_end');
      const privateLayout=value.autoplay[value.me] && !ended && value.phase!=='lobby';
      eq('autoplay_groups' in value,privateLayout);
      if(privateLayout){
        eq(grouped(value.autoplay_groups),sorted(value.hand),
          'private hand mismatch on '+[path,value.round,value.phase,value.level,value.me].join('/'));
        for(const pile of value.autoplay_groups){
          eq(Object.keys(pile).sort(),['cards','high','kind','wild_as']);
          assert(pile.cards.length>0 && pile.cards.length<=10);
        }
      }
      for(const field of ['review','advice','end_hands','end_groups']) eq(field in value,ended);
      eq('ready' in value,value.phase==='round_end');
      if(value.phase==='round_end') assert(Number.isInteger(value.next_in_ms) && value.next_in_ms>=0 && value.next_in_ms<=10000);
      else eq(value.next_in_ms,null);
      if(ended){
        if(value.phase==='match_end') assert(!value.autoplay.some(Boolean));
        eq(value.end_hands.length,4);
        eq(value.end_groups.length,4);
        for(const [i,groups] of value.end_groups.entries()){
          eq(sorted(value.end_hands[i]),grouped(groups));
          for(const g of groups) assert(g.cards.length && ['kind','high','wild_as'].every(f=>f in g));
        }
        eq(value.end_hands[value.me],value.hand);
      }
      if('hand' in value) eq(value.counts,counts(value.me,value.hand));
      if(actor!==null) eq(value.me,actor);
    }
    return value;
  }
  async views(){
    const views=await Promise.all(seats.map(i=>this.post('state',i)));
    for(const [i,v] of views.entries()){
      for(const k of ['events','seq','turn','finish','phase','reports','level','level_team','mountain','trick','autoplay','ready']) eq(v[k],views[0][k]);
      if(i!==v.turn) eq(v.options,[]);
    }
    return views;
  }
  async unchanged(previous){
    const now=await this.post('state',previous.me);
    assert(now.elapsed_ms>=previous.elapsed_ms);
    if(previous.turn_ms===null) eq(now.remaining_ms,null);
    else {
      eq(now.remaining_ms,Math.max(0,now.turn_ms-now.elapsed_ms));
      assert(now.remaining_ms<=previous.remaining_ms);
    }
    if(previous.next_in_ms!==null) assert(now.next_in_ms<=previous.next_in_ms);
    eq({...now,elapsed_ms:previous.elapsed_ms,remaining_ms:previous.remaining_ms,next_in_ms:previous.next_in_ms},previous);
  }
}

async function handLimits(table){
  const ask=(path,data)=>table.post(path,null,data);
  const hand=await ask('deal');
  assert(new Set(hand).size===27 && hand.length===27 && hand.every(c=>c>=0&&c<108));
  const suit=range(13).map(i=>4*i);
  const deck=[...suit,...suit.map(c=>c+54),107];
  for(const path of ['resolve','arrange','pick']){
    for(const cards of [[],[13,13],[108],[255],path==='arrange'?[...deck,53,52]:[...deck,53],range(108)]) await ask(path,{cards,level:7,status:400});
    for(const cards of [[-1],[256]]) await ask(path,{cards,level:7,status:422});
    for(const level of [0,1,15]) await ask(path,{cards:[0],level,status:400});
  }
  for(const invalid of [{played:[1,1]},{played:[0]},{played:[108]},{locked:[[0]]},{locked:[[]]},
    {locked:[[1],[1]]},{locked:[range(11,1)]},{locked:[[1]],played:[1]},{locked:range(28,1).map(i=>[i])}])
    await ask('arrange',{cards:[0],level:7,status:400,...invalid});
  const received=[...deck,53].sort((a,b)=>a-b);
  for(const mode of ['balanced','fewest','control']) eq(grouped((await ask('arrange',{cards:received,level:7,mode})).groups),received);
  eq(grouped((await ask('arrange',{cards:deck,level:7,locked:[[53]]})).groups),deck);
  const kept=await ask('arrange',{cards:[0,54],level:7,locked:[[1,2]],played:[7,8]});
  eq(grouped(kept.groups),[0,54]);
  for(let n=1;n<=27;n++){
    const cards=deck.slice(0,n);
    eq(grouped((await ask('arrange',{cards,level:14,mode:'balanced'})).groups),cards);
    if(n>10) eq(await ask('resolve',{cards,level:14}),[]);
  }
  for(const mode of ['fewest','control']) eq(grouped((await ask('arrange',{cards:deck,level:2,mode})).groups),deck);
  const cards=suit.slice(0,7);
  const plans=(await ask('arrange',{cards,level:9,locked:[[9,10]],compare:true})).options;
  assert(plans.length>=1 && plans.length<=3);
  eq(plans.flatMap(p=>p.modes).sort(),['balanced','control','fewest']);
  for(const p of plans){
    assert(p.turns===p.groups.length+1 && !p.unresolved);
    eq(grouped(p.groups),cards);
    for(const r of p.recoveries) assert(r.lead.kind===r.reply.kind && r.covered>0 && r.covered<=r.possible);
  }
  const pin=(await ask('arrange',{cards:[50],level:9,locked:[[9,14]],compare:true})).options[0];
  assert(pin.unresolved===1 && pin.turns===1 && !pin.exact);
  // Four tens remain outside. Neither opponent can hold them all after
  // revealing one big joker each. They cannot pair those jokers either.
  const live=[48,49,16,53,107,32,33,34,35,20,21,22,23,8];
  const snapshot={level:2,cards:[16],locked:[[48,49]],compare:true,
    seat:0,counts:[3,4,3,4],played:range(108).filter(c=>!live.includes(c))};
  const known={...snapshot,jokers:[1,3]};
  eq((await ask('arrange',snapshot)).options[0].secure,[]);
  eq(grouped((await ask('arrange',known)).options[0].secure),[48,49]);
  eq((await ask('remaining',known)).secure,1);
  for(const path of ['arrange','remaining']){
    for(const invalid of [{jokers:[1,4]},{exchanges:[['tribute',0,1,53]]},
      {counts:[2,4,4,4]},{counts:[3,4,4,4]}]){
      await ask(path,{...known,...invalid,status:400});
    }
  }
  const pair={level:7,kind:'pair',high:3};
  const follow=await ask('pick',{cards:[4,5,12,13,14,50],...pair});
  assert(follow.length && follow.every(p=>p.kind==='pair' && p.high===5));
  eq(await ask('pick',{cards:[4,5],...pair}),[]);
  await ask('remaining',{seat:6,cards:[3],level:9,status:400});
  await ask('remaining',{seat:0,cards:[3],level:9,counts:[1,1,1,1],status:400});
  await ask('remaining',{seat:2,cards:[0],played:[0],level:9,status:400});
  const last=await ask('remaining',{seat:1,cards:[],level:9,counts:[27,0,27,27],played:range(27)});
  assert(last.turns===0 && last.weak===0);
  const pinned={level:2,cards:[50],locked:[[4,8,12,16,2]],compare:true};
  const alternate={level:2,cards:[50],locked:pinned.locked,seat:0,played:range(21,20),counts:[6,27,27,27]};
  for(const kind of ['straight','flush']){
    const declarations=[[kind,6]];
    eq((await ask('arrange',{...pinned,declarations})).options[0].flushes,Number(kind==='flush'));
    const r=await ask('remaining',{...alternate,declarations});
    assert(r.groups[0].kind===kind && r.groups[0].high===6);
    eq(sorted(r.groups[0].cards),sorted(pinned.locked[0]));
    eq(r.groups[1].cards,[50]);
    assert(r.turns===2 && r.bombs===Number(kind==='flush') && !r.exact);
  }
  await ask('remaining',{...alternate,declarations:[['bomb',6]],status:400});
  for(const declarations of [[['bomb',6]],[null,null]]) await ask('arrange',{...pinned,declarations,status:400});
  const residue={level:2,cards:[0],seat:2,counts:[27,27,1,27],played:range(26,1)};
  for(const invalid of [['play',1,0,27],['tribute',5,0,27],['return',3,0,108]])
    await ask('remaining',{...residue,exchanges:[invalid],status:400});
  eq((await ask('remaining',{...residue,exchanges:[['tribute',1,0,53],['return',0,1,30]]})).turns,1);
  for(const [cards,level,kind] of [[[13,67],7,'pair'],[[4,5,6,7,58,59,60,61,2,56],2,'bomb']]){
    const result=await ask('resolve',{cards,level});
    assert(result.length===1 && result[0].kind===kind);
    eq(sorted(result[0].cards),sorted(cards));
  }
  const ways=await ask('resolve',{cards:[12,17,20,27,22],level:7});
  eq(new Set(ways.filter(p=>p.kind==='straight').map(p=>p.high)),new Set([8,9]));
}
async function hostChange(t){
  await t.post('create',null,{level:2,name:'Host'});
  for(const offset of [0,4,5]) await t.post('join',null,{offset,status:400});
  for(const seat of [1,2,3]) eq((await t.post('join',null,{seat})).me,seat);
  const token=t.tokens[0];
  await t.post('leave',0);
  eq((await t.post('state',1)).owner,1);
  eq((await t.post('join')).me,0);
  await t.post('state',null,{token,status:400});
  await t.post('leave',0);
  eq((await t.post('join',null,{offset:3})).me,0);
  for(const seat of [2,3]) await t.post('leave',seat);
  eq((await t.post('join',null,{offset:2})).me,3);
  await t.post('join',null,{offset:2,status:400});
  eq((await t.post('join',null,{offset:1})).me,2);
  const lobby=await t.post('state',1);
  assert(lobby.owner===1 && lobby.humans.every(Boolean));
  await t.post('start',0,{seq:lobby.seq,status:400});
  eq((await t.post('start',1,{seq:lobby.seq})).phase,'play');
  for(const seat of [0,2,3,1]) await t.post('leave',seat);
}

function checkReview(step,choices,view,expected){
  const {index,held,played,reports}=expected;
  assert(step.seat===view.me && step.index===index);
  eq(step.hand,held);
  eq(step.played,played);
  eq(step.reports,reports);
  eq(step.counts,counts(view.me,held));
  assert(!('tracked_counts' in step));
  const e=view.events[index];
  eq(e.seat,view.me);
  eq(e.play,step.actual);
  assert(choices.length && step.trick>=0 && step.trick<=index);
  eq(step.assessment.play,step.actual);
  for(const {plan,groups,play,exact} of [step.assessment,...choices]){
    eq(groups.length,plan.turns);
    eq(grouped(groups),sorted(held.filter(c=>!play?.cards.includes(c))));
    eq(groups.filter(g=>['bomb','flush','kings'].includes(g.kind)).length,plan.bombs);
    eq(typeof exact,'boolean');
    assert(['block','run','develop','support'].includes(plan.role));
    assert(0<=plan.weak && plan.weak<=plan.turns && plan.turns<=held.length);
    assert(0<=plan.secure && plan.secure<=plan.controls && plan.controls<=plan.turns);
    eq(plan.turns===0,play?.cards.length===held.length);
  }
  for(const choice of choices){
    assert(choice.reason);
    if(choice.play){
      const cards=choice.play.cards;
      assert(cards.length && cards.length===new Set(cards).size && cards.every(c=>held.includes(c)));
    }else assert(step.top);
  }
}
async function friends(t){
  const host=await t.post('create',null,{level:7,solo:false,pace:120,name:'Host'});
  assert(host.phase==='lobby' && host.me===0 && host.owner===0);
  await t.post('join',null,{seat:0,status:400});
  eq((await t.post('join',null,{name:'Partner'})).me,2);
  const token=t.tokens[2];
  await t.post('leave',2);
  await t.post('state',null,{token,status:400});
  for(const seat of [1,2,3]) eq((await t.post('join',null,{seat,name:'Player'+seat})).me,seat);
  await t.post('join',null,{status:400});
  await t.post('state',null,{token,status:400});
  await t.post('state',0,{status:400,origin:'http://other.invalid'});
  const lobby=await t.post('state',0);
  await t.post('start',0,{seq:host.seq,status:409});
  await t.post('start',3,{seq:lobby.seq,status:400});
  let state=await t.post('start',0,{seq:lobby.seq});
  eq(state.humans,seats.map(()=>true));
  await t.post('join',null,{status:400});
  const hands=(await t.views()).map(view=>view.hand);
  assert(hands.every(h=>h.length===27));
  eq(sorted(hands.flat()),range(108));
  const {turn:first,seq:start}=state,other=(first+1)%4;
  const own=hands[first][0],foreign=hands[other][0];
  for(const path of ['review','next']) await t.post(path,first,{seq:start,status:400});
  await t.post('hint',other,{seq:start,status:400});
  const suggestions=await t.post('hint',first,{seq:start});
  assert(suggestions.length);
  for(const item of suggestions){
    eq(Object.keys(item),['play']);
    assert(item.play.cards.every(c=>hands[first].includes(c)));
  }
  await t.post('act',other,{action:'play',cards:[foreign],seq:start,status:400});
  await t.post('act',first,{action:'pass',seq:start,status:400});
  for(const cards of [[],[own,own],[foreign],[108],hands[first].slice(0,11),[-1]])
    await t.post('act',first,{action:'play',cards,seq:start,status:cards[0]===-1?422:400});
  await t.unchanged(state);
  const expected=seats.map(()=>[]),played=[],reports=seats.map(()=>null);
  eq(state.reports,reports);
  let trick;
  for(let n=0;n<200 && state.phase!=='round_end';n++){
    const {turn:actor,seq}=state,index=state.events.length;
    expected[actor].push({index,held:[...hands[actor]],played:[...played],reports:[...reports]});
    const cards=state.top?[]:[hands[actor].pop()];
    if(cards.length){trick=index;played.push(...cards);}
    const move={seq,action:cards.length?'play':'pass',cards};
    state=await t.post('act',actor,move);
    eq(state.seq,seq+1);
    eq(state.trick,trick);
    eq(state.hand,hands[actor]);
    const e=state.events[index],left=hands[actor].length;
    if(cards.length && left>=1 && left<=10){
      reports[actor]=left;
      eq(e.report,left);
    }else{
      if(!left) reports[actor]=null;
      assert(!('report' in e));
    }
    eq(state.reports,reports);
    if(cards.length && [11,10,9,1,0].includes(left)){
      for(const [seat,v] of (await t.views()).entries()){
        eq(v.reports,reports);
        eq(v.hand,hands[seat]);
      }
    }
    if(seq===start){
      await t.post('act',actor,{...move,status:409});
      await t.post('act',other,{seq,action:'pass',status:409});
    }
    if(!left && state.phase==='play'){
      // A player who went out can still change their own seat's setting.
      const on=await t.post('autoplay',actor,{seq:state.seq,round:1,enabled:true});
      assert(on.autoplay[actor] && on.turn===state.turn && on.finish.includes(actor));
      state=await t.post('autoplay',actor,{seq:on.seq,round:1,enabled:false});
      assert(!state.autoplay[actor] && state.turn===on.turn);
      eq(state.events,on.events);
    }
  }
  eq(state.phase,'round_end');
  eq(state.finish,[first,(first+2)%4]);
  assert(state.levels[first%2]===10 && state.winner===first%2);
  eq(state.events.filter(e=>e.action==='wind').length,1);
  eq(state.events.filter(e=>'report' in e).map(e=>[e.seat,e.report]),
    state.finish.flatMap(seat=>range(10).map(i=>[seat,10-i])));
  for(const [seat,v] of (await t.views()).entries()){
    eq(v.end_hands,hands);
    eq(v.ready,seats.map(()=>false));
    assert(v.review.length && v.review.length===v.advice.length && v.review.length===expected[seat].length);
    eq(await t.post('review',seat,{seq:v.seq}),v.advice);
    v.review.forEach((s,i)=>checkReview(s,v.advice[i],v,expected[seat][i]));
  }
  const {seq}=state;
  await t.post('next',0,{seq,status:400});
  for(const [s,round] of [[seq-1,1],[seq+1,1],[seq,2]]) await t.post('next',0,{seq:s,round,status:409});
  const ready=await t.post('next',0,{seq,round:1});
  eq(ready.seq,seq+1);
  eq(ready.ready,[true,false,false,false]);
  const repeated=await t.post('next',0,{seq,round:1});
  assert(repeated.next_in_ms<=ready.next_in_ms);
  eq({...repeated,next_in_ms:ready.next_in_ms},ready);
  for(const v of await t.views()){
    eq(v.ready,ready.ready);
    eq(v.end_hands,hands);
    eq(v.end_groups,ready.end_groups);
    eq(v.end_groups,state.end_groups);
    assert(v.turn_ms===null && v.remaining_ms===null);
  }
  const responses=(await Promise.all([1,2,3].map(seat=>t.post('next',seat,{seq,round:1})))).sort((a,b)=>a.seq-b.seq);
  eq(responses.map(r=>r.seq),[seq+2,seq+3,seq+4]);
  eq(responses.slice(0,2).map(r=>r.ready.filter(Boolean).length),[2,3]);
  for(const r of responses.slice(0,2)) eq(r.end_groups,state.end_groups);
  state=responses.at(-1);
  for(const revision of [seq,state.seq]) await t.post('next',1,{seq:revision,round:1,status:409});
  await t.unchanged(state);
  assert(state.round===2 && state.level===10 && state.trick===0);
  eq(state.reports,seats.map(()=>null));
  await t.post('review',first,{seq:state.seq,status:400});
  while(['tribute','return'].includes(state.phase)){
    const {turn,events,phase}=state, before=(await t.views())[turn];
    state=await t.post('act',turn,{seq:state.seq,action:phase,cards:[before.options[0]]});
    eq(state.reports,seats.map(()=>null));
    if(state.phase===phase){
      eq(state.events,events);
      eq(state.hand,before.hand);
    }else eq(state.events.slice(events.length).map(e=>e.action),[phase,phase]);
  }
  const next=(await t.views()).map(v=>v.hand);
  assert(state.phase==='play' && next.every(h=>h.length===27));
  eq(sorted(next.flat()),range(108));
  const leaver=state.turn, active=seats.filter(i=>i!==leaver);
  await t.post('leave',leaver);
  await t.post('state',leaver,{status:400});
  const until=performance.now()+6000;
  let current;
  do {
    current=await t.post('state',active[0]);
    if(current.turn!==leaver) break;
    await sleep(40);
  }while(performance.now()<until);
  assert(!current.humans[leaver] && active.includes(current.owner));
  assert(current.turn!==leaver && current.events.at(-1).seat===leaver);
  for(const seat of active) await t.post('leave',seat);
  await t.post('state',active.at(-1),{status:400});
}

async function solo(t){
  const state=await t.post('create',null,{solo:true,level:2});
  assert(state.me===0 && state.turn===0 && state.solo);
  await t.post('join',null,{status:400});
  await t.post('review',0,{seq:state.seq,status:400});
  const [hint]=await t.post('hint',0,{seq:state.seq});
  eq(Object.keys(hint),['play']);
  const {play}=hint;
  assert(play.cards.every(c=>state.hand.includes(c)));
  await t.unchanged(state);
  const result=await t.post('act',0,{seq:state.seq,action:'play',...play});
  eq(result.top.kind,play.kind);
  eq(sorted(result.top.cards),sorted(play.cards));
  await t.post('leave',0);
}

async function autoplay(t){
  const {seq}=await t.post('create',null,{solo:true,level:7,seconds:10,pace:2400});
  const auto=(args,seat=0)=>t.post('autoplay',seat,args);
  await auto({seq,enabled:true,status:409});
  await auto({seq,round:2,enabled:true,status:409});
  await auto({seq,round:1,status:400});
  await sleep(50);
  const frozen=await t.post('pause',0,{seq,paused:true});
  const on=await auto({seq,round:1,enabled:true});
  eq(on.autoplay,[true,false,false,false]);
  assert(on.paused && on.remaining_ms===2400 && on.turn_ms===2400);
  eq(await auto({seq,round:1,enabled:true}),on);
  const off=await auto({seq:on.seq,round:1,enabled:false});
  assert(off.paused && !off.autoplay.some(Boolean) && off.remaining_ms===frozen.remaining_ms);
  await auto({seq,round:1,enabled:true,status:409});
  const active=await t.post('pause',0,{seq:off.seq,paused:false});
  const resumed=await auto({seq:active.seq,round:1,enabled:true});
  await t.post('act',0,{seq:resumed.seq,action:'play',cards:resumed.hand.slice(0,1),status:400});
  await t.post('hint',0,{seq:resumed.seq,status:400});
  await t.post('leave',0);

  let lobby=await t.post('create',null,{level:2,seconds:0,pace:120});
  assert(!lobby.autoplay.some(Boolean));
  await auto({seq:lobby.seq,round:1,enabled:true,status:400});
  for(const seat of [1,2,3]) lobby=await t.post('join',null,{seat});
  const start=await t.post('start',0,{seq:lobby.seq}),order=[1,2,3,0].map(n=>(start.turn+n)%4);
  let state;
  for(const [i,seat] of order.entries()){
    state=await auto({seq:start.seq,round:1,enabled:true,seat:start.turn},seat);
    eq(state.autoplay,seats.map(s=>order.slice(0,i+1).includes(s)));
  }
  const deadline=performance.now()+90000;
  while(state.phase!=='round_end'){
    assert(performance.now()<deadline);
    await sleep(250);
    state=await t.post('state',(state.me+1)%4);
  }
  for(const e of state.events){
    assert(!e.timeout);
    eq(!!e.autoplay,['play','pass'].includes(e.action));
  }
  const finalViews=await t.views();
  for(const v of finalViews){
    assert(v.review.every(s=>s.autoplay && !s.timeout));
    assert(v.autoplay.every(Boolean) && !v.ready.some(Boolean));
  }
  // An in-flight control request cannot change the next deal's settings.
  await auto({seq:state.seq-1,round:1,enabled:false,status:409},3);
  const reclaimed=await auto({seq:state.seq,round:1,enabled:false},3);
  eq(reclaimed.autoplay,[true,true,true,false]);
  eq(reclaimed.review,finalViews[3].review);
  const delegated=await auto({seq:reclaimed.seq,round:1,enabled:true},3);
  assert(delegated.autoplay.every(Boolean) && !delegated.ready.some(Boolean));
  await t.post('next',0,{seq:state.seq,round:1});
  await t.post('leave',0);
  let waiting=await t.post('state',1);
  assert(waiting.owner===1 && !waiting.ready.some(Boolean));
  eq(waiting.autoplay,[false,true,true,true]);
  for(const seat of [2,3]) waiting=await t.post('next',seat,{seq:state.seq,round:1});
  eq(waiting.ready,[false,false,true,true]);
  waiting=await auto({seq:waiting.seq,round:1,enabled:false},3);
  eq(waiting.ready,[false,false,true,true]);
  await t.post('leave',1);
  const next=await t.post('state',2);
  assert(next.owner===2 && next.round===2 && !next.paused);
  eq(next.autoplay,[false,false,true,false]);
  await auto({seq:next.seq,round:1,enabled:false,status:409},2);
  await auto({seq:state.seq,round:2,enabled:false,status:409},2);
  eq((await auto({seq:next.seq,round:2,enabled:true},2)).autoplay,next.autoplay);
  await t.post('leave',2);
  const remaining=await t.post('state',3);
  assert(remaining.owner===3 && !remaining.autoplay.some(Boolean));
  await t.post('leave',3);
}

// Hold the first turn open while two real seat tokens stop sending heartbeats.
// Both seats are taken over after a minute, only one requested it explicitly.
async function offline(t){
  let lobby=await t.post('create',null,{level:2,seconds:0,pace:150});
  for(const seat of [1,2,3]) lobby=await t.post('join',null,{seat});
  const start=await t.post('start',0,{seq:lobby.seq});
  const actor=start.turn, voluntary=(actor+1)%4, absent=(actor+2)%4, observer=(actor+3)%4;
  await t.post('autoplay',voluntary,{seq:start.seq,round:1,enabled:true});
  const deadline=performance.now()+85000;
  let state, observedGrace=false;
  do {
    await sleep(1000);
    await t.post('state',observer);
    state=await t.post('state',actor);
    assert(performance.now()<deadline,'offline takeover did not start');
    if(!state.online[absent] && !state.away[absent]){
      observedGrace=true;
      assert(!state.autoplay[absent] && state.autoplay[voluntary]);
    }
  }while(!state.away[absent] || !state.away[voluntary]);
  assert(observedGrace && state.turn===actor && state.events.length===0);
  assert(state.autoplay[absent] && state.autoplay[voluntary]);
  await t.post('act',actor,{seq:state.seq,action:'play',cards:[state.hand[0]]});
  do {
    await sleep(100);
    state=await t.post('state',actor);
    assert(performance.now()<deadline,'automatic seats did not play');
  }while(state.events.length<3);
  for(const [i,seat] of [voluntary,absent].entries()){
    const move=state.events[i+1];
    assert(move.seat===seat && move.autoplay && !move.timeout);
  }
  for(const seat of [absent,voluntary]){
    const rejoined=await t.post('state',seat);
    assert(rejoined.online[seat] && !rejoined.away[seat]);
    eq(rejoined.autoplay[seat],seat===voluntary);
  }
  for(const seat of seats) await t.post('leave',seat);
  console.log('PASS offline grace, temporary takeover and explicit delegation after reconnect');
}

async function clocks(t){
  for(const seconds of [1,4,181]) await t.post('create',null,{level:2,seconds,status:400});
  const live=await t.post('create',null,{level:2,solo:true});
  assert(live.seconds===0 && live.turn_ms===null && !live.paused && live.remaining_ms===null);
  await t.post('clock',0,{seq:live.seq,status:400});
  await t.post('clock',0,{seq:live.seq,seconds:2,status:400});
  const active=await t.post('clock',0,{seq:live.seq,seconds:10});
  assert(active.turn_ms===10000 && active.remaining_ms>0 && active.remaining_ms<=10000);
  await sleep(60);
  const speed=await t.post('pace',0,{seq:active.seq,pace:2400});
  assert(speed.remaining_ms<active.remaining_ms);
  await t.post('pause',0,{seq:active.seq,paused:true,status:409});
  const frozen=await t.post('pause',0,{seq:speed.seq,paused:true});
  assert(frozen.paused && frozen.remaining_ms<=speed.remaining_ms);
  await sleep(70);
  eq(await t.post('state',0),frozen);
  const move={action:'play',cards:frozen.hand.slice(0,1)};
  await t.post('act',0,{seq:frozen.seq,...move,status:400});
  await t.post('hint',0,{seq:frozen.seq,status:400});
  const longer=await t.post('clock',0,{seq:frozen.seq,seconds:20});
  assert(longer.paused && longer.remaining_ms===frozen.remaining_ms+10000);
  const resumed=await t.post('pause',0,{seq:longer.seq,paused:false});
  assert(!resumed.paused && resumed.remaining_ms<=longer.remaining_ms);
  const bot=await t.post('act',0,{seq:resumed.seq,...move});
  assert(bot.turn_ms===2400 && bot.pace===2400 && !bot.humans[bot.turn]);
  const stopped=await t.post('pause',0,{seq:bot.seq,paused:true});
  const faster=await t.post('pace',0,{seq:stopped.seq,pace:150});
  assert(faster.turn_ms===2400 && faster.remaining_ms===stopped.remaining_ms);
  await sleep(50);
  eq(await t.post('state',0),faster);
  await t.post('leave',0);
  let lobby=await t.post('create',null,{level:5,solo:false});
  assert(lobby.seconds===30 && lobby.turn_ms===null);
  lobby=await t.post('join',null,{seat:1});
  await t.post('clock',1,{seq:lobby.seq,seconds:5,status:400});
  lobby=await t.post('clock',0,{seq:lobby.seq,seconds:5});
  for(const seat of [2,3]) lobby=await t.post('join',null,{seat});
  const first=await t.post('start',0,{seq:lobby.seq});
  assert(first.turn_ms===5000 && !first.paused);
  await t.post('pause',0,{seq:first.seq,paused:true,status:400});
  await t.post('clock',0,{seq:first.seq,seconds:180,status:400});
  await sleep(5150);
  const actor=first.turn,current=await t.post('state',actor);
  assert(current.seq===first.seq+1 && current.turn===(actor+1)%4 && current.events.length===1);
  const e=current.events[0];
  assert(e.timeout && e.seat===actor && e.action==='play');
  eq(e.play,current.top);
  await t.post('act',actor,{seq:first.seq,action:'play',cards:current.hand.slice(0,1),status:409});
  await t.unchanged(current);
  for(const seat of seats) await t.post('leave',seat);
}
async function sessions(url){
  for(const check of [handLimits,hostChange,friends,solo,autoplay,clocks,aceAttempts]){
    await check(new Table(url));
    console.log('PASS',check.name);
  }
  await match(new Table(url),true);
  if(process.argv.includes('--solo-match')) await match(new Table(url),false);
}
await withServer(process.argv[2],{},url=>Promise.all([sessions(url),offline(new Table(url))]));
