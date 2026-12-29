'use strict';

// Authenticated play interrupted by real process restarts every two minutes.
const assert=require('node:assert/strict');
const {setTimeout:sleep}=require('node:timers/promises');
const {withServer}=require('./private-server.cjs');
const {connect}=require('./socket.cjs');
const {hash,now,round,bytes,quantiles,record,setup,play,verify}=require('./run-record.cjs');

async function run(s){
  const duration=Number(process.argv[2]),output=process.argv[3];
  assert.ok(Number.isInteger(duration) && duration>0 && output,'Usage: node tests/endurance.cjs SECONDS OUTPUT.json');
  const login=()=>Promise.all(['alice','bob'].map(name=>s.login(name)));
  let sessions=await login();
  const seats=await setup(s,sessions);
  const start=now();
  const meta={sha256:hash(),requested_s:duration,hands:0,moves:0,restarts:0,ticks:0,
    frames:0,fallbacks:0,complete:false,samples:[]};
  const times=[];
  let view=await s.api('state',null,sessions[0],seats[0]);
  while(now()-start<duration){
    const begin=now();
    const ws=await connect(s.url,{}, {...seats[0],session:sessions[0]});
    try {
      while(now()-start<duration && now()-begin<120){
        view=await play(s,view,seats,sessions,ws,meta,times,'s');
        meta.ticks++;
        await sleep(70);
      }
    } finally {ws.close();}
    const before=await s.api('state',null,sessions[0],seats[0]);
    assert.equal(view.seq,before.seq);
    await s.restart();
    sessions=await login();
    view=await s.api('state',null,sessions[0],seats[0]);
    verify(before,view);
    meta.restarts++;
    meta.elapsed_s=round(now()-start);
    meta.decision_ms=quantiles(times);
    meta.samples.push([meta.elapsed_s,meta.moves,bytes(s)]);
    meta.complete=meta.elapsed_s>=duration;
    const {frames,...report}=meta;
    record(output,{...report,ws_frames:frames});
    console.log(meta.samples.at(-1));
  }
}
withServer(run).catch(e=>{console.error(e);process.exitCode=1;});
