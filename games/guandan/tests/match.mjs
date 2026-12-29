import assert from 'node:assert/strict';
import {isDeepStrictEqual} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';

const eq=assert.deepEqual;
const seats=[0,1,2,3];
const deck=Array.from({length:108},(_,i)=>i);
async function playDeal(table,state,friends,leadTeam){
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
      if(friends){
        const round=state.round;
        const on=await table.post('autoplay',seat,{seq,round,enabled:true});
        assert(on.autoplay[seat] && on.phase===phase && on.turn===seat);
        const off=await table.post('autoplay',seat,{seq:on.seq,round,enabled:false});
        assert(!off.autoplay[seat] && off.phase===phase && off.turn===seat);
        eq(off.hand,state.hand);
        eq(off.options,state.options);
        eq(off.events,state.events);
        state=off;
      }
      assert(state.options.length && state.options.every(c=>state.hand.includes(c)));
      move={action:phase,cards:[state.options[0]]};
    }else{
      assert(phase==='play' && !state.options.length);
      let play;
      if(!friends) play=(await table.post('hint',seat,{seq}))[0].play;
      // In the scripted ace match, redirect the lead with a legal single.
      // At ace the printed ranks are already in increasing order.
      else if(leadTeam && !state.top && seat%2!==leadTeam(state)){
        const lowest=state.hand.reduce((a,b)=>a%54<b%54?a:b);
        play={cards:[lowest]};
      }else if(leadTeam && state.top && state.leader%2!==leadTeam(state) &&
               seat%2===leadTeam(state) && !state.finish.includes(state.leader)){
        const rank=id=>id%54<52?Math.floor(id%54/4):id%54;
        const higher=state.hand.find(c=>rank(c)>rank(state.top.cards[0]));
        if(higher!==undefined) play={cards:[higher]};
      }else if(!state.top){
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
    const revision=state.seq;
    state=await table.post('act',seat,{seq:revision,...move});
    eq(state.seq,revision+1);
  }
  return state;
}
function opening(events,previous){
  const first=events.findIndex(e=>e.action==='play'),lead=events[first].seat;
  if(!previous.length) return eq(first,0);
  const payers=previous.length===2 ? previous.map(s=>(s+1)%4) : [previous.at(-1)];
  if(events[0].action==='resist'){
    assert(first===1 && payers.includes(events[0].seat));
    eq(events[0].jokers.length,2);
    for(const [i,id] of [53,107].entries()){
      const seat=events[0].jokers[i];
      assert(payers.includes(seat));
      const action=events.find(e=>e.action==='play' && e.play.cards.includes(id));
      if(action) eq(action.seat,seat);
    }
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

export function checkOpeningLevel(state,previous,opening){
  const team=previous?.winner ?? null;
  const levels=previous?.levels ?? [opening,opening];
  const level=team===null?opening:levels[team];
  const mountain=levels.map((rank,i)=>{
    if(rank!==14) return 0;
    return (previous?.mountain[i] ?? 0)+Number(team===null || team===i);
  });
  eq(state.level_team,team);
  eq(state.level,level);
  eq(state.levels,levels);
  eq(state.mountain,mountain);
}

export function checkSettlement(start,end){
  const {finish,winner}=end;
  const gain=finish.length===2?3:finish[2]%2===winner?2:1;
  const eligible=start.level===14 && (start.level_team===null || start.level_team===winner);
  const success=eligible && gain>=2;
  const levels=[...start.levels];
  levels[winner]=Math.min(14,levels[winner]+gain);
  if(!success && start.level_team!==null && start.mountain[start.level_team]===3)
    levels[start.level_team]=2;
  eq(end.level,start.level);
  eq(end.level_team,start.level_team);
  eq(end.mountain,start.mountain);
  eq(end.phase,success?'match_end':'round_end');
  eq(end.levels,levels);
  return success;
}

async function checkDeal(table,state,previous,start,views){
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
  checkSettlement(start,state);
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
  let state=await table.post('create',null,{level:2,solo:!friends,pace:friends?2400:120,seconds:0});
  if(friends){
    for(const seat of [1,2,3]) state=await table.post('join',null,{seat});
    state=await table.post('start',0,{seq:state.seq});
  }
  let previous=null;
  const counts={};
  for(let round=1;round<=50;round++){
    eq(state.round,round);
    checkOpeningLevel(state,previous,2);
    assert(state.hand.length===27 && !state.finish.length);
    eq(state.reports,seats.map(()=>null));
    eq(state.humans,[true,friends,friends,friends]);
    const end=await playDeal(table,state,friends);
    const views=friends?await table.views():[end];
    await checkDeal(table,end,previous?.finish ?? [],state,views);
    for(const e of end.events) counts[e.action]=(counts[e.action]||0)+1;
    views.forEach(checkReview);
    previous=end;
    if(friends) eq(end.finish.length,2);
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

// Force a last-place partner, two counter-sweeps, a third failure and a win.
// Each result comes from the real four seats, exchange rules and deck.
export async function aceAttempts(table){
  let state=await table.post('create',null,{level:14,seconds:0,pace:2400});
  for(const seat of [1,2,3]) state=await table.post('join',null,{seat});
  state=await table.post('start',0,{seq:state.seq});
  const a=state.turn%2,b=1-a;
  let previous=null;
  for(const [i,winner] of [a,b,a,b,b].entries()){
    checkOpeningLevel(state,previous,14);
    const end=await playDeal(table,state,true,s=>i===0 && s.finish.length?b:winner);
    eq(end.winner,winner);
    eq(end.finish.length,i===0?4:2);
    eq(checkSettlement(state,end),i===4);
    if(i===3) {
      eq(end.levels[a],2);
      eq(end.mountain[a],3);
    }
    if(i===4) {
      eq(end.mountain[a],0);
      eq(end.mountain[b],3);
      break;
    }
    previous=end;
    for(const seat of seats) state=await table.post('next',seat,{round:end.round,seq:end.seq});
  }
  for(const seat of seats) await table.post('leave',seat);
}
