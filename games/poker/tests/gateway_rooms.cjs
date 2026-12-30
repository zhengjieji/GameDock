'use strict';

const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const {setTimeout:sleep}=require('node:timers/promises');
const {Server,withServer,TABLE:base}=require('./private-server.cjs');
const {connect}=require('./socket.cjs');

const TABLE={...base,name:'Alice'};
const RIVER={board:['2c','5d','8s','Jh','Kc'],oop:['AsAd','7h6h'],ip:['QcQd'],pot:100,
  stack:160,bets:[50],raises:[100],max_raises:1,iterations:100,save_checkpoint:true};

class Gateway extends Server {
  prepare(){
    this.secret=randomBytes(32).toString('hex');
    const key=path.join(this.base,'gateway.key');
    const state=path.join(this.base,'state.key');
    fs.writeFileSync(key,this.secret,{mode:0o600});
    fs.writeFileSync(state,randomBytes(32).toString('hex'),{mode:0o600});
    delete this.env.POKERLAB_ACCOUNTS;
    this.env.POKERLAB_PLATFORM_KEY_FILE=key;
    this.env.POKERLAB_STATE_KEY_FILE=state;
    this.member=this.identity('owner');
    this.service=this.identity('dock_service');
    this.friend=this.identity('u'+'1'.repeat(20));
  }
  identity(uid,room=''){
    const headers={'X-Platform-Key':this.secret,'X-Platform-User':uid,'X-Platform-Role':room?'player':'member'};
    if(room)headers['X-Platform-Room']=room;
    return headers;
  }
  async call(route,user,data=null,seat=null,status=200){
    const headers={'Content-Type':'application/json',...user};
    if(seat)Object.assign(headers,{'X-Room':seat.room,'X-Token':seat.token});
    const reply=await this.request('/api/'+route,data===null?null:JSON.stringify(data),headers);
    const result=JSON.parse(reply.body);
    assert.equal(reply.status,status,route+' '+(result.error||''));
    return result;
  }
  async rooms(){return (await this.call('platform/rooms',this.service)).rooms;}
  async results(){return (await this.call('platform/results',this.service)).results;}
  resume(user){return this.call('platform/resume',user);}
  closeRoom({id,code},status){return this.call('platform/close',this.service,{id,code},null,status);}
}

async function serviceIsolation(s){
  for(const [route,data] of [['rooms',null],['results',null],['ack',{ids:['x']}],['close',{code:'AAAAAA',id:'x'}]]){
    for(const [user,status] of [[{},401],[{...s.service,'X-Platform-Key':'00'.repeat(32)},401],
      [{...s.service,'X-Platform-Role':'player'},403],[{...s.service,'X-Platform-Room':'ABCDEF'},401],
      [{...s.member,'X-Session':'hub:member:dock_service:'},403],[s.identity('g'+'3'.repeat(20),'ABCDEF'),403]]){
      await s.call('platform/'+route,user,data,null,status);
    }
  }
  await s.call('create',s.service,TABLE,null,403);
  await s.call('platform/resume',s.service,null,null,403);
}

async function volatileResults(s){
  delete s.env.POKERLAB_STATE;
  delete s.env.POKERLAB_STATE_KEY_FILE;
  await s.restart();
  assert.deepEqual(await s.call('platform/rooms',s.service),{rooms:[],solves:0});
  const seat=await s.call('create',s.member,{...TABLE,bots:1});
  const info=await s.resume(s.member);
  const deal=await s.call('command',s.member,{seq:info.seq,action:'start'},seat);
  const final=await s.call('command',s.member,{seq:deal.seq,action:'fold'},seat);
  await s.call('command',s.member,{seq:final.seq,action:'leave'},seat);
  assert.deepEqual(await s.rooms(),[]);
  const list=await s.results();
  assert.equal(list.length,1);
  const [result]=list;
  assert.equal(result.room_id,info.id);
  assert.deepEqual(Object.keys(result.replays),['owner']);
  assert.deepEqual(result.players.map(p=>p.delta),[-1,1]);
  assert.ok(result.players[1].bot);
  await s.call('platform/ack',s.service,{ids:[result.id]});
  assert.deepEqual(await s.results(),[]);
}

async function sharedWorker(s){
  const query={...RIVER,board:RIVER.board.slice(0,4),iterations:3000,save_checkpoint:false};
  await s.call('jobs',s.member,query,null,202);
  const active=async()=>(await s.call('platform/rooms',s.service)).solves;
  for(let i=0;i<20 && await active()!==1;i++)await sleep(10);
  assert.equal(await active(),1);
  await s.call('solve/river',s.member,RIVER,null,429);
  await s.call('jobs/estimate',s.member,RIVER,null,429);
  const queued=await s.call('jobs',s.friend,query,null,202);
  assert.equal((await s.call('jobs/'+queued.id,s.friend)).status,'queued');
  assert.equal(await active(),1);
}

async function instanceClose(s){
  const seat=await s.call('create',s.member,{...TABLE,bots:1});
  const [room]=await s.rooms();
  assert.equal(room.code,seat.room);
  assert.ok(room.solo && room.can_join);
  assert.equal(room.players.length,2);
  assert.ok(room.players[0].host);
  assert.equal(room.players[1].uid,'');
  assert.ok(room.players[1].bot);
  assert.ok(!JSON.stringify(room).includes(seat.token));
  assert.equal(room.phase,'waiting');
  assert.match(room.id,/^[0-9a-f]{32}$/);
  await s.closeRoom({...room,id:'stale'},409);
  const info=await s.resume(s.member);
  await s.call('command',s.member,{action:'start',seq:info.seq},seat);
  const [active]=await s.rooms();
  assert.equal(active.phase,'playing');
  assert.ok(!active.can_join && !JSON.stringify(active).includes('cards'));
  const ws=await connect(s.url,s.member,seat);
  assert.ok(await ws.recv());
  assert.ok((await s.closeRoom(room)).closed);
  assert.equal(await ws.recv(),null);
  assert.deepEqual(await s.rooms(),[]);
  assert.deepEqual(await s.results(),[]);
  assert.equal((await s.resume(s.member)).active,false);
  await s.call('create',s.member,TABLE);
  assert.notEqual((await s.rooms())[0].id,room.id);
}

async function lobbyListings(s){
  const host=await s.call('create',s.member,{...TABLE,solo:false,bots:1,listed:true});
  const [room]=await s.rooms();
  assert.ok(room.listed&&!room.solo&&room.can_join);
  const join={room:room.code,name:'Bob',buy_in:200,listing:room.id};
  const toggle=(user,seat,seq,listed,status)=>s.call('command',user,{action:'set_listing',seq,listed},seat,status);
  await s.call('join',s.friend,{...join,listing:'old-instance'},null,403);
  const guest=s.identity('g'+'3'.repeat(20),host.room);
  await s.call('join',guest,join,null,403);
  const hidden=await toggle(s.member,host,(await s.resume(s.member)).seq,false);
  assert.equal(hidden.listed,false);
  await s.restart();
  assert.equal((await s.rooms())[0].listed,false);
  await s.call('join',s.friend,join,null,403);
  const visitor=await s.call('join',guest,{room:host.room,name:'Guest 1',buy_in:200});
  const state=await s.call('state',guest,null,visitor);
  assert.ok(!Object.hasOwn(state,'listed'));
  await toggle(guest,visitor,state.seq,true,409);
  const shown=await toggle(s.member,host,state.seq,true);
  const friend=await s.call('join',s.friend,join);
  const full=(await s.rooms())[0];
  assert.ok(full.listed&&!full.can_join);
  const current=await s.call('state',s.friend,null,friend);
  await toggle(s.friend,friend,current.seq,false,409);
  assert.ok(current.seq>shown.seq);
  const handoff=await s.call('command',s.member,{action:'transfer',seat:2,seq:current.seq},host);
  await toggle(guest,visitor,handoff.seq,true,409);
  assert.equal((await s.rooms())[0].listed,false);
  await s.closeRoom(room);

  const single=await s.call('create',s.member,{...TABLE,solo:true,bots:1,listed:true});
  const [solo]=await s.rooms();
  assert.ok(solo.solo&&!solo.listed);
  await toggle(s.member,single,(await s.resume(s.member)).seq,true,409);
  await s.call('join',s.friend,{...join,room:solo.code,listing:solo.id},null,403);
}

async function durableResults(s){
  const first=await s.call('create',s.member,TABLE);
  const second=await s.call('join',s.friend,{room:first.room,name:'Bob',buy_in:200});
  const [room]=await s.rooms();
  assert.equal(room.solo,false);
  let final,items;
  for(const [index,[who,seat]] of [[s.member,first],[s.friend,second]].entries()){
    const info=await s.resume(s.member);
    const state=await s.call('command',s.member,{seq:info.seq,action:'start'},first);
    final=await s.call('command',who,{seq:state.seq,action:'fold'},seat);
    assert.equal(final.hand.street,'finished');
    items=await s.results();
    assert.equal(items.length,index+1);
    const result=items.at(-1);
    assert.equal(result.room_id,room.id);
    assert.equal(result.room,first.room);
    assert.equal(result.id,room.id+'-'+(index+1));
    assert.ok(result.ended>0);
    assert.deepEqual(result.players.map(p=>p.delta),index===0?[-1,1]:[1,-1]);
    for(const [i,player] of result.players.entries()){
      assert.equal(player.bb,2);
      assert.equal(player.win,player.delta>0);
      assert.equal(player.bot,false);
      const view=result.replays[player.uid];
      assert.equal(view.me,i);
      assert.ok(view.replay.length);
      for(const frame of [...view.replay,view.hand]){
        assert.equal(frame.seats[i].cards.length,2);
        assert.deepEqual(frame.seats[1-i].cards,[]);
      }
    }
    for(const text of [first.token,'deck'])assert.ok(!JSON.stringify(result).includes(text));
  }
  assert.equal((await s.rooms())[0].phase,'between');
  await s.call('command',s.friend,{seq:final.seq,action:'leave'},second);
  await s.closeRoom(room);
  await s.restart();
  assert.deepEqual(await s.rooms(),[]);
  assert.deepEqual(await s.results(),items);
  const ack={ids:[items[0].id,items[0].id]};
  assert.equal((await s.call('platform/ack',s.service,ack)).acked,1);
  assert.equal((await s.call('platform/ack',s.service,ack)).acked,0);
  await s.restart();
  assert.deepEqual(await s.results(),items.slice(1));
  await s.call('platform/ack',s.service,{ids:[items[1].id]});
  await s.restart();
  assert.deepEqual(await s.results(),[]);
}

async function identity(s){
  await s.call('health',{},null,null,401);
  await s.call('health',{'X-Platform-Key':s.secret});
  await s.call('auth/session',{'X-Session':'hub:member:owner:'},null,null,401);
  await s.call('auth/session',s.identity('g'+'a'.repeat(20)),null,null,401);
  await s.call('auth/session',s.member,{username:'owner'},null,403);
  const me=await s.call('auth/session',s.member);
  assert.ok(me.authenticated && me.required);
  assert.equal(me.username,'owner');
  assert.equal((await s.resume(s.member)).active,false);
  await s.call('create',s.member,{...TABLE,name:'Bot 1'},null,409);
  const host=await s.call('create',s.member,TABLE);
  await s.call('create',s.member,TABLE,null,409);
  const guest=s.identity('g'+'a'.repeat(20),host.room);
  const form={name:'Guest 1',room:host.room,buy_in:200};
  await s.call('create',guest,TABLE,null,403);
  await s.call('join',guest,{...form,room:'ZZ0000'},null,403);
  await s.call('state',guest,null,host,401);
  await s.call('state',{...guest,'X-Session':'hub:member:owner:'},null,host,401);
  await s.call('join',guest,{...form,name:'BOT2'},null,409);
  const [one,two]=await Promise.all([s.call('join',guest,form),s.call('join',guest,form)]);
  assert.deepEqual(one,two);
  const info=await s.resume(guest);
  assert.equal(info.token,one.token);
  assert.equal(info.host,false);
  assert.equal((await s.call('state',s.member,null,host)).players.length,2);
  const hand=await s.call('command',s.member,{seq:info.seq,action:'start'},host);
  assert.equal(hand.hand.street,'preflop');
  await s.call('command',s.member,{seq:hand.seq,action:'kick',seat:1},host,409);
  await s.restart();
  const ticket=await s.resume(s.member);
  assert.ok(ticket.active && ticket.running && ticket.host && !ticket.can_join);
  const restored=await s.call('state',s.member,null,ticket);
  assert.deepEqual(restored.hand,hand.hand);
  assert.equal(restored.seq,hand.seq);
  await s.call('command',s.member,{seq:restored.seq,action:'fold'},ticket);
  const latest=await s.call('state',guest,null,one);
  assert.equal(latest.hand.street,'finished');
  await s.call('command',guest,{seq:latest.seq,action:'leave'},one);
  assert.equal((await s.resume(guest)).active,false);
}

async function hostTransfer(s){
  const host=await s.call('create',s.member,TABLE);
  const guest=s.identity('g'+'b'.repeat(20),host.room);
  const form={name:'Guest 2',room:host.room,buy_in:200};
  const seat=await s.call('join',guest,form);
  const other=await s.call('join',s.friend,{...form,name:'Friend'});
  await assert.rejects(connect(s.url),/rejected/);
  const denied=await connect(s.url,guest,{...host,session:'hub:member:owner:'});
  assert.equal(await denied.recv(),null);
  const ws=await connect(s.url,guest,seat);
  const live=await connect(s.url,s.member,host);
  const current=await ws.recv();
  await live.recv();
  const move={action:'transfer',seat:2,seq:current.seq};
  await s.call('command',guest,move,seat,409);
  const transfer=await s.call('command',s.member,move,host);
  assert.equal(transfer.host,false);
  assert.equal((await live.recv()).owner,2);
  await ws.recv();
  const kick={action:'kick',seat:1,seq:transfer.seq};
  await s.call('command',s.member,kick,host,409);
  const result=await s.call('command',s.friend,kick,other);
  assert.equal(result.removed_user,guest['X-Platform-User']);
  const projected=JSON.stringify(await live.recv());
  for(const secret of ['removed_user','presence','account',guest['X-Platform-User'],seat.token]){
    assert.ok(!projected.includes(secret));
  }
  assert.equal(await ws.recv(),null);
  live.close();
  await s.call('join',guest,{...form,name:'Changed'},null,409);
  assert.equal((await s.resume(guest)).active,false);
  await s.call('state',guest,null,seat,401);
  const info=await s.resume(s.friend);
  assert.ok(info.host && info.can_join);
  await s.call('command',s.friend,{action:'leave',seq:info.seq},other);
  assert.ok((await s.resume(s.member)).host);
}

async function heartbeat(s){
  const host=await s.call('create',s.member,TABLE);
  const other=await s.call('join',s.friend,{name:'Friend',room:host.room,buy_in:200});
  const watch=await connect(s.url,s.friend,other);
  const departing=await connect(s.url,s.member,host);
  await departing.recv();
  const before=await watch.recv();
  departing.close();
  const offline=await watch.recv(21000);
  assert.ok(before.players[0].online);
  assert.ok(!offline.players[0].online && offline.players[1].online);
  assert.equal(offline.owner,0);
  const ticket=await s.resume(s.member);
  assert.equal(ticket.token,host.token);
  assert.equal(ticket.seq,offline.seq);
  await s.call('state',s.member,null,ticket);
  const rejoined=await watch.recv();
  assert.ok(rejoined.players[0].online);
  assert.equal(rejoined.players.length,2);
  watch.close();
}

async function main(){
  for(const test of [serviceIsolation,volatileResults,sharedWorker,instanceClose,lobbyListings,durableResults,identity,hostTransfer,heartbeat]){
    await withServer(test,Gateway);
    console.log('PASS',test.name);
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
