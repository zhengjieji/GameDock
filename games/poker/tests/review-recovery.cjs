// Real completed-hand import and HTTP estimates. The transport harness can
// reject or delay a request, or shorten its server-side rollout deadline.
// Never synthesize an EV, a sample count, or a completed training phase.
'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [banner]=await once(server.stdout,'data');
    const base=String(banner).trim().split(/\s+/)[1],endpoint=base+'/api/study/review';
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const p=await browser.newPage({viewport:{width:1360,height:960},reducedMotion:'reduce'});
    p.setDefaultTimeout(45000);
    if(process.env.POKERLAB_WEB_OVERLAY)
      await p.route(/\/review\.(?:js|css)(?:\?.*)?$/,route=>
        route.fulfill({path:path.join('apps/web',new URL(route.request().url()).pathname.slice(1))}));
    const shots=process.env.SHOTS;
    if(shots)await mkdir(shots,{recursive:true});
    const errors=[],sent=[],effects=[];
    const at=q=>p.locator(q),text=q=>p.innerText(q),click=q=>p.click(q);
    const wait=q=>p.waitForSelector(q);
    const seek=i=>at('#seek').evaluate((s,x)=>{s.value=x;s.dispatchEvent(new Event('input'));},i);
    const stats='#rr-stability [role=status]',check='[data-stability]',more='[data-more]',complete='[data-complete]';
    const chosen=()=>text('.rr-row.selected');
    const pause=()=>new Promise(resolve=>effects.push(route=>resolve(route)));
    const crowded=r=>r.fulfill({status:429,json:{error:'busy'}});
    const ask=(s)=>p.waitForResponse(r=>r.url()===endpoint&&s(r.request().postDataJSON()));
    p.on('pageerror',err=>errors.push(err.message));
    await p.route(endpoint,async r=>{
      const q=r.request().postDataJSON();
      assert.ok(!r.request().headers()['x-room']&&!r.request().headers()['x-token']);
      sent.push(q);
      const effect=effects.shift();
      if(effect)return effect(r,q);
      return r.continue();
    });
    // First time the base rollout for this exact deal and menu. Training
    // and the shove check run outside its budget, so omit them only from
    // this calibration probe. Only the actual shortened response goes to
    // the browser. Never lower the requested sample count.
    const deadline=(lo,hi)=>async (route,q)=>{
      const probe=await route.fetch({postData:{...q,adaptive:false,stress:false}});
      const ref=await probe.json(),target=(lo+hi)/2;
      assert.ok(probe.ok()&&ref.samples>0&&ref.elapsed_ms>0,'No rollout timing for deadline calibration');
      const limit=ms=>Math.max(1,Math.min(q.budget_ms,Math.round(ms)));
      let budget=limit(ref.elapsed_ms*target/ref.samples);
      for(let step=0;step<6;step++){
        const response=await route.fetch({postData:{...q,budget_ms:budget}});
        const result=await response.json();
        if(response.ok()&&result.review_ready&&result.samples>lo&&result.samples<hi){
          assert.equal(result.stop_reason,'deadline');
          console.log(q.board.length?'flop':'preflop',ref.samples+' groups in '+ref.elapsed_ms.toFixed(2)+
            ' ms → budget '+budget+' ms, '+result.samples+'/'+q.max_samples+' groups');
          return route.fulfill({response});
        }
        const next=limit(Math.min(budget*4,budget*target/Math.max(1,result.samples||0)));
        budget=next===budget?limit(budget+(result.samples>=hi?-1:1)):next;
      }
      errors.push('Unable to obtain genuine partial answer in ('+lo+', '+hi+')');
      await route.abort();
    };
    async function snapshot(key,focus='.rr-answer'){
      for(const width of [1360,320,390]){
        await p.setViewportSize({width,height:width>500?960:844});
        for(const id of ['#history','#review']){
          assert.ok(await at(id).evaluate(x=>x.scrollWidth<=x.clientWidth+1),id+' overflow at '+width);
        }
        if(shots&&width!==320){
          await at(focus).evaluate(x=>x.scrollIntoView({block:'start'}));
          await p.screenshot({path:path.join(shots,'recovery-'+key+'-'+width+'.png'),animations:'disabled'});
        }
      }
    }
    await p.goto(base+'/#replay');
    await p.setInputFiles('#history-file','docs/examples/multiway.json');
    await wait('#rr-amount');
    assert.equal(sent.length,0);
    await p.fill('#rr-amount','13');
    effects.push(crowded);
    await click('[data-move=raise_to]');
    await wait('#rr-repeat');
    assert.match(await text('#review'),/已选 加注到 13.*服务繁忙/s);
    assert.equal(await at('[data-eval]').count(),0);
    assert.equal(sent[0].max_samples,2000);
    assert.deepEqual(sent[0].include_to,[7,13]);
    await snapshot('first','#review');

    const recovered=ask(q=>q.explain);
    await click('#rr-repeat');
    const first=await (await recovered).json();
    await wait('.rr-answer[data-model=adaptive]');
    assert.deepEqual(sent[1],sent[0]);
    assert.equal(first.samples,2000);
    assert.equal(first.adaptive.samples,2000);
    assert.match(await text('[data-main-count]'),/自我对弈.*2,000 组/);
    assert.equal(await text('[data-base-count]'),'2,000 组');
    const original=await chosen();
    assert.match(original,/加注到 13.*你选的/s);

    // Step 1 is genuine. Cancel step 2, try an unavailable larger budget,
    // then finish step 2 and rate-limit step 3. Seeds survive both failures.
    effects.push(null);
    const second=pause();
    await click(check);
    const blocked=await second;
    assert.equal(sent.length,4);
    assert.ok(await p.isDisabled(more));
    await click(check);
    await blocked.abort();
    await wait(more+':enabled');
    assert.match(await text(check),/继续复核.*1\/3/);
    assert.match(await text(stats),/取消复核.*保留/);
    effects.push(crowded);
    await click(more);
    await wait('[data-review-error]:visible');
    assert.match(await text('[data-review-error]'),/服务繁忙/);
    assert.equal(sent[4].max_samples,10000);
    assert.deepEqual(sent[4].include_to,[7,13]);
    assert.equal(await chosen(),original);
    assert.match(await text(check),/继续复核.*1\/3/);
    effects.push(null,crowded);
    await click(check);
    await wait(more+':enabled');
    assert.equal(sent.length,7);
    assert.deepEqual(sent[5],sent[3]);
    assert.match(await text(check),/继续复核.*2\/3/);
    assert.match(await text(stats),/服务繁忙.*已完成的 2 步/);
    assert.ok(await at('[data-review-error]').isHidden());
    assert.equal(await at('[data-stable-action]').count(),0);
    await snapshot('continue','.rr-after:has([data-stability])');
    await click(check);
    await wait('[data-stable-action]');
    assert.equal(sent.length,8);
    assert.deepEqual(sent[7],sent[6]);
    assert.equal(sent[2].training_seed,sent[0].seed);
    assert.equal(sent[3].seed,sent[0].seed);
    assert.equal(sent[6].seed,sent[0].seed);
    assert.equal(new Set([sent[0].seed,sent[2].seed,sent[3].training_seed,sent[6].training_seed]).size,4);
    const prior=await text('#rr-stability');

    // A 10k fitted result with fewer than the original 2k base trials
    // cannot silently replace a complete answer or a completed check.
    effects.push(deadline(8,2000));
    const rejected=ask(q=>q.max_samples===10000);
    await click(more);
    const small=await (await rejected).json();
    assert.ok(small.samples<first.samples&&small.adaptive.samples===10000);
    await p.waitForFunction(()=>document.querySelector('[data-review-error]')?.textContent.includes('基础模拟'));
    assert.equal(await chosen(),original);
    assert.equal(await text('#rr-stability'),prior);
    assert.equal(await text('[data-base-count]'),'2,000 组');

    effects.push(deadline(2000,10000));
    const upgraded=ask(q=>q.max_samples===10000);
    await click(more);
    const partial=await (await upgraded).json();
    await wait(complete);
    assert.deepEqual(sent[9],sent[4]);
    assert.equal(partial.adaptive.samples,10000);
    assert.ok(partial.samples>first.samples&&partial.samples<10000);
    const partialCount=partial.samples.toLocaleString('en-US')+' / 10,000 组';
    assert.equal(await text('[data-base-count]'),partialCount);
    assert.ok((await text('.rr-partial')).includes(partialCount));
    assert.match(await text('[data-main-count]'),/10,000 组/);
    assert.equal(await at('[data-stable-action],[data-more]').count(),0);
    assert.equal(await text(check),'稳定性复核');
    assert.match(await chosen(),/加注到 13.*你选的/s);
    await snapshot('partial');
    effects.push(crowded);
    const priorValues=await text('.rr-values');
    await click(complete);
    await wait('[data-review-error]:visible');
    assert.equal(await text('.rr-values'),priorValues);
    assert.deepEqual(sent[10],sent[4]);
    // A base-only improvement to the same target does not invalidate
    // a verified step if the original fitted answer is byte-for-byte equal.
    effects.push(null,crowded);
    await click(check);
    await wait(complete+':enabled');
    assert.match(await text(check),/继续复核.*1\/3/);
    const interrupted=sent.at(-1);
    assert.equal(interrupted.max_samples,10000);
    const fallback=ask(q=>q.max_samples===10000);
    await click(complete);
    const full=await (await fallback).json();
    assert.equal(full.samples,10000);
    await at(complete).waitFor({state:'detached'});
    assert.deepEqual(sent.at(-1),sent[4]);
    assert.equal(await text('[data-base-count]'),'10,000 组');
    assert.equal(await text('.rr-values'),priorValues);
    assert.match(await text(check),/继续复核.*1\/3/);

    // Leave the frame during a new 10k review. A different street must
    // render its own amount and actual base-only sampling progress.
    const held=pause();
    await click(check);
    const old=await held;
    assert.deepEqual(sent.at(-1),interrupted);
    await seek(7);
    await old.abort();
    await wait('.rr-question');
    assert.equal(await at('[data-eval],[data-stability]').count(),0);
    effects.push(deadline(8,2000));
    await p.fill('#rr-amount','55');
    await click('[data-move=raise_to]');
    await wait(complete);
    assert.deepEqual(sent.at(-1).include_to,[49,55]);
    assert.match(await text('[data-main-count]'),/模拟 EV.*\/ 2,000 组/);
    assert.match(await chosen(),/加注到 55.*你选的/s);
    await click(complete);
    await at(complete).waitFor({state:'detached'});
    assert.equal(sent.at(-1).max_samples,2000);
    assert.match(await text('[data-main-count]'),/模拟 EV.*2,000 组/);
    assert.equal(await at('[data-stability]').count(),0);

    // A new identity while the first review response is in flight must
    // invalidate both the private hand's answer and any resume controls.
    await seek(0);
    await p.fill('#rr-amount','13');
    await click('[data-move=raise_to]');
    await wait(check);
    assert.equal(await text(check),'稳定性复核');
    assert.equal(await at('[data-stable-action]').count(),0);
    const account=pause();
    await click(check);
    const waiting=await account;
    await p.evaluate(()=>Object.defineProperty(window.riverAccount,'username',{value:'other-study-user'}));
    await waiting.continue();
    await wait('#review [role=alert]');
    assert.match(await text('#review'),/当前账号已切换/);
    assert.equal(await at('[data-eval],[data-more],[data-complete],[data-stability]').count(),0);
    assert.deepEqual(errors,[]);
    assert.equal(effects.length,0);
    console.log('REVIEW RECOVERY OK · retained 13, checks 1+1+1, base '+partial.samples+
      '/10000 → 10000, postflop 55, frame and account isolation');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
