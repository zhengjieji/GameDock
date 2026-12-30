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
    p.setDefaultTimeout(100000);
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
      if(focus)await at(focus).evaluate(e=>e.scrollIntoView({block:'start'}));
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&
        [...document.querySelectorAll('#pf-notes,#pf-prompt,#pf-change,.pf-result')].every(e=>e.scrollWidth<=e.clientWidth+1)),'overflow '+width);
      if(shots)await p.screenshot({path:path.join(shots,'branches-'+name+'.png'),animations:'disabled'});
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
    await start('AsKd',109);
    await answer('[data-action=raise_to][data-to="85"]');
    await click('#pf-precise');await wait('#pf-robust');
    const model=reply(q=>q.robust);
    await click('#pf-robust');await wait('#pf-robust-title');
    const first=await (await model).json();
    assert.equal(first.branch_check,undefined);
    const old=await read('#pf-robust-title'),before=await score();
    assert.ok(await at('#pf-branch').isVisible());
    effects.push(busy);
    await click('#pf-branch');await wait('#pf-precision [role=alert]');
    assert.equal(await read('#pf-robust-title'),old);
    assert.match(await read('#pf-precision'),/队列繁忙/);
    let release;
    const blocked=new Promise(ready=>effects.push(async route=>{
      await new Promise(done=>{release=done;ready();});
      await route.abort().catch(()=>{});
    }));
    await click('#pf-branch');await blocked;
    assert.equal(await read('#pf-branch'),'停止等待');
    await click('#pf-branch');release();
    assert.equal(await read('#pf-robust-title'),old);
    const pending=reply(q=>q.branch_check);
    await click('#pf-branch');
    const payload=await (await pending).json();
    await wait('#pf-branch-title,#pf-precision [role=alert]');
    assert.ok(await at('#pf-branch-title').isVisible(),await read('#pf-precision'));
    const m=payload.branch_check;
    assert.equal(m.profiles.length,6);
    assert.deepEqual(payload.robust.profiles,first.robust.profiles);
    assert.equal(await at('[data-branch-profile]').count(),6);
    assert.deepEqual(await score(),before);
    const [own,jam]=[payload.choices.findIndex(a=>a.to===85),payload.choices.findIndex(a=>a.action==='all_in')];
    const shown=(actual,v)=>assert.ok(Math.abs(Number(actual.replaceAll(',',''))-v/10)<=.000501,actual+' vs '+v);
    shown(await read('[data-branch-new]'),m.validated_max_regret);
    shown(await read('[data-branch-old]'),m.baseline_validated_max_regret);
    assert.ok(m.validated_max_regret<m.baseline_validated_max_regret);
    assert.equal(await at('[data-branch-weight]').count(),m.strategy.filter(w=>w>0).length);
    for(const j of m.representative_indices.filter(i=>i!==own)){
      await p.selectOption('#pf-alternative',String(j));
      const cells=await at('[data-branch-gap]').allInnerTexts();
      await click('#pf-branch-values summary');
      const absolute=await at('[data-branch-ev]').allInnerTexts();
      assert.equal(absolute.length,12);
      absolute.forEach((v,k)=>shown(v,m.profiles[Math.floor(k/2)].ev[k%2?j:own]));
      await click('#pf-branch-values summary');
      assert.equal(cells.length,6);
      for(const [k,c] of cells.entries()){
        const f=m.profiles[Math.floor(k/2)+k%2*3], [v,se]=c.split('±');
        shown(v.trim(),f.ev[j]-f.ev[own]);shown(se.trim(),f.difference_se[j][own]);
      }
    }
    await p.selectOption('#pf-alternative',String(jam));
    await screenshot('desktop',1360,'#pf-precision');await screenshot('mobile',390,'#pf-precision');
    await click('#pf-branch-details summary');await screenshot('small',320,'#pf-branch-details');
    await click('#pf-unit');
    assert.equal(await at('#pf-alternative').inputValue(),String(jam));
    assert.match(await read('#pf-branch-deltas'),/BB/);
    await click('#pf-unit');
    await click('#pf-branch-return');
    assert.equal(await read('#pf-robust-title'),old);
    const count=requests.length;
    await click('#pf-branch');await wait('#pf-branch-title');
    assert.equal(requests.length,count);
    await click('#pf-mark');
    const [entry]=await saved();assert.equal(entry.count,'branch');
    await p.reload();await wait('#pf-deal');await click('#pf-saved');
    assert.match(await read('#pf-notes'),/两种应对模型/);
    await click('#pf-notes li button:first-child');await blind();
    const replay=reply(q=>q.branch_check);
    await click('[data-action=all_in]');
    const result=await (await replay).json();
    await wait('#pf-change');
    assert.deepEqual(result.branch_check.profiles,m.profiles);
    const differences=await at('[data-note-delta]').allTextContents();
    assert.equal(differences.length,6);
    differences.forEach((x,i)=>shown(x,m.profiles[i].ev[jam]-m.profiles[i].ev[own]));
    await screenshot('blind-retry',390,'#pf-precision');
    assert.deepEqual(await score(),before);
    // Reject a mismatched original profile, preserving the visible result.
    await click('#pf-next');await wait('#pf-to');await answer('[data-action=call]');
    await click('#pf-precise');await wait('#pf-robust');
    await click('#pf-robust');await wait('#pf-robust-title');
    const next=await read('#pf-robust-title');
    effects.push(async route=>route.fulfill({json:payload}));
    await click('#pf-branch');await wait('#pf-precision [role=alert]');
    assert.equal(await read('#pf-robust-title'),next);
    assert.equal(await at('#pf-branch-title').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS independent response models, all action deltas & errors, holdout comparison, stop/retry, stale result, blind replay and narrow widths');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
