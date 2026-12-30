// Deal actual hands and audit the call price, public prefix and range model.
// All answers come from the running server, including cancellation races.
'use strict';
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {mkdir}=require('node:fs/promises');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const chips=s=>Number(s.replaceAll(',','').replace('−','-'));
const close=(x,y)=>assert.ok(Math.abs(x-y)<.000501,x+' differs from '+y);

(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data'),url=String(line).trim().split(/\s+/)[1];
    const endpoint=url+'/api/study/call-equity';
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const ctx=await browser.newContext({viewport:{width:1360,height:970},reducedMotion:'reduce'});
    ctx.setDefaultTimeout(45000);
    const page=await ctx.newPage();
    const errors=[],calls=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(r.url()===endpoint)calls.push(r);});
    if(process.env.POKERLAB_WEB_OVERLAY)await page.route(/\/(?:replay\.js|review\.js|call-equity\.(?:js|css))$/,r=>
      r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
    async function api(route,data,ticket){
      const headers=ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{};
      const r=await ctx.request.fetch(url+'/api/'+route,{headers,data,method:data?'POST':'GET'});
      assert.ok(r.ok(),route+' '+r.status()+' '+(r.ok()?'':await r.text()));
      return r.json();
    }
    async function deal(stacks,moves,rake_cap=10,ante=0){
      const host=await api('create',{name:'SecretHero',capacity:stacks.length,bots:0,sb:10,bb:20,
        min_buy_in:40,max_buy_in:500,buy_in:stacks[0],rake_bps:rake_cap?500:0,rake_cap,ante});
      const who=[host];
      for(const buy_in of stacks.slice(1))who.push(await api('join',{room:host.room,name:'Private'+who.length,buy_in}));
      const state=i=>api('state',undefined,who[i]);
      for(const [i,a] of [[0,'start'],...moves]){
        const {seq,hand}=await state(i);
        if(a!=='start')assert.equal(hand.actor,i);
        await api('command',{seq,...(typeof a==='number'?{action:'raise_to',to:a}:{action:a})},who[i]);
      }
      const views=await Promise.all(who.map((_,i)=>state(i)));
      for(const v of views)assert.equal(v.hand.street,'finished');
      return views;
    }
    async function width(w){
      await page.setViewportSize({width:w,height:w<=390?876:970});
    }
    async function shot(name){
      await page.locator('.ce-widget').evaluate(e=>e.scrollIntoView({block:'start'}));
      const overflow=await page.evaluate(()=>[document.documentElement,...document.querySelectorAll(
        '#history, .ce-widget, .ce-widget [data-ce-result], .ce-widget [data-ce-previous]')].some(
        el=>el.scrollWidth>el.clientWidth+1));
      assert.equal(overflow,false,name+' overflow');
      if(process.env.SHOTS){
        await mkdir(process.env.SHOTS,{recursive:true});
        await page.screenshot({path:path.join(process.env.SHOTS,'call-review-'+name+'.png')});
      }
    }
    await page.goto(url+'/#replay');
    let reference;
    async function answer({me,replay},street,closed,action='call'){
      reference=null;
      const i=replay.findIndex(f=>f.actor===me&&f.street===street&&f.legal?.call_add);
      assert.ok(i>=0);
      const frame=replay[i];
      await page.setInputFiles('#history-file',{name:'hand.json',mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify({me,replay}))});
      await page.waitForFunction(()=>document.getElementById('seek')?.value==='0');
      await page.click('#hand-report-open');
      const price=page.locator('#hand-report [data-frame="'+i+'"] [data-closing-price]');
      assert.equal(await price.count(),Number(closed));
      const quoted=closed?await price.innerText():null;
      await page.click('#hand-report-close');
      await page.locator('#seek').evaluate((e,v)=>{e.value=v;e.dispatchEvent(new Event('input'));},i);
      const before=calls.length;
      assert.equal(await page.locator('.ce-case').count(),0);
      if(await page.isVisible('#replay-drill')){
        assert.equal(await page.isVisible('#replay-call'),closed);
        assert.equal(await page.locator('.rr-question').count(),0);
        assert.equal(await page.locator('[data-ce-result]').count(),0);
        if(!closed)return;
        await page.click('#replay-call');
        assert.ok(await page.isVisible('#replay-drill'));
      }
      const posted=page.waitForResponse(r=>r.url()===url+'/api/study/review');
      await page.click('[data-move='+action+']');
      const resp=await posted;
      assert.equal(resp.status(),200,await resp.text());
      await page.waitForSelector('.rr-answer,#rr-repeat');
      assert.equal(await page.locator('.ce-case').count(),Number(closed),await page.innerText('#review'));
      assert.equal(await page.locator('.rr-context [data-closing-price]').count(),Number(closed));
      assert.equal(calls.length,before);
      if(closed){
        assert.equal(await page.innerText('.rr-context [data-closing-price]'),quoted);
        // The range audit has its own assumptions. Its reference must keep
        // the original call row from the displayed review model, even when
        // the player folded or later edited the opponents' ranges.
        const response=await resp.json();
        const model=await page.getAttribute('.rr-answer','data-model');
        const name={adaptive:'翻前自我对弈',fallback:'基础模拟',rollout:'基准模拟'}[model];
        assert.ok(name,model);
        const main=model==='adaptive'?response.adaptive:response;
        const ev=main.actions.find(a=>a.action==='call').ev;
        assert.ok(Number.isFinite(ev));
        close(chips(await page.innerText('#rr-values [data-eval="call"] strong')),ev);
        reference={name,ev};
      }
      return {frame,quoted,query:resp.request().postDataJSON()};
    }
    async function solve(choice='.ce-case>summary',want=200){
      const wait=page.waitForResponse(endpoint);
      await page.click(choice);
      const response=await wait;
      const r=await response.json(),req=response.request(),q=req.postDataJSON();
      assert.equal(response.status(),want,JSON.stringify(r).slice(0,300));
      assert.equal(req.headers()['x-token'],undefined);
      assert.equal(req.headers()['x-room'],undefined);
      assert.doesNotMatch(req.postData(),/SecretHero|Private|roster|payout|showdown|original|replay/);
      await page.waitForSelector('[data-ce-status]',{state:'hidden'});
      if(want!==200){
        assert.ok(await page.isVisible('[data-ce-error]'));
        assert.ok(await page.isHidden('[data-ce-result]'));
        return;
      }
      assert.ok(await page.isVisible('[data-ce-result]'),(await page.innerText('[data-ce-error]'))+JSON.stringify(r).slice(0,600));
      assert.equal(await page.getAttribute('[data-ce-verdict]','data-ce-verdict'),r.verdict);
      close(chips(await page.innerText('[data-ce-ev]')),r.call_ev);
      const note=await page.innerText('[data-ce-result]');
      const cited=/上方(.+?)的跟注 EV 为 ([^，]+)，/.exec(note);
      assert.ok(cited,note);
      assert.equal(cited[1],reference.name);
      close(chips(cited[2]),reference.ev);
      close(chips(await page.innerText('[data-ce-total]')),r.contestable);
      assert.equal(await page.locator('[data-ce-pot]').count(),r.pots.length);
      assert.equal(q.model,r.model);
      return {r,q};
    }
    function verifyPrefix({frame,query},q){
      assert.deepEqual(q.position.hole,frame.seats[frame.actor].cards);
      assert.deepEqual(q.position.board,frame.board);
      assert.deepEqual(q.position,Object.fromEntries(Object.entries(query).filter(([k])=>[
        'history','board','viewer','hole','rake_bps','rake_cap','sb','bb','ante','stacks','button'].includes(k))));
      assert.deepEqual(q.ranges,frame.seats.map(()=>null));
      assert.equal(q.model,'conditioned_v2');
    }
    const hu=await deal([120,80],[[0,'all_in'],[1,'call']],4);
    const pre=await answer(hu[1],'preflop',true,'fold');
    const preRead=await solve();
    verifyPrefix(pre,preRead.q);
    assert.equal(preRead.r.refund,40);
    assert.equal(preRead.r.contestable,156);
    assert.equal(pre.quoted,'跟注后净可争 156 · 回本需分得 38.46%');
    assert.equal(preRead.r.call_add,60);
    assert.equal(preRead.r.method,'sampled');
    assert.equal(preRead.r.samples,32768);
    await page.click('.ce-assumptions>summary');
    await shot('preflop');
    const raised=await solve('[data-ce-more]');
    assert.equal(raised.r.samples,131072);
    close(raised.r.margin95,preRead.r.margin95/2);
    const three=await deal([90,150,180],[[0,'call'],[1,'call'],[2,'check'],[1,'all_in'],[2,'call'],[0,'call']]);
    await answer(three[2],'flop',false); // seat 0 is still facing the wager
    const ready=await answer(three[0],'flop',true);
    const first=await solve();
    verifyPrefix(ready,first.q);
    assert.equal(first.r.pot,390);
    assert.equal(first.r.rake,10);
    assert.equal(first.r.contestable,260);
    assert.equal(ready.quoted,'跟注后净可争 260 · 回本需分得 26.92%');
    assert.equal(first.r.call_add,70);
    assert.deepEqual(first.r.pots.map(p=>p.eligible),[[0,1,2],[1,2]]);
    assert.equal(first.r.pots[1].payout,0);
    await page.click('.ce-ledger>summary');
    assert.match(await page.innerText('[data-ce-pot="1"]'),/不能争/);
    await shot('three');
    await width(320);
    await shot('three-320');
    await page.selectOption('[data-ce-model]','uniform');
    assert.ok(await page.isHidden('[data-ce-result]'));
    assert.ok(await page.isVisible('[data-ce-previous]'));
    const random=await solve('[data-ce-run]');
    assert.equal(random.r.model,'uniform');
    assert.deepEqual(random.q.position,first.q.position);
    await page.click('[data-ce-custom]>summary');
    const cardPool=[...'23456789TJQKA'].flatMap(r=>[...'shdc'].map(s=>r+s));
    const free=cardPool.filter(c=>![...first.q.position.hole,...first.q.position.board].includes(c));
    const a=free.slice(0,2),b=free.slice(2,4);
    await page.fill('[data-ce-range="1"]',first.q.position.hole.join(''));
    await solve('[data-ce-run]',422);
    await page.fill('[data-ce-range="1"]',a.join(''));
    await page.fill('[data-ce-range="2"]',b.join('')+':0.5');
    const fixed=await solve('[data-ce-run]');
    assert.equal(fixed.r.method,'exact');
    assert.equal(fixed.r.boards,903);
    assert.deepEqual(fixed.q.ranges,[null,a.join(''),b.join('')+':0.5']);
    const fixedDeal=await api('study/showdown',{button:first.q.position.button,board:first.q.position.board,
      rake_bps:500,rake_cap:10,seats:[{paid:90,cards:first.q.position.hole},{paid:150,cards:a},{paid:150,cards:b}]});
    close(fixed.r.call_ev,fixedDeal.seats[0].payout-70);
    await page.click('.ce-assumptions>summary');
    await shot('custom-320');
    // Preserve a real response on the wire until the viewer has moved.
    let notify,release;
    const held=new Promise(resolve=>notify=resolve),go=new Promise(resolve=>release=resolve);
    await page.route(endpoint,async route=>{
      const upstream=await route.fetch();notify();
      await go;
      await route.fulfill({response:upstream}).catch(()=>{});
    },{times:1});
    await page.selectOption('[data-ce-model]','conditioned_v2');
    await page.click('[data-ce-run]');
    await held;
    await page.click('#forward');
    release();
    assert.equal(await page.locator('.ce-widget').count(),0);
    await width(390);
    const river=await deal([200,200],[[0,'call'],[1,'check'],[1,20],[0,'call'],
      [1,'check'],[0,'check'],[1,40],[0,'call']],0);
    const onRiver=await answer(river[0],'river',true);
    assert.ok(await page.isVisible('#replay-drill'));
    const priced=await solve();
    verifyPrefix(onRiver,priced.q);
    assert.equal(priced.r.method,'exact');
    assert.equal(priced.r.boards,990);
    assert.equal(priced.r.call_add,40);
    assert.equal(priced.r.pot,160);
    assert.equal(onRiver.quoted,'跟注后净可争 160 · 回本需分得 25%');
    await shot('river-390');
    await page.click('[data-replay="retry"]');
    assert.ok(await page.isVisible('[data-move="call"]'));
    assert.ok(await page.isVisible('#replay-drill'));
    assert.equal(await page.locator('.ce-case').count(),0);
    const waiting=await deal([180,200],[[0,'call'],[1,'check'],[1,20],[0,'call'],[1,40],[0,'fold']]);
    await answer(waiting[0],'flop',false); // later streets are still possible
    const blind=await deal([55,120,40],[[0,'call'],[1,'call']],10,36);
    await answer(blind[0],'preflop',false); // short BB posted 4, caller puts in 19 and SB still owes 9
    const covered=await deal([40,120,40],[[0,'call']],10,36);
    await answer(covered[0],'preflop',true); // SB covers both short stacks at 4 and gets 6 back
    const shortPrice=await solve();
    assert.equal(shortPrice.r.call_add,4);
    assert.equal(shortPrice.r.refund,6);
    assert.equal(shortPrice.r.pot,120);
    const folded=await deal([120,150,110],[[0,'fold'],[1,'call'],[2,'check'],[1,'all_in'],[2,'call']]);
    await answer(folded[2],'flop',true);
    const withFold=await solve();
    assert.equal(withFold.r.ranges[0].source,'conditioned_v2');
    assert.equal(withFold.r.ranges[0].folded,true);
    assert.equal(await page.locator('[data-ce-range="0"]').count(),0);
    await page.evaluate(()=>window.dispatchEvent(new Event('pokerlab-account-reset')));
    assert.equal(await page.locator('.ce-widget').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS replay closing call · main model and reference EV, preflop, short call, pending action, future bets, V2 folded ranges, exact river, refunds, side pots, custom weights, 320/390/1360, privacy, cancellation');
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
