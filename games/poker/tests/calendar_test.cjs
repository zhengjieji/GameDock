'use strict';

// GNU/Linux test fixture. Only the disposable server's UTC clock is controlled.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {Server,TABLE,withServer}=require('./private-server.cjs');
const {connect}=require('./socket.cjs');
const {hash}=require('./run-record.cjs');

class Calendar extends Server {
  prepare(){
    assert.equal(process.platform,'linux','This clock fixture requires GNU/Linux');
    super.prepare();
    this.epoch=Math.floor(Date.now()/1000)+120;
    this.instant=path.join(this.base,'now');
    this.advance(0);
    const library=path.join(this.base,'fixture.so');
    execFileSync('gcc',['-Wall','-Werror','-O2','-shared','-fPIC',path.join(__dirname,'test_clock.c'),'-o',library]);
    Object.assign(this.env,{RR_TEST_INSTANT:this.instant,LD_PRELOAD:library});
  }
  advance(offset){
    const tmp=path.join(this.base,'tick');
    const time=Buffer.alloc(8);
    time.writeBigInt64LE(BigInt(this.epoch+offset));
    fs.writeFileSync(tmp,time);
    fs.renameSync(tmp,this.instant);
  }
}

async function exercise(s){
  const {alice,bob,a,b,state}=await s.game();
  const solo=await s.api('create',{...TABLE,bots:1},alice);
  const lobby=await s.api('state',null,alice,solo);
  const first=await s.api('command',{seq:lobby.seq,action:'start'},alice,solo);
  const idle=await s.api('create',TABLE,alice), twin=await s.api('create',TABLE,alice);
  assert.equal((await s.api('auth/session',null,alice)).expires_at,s.epoch+43200);
  assert.equal(state.hand.timeout_ready,false);
  s.advance(59);
  for(const seat of [a,solo])assert.equal((await s.api('state',null,alice,seat)).hand.timeout_ready,false);
  const ws=await connect(s.url,{}, {...a,session:alice});
  assert.equal((await ws.recv()).seq,state.seq);
  s.advance(60);
  let after=await ws.recv(4000);
  if(after.seq===state.seq){
    assert.ok(after.hand.timeout_ready);
    assert.equal(after.hand.legal,null);
    after=await ws.recv(4000);
  }
  ws.close();
  assert.equal(after.seq,state.seq+1);
  assert.equal(after.hand.street,'finished');
  assert.equal(after.hand.seats[0].state,'folded');
  assert.equal(after.players[0].stack,TABLE.buy_in-TABLE.sb);
  await s.api('command',{seq:state.seq,action:'all_in'},alice,a,409);
  assert.deepEqual(await s.api('state',null,alice,a),after);
  const waiting=await s.api('state',null,alice,solo);
  assert.equal(waiting.seq,first.seq);
  assert.ok(waiting.hand.timeout_ready);
  assert.equal(waiting.hand.legal,null);
  const ended=await s.api('command',{seq:first.seq,action:'advance'},alice,solo);
  assert.equal(ended.hand.street,'finished');
  s.advance(10799);
  await s.api('state',null,alice,twin);
  s.advance(10800);
  assert.ok([404,410].includes(await s.api('state',null,alice,idle,null)));
  await s.api('state',null,alice,twin);
  for(const offset of [18000,25200,32400,39600,43199]){
    s.advance(offset);
    await s.api('state',null,alice,twin);
  }
  assert.ok((await s.api('auth/session',null,alice)).authenticated);
  const live=await connect(s.url,{}, {...twin,session:alice});
  assert.equal((await live.recv()).room,twin.room);
  s.advance(43200);
  await s.api('state',null,alice,twin,401);
  assert.equal((await s.api('auth/session',null,alice)).authenticated,false);
  assert.equal(await live.recv(4000),null);
  s.advance(43100);
  await s.api('state',null,alice,twin,401);
  assert.equal((await s.api('auth/session',null,alice)).authenticated,false);
  s.advance(43200);
  await s.api('state',null,await s.login('alice'),twin);
  await s.api('state',null,bob,b,401);
  s.advance(86400);
  await s.restart();
  const fresh=await s.login('alice');
  for(const seat of [a,idle,twin,solo]){
    assert.ok([404,410].includes(await s.api('state',null,fresh,seat,null)));
  }
  assert.ok(!fs.readdirSync(s.state).some(f=>f.includes('.rr1')));
  console.log(JSON.stringify({executable_sha256:hash(),clock:'simulated UTC, real monotonic and network',
    turn_timeout_s:[59,60],multiplayer_auto_fold:true,solo_manual_advance:true,room_expiry_s:[10799,10800],
    login_expiry_s:[43199,43200],expired_ws_closed:true,rollback_rejected:true,login_again:true,
    next_day_expired_snapshots:0},null,2));
}
withServer(exercise,Calendar).catch(e=>{console.error(e);process.exitCode=1;});
