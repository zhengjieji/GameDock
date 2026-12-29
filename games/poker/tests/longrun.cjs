'use strict';

// Real authenticated loopback play. All credentials are disposable and local.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {execFileSync}=require('node:child_process');
const {setTimeout:sleep}=require('node:timers/promises');
const {parseArgs}=require('node:util');
const {withServer,TABLE}=require('./private-server.cjs');
const {connect}=require('./socket.cjs');
const {hash,now,round,bytes,quantiles,record,setup,check,play,verify}=require('./run-record.cjs');

const SESSION=43200,ROOM=10800,SWEEP=60,MAX_TICK=55;
const utc=()=>new Date().toISOString();
const wall=()=>Date.now()/1000;

function resources(pid){
  if(process.platform==='linux'){
    const root='/proc/'+pid;
    const kb=fs.readFileSync(root+'/status','utf8').match(/^VmRSS:\s+(\d+)/m)[1];
    return {rss:Number(kb)*1024,handles:fs.readdirSync(root+'/fd').length};
  }
  if(process.platform==='win32'){
    const script='$p=Get-Process -Id ([int]$env:POKERLAB_TEST_PID) -ErrorAction Stop; '+
      '@{rss=$p.WorkingSet64;private=$p.PrivateMemorySize64;handles=$p.HandleCount}|ConvertTo-Json -Compress';
    return JSON.parse(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],
      {env:{...process.env,POKERLAB_TEST_PID:String(pid)},windowsHide:true,timeout:10000}));
  }
  if(process.platform==='darwin'){
    return {rss:Number(execFileSync('ps',['-o','rss=','-p',String(pid)],{encoding:'utf8'}).trim())*1024};
  }
  return {};
}

async function login(s){
  const sessions=[],sent=[],received=[],expires=[];
  for(const name of ['alice','bob']){
    sent.push(now());
    sessions.push(await s.login(name));
    received.push(now());
  }
  for(const session of sessions)expires.push((await s.api('auth/session',null,session)).expires_at);
  assert.ok(Math.min(...expires)-wall()>SESSION-20 && Math.max(...expires)-wall()<=SESSION);
  return {sessions,sent,received,expires};
}

async function run(s,output,seconds,interval){
  const digest=hash(), pid=s.child.pid, times=[];
  const start=now(), end=start+seconds, required=Math.floor(seconds/SESSION);
  const meta={start:utc(),seconds,interval,sha256:digest,server_pid:pid,harness_pid:process.pid,
    hands:0,moves:0,frames:0,fallbacks:0,auth_expiries:0,auth_events:[],required_expiries:required,
    idle_expired:false,idle_file_removed:false,max_tick_s:0,samples:[]};
  function save(status){
    Object.assign(meta,{status,elapsed_s:round(now()-start,2),updated:utc()});
    if(times.length)meta.decision_ms=quantiles(times);
    record(output,meta);
  }
  function sample(){
    const item={t:round(now()-start,2),moves:meta.moves,bytes:bytes(s),...resources(pid)};
    meta.samples.push(item);
    save('running');
    console.log(utc(),item);
  }
  let last=start,ws;
  function tick(){
    const t=now();
    assert.equal(s.child.exitCode,null);
    assert.equal(s.child.pid,pid);
    meta.max_tick_s=Math.max(round(t-last),meta.max_tick_s);
    assert.ok(t-last<MAX_TICK,'possible host suspension or stalled event loop');
    last=t;
    return t;
  }

  try {
    let auth=await login(s);
    const seats=await setup(s,auth.sessions);
    const host=seats[0];
    const idle=await s.api('create',TABLE,auth.sessions[0]);
    const idleStart=now();
    const live=await s.api('create',TABLE,auth.sessions[0]);
    const idleFile=path.join(s.state,idle.room+'.rr1');
    const liveFile=path.join(s.state,live.room+'.rr1');
    assert.ok(fs.statSync(idleFile).isFile() && fs.statSync(liveFile).isFile());
    let view=await s.api('state',null,auth.sessions[0],host);
    let due=0, refreshed=false, sweepDue=null;
    for(;;){
      const t=tick();
      if(t>=end && meta.auth_expiries>=required)break;
      assert.ok(t<end+MAX_TICK+required*10,'missing expected session expiry');
      const left=auth.expires.map((exp,i)=>Math.min(exp-wall(),auth.received[i]+SESSION-t));
      if(Math.min(...left)<=12){
        await sleep(Math.max(0,Math.max(...left)+2)*1000);
        const rejected=[];
        for(let i=0;i<2;i++){
          await s.api('state',null,auth.sessions[i],seats[i],401);
          rejected.push(now());
        }
        assert.equal(await ws.recv(5000),null);
        const relative=x=>round(x-start);
        const event={issued_after_s:auth.sent.map(relative),issued_before_s:auth.received.map(relative),
          expires_unix_s:auth.expires,http_401_s:rejected.map(relative),
          lifetime_s:rejected.map((r,i)=>round(r-auth.sent[i])),ws_closed_s:relative(now())};
        meta.auth_events.push(event);
        for(const age of event.lifetime_s)assert.ok(age>=SESSION-1 && age<SESSION+MAX_TICK);
        ws.close();
        ws=null;
        auth=await login(s);
        meta.auth_expiries++;
      }
      if(!ws){
        ws=await connect(s.url,{}, {...host,session:auth.sessions[0]});
        const update=await ws.recv(6000);
        check(update);
        meta.frames++;
        assert.equal(view.seq,update.seq);
        view=update;
      }
      if(t-idleStart>=ROOM-90 && !refreshed){
        await s.api('state',null,auth.sessions[0],live);
        refreshed=true;
      }
      if(t-idleStart>=ROOM+10 && !meta.idle_expired){
        assert.ok(refreshed);
        const status=await s.api('state',null,auth.sessions[0],idle,null);
        assert.ok([404,410].includes(status));
        await s.api('state',null,auth.sessions[0],live);
        Object.assign(meta,{idle_expired:true,idle_rejected_s:round(now()-idleStart),idle_http_status:status});
        sweepDue=now()+2*SWEEP;
      }
      if(sweepDue!==null && t>=sweepDue){
        assert.ok(!fs.existsSync(idleFile) && fs.statSync(liveFile).isFile());
        await s.api('state',null,auth.sessions[0],live);
        Object.assign(meta,{idle_file_removed:true,idle_file_checked_s:round(now()-idleStart)});
        sweepDue=null;
      }
      if(t>=due){
        sample();
        due=t+Math.min(300,Math.max(5,seconds/12));
      }
      view=await play(s,view,seats,auth.sessions,ws,meta,times,'long_');
      const target=t<end?Math.min(t+interval,end):t+interval;
      if(target>now())await sleep((target-now())*1000);
    }
    if(seconds>=ROOM+30)assert.ok(meta.idle_expired);
    if(seconds>=ROOM+2*SWEEP+30)assert.ok(meta.idle_file_removed);
    assert.ok(meta.auth_expiries>=required);
    assert.equal(meta.auth_events.length,meta.auth_expiries);
    sample();
    ws.close();
    const before=await s.api('state',null,auth.sessions[0],host);
    meta.continuous_s=round(tick()-start);
    await s.stop();
    assert.equal(hash(),digest);
    await s.start();
    assert.equal(hash(),digest);
    await s.api('state',null,auth.sessions[0],host,401);
    verify(before,await s.api('state',null,await s.login('alice'),host));
    meta.final_restart_verified=true;
    save('passed');
  } catch(error){
    meta.exception=error.name;
    save('failed');
    throw error;
  } finally {ws?.close();}
}

async function main(){
  const {values,positionals}=parseArgs({allowPositionals:true,
    options:{seconds:{type:'string',default:'15'},interval:{type:'string',default:'0.25'}}});
  const [output]=positionals,seconds=Number(values.seconds),interval=Number(values.interval);
  if(positionals.length!==1 || fs.existsSync(output) || !Number.isSafeInteger(seconds) || seconds<5 ||
      !(interval>=0.15 && interval<=10)){
    throw Error('Choose a new report path, at least 5 seconds and a 0.15 to 10 second interval');
  }
  await withServer(s=>run(s,output,seconds,interval));
}
main().catch(error=>{console.error(error);process.exitCode=1;});
