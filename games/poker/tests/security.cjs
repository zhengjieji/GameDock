'use strict';

// Account and seat isolation, solver job ownership and crash recovery.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {setTimeout:sleep} = require('node:timers/promises');
const {connect} = require('./socket.cjs');
const {ROOT, TABLE, withServer} = require('./private-server.cjs');

const example = name=>JSON.parse(fs.readFileSync(path.join(ROOT,'sdk/examples',name+'.json'),'utf8'));
const SHOWDOWN = example('showdown');
const CALL = example('call-equity');
const RANGES = example('range-equity');
const RIVER = {board:['2c','5d','8s','Jh','Kc'],oop:['AsAd','7h6h'],ip:['QcQd'],pot:100,
  stack:160,bets:[50],raises:[100],max_raises:1,iterations:100,save_checkpoint:true};
const REVIEW = {stacks:[200,180,160],button:0,sb:1,bb:2,ante:0,rake_bps:0,rake_cap:0,
  viewer:1,hole:['Qc','Qd'],board:[],history:[{seat:0,street:'preflop',action:'raise_to',to:7}],
  include_to:[23,31],seed:9913,max_samples:16,budget_ms:2000};

async function reviewPause(s) {
  let alice = await s.login('alice');
  const a = await s.api('create',{...TABLE,bots:1},alice);
  const lobby = await s.api('state',null,alice,a);
  const start = await s.api('command',{seq:lobby.seq,action:'start'},alice,a);
  const pause = await s.api('command',{seq:start.seq,action:'call',review:true},alice,a);
  assert.ok(pause.hand.review_paused && !pause.hand.timeout_ready);
  assert.equal(pause.hand.turn_deadline_ms ?? null,null);
  await s.restart();
  alice = await s.login('alice');
  const bob = await s.login('bob');
  await s.api('join',{room:a.room,name:'Guest',buy_in:200},bob,null,409);
  await s.api('command',{seq:pause.seq,action:'advance'},alice,a,409);
  await sleep(600);
  assert.deepEqual(await s.api('state',null,alice,a),pause);
  const resume = {seq:pause.seq,action:'resume_review'};
  await s.api('command',resume,bob,a,401);
  const after = await s.api('command',resume,alice,a);
  assert.equal(after.seq,pause.seq+1);
  assert.ok(!after.hand.review_paused);
  assert.deepEqual(after.hand.events,pause.hand.events);
  await s.api('command',resume,alice,a,409);
  await sleep(600);
  assert.ok((await s.api('state',null,alice,a)).seq>after.seq);
}

async function roles(s) {
  const member = await s.login('alice');
  const analyst = await s.login('study');
  const player = await s.login('practice');
  const seat = await s.api('create',TABLE,member);
  const before = await s.api('state',null,member,seat);
  return {member,analyst,player,seat,before};
}

async function readOnlyFlopPack(s) {
  const {member,analyst,player,seat,before} = await roles(s);
  const pack = 'study/practice-pack';
  const {entries} = await s.api(pack,null,analyst);
  assert.equal(entries.length,120);
  assert.equal(new Set(entries.map(x=>x.entry)).size,120);
  const paired = entries.slice(40).filter(x=>x.board.join(' ')==='As Ks 7d');
  assert.equal(paired.length,2);
  assert.notDeepEqual(paired[0].line,paired[1].line);
  const bodies = [entries[0],...paired].map(({entry,line})=>({entry,line,runout:[]}));
  for(const [route,data] of [[pack,null], ...bodies.map(body=>[pack+'/flop',body])]){
    await s.api(route,data,null,seat,401);
    await s.api(route,data,player,seat,403);
    const content = await s.api(route,data,analyst);
    assert.deepEqual(content,await s.api(route,data,member,seat));
    if(data)assert.equal(content.request.save_checkpoint,false);
  }
  assert.equal((await s.api('study/practice-library',null,analyst)).enabled,false);
  for(const body of bodies)await s.api('study/practice-library/flop',body,analyst,null,403);
  assert.equal((await s.api('state',null,member,seat)).seq,before.seq);
}

async function reviewIndependence(s) {
  const {member,analyst,player,seat,before} = await roles(s);
  const route = 'study/review';
  await s.api(route,REVIEW,null,null,401);
  await s.api(route,REVIEW,seat.token,null,401);
  await s.api(route,REVIEW,player,null,403);
  for(const [name,data] of [[route,REVIEW],['study/showdown',SHOWDOWN],['study/call-equity',CALL],
      ['study/range-equity',RANGES]]){
    await s.api(name,data,null,seat,401);
    await s.api(name,data,player,seat,403);
  }
  const ranges = await s.api('study/range-equity',RANGES,analyst);
  assert.deepEqual(ranges,await s.api('study/range-equity',RANGES,member,seat));
  assert.equal(ranges.pairs,5);
  assert.equal(ranges.runouts,990);
  for(const [user,ticket] of [[member,seat],[analyst,null]]) {
    const call = await s.api('study/call-equity',CALL,user,ticket);
    assert.equal(call.method,'exact');
    assert.ok(Math.abs(call.call_ev+50/13)<1e-7);
  }
  const showdown = await s.api('study/showdown',SHOWDOWN,analyst);
  assert.equal(showdown.boards,820);
  assert.deepEqual(await s.api('study/showdown',SHOWDOWN,member,seat),showdown);
  const expected = await s.api(route,REVIEW,member);
  assert.equal(expected.review_ready,true);
  assert.equal(expected.range_model,'conditioned_v2');
  assert.equal(expected.samples,REVIEW.max_samples);
  assert.equal(expected.position.actor,REVIEW.viewer);
  assert.equal(expected.position.seats.length,REVIEW.stacks.length);
  for(const raise of REVIEW.include_to) {
    assert.ok(expected.actions.some(row=>row.action==='raise_to' && row.to===raise));
  }
  assert.ok(expected.actions.every(row=>Number.isFinite(row.ev)));
  delete expected.elapsed_ms;
  for(const [user,ticket] of [[analyst,null],[analyst,seat],[member,{room:seat.room,token:'invalid'}]]) {
    const result = await s.api(route,REVIEW,user,ticket);
    delete result.elapsed_ms;
    assert.deepEqual(result,expected);
  }
  assert.deepEqual(await s.api('state',null,member,seat),before);
  await s.api('auth/session',null,analyst,null,200,'DELETE');
  await s.api(route,REVIEW,analyst,seat,401);
}

async function publicHeaders(s) {
  const session = await s.login('study');
  const foreign = 'https://cross-origin.invalid';
  for(const [extra,status] of [[{'X-Session':session,Origin:s.url},200],
      [{'X-Session':session,Origin:foreign},403],[{Authorization:'Bearer '+session},401],[{'X-Token':session},401]]){
    const reply = await s.request('/api/study/review',JSON.stringify(REVIEW),{'Content-Type':'application/json',...extra});
    assert.equal(reply.status,status);
    if(status===200){
      assert.ok(JSON.parse(reply.body).review_ready);
      assert.equal(reply.headers['cache-control'],'no-store');
    }
  }
  const assets = ['history-study.js','showdown.js','call-equity.js','call-equity.css','range-spec.js',
    'call-tools.js','call-tools.css','showdown-tools.js','showdown-tools.css','review.js','review.css'];
  for(const name of assets){
    const asset = await s.request('/'+name);
    assert.equal(asset.status,200);
    assert.equal(asset.headers['content-type'].split(';')[0],name.endsWith('.js')?'text/javascript':'text/css');
    assert.equal(asset.headers['x-content-type-options'],'nosniff');
    assert.match(asset.headers['content-security-policy'],/frame-ancestors 'none'/);
    assert.ok(asset.body.toString().trim());
    assert.equal((await s.request('/'+name,null,{Origin:foreign})).status,403);
  }
}

async function jsonLimits(s) {
  const headers = {'X-Session':await s.login('study'),'Content-Type':'application/json'};
  const equity = {hero:'AsKd',board:[],players:3,samples:100,seed:3};
  for(const [route,body,cap] of [['review',REVIEW,32768],['showdown',SHOWDOWN,8192],
      ['call-equity',CALL,262144],['range-equity',RANGES,262144],['equity',equity,8192]]) {
    const data = Buffer.alloc(cap+1,32);
    data.write(JSON.stringify(body));
    for(const [size,status] of [[cap,200],[cap+1,413]]) {
      const reply = await s.request('/api/study/'+route,data.subarray(0,size),headers);
      assert.equal(reply.status,status);
      if(status===200)assert.ok(JSON.parse(reply.body));
    }
  }
}

async function roleLimits(s) {
  assert.ok((await s.api('auth/session')).required);
  await s.api('state',null,null,null,401);
  await s.api('create',TABLE,null,null,401);
  const player = await s.login('practice');
  await s.api('jobs',RIVER,player,null,403);
  await s.api('jobs/estimate',RIVER,null,null,401);
  await s.api('jobs/estimate',RIVER,player,null,403);
  await s.api('study/equity',{},player,null,403);
  const analyst = await s.login('study');
  await s.api('create',TABLE,analyst,null,403);
  assert.ok((await s.api('jobs/estimate',RIVER,analyst)).fits);
  assert.equal((await s.api('auth/session',null,analyst)).role,'analyst');
  const attempts = [];
  for(let i=0;i<13;i++)attempts.push(await s.api('auth/session',{username:'alice',key:'0'.repeat(64)},null,null,null));
  assert.equal(attempts[0],401);
  assert.equal(attempts.at(-1),429);
  await s.api('auth/session',null,player,null,200,'DELETE');
  await s.api('create',TABLE,player,null,401);
}

async function seatIsolation(s) {
  const {alice,bob,a,b,state} = await s.game();
  await s.api('state',null,bob,a,401);
  await s.api('decisions',{seq:state.seq,decision_id:'d'},bob,a,401);
  await s.api('command',{seq:state.seq,action:'fold'},bob,a,401);
  for(const ticket of [a,{...a,session:bob}]) {
    const ws = await connect(s.url,{},ticket);
    assert.equal(await ws.recv(),null);
  }
  const remote = await connect(s.url,{'X-Session':bob},b);
  const seen = await remote.recv();
  assert.deepEqual(seen.hand.seats[0].cards,[]);
  for(const text of [alice,bob,'token','account',a.token,b.token,'alice'])assert.ok(!JSON.stringify(seen).includes(text));
  remote.close();
  const ws = await connect(s.url,{},{...a,session:alice});
  assert.deepEqual(await ws.recv(),state);
  const closed = ws.recv();
  await s.api('auth/session',null,alice,null,200,'DELETE');
  assert.equal(await closed,null);
}

async function completed(s,id,user) {
  for(let attempt=0;attempt<100;attempt++) {
    const result = await s.api('jobs/'+id,null,user);
    if(result.status==='done')return result;
    await sleep(30);
  }
  throw Error('Solver job did not finish');
}

async function jobOwnership(s) {
  const {alice,bob,a,state} = await s.game();
  const job = (await s.api('jobs',RIVER,alice,null,202)).id;
  const route = 'jobs/'+job;
  await completed(s,job,alice);
  for(const [method,suffix] of [['GET',''],['DELETE',''],['PATCH',''],['GET','/nodes/0'],
      ['POST','/strategy'],['GET','/checkpoint'],['POST','/view'],['POST','/resume']]){
    await s.api(route+suffix,null,bob,null,404,method);
  }
  await s.api('decisions',{seq:state.seq,job,decision_id:'mine'},bob,a,401);
  const foreign = (await s.api('jobs',RIVER,bob,null,202)).id;
  await s.api('decisions',{seq:state.seq,job:foreign,decision_id:'foreign'},alice,a,404);
  const bytes = (name,payload,user,status=200)=>s.api(name,payload,user,null,status,undefined,true);
  const data = await bytes(route+'/checkpoint',null,alice);
  await bytes('jobs/checkpoint-info',data,bob);
  const analyst = await s.login('study');
  const player = await s.login('practice');
  for(const [session,status] of [[null,401],[player,403]]){
    await bytes('jobs/checkpoint-view',data,session,status);
    await bytes('jobs/checkpoint-open',data,session,status);
    await s.api(route+'/view',{runout:[]},session,null,status);
    await s.api(route+'/resume',{iterations:200},session,null,status);
  }
  await s.api(route+'/view',{runout:[]},analyst,null,404);
  await s.api(route+'/resume',{iterations:200},analyst,null,404);
  const resumed = await s.api(route+'/resume',{iterations:200},alice,null,202);
  await s.api('jobs/'+resumed.id,null,bob,null,404);
  const owned = await s.api(route+'/view',{runout:[]},alice);
  const imported = JSON.parse(await bytes('jobs/checkpoint-view',data,analyst));
  assert.deepEqual(owned,imported);
  assert.deepEqual(imported.request.board,RIVER.board);
  const opened = JSON.parse(await bytes('jobs/checkpoint-open',data,analyst,202));
  const handle = 'jobs/'+opened.id;
  await s.api(handle,null,analyst);
  for(const user of [alice,bob]){
    await s.api(handle,null,user,null,404);
    await bytes(handle+'/checkpoint',null,user,404);
    await s.api(handle+'/view',{runout:[]},user,null,404);
    await s.api(handle+'/resume',{iterations:200},user,null,404);
  }
  const restored = JSON.parse(await bytes('jobs/resume?iterations=200',data,bob,202));
  await s.api('jobs/'+restored.id,null,bob);
  await s.api('jobs/'+restored.id,null,alice,null,404);
}

async function privateCache(s) {
  const dir = path.join(s.base,'cache');
  fs.mkdirSync(dir);
  s.env.POKERLAB_CACHE = dir;
  await s.restart();
  for(const name of ['alice','bob','alice']){
    const user = await s.login(name);
    const job = await s.api('jobs',{...RIVER,save_checkpoint:false},user,null,202);
    assert.equal((await completed(s,job.id,user)).source,'cpu');
  }
  assert.deepEqual(fs.readdirSync(dir),[]);
}


function roomFile(s,seat){ return path.join(s.state,seat.room+'.rr1'); }
function savedFiles(s){return fs.readdirSync(s.state).filter(name=>name.includes('.rr1')).sort();}
function stateBytes(s){return savedFiles(s).map(name=>[name,fs.readFileSync(path.join(s.state,name))]);}
function raise(state){return {seq:state.seq,action:'raise_to',to:20};}

async function concurrentCommands(s) {
  const {alice,bob,a,b,state} = await s.game();
  const saved = roomFile(s,a);
  for(const secret of [a.token,b.token,alice,s.keys.alice,'PrivateHero','deck']) {
    assert.ok(!fs.readFileSync(saved).includes(secret));
  }
  s.refusesStart();
  await s.stop();
  fs.writeFileSync(saved+'.pending','partial',{mode:0o600});
  await s.start();
  assert.ok(!fs.existsSync(saved+'.pending'));
  await s.api('state',null,alice,a,401);
  const user = await s.login('alice'), other = await s.login('bob');
  assert.deepEqual(await s.api('state',null,user,a),state);
  const command = raise(state);
  const requests = Array.from({length:8},()=>s.api('command',command,user,a,null));
  assert.deepEqual((await Promise.all(requests)).sort(),[200,...Array(7).fill(409)]);
  const current = await s.api('state',null,other,b);
  assert.equal(current.hand.pot,22);
  assert.equal(current.hand.seats[0].stack,180);
  await s.restart();
  await s.api('command',command,await s.login('alice'),a,409);
  assert.deepEqual(await s.api('state',null,await s.login('bob'),b),current);
}

async function decisionCache(s) {
  const {alice,a,state} = await s.game();
  const query = {seq:state.seq,decision_id:'stored',max_samples:16,budget_ms:800,use_book:true};
  const suggestion = await s.api('decisions',query,alice,a);
  const wager = {...query,decision_id:'wager',include_to:23};
  const comparison = await s.api('decisions',wager,alice,a);
  await s.restart();
  const fresh = await s.login('alice');
  assert.deepEqual(await s.api('decisions',query,fresh,a),suggestion);
  assert.deepEqual(await s.api('decisions',wager,fresh,a),comparison);
  await s.api('decisions',{...wager,include_to:24},fresh,a,409);
  const apply = {seq:query.seq,decision_id:'stored'};
  const result = await s.api('decisions/apply',apply,fresh,a);
  await s.restart();
  const last = await s.login('alice');
  await s.api('decisions/apply',apply,last,a,409);
  assert.deepEqual(await s.api('state',null,last,a),result);
}

async function storageFailures(s) {
  const {alice,a,state} = await s.game();
  const saved = roomFile(s,a);
  fs.writeFileSync(saved+'.pending','cannot overwrite',{mode:0o600});
  await s.api('command',{seq:state.seq,action:'fold'},alice,a,503);
  await s.api('health',null,null,null,503);
  await s.api('state',null,alice,a,503);
  await s.restart();
  assert.deepEqual(await s.api('state',null,await s.login('alice'),a),state);
  await s.stop();
  const wrong = path.join(s.base,'wrong.key');
  fs.writeFileSync(wrong,'1'.repeat(64),{mode:0o600});
  s.refusesStart({...s.env,POKERLAB_STATE_KEY_FILE:wrong});
  const env = {...s.env};
  delete env.POKERLAB_ACCOUNTS;
  s.refusesStart(env);
  const data = fs.readFileSync(saved);
  data[data.length-1] ^= 1;
  fs.writeFileSync(saved,data);
  s.refusesStart();
}

async function generations(s,other=false) {
  const {alice,a,state:before} = await s.game();
  const additional = other ? await s.api('create',TABLE,alice) : null;
  const saved = roomFile(s,a), head = saved+'.head';
  const old = fs.readFileSync(saved), first = fs.readFileSync(head);
  const command = raise(before);
  const after = await s.api('command',command,alice,a);
  await s.stop();
  const latest = fs.readFileSync(saved), second = fs.readFileSync(head);
  assert.notDeepEqual(first,second);
  return {a,additional,before,after,saved,head,old,first,latest,second,command};
}

async function mixedGenerations(s) {
  const {a,additional,after,saved,head,old,first,latest,second,command} = await generations(s,true);
  const unfinished = roomFile(s,additional)+'.pending';
  fs.writeFileSync(unfinished,'partial',{mode:0o600});
  for(const [snapshot,receipt] of [[null,second],[latest,null],[latest,second.subarray(0,-1)],[old,second],[latest,first]]) {
    for(const [file,data] of [[saved,snapshot],[head,receipt]]){
      if(data===null)fs.unlinkSync(file);
      else fs.writeFileSync(file,data,{mode:0o600});
    }
    const before = stateBytes(s);
    s.refusesStart();
    assert.deepEqual(stateBytes(s),before);
  }
  fs.writeFileSync(head,second);
  await s.start();
  assert.ok(!fs.existsSync(unfinished));
  const alice = await s.login('alice');
  assert.deepEqual(await s.api('state',null,alice,a),after);
  await s.api('command',command,alice,a,409);
}

async function interruptedCommit(s) {
  const {a,before,after,saved,head,old,first,latest,second,command} = await generations(s);
  const pending = saved+'.pending', staging = head+'.pending';
  fs.writeFileSync(saved,old);
  fs.writeFileSync(head,first);
  fs.writeFileSync(pending,latest,{mode:0o600});
  fs.writeFileSync(staging,second,{mode:0o600});
  await s.start();
  assert.deepEqual(await s.api('state',null,await s.login('alice'),a),before);
  assert.ok(!fs.existsSync(pending) && !fs.existsSync(staging));
  await s.stop();
  for(const previous of [old,null]){
    if(previous===null)fs.unlinkSync(saved);
    else fs.writeFileSync(saved,previous);
    fs.writeFileSync(head,second);
    fs.writeFileSync(pending,latest,{mode:0o600});
    await s.start();
    const alice = await s.login('alice');
    assert.deepEqual(await s.api('state',null,alice,a),after);
    await s.api('command',command,alice,a,409);
    assert.ok(!fs.existsSync(pending));
    assert.deepEqual(fs.readFileSync(saved),latest);
    await s.stop();
  }
}

async function interruptedRetirement(s) {
  const alice = await s.login('alice');
  const seats = [];
  for(let i=0;i<3;i++)seats.push(await s.api('create',TABLE,alice));
  const first = await s.api('state',null,alice,seats[0]);
  await s.api('command',{seq:first.seq,action:'leave'},alice,seats[0]);
  assert.ok(!savedFiles(s).some(name=>name.startsWith(seats[0].room+'.rr1')));
  await s.stop();
  for(const seat of seats.slice(1)){
    const saved = roomFile(s,seat);
    fs.renameSync(saved+'.head',saved+'.retiring');
  }
  fs.unlinkSync(roomFile(s,seats[2]));
  await s.start();
  const fresh = await s.login('alice');
  for(const seat of seats)await s.api('state',null,fresh,seat,404);
  assert.deepEqual(savedFiles(s),[]);
}

async function forcedExit(s) {
  const alice = await s.login('alice'), bob = await s.login('bob');
  const games = [];
  for(let index=0;index<8;index++){
    const a = await s.api('create',TABLE,alice);
    await s.api('join',{room:a.room,name:'Guest',buy_in:200},bob);
    const lobby = await s.api('state',null,alice,a);
    const state = await s.api('command',{seq:lobby.seq,action:'start'},alice,a);
    games.push({a,before:state,command:raise(state)});
  }
  // Stop the server as soon as one room acknowledges a commit.
  let stopped;
  const outcomes = await Promise.allSettled(games.map(async ({a,command})=>{
    const updated = await s.api('command',command,alice,a);
    stopped ||= s.stop();
    return updated;
  }));
  assert.ok(stopped);
  await stopped;
  await s.start();
  const user = await s.login('alice');
  const expected = [];
  for(const [i,{a,before,command}] of games.entries()){
    let current = await s.api('state',null,user,a);
    const outcome = outcomes[i];
    if(outcome.status==='fulfilled')assert.deepEqual(current,outcome.value);
    else assert.ok(['ECONNRESET','ECONNREFUSED','EPIPE'].includes(outcome.reason.code),String(outcome.reason));
    if(current.seq===before.seq){
      assert.deepEqual(current,before);
      current = await s.api('command',command,user,a);
    }
    assert.equal(current.seq,before.seq+1);
    assert.equal(current.hand.pot,22);
    assert.equal(current.hand.seats[0].stack,180);
    await s.api('command',command,user,a,409);
    expected.push(current);
  }
  await s.restart();
  const finalUser = await s.login('alice');
  for(const [i,{a}] of games.entries())assert.deepEqual(await s.api('state',null,finalUser,a),expected[i]);
  assert.ok(!fs.readdirSync(s.state).some(file=>file.endsWith('.pending')));
}

async function changeRole(s) {
  const original = s.keys.alice;
  await s.stop();
  s.provision('rotate','alice');
  s.provision('role','alice','--role','analyst');
  s.provision('remove','bob');
  await s.start();
  await s.api('auth/session',{username:'alice',key:original},null,null,401);
  await s.api('auth/session',{username:'bob',key:s.keys.bob},null,null,401);
  await s.api('create',TABLE,await s.login('alice'),null,403);
}

async function main() {
  const tests = [reviewPause,readOnlyFlopPack,reviewIndependence,publicHeaders,jsonLimits,roleLimits,
    seatIsolation,jobOwnership,privateCache,concurrentCommands,decisionCache,storageFailures,
    mixedGenerations,interruptedCommit,interruptedRetirement,forcedExit,changeRole];
  for(const test of tests){
    await withServer(test);
    console.log('PASS',test.name);
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
