'use strict';

// Synthetic messages and a loopback estimator. No outside connection or credential.
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {once}=require('node:events');
const {Bridge,equityPolicy,publicLeague,transport}=require('./openpoker.cjs');

const turn={type:'your_turn',hand_id:'h1',table_seq:19,turn_token:'t0',pot:30,community_cards:[],
  valid_actions:[{action:'fold'},{action:'call',amount:10},{action:'raise',min:40,max:200}],
  players:[{seat:1,name:'hidden',stack:200},{seat:5,stack:190,public_profile_slug:'hidden'}]};
const sync={type:'resync_response',role:'player',hand_id:'h1',to_table_seq:22,replayed_events:[turn],
  snapshot:{street:'preflop',actor_seat:5,pot:30,board:[],seats:turn.players,
    hero:{seat:5,hole_cards:['Ac','Kh'],turn_token:'t0',valid_actions:turn.valid_actions}}};
const connected={type:'connected'};
const joined={type:'table_joined',table_id:'t1',seat:5};
async function start(options={}){
  const b=new Bridge(options);
  assert.deepEqual(await b.receive(connected),{type:'join_lobby',buy_in:2000});
  await b.receive(joined);
  await b.receive({type:'hand_start',hand_id:'h1',dealer_seat:1,table_seq:4});
  await b.receive({type:'hole_cards',cards:['Ac','Kh'],table_seq:6});
  return b;
}

test('policy receives only the private projection and retries keep the same id',async()=>{
  const views=[];
  const b=await start({policy:view=>{views.push(view);return {action:'raise_to',to:60};}});
  const msg=await b.receive(turn);
  assert.equal(msg.action,'raise');
  assert.equal(msg.amount,60);
  assert.match(msg.client_action_id,/^[a-f0-9]{32}$/);
  assert.equal(views[0].actor,1);
  assert.equal(views[0].button,0);
  assert.deepEqual(views[0].seats.map(s=>s.cards),[[],['Ac','Kh']]);
  assert.doesNotMatch(JSON.stringify(views),/hidden|token|t0|seat_id|h1/);
  assert.equal(await b.receive(turn),null);
  assert.deepEqual(await b.receive(connected),{type:'resync_request',table_id:'t1',last_table_seq:19});
  assert.equal(await b.receive({...turn,table_seq:21}),null);
  assert.deepEqual(await b.receive(sync),msg);
  assert.equal(views.length,1);
  await b.receive({type:'action_ack',client_action_id:msg.client_action_id});
  await b.receive(connected);
  assert.equal(await b.receive(sync),null);
});

test('receipts are scoped to the active table, hand, turn and request',async()=>{
  for(const when of ['before','during','replayed','duplicate','rejected']){
    const b=await start();
    const result=await b.receive(turn);
    const receipt={type:'action_ack',table_id:'t1',hand_id:'h1',table_seq:19,client_action_id:result.client_action_id};
    for(const edit of [{turn_token:'old'},{hand_id:'old'},{table_id:'old'},{client_action_id:'old'}]){
      assert.equal(await b.receive({...receipt,...edit}),null);
      assert.equal(b.pending,result.client_action_id);
    }
    if(when==='before')await b.receive(receipt);
    await b.receive(connected);
    if(when==='during')await b.receive({...receipt,table_seq:18});
    if(when==='duplicate'){
      assert.deepEqual(await b.receive(sync),result);
      assert.equal(await b.receive({...sync,replayed_events:[receipt]}),null);
      await b.receive(connected);
    }
    if(when==='rejected')Object.assign(receipt,{type:'action_rejected',code:'stale_turn_token'});
    const replayed_events=['replayed','rejected'].includes(when)?[receipt]:[];
    assert.equal(await b.receive({...sync,replayed_events}),null);
    assert.equal(b.syncing,false);
    assert.equal(b.pending,null);
    assert.equal(b.seq,22);
    await b.receive(connected);
    assert.equal(await b.receive(sync),null);
  }
});

test('wall time, monotonic time and original timestamp bound authority',async()=>{
  for(const mode of ['policy','wall','elapsed']){
    let now=100,tick=200,choices=0;
    const b=await start({clock:()=>now,monotonic:()=>tick,policy:()=>{
      if(mode==='policy')tick+=44;
      choices++;
      return {action:'fold'};
    }});
    assert.equal(await b.receive(turn)===null,mode==='policy');
    if(mode==='wall')now+=44;
    if(mode==='elapsed'){tick+=44;now-=10;}
    await b.receive(connected);
    assert.equal(await b.receive(sync),null);
    now=90;
    await b.receive(connected);
    assert.equal(await b.receive(sync),null);
    assert.equal(choices,1);
  }
  let now=100,tick=200;
  const b=await start({clock:()=>now,monotonic:()=>tick});
  const move=await b.receive(turn);
  await b.receive(connected);
  const replayed_events=[{...turn,ts:'1970-01-01T00:01:10Z'}];
  assert.deepEqual(await b.receive({...sync,replayed_events}),move);
  tick+=13;now-=20;
  await b.receive(connected);
  assert.deepEqual(await b.receive(sync),move);
  tick+=1;
  await b.receive(connected);
  assert.equal(await b.receive(sync),null);
});

test('replayed turns never grant action rights or extend deadlines',async()=>{
  for(const duplicate of [false,true]){
    const b=new Bridge({clock:()=>100,monotonic:()=>200});
    await b.receive(joined);
    if(duplicate)assert.equal((await b.receive(sync)).action,'fold');
    assert.equal(await b.receive({...sync,replayed_events:[{...turn,ts:'1970-01-01T00:00:56Z'}]}),null);
    await b.receive(connected);
    assert.equal(await b.receive(sync),null);
  }
  const b=await start({policy:()=>assert.fail('No current authority')});
  assert.equal(await b.receive({...sync,snapshot:{...sync.snapshot,actor_seat:1}}),null);
  assert.equal(await b.receive({...sync,role:'spectator',to_table_seq:23}),null);
  assert.equal(b.stopped,true);
});

test('invalid turns, rejections, terminal events and explicit opt-in',async()=>{
  await assert.rejects(publicLeague(),/opt-in/);
  await assert.rejects(publicLeague({optIn:1}),/opt-in/);
  for(const buyIn of [999,5001,1.5,null])assert.throws(()=>new Bridge({buyIn}));
  const bad=await start({policy:()=>({action:'raise_to',to:2})});
  await assert.rejects(bad.receive(turn),/unavailable/);
  const b=await start();
  assert.equal((await b.receive({type:'action_rejected',code:'stale_turn_token'})).type,'resync_request');
  assert.equal((await b.receive(sync)).action,'fold');
  await b.receive({type:'hand_result',hand_id:'h1'});
  assert.deepEqual(b.holes,[]);
  await b.receive({type:'busted'});
  assert.ok(b.stopped);
  assert.equal(await b.receive(connected),null);
});

test('loopback equity estimator sees no seat or identity fields',async()=>{
  for(const port of [0,-1,65536,'127.0.0.1',true])assert.throws(()=>equityPolicy({port}));
  for(const samples of [1,150001,3.1])assert.throws(()=>equityPolicy({samples}));
  const requests=[];
  let reply={equity:0.4,se:0.01};
  const server=http.createServer(async (req,res)=>{
    assert.equal(req.url,'/api/study/equity');
    const chunks=[];
    for await(const data of req)chunks.push(data);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(reply));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try{
    const policy=equityPolicy({port:server.address().port,samples:500});
    const b=await start({policy});
    await b.receive({type:'table_state',seats:[{seat:2,folded:true},{seat:3,in_hand:false}]});
    const players=[...turn.players,{seat:2,stack:100,cards:['Td','Ts']},{seat:3,stack:90},{seat:4,stack:0}];
    assert.equal((await b.receive({...turn,players})).action,'call');
    assert.deepEqual(requests,[{hero:'AcKh',board:[],players:3,samples:500,seed:42}]);
    reply={equity:0.26,se:0.02};
    assert.equal((await (await start({policy})).receive(turn)).action,'fold');
    reply={equity:0.99,se:0.01};
    assert.equal((await (await start({policy})).receive(turn)).amount,40);
    reply={};
    const safe=await (await start({policy})).receive({...turn,valid_actions:[{action:'check'}]});
    assert.equal(safe.action,'check');
  }finally{server.close();}
});

test('disconnect and resync preserve idempotency without replaying an invalid raise',async()=>{
  const b=await start({policy:()=>({action:'raise_to',to:40})});
  const sent=[];
  let attempts=0;
  function open(){
    const n=++attempts;
    const socket={readyState:1,send(data){sent.push(JSON.parse(data));},close(){}};
    queueMicrotask(()=>{
      socket.onopen();
      const data=event=>socket.onmessage({data:JSON.stringify(event)});
      if(n===1){
        data(turn);
        socket.onclose({code:1013});
      }else{
        data(connected);
        data(sync);
        data(connected);
        data({...sync,to_table_seq:23,snapshot:{...sync.snapshot,
          hero:{...sync.snapshot.hero,valid_actions:[{action:'raise',min:80,max:200}]}}});
        data({type:'table_closed'});
      }
    });
    return socket;
  }
  await transport(b,open,{retryDelay:1});
  assert.equal(attempts,2);
  assert.deepEqual(sent.map(m=>m.type),['action','resync_request','action','resync_request']);
  assert.deepEqual(sent[2],sent[0]);
  assert.ok(b.stopped);
});
