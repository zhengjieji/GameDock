// Exercise the actual browser scripts and the one-shot channel without a server.
'use strict';
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const source=name=>readFileSync('apps/web/'+name+'.js','utf8');
const controls=new Map();
function el(id){
  if(!controls.has(id)){
    const styles=new Set();
    controls.set(id,{addEventListener(){},setAttribute(){},before(){},scrollIntoView(){},showModal(){this.open=true;},
      querySelector:()=>null,querySelectorAll:()=>[],style:{setProperty(){}},value:'',dataset:{},
      classList:{
        toggle(name,force=!styles.has(name)){
          if(force)styles.add(name);else styles.delete(name);
          return styles.has(name);
        },
        contains:name=>styles.has(name)
      }});
  }
  return controls.get(id);
}
for(const id of ['backend','resume-backend']){
  const cuda={value:'cuda',disabled:false};
  el(id).querySelector=selector=>selector==='[value=cuda]'?cuda:null;
}
for(const id of ['rake-rate','rake-cap']){
  Object.defineProperty(el(id),'valueAsNumber',{get(){return this.value===''?NaN:Number(this.value);}});
}
let frame,link,packet,listener,reviewOpens=0;
class Channel {
  constructor(key){this.key=key;}
  close(){}
  postMessage(data){
    if(data==='ready'){
      assert.equal(this.key,listener.key);
      listener.onmessage({data});this.onmessage({data:packet});
    }else packet=data;
  }
}
const document={getElementById:el,querySelectorAll:()=>[],addEventListener(){}};
const env={URLSearchParams,el,document,crypto:webcrypto,location:{hash:''},history:{replaceState(){}},
  reviewIntermission(dialog){
    assert.equal(dialog,el('history'));
    assert.equal(dialog.open,true);
    reviewOpens++;
  },
  matchMedia:()=>({matches:false,addEventListener(){}}),
  AbortSignal,fetch:async path=>{
    assert.equal(path,'/api/health');
    return {ok:true,json:async()=>({workstation:false})};
  },
  BroadcastChannel:Channel,setTimeout:()=>1,clearTimeout(){},window:{BroadcastChannel:Channel,addEventListener(){},
    async fetch(path){
      assert.equal(path,'/api/auth/session');
      return {ok:true,json:async()=>({required:false})};
    },
    open(path,target){
      assert.equal(path,'about:blank');
      assert.equal(target,'_blank');
      const copied=new Set(['pokerlab.seat.v1','pokerlab.recent.v1']);
      const tab={opener:env.window,sessionStorage:{removeItem:key=>copied.delete(key)},
        location:{replace(destination){
          assert.equal(tab.opener,null);
          assert.equal(copied.size,0);
          link=destination;
        }}};
      return tab;
    }},
  showTable(seats,hand,hero,root,animate,speed){
    const stage={};
    root.querySelector=selector=>selector==='.stage'?stage:null;
    env.tableFrames.set(stage,{speed,animate,moving:false,
      setSpeed(next){this.speed=next;},cancel(){this.cancelled=true;}});
  },
  translateLog(){},street:{flop:'翻牌',finished:'结束'},typeName:{human:'玩家'},fmt:String};
// Use the browser's sizing rules and frame registry. Only rendering is isolated.
Object.assign(env,vm.runInNewContext(source('table')+'\n({canSizeRaise,tableFrames})',{matchMedia:()=>({matches:false})}));
assert.equal(env.canSizeRaise({min_raise_to:100,max_raise_to:100,all_in:true}),false);
assert.equal(env.canSizeRaise({min_raise_to:100,max_raise_to:110,all_in:true}),true);
assert.equal(env.canSizeRaise({min_raise_to:100}),true);
const context=vm.createContext(env);
vm.runInContext(source('session'),context);
// Expose the closure's actual functions without depending on a particular URL branch.
const replay=source('replay');
const closure=/\}\)\(\);\s*$/;
assert.match(replay,closure);
vm.runInContext(replay.replace(closure,'globalThis.test={studyFrame,load,sendStudy};\n$&'),context);
const {studyFrame,load,sendStudy}=context.test;
const s=(i,cards)=>({name:'Secret'+i,kind:'human',state:'active',bet:0,stack:90+i,cards,roster_index:i});
frame={street:'flop',actor:0,button:1,seats:[s(0,['As','Ad']),s(1,[])],bb:2,pot:20,
  board:['2c','3c','8h'],legal:{check:true},payouts:[0,0],log:[]};
const next={...frame,street:'finished',seats:[frame.seats[0],s(1,['Ks','Kh'])],
  board:[...frame.board,'Td','Jc'],log:['Seat 1 checks','Turn Td','River Jc']};
assert.equal(studyFrame([{...frame,seats:[...frame.seats,s(2,[])]}],0,0),null);
assert.equal(studyFrame([{...frame,pot:30,seats:[{...frame.seats[0],bet:10},frame.seats[1]]}],0,0),null);
assert.equal(studyFrame([frame],0,1),null);
assert.equal(studyFrame([frame,{log:['Seat 1 checks River Jc']}],0,0).original,null);
const hand={replay:[frame,next],me:0,token:'secret_token'};
load(hand,0,false,true);
assert.equal(reviewOpens,1);
assert.equal(el('replay-drill').classList.contains('primary'),false);
assert.equal(el('replay-drill').textContent,'用求解器重练');
const displayed=()=>env.tableFrames.get(el('history-body').querySelector('.stage'));
const previous=displayed();
assert.equal(previous.speed,1);
el('replay-speed').onchange({target:{value:'1.5'}});
assert.equal(previous.speed,1.5);
load(hand);
assert.equal(reviewOpens,1,'loading another hand in the same dialog must not request another pause');
assert.ok(previous.cancelled);
assert.notEqual(displayed(),previous);
assert.equal(displayed().speed,1.5);
assert.equal(displayed().animate,false);
assert.equal(el('replay-drill').classList.contains('primary'),true);
assert.equal(el('replay-drill').textContent,'重练这一手');
const Base=Channel;
env.BroadcastChannel=class extends Base {constructor(k){super(k);listener=this;}};
sendStudy();
assert.match(link,/^\/lab#review-[0-9a-f]{32}$/);
env.BroadcastChannel=Base;
env.location.hash=link.slice(4);
vm.runInContext(source('lab'),context);
const plain=v=>JSON.parse(JSON.stringify(v));
const root={...frame,button:0,actor:1,legal:null};
const checked={...root,actor:0,legal:{check:true,call_add:0},log:['Seat 2 checks']};
const ip=studyFrame([root,checked,{log:['Seat 1 bets 10']}],1,0);
assert.deepEqual(plain(ip.path),[0]);
const node={actor:'ip',board:frame.board,pot:20,actions:[{label:'Check',to:0},{label:'Bet 10',to:10}],
  combos:[{combo:'AdAs',action_ev:[12,9],reach:1}]};
const tree=[{...node,actor:'oop',actions:[{label:'Check',to:0,child:1}]},node];
assert.equal(context.replaySpot(ip,ip,tree).loss,3);
assert.match(context.replaySpot({...ip,original:{kind:'bet',to:9}},ip,tree).error,/无法对照/);
assert.match(context.replaySpot(ip,{...ip,pot:1},tree).error,/无法对照/);
node.combos[0].reach=0;
assert.match(context.replaySpot(ip,ip,tree).error,/缺少/);
// Independent public history, rotated button, unequal stacks and antes.
const evt=(kind,seat,amount,to,street='preflop')=>({kind,seat,street,amount,to,all_in:false});
function round(actor,bets,events,flop=false){
  const seats=bets.map((bet,i)=>({...s(i,i?[]:['As','Ad']),paid:bet+1,bet:flop?0:bet,stack:[91,111][i]-1-bet}));
  return {...frame,actor,street:flop?'flop':'preflop',board:flop?frame.board:[],seats,
    sb:1,ante:1,pot:2+bets[0]+bets[1],events,legal:actor===0?{check:true,call_add:0}:null};
}
const timeline=[
  round(1,[2,1],[evt('ante',0,1,0),evt('ante',1,1,0),evt('small_blind',1,1,1),evt('big_blind',0,2,2)]),
  round(0,[2,6],[evt('raise',1,5,6)]),
  round(null,[6,6],[evt('call',0,4,6)]),
  round(0,[6,6],[evt('collect',null,12,0),evt('flop',null,0,0,'flop')],true),
  {...next,events:[evt('check',0,0,0,'flop')]}
];
const result=plain(studyFrame(timeline,3,0));
assert.deepEqual(result.book,{request:{players:2,sb:1,bb:2,ante:1,stacks:[111,91],
  history:[{action:'raise_to',to:6},{action:'call'}],board:frame.board},actors:[0,1],oop_seat:1,ip_seat:0});
assert.equal(result.stack,84);
assert.deepEqual(result.original,{kind:'check'});
for(const corrupt of [
  h=>h[0].events[0].amount++,
  h=>h[1].actor=1,
  h=>h[1].events[0].seat=0,
  h=>h[1].events[0].amount++,
  h=>h[1].seats[1].stack++,
  h=>h[1].button=0,
  h=>h[1].seats.reverse(),
  h=>h[2].pot++,
  h=>h[3].events[0].amount++,
  h=>h[3].seats[1].stack++,
  h=>h[3].bb++
]){
  const altered=structuredClone(timeline);
  corrupt(altered);
  const record=studyFrame(altered,3,0);
  assert.equal(record?.book,undefined);
}
const masked=structuredClone(timeline);
for(const h of masked){
  h.seats[1].cards=['Ks','Kh'];
  h.seats[1].name='leak';
  h.log=['sensitive'];
}
masked[4].board=['6h','8d','9s','4h','9c'];
masked[4].events[0].secret='token';
assert.deepEqual(plain(studyFrame(masked,3,0)),result);

// Independent postflop accounting. Check, bet 17, call. Bet 10, call.
// On the river our check faces 13, then we raise to 35.
const laterBoard=[...frame.board,'7h','9d'];
function post(street,actor,spent,bets,events){
  const board=laterBoard.slice(0,{flop:3,turn:4,river:5}[street]);
  const seats=timeline[3].seats.map((s,i)=>({...s,bet:bets[i],paid:s.paid+spent+bets[i],stack:s.stack-spent-bets[i]}));
  const call_add=bets[1]-bets[0];
  return {...timeline[3],street,actor,seats,board,pot:14+2*spent+bets[0]+bets[1],events,
    legal:actor===0?{check:!call_add,call_add}:null};
}
const multi=[...timeline.slice(0,4),
  post('flop',1,0,[0,0],[evt('check',0,0,0,'flop')]),
  post('flop',0,0,[0,17],[evt('bet',1,17,17,'flop')]),
  post('flop',null,0,[17,17],[evt('call',0,17,17,'flop')]),
  post('turn',0,17,[0,0],[evt('collect',null,34,0,'flop'),evt('turn',null,0,0,'turn')]),
  post('turn',1,17,[10,0],[evt('bet',0,10,10,'turn')]),
  post('turn',null,17,[10,10],[evt('call',1,10,10,'turn')]),
  post('river',0,27,[0,0],[evt('collect',null,20,0,'turn'),evt('river',null,0,0,'river')]),
  post('river',1,27,[0,0],[evt('check',0,0,0,'river')]),
  post('river',0,27,[0,13],[evt('bet',1,13,13,'river')]),
  {events:[evt('raise',0,35,35,'river')]}
];
const river=plain(studyFrame(multi,12,0));
const here={board:laterBoard,hero:'AsAd',side:'oop',pot:68,stack:57,min_bet:2,
  path:[0,13],original:{kind:'raise',to:35}};
assert.deepEqual(river,{...here,book:result.book,prior:[[0,17,17],[10,10]]});
const turn=plain(studyFrame(multi,7,0));
assert.deepEqual(turn,{...here,board:laterBoard.slice(0,4),path:[],pot:48,stack:67,
  original:{kind:'bet',to:10},book:result.book,prior:[[0,17,17]]});
const checkedThrough=[...multi.slice(0,8),
  post('turn',1,17,[0,0],[evt('check',0,0,0,'turn')]),
  post('turn',null,17,[0,0],[evt('check',1,0,0,'turn')]),
  post('river',0,17,[0,0],[evt('river',null,0,0,'river')])];
assert.deepEqual(plain(studyFrame(checkedThrough,10,0)).prior,[[0,17,17],[0,0]]);
checkedThrough[10].events.unshift(evt('collect',null,0,0,'turn'));
assert.equal(studyFrame(checkedThrough,10,0).prior,undefined);
for(const corrupt of [
  h=>h[0].events[0].amount++,
  h=>h[1].seats[1].roster_index=0,
  h=>h[3].seats[0].cards=['Ad','As'],
  h=>h.slice(3,7).forEach(f=>f.board=['4d','5h','6s']),
  h=>h[4].actor=0,
  h=>h[4].events[0].street='turn',
  h=>h[5].events[0].to++,
  h=>h[5].events[0].all_in=true,
  h=>h[5].events=[evt('raise',1,17,17,'flop')],
  h=>{h[5].events=[];h[5].log=['Seat 2 bets 17'];},
  h=>h[5].seats[1].paid++,
  h=>h[5].seats[1].bet++,
  h=>h[6].seats[0].stack--,
  h=>h[6].events[0].amount--,
  h=>h[6].actor=0,
  h=>h[7].events.reverse(),
  h=>h[7].events[0].amount--,
  h=>h[7].events[1].seat=0,
  h=>h[7].seats[1].stack++,
  h=>h[7].seats[1].state='all_in',
  h=>h[8].events.push(evt('turn',null,0,0,'turn')),
  h=>h[8].pot++,
  h=>h[9].events[0].kind='fold',
  h=>h[9].seats[0].state='folded',
  h=>h[10].events.shift(),
  h=>h[10].events[1].kind='flop',
  h=>h.splice(6,1)
]){
  const bad=structuredClone(multi);
  corrupt(bad);
  assert.deepEqual(plain(studyFrame(bad,bad.length-2,0)),{...here,bookIssue:'history'},String(corrupt));
}
assert.deepEqual(plain(studyFrame(multi.slice(3),9,0)),{...here,bookIssue:'missing'});
const noPeek=structuredClone(multi);
for(const f of noPeek.slice(0,8)){
  Object.defineProperty(f.seats[1],'cards',{get(){throw Error('opponent cards read');}});
}
for(const field of ['seats','board','log']){
  Object.defineProperty(noPeek[8],field,{get(){throw Error('post-decision frame read');}});
}
Object.defineProperty(noPeek,9,{get(){throw Error('future decision read');}});
assert.deepEqual(plain(studyFrame(noPeek,7,0)),turn);
const allIn={...result,path:[84],side:'ip',original:{kind:'call',to:84}};
assert.deepEqual(plain(context.replayMenu(allIn).rows),[{path:[],to:[84]}]);
assert.throws(()=>context.validateExact([{path:[0],to:[3,3]}],10,2));
assert.throws(()=>context.validateExact([{path:[3],to:[5]}],10,2));
assert.throws(()=>context.validateExact([{path:[3,0],to:[7]}],10,2));
assert.throws(()=>context.validateExact([{path:[3],to:[9]},{path:[3],to:[7]}],10,2));
assert.throws(()=>context.validateExact([{path:[10],to:[10]}],10,2));
assert.throws(()=>context.validateExact(Array(33).fill({path:[],to:[5]}),10,2));
// The lab only receives the one-shot transfer after account checks. Run
// through node:test so an unresolved session also fails the transfer test.
require('node:test')('Replay transfer and exact-action comparison',async()=>{
  assert.equal(await env.window.riverAccount.ready,true);
  assert.deepEqual(plain(packet),{board:frame.board,hero:'AsAd',side:'oop',path:[],original:{kind:'check'},
    stack:90,pot:20,min_bet:2,bookIssue:'missing'});
  assert.equal(el('raw-range').value,'');
  assert.equal(el('board').value,'2c 3c 8h');
  const backend=el('backend'),cuda=backend.querySelector('[value=cuda]');
  assert.equal(cuda.disabled,false);
  backend.value='cuda';
  context.setRake({rake_bps:250,rake_cap:4});
  assert.equal(backend.value,'cpu');
  assert.equal(cuda.disabled,true);
  assert.equal(el('rake-rate').valueAsNumber,2.5);
  assert.equal(el('rake-cap').required,true);
  context.setRake({});
  assert.equal(cuda.disabled,false);
  assert.equal(el('rake-cap').disabled,true);
});
