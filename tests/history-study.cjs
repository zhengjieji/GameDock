// node tests/history-study.cjs [--offline]. Live tests only use a private
// loopback service and real finished hands, with no game or account fixtures.
'use strict';
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const vm=require('node:vm');
const context={window:{}};
vm.runInNewContext(readFileSync('apps/web/history-study.js','utf8'),context);
const prepare=(...args)=>structuredClone(context.window.historyStudy.prepare(...args));
const {replay,me}=JSON.parse(readFileSync('docs/examples/BB-replay.json','utf8'));
const move=(seat,street,action,to=0)=>({seat,street,action,to});
const prior=[move(0,'preflop','raise_to',5),move(1,'preflop','call'),
  move(1,'flop','check'),move(0,'flop','raise_to',5),move(1,'flop','call'),
  move(1,'turn','check'),move(0,'turn','raise_to',10),move(1,'turn','call')];
const sample={request:{stacks:[200,200],button:0,sb:1,bb:2,ante:0,rake_bps:0,rake_cap:0,
  viewer:1,hole:['7d','5h'],board:replay[11].board,history:prior},
  original:{action:'raise_to',to:20},assumedRake:true};
assert.deepEqual(prepare(replay,11,me),sample);
for(const [i,f] of replay.entries()){
  const packet=prepare(replay,i,me);
  assert.equal(!!packet,!!f.legal);
  if(packet){
    assert.deepEqual(packet.request.board,f.board);
    const count=replay.slice(0,i).filter(h=>h.actor!==null).length;
    assert.deepEqual(packet.request.history,prior.slice(0,count));
  }
}
// The hand's index is local to this deal, even if seats in the room are empty.
const sparse=structuredClone(replay);
for(const f of sparse){
  f.seats[0].roster_index=2;
  f.seats[1].roster_index=8;
}
assert.deepEqual(prepare(sparse,11,8),sample);
assert.equal(prepare(sparse,11,1),null);
const priced=replay.map(f=>({...f,rake_bps:450,rake_cap:7}));
assert.deepEqual(prepare(priced,11,me),{...sample,assumedRake:false,request:{
  ...sample.request,rake_bps:450,rake_cap:7}});
for(const pos of [-1,.5,Infinity,'11',replay.length-1,replay.length])assert.equal(prepare(replay,pos,me),null);
for(const spectator of [-1,null,0,2,9,'1'])assert.equal(prepare(replay,11,spectator),null);
assert.equal(prepare(null,1,me),null);
assert.equal(prepare(replay.slice(0,12),11,me),null);
assert.equal(prepare(replay.slice(3),8,me),null);
for(const tamper of [
  h=>h[0].events.reverse(),
  h=>h[0].events[0].amount++,
  h=>h[0].seats[0].stack=Number.MAX_SAFE_INTEGER,
  h=>h[0].seats[1].roster_index=0,
  h=>h[0].seats[0].paid=-1,
  h=>h[0].button=1,
  h=>h[0].bb=0,
  h=>h[1].events[0].seat=1,
  h=>h[1].events[0].kind='bet',
  h=>h[1].events[0].to++,
  h=>h[1].events.push({...h[1].events[0]}),
  h=>h[1].seats[1].roster_index=7,
  h=>h[1].seats[1].cards.reverse(),
  h=>h[1].legal.call_add++,
  h=>h[2].events[0].all_in=true,
  h=>h[2].actor=0,
  h=>h[3].events[0].amount++,
  h=>h[3].events[1].kind='river',
  h=>h[3].seats[0].bet=5,
  h=>h[3].seats[1].paid++,
  h=>h[3].seats[0].stack--,
  h=>h[4].seats[1].state='folded',
  h=>h[4].events=[],
  h=>h[4].street='turn',
  h=>h[5].bb++,
  h=>h[5].pot++,
  h=>h[6].events[0].amount--,
  h=>h[7].events.reverse(),
  h=>h[7].events[1].to=1,
  h=>h[8].seats.reverse(),
  h=>h[9].events[0].street='flop',
  h=>h[10].ante=1,
  h=>h[11].board.reverse(),
  h=>h[11].board[4]=h[11].board[0],
  h=>h[11].board[4]=h[11].seats[1].cards[1],
  h=>h[11].board[4]='XX',
  h=>h[11].legal=null,
  h=>h[11].legal.min_raise_to=21,
  h=>h[11].rake_bps=500,
  h=>h.forEach(f=>{f.rake_bps=450;f.rake_cap=0;}),
  h=>h.forEach(f=>{f.rake_bps=10001;f.rake_cap=7;}),
  h=>h[12].events[0].kind='call',
  h=>h[12].events[0].to=1,
  h=>h[12].events[0].amount++,
  h=>h[12].events[0].street='turn',
  h=>h[12].events[0].all_in=true,
  h=>h[12].events.unshift({...h[12].events[0],seat:0}),
  h=>{h[12].events=[];h[12].log=['Seat 2 bets 20'];},
  h=>h.splice(6,1)
]){
  const modified=structuredClone(replay);
  tamper(modified);
  assert.equal(prepare(modified,modified.length-4,me),null,String(tamper));
}

// Getters fail on read, even if the value would not reach the final JSON.
const sealed=structuredClone(replay),reads=[];
function forbidden(obj,field){
  Object.defineProperty(obj,field,{get(){reads.push(field);throw Error('private field');}});
}
for(const f of sealed.slice(0,12)){
  for(const key of ['log','payouts','rake','token'])forbidden(f,key);
  for(const s of f.seats){
    for(const key of ['name','kind','token','rank'])forbidden(s,key);
    if(s.roster_index!==me)forbidden(s,'cards');
  }
}
for(const key of Object.keys(sealed[12]))if(key!=='events')forbidden(sealed[12],key);
forbidden(sealed[12].events[0],'note');
forbidden(sealed[12].events,1);
for(let j=13;j<sealed.length;j++)forbidden(sealed,j);
assert.deepEqual(prepare(sealed,11,me),sample);
assert.deepEqual(reads,[]);
console.log('HISTORY OFFLINE OK · legacy rake, sparse roster, tamper rejection and private-field guards');

async function live(base){
  let hands=0,decisions=0;
  const versions=new Set();
  async function api(route,data,ticket){
    const headers=ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{};
    if(data)headers['Content-Type']='application/json';
    const response=await fetch(base+'/api/'+route,{method:data?'POST':'GET',headers,
      body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(5000)});
    assert.ok(response.ok,route+' returned HTTP '+response.status);
    return response.json();
  }
  async function table(stacks,sb,bb,ante,rake_bps=0,rake_cap=0){
    const host=await api('create',{name:'Button',capacity:stacks.length,bots:0,
      sb,bb,ante,rake_bps,rake_cap,min_buy_in:bb,max_buy_in:1000,buy_in:stacks[0]});
    const tickets=[host];
    for(const buy_in of stacks.slice(1)){
      tickets.push(await api('join',{room:host.room,name:'Player'+tickets.length,buy_in}));
    }
    async function state(i){return api('state',undefined,tickets[i]);}
    async function play(moves,button=0,initial=stacks){
      await api('command',{seq:(await state(0)).seq,action:'start'},host);
      const expected=[];
      for(const [seat,kind,allInTo] of moves){
        const {seq,hand}=await state(seat);
        assert.equal(hand.actor,seat,hand.street+' '+kind);
        const opening=typeof kind==='number';
        // The scripted amounts determine the expected action, independent of
        // the recorded event kind. An all-in without a raise target is a call.
        const action=opening||allInTo?'raise_to':kind==='all_in'?'call':kind;
        expected.push(move(seat,hand.street,action,opening?kind:allInTo||0));
        await api('command',{seq,...(opening?{action:'raise_to',to:kind}:{action:kind})},tickets[seat]);
      }
      let last;
      for(let viewer=0;viewer<tickets.length;viewer++){
        const {me,replay,hand}=await state(viewer);
        assert.equal(hand.street,'finished');
        assert.equal(replay.at(-1).street,'finished');
        const hole=replay[0].seats[viewer].cards,assumedRake=!Object.hasOwn(replay[0],'rake_bps');
        versions.add(assumedRake?'legacy':'explicit');
        let count=0;
        for(const [i,f] of replay.entries()){
          const got=prepare(replay,i,me);
          if(f.actor===viewer){
            const {action,to}=expected[count];
            assert.deepEqual(got,{request:{stacks:initial,button,sb,bb,ante,
              rake_bps:assumedRake?0:rake_bps,rake_cap:assumedRake?0:rake_cap,
              viewer,hole,board:f.board,history:expected.slice(0,count)},
              original:{action,to},assumedRake},'hand '+hands+' frame '+i+' actor '+viewer);
            decisions++;
          }else assert.equal(got,null);
          if(f.actor!==null)count++;
        }
        assert.equal(count,expected.length);
        last=replay;
      }
      hands++;
      return last;
    }
    return play;
  }
  const hu=await table([201,136],5,10,1,500,5);
  const normal=await hu([[0,25],[1,'call'],[1,'check'],[0,13],[1,39],[0,'call'],
    [1,'check'],[0,'check'],[1,40],[0,'fold']]);
  assert.equal(normal.at(-1).rake,5);
  assert.deepEqual(normal.find(f=>f.street==='river').events.map(e=>e.kind),['river']);
  const rotate=await table([100,100,100],2,4,0);
  await rotate([[0,'fold'],[1,'fold']]);
  await rotate([[1,'fold'],[2,'fold']],1,[100,98,102]);
  const pots=await table([100,45,150,190],2,5,1,300,5);
  const side=await pots([[3,17],[0,'call'],[1,'all_in',44],[2,'call'],[3,'call'],[0,'call'],
    [2,'check'],[3,33],[0,'all_in',55],[2,'call'],[3,'call'],
    [2,'check'],[3,17],[2,'call'],[2,'check'],[3,55],[2,'all_in']]);
  const actions=side.flatMap(f=>f.events);
  assert.ok(actions.some(e=>e.kind==='call'&&e.all_in&&e.amount===33));
  assert.ok(actions.some(e=>e.kind==='return'&&e.amount===22));
  assert.ok(actions.some(e=>e.kind==='payout'&&e.pot_index===2));
  const short=await table([120,12,10,500,125,140],5,10,8);
  const blinds=await short([[3,'call'],[4,'fold'],[5,30],[0,'fold'],[3,'call'],
    [3,'check'],[5,'check'],[3,'all_in',462],[5,'fold']]);
  assert.deepEqual(blinds[0].events.slice(-2).map(e=>e.amount),[4,2]);
  const ante=await table([100,4,100,110,120,130,140,150,160],2,4,4);
  const nine=await ante([[3,'fold'],[4,'fold'],[5,'fold'],[6,'fold'],[7,'fold'],[8,'fold'],
    [0,'call'],[2,'check'],[2,20],[0,'fold']]);
  assert.ok(!nine[0].events.some(e=>e.kind==='small_blind'));
  const shortBB=await table([100,10],2,10,6);
  const only=await shortBB([[0,'call']]);
  assert.equal(only[1].events[0].amount,2);
  console.log('HISTORY LIVE OK ·',hands,'completed hands,',decisions,'decisions, rake',Array.from(versions).join(','));
}

if(!process.argv.includes('--offline'))(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('POKERLAB_')));
  const service=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true,env});
  try{
    const [line]=await once(service.stdout,'data');
    const base=String(line).trim().split(/\s+/)[1];
    assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
    await live(base);
  }finally{service.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
