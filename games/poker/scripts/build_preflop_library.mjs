/** Generate deterministic public positions only. Use --verify to compare every
 * table state and legal menu against an isolated native PokerLab server. */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

const SEATS=['UTG','UTG+1','MP','LJ','HJ','CO','BTN','SB','BB'];
const TIERS={small:4,standard:32,full:320};
export const PUBLIC_DIGEST={
  small:'b74ee9b74334ce7fd4d0db86f5e806b185e9cf9c03d84aca9367e20605d86ce8',
  standard:'56eb4b7fd68a45c70d5476ac7c43e3ec1085ba71042c81faa4b3c0313efb69f3',
  full:'2ba0d31d0df7c827005641db6aa6dcf0348ee587169f0932561923c850ee68ee'
};
const F='fold', C='call', A='all_in';
const digest=value=>createHash('sha256').update(value).digest('hex');
const div=Math.floor;
const folds=n=>Array(n).fill(F);
const distinct=values=>[...new Set(values)].sort((a,b)=>a-b);
const move=action=>{
  if(Number.isInteger(action)) return {action:'raise_to',to:action};
  assert([F,C,A].includes(action));
  return {action,to:0};
};

function question(players,[sb,bb,ante],chips,line){
  return {players,sb,bb,ante,history:line.map(move),
    ...(Array.isArray(chips)?{stacks:chips}:{buy_in:chips})};
}

// Replay the opening line independently of the solver, including incomplete
// all-in raises, to prevent invalid or redundant prompts from entering a pack.
export function replay(q){
  const {players:n,sb,bb,ante}=q;
  assert(n>=2 && n<=9 && sb>0 && sb<=bb && ante>=0);
  const chips=q.stacks??Array(n).fill(q.buy_in);
  assert(chips.length===n && chips.every(x=>x>bb+ante && x<=1e9));
  const caps=chips.map(x=>x-ante),bets=[...Array(n-2).fill(0),sb,bb];
  const folded=new Set(),acted=new Map(),actors=[];
  let price=bb,increment=bb,actor=0;
  const reopened=()=>!acted.has(actor)||price-acted.get(actor)>=increment;
  for(const m of q.history){
    assert.deepEqual(m,move(m.action==='raise_to'?m.to:m.action));
    actors.push(actor);
    if(m.action===F || m.action===C){
      assert(bets[actor]<price,'No call to face');
      if(m.action===F) folded.add(actor);
      else bets[actor]=Math.min(caps[actor],price);
    }else{
      const target=m.action===A?caps[actor]:m.to;
      assert(reopened() && price<target && target<=caps[actor],'Illegal raise');
      if(m.action!==A) assert(price+increment<=target && target<caps[actor]);
      increment=Math.max(increment,target-price);
      price=bets[actor]=target;
    }
    acted.set(actor,price);
    assert(n-folded.size>1,'Hand already over');
    let next;
    for(let step=1;step<=n;step++){
      const i=(actor+step)%n;
      if(!folded.has(i) && bets[i]<caps[i] && (!acted.has(i)||bets[i]<price)){
        next=i;
        break;
      }
    }
    assert(next!==undefined,'Prefix already closed');
    actor=next;
  }
  const active=chips.map((_,i)=>!folded.has(i)&&caps[i]>bets[i]);
  const call=Math.min(caps[actor],price)-bets[actor];
  const canRaise=active.filter(Boolean).length>1 && reopened();
  const full=canRaise && price+increment<=caps[actor];
  const legal={check:!call,call_add:call,min_raise_to:full?price+increment:null,
    max_raise_to:full?caps[actor]:null,all_in:canRaise||caps[actor]===bets[actor]+call};
  const seats=bets.map((bet,i)=>({bet,paid:bet+ante,stack:caps[i]-bet,
    state:folded.has(i)?'folded':active[i]?'active':'all_in'}));
  return {actors,position:{actor,board:[],street:'preflop',pot:bets.reduce((a,b)=>a+b)+n*ante,seats,legal}};
}

function prices(q,{actor,seats,legal,pot}){
  const {min_raise_to:low,max_raise_to:high,call_add:call}=legal;
  if(low===null) return [[],0];
  const cover=Math.max(...seats.filter((s,i)=>i!==actor && s.state==='active').map(s=>s.bet+s.stack));
  const {bb}=q,price=seats[actor].bet+call;
  const limps=q.history.filter(m=>m.action===C).length;
  const targets=price===bb
    ?[div((bb*(9+3*limps)+2)/4),div((bb*(13+5*limps)+2)/4)]
    :[65,110].map(pct=>price+div(((pot+call)*pct+50)/100));
  return [distinct(targets.map(t=>Math.max(low,t)).filter(t=>t<high)),Math.min(cover,high)];
}
function key({players,sb,bb,ante,stacks,buy_in,history}){
  const amounts=[sb,bb,ante,...(stacks??Array(players).fill(buy_in)),...history.map(m=>m.to)];
  const gcd=(a,b)=>b?gcd(b,a%b):a;
  const divisor=amounts.reduce(gcd);
  return JSON.stringify([players,history.map(m=>m.action),amounts.map(v=>v/divisor)]);
}

function structures(){
  const profiles=[
    [[1,2,0],100],[[5,10,1],15],[[2,5,0],100,true],[[1,2,0],50],
    [[5,10,1],25,true],[[5,10,0],200],[[3,6,1],40,true],[[1,2,0],20],
    [[10,20,2],60],[[1,3,0],150,true],[[5,10,1],10],[[2,5,0],75]
  ];
  for(const d of [8,12,18,25,30,40,60,75,80,100,120,150,200,250,300])
    profiles.push([[1,2,0],d],[[2,5,0],d,true],[[5,10,1],d],[[10,25,3],d,true]);
  return profiles;
}
function routes(n,i,depth,bb){
  const opener=i%(n-1),later=opener+1+i%(n-opener-1);
  const prefix=folds(opener),gap=folds(later-opener-1),tail=folds(n-later-1);
  const sizes=distinct([2*bb,div((11*bb+2)/5),div((5*bb+1)/2),3*bb]);
  const opening=depth<=20?2*bb:sizes[i%sizes.length],raised=opening*3+(later>=n-2?bb:0);
  const lines=[['open',prefix]];
  const add=(kind,...line)=>lines.push([kind,line.flat()]);
  if(depth<=25) add('shove',prefix,A,gap);
  add('face',prefix,opening,gap);
  add('limp',prefix,C,gap);
  if(depth>=30) add('three',prefix,opening,gap,raised,tail);
  else add('rejam',prefix,opening,gap,A,tail);
  if(n>=3){
    const start=i%(n-2),first=folds(start),middle=folds(n-start-3);
    add('flat',first,opening,middle,C);
    add('limps',first,C,middle,C);
    if(depth>=30){
      add('squeeze',first,opening,C,middle,4*opening+bb);
      add('cold',first,opening,3*opening,middle);
    }
    if(depth<=25) add('overcall',first,A,middle,C);
    if(n>=4) add('multi',folds(n-4),opening,C,C);
  }
  if(depth>=60) add('four',prefix,opening,gap,raised,tail,2*raised+bb);
  if(depth<=40) add('limpjam',prefix,C,gap,A,tail);
  add('isolate',prefix,C,gap,4*bb,tail);
  for(const size of sizes) if(size!==opening) add('face'+size,prefix,size,gap);
  if(depth>=40){
    add('wide',prefix,opening,gap,5*opening,tail);
    add('limp3',prefix,C,gap,4*bb,tail,12*bb);
  }
  add('blinds',folds(n-2),C);
  return lines;
}

function entry(id,q,{actors,position:p}){
  const n=q.players,labels=SEATS.slice(-n);
  const hero=p.seats[p.actor];
  const depth=(hero.stack+hero.paid)/q.bb;
  const detail=q.history.flatMap(({action,to},i)=>{
    if(action===F) return [];
    return [labels[actors[i]]+(action===C?'跟':action===A?'全压':'到'+to)];
  });
  let name=n+'人 '+labels[p.actor]+' · '+(detail.join('、')||'首入')+' · '+depth.toFixed(1).replace(/\.0$/,'')+'BB';
  if(q.stacks) name+=' 异码';
  name+=' · '+q.sb+'/'+q.bb;
  if(q.ante) name+=' 前注'+q.ante;
  return {id,name,request:q};
}

function* situations(n,i,[blinds,depth,uneven]){
  const bb=blinds[1],profile=[100,76,132,89,155,64,116,96,81];
  const chips=uneven?Array.from({length:n},(_,s)=>div(depth*bb*profile[(i+s)%profile.length]/100)):depth*bb;
  const lines=routes(n,i,depth,bb);
  for(let j=0;j<lines.length;j++){
    const [kind,line]=lines[(i+j)%lines.length];
    const q=question(n,blinds,chips,line);
    const state=replay(q),p=state.position;
    const [defaults,cap]=prices(q,p);
    if(cap && (i+j)%3===1){
      const {call_add,min_raise_to}=p.legal;
      const paid=p.seats[p.actor].bet+call_add;
      for(const pct of [80,100,50]){
        const to=Math.max(min_raise_to,paid+div((pct*(p.pot+call_add)+50)/100));
        if(to<cap && !defaults.includes(to)){q.include_to=to;break;}
      }
    }
    yield entry('p'+n+'-'+kind+'-s'+i,q,state);
  }
}

export function generate(tier){
  assert(Object.hasOwn(TIERS,tier),'Unknown preflop tier');
  const rows=JSON.parse(readFileSync(new URL('../docs/examples/preflop-library.json',import.meta.url),'utf8'));
  const seen=new Set(rows.map(r=>key(r.request)));
  const profiles=structures();
  for(const [size,levels] of [[32,profiles.slice(0,12)],[320,profiles]]){
    if(TIERS[tier]<size) break;
    for(let n=2;n<=9;n++){
      let count=rows.filter(r=>r.request.players===n).length;
      const add=row=>{
        const id=key(row.request);
        if(!seen.has(id) && count<size){seen.add(id);rows.push(row);count++;}
      };
      for(let seat=0;seat<n;seat++){
        const line=folds(seat);
        if(seat===n-1) line[Math.max(0,n-3)]=5;
        const q=question(n,[1,2,0],200,line);
        add(entry('p'+n+'-cash-seat'+seat,q,replay(q)));
      }
      const groups=levels.map((profile,i)=>situations(n,i,profile));
      while(count<size){
        const batch=groups.map(g=>g.next().value).filter(Boolean);
        assert(batch.length,'Not enough distinct positions for '+n+' seats');
        batch.forEach(add);
      }
    }
  }
  validate(rows,tier);
  return rows;
}

export function expectedMenu(q,pos){
  const {legal,seats,actor}=pos;
  const options=legal.call_add?[move(F),move(C)]:[{action:'check',to:0}];
  const [defaults,cap]=prices(q,pos);
  options.push(...defaults.map(move));
  if(legal.all_in && seats[actor].stack>legal.call_add) options.push(move(A));
  if('include_to' in q){
    const to=q.include_to;
    assert(Number.isInteger(to) && cap && to>=legal.min_raise_to && to<cap && !defaults.includes(to));
    options.push(move(to));
  }
  assert(options.length>=2);
  return options;
}
export function publicDigest(rows){
  const ordered=(_,value)=>value && typeof value==='object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])) : value;
  return digest(JSON.stringify(rows.map(({id,request})=>({id,request})),ordered));
}
export function validate(rows,tier){
  const ids=new Set(),seen=new Set(),totals=Array(8).fill(0);
  for(const row of rows){
    const {id,name,request:q}=row;
    assert.deepEqual(Object.keys(row).sort(),['id','name','request']);
    assert(/^[a-zA-Z0-9_-]{1,64}$/.test(id) && !ids.has(id));
    ids.add(id);
    assert(name.trim()===name && name.length && [...name].length<=80);
    assert.deepEqual(Object.keys(q).filter(k=>k!=='include_to').sort(),
      ['ante','bb','history','players','sb',q.stacks?'stacks':'buy_in'].sort());
    assert([q.players,q.sb,q.bb,q.ante,...(q.stacks??[q.buy_in])].every(Number.isInteger));
    assert(Array.isArray(q.history) && q.history.length<=128);
    const label=key(q);
    assert(!seen.has(label),'Duplicate public line');
    seen.add(label);
    totals[q.players-2]++;
    expectedMenu(q,replay(q).position);
  }
  assert.deepEqual(totals,Array(8).fill(TIERS[tier]));
  assert.equal(publicDigest(rows),PUBLIC_DIGEST[tier],'Public ids, order or requests changed');
}

export async function withServer(binary,flags,run,timeout=30000){
  const cwd=mkdtempSync(resolve(tmpdir(),'pokerlab-'));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^POKERLAB_/i.test(k)));
  const server=spawn(resolve(binary),['--bind','127.0.0.1:0',...flags],{
    cwd,env,stdio:['ignore','pipe','inherit'],windowsHide:true
  });
  const exit=once(server,'exit');
  const lines=createInterface({input:server.stdout});
  const timer=setTimeout(()=>server.kill('SIGKILL'),timeout);
  try {
    const line=await Promise.race([
      once(lines,'line').then(([line])=>line),exit.then(()=>{throw Error('Failed to start PokerLab');})
    ]);
    clearTimeout(timer);
    const url=new URL(line.split(/\s+/)[1]);
    assert(url.hostname==='127.0.0.1' && url.port);
    return await run(url,cwd);
  } finally {
    clearTimeout(timer);
    lines.close();
    server.kill();
    const stop=setTimeout(()=>server.kill('SIGKILL'),3000);
    try{await exit;}finally{
      clearTimeout(stop);
      rmSync(cwd,{recursive:true,force:true});
    }
  }
}

async function verify(rows,binary){
  await withServer(binary,[],async url=>{
    for(const [i,{id,request}] of rows.entries()){
      const response=await fetch(new URL('/api/study/preflop_drill',url),{
        method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({...request,deal_seed:45901213+i}),signal:AbortSignal.timeout(20000)
      });
      assert.equal(response.status,200,id);
      const result=await response.json();
      assert.deepEqual(Object.keys(result).sort(),['actors','choices','hero','position']);
      assert(/^([2-9TJQKA][cdhs]){2}$/.test(result.hero) && result.hero.slice(0,2)!==result.hero.slice(2));
      const {actors,position}=replay(request);
      assert.deepEqual(result.actors,actors,id);
      assert.deepEqual(result.position,position,id);
      assert.deepEqual(result.choices,expectedMenu(request,position),id);
    }
  });
}

if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const {values:args}=parseArgs({options:{tier:{type:'string',default:'small'},verify:{type:'boolean'},
    binary:{type:'string'},output:{type:'string'},'check-manifest':{type:'string'}}});
  let data,rows;
  if(args['check-manifest']){
    assert(!args.output,'--check-manifest is read-only');
    data=readFileSync(args['check-manifest']);
    const source=JSON.parse(data);
    rows=Array.isArray(source)?source:source.entries.map(r=>r.spot);
    validate(rows,args.tier);
  }else{
    rows=generate(args.tier);
    data=Buffer.from(JSON.stringify(rows,null,2)+'\n');
  }
  if(args.verify){
    const binary=args.binary||process.env.POKERLAB_BIN;
    assert(binary,'--verify needs --binary or POKERLAB_BIN');
    await verify(rows,binary);
  }
  console.error(args.tier,rows.length,'positions,',rows.filter(r=>'include_to' in r.request).length,'custom prices,',
    args.verify?'server verified':'offline checked','public_sha256='+publicDigest(rows),'manifest_sha256='+digest(data));
  if(!args['check-manifest']){
    if(args.output) writeFileSync(args.output,data);
    else process.stdout.write(data);
  }
}
