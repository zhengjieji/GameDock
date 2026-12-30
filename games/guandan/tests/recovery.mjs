// Each withServer block starts a fresh OS process and kills it without
// graceful shutdown. All recovery must come from already committed data.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {request, withServer} from './server.mjs';

const bin = resolve(process.argv[2]);
const dir = mkdtempSync(resolve(tmpdir(), 'gd-recovery-'));
const token = () => randomBytes(32).toString('hex');
const platform = token(), key = token();
const env = {
  GUANDANLAB_PLATFORM_KEY_FILE:resolve(dir, 'platform.key'),
  GUANDANLAB_STATE_KEY_FILE:resolve(dir, 'storage.key'),
  GUANDANLAB_STATE:resolve(dir, 'rooms.db'),
  GUANDANLAB_RESULTS_DIR:resolve(dir, 'pending'),
  GUANDANLAB_UPDATES:resolve(dir, 'clients')
};
const users = ['owner','gVisitor','memberA','memberB'];
const eq = assert.deepEqual;
const seats = [];
let code, instance, opening, active, settled, result, solo;
function run(fn) {
  return withServer(bin, env, async url => {
    const call = (user, action, data, status=200, scope=code) => {
      const headers = {'X-Platform-Key':platform,'X-Platform-User':user};
      if (user.startsWith('g')) headers['X-Platform-Room'] = scope;
      return request(url,action,headers,data,status);
    };
    const dock = (action,data) => call('dock_service','platform/'+action,data);
    const state = i => call(users[i],'state',seats[i]);
    await fn({call,dock,state});
  });
}
function refuses(overrides={}) {
  const r = spawnSync(bin,['--bind','127.0.0.1:0'],{
    env:{...process.env,...env,...overrides}, timeout:4000, windowsHide:true
  });
  assert(!r.error && r.status!==0 && !r.stdout.length, 'unsafe storage accepted');
}
function stage(release) {
  const r = spawnSync(bin,['--stage-ui',env.GUANDANLAB_UPDATES,release],{windowsHide:true});
  eq(r.status,0);
}
try {
  writeFileSync(env.GUANDANLAB_PLATFORM_KEY_FILE,platform,{mode:0o600});
  writeFileSync(env.GUANDANLAB_STATE_KEY_FILE,key,{mode:0o600});
  refuses({GUANDANLAB_STATE:undefined});
  refuses({GUANDANLAB_STATE_KEY_FILE:env.GUANDANLAB_PLATFORM_KEY_FILE});
  stage('release_1');
  await run(async ({call,dock}) => {
    refuses(); // a second writer
    const host = await call(users[0],'create',{name:'MemoryTest',level:2,seconds:0,pace:2400,listed:true});
    code = host.state.code;
    seats.push({code,token:host.token});
    const other = await call('removed','join',{code,name:'NotSeated'});
    await call(users[0],'kick',{...seats[0],seq:other.state.seq,seat:other.state.me});
    for (let i=1;i<4;i++) {
      const {token} = await call(users[i],'join',{code,seat:i,name:'Participant'.slice(0,7)+i});
      seats.push({code,token});
    }
    instance = (await dock('rooms')).rooms[0].id;
    await call(users[0],'ritual',{...seats[0],action:'wash',enabled:true,round:0});
  });
  const raw = readFileSync(env.GUANDANLAB_STATE);
  for (const secret of [...seats.map(s=>s.token),'MemoryTest','memberA',key]) assert(!raw.includes(secret));
  writeFileSync(env.GUANDANLAB_STATE_KEY_FILE,token());
  refuses();
  writeFileSync(env.GUANDANLAB_STATE_KEY_FILE,key);
  refuses({GUANDANLAB_PLATFORM_KEY_FILE:undefined});
  stage('release_2');

  await run(async ({call,dock,state}) => {
    const [room] = (await dock('rooms')).rooms;
    eq(room.id,instance);
    assert(room.listed && room.phase==='waiting' && room.players.every(p=>!p.online));
    for (const [i,user] of users.entries()) eq((await call(user,'platform/resume')).token,seats[i].token);
    eq((await dock('rooms')).rooms[0].players.filter(p=>p.online),[]);
    await call('removed','join',{code},400);
    await call('memberB','state',seats[0],400);
    await call('gVisitor','state',seats[1],400,code==='AAAAAA'?'BBBBBB':'AAAAAA');
    await call('owner','create',{level:2},400);
    for (let i=1;i<4;i++) await state(i);
    const host = await state(0);
    eq(host.build,'release_1');
    assert(host.rituals.wash && host.online.every(Boolean));
    const start = await call(users[0],'start',{...seats[0],seq:host.seq});
    eq(start.phase,'ritual');
    eq(start.hand,[]);
    eq(start.intro.wash,[0]);
  });

  await run(async ({call,state}) => {
    await wait(1700);
    opening = [];
    for (let i=0;i<4;i++) opening.push(await state(i));
    assert(opening.every(s=>s.phase==='play' && !s.events.length && !s.rituals.wash));
    eq(new Set(opening.flatMap(s=>s.hand)).size,108);
    const {turn,seq} = opening.at(-1);
    active = await call(users[turn],'act',{...seats[turn],seq,action:'play',cards:opening[turn].hand.slice(0,1)});
    const i = (active.turn+1)%4;
    active = await call(users[i],'autoplay',{...seats[i],seq:active.seq,round:1,enabled:true});
    assert(active.autoplay[i]);
  });

  await run(async ({call,state,dock}) => {
    const [room] = (await dock('rooms')).rooms;
    assert(room.paused && room.phase==='playing' && room.players.every(p=>!p.online));
    const auto = active.me;
    const after = await state(auto);
    assert(after.autoplay[auto] && !after.paused && after.seq>active.seq);
    for (const field of ['events','hand','top','leader','turn','trick','autoplay_groups'])
      eq(after[field],active[field]);
    await call(users[auto],'autoplay',{...seats[auto],seq:after.seq,round:1,enabled:false});
    let table;
    for (let i=0;i<4;i++) {
      table = await state(i);
      const expected = opening[i].hand.slice(i===active.leader ? 1 : 0);
      eq(table.hand,expected);
      assert(!table.review && !table.end_hands);
    }
    await call(users[table.turn],'act',{...seats[table.turn],seq:active.seq,action:'pass'},409);
    for (let n=0;n<240 && table.phase==='play';n++) {
      const i = table.turn;
      const {seq,top,hand} = await state(i);
      const move = top ? {action:'pass'} : {action:'play',cards:hand.slice(0,1)};
      table = await call(users[i],'act',{...seats[i],seq,...move});
    }
    eq(table.phase,'round_end');
    eq(table.update.version,'release_2');
    settled = table;
    const data = await dock('results');
    eq(data.pending,1);
    result = data.results[0];
    eq(result.id,'gd-'+instance+'-1');
    eq(result.replay.events,settled.events);
    await call(users[0],'next',{...seats[0],round:1,seq:table.seq});
  });

  await run(async ({call,dock,state}) => {
    eq((await dock('rooms')).rooms[0].phase,'between');
    const pending = await dock('results');
    eq(pending.results,[result]);
    for (let i=0;i<4;i++) {
      const s = await state(i);
      eq(s.end_hands,settled.end_hands);
      eq(s.ready,[true,false,false,false]);
      eq({review:s.review,advice:s.advice},result.replay.views[i]);
    }
    eq(await dock('ack',{ids:[result.id]}),{acked:1});
    for(let i=1;i<4;i++) {
      const seq = (await state(i)).seq;
      active = await call(users[i],'next',{...seats[i],round:1,seq});
    }
    eq(active.round,2);
    // A natural resistance skips the whole exchange. Both exchange stages
    // also have deterministic double-tribute tests in the Rust suite.
    if (active.phase==='tribute') {
      const i = active.turn;
      const {options,seq} = await state(i);
      active = await call(users[i],'act',{...seats[i],seq,action:'tribute',cards:options.slice(0,1)});
      eq(active.events,[]);
    }
  });

  await run(async ({call,dock,state}) => {
    eq((await dock('results')).pending,0);
    eq(await dock('ack',{ids:[result.id]}),{acked:0});
    let table = await state(active.me);
    for(const field of ['events','phase','turn','hand','levels','level_team','mountain']) eq(table[field],active[field]);
    for(let n=0;n<3 && table.phase!=='play';n++){
      const i = table.turn;
      const {options,seq} = await state(i);
      table = await call(users[i],'act',{...seats[i],seq,action:table.phase,cards:options.slice(0,1)});
    }
    eq(table.phase,'play');
    assert((await dock('close',{code,id:instance})).closed);
    solo = await call('owner','create',{solo:true,level:14,seconds:5,pace:800});
    const seat = {code:solo.state.code,token:solo.token};
    const ai = await call('owner','autoplay',{...seat,seq:solo.state.seq,round:1,enabled:true});
    solo.state = await call('owner','pause',{...seat,seq:ai.seq,paused:true});
  });

  await run(async ({call,dock}) => {
    await wait(400);
    const rooms = (await dock('rooms')).rooms;
    assert(rooms.length===1 && rooms[0].solo && rooms[0].paused && !rooms[0].players[0].online);
    const seat = {code:solo.state.code,token:solo.token};
    const resumed = await call('owner','state',seat);
    assert(resumed.paused && resumed.autoplay[0]);
    eq(resumed.hand,solo.state.hand);
    eq(resumed.events,[]);
    eq(resumed.mountain,[1,1]);
    await call('owner','pause',{...seat,seq:resumed.seq,paused:false});
  });

  await run(async ({call,dock}) => {
    await wait(1200);
    assert((await dock('rooms')).rooms[0].paused);
    const seat = {code:solo.state.code,token:solo.token};
    const resumed = await call('owner','state',seat);
    assert(!resumed.paused && resumed.autoplay[0]);
    eq(resumed.events,[]);
    await call('owner','leave',seat);
  });

  await run(async ({dock}) => {
    eq((await dock('rooms')).rooms,[]);
    eq((await dock('results')).results,[]);
  });
  // The same store works in standalone mode. Checkpoint an active turn,
  // then leave the restored server unattended past its original deadline.
  const local = {...env,GUANDANLAB_STATE:resolve(dir,'local.db'),GUANDANLAB_PLATFORM_KEY_FILE:undefined};
  await withServer(bin, local, async url => {
    solo = await request(url,'create',{}, {solo:true,level:2,seconds:5},200);
    await wait(1600);
  });
  await withServer(bin, local, async url => {
    await wait(5100);
    const seat = {code:solo.state.code,token:solo.token};
    await request(url,'state',{}, {...seat,token:'wrong'},400);
    const s = await request(url,'state',{}, seat,200);
    assert(!s.paused && s.turn===0 && s.remaining_ms>0 && s.elapsed_ms>=500);
    eq(s.events,[]);
    eq(s.hand,solo.state.hand);
  });
  eq(readdirSync(env.GUANDANLAB_RESULTS_DIR),[]);
  console.log('PASS process recovery, guest ownership, deal, clocks, review, confirmation and closure');
} finally {
  rmSync(dir,{recursive:true,force:true});
}
