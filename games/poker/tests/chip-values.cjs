'use strict';
// node tests/chip-values.cjs [--browser]. Count the actual disks, including
// when the browser switches from a wide table to one merged stack.
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {chips,seatChips}=require('node:vm').runInNewContext(
  readFileSync(path.resolve('apps/web/chips.js'),'utf8')+'\n;({chips,seatChips})');

function exact(markup,amount){
  let total=0,disks=0;
  for(const [,denom,layer] of markup.matchAll(/data-denom="(\d+)"[^>]*>(.*?)<\/span>/g)){
    const count=(layer.match(/<i /g)||[]).length;
    total+=Number(denom)*count;
    disks+=count;
  }
  assert.equal(total,amount,'wrong change for '+amount);
  assert.ok(disks>0&&disks<100,'chip count out of bounds');
}
for(const value of [0,-1,NaN,Infinity,1.5,null,Number.MAX_SAFE_INTEGER+1]){
  assert.equal(chips(value),'');
  assert.equal(seatChips(value),'');
}
const values=[...Array.from({length:3000},(_,i)=>i+1),9999,123456,987654321,999999999,1e9,9e9,Number.MAX_SAFE_INTEGER];
for(const amount of values){
  for(const limit of [1,2,3])exact(chips(amount,limit),amount);
  assert.equal(seatChips(amount),chips(amount,2));
}
console.log('Exact change for '+values.length+' amounts, including one, two and three columns');

async function browserChecks(){
  const {chromium}=require('playwright');
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const errors=[];
    async function api(route,payload,ticket){
      const res=await fetch(url+'/api/'+route,{method:payload?'POST':'GET',body:payload?JSON.stringify(payload):undefined,
        headers:{'Content-Type':'application/json',...(ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{})}});
      const data=await res.json();
      assert.ok(res.ok,data.error);
      return data;
    }
    async function shot(p,name){
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'chips-'+name+'.png'),fullPage:true});
    }
    async function verify(p,flight=null){
      const issues=await p.evaluate(flight=>{
        const errors=[],stage=document.querySelector('#stage');
        const all=selector=>Array.from(stage.querySelectorAll(selector));
        const number=s=>Number(s.replaceAll(',',''));
        const overlap=(a,b)=>Math.min(a.right,b.right)-Math.max(a.left,b.left)>1&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1;
        const check=(group,value)=>{
          const disks=Array.from(group.querySelectorAll('.chip-pile i'));
          const total=disks.reduce((sum,disk)=>{
            const r=disk.getBoundingClientRect();
            if(!r.width||!r.height)errors.push('hidden disk at '+value);
            return sum+Number(disk.parentNode.dataset.denom);
          },0);
          if(total!==value)errors.push(group.className+' '+total+'/'+value);
        };
        if(flight){
          check(stage.querySelector('.flight[data-kind="call"]'),flight);
          return errors;
        }
        for(const pile of all('.stack')){
          check(pile,number(pile.title.split(' ')[0]));
          const label=pile.previousElementSibling.querySelector('.seat-money');
          if(label.scrollWidth>label.clientWidth)errors.push('balance clipped '+label.textContent);
        }
        for(const wager of all('.wager')){
          check(wager,Number(wager.dataset.value));
          if(!wager.querySelector('b'))continue;
          for(const part of wager.querySelectorAll('b,.chip-pile i')){
            const r=part.getBoundingClientRect();
            for(const item of all('.seat,.seat-flag,.pot,.hole .card,.blind,.dealer,.wager b')){
              if(item.parentElement===wager||!item.getBoundingClientRect().width)continue;
              if(overlap(r,item.getBoundingClientRect()))
                errors.push('bet '+wager.dataset.slot+' '+part.nodeName+' on '+item.className+' '+item.textContent);
            }
          }
        }
        const bank=stage.querySelector('.bank');
        check(bank,number(bank.title.split(' ')[1]));
        if(document.documentElement.scrollWidth>innerWidth)errors.push('overflow');
        return [...new Set(errors)];
      },flight);
      assert.deepEqual(issues,[],p.viewportSize().width+'px '+issues.join(', '));
    }
    for(const [unit,sb,bb] of [[1,10,20],[100000,1000000,2000000],[499999,4999990,9999980],[499999,1,2]]){
      const buy_in=2000*unit;
      const owner=await api('create',{name:'Alex',capacity:9,bots:0,sb,bb,min_buy_in:buy_in,buy_in,max_buy_in:buy_in});
      const seats=[owner];
      for(let i=1;i<9;i++)seats.push(await api('join',{room:owner.room,name:'Guest '+i,buy_in}));
      let snapshot=await api('state',null,owner);
      async function act(action,to){
        const ticket=action==='start'?owner:seats[snapshot.hand.actor];
        snapshot=await api('command',{seq:snapshot.seq,action,to},ticket);
      }
      await act('start');
      await act('raise_to',90*unit);
      for(let i=4;i<=9;i++)await act('call');
      await act('raise_to',240*unit);
      for(let i=2;i<9;i++)await act('call');
      const p=await browser.newPage({viewport:{width:320,height:740}});
      p.setDefaultTimeout(10000);
      p.on('pageerror',e=>errors.push(e.message));
      if(process.env.POKERLAB_WEB_OVERLAY){
        await p.route(/\/(?:table\.css|(?:chips|table)\.js)$/,r=>
          r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
      }
      await p.addInitScript(({room,token})=>{
        sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
        const animate=Element.prototype.animate;
        Element.prototype.animate=function(...args){
          const a=animate.apply(this,args);
          if(window.lock&&this.closest('#stage')){a.pause();window.lock.push(a);}
          return a;
        };
      },owner);
      await p.goto(url);
      await p.waitForSelector('#stage.playing .my-wager[data-value="'+90*unit+'"]');
      for(const width of [320,390,590,768,820,900,1024,1190,1360]){
        await p.setViewportSize({width,height:width===320?740:850});
        if(bb!==2)await shot(p,'9-'+width+'-'+unit);
        await verify(p);
        await p.click('[data-ui=bb]');
        if(bb===2){
          await shot(p,'deep-bb-'+width);
          const hero=p.locator('#stage .mine .seat-money');
          assert.equal(await hero.innerText(),'≈4.775亿BB');
          assert.equal(await hero.getAttribute('title'),'954,998,090 筹码');
          assert.equal(await p.innerText('#stage .my-wager b'),'≈2250万BB');
          const wager=p.locator('#stage .my-wager');
          assert.equal(await wager.getAttribute('title'),'44,999,910 筹码');
          assert.equal(await wager.evaluate(e=>getComputedStyle(e).pointerEvents),'auto');
        }else assert.equal(await p.innerText('#stage .my-wager b'),'4.5 BB');
        await verify(p);
        await p.click('[data-ui=bb]');
      }
      await p.evaluate(()=>window.lock=[]);
      await act('call');
      await p.waitForSelector('#stage .flight[data-kind=call]',{state:'attached'});
      await p.evaluate(()=>{
        const call=window.lock.find(a=>a.effect.target.dataset.kind==='call'&&a.effect.getKeyframes().some(k=>k.transform));
        const {delay,duration}=call.effect.getTiming();
        for(const a of window.lock)a.currentTime=delay+duration/2;
      });
      await verify(p,150*unit);
      if(bb!==2)await shot(p,'inflight-'+unit);
      await p.evaluate(()=>{for(const a of window.lock)a.finish();window.lock=null;});
      await p.waitForFunction(seq=>state?.seq===seq&&!tableMotion,snapshot.seq);
      await verify(p);
      await p.close();
    }
    assert.deepEqual(errors,[]);
    console.log('Live 9-handed wagers, BB units, flights, post-collection stacks at nine widths from 320 to 1360 passed');
  }finally{
    await browser?.close();
    server.kill();
  }
}
if(process.argv.includes('--browser'))browserChecks().catch(e=>{console.error(e);process.exitCode=1;});
