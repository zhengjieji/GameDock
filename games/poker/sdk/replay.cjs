'use strict';

// Extract a player's decision from a completed, structured PokerLab replay.
// Access the selected action only. Ignore later deals and all private metadata.
const streets=['preflop','flop','turn','river'];
const lengths=[0,3,4,5];
const limit=Number.MAX_SAFE_INTEGER;
const chip=(n,min=0,max=limit)=>Number.isSafeInteger(n) && n>=min && n<=max;
const card=s=>typeof s==='string' && /^[2-9TJQKA][shdc]$/.test(s);
const same=(xs,ys)=>Array.isArray(xs) && xs.length===ys.length && ys.every((y,i)=>xs[i]===y);
function requireValid(ok,message='Invalid PokerLab replay prefix'){
  if(!ok)throw TypeError(message);
}
function match(record,fields){
  for(const [k,v] of Object.entries(fields))requireValid(record?.[k]===v);
}
class Seat {
  constructor(stack){
    this.stack=stack;
    this.paid=0;
    this.bet=0;
    this.folded=false;
    this.acted=false;
  }
  get active(){return !this.folded && this.stack>0;}
  pay(event,seat,street,amount,dead=false){
    requireValid(chip(amount,0,this.stack));
    this.stack-=amount;
    this.paid+=amount;
    if(!dead)this.bet+=amount;
    match(event,{street,seat,amount,to:this.bet,all_in:this.stack===0});
  }
}

function posts(events,seats,button,sb,bb,ante){
  requireValid(Array.isArray(events));
  const n=seats.length,small=n===2?button:(button+1)%n,big=(small+1)%n;
  const forced=seats.map((_,i)=>['ante',i,ante]);
  forced.push(['small_blind',small,sb],['big_blind',big,bb]);
  let count=0;
  for(const [kind,i,nominal] of forced){
    const amount=Math.min(seats[i].stack,nominal);
    if(amount){
      match(events[count],{kind});
      seats[i].pay(events[count++],i,'preflop',amount,kind==='ante');
    }
  }
  requireValid(count===events.length);
  return big;
}

function reveal(events,seats,street){
  const live=seats.reduce((a,s)=>a+s.bet,0);
  requireValid(street<3 && seats.filter(s=>s.active).length>=2 && events.length===(live?2:1));
  if(live)match(events[0],{kind:'collect',street:streets[street],seat:null,amount:live,to:0,all_in:false});
  const next=streets[street+1];
  match(events.at(-1),{kind:next,street:next,seat:null,amount:0,to:0,all_in:false});
  for(const seat of seats){seat.bet=0;seat.acted=false;}
}

function allowed(to,seat,legal){
  const cap=seat.bet+seat.stack;
  return to===cap ? legal.all_in===true && legal.call_add<seat.stack :
    chip(legal.min_raise_to,1,to) && legal.max_raise_to===cap && to<cap;
}

function action(event,seat,price,side,legal){
  const {kind,amount,to}=event;
  const call=Math.min(price-seat.bet,seat.stack);
  requireValid(chip(amount,0,seat.stack) && chip(to) && to===seat.bet+amount);
  if(legal){
    match(legal,{check:call===0,call_add:call});
    if(amount===seat.stack)requireValid(legal.all_in===true);
  }
  if(kind==='check')requireValid(!call && !amount);
  else if(kind==='fold')requireValid(call>0 && !amount);
  else if(kind==='call')requireValid(call>0 && call===amount);
  else{
    requireValid(side && kind===(price?'raise':'bet') && to>price);
    requireValid(!legal || allowed(to,seat,legal));
    return {action:'raise_to',to};
  }
  return {action:kind,to:0};
}

function extract(document,frame,amounts){
  const {replay:frames,me:hero}=document;
  requireValid(Array.isArray(frames) && frames.length>=2 && frames.length<=1024 &&
    frames.at(-1).street==='finished','A completed PokerLab replay is required');
  requireValid(chip(frame,1,frames.length-1),'Frame must identify a decision, starting at 1');
  const first=frames[0],initial=first.seats;
  requireValid(Array.isArray(initial) && chip(initial.length,2,9));
  const n=initial.length,roster=initial.map(s=>s.roster_index),viewer=roster.indexOf(hero);
  requireValid(chip(hero,0,8) && roster.every(i=>chip(i,0,8)) && new Set(roster).size===n && viewer>=0);
  const hole=initial[viewer].cards;
  requireValid(Array.isArray(hole) && hole.length===2 && hole[0]!==hole[1] && hole.every(card));
  const {button,sb,bb,ante}=first;
  requireValid(chip(button,0,n-1) && chip(sb,1,1e9) && chip(bb,sb,1e9) && chip(ante,0,1e9));
  const assumed=!('rake_bps' in first || 'rake_cap' in first);
  const rate=assumed?0:first.rake_bps,cap=assumed?0:first.rake_cap;
  requireValid(chip(rate,0,10000) && chip(cap,rate>0?1:0,1e9));
  requireValid(initial.every(s=>chip(s.stack) && chip(s.paid)));
  const stacks=initial.map(s=>s.stack+s.paid);
  requireValid(Math.min(...stacks)>0 && stacks.reduce((a,b)=>a+b,0)<=limit);
  const seats=stacks.map(stack=>new Seat(stack));
  const history=[];
  let after=posts(first.events,seats,button,sb,bb,ante),street=0,board=[];
  for(let j=0;j<frame;j++){
    const current=frames[j];
    match(current,{street:streets[street],button,sb,bb,ante,pot:seats.reduce((v,s)=>v+s.paid,0)});
    if(assumed)requireValid(!('rake_bps' in current || 'rake_cap' in current));
    else match(current,{rake_bps:rate,rake_cap:cap});
    const cards=current.board;
    requireValid(Array.isArray(cards) && cards.length===lengths[street] && cards.every(card));
    requireValid(board.every((c,i)=>c===cards[i]) && new Set([...hole,...cards]).size===cards.length+2);
    board=cards.slice();
    requireValid(Array.isArray(current.seats) && current.seats.length===n);
    for(const [i,{stack,paid,bet,folded}] of seats.entries()){
      const state=folded?'folded':stack?'active':'all_in';
      match(current.seats[i],{roster_index:roster[i],stack,paid,bet,state});
    }
    requireValid(same(current.seats[viewer].cards,hole));
    const side=seats.filter(s=>s.active).length>=2;
    const price=Math.max(street===0 && side?bb:0,...seats.map(s=>s.bet));
    let actor=null;
    for(let step=1;step<=n;step++){
      const i=(after+step)%n,s=seats[i];
      if(s.active && (s.bet<price || (side && !s.acted))){actor=i;break;}
    }
    match(current,{actor});
    const selected=j+1===frame;
    requireValid(!selected || actor===viewer,'Select a frame where it is your turn to act');
    const events=frames[j+1].events,legal=current.legal;
    requireValid(Array.isArray(events));
    requireValid(actor===viewer ? legal && typeof legal==='object' && !Array.isArray(legal) : legal===null);
    if(actor===null){
      reveal(events,seats,street++);
      after=button;
      continue;
    }
    requireValid(selected || events.length===1);
    const event=events[0],seat=seats[actor],move=action(event,seat,price,side,legal);
    if(selected){
      if(move.action==='raise_to')amounts.add(move.to);
      requireValid(amounts.size<=8,'At most eight distinct totals including the original wager');
      for(const total of amounts)requireValid(allowed(total,seat,legal),'Illegal bet or raise total');
    }
    seat.pay(event,actor,streets[street],event.amount);
    if(selected){
      const request={stacks,button,sb,bb,ante,rake_bps:rate,rake_cap:cap,viewer,hole:hole.slice(),board,history};
      if(amounts.size)request.include_to=[...amounts].sort((a,b)=>a-b);
      return {request,original:move,assumed_rake:assumed};
    }
    requireValid(history.length<256,'At most 256 earlier player actions are supported');
    history.push({seat:actor,street:streets[street],...move});
    seat.acted=true;
    seat.folded=move.action==='fold';
    after=actor;
  }
  throw TypeError('Missing decision');
}

function prepareReplay(document,frame,options={}){
  const {include_to=[]}=options;
  requireValid(Array.isArray(include_to) && include_to.every(v=>chip(v,1)),'Invalid include_to');
  const result=extract(document,frame,new Set(include_to));
  const {request}=result;
  for(const flag of ['explain','optimize_sizes','stress','adaptive','response_check']){
    if(!Object.hasOwn(options,flag))continue;
    requireValid(typeof options[flag]==='boolean',flag+' must be a boolean');
    if(options[flag])request[flag]=true;
  }
  for(const [key,min,max] of [['seed',0,limit],['max_samples',1,10000],['budget_ms',1,2000],['training_seed',0,limit]]){
    if(!Object.hasOwn(options,key))continue;
    requireValid(chip(options[key],min,max),'Invalid '+key);
    request[key]=options[key];
  }
  if('training_seed' in request)requireValid(request.adaptive,'training_seed requires adaptive');
  if(request.response_check){
    requireValid(request.board.length>=3 && !request.stress && !request.adaptive,
      'response_check requires a postflop board and no preflop training options');
  }
  return result;
}

module.exports={prepareReplay};
