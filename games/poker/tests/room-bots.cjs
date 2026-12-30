'use strict';
// Real-clock room tests. Each case owns a disposable encrypted room store.
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout:sleep} = require('node:timers/promises');
const {Server,withServer} = require('./private-server.cjs');
const {connect} = require('./service.cjs');

class BotServer extends Server {
  prepare() {
    delete this.env.POKERLAB_ACCOUNTS;
    fs.mkdirSync(path.dirname(this.keyfile),{mode:0o700});
    fs.writeFileSync(this.keyfile,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
  }
  async start() {
    await super.start();
    this.http=connect(this.url);
  }
  create(bots=0) {
    return this.http.api('create',{name:'Host',capacity:9,bots,sb:10,bb:20,
      buy_in:1500,min_buy_in:100,max_buy_in:2500});
  }
  async shared(kind,count=1) {
    const host=await this.create();
    const guest=await this.http.api('join',{name:'Guest',room:host.room,buy_in:1500});
    for(let i=0;i<count;i++) await this.http.send(host,'add_bot',200,{kind,buy_in:250});
    return {host,guest};
  }
  receipt(host) {
    return fs.readFileSync(path.join(this.state,host.room+'.rr1.head'));
  }
  // Compare publication times without holding an open receipt across a rename.
  stamp(host) {
    return fs.statSync(path.join(this.state,host.room+'.rr1.head'),{bigint:true,throwIfNoEntry:false})?.mtimeNs;
  }
  async until(condition,message) {
    const deadline=performance.now()+8000;
    while(!await condition()) {
      assert.equal(this.child.exitCode,null,'Server exited');
      assert.ok(performance.now()<deadline,message);
      await sleep(15);
    }
  }
}

const stacks=view=>view.players.reduce((sum,p)=>sum+p.stack,0);
async function offline(s) {
  const solo=await s.create(1),paused=await s.create(1);
  await s.http.send(solo,'start');
  await s.http.send(paused,'start');
  const waiting=await s.http.send(solo,'all_in');
  const review=await s.http.send(paused,'call',200,{review:true});
  assert.ok(review.hand.review_paused);
  const frozen=[s.receipt(solo),s.receipt(paused)];

  const tables=[];
  for(const kind of ['steady','loose','tight','book','search','hybrid']) {
    tables.push(await s.shared(kind,kind==='hybrid'?7:3));
  }
  for(const t of tables) {
    t.before=performance.now();
    t.live=await s.http.send(t.host,'start');
    assert.equal(t.live.hand.actor,3);
    t.actors=t.live.players.map((_,i)=>i).slice(3);
    t.stamps=[s.stamp(t.host)];
  }
  // No seat requests or sockets while the offline turn chain is running.
  await s.until(()=>{
    for(const t of tables) {
      const newest=s.stamp(t.host);
      if(newest!==undefined && newest!==t.stamps.at(-1)) {
        assert.ok(performance.now()-t.before>=420*t.stamps.length,'Bot turn advanced too early');
        t.stamps.push(newest);
      }
      assert.ok(t.stamps.length<=t.actors.length+1);
    }
    return tables.every(t=>t.stamps.length===t.actors.length+1);
  },'Bots failed to finish their offline turns');
  assert.deepEqual([s.receipt(solo),s.receipt(paused)],frozen);
  await s.restart();
  for(const {host,guest,live,actors,stamps} of tables) {
    assert.equal(s.stamp(host),stamps.at(-1));
    for(const [i,seat] of [host,guest].entries()) {
      const view=await s.http.state(seat),{hand}=view;
      assert.equal(view.seq,live.seq+actors.length);
      assert.deepEqual([view.hand_no,hand.actor],[1,0]);
      assert.equal(hand.legal===null,i!==0);
      assert.equal(hand.timeout_ready,false);
      assert.deepEqual(hand.events.slice(2).map(e=>e.seat),actors);
      assert.deepEqual(hand.seats.flatMap((p,j)=>p.cards.length?[j]:[]),[i]);
      assert.ok(!('advice' in view));
      for(const who of [host,guest]) assert.ok(!JSON.stringify(view).includes(who.token));
      assert.equal(stacks(view)+hand.pot,3000+250*(actors.length+1));
    }
    await s.http.send(host,'all_in',409,{seq:live.seq});
  }
  assert.equal((await s.http.state(solo)).seq,waiting.seq+1);
  assert.deepEqual(await s.http.state(paused),review);
  const resumed=await s.http.send(paused,'resume_review');
  assert.equal(resumed.seq,review.seq+1);
  assert.deepEqual(resumed.hand.events,review.hand.events);
}

async function concurrent(s) {
  const {host,guest}=await s.shared('search');
  const newcomer={name:'Newcomer',room:host.room,buy_in:870};
  await s.http.send(host,'start');
  await s.http.api('join',newcomer,null,409);
  await s.http.send(host,'all_in');
  const pending=await s.http.send(guest,'fold');
  await s.until(async()=>{
    const views=await Promise.all([guest,host,guest,host].map(s.http.state));
    for(const v of views) assert.ok([pending.seq,pending.seq+1].includes(v.seq));
    return views.every(v=>v.hand.street==='finished');
  },'Covering raise was not resolved');
  const old=await s.http.state(host);
  assert.equal(old.seq,pending.seq+1);
  assert.equal(old.hand_no,1);
  assert.equal(stacks(old),3250);
  const actions=old.hand.events.filter(e=>e.seat===2 && ['call','fold','raise','check'].includes(e.kind));
  assert.equal(actions.length,1);
  assert.ok(['call','fold'].includes(actions[0].kind));
  await s.http.send(guest,'call',409,{seq:pending.seq});
  const joined=await s.http.api('join',newcomer);
  const visible=await s.http.state(joined);
  assert.equal(visible.me,3);
  assert.equal(visible.players[3].stack,870);
  assert.equal(visible.hand.seats.length,3);
  assert.deepEqual(visible.hand.seats[1].cards,[]);
  assert.ok(visible.replay.length>0);
  for(const frame of visible.replay.slice(0,-1)) {
    assert.equal(frame.legal,null);
    assert.ok(frame.seats.every(p=>!p.cards.length));
  }
  assert.deepEqual((await s.http.state(host)).replay,old.replay);
  await s.http.send(host,'start',409,{seq:old.seq});
  await s.http.send(host,'start',200,{seq:visible.seq});
  const next=await s.http.state(joined);
  assert.equal(next.hand_no,2);
  assert.deepEqual(next.replay,[]);
  assert.deepEqual(next.hand.seats.filter(p=>p.cards.length).map(p=>p.roster_index),[3]);
}

async function restoredSettlement(s,guest,seq) {
  // Only the guest returns. The host's persisted seat cannot start the
  // countdown. The bot can still participate if it survived the all-in.
  const before=Date.now();
  const view=await s.http.state(guest);
  assert.equal(view.players[1].stack,1490);
  const ready=view.players[2].stack>0;
  assert.equal(view.seq,seq+Number(ready));
  const deadline=view.next_hand.deadline_ms;
  if(ready) {
    assert.ok(Number.isSafeInteger(deadline)&&deadline>=before+9950&&deadline<=Date.now()+10050);
  } else {
    assert.equal(deadline,null);
  }
  assert.deepEqual(view.next_hand,{deadline_ms:deadline,paused:false,can_pause:false});
  assert.deepEqual(await s.http.state(guest),view,'A repeated poll changed the restored result');
  return view;
}

async function recovery(s) {
  const {host,guest}=await s.shared('book');
  await s.http.send(host,'start');
  await s.http.send(host,'all_in');
  const pending=await s.http.send(guest,'fold');
  assert.equal(pending.hand.actor,2);
  const before=s.receipt(host);
  // Deliberately conflict with the next write in this isolated store.
  fs.writeFileSync(path.join(s.state,host.room+'.rr1.pending'),'incomplete',{flag:'wx'});
  await s.until(async()=>{
    const {status}=await s.request('/api/health');
    assert.ok([200,503].includes(status));
    return status===503;
  },'The failed offline write did not stop the store');
  assert.deepEqual(s.receipt(host),before);
  const stamp=s.stamp(host);
  await s.restart();
  await s.until(()=>(s.stamp(host)??stamp)!==stamp,'Bot stalled after restart');
  assert.notDeepEqual(s.receipt(host),before);
  const final=await restoredSettlement(s,guest,pending.seq+1);
  assert.equal(final.hand_no,1);
  assert.equal(final.hand.street,'finished');
  assert.equal(stacks(final),3250);
  assert.equal(final.hand.events.filter(e=>e.seat===2 && ['call','fold'].includes(e.kind)).length,1);
  await s.restart();
  const restored=await restoredSettlement(s,guest,final.seq);
  assert.deepEqual(restored,{...final,seq:restored.seq,next_hand:restored.next_hand});
}

(async()=>{
  for(const test of [offline,concurrent,recovery]) {
    await withServer(test,BotServer);
    console.log('PASS bot turns and persistence — '+test.name);
  }
})();
