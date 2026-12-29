'use strict';
// Concurrent private streams, mid-hand reconnects and independent settlements.
// Exercise actual WebSocket PING/PONG and port identity across all 80 seats.
const assert=require('node:assert/strict');
const {request}=require('node:http');
const {once}=require('node:events');
const {createHash,randomBytes}=require('node:crypto');
const {run}=require('./service.cjs');
const {deck,indices,ranker,sum}=require('./equity-oracles.cjs');
const sizes=[2,3,6,9],stakes=[[1,2,0],[2,5,1],[5,10,0],[7,13,2]];
const parallel=(list,fn)=>Promise.all(list.map(fn));

async function subscribe(base,ticket) {
  const key=randomBytes(16).toString('base64');
  const req=request(base+'/api/ws',{agent:false,headers:{Upgrade:'websocket',Connection:'Upgrade',
    'Sec-WebSocket-Version':'13','Sec-WebSocket-Key':key}});
  const upgraded=once(req,'upgrade',{signal:AbortSignal.timeout(8000)});
  req.end();
  const [response,socket,head]=await upgraded;
  assert.equal(response.statusCode,101);
  assert.equal(response.headers['sec-websocket-accept'],
    createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'));
  socket.setTimeout(12000,()=>socket.destroy(new Error('WebSocket stalled')));
  socket.setNoDelay(true);
  const chunks=socket.iterator({destroyOnReturn:false});
  let data=head;
  async function fill(length) {
    while(data.length<length) {
      const chunk=await chunks.next();
      assert(!chunk.done,'Premature WebSocket close');
      data=Buffer.concat([data,chunk.value]);
    }
  }
  function send(code,body) {
    const len=body.length;
    assert(len<65536);
    const prefix=len<126?Buffer.from([128|code,128|len]):Buffer.from([128|code,254,len>>8,len&255]);
    const mask=randomBytes(4);
    socket.write(Buffer.concat([prefix,mask,body.map((x,i)=>x^mask[i%4])]));
  }
  async function next(expected) {
    for(;;) {
      await fill(2);
      assert.equal(data[0]&240,128);
      assert.equal(data[1]&128,0);
      const op=data[0]&15,size=data[1],offset=size===126?4:size===127?10:2;
      await fill(offset);
      const n=size===126?data.readUInt16BE(2):size===127?Number(data.readBigUInt64BE(2)):size;
      assert(n<=4*1024*1024);
      await fill(offset+n);
      const payload=data.subarray(offset,offset+n);
      data=data.subarray(offset+n);
      if(op===9){send(10,payload);continue;}
      assert.equal(op,expected,'Expected frame '+expected+', received '+op);
      return payload;
    }
  }
  send(1,Buffer.from(JSON.stringify(ticket)));
  return {
    read:async()=>(await next(1)).toString(),
    ping:async()=>{
      const payload=randomBytes(16);
      send(9,payload);
      assert.deepEqual(await next(10),payload);
      assert(!socket.destroyed);
      return socket.localPort;
    },
    close:async()=>{
      if(socket.destroyed)return;
      const closed=once(socket,'close');
      send(8,Buffer.from([3,232]));
      socket.resume();
      await closed;
    },
  };
}
function payout(h,holes,survivors) {
  const n=h.seats.length,scores=ranker();
  let winners=indices(n).filter(i=>h.seats[i].state!=='folded');
  assert.equal(winners.length,survivors);
  assert.equal(h.board.length,survivors===1?0:5);
  assert.equal(new Set(winners.map(i=>h.seats[i].paid)).size,1);
  if(winners.length>1) {
    const values=winners.map(i=>scores(holes[i].concat(h.board)));
    winners=winners.filter((_,i)=>values[i]===Math.max(...values));
  }
  const clockwise=i=>(i-h.button-1+n)%n;
  winners.sort((a,b)=>clockwise(a)-clockwise(b));
  const expected=Array(n).fill(0);
  winners.forEach((seat,i)=>{expected[seat]=Math.floor(h.pot/winners.length)+(i<h.pot%winners.length);});
  assert.equal(h.rake,0);
  assert.deepEqual(h.payouts,expected);
}

class Table {
  sockets=[]; tickets=[]; frames=0; replayFrames=0; actions=0;
  constructor(service,n,[sb,bb,ante]) {
    this.service=service; this.n=n; this.seq=n;
    this.cfg={capacity:n,bots:0,sb,bb,ante,min_buy_in:10*bb,max_buy_in:200*bb};
    this.buy=indices(n).map(i=>(80+i*3)*bb);
  }
  async seat() {
    for(const [i,buy_in] of this.buy.entries()) {
      const params=i?{room:this.tickets[0].room}:this.cfg;
      this.tickets.push(await this.service.api(i?'join':'create',{...params,name:'Seat'+i,buy_in}));
    }
    assert.equal(new Set(this.tickets.map(t=>t.token)).size,this.n);
  }
  async open() {
    this.sockets=await parallel(this.tickets,t=>subscribe(this.service.base,t));
    const prior=this.views;
    await this.read();
    if(prior)assert.deepEqual(this.views,prior);
  }
  async close() {
    await parallel(this.sockets,s=>s.close());
    this.sockets=[];
  }
  project(h,viewer,live=false) {
    assert.equal(h.seats.length,this.n);
    assert.equal(h.actor===viewer,h.legal!==null);
    const showdown=h.street==='finished'&&h.seats.filter(s=>s.state!=='folded').length>1;
    assert.equal(h.pot,sum(h.seats.map(s=>s.paid)));
    const seats=h.seats.map((s,i)=>{
      assert.equal(s.roster_index,i);
      assert.equal(s.stack+s.paid,this.opening[i]+h.payouts[i]);
      assert.deepEqual(s.cards,i===viewer||showdown&&s.state!=='folded'?this.holes[i]:[]);
      return {...s,cards:[]};
    });
    const seat=seats[viewer];
    if(live&&h.street!=='finished'&&h.actor!==viewer&&seat.state==='active') {
      const call_add=Math.min(seat.stack,Math.max(...seats.map(s=>s.bet))-seat.bet);
      const acted=h.events.some(e=>e.seat===viewer&&e.street===h.street&&
        ['check','call','bet','raise'].includes(e.kind));
      assert.deepEqual(h.pre_action,{call_add,check:!acted&&call_add===0});
    } else assert.equal(h.pre_action,undefined);
    return {...h,seats,legal:null,pre_action:null};
  }
  async read() {
    const raw=await parallel(this.sockets,s=>s.read());
    this.frames+=raw.length;
    this.views=raw.map(x=>JSON.parse(x));
    const first=this.views[0];
    if(first.hand) {
      const owned=this.views.map((v,i)=>v.hand.seats[i].cards);
      this.holes??=owned;
      const cards=owned.flat().concat(first.hand.board);
      assert(owned.every(c=>c.length===2)&&cards.every(c=>deck.includes(c)));
      assert.equal(new Set(cards).size,cards.length);
    }
    let previous;
    for(const [i,v] of this.views.entries()) {
      assert.equal(v.me,i);assert.equal(v.host,i===0);
      assert.equal(v.room,this.tickets[i].room);assert.equal(v.seq,this.seq);
      assert(!this.tickets.some(t=>raw[i].includes(t.token)));
      // Verify the private quote for this viewer before comparing all
      // public fields across seats. Each seat starts with a different stack.
      const h=v.hand,max=this.cfg.max_buy_in;
      const min=Math.max(this.cfg.min_buy_in,v.players[i].stack+1);
      assert.deepEqual(v.top_up,{min:min<=max?min:null,max,pending:null,revision:0,
        after_hand:!!h&&h.street!=='finished'});
      const projection={...v,me:null,host:false,top_up:null};
      if(h) {
        projection.hand=this.project(h,i,true);
        const visible=new Set(h.board.concat(h.seats.flatMap(s=>s.cards)));
        assert.deepEqual(new Set(raw[i].match(/\b[2-9TJQKA][cdhs]\b/g)),visible);
        projection.replay=v.replay.map(r=>this.project(r,i));
        this.replayFrames+=v.replay.length;
        assert.equal(v.replay.length>0,h.street==='finished');
        assert.deepEqual(h.seats.map(s=>s.stack),v.players.map(s=>s.stack));
      } else assert.deepEqual(v.players.map(s=>s.stack),this.buy);
      if(previous)assert.deepEqual(projection,previous);
      previous=projection;
    }
  }
  async command(i,action,extras={}) {
    const result=await this.service.send(this.tickets[i],action,200,{seq:this.seq,...extras});
    this.seq++;this.actions++;
    await this.read();
    assert.deepEqual(this.views[i],result);
  }
  async start() {
    this.opening=this.views[0].players.map(s=>s.stack);
    this.holes=null;
    await this.command(0,'start');
    const {sb,bb,ante}=this.cfg;
    assert.equal(this.views[0].hand.pot,sb+bb+ante*this.n);
  }
  async raise() {
    const who=this.views[0].hand.actor,legal=this.views[who].hand.legal,to=this.cfg.bb*2;
    assert.equal(legal.min_raise_to,to);
    assert(to<=legal.max_raise_to);
    const args={to,seq:this.seq};
    await this.service.send(this.tickets[(who+1)%this.n],'raise_to',409,args);
    await this.command(who,'raise_to',{to});
    await this.service.send(this.tickets[who],'raise_to',409,args);
  }
  async finish(survivors) {
    for(let i=0;i<5*this.n;i++) {
      const h=this.views[0].hand;
      if(h.street==='finished') {
        payout(h,this.holes,survivors);
        assert.equal(sum(this.views[0].players.map(s=>s.stack)),sum(this.buy));
        return;
      }
      const who=h.actor,legal=this.views[who].hand.legal;
      const call=Math.max(...h.seats.map(s=>s.bet))-h.seats[who].bet;
      assert.equal(legal.call_add,call);assert.equal(legal.check,call===0);
      const fold=h.seats.filter(s=>s.state!=='folded').length>survivors;
      assert(!fold||call>0);
      await this.command(who,fold?'fold':call?'call':'check');
    }
    assert.fail('Hand did not settle');
  }
}
async function exercise(service) {
  const health=await service.api('health');
  const tables=stakes.flatMap(b=>sizes.map(n=>new Table(service,n,b)));
  const all=fn=>parallel(tables,fn),counts=[];
  async function ping() {
    const ports=await parallel(tables.flatMap(t=>t.sockets),s=>s.ping());
    counts.push(new Set(ports).size);
    assert.equal(counts.at(-1),80);
  }
  await all(t=>t.seat());
  assert.equal(new Set(tables.map(t=>t.tickets[0].room)).size,16);
  try {
    await all(t=>t.open()); await ping();
    await all(t=>t.start()); await all(t=>t.raise()); await ping();
    await all(t=>t.close());
    await all(t=>t.open()); await ping();
    await all(t=>t.finish(t.n));
    for(const survivors of [1,2]) {
      await all(t=>t.start()); await all(t=>t.finish(survivors));
    }
    await ping();
  } finally {
    await all(t=>t.close());
  }
  assert.deepEqual(await service.api('health'),health);
  console.log('PASS 16 tables, 48 settlements, 80 reconnects',JSON.stringify({
    simultaneous_pongs:counts,actions:sum(tables.map(t=>t.actions)),ws_snapshots:sum(tables.map(t=>t.frames)),
    replay_projections:sum(tables.map(t=>t.replayFrames)),
  }));
}
if(require.main===module)run(exercise);
