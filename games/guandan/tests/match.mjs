import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';

const eq=assert.deepEqual;
const seats=[0,1,2,3];
const deck=Array.from({length:108},(_,i)=>i);
async function playDeal(table,state,friends){
  const plans=[],deadline=performance.now()+120000;
  while(!state.phase.endsWith('_end')){
    const {turn:seat,seq,phase}=state;
    assert(performance.now()<deadline,[state.round,phase,seat].join(' '));
    if(!state.humans[seat]){
      await sleep(state.remaining_ms+2);
      state=await table.post('state',0);
      continue;
    }
    if(state.me!==seat){
      state=await table.post('state',seat);
      eq(state.seq,seq);
    }
    let move;
    if(['tribute','return'].includes(phase)){
      assert(state.options.length && state.options.every(c=>state.hand.includes(c)));
      move={action:phase,cards:[state.options[0]]};
    }else{
      assert(phase==='play' && !state.options.length);
      let play;
      if(!friends) play=(await table.post('hint',seat,{seq}))[0].play;
      else if(!state.top){
        plans[seat] ??= (await table.post('arrange',null,{level:state.level,cards:state.hand})).groups;
        play=plans[seat].pop();
      }
      if(play){
        assert(play.cards.every(c=>state.hand.includes(c)));
        move={action:'play',...play};
      }else{
        assert(state.top);
        move={action:'pass'};
      }
    }
    state=await table.post('act',seat,{seq,...move});
    eq(state.seq,seq+1);
  }
  return state;
}
function opening(events,previous){
  const first=events.findIndex(e=>e.action==='play'),lead=events[first].seat;
  if(!previous.length) return eq(first,0);
  const payers=previous.length===2 ? previous.map(s=>(s+1)%4) : [previous.at(-1)];
  if(events[0].action==='resist'){
    assert(first===1 && payers.includes(events[0].seat));
    assert(lead===events[0].to && lead===previous[0]);
    return;
  }
  const n=payers.length,gifts=events.slice(0,n),returns=events.slice(n,first);
  eq(events.slice(0,first).map(e=>e.action),[...Array(n).fill('tribute'),...Array(n).fill('return')]);
  eq(new Set(gifts.map(e=>e.seat)),new Set(payers));
  eq(new Set(gifts.map(e=>e.to)),new Set(previous.slice(0,n)));
  eq(gifts.map(e=>[e.seat,e.to]).sort(),returns.map(e=>[e.to,e.seat]).sort());
  assert(events.slice(0,first).every(e=>e.play.kind==='single'));
  const strongest=gifts.reduce((a,b)=>a.play.high>=b.play.high?a:b);
  assert(strongest.to===previous[0] && strongest.seat===lead);
}

async function checkDeal(table,state,previous,levels,views){
  const {events,end_hands:hands,end_groups:groups,level}=state;
  opening(events,previous);
  const left=seats.map(()=>27),reports=seats.map(()=>null),finish=[],played=new Set();
  for(const e of events){
    assert(!e.timeout);
    let announcement;
    const seat=e.seat;
    if(e.action==='play'){
      assert(e.play.cards.length);
      for(const card of e.play.cards){
        assert(!played.has(card));
        played.add(card);
      }
      left[seat]-=e.play.cards.length;
      assert(left[seat]>=0);
      if(!left[seat]){
        finish.push(seat);
        reports[seat]=null;
      }else if(left[seat]<=10) announcement=reports[seat]=left[seat];
    }
    eq(e.report,announcement);
  }
  eq(state.reports,reports);
  for(const view of views){
    eq(view.end_hands,hands);
    eq(view.hand,hands[view.me]);
    eq(view.end_groups,groups);
  }
  for(const [i,cards] of hands.entries()){
    if(!cards.length) {eq(groups[i],[]); continue;}
    const plan=await table.post('arrange',null,{cards,played:[...played],level,mode:'balanced'});
    eq(groups[i],plan.groups);
    for(const group of groups[i]){
      const options=await table.post('resolve',null,{cards:group.cards,level});
      assert(options.some(option=>isDeepStrictEqual(option,group)));
    }
  }
  eq(hands.map(h=>h.length),left);
  eq([...played,...hands.flat()].sort((a,b)=>a-b),deck);
  if(finish.length===3) finish.push(left.indexOf(Math.max(...left)));
  eq(state.finish,finish);
  const team=finish[0]%2;
  eq(state.winner,team);
  assert(finish.length===2 ? finish[1]%2===team : finish.length===4 && finish[1]%2!==team);
  const gain=finish.length===2?3:finish[2]%2===team?2:1;
  eq(state.phase,level===14 && levels[team]===14 && gain>=2?'match_end':'round_end');
  levels[team]=Math.min(14,levels[team]+gain);
  eq(state.levels,levels);
}

function checkReview({events,me,review,advice,end_hands,level}){
  const indices=events.flatMap((e,i)=>e.seat===me && ['pass','play'].includes(e.action)?[i]:[]);
  eq(review.map(s=>s.index),indices);
  eq(advice.length,indices.length);
  const hands=end_hands.map(h=>new Set(h)),steps=new Map(review.map(s=>[s.index,s]));
  for(let i=events.length-1;i>=0;i--){
    const e=events[i];
    if(['play','tribute','return'].includes(e.action)){
      for(const card of e.play.cards){
        if(e.action!=='play') assert(hands[e.to].delete(card));
        assert(hands.every(h=>!h.has(card)));
        hands[e.seat].add(card);
      }
    }
    if(steps.has(i)) eq(hands[me],new Set(steps.get(i).hand));
  }
  assert(hands.every(h=>h.size===27));
  eq(new Set(hands.flatMap(h=>[...h])),new Set(deck));
  for(const [i,s] of review.entries()){
    assert(s.seat===me && s.level===level);
    eq(s.actual,events[s.index].play);
    eq(s.actual,s.assessment.play);
    assert(advice[i][0].reason);
  }
}

export async function match(table,friends){
  let state=await table.post('create',null,{level:2,solo:!friends,pace:120,seconds:0});
  if(friends){
    for(const seat of [1,2,3]) state=await table.post('join',null,{seat});
    state=await table.post('start',0,{seq:state.seq});
  }
  let previous=[];
  const levels=[2,2],counts={};
  for(let round=1;round<=50;round++){
    eq(state.round,round);
    eq(state.level,previous.length?levels[previous[0]%2]:2);
    eq(state.levels,levels);
    assert(state.hand.length===27 && !state.finish.length);
    eq(state.reports,seats.map(()=>null));
    eq(state.humans,[true,friends,friends,friends]);
    const end=await playDeal(table,state,friends);
    const views=friends?await table.views():[end];
    await checkDeal(table,end,previous,levels,views);
    for(const e of end.events) counts[e.action]=(counts[e.action]||0)+1;
    views.forEach(checkReview);
    previous=end.finish;
    if(friends) eq(previous.length,2);
    if(end.phase==='match_end'){
      await table.post('next',0,{seq:end.seq,round,status:400});
      eq(counts.tribute,counts.return);
      console.log('PASS',friends?'friends':'solo','2 through ace',counts);
      return;
    }
    if(friends){
      for(const [i,seat] of [3,0,1,2].entries()){
        state=await table.post('next',seat,{seq:end.seq,round});
        if(i<3){
          eq(state.ready.filter(Boolean).length,i+1);
          eq(state.end_hands,end.end_hands);
        }
      }
    }else state=await table.post('next',0,{seq:end.seq});
  }
  assert.fail('Neither team passed ace in 50 deals');
}
