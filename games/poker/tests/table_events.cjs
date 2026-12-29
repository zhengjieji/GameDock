'use strict';
// Validate the event stream as observed by every seat, including replay privacy.
const assert = require('node:assert/strict');
const {setTimeout:sleep} = require('node:timers/promises');
const {run} = require('./service.cjs');
const {rank5} = require('./solver-acceptance.cjs');

function showdown(pool) {
  assert.equal(new Set(pool).size,7);
  let best=0;
  for(let i=0;i<6;i++) for(let j=i+1;j<7;j++) {
    best=Math.max(best,rank5(pool.filter((_,k)=>k!==i && k!==j)));
  }
  return Array.from({length:6},(_,k)=>Math.floor(best/15**(5-k))%15);
}
const sum=events=>events.reduce((n,e)=>n+e.amount,0);

run(async({api,host,send,state})=>{
  async function deal([buy_in,...stacks],stakes={}) {
    const first=await api('create',{name:'Dealer',bots:0,capacity:stacks.length+1,
      sb:2,bb:5,min_buy_in:5,max_buy_in:500,buy_in,...stakes});
    const seats=[first];
    for(const stack of stacks) seats.push(await api('join',{
      room:first.room,name:'Player '+seats.length,buy_in:stack,
    }));
    return [seats,await send(first,'start')];
  }
  async function replay(seats) {
    const views=await Promise.all(seats.map(state));
    const {hand}=views[0];
    assert.equal(hand.street,'finished');
    for(const e of hand.events) {
      const fields=['kind','seat','street','amount','to','all_in'];
      if(['payout','rake'].includes(e.kind)) fields.push('pot_index');
      assert.deepEqual(Object.keys(e).sort(),fields.sort());
      assert.ok(['preflop','flop','turn','river'].includes(e.street));
      assert.equal(typeof e.all_in,'boolean');
      assert.ok(e.amount>=0 && e.to>=0);
    }
    for(const view of views) {
      const {replay}=view;
      assert.deepEqual(view.hand.events,hand.events);
      assert.deepEqual(replay.flatMap(f=>f.events),hand.events);
      assert.deepEqual(replay.flatMap(f=>f.log),hand.log);
      assert.deepEqual(replay.at(-1).seats,view.hand.seats);
      for(const frame of replay.slice(0,-1)) for(const seat of frame.seats) {
        if(seat.roster_index!==view.me) assert.deepEqual(seat.cards,[]);
        assert.ok(!('rank' in seat));
      }
      for(const seat of view.hand.seats) if('rank' in seat) {
        assert.deepEqual(seat.rank,showdown([...seat.cards,...hand.board]));
      }
    }
  }
  // The last call appears before collection, and a fold refunds the excess.
  {
    const [[a,b],initial]=await deal([500,250]);
    await send(a,'raise_to',409,{to:6});
    assert.deepEqual((await state(a)).hand.events,initial.hand.events);
    await send(a,'raise_to',200,{to:15});
    const {hand:flop}=await send(b,'call');
    assert.equal(flop.street,'flop');
    assert.deepEqual(flop.seats.map(s=>s.bet),[0,0]);
    assert.deepEqual(flop.events.map(e=>[e.kind,e.seat,e.amount,e.to,e.street]),[
      ['small_blind',0,2,2,'preflop'],['big_blind',1,5,5,'preflop'],
      ['raise',0,13,15,'preflop'],['call',1,10,15,'preflop'],
      ['collect',null,30,0,'preflop'],['flop',null,0,0,'flop'],
    ]);
    await send(b,'raise_to',200,{to:20});
    await send(a,'raise_to',200,{to:65});
    const {hand:end}=await send(b,'fold');
    assert.deepEqual(end.events.slice(6).map(e=>[e.kind,e.amount,e.to]),[
      ['bet',20,20],['raise',65,65],['fold',0,20],
      ['return',45,20],['collect',40,0],['payout',70,0],
    ]);
    assert.deepEqual(end.seats[0].cards,[]);
    assert.ok(!end.seats.some(s=>'rank' in s));
    await replay([a,b]);
    assert.deepEqual((await send(a,'start')).hand.events.map(e=>e.seat),[1,0]);
  }
  // Three-way all-in. The short stack is ineligible for the side pot.
  {
    const [seats]=await deal([150,100,40],{ante:3,rake_bps:500,rake_cap:7});
    await send(seats[0],'all_in');
    await send(seats[1],'all_in');
    const final=await send(seats[2],'call');
    const {hand}=final,{events}=hand;
    assert.deepEqual(events.slice(0,13).map(e=>e.kind),[
      'ante','ante','ante','small_blind','big_blind','raise','call',
      'call','return','collect','flop','turn','river',
    ]);
    assert.ok(events.slice(5,8).every(e=>e.all_in));
    assert.deepEqual(events.slice(5,10).map(e=>e.amount),[147,95,32,50,231]);
    assert.deepEqual(final.replay.map(f=>f.board.length),[0,0,0,0,3,4,5,5]);
    assert.equal(hand.pot,240);
    assert.equal(hand.rake,7);
    for(const [i,fee] of [6,1].entries()) {
      const moves=events.filter(e=>e.pot_index===i);
      assert.equal(moves[0].kind,'rake');
      assert.equal(moves[0].amount,fee);
      assert.equal(sum(moves),120);
      assert.ok(moves.slice(1).every(e=>Number.isInteger(e.seat) && e.seat>=0 && e.seat<3-i));
    }
    for(const [i,seat] of hand.seats.entries()) {
      assert.ok('rank' in seat);
      assert.equal(hand.payouts[i],sum(events.filter(e=>e.kind==='payout' && e.seat===i)));
    }
    await replay(seats);
  }
  {
    const [seats,{hand}]=await deal([30,7],{ante:20});
    assert.equal(hand.pot,14);
    assert.deepEqual(hand.events.slice(0,5).map(e=>[e.kind,e.amount]),[
      ['ante',20],['ante',7],['small_blind',2],['return',15],['flop',0],
    ]);
    assert.ok(!hand.events.some(e=>e.kind==='collect'));
    await replay(seats);
  }
  {
    const [seats,first]=await deal(Array(9).fill(100));
    let latest=first;
    for(const i of [3,4,5,6,7,8,0,1]) latest=await send(seats[i],'fold',200,{seq:latest.seq});
    assert.deepEqual(latest.hand.events.slice(-3).map(e=>[e.kind,e.seat,e.amount]),[
      ['return',2,3],['collect',null,4],['payout',2,4],
    ]);
    await replay(seats);
  }
  {
    const seat=await host(1);
    await send(seat,'start');
    let view=await send(seat,'all_in');
    const deadline=performance.now()+5000;
    while(view.hand.street!=='finished' && performance.now()<deadline) {
      await sleep(50);
      view=await state(seat);
    }
    const response=view.hand.events[3];
    assert.equal(response.seat,1);
    assert.ok(['call','fold'].includes(response.kind));
    await replay([seat]);
  }
  console.log('PASS table events for calls, refunds, side pots, short antes, nine players and bots');
});
