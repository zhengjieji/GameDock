import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, writeFileSync, rmSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {request, withServer} from './server.mjs';

const key = randomBytes(32).toString('hex');
const eq = assert.deepEqual;
const dir = mkdtempSync(resolve(tmpdir(), 'gd-platform-'));
const env = {
  GUANDANLAB_PLATFORM_KEY_FILE:resolve(dir,'platform-key'),
  GUANDANLAB_RESULTS_DIR:resolve(dir,'pending')
};
const auth = ({state,token}) => ({code:state.code,token});
const users = ['owner','u1','u2','u3'];
function api(url) {
  async function call(user, command, {status=200,scope='',trusted=true,...data}={}) {
    const headers = {'X-Platform-User':user, 'X-Platform-Name':encodeURIComponent(user==='owner'?'昵称':user)};
    if (trusted) headers['X-Platform-Key']=key;
    if (scope) headers['X-Platform-Room']=scope;
    const get = ['resume','platform/rooms','platform/results'].includes(command);
    const result = await request(url, command==='resume'?'platform/resume':command, headers, get?undefined:data, status);
    eq('removed_user' in result, command==='kick' && status===200);
    return result;
  }
  return {call, dock:(cmd,args) => call('dock_service','platform/'+cmd,args)};
}

async function rooms({call,dock}) {
  for(const [cmd,args] of Object.entries({rooms:{},results:{},close:{code:'AAAAAA',id:'x'},ack:{ids:[]}})) {
    await call('owner','platform/'+cmd,{...args,status:403});
    await call('g123','platform/'+cmd,{...args,scope:'AAAAAA',status:403});
    await dock(cmd,{...args,trusted:false,status:403});
    await dock(cmd,{...args,scope:'AAAAAA',status:403});
  }
  await call('dock_service','create',{status:401,level:2});
  await call('owner','create',{trusted:false,status:401,level:2});
  for(const name of ['Bot 1','b O t 2','ＢＯＴ３','Bot-4','Bo\u200bt 1'])
    await call('owner','create',{level:2,name,status:400});
  await call('owner','resume',{trusted:false,status:401});
  await call('g123','resume',{status:401});
  assert(!(await call('owner','resume')).active);
  const single = await call('owner','create',{level:2,solo:true,listed:true});
  const saved = auth(single);
  eq((await dock('rooms')).rooms[0].listed,false);
  await call('owner','listing',{...saved,listed:true,seq:single.state.seq,status:400});
  eq(await call('owner','resume'),{...saved,active:true,solo:true,host:true,can_join:false});
  await call('owner','create',{level:2,solo:true,status:400});
  await call('owner','create',{level:2,status:400});
  await call('player1','join',{code:saved.code,status:400});
  await call('player1','state',{...saved,status:400});
  const pending = await call('player1','create',{level:2});
  assert.equal(pending.state.listed,false);
  await call('owner','join',{code:pending.state.code,status:400});
  await call('player1','leave',auth(pending));
  const resumed = await call('owner','join',{code:saved.code});
  eq(resumed.token,saved.token);
  eq(resumed.state.hand,single.state.hand);
  await call('owner','leave',saved);
  assert(!(await call('owner','resume')).active);

  const host = await call('owner','create',{level:2,seconds:0,listed:true});
  const seat = auth(host), {code}=seat;
  await call('owner','create',{level:2,solo:true,status:400});
  const {rooms:[lobby,...others]} = await dock('rooms');
  assert(!others.length && lobby.phase==='waiting' && lobby.capacity===4 && lobby.can_join);
  assert(lobby.listed && host.state.listed);
  await call('player1','join',{code,listing:'wrong',status:400});
  await call('g123','join',{scope:code,code,listing:lobby.id,status:400});
  const joined = await call('player1','join',{code,listing:lobby.id});
  await call('player1','listing',{...auth(joined),seq:joined.state.seq,listed:false,status:400});
  await call('owner','listing',{...seat,seq:host.state.seq,listed:false,status:409});
  const hidden = await call('owner','listing',{...seat,seq:joined.state.seq,listed:false});
  assert(!hidden.listed && !(await dock('rooms')).rooms[0].listed);
  await call('u2','join',{code,listing:lobby.id,status:400});
  const visitorByCode = await call('u2','join',{code});
  await call('u2','leave',auth(visitorByCode));
  await call('player1','leave',auth(joined));
  const refreshed = await call('owner','state',seat);
  const shown = await call('owner','listing',{...seat,seq:refreshed.seq,listed:true});
  assert(shown.listed);
  assert(lobby.players[0].uid==='owner' && lobby.players[0].host);
  assert(lobby.players.length===1 && !JSON.stringify(lobby).includes(host.token));
  await dock('close',{code,id:'stale',status:409});
  await call('owner','extend',{...seat,status:400,seq:shown.seq});
  await call('player1','join',{code,name:'昵 称',status:400});
  eq(host.state.names[0],'昵称');
  eq(await call('owner','resume'),{...seat,active:true,host:true,can_join:true,solo:false});
  await call('owner','create',{level:2,status:400});
  await call('player1','state',{...seat,status:400});
  await call('player1','leave',{...seat,status:400});
  await call('g123','join',{code,scope:code==='AAAA01'?'AAAA02':'AAAA01',status:400});
  for(const solo of [true,false]) await call('g123','create',{scope:code,level:2,solo,status:400});
  const other = auth(await call('player1','create',{level:2}));
  await call('player1','join',{code,status:400});

  const joins = await Promise.all([code,other.code].map(code=>call('u12','join',{code,status:[200,400]})));
  eq(joins.filter(j=>j.token).length,1);
  const active = await call('u12','resume');
  eq((await call('u12','join',{code:active.code})).token,active.token);
  eq(joins.find(j=>j.token).token,active.token);
  await call('u12','leave',{code:active.code,token:active.token});
  assert(!(await call('u12','resume')).active);
  await call('player1','leave',other);
  await call('owner','join',{code:other.code,status:400});

  const guest = await call('g123','join',{scope:code,code,seat:3,name:'Guest 1'});
  const visitor = {...auth(guest),scope:code};
  await call('u12','join',{code,name:'guest１',status:400});
  assert(!(await call('g123','resume',{scope:code})).host);
  eq((await call('g123','join',{code,scope:code})).token,guest.token);
  const {seq} = guest.state;
  for(const cmd of ['kick','transfer']) await call('g123',cmd,{...visitor,seq,seat:0,status:400});
  await call('owner','kick',{...seat,seq,seat:0,status:400});
  await call('owner','kick',{...seat,seq:seq-1,seat:3,status:409});
  const change = await call('owner','transfer',{...seat,seat:3,seq});
  eq(change.owner,3);
  assert.equal(change.listed,false);
  await call('g123','listing',{...visitor,seq:change.seq,listed:true,status:400});
  assert((await call('g123','resume',{scope:code})).host);
  const back = await call('g123','transfer',{...visitor,seat:0,seq:change.seq});
  const after = await call('owner','kick',{...seat,seat:3,seq:back.seq});
  assert(after.removed_user==='g123' && !after.humans[3]);
  eq((await dock('rooms')).rooms[0].blocked,['g123']);
  assert(!('blocked' in after));
  assert(!(await call('g123','resume',{scope:code})).active);
  await call('g123','state',{...visitor,status:400});
  await call('g123','join',{code,scope:code,name:'new',status:400});
  await call('owner','state',seat);
  let seated;
  for(let i=1;i<4;i++) seated = await call(users[i],'join',{code,seat:i});
  assert(!(await call('owner','resume')).can_join);
  const game = await call('owner','start',{...seat,seq:seated.state.seq});
  await call('owner','listing',{...seat,seq:game.seq,listed:true,status:400});
  assert(!(await call('owner','resume')).can_join);
  await call('owner','kick',{...seat,seq:game.seq,seat:2,status:400});
  eq((await call('owner','join',{code})).token,host.token);
  await call('owner','leave',seat);
  assert((await call('u1','resume')).host);
  assert(!(await call('owner','resume')).active);
  const {rooms:[current,...extra]} = await dock('rooms');
  assert(!extra.length && current.id===lobby.id && current.phase==='playing' && !current.can_join);
  assert(current.players[0].uid==='' && current.players[0].bot);
  assert(current.players[1].host && !current.players[1].bot);
  assert((await dock('close',{code,id:current.id})).closed);
  assert(!(await call('u1','resume')).active);
  eq((await dock('rooms')).rooms,[]);
  eq((await dock('results')).results,[]);
  console.log('PASS platform scope, private seats, atomic joins, recovery, moderation and room closure');
}

async function deals({call,dock}) {
  const seats = [];
  let state, data;
  for(const [i,user] of users.entries()) {
    const entry = i ? await call(user,'join',{code:state.code,seat:i}) : await call(user,'create',{level:2,seconds:0});
    state=entry.state;
    seats.push(auth(entry));
  }
  state = await call(users[0],'start',{seq:state.seq,...seats[0]});
  for(const sequence of [1,2]) {
    for(let turn=0;turn<240 && state.phase!=='round_end';turn++) {
      const i=state.turn;
      const {phase,options,top,hand,seq}=await call(users[i],'state',seats[i]);
      const move = ['tribute','return'].includes(phase) ? {action:phase,cards:options.slice(0,1)}
        : top ? {action:'pass'} : {action:'play',cards:hand.slice(0,1)};
      state=await call(users[i],'act',{...move,seq,...seats[i]});
    }
    eq(state.phase,'round_end');
    const {rooms:[between,...extra]}=await dock('rooms');
    assert(!extra.length && between.phase==='between');
    data=await dock('results');
    assert(data.pending===sequence && !data.more);
    const result=data.results.at(-1);
    assert(result.room===state.code && result.room_id===between.id && result.round===sequence && result.ended>0);
    assert(result.players.every(p=>p.uid===users[p.seat] && !p.bot && p.win===(p.team===state.winner)));
    eq(result.players.map(p=>p.delta).sort(),[0,0,3,3]);
    eq(result.players.map(p=>p.rank).sort(),[1,2,4,4]);
    assert(seats.every(s=>!JSON.stringify(result).includes(s.token)));
    eq(result.replay.events,state.events);
    eq(result.replay.end_hands,state.end_hands);
    for(const [i,user] of users.entries()){
      const {review,advice}=await call(user,'state',seats[i]);
      eq(result.replay.views[i],{review,advice});
    }
    if(sequence===1) for(const [i,user] of users.entries())
      state=await call(user,'next',{round:1,seq:state.seq,...seats[i]});
  }
  for(const [i,user] of users.entries()) await call(user,'leave',seats[i]);
  eq((await dock('rooms')).rooms,[]);
  eq(await dock('results'),data);
  const [first,second]=data.results.map(r=>r.id);
  assert.notEqual(first,second);
  await call('owner','platform/ack',{ids:[first],status:403});
  await dock('ack',{ids:['../invalid'],status:400});
  eq(await dock('ack',{ids:[first,first]}),{acked:1});
  eq((await dock('results')).pending,1);
  console.log('PASS stable room IDs, two settled deals, four views, retained results');
  return second;
}

try {
  writeFileSync(env.GUANDANLAB_PLATFORM_KEY_FILE,key+'\n',{mode:0o600});
  let pending;
  await withServer(process.argv[2],env,async url=>{
    await rooms(api(url));
    pending=await deals(api(url));
  });
  await withServer(process.argv[2],env,async url=>{
    const {dock}=api(url);
    const data=await dock('results');
    assert(data.pending===1 && data.results[0].id===pending);
    eq(await dock('rooms'),{rooms:[]});
    eq(await dock('ack',{ids:[pending]}),{acked:1});
    eq(await dock('ack',{ids:[pending]}),{acked:0});
    eq(await dock('results'),{results:[],more:false,pending:0});
  });
  eq(readdirSync(env.GUANDANLAB_RESULTS_DIR),[]);
  console.log('PASS restart preserves unacknowledged replays and acknowledgement is idempotent');
} finally {
  rmSync(dir,{recursive:true,force:true});
}
