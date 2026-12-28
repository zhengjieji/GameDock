// Exercise both signs of a real river comparison. Alter payloads only to test error recovery.
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const close=(a,b)=>assert.ok(Math.abs(Number(a.replaceAll(',',''))-b)<.000501,a+' differs from '+b);
(async()=>{
  const service=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [banner]=await once(service.stdout,'data');
    const url=String(banner).trim().split(/\s+/)[1];
    const review=url+'/api/study/review';
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const context=await browser.newContext({viewport:{width:1360,height:840}});
    const p=await context.newPage(),errors=[],sent=[];
    p.setDefaultTimeout(12000);
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{if(r.method()==='POST'&&r.url()===review)sent.push(r.postDataJSON())});
    await p.addInitScript(()=>{
      const random=crypto.getRandomValues.bind(crypto);
      crypto.getRandomValues=a=>a instanceof Uint32Array&&a.length===1?a.fill(20261226):random(a);
    });
    const shot=async name=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'response-'+name+'.png'),animations:'disabled'});
    };
    async function act(selector){
      const wait=p.waitForResponse(r=>r.url()===review);
      await p.click(selector);
      const r=await wait;
      assert.equal(r.status(),200);
      return r.json();
    }
    const home=url+'/?sample=1#river-response';
    await p.goto(home);
    await p.waitForSelector('#rr-amount');
    assert.match(await p.innerText('#counter'),/河牌.*11 *\/ *14/);
    assert.equal(await p.locator('.rc-check,.rr-answer,[data-eval]').count(),0);
    assert.equal(sent.length,0);
    assert.ok(await p.isVisible('#replay-drill'));
    const choose='[data-move=raise_to]';
    await p.click('#review [data-size="10"]');
    await shot('question');
    const r=await act(choose),q=sent.at(-1);
    assert.equal(q.response_check,true);
    assert.equal(q.history.length,7);
    assert.deepEqual(q.board,['Qs','Js','Ts','2h','3c']);
    assert.deepEqual(q.hole,['Kh','8c']);
    assert.deepEqual(q.include_to,[10]);
    assert.doesNotMatch(JSON.stringify(q),/Ac|Td|Lin|Lee/);
    assert.equal(r.samples,2000);
    await p.waitForSelector('.rr-answer');
    const answer=p.locator('.rr-answer');
    assert.equal(await answer.getAttribute('data-rc-status'),'split');
    assert.match(await p.innerText('.rr-context'),/决策前底池 10/);
    await p.locator('#history .flights').waitFor({state:'detached'});
    assert.equal(await p.innerText('#history .pot b'),'20');
    assert.deepEqual(await p.locator('.rr-context .ri-code').allInnerTexts(),['K♥','8♣','Q♠','J♠','10♠','2♥','3♣']);
    assert.match(await answer.innerText(),/按底池赔率跟注时，过牌 更好/);
    const pct=m=>{
      const a=m.actions.find(a=>a.to===10).replies;
      return Number(((a.call+a.raise)*100/r.samples).toFixed(1));
    };
    const rates=r.response_check.profiles.map(pct);
    assert.ok((await p.innerText('.rc-reason')).includes(rates[0]+'% 升至 '+rates[1]+'%'));
    assert.doesNotMatch(await answer.innerText(),/建议复练|表现最好|你的选择领先/);
    assert.equal(await p.locator('#review .leading').count(),0);
    assert.equal(await p.isVisible('#review .rc-body'),false);
    const panel=answer.locator('.rc-check');
    await panel.locator(':scope > summary').click();
    const pick=(result,amount)=>result.actions.findIndex(a=>amount?a.to===amount:a.action==='check');
    const check=pick(r,0),mine=pick(r,10);
    assert.equal(await panel.locator('select').inputValue(),String(check));
    async function verify(root,result,a,b){
      assert.ok(a>=0&&b>=0&&a!==b);
      for(const m of result.response_check.profiles){
        const row=root.locator('[data-rc-rule="'+m.rule+'"]');
        const nums=await row.locator('span,b').allInnerTexts();
        const x=m.actions[a],y=m.actions[b];
        assert.equal(nums.length,4);
        close(nums[1],x.ev);
        close(nums[2],y.ev);
        close(nums[3],x.ev-y.ev);
        const d=x.ev-y.ev;
        const side=result.samples>=128&&Math.abs(d)>3*x.difference_se[b]&&
          (d>0?x.difference_loo[b][0]>0:x.difference_loo[b][1]<0);
        assert.equal(await row.locator('b').getAttribute('class'),side?d>0?'rc-plus':'rc-minus':'');
      }
    }
    await verify(answer,r,mine,check);
    const dimensions=async (dialog,width)=>{
      await p.setViewportSize({width,height:844});
      const wide=await p.locator(dialog+' .rc-check').evaluate(el=>[el,el.closest('dialog'),...el.querySelectorAll('.rc-pair,.rc-line')]
        .filter(x=>x.scrollWidth>x.clientWidth+1).map(x=>x.className||x.id));
      assert.deepEqual(wide,[],width+'px overflow '+wide);
    };
    await panel.scrollIntoViewIfNeeded();
    await shot('answer');
    for(const w of [320,390,1360]){
      await dimensions('#history',w);
      if(w!==1360){
        await panel.scrollIntoViewIfNeeded();
        assert.ok(await p.locator('.rr-context').evaluate(e=>e.getBoundingClientRect().top>0));
        await shot(String(w));
      }
    }
    await panel.locator('select').selectOption(String(pick(r,5)));
    await verify(answer,r,mine,pick(r,5));
    await panel.locator('.rc-info summary').click();
    assert.match(await panel.innerText(),/7\.5 个百分点/);
    assert.equal(sent.length,1);
    // Keep interception active across injections. Unregistering and
    // installing one-shot routes can miss the next request in Chromium.
    let corrupt=null;
    await p.route(review,async route=>{
      const damage=corrupt;
      if(!damage)return route.continue();
      corrupt=null;
      const resp=await route.fetch();
      assert.equal(resp.status(),200);
      const json=await resp.json();
      damage(json);
      await route.fulfill({response:resp,json});
    });
    const failed=async (selector,damage,feedback)=>{
      let altered=false;
      corrupt=json=>{damage(json);altered=true;};
      // A previous error message can remain in the DOM while hidden.
      // Wait for this exact damaged response and its visible rejection.
      const [reply]=await Promise.all([p.waitForResponse(r=>r.url()===review),p.click(selector)]);
      assert.ok(altered,'request missed the corruption route');
      assert.equal(await reply.finished(),null);
      await p.waitForFunction(s=>{
        const notice=document.querySelector(s);
        return notice?.getClientRects().length&&notice.textContent.includes('跟注对照');
      },feedback);
    };
    for(const damage of [
      d=>delete d.response_check,
      d=>d.response_check.profiles.reverse(),
      d=>d.response_check.profiles[0].actions[0].replies.none++,
      d=>d.response_check.profiles[2].actions[1].shift+=.2,
      d=>d.response_check.profiles[1].actions[0].difference_se[1]+=1,
    ]){
      await failed('[data-more]',damage,'[data-review-error]');
      assert.match(await p.innerText('[data-main-count]'),/2,000/);
      assert.equal(await answer.getAttribute('data-rc-status'),'split');
      await verify(answer,r,mine,pick(r,5));
    }
    const more=await act('[data-more]');
    await p.waitForFunction(()=>document.querySelector('[data-main-count]')?.textContent.includes('10,000'));
    assert.equal(more.samples,10000);
    await verify(answer,more,pick(more,10),pick(more,5));
    const sizing=await act('[data-other-sizes]');
    await p.waitForSelector('#rs-input:enabled');
    const sizes=p.locator('#review-sizes');
    await p.click('[data-rs-to="check"]');
    await sizes.locator('.rc-check>summary').click();
    await verify(sizes,sizing,pick(sizing,10),pick(sizing,0));
    const custom=[7,8,9,11,13,14].filter(n=>pick(sizing,n)<0);
    assert.ok(custom.length>=2);
    await p.fill('#rs-input',String(custom[0]));
    const customResult=await act('#rs-form button');
    await p.waitForSelector('[data-rs-to="'+custom[0]+'"]');
    await verify(sizes,customResult,pick(customResult,10),pick(customResult,custom[0]));
    await shot('sizes');
    for(const w of [320,390,1360])await dimensions('#review-sizes',w);
    await p.fill('#rs-input',String(custom[1]));
    await failed('#rs-form button',d=>d.response_check.seed++,'#rs-feedback');
    await verify(sizes,customResult,pick(customResult,10),pick(customResult,custom[0]));
    await p.click('[data-rs-close]');
    await p.click('[data-replay=retry]');
    assert.equal(await p.locator('.rr-answer,.rc-line').count(),0);
    await p.click('#rewind');await p.click('#forward');
    assert.ok(await p.isVisible('#replay-quick'));
    assert.ok(await p.isHidden('#rr-amount'));
    await p.click('#replay-quick');
    await p.fill('#rr-amount','8');
    const customPick=await act(choose);
    assert.deepEqual(sent.at(-1).include_to,[8,10]);
    await p.waitForSelector('.rr-answer');
    close(await p.innerText('[data-pick-ev]'),customPick.actions[pick(customPick,8)].ev);
    await p.click('[data-replay=retry]');
    const back=await act('[data-move=check]');
    await p.waitForSelector('.rr-answer');
    assert.equal(await answer.getAttribute('data-rc-status'),'split');
    await panel.locator(':scope > summary').click();
    await verify(answer,back,pick(back,0),pick(back,10));
    await p.click('#forward');
    assert.equal(await p.locator('.rc-check').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS real river reversal, both directions, exact EV, manual amount, 6 corrupt responses rejected, 320/390/1360.');
  }finally{await browser?.close();service.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
