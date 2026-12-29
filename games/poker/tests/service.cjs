'use strict';
// Shared HTTP harness for a disposable local binary or the loopback Compose service.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { resolve } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
function connect(base) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw Error('Use a loopback test server');
  async function api(path, data=null, auth=null, status=200, method=null) {
    const headers={'Content-Type':'application/json'};
    if(auth) Object.assign(headers,{'X-Room':auth.room,'X-Token':auth.token});
    const response=await fetch(base+'/api/'+path,{
      headers, method:method||(data==null?'GET':'POST'),
      body:data==null?undefined:JSON.stringify(data),signal:AbortSignal.timeout(120000),
      redirect:'error'
    });
    assert.equal(response.status,status,path+' returned '+response.status+' instead of '+status);
    return response.json();
  }
  const host=(bots=0)=>api('create',{name:'Host',capacity:6,bots,sb:2,bb:5,min_buy_in:100,max_buy_in:1500,buy_in:500});
  const state=who=>api('state',null,who);
  async function send(who,action,status=200,args={}) {
    const seq=args.seq??(await state(who)).seq;
    return api('command',{action,seq,...args},who,status);
  }
  return {base,api,host,send,state};
}
async function run(test,args=[],envOverrides={}) {
  let proc;
  try {
    let url=process.env.POKERLAB_URL;
    if(!url) {
      const bin=resolve(process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':''));
      const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^POKERLAB_/i.test(k)));
      proc=spawn(bin,['--bind','127.0.0.1:0',...args],{env:{...env,...envOverrides},windowsHide:true,stdio:['ignore','pipe','inherit']});
      await once(proc,'spawn');
      const [banner]=await once(proc.stdout,'data',{signal:AbortSignal.timeout(15000)});
      url=String(banner).trim().split(/\s+/)[1];
    }
    await test(connect(url));
  } finally {
    if(proc?.pid && proc.exitCode===null){
      const stopped=once(proc,'exit');proc.kill();await stopped;
    }
  }
}
module.exports={run,connect};
if(require.main===module) run(async({api,host,state,send,base})=>{
  assert.match(await (await fetch(base)).text(),/PokerLab/);
  const a=await host();
  await api('state',null,{...a,token:'bad'},401);
  const seat={room:a.room,name:'B',buy_in:90};
  await api('join',seat,null,409);
  const b=await api('join',{...seat,buy_in:250});
  await send(b,'start',409);
  await send(a,'add_bot',200,{kind:'tight',buy_in:300});
  await send(a,'remove_bot',200,{seat:2});
  const v=await send(a,'start');
  for(const view of [v,await state(b)]){
    assert.equal(view.hand.seats[view.me].cards.length,2);
    assert.deepEqual(view.hand.seats[1-view.me].cards,[]);
    for(const s of [a,b])assert(!JSON.stringify(view).includes(s.token));
  }
  assert.equal(v.hand.pot,7);
  await send(b,'call',409);
  await send(a,'raise_to',409,{to:6});
  await send(a,'call',200,{seq:v.seq});
  await send(a,'call',409,{seq:v.seq});
  let final;
  for(let i=0;i<7;i++) final=await send(i===0||i%2?b:a,'check');
  assert.equal(final.hand.street,'finished');
  assert.equal(final.hand.board.length,5);
  assert.equal(final.players.reduce((n,p)=>n+p.stack,0),750);
  await send(b,'rebuy',200,{buy_in:500});
  assert.equal((await send(a,'start')).hand.actor,1);
  await send(b,'fold');
  assert.deepEqual((await state(a)).hand.seats[1].cards,[]);
  await send(a,'leave');
  assert((await state(b)).host);
  await send(b,'leave');
  await api('state',null,b,410);
  const game={board:['2c','5d','8s','Jh','Kc'],oop:['AsAd','7h6h'],ip:['QcQd'],pot:100,bet:50,iterations:10000};
  const result=await api('solve/river',game);
  assert.equal(result.pairs,2);
  assert(Math.abs(result.oop_ev-200/3)<1 && result.gap<1);
  const freq=Object.fromEntries(result.oop.map(r=>[r.combo,r.bet_freq]));
  assert(Math.abs(freq.AsAd-1)<.03 && Math.abs(freq['7h6h']-1/3)<.03);
  assert(Math.abs(result.ip[0].call_freq-2/3)<.03);
  await api('solve/river',{...game,oop:['2c2s']},null,422);
  const solo=await host(1);
  assert.equal((await send(solo,'start')).hand.actor,0);
  await send(solo,'all_in');
  for(let i=0;i<50;i++){
    const snapshot=await state(solo);
    if(snapshot.hand.street==='finished'){
      assert.equal(snapshot.players.reduce((n,p)=>n+p.stack,0),1000);
      await send(solo,'leave');
      console.log('PASS room lifecycle, privacy, river equilibrium and bot play');
      return;
    }
    await sleep(100);
  }
  throw Error('Bot did not finish');
});
