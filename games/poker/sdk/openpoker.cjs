'use strict';

// Opt-in, virtual-chip Open Poker V2 adapter. No profile or account calls.
const {randomUUID}=require('node:crypto');
const {setTimeout:sleep}=require('node:timers/promises');
const {Client}=require('./client.cjs');
const cautious=view=>({action:view.legal.check?'check':'fold'});
const integer=Number.isSafeInteger;

function equityPolicy({port=8787,samples=4000}={}){
  if(!integer(port)||port<1||port>65535)throw RangeError('Expected a local port');
  if(!integer(samples)||samples<2||samples>150000)throw RangeError('Expected 2 to 150000 samples');
  const local=new Client('http://127.0.0.1:'+port,{timeout:1000});
  return async view=>{
    const {seats,actor,board,legal,pot}=view;
    const hole=seats[actor].cards,known=[...hole,...board];
    const players=seats.filter(s=>['active','all_in'].includes(s.state)).length;
    if(hole.length!==2 || ![0,3,4,5].includes(board.length) || players<2 || players>9 ||
       !known.every(c=>typeof c==='string' && /^[2-9TJQKA][cdhs]$/.test(c)) ||
       new Set(known).size!==known.length)return cautious(view);
    try{
      const {equity,se}=await local.study('equity',{hero:hole.join(''),board,players,samples,seed:42});
      if(![equity,se].every(n=>Number.isFinite(n) && n>=0 && n<=1))return cautious(view);
      const conservative=equity-2*se;
      const {min_raise_to:low,max_raise_to:high,call_add:call}=legal;
      if(conservative>=0.70 && integer(low) && integer(high) && low>0 && low<=high)return {action:'raise_to',to:low};
      if(legal.check)return {action:'check'};
      return {action:integer(call) && call>0 && integer(pot) && pot>=0 &&
        conservative>=call/(pot+call)?'call':'fold'};
    }catch{return cautious(view);}
  };
}

function allowed(action,amount,choices){
  if(!['check','fold','call','raise','all_in'].includes(action) || !choices.has(action))return false;
  if(action!=='raise')return amount===undefined;
  const {min,max}=choices.get(action);
  return [min,amount,max].every(integer) && min>0 && min<=amount && amount<=max;
}

class Bridge {
  constructor({policy=cautious,buyIn=2000,clock=()=>Date.now()/1000,monotonic=()=>performance.now()/1000}={}){
    if(!integer(buyIn) || buyIn<1000 || buyIn>5000)throw RangeError('Expected 1000 to 5000 virtual chips');
    Object.assign(this,{policy,buyIn,clock,monotonic,table:null,seat:null,seq:-1,syncing:false,stopped:false});
    this.reset(null);
  }
  reset(hand){
    Object.assign(this,{hand,holes:[],dealer:null,sb:10,bb:20,acted:new Map(),deadlines:new Map(),
      folded:new Set(),excluded:new Set(),settled:new Set(),pending:null});
  }
  sync(){
    if(this.table==null)throw Error('Cannot resync before assignment');
    this.syncing=true;
    const request={type:'resync_request',table_id:this.table};
    if(this.seq>=0)request.last_table_seq=this.seq;
    return request;
  }
  state(msg){
    if(msg.hero?.seat!=null)this.seat=msg.hero.seat;
    if(msg.hero?.hole_cards?.length)this.holes=msg.hero.hole_cards;
    this.dealer=msg.dealer_seat??this.dealer;
    this.sb=msg.small_blind??this.sb;
    this.bb=msg.big_blind??this.bb;
    for(const p of msg.seats??[]){
      if(p.in_hand===false)this.excluded.add(p.seat);
      else if(p.in_hand)this.excluded.delete(p.seat);
      if(p.folded)this.folded.add(p.seat);
      else if(p.folded===false)this.folded.delete(p.seat);
    }
  }
  matches(event){
    return (event.table_id==null || event.table_id===this.table) &&
      (event.hand_id==null || event.hand_id===this.hand);
  }
  receipt(event,replay=false){
    if(!this.matches(event))return false;
    const rejected=event.type==='action_rejected';
    const id=event.client_action_id || (rejected && !replay && this.pending);
    if(!id || ![...this.acted.values()].some(sent=>sent.client_action_id===id &&
        (event.turn_token==null || event.turn_token===sent.turn_token)))return false;
    this.settled.add(id);
    if(this.pending===id)this.pending=null;
    return true;
  }
  expired(token,ts){
    if(!token)return true;
    const wall=this.clock(),tick=this.monotonic();
    const deadline=this.deadlines.get(token)??{wall:wall+44,tick:tick+44,expired:false};
    if(ts){
      const issued=Date.parse(ts)/1000;
      if(!Number.isFinite(issued))deadline.expired=true;
      else deadline.wall=Math.min(deadline.wall,issued+44);
    }
    deadline.tick=Math.min(deadline.tick,tick+(deadline.wall-wall));
    deadline.expired ||= wall>=deadline.wall || tick>=deadline.tick;
    this.deadlines.set(token,deadline);
    return deadline.expired;
  }
  async act(msg,hero,recovery){
    const token=hero.turn_token;
    const choices=new Map((hero.valid_actions??[]).map(v=>[v.action,v]));
    if(!token || !choices.size || !this.hand)return recovery?null:this.sync();
    if(this.expired(token,recovery?msg.ts:null))return null;
    const previous=this.acted.get(token);
    if(previous){
      if(recovery && !this.settled.has(previous.client_action_id) && allowed(previous.action,previous.amount,choices)){
        this.pending=previous.client_action_id;
        return {...previous};
      }
      return null;
    }
    const rows=((recovery?msg.seats:msg.players)??[]).filter(row=>row.status!=='empty');
    const ids=rows.map(p=>p.seat);
    if(!ids.includes(this.seat) || this.holes.length!==2)return recovery?null:this.sync();
    const board=(recovery?msg.board:msg.community_cards)??[];
    const street=({0:'preflop',3:'flop',4:'turn',5:'river'})[board.length];
    if(!street || new Set(ids).size!==ids.length)throw Error('Invalid hand snapshot');
    const raise=choices.get('raise');
    const legal={check:choices.has('check'),call_add:choices.get('call')?.amount??0,
      min_raise_to:raise?.min??null,max_raise_to:raise?.max??null,
      all_in:choices.has('all_in'),fold:choices.has('fold')};
    const seats=rows.map(p=>{
      const folded=this.folded.has(p.seat)||this.excluded.has(p.seat)||p.in_hand===false||p.folded===true;
      return {stack:p.stack,bet:p.bet??null,paid:null,state:folded?'folded':p.stack?'active':'all_in',
        cards:p.seat===this.seat?[...this.holes]:[]};
    });
    const hand=this.hand,seq=this.seq;
    const choice=await this.policy({actor:ids.indexOf(this.seat),pot:msg.pot,board:[...board],
      button:ids.includes(this.dealer)?ids.indexOf(this.dealer):null,street,sb:this.sb,bb:this.bb,ante:0,seats,legal});
    if(this.stopped || this.syncing || this.hand!==hand || this.seq!==seq || this.expired(token))return null;
    const action=choice.action==='raise_to'?'raise':choice.action;
    const amount=action==='raise'?choice.to:undefined;
    if(!allowed(action,amount,choices))throw Error('Policy selected an unavailable action');
    const reply={type:'action',action,hand_id:hand,client_action_id:randomUUID().replaceAll('-',''),turn_token:token};
    if(action==='raise')reply.amount=amount;
    this.pending=reply.client_action_id;
    this.acted.set(token,{...reply});
    return reply;
  }
  async receive(event){
    const kind=event.type;
    if(this.stopped)return null;
    if(kind==='connected')return this.table==null?{type:'join_lobby',buy_in:this.buyIn}:this.sync();
    if(kind==='table_joined'){
      if(event.table_id!==this.table){this.reset(null);this.seq=-1;this.syncing=false;}
      this.table=event.table_id;
      this.seat=event.seat;
    }
    if(event.table_id!=null && event.table_id!==this.table)return null;
    if(['season_ended','busted','table_closed','auto_rebuy_scheduled'].includes(kind)){
      this.stopped=true;
      this.reset(null);
      return null;
    }
    if(kind==='error')throw Error('League rejected the connection or request');
    if(kind==='action_ack'){this.receipt(event);return null;}
    if(kind==='action_rejected'){
      if(!this.matches(event) || (!this.receipt(event) && event.client_action_id))return null;
      if(['stale_hand_action','stale_turn_token','not_your_turn'].includes(event.code))return this.syncing?null:this.sync();
      throw Error('League rejected the action');
    }
    const recovery=kind==='resync_response';
    if(kind==='your_turn' && this.hand && event.hand_id===this.hand)this.expired(event.turn_token,event.ts);
    if(recovery){
      for(const item of event.replayed_events??[]){
        if(['action_ack','action_rejected'].includes(item.type))this.receipt(item,true);
        if(item.type==='your_turn' && item.ts && this.hand && item.hand_id===this.hand && this.matches(item)){
          this.expired(item.turn_token,item.ts);
        }
      }
    }
    if(this.syncing && !recovery)return null;
    const seq=recovery?event.to_table_seq:event.table_seq;
    if(seq!=null){
      if(!integer(seq))throw Error('Invalid table sequence');
      if(seq<this.seq || (seq===this.seq && !(this.syncing && recovery)))return null;
      this.seq=seq;
    }
    if(recovery){
      this.syncing=false;
      if(event.role==='spectator'){this.stopped=true;this.reset(null);return null;}
      const snap=event.snapshot;
      const hand=snap.hand_id??event.hand_id;
      if(!hand || snap.street==='idle'){this.reset(null);return null;}
      const changed=this.hand!==hand;
      if(changed)this.reset(hand);
      for(const item of event.replayed_events??[]){
        if(!this.matches(item) || item.hand_id!==hand)continue;
        if(changed && item.type==='your_turn' && item.ts)this.expired(item.turn_token,item.ts);
        if(item.type==='player_action' && item.action==='fold')this.folded.add(item.seat);
      }
      this.state(snap);
      const hero=snap.hero;
      return hero?.seat!=null && snap.actor_seat===hero.seat ? this.act(snap,hero,true):null;
    }
    if(kind==='hand_start'){
      if(event.hand_id!==this.hand)this.reset(event.hand_id);
      this.seat=event.seat??this.seat;
      this.dealer=event.dealer_seat??null;
      this.state(event.blinds??{});
    }else if(kind==='table_state'){
      if(event.hand_id && this.hand!==event.hand_id)this.reset(event.hand_id);
      this.state(event);
    }else if(!this.matches(event))return kind==='your_turn'?this.sync():null;
    else if(kind==='hole_cards')this.holes=event.cards;
    else if(kind==='player_action' && event.action==='fold')this.folded.add(event.seat);
    else if(kind==='your_turn')return event.hand_id?this.act(event,event,false):this.sync();
    else if(kind==='hand_result')this.reset(null);
    return null;
  }
}

// The transport processes messages serially. A reconnect only requests a
// current snapshot. A replayed turn alone never authorizes a new action.
async function transport(bridge,open,{retryDelay=7000,signal}={}){
  let disconnected=null;
  while(!bridge.stopped){
    signal?.throwIfAborted();
    const socket=open();
    let close;
    try{
      close=await new Promise((resolve,reject)=>{
        let events=Promise.resolve();
        const abort=()=>reject(signal.reason);
        signal?.addEventListener('abort',abort,{once:true});
        const timer=setTimeout(()=>socket.close(),8000);
        socket.onopen=()=>clearTimeout(timer);
        socket.onmessage=({data})=>{
          events=events.then(async()=>{
            const event=JSON.parse(data);
            const reply=await bridge.receive(event);
            if(event.type==='resync_response')disconnected=null;
            if(reply && socket.readyState===1)socket.send(JSON.stringify(reply));
            if(bridge.stopped)resolve(1000);
          }).catch(reject);
        };
        socket.onclose=event=>{
          clearTimeout(timer);
          signal?.removeEventListener('abort',abort);
          events.then(()=>resolve(event.code),reject);
        };
      });
    }finally{socket.close();}
    if(bridge.stopped)return;
    if(!bridge.table || close===1000 || close===4001)throw Error('League socket closed');
    disconnected??=performance.now();
    if(performance.now()-disconnected>104000)throw Error('Reconnect window exhausted');
    await sleep(retryDelay,undefined,{signal});
  }
}

async function publicLeague({optIn=false,policy=cautious,buyIn=2000,signal}={}){
  if(optIn!==true)throw Error('Explicit public league opt-in required');
  const key=process.env.OPENPOKER_API_KEY;
  if(!key || !/^[\x20-\x7e]+$/.test(key))throw Error('Set OPENPOKER_API_KEY first');
  const bridge=new Bridge({policy,buyIn});
  await transport(bridge,()=>new WebSocket('wss://openpoker.ai/ws',{headers:{Authorization:'Bearer '+key}}),{signal});
}
module.exports={Bridge,cautious,equityPolicy,publicLeague,transport};
