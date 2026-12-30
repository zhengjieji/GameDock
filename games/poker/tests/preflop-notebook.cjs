'use strict';
// Exercise real policies and independent evaluations. Transport can fail or
// defer a response but never supplies a synthetic EV, rank or action.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');

(async()=>{
  const lib=process.env.POKERLAB_LIBRARY;
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',
    ['--bind','127.0.0.1:0',...(lib?['--preflop-library',lib]:[])],{windowsHide:true});
  let browser;
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const context=await browser.newContext({viewport:{width:1360,height:970},reducedMotion:'reduce'});
    const p=await context.newPage();
    p.setDefaultTimeout(20000);
    if(process.env.POKERLAB_WEB_OVERLAY)
      await context.route(/\/(?:practice\/preflop|preflop\.(?:js|css))(?:\?.*)?$/,r=>{
        const f=path.basename(new URL(r.request().url()).pathname);
        return r.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    const errors=[],requests=[],effects=[],api=url+'/api/study/preflop_drill';
    p.on('pageerror',e=>errors.push(e.message));
    await p.route(api,route=>{
      const q=route.request().postDataJSON();
      if(!q.robust)return route.continue();
      requests.push(q);
      return (effects.shift()||(()=>route.continue()))(route);
    });
    const busy=route=>route.fulfill({status:429,json:{error:'队列繁忙'}});
    const at=s=>p.locator(s),wait=s=>at(s).first().waitFor(),click=s=>at(s).click(),read=s=>at(s).innerText();
    const reply=pred=>p.waitForResponse(r=>r.url()===api&&pred(r.request().postDataJSON()));
    const shots=process.env.SHOTS;
    if(shots)await mkdir(shots,{recursive:true});
    const start=async(hero,seed)=>{
      await p.fill('#pf-cards',hero);
      await p.evaluate(value=>{
        const native=crypto.getRandomValues.bind(crypto);
        crypto.getRandomValues=arr=>{
          if(!(arr instanceof Uint32Array&&arr.length===1))return native(arr);
          delete crypto.getRandomValues;arr[0]=value;return arr;
        };
      },seed);
      await click('#pf-form button[type=submit]');await at('#pf-editor').waitFor({state:'hidden'});
      await wait('#pf-deal');
      assert.equal(await at('#pf-precise,#pf-precision,#pf-robust').count(),0);
    };
    const answer=async selector=>{
      const pending=reply(q=>q.answer);
      await click(selector);
      const res=await pending;
      assert.ok(res.ok());
      const response=await res.json();
      await wait('#pf-precise');
      await at('#pf-stop').waitFor({state:'hidden'});
      assert.ok(response.adaptive);
      return {q:res.request().postDataJSON(),response};
    };
    assert.ok(lib,'Requires a preflop library');
    const snapshot=()=>p.evaluate(()=>JSON.parse(localStorage.getItem('pokerlab.preflop.v3.null')));
    const score=async()=>{const h=await snapshot();delete h.cash.saved;return h;};
    const saved=async()=> (await snapshot()).cash.saved;
    const screenshot=async (name,width,focus)=>{
      await p.setViewportSize({width,height:width<=390?844:970});
      if(focus)await at(focus).evaluate(e=>e.scrollIntoView({block:'center'}));
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&
        [...document.querySelectorAll('#pf-notes,#pf-prompt,#pf-change,.pf-result')].every(e=>e.scrollWidth<=e.clientWidth+1)),'overflow '+width);
      if(shots)await p.screenshot({path:path.join(shots,'notebook-'+name+'.png'),animations:'disabled'});
    };
    const blind=async()=>{
      await wait('[data-action=all_in]');
      assert.match(await read('.pf-role'),/自主复练.*不计分/);
      assert.equal(await at('#pf-study,#pf-to,#pf-precision,#pf-range,#pf-change,#pf-verdict').count(),0);
      assert.doesNotMatch(await read('#pf-prompt'),/EV 变化|原选择|原行动|最高项|三次都/);
    };
    await p.goto(url+'/practice/preflop?mode=cash');await wait('#pf-deal');
    await click('#pf-library');await click('[data-spot="three-sb-vs-btn-85"] [data-play]');await wait('#pf-to');
    await click('#pf-config');await wait('#pf-fixed');
    await start('AsKd',2720403788);
    await answer('[data-action=raise_to][data-to="85"]');
    await click('#pf-precise');await wait('#pf-robust');
    const model=reply(q=>q.robust);
    await click('#pf-robust');await wait('#pf-robust-title');
    const first=await (await model).json();
    const other=await context.newPage();
    await other.goto(url+'/practice/preflop?mode=cash');await other.waitForSelector('#pf-deal');
    assert.ok(await other.isHidden('#pf-saved'));
    await click('#pf-mark');await other.waitForSelector('#pf-saved');
    await other.click('[data-action=fold]');await other.waitForSelector('#pf-precise');
    await other.locator('#pf-stop').waitFor({state:'hidden'});
    assert.equal((await saved()).length,1);
    await click('#pf-unmark');await other.locator('#pf-saved').waitFor({state:'hidden'});
    await other.click('#pf-next');await other.waitForSelector('#pf-deal');
    await other.click('[data-action=fold]');await other.waitForSelector('#pf-precise');
    await other.locator('#pf-stop').waitFor({state:'hidden'});
    assert.deepEqual(await saved(),[]);
    await other.close();
    await p.waitForFunction(()=>document.querySelector('#pf-stats b')?.textContent==='3');
    const initial=await score();
    await click('#pf-mark');await wait('#pf-saved');
    const [d]=await saved();
    assert.equal(d.count,'robust');assert.equal(d.selected.to,85);
    assert.deepEqual(d.choices,first.choices);
    assert.deepEqual(Object.keys(d).sort(),['c','choices','count','hero','s','selected']);
    assert.equal(d.hero,'AsKd');assert.equal(d.c.library.training_seed,42);
    await p.reload();await wait('#pf-deal');await click('#pf-saved');
    await wait('#pf-notes li');assert.doesNotMatch(await read('#pf-notes'),/85|全压|第一名|更高/);
    await screenshot('list',390);
    await click('#pf-notes li button:first-child');await blind();
    await screenshot('blind',1360);
    let unblock;
    const pending=new Promise(start=>effects.push(async route=>{
      await new Promise(done=>{unblock=done;start();});
      await route.abort().catch(()=>{});
    }));
    await click('[data-action=all_in]');await pending;
    await click('#pf-note-stop');await wait('#pf-recalc');unblock();
    assert.match(await read('#pf-prompt'),/已停止等待/);
    assert.deepEqual(await saved(),[d]);
    effects.push(busy);
    await click('#pf-recalc');await wait('#pf-recalc');
    await click('#pf-unit');await click('#pf-unit');
    assert.ok(await at('#pf-recalc').isVisible());
    assert.equal(await at('#pf-precision,#pf-verdict').count(),0);
    assert.match(await read('#pf-prompt'),/队列繁忙/);
    assert.deepEqual(await score(),initial);assert.deepEqual(await saved(),[d]);
    const after=reply(q=>q.robust);await click('#pf-recalc');await wait('#pf-change');
    const computed=await (await after).json();
    assert.deepEqual(requests[0],requests.at(-1));
    assert.deepEqual(first.robust.profiles,computed.robust.profiles);
    const counts=computed.robust.profiles.map(f=>f.response_counts.find((_,i)=>d.choices[i].action==='all_in'));
    assert.ok(counts.some(c=>c.untrained>0));
    const support=at('#pf-precision .pf-support');
    await support.locator('summary').click();
    const text=await support.innerText();
    for(const c of counts)assert.ok(text.includes(c.untrained.toLocaleString('en-US')+' / '+c.decisions.toLocaleString('en-US')));
    await support.locator('summary').click();
    const i=d.choices.findIndex(a=>a.action==='all_in'),j=d.choices.findIndex(a=>a.to===85);
    const compare=async expected=>{
      const actual=await at('[data-note-delta]').allTextContents();
      assert.equal(actual.length,expected.length);
      expected.forEach((v,i)=>assert.ok(Math.abs(Number(actual[i])-v)<=.000501));
    };
    await compare(computed.robust.profiles.map(f=>(f.ev[i]-f.ev[j])/d.c.bb));
    assert.match(await read('#pf-change'),/85.*全压/);
    await screenshot('result',1360,'#pf-change');
    await click('#pf-change summary');
    await screenshot('comparison',320,'#pf-change');
    await click('#pf-unit');await wait('#pf-change');
    await click('#pf-robust-return');await wait('#pf-robust');
    assert.equal(await at('[data-note-delta]').count(),1);
    await click('#pf-robust');await wait('#pf-robust-title');
    await click('#pf-retry');await blind();
    await click('[data-to="85"]');await wait('#pf-change');
    assert.match(await read('#pf-change'),/相同.*0 BB/);
    assert.deepEqual(await score(),initial);assert.deepEqual(await saved(),[d]);
    await click('#pf-unmark');assert.deepEqual(await saved(),[]);
    assert.ok(await at('#pf-saved').isHidden());
    await click('#pf-retry');await blind();await click('[data-action=all_in]');await wait('#pf-change');
    await click('#pf-mark');
    assert.equal((await saved())[0].selected.action,'all_in');
    await click('#pf-retry');await blind();await click('[data-action=all_in]');await wait('#pf-change');
    assert.match(await read('#pf-change'),/相同.*0 BB/);
    await click('#pf-unmark');
    await click('#pf-next');await wait('#pf-to');
    await p.fill('#pf-to','103');await answer('#pf-bet');
    await click('#pf-precise');await wait('#pf-robust');await click('#pf-mark');
    const [custom]=await saved(),state=await score();
    assert.equal(custom.c.second,103);assert.equal(custom.c.include,85);
    await click('#pf-practice-note');await blind();
    assert.equal(await at('[data-to="85"],[data-to="103"]').count(),2);
    const quick=reply(q=>q.precision_samples===32768);
    await click('[data-action=fold]');await wait('#pf-change');
    const single=(await (await quick).json()).precision.actions;
    await compare([ -single.find(a=>a.to===103).ev/custom.c.bb ]);
    assert.deepEqual(await score(),state);
    await screenshot('choice',390,'#pf-change');
    await click('#pf-saved');await click('#pf-notes li button:last-child');
    assert.ok(await at('#pf-notebook').isHidden());assert.deepEqual(await saved(),[]);
    await click('#pf-mark');await click('#pf-clear');await click('#pf-forget');await wait('#pf-deal');
    assert.ok(await at('#pf-saved').isHidden());assert.equal((await snapshot()).cash.count,0);
    await click('#pf-config');
    if(await at('#pf-fixed').isVisible())await click('#pf-manual');
    await p.selectOption('#pf-n','3');await p.selectOption('#pf-spot','face');await p.selectOption('#pf-hero','1');
    for(const [key,v] of [['sb',5],['bb',10],['ante',0],['open',30]])await p.fill('#pf-'+key,String(v));
    await p.check('#pf-custom');
    for(const [i,n] of [50,1000,50].entries())await at('#pf-stacks input').nth(i).fill(String(n));
    await start('AsKd',42);await p.fill('#pf-to','57');await answer('#pf-bet');
    await click('#pf-precise');await wait('#pf-robust');await click('#pf-mark');
    const prev=await snapshot();
    await click('#pf-practice-note');await blind();await click('[data-action=all_in]');await wait('#pf-change');
    assert.match(await read('#pf-change'),/等效.*0 BB/);
    await p.evaluate(()=>Object.defineProperty(window.riverAccount,'username',{value:'another-user'}));
    await click('#pf-unmark');
    assert.deepEqual(await snapshot(),prev);
    assert.equal(await p.evaluate(()=>localStorage.getItem('pokerlab.preflop.v3."another-user"')),null);
    assert.deepEqual(errors,[]);
    console.log('PASS blind practice, exact menu, three paired differences, retry, equivalent bets, unscored replay, account ownership');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
