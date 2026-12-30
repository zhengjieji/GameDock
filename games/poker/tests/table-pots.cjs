'use strict';
// Check the actual public snapshots, chip flight origins and award events.
// POKERLAB_WEB_OVERLAY=1 tests working tree assets against a local server.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');

(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const errors=[];
    async function api(endpoint,data,ticket){
      const r=await fetch(url+'/api/'+endpoint,{method:data?'POST':'GET',body:data?JSON.stringify(data):undefined,
        headers:{'Content-Type':'application/json',...(ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{})}});
      const v=await r.json();
      assert.equal(r.status,200,endpoint+' '+v.error);
      return v;
    }
    const host=await api('create',{name:'Nora',capacity:5,bots:0,sb:10,bb:20,ante:3,
      buy_in:2000,min_buy_in:500,max_buy_in:5000,rake_bps:500,rake_cap:10});
    const players=[host];
    for(const [name,buy_in] of [['Sam',1500],['Lee',1000],['Kai',500],['Theo',2000]]){
      players.push(await api('join',{room:host.room,name,buy_in}));
    }
    let game=await api('state',null,host);
    async function act(action){
      const ticket=action==='start'?host:players[game.hand.seats[game.hand.actor].roster_index];
      game=await api('command',{seq:game.seq,action},ticket);
    }
    async function view(width,reducedMotion,ticket=players[3]){
      const p=await browser.newPage({viewport:{width,height:844},reducedMotion});
      p.setDefaultTimeout(8000);
      p.on('pageerror',e=>errors.push(e.message));
      if(process.env.POKERLAB_WEB_OVERLAY){
        await p.route(/\/(?:table\.css|(?:chips|table|app|replay)\.js)$/,r=>
          r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
      }
      await p.addInitScript(({room,token})=>{
        sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
        const animate=Element.prototype.animate;
        Element.prototype.animate=function(...args){
          const animation=animate.apply(this,args);
          if(window.held&&this.closest('#stage')){animation.pause();window.held.push(animation);}
          return animation;
        };
      },ticket);
      await p.goto(url);
      await p.waitForSelector('#stage.playing');
      return p;
    }
    async function check(p,expected,shot){
      const info=await p.evaluate(()=>{
        const trays=[...document.querySelectorAll('.pot-tray .pot-share')];
        const labels=[...document.querySelectorAll('.bank .pot-pile>span:last-child')].map(n=>n.getBoundingClientRect());
        const overlaps=(a,b)=>a.left<b.right&&a.right>b.left&&a.top<b.bottom&&a.bottom>b.top;
        const holes=[...document.querySelectorAll('#stage .mine .hole .card')].map(n=>n.getBoundingClientRect());
        return {values:trays.map(n=>[Number(n.dataset.gross),n.dataset.eligible]),
          overlap:labels.some((a,i)=>[...labels.slice(i+1),...holes].some(b=>overlaps(a,b))),
          clipped:document.documentElement.scrollWidth>innerWidth||trays.some(n=>n.scrollWidth>n.clientWidth+1)};
      });
      if(shot&&process.env.SHOTS){
        await mkdir(process.env.SHOTS,{recursive:true});
        await p.screenshot({path:path.join(process.env.SHOTS,shot+'.png'),fullPage:true});
      }
      assert.deepEqual(info.values,expected);
      assert.ok(!info.overlap&&!info.clipped,shot+' labels clipped or overlap');
    }
    await act('start');
    assert.equal(game.hand.actor,3);
    await act('all_in');await act('all_in');await act('fold');await act('call');
    assert.equal(game.hand.actor,2);
    const p=await view(1360,'no-preference');
    const small=await view(320,'reduce');
    for(const page of [p,small]){
      await check(page,[[1526,'1,3,4'],[2000,'1,4']],'pots-live-'+page.viewportSize().width);
      const text=await page.innerText('.pot-tray');
      assert.ok(text.includes('尚未被跟注 500')&&text.includes('待跟注 Lee')&&!text.includes('Nora'));
    }
    await p.evaluate(()=>window.held=[]);
    await act('call');
    const final=[[2003,'1,2,3,4'],[1500,'1,2,4'],[1000,'1,4']];
    const payouts=game.hand.events.filter(e=>e.kind==='payout');
    assert.deepEqual(game.hand.events.filter(e=>e.kind==='return').map(e=>e.amount),[500]);
    assert.equal(game.hand.pot,4503);
    await p.waitForFunction(()=>window.held.some(a=>a.effect.target.dataset.kind==='payout'));
    const motions=await p.evaluate(()=>window.held.filter(a=>a.effect.getKeyframes().some(k=>k.transform)).map(a=>{
      const n=a.effect.target,t=a.effect.getComputedTiming();
      return {kind:n.dataset.kind,amount:+n.dataset.amount,index:+n.dataset.potIndex,
        start:t.delay,end:t.endTime,x:parseFloat(n.style.left)};
    }));
    const outgoing=motions.filter(m=>m.kind==='payout');
    assert.deepEqual(outgoing.map(m=>[m.index,m.amount]),payouts.map(e=>[e.pot_index,e.amount]));
    const collected=final.map((_,i)=>motions.filter(m=>m.kind==='collect'&&m.index===i)
      .reduce((sum,m)=>sum+m.amount,0));
    assert.deepEqual(collected,[1988,1500,1000]); // the five antes were already in the bank
    async function advance(time){
      await p.evaluate(t=>{
        for(const a of window.held){
          if(a.playState==='finished'||a.playState==='idle')continue;
          if(a.effect.getComputedTiming().endTime<=t)a.finish();else a.currentTime=t;
        }
      },time);
    }
    await advance(outgoing[0].start-200);
    await check(p,final,'pots-runout');
    const centers=await p.locator('#stage .pot-stop').evaluateAll(nodes=>nodes.map(n=>{
      const r=n.getBoundingClientRect(),stage=n.closest('.stage').getBoundingClientRect();
      return r.x+r.width/2-stage.x;
    }));
    assert.ok(centers[1]-centers[0]>20&&centers[2]-centers[1]>20);
    let previous=-1;
    for(const m of outgoing){
      assert.ok(m.start>=previous&&Math.abs(m.x-centers[m.index])<1);
      await advance(m.start+100);
      assert.equal(await p.locator('.pot-share.distributing').getAttribute('data-pot-index'),String(m.index));
      previous=m.end;
    }
    await advance(Infinity);
    for(const page of [p,small]){
      await page.waitForSelector('.split-awards');
      await check(page,final,'pots-finished-'+page.viewportSize().width);
      assert.equal(await page.locator('#stage .bank .chips').count(),0);
      await page.click('.split-awards summary');
      const parts=await page.locator('.split-awards>div').allInnerTexts();
      assert.equal(parts.length,3);
      assert.ok(parts[0].includes('抽水 10'));
      for(const e of payouts)assert.ok(parts[e.pot_index].includes(game.hand.seats[e.seat].name+' 分得 '+e.amount.toLocaleString('en-US')));
    }
    await small.click('[data-ui=bb]');
    await check(small,final,'pots-bb-320');
    assert.match(await small.innerText('.pot-tray'),/100\.15 BB/);
    await small.click('[data-ui=bb]');
    // Eight distinct matched levels. The unmatched 250 from seat nine is
    // returned before collection. A short stack can win only the main pot.
    const nine=await api('create',{name:'One',capacity:9,bots:0,sb:10,bb:20,
      buy_in:500,min_buy_in:500,max_buy_in:5000});
    const tickets=[nine];
    for(let i=1;i<9;i++)tickets.push(await api('join',{room:nine.room,name:'Player '+(i+1),buy_in:500+i*250}));
    let many=await api('state',null,nine);
    many=await api('command',{seq:many.seq,action:'start'},nine);
    for(let i=0;i<9;i++){
      const actor=many.hand.actor;
      many=await api('command',{seq:many.seq,action:'all_in'},tickets[actor]);
    }
    assert.equal(many.hand.street,'finished');
    assert.deepEqual(many.hand.events.filter(e=>e.kind==='return').map(e=>e.amount),[250]);
    const full=await view(320,'reduce',nine);
    const expected=Array.from({length:8},(_,i)=>[i?(9-i)*250:4500,
      Array.from({length:9-i},(_,j)=>i+j).join(',')]);
    for(const width of [320,390,768,1360]){
      await full.setViewportSize({width,height:844});
      await check(full,expected,'pots-eight-'+width);
      if(width<=390){
        await full.waitForSelector('.pot-scroll-hint');
        assert.match(await full.innerText('.pot-scroll-hint'),/8 个池.*滑动/);
        assert.ok(await full.locator('.pot-tray').evaluate(tray=>{
          tray.scrollTop=tray.scrollHeight;
          const bottom=tray.lastElementChild.getBoundingClientRect().bottom;
          const visible=tray.scrollTop>0&&bottom<=tray.getBoundingClientRect().bottom+1;
          tray.scrollTop=0;
          return visible;
        }));
      }
    }
    assert.deepEqual(errors,[]);
    console.log('TABLE POTS OK · 5 players, folded ante, 500 returned, 2003 / 1500 / 1000, fee 10, per-pot flights and eligibility; 9 players, 8 pots, BB and 320–1360 px');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
