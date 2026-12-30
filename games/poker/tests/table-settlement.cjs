'use strict';
// Use only real commands and viewer-specific snapshots, including a
// player who did not act and a player who joined after the payout.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const assert=require('node:assert/strict');
const path=require('node:path');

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
    const host=await api('create',{name:'Nora',capacity:5,bots:0,sb:10,bb:20,
      buy_in:2000,min_buy_in:500,max_buy_in:5000,rake_bps:500,rake_cap:20});
    const join=name=>api('join',{room:host.room,buy_in:2000,name});
    const seats=[host,await join('Theo'),await join('Alex')];
    let game=await api('state',null,host);
    async function act(action,to){
      const player=action==='start'?host:seats[game.hand.seats[game.hand.actor].roster_index];
      game=await api('command',{seq:game.seq,action,to},player);
    }
    async function view(ticket,width=1360){
      const p=await browser.newPage({viewport:{width,height:844},reducedMotion:'reduce'});
      p.setDefaultTimeout(6000);
      p.on('pageerror',e=>errors.push(e.message));
      if(process.env.POKERLAB_WEB_OVERLAY){
        await p.route(u=>u.origin===url&&/^\/(?:[\w-]+\.(?:css|js))?$/.test(u.pathname),r=>
          r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1)||'index.html')}));
      }
      await p.addInitScript(({room,token})=>sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token})),ticket);
      await p.goto(url);
      await p.waitForSelector('#below .results');
      return p;
    }
    async function check(p,label,parts,shot){
      assert.equal(await p.innerText('.hand-net'),label);
      const line=await p.innerText('.hand-summary');
      for(const part of parts)assert.ok(line.includes(part),part+' missing from '+line);
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(shot&&process.env.SHOTS){
        await mkdir(process.env.SHOTS,{recursive:true});
        await p.screenshot({path:path.join(process.env.SHOTS,shot+'.png'),fullPage:true});
      }
    }
    // Button raises, SB calls, BB folds. Flop bet is uncalled.
    await act('start');
    await act('raise_to',100);await act('call');await act('fold');
    await act('check');await act('raise_to',250);await act('fold');
    const hand=game.hand;
    assert.equal(hand.rake,11);
    assert.equal(hand.payouts[0],209);
    assert.equal(hand.seats[0].paid,100);
    assert.equal(hand.events.find(e=>e.kind==='return').amount,250);
    const winner=await view(host);
    await check(winner,'本手净赢 +109 筹码',['分得 209','实投 100','退回 250','全桌抽水 11'],'winner');
    await winner.click('[data-ui=bb]');
    await winner.setViewportSize({width:390,height:844});
    await check(winner,'本手净赢 +5.45 BB',['分得 10.45 BB','实投 5 BB','退回 12.5 BB','全桌抽水 0.55 BB'],'winner-bb');
    assert.ok(await winner.locator('[data-cmd=start]').evaluate(b=>b.getBoundingClientRect().bottom<=innerHeight));
    await winner.click('[data-ui=replay]');
    assert.equal(await winner.inputValue('#seek'),'0');
    await winner.click('#close-history');
    const loser=await view(seats[1],390);
    await check(loser,'本手净输 −100 筹码',['分得 0','实投 100','全桌抽水 11'],'loser');
    assert.ok(!(await loser.innerText('.hand-summary')).includes('退回'));
    await loser.click('[data-ui=bb]');
    await check(loser,'本手净输 −5 BB',['分得 0 BB','实投 5 BB']);
    const replay=game.replay;
    const i=replay.findLastIndex(h=>h.legal&&h.seats[h.actor].roster_index===game.me);
    assert.equal(replay[i].street,'flop');
    const reviews=[];
    loser.on('request',r=>{if(r.url().endsWith('/api/study/review'))reviews.push(r.postDataJSON());});
    await loser.click('[data-ui=hand-report]');
    const ids=replay.flatMap((h,i)=>h.legal&&h.seats[h.actor].roster_index===game.me?[i]:[]);
    assert.equal(ids.length,3);
    assert.deepEqual(await loser.locator('#hand-report [data-frame]').evaluateAll(nodes=>
      nodes.map(n=>Number(n.dataset.frame))),ids);
    assert.equal(await loser.locator('#hand-report [data-hand-drill]').count(),2,'raked heads-up flop after BB folds');
    assert.equal(reviews.length,0);
    await loser.click('#hand-report-run');
    await loser.waitForFunction(()=>document.querySelectorAll('#hand-report [data-hand-more]').length===3,
      null,{timeout:60000});
    assert.equal(reviews.length,ids.length);
    for(const [n,id] of ids.entries()){
      const q=reviews[n],h=replay[id];
      assert.equal(q.rake_bps,500);assert.equal(q.rake_cap,20);
      assert.equal(q.viewer,h.actor);
      assert.deepEqual(q.hole,h.seats[h.actor].cards);
      assert.deepEqual(q.board,h.board);
    }
    const last='#hand-report [data-frame="'+i+'"]';
    assert.equal(await loser.locator(last+' [data-original=true]').getAttribute('data-action'),'fold');
    await loser.click(last+' [data-hand-retry]');
    assert.equal(await loser.inputValue('#seek'),String(i));
    assert.equal(await loser.locator('#review [data-more]').count(),0);
    assert.equal(reviews.length,3);
    await loser.click('#close-history');
    await loser.click('[data-ui=retry-hand]');
    assert.equal(await loser.inputValue('#seek'),String(i));
    assert.equal(await loser.locator('#history .seat:not(.mine) .hole .face').count(),0);
    assert.equal(await loser.locator('#review [data-more]').count(),0);
    const response=loser.waitForResponse(r=>r.url().endsWith('/api/study/review'));
    await loser.click('#review [data-move=call]');
    const res=await response,query=res.request().postDataJSON();
    assert.equal(query.viewer,replay[i].actor);
    assert.deepEqual(query.hole,replay[i].seats[query.viewer].cards);
    assert.deepEqual(query.board,replay[i].board);
    assert.equal(query.history.at(-1).to,250);
    assert.equal((await res.json()).review_ready,true);
    await loser.waitForSelector('#review [data-more]');
    await loser.click('#close-history');
    // A rebuy changes the live balance only, not the old hand's profit.
    game=await api('command',{seq:game.seq,action:'rebuy',buy_in:3000},seats[1]);
    await loser.waitForFunction(seq=>state.seq===seq,game.seq);
    await check(loser,'本手净输 −5 BB',['实投 5 BB']);
    await loser.close();await winner.close();
    // A first-to-act fold pays nothing. The BB gets a blind walk and
    // cannot have a retriable decision despite winning chips.
    await act('start');
    const first=game.hand.actor,blind=(first+2)%3;
    await act('fold');await act('fold');
    const flat=await view(seats[first],320),walk=await view(seats[blind],390);
    await check(flat,'本手持平 0 筹码',['实投 0','分得 0']);
    await flat.click('[data-ui=retry-hand]');
    await flat.waitForSelector('#review [data-move=fold]');
    await check(walk,'本手净赢 +10 筹码',['退回 10','实投 10','分得 20']);
    assert.equal(await walk.locator('[data-ui=retry-hand]').count(),0);
    assert.equal(await walk.locator('[data-ui=hand-report]').count(),0);
    const late=await view(await join('June'),390);
    assert.equal(await late.locator('.hand-net,[data-ui=retry-hand]').count(),0);
    assert.equal(await late.locator('[data-ui=hand-report]').count(),0);
    assert.match(await late.innerText('.hand-summary'),/分得 20/);
    assert.deepEqual(errors,[]);
    console.log('SETTLEMENT OK · win/loss/flat, refund, rake, BB, rebuy, replay, retry, walk, late seat');
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
