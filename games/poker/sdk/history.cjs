'use strict';

// Offline display import. Never retain source player names or hidden hole cards.
function check(ok,message='Unsupported or inconsistent hand history'){
  if(!ok)throw TypeError(message);
}
function chips(raw,scale){
  check(Number.isSafeInteger(scale) && scale>0,'Use a positive integer chip scale');
  const value=String(raw).replace(/^[$€£]/,'');
  check(value.length<=64 && /^\d+(?:\.\d+)?$/.test(value),'Invalid chip value');
  const [whole,fraction='']=value.split('.');
  const amount=BigInt(whole+fraction)*BigInt(scale),denominator=10n**BigInt(fraction.length);
  check(amount%denominator===0n && amount/denominator<=BigInt(Number.MAX_SAFE_INTEGER),'Use an exact integer chip scale');
  return Number(amount/denominator);
}
function cards(text){
  const raw=text.replaceAll(' ','');
  check(/^(?:[2-9TJQKA][cdhs])+$/.test(raw));
  return raw.match(/../g);
}
const same=(a,b)=>a.length===b.length && a.every((v,i)=>b[i]===v);
const samePair=(a,b)=>a.length===2 && b.length===2 && a.every(c=>b.includes(c));
const sum=values=>values.reduce((a,b)=>a+b,0);

class Replay {
  constructor(stacks,button,sb,bb,ante=0){
    check(stacks.length>=2 && stacks.length<=9 && stacks.every(n=>n>0) && Number.isSafeInteger(sum(stacks)));
    check(button>=0 && button<stacks.length && sb>0 && sb<=bb);
    Object.assign(this,{button,sb,bb,ante,frames:[],board:[],log:[],shown:new Map(),hero:null});
    this.seats=stacks.map((stack,i)=>({name:'Seat '+(i+1),kind:'human',roster_index:i,stack,
      state:'active',paid:0,bet:0,cards:[]}));
  }
  get pot(){return sum(this.seats.map(s=>s.paid));}
  get high(){return Math.max(...this.seats.map(s=>s.bet));}
  pay(index,value,dead=false){
    const seat=this.seats[index];
    check(seat.state==='active' && value>=0 && value<=seat.stack);
    seat.stack-=value;
    seat.paid+=value;
    if(!dead)seat.bet+=value;
    if(!seat.stack)seat.state='all_in';
  }
  frame(line,payouts=null,rake=0){
    this.log.push(line);
    const street=({0:'preflop',3:'flop',4:'turn',5:'river'})[this.board.length];
    this.frames.push({seats:structuredClone(this.seats),button:this.button,actor:null,board:[...this.board],
      street:payouts===null?street:'finished',pot:this.pot,sb:this.sb,bb:this.bb,ante:this.ante,legal:null,
      log:[line],payouts:payouts??Array(this.seats.length).fill(0),rake});
  }
  start(){
    const n=this.seats.length,small=n===2?this.button:(this.button+1)%n;
    if(this.ante)for(const [i,seat] of this.seats.entries())this.pay(i,Math.min(this.ante,seat.stack),true);
    for(const [i,blind] of [[small,this.sb],[(small+1)%n,this.bb]]){
      const value=Math.min(this.seats[i].stack,blind);
      if(value)this.pay(i,value);
    }
    this.frame('Forced bets');
  }
  refund(expected){
    const order=this.seats.slice().sort((a,b)=>a.paid-b.paid);
    const seat=order.at(-1),i=seat.roster_index,value=seat.paid-order.at(-2).paid;
    check(!expected || same(expected,[i,value]),'Incorrect uncalled return');
    if(value){
      check(seat.state!=='folded');
      seat.stack+=value;
      seat.paid-=value;
      seat.bet=Math.max(0,seat.bet-value);
      seat.state='active';
      this.frame('Seat '+(i+1)+' gets '+value+' uncalled chips back');
    }
  }
  closeRound(){
    const active=this.seats.filter(s=>s.state==='active');
    check(new Set(active.map(s=>s.bet)).size<=1,'Unfinished betting round');
    this.refund();
  }
  deal(dealt){
    this.closeRound();
    check(dealt.length===(this.board.length?1:3) && this.board.length<5);
    this.board.push(...dealt);
    for(const seat of this.seats)seat.bet=0;
    this.frame('Board '+dealt.join(' '));
  }
  act(i,move,amount){
    const seat=this.seats[i];
    check(seat.state==='active');
    this.frames.at(-1).actor=i;
    if(move==='folds')seat.state='folded';
    else if(move==='checks')check(seat.bet===this.high);
    else if(move==='calls'){
      check(amount===Math.min(this.high-seat.bet,seat.stack) && amount>0);
      this.pay(i,amount);
    }else{
      check(move==='raises to' && amount>this.high);
      this.pay(i,amount-seat.bet);
    }
    this.frame('Seat '+(i+1)+' '+move+(amount===undefined?'':' '+amount));
  }
  finish({payouts,rake,final}={}){
    this.closeRound();
    const live=this.seats.filter(s=>s.state!=='folded');
    check(live.length===1 || this.board.length===5,'Expected a completed hand');
    if(final){
      check(final.length===this.seats.length);
      payouts=final.map((n,i)=>n-this.seats[i].stack);
      rake=this.pot-sum(payouts);
    }else if(!payouts){
      check(live.length===1,'PHH showdown requires finishing_stacks');
      payouts=this.seats.map(s=>live.includes(s)?this.pot:0);
      rake=0;
    }
    check(rake>=0 && sum(payouts)+rake===this.pot && sum(payouts)>0,'Unbalanced payouts');
    const known=[...this.board];
    for(const [i,seat] of this.seats.entries()){
      const award=payouts[i];
      check(award>=0 && (!award || live.includes(seat)));
      seat.stack+=award;
      seat.bet=0;
      if(seat.stack && live.includes(seat))seat.state='active';
      if(live.length>1 && live.includes(seat) && this.shown.has(i)){
        const pair=this.shown.get(i);
        check(!seat.cards.length || samePair(seat.cards,pair));
        seat.cards=pair;
      }
      check([0,2].includes(seat.cards.length));
      known.push(...seat.cards);
    }
    check(new Set(known).size===known.length,'Duplicate card');
    this.frame('Settlement',payouts,rake);
    const hand={...this.frames.at(-1),log:[...this.log],timeout_ready:false};
    return {hand_no:1,me:this.hero,sb:this.sb,bb:this.bb,ante:this.ante,hand,replay:this.frames};
  }
}

// PHH uses top-level TOML keys. Read flat arrays and quoted actions without
// evaluating input or rounding decimals before conversion to chips.
function phhFields(text){
  check(typeof text==='string' && text.length<2**20);
  const fields=Object.create(null);
  let i=0;
  function skip(){
    while(i<text.length){
      if(/\s/.test(text[i]))i++;
      else if(text[i]==='#'){
        const end=text.indexOf('\n',i);
        i=end<0?text.length:end;
      }else break;
    }
  }
  function atom(){
    skip();
    const q=text[i],start=i;
    if(q==='"'||q==="'"){
      i++;
      while(i<text.length && text[i]!==q){
        if(q==='"' && text[i]==='\\')i++;
        i++;
      }
      check(i<text.length);
      i++;
      return q==='"'?JSON.parse(text.slice(start,i)):text.slice(start+1,i-1);
    }
    while(i<text.length && !/[\s,\]#]/.test(text[i]))i++;
    check(i>start);
    return text.slice(start,i);
  }
  for(skip();i<text.length;skip()){
    const key=/^([A-Za-z0-9_-]+)[ \t]*=[ \t]*/.exec(text.slice(i));
    check(key && !Object.hasOwn(fields,key[1]),'Expected a flat PHH document');
    i+=key[0].length;
    if(text[i]==='['){
      const values=[];
      i++;skip();
      while(text[i]!==']'){
        values.push(atom());
        skip();
        if(text[i]===']')break;
        check(text[i]===',');
        i++;skip();
      }
      i++;
      fields[key[1]]=values;
    }else fields[key[1]]=atom();
    while(/[ \t\r]/.test(text[i]))i++;
    check(i===text.length || text[i]==='\n' || text[i]==='#');
  }
  return fields;
}

function fromPhh(text,{hero=null,scale=1}={}){
  const data=phhFields(text);
  check(data.variant==='NT','Expected PHH NT');
  const values=key=>data[key].map(v=>chips(v,scale));
  const stacks=values('starting_stacks'),n=stacks.length,antes=values('antes'),blinds=values('blinds_or_straddles');
  check(antes.length===n && blinds.length===n && new Set(antes).size===1 && !blinds.slice(2).some(Boolean));
  check(hero===null || (Number.isInteger(hero) && hero>=0 && hero<n));
  const r=new Replay(stacks,n-1,blinds[0],blinds[1],antes[0]);
  r.hero=hero;
  const holes=new Map();
  function player(token){
    check(/^p[1-9]$/.test(token) && Number(token[1])<=n);
    return Number(token[1])-1;
  }
  check(Array.isArray(data.actions) && data.actions.length<=1024);
  for(const raw of data.actions){
    const line=raw.split('#',1)[0].trim();
    if(!line)continue;
    const tokens=line.split(/\s+/),[p,move,value,pair]=tokens;
    if(p==='d' && move==='dh'){
      check(tokens.length===4 && !r.frames.length);
      const i=player(value);
      if(pair!=='????'){
        const dealt=cards(pair);
        check(dealt.length===2 && !holes.has(i));
        holes.set(i,dealt);
        if(i===hero)r.seats[i].cards=dealt;
      }
      continue;
    }
    if(!r.frames.length)r.start();
    if(p==='d' && move==='db' && tokens.length===3){r.deal(cards(value));continue;}
    const i=player(p);
    if(move==='f' && tokens.length===2)r.act(i,'folds');
    else if(move==='cc' && tokens.length===2){
      const seat=r.seats[i],cost=Math.min(r.high-seat.bet,seat.stack);
      r.act(i,cost?'calls':'checks',cost||undefined);
    }else if(move==='cbr' && tokens.length===3)r.act(i,'raises to',chips(value,scale));
    else if(move==='sm' && [2,3].includes(tokens.length)){
      if(value && value!=='????'){
        const shown=cards(value);
        check(!holes.has(i)||samePair(holes.get(i),shown));
        r.shown.set(i,shown);
      }
    }else throw TypeError('Unsupported PHH action');
  }
  check(r.frames.length);
  return r.finish({final:data.finishing_stacks?values('finishing_stacks'):null});
}

function fromStars(text,{scale=100}={}){
  check(typeof text==='string' && text.length<2**20);
  check(text.split('PokerStars Hand #').length===2 && text.includes("Hold'em No Limit"));
  const [main,summary,extra]=text.replaceAll('\r','').split('*** SUMMARY ***');
  check(summary && extra===undefined && !main.includes('Tournament #'));
  const [head,body,repeated]=main.split('*** HOLE CARDS ***');
  check(body && repeated===undefined);
  const rows=[...head.matchAll(/^Seat (\d+): (.+?) \(([$€£]?\d+(?:\.\d+)?) in chips\)\s*$/gm)]
    .sort((a,b)=>Number(a[1])-Number(b[1]));
  const names=rows.map(row=>row[2]);
  check(new Set(names).size===rows.length && new Set(rows.map(row=>row[1])).size===rows.length);
  function find(pattern,block){
    const result=block.match(pattern);
    check(result,'Missing required PokerStars field');
    return result[1];
  }
  const number=raw=>chips(raw,scale);
  const player=name=>{const i=names.indexOf(name);check(i>=0);return i;};
  const button=rows.findIndex(row=>row[1]===find(/Seat #(\d+) is the button/,head));
  check(head.split('posts ').length===3,'Expected exactly two posted blinds');
  const blinds=['small','big'].map((kind,k)=>{
    const match=head.match(new RegExp('^(.+?): posts '+kind+' blind (.+)$','m'));
    const small=rows.length===2?button:(button+1)%rows.length;
    check(match && player(match[1])===(small+k)%rows.length);
    return number(match[2].replace(/ and is all-in$/,''));
  });
  const r=new Replay(rows.map(row=>number(row[3])),button,...blinds);
  const payouts=rows.map(()=>0);
  for(const source of body.split('\n')){
    const line=source.trim().replace(/ and is all-in$/,'');
    if(!line)continue;
    let match;
    if((match=line.match(/^Dealt to (.+?) \[(.+?)\]$/))){
      check(!r.frames.length && r.hero===null);
      r.hero=player(match[1]);
      r.seats[r.hero].cards=cards(match[2]);
      continue;
    }
    if(!r.frames.length)r.start();
    check(r.frames.length<=1024);
    if(/^\*\*\* (FLOP|TURN|RIVER) \*\*\*/.test(line)){
      const blocks=[...line.matchAll(/\[(.+?)\]/g)].map(m=>cards(m[1]));
      check(r.board.length?blocks.length===2 && same(blocks[0],r.board):blocks.length===1);
      r.deal(blocks.at(-1));
    }else if(line==='*** SHOW DOWN ***')continue;
    else if((match=line.match(/^Uncalled bet \((\S+)\) returned to (.+)$/))){
      r.refund([player(match[2]),number(match[1])]);
    }else if((match=line.match(/^(.+?) collected (\S+) from (?:main |side )?pot(?:-\d+)?$/))){
      payouts[player(match[1])]+=number(match[2]);
    }else{
      const split=line.indexOf(': ');
      check(split>0,'Unsupported PokerStars event');
      const i=player(line.slice(0,split)),action=line.slice(split+2);
      if(['folds','checks'].includes(action))r.act(i,action);
      else if((match=action.match(/^(calls|bets|raises [$€£]?\d+(?:\.\d+)? to) (\S+)$/))){
        r.act(i,match[1]==='calls'?'calls':'raises to',number(match[2]));
      }else if((match=action.match(/^shows \[(.+?)\]/)))r.shown.set(i,cards(match[1]));
      else check(['mucks hand',"doesn't show hand"].includes(action),'Unsupported PokerStars action');
    }
  }
  const rake=number(find(/\bRake (\S+)/,summary)),total=number(find(/Total pot (\S+)/,summary));
  check(total===sum(payouts)+rake);
  return r.finish({payouts,rake});
}

module.exports={fromPhh,fromStars};
