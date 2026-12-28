'use strict';
// Browser acceptance of manual range editing, real backend and hand calculations.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs/promises'),path=require('node:path');
const {chromium}=require('playwright');
const binary=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
const endpoint='/api/study/call-equity',shots=process.env.SHOTS;
const close=(a,b,epsilon=1e-8)=>assert.ok(Math.abs(a-b)<epsilon,a+' vs '+b);
(async()=>{
  if(shots)await fs.mkdir(shots,{recursive:true});
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('POKERLAB_')));
  const child=spawn(binary,['--bind','127.0.0.1:0'],{windowsHide:true,env});
  let browser;
  try{
    const url=String((await once(child.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:940},reducedMotion:'reduce'});
    p.setDefaultTimeout(18000);
    const errors=[],requests=[];
    p.on('pageerror',e=>errors.push(String(e)));
    p.on('request',r=>{if(r.url()===url+endpoint)requests.push(r);});
    if(process.env.POKERLAB_WEB_OVERLAY)await p.route(u=>/^\/(?:tools|tools\.js|call-(?:equity|tools)\.(?:js|css))$/.test(u.pathname),route=>{
      const f=new URL(route.request().url()).pathname.slice(1);
      return route.fulfill({path:path.join('apps/web',f==='tools'?'tools.html':f)});
    });
    const shot=async name=>{
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&
        [...document.querySelectorAll('dialog[open],#ct-panel,#ct-form,#ct-answer,.ce-widget,#ct-editor')].every(e=>e.scrollWidth<=e.clientWidth+1)),name+' overflow');
      if(shots)await p.screenshot({path:path.join(shots,'call-'+name+'.png'),animations:'disabled',fullPage:!await p.isVisible('dialog[open]')});
    };
    const width=w=>p.setViewportSize({width:w,height:w<500?844:940});
    const run=async (selector='#ct-calculate')=>{
      const wait=p.waitForResponse(url+endpoint);
      await p.click(selector);
      const response=await wait,q=response.request().postDataJSON(),r=await response.json();
      assert.equal(response.status(),200,JSON.stringify({q,r}));
      assert.equal(q.model,'uniform');
      assert.equal(q.ranges[q.scenario.viewer],null);
      assert.equal(q.ranges.length,q.scenario.seats.length);
      assert.equal(response.request().headers()['x-room'],undefined);
      assert.equal(response.request().headers()['x-token'],undefined);
      await p.waitForSelector('[data-ce-status]',{state:'hidden'});
      await p.waitForSelector('[data-ce-result]:visible,[data-ce-error]:visible');
      assert.ok(await p.isHidden('[data-ce-error]'),await p.innerText('#ct-answer'));
      assert.equal(await p.getAttribute('[data-ce-verdict]','data-ce-verdict'),r.verdict);
      const shown=Number((await p.innerText('[data-ce-ev]')).replace('−','-').replaceAll(',',''));
      close(shown,r.call_ev,.00051);
      assert.equal(await p.locator('[data-ce-pot]').count(),r.pots.length);
      if(p.viewportSize().width<=390&&selector!=='[data-ce-more]'){
        const visible=await p.evaluate(()=>document.querySelector('[data-ce-verdict]').getBoundingClientRect().top>=0&&
          document.querySelector('[data-ce-required]').getBoundingClientRect().bottom<=innerHeight);
        assert.ok(visible,'Narrow screens should show the decision and break-even share without another scroll');
      }
      return {q,r};
    };
    const example=k=>p.selectOption('#ct-example',k);
    const cell=c=>'[data-ct-class="'+c+'"]';
    const weight=n=>p.click('[data-ct-weight="'+n+'"]');
    await p.goto(url+'/tools#call-equity');
    await p.waitForSelector('#ct-grid button');
    assert.equal(await p.locator('#ct-grid button').count(),169);
    assert.equal(requests.length,0,'Do not submit example or edited cards automatically');
    assert.equal(await p.innerText('#ct-tally'),'18 组合 · 按权重折合 13 / 990');
    await shot('matrix');
    const first=await run();
    assert.equal(first.r.method,'exact');
    assert.equal(first.r.boards,18);
    assert.equal(first.r.ranges[1].combos,18);
    close(first.r.payout,200*3/13);
    close(first.r.call_ev,-50/13);
    close(first.r.required_share,.25);
    assert.equal(first.r.verdict,'fold');
    await shot('river');
    await p.click('#ct-change');
    await weight(50);
    assert.equal(await p.locator('#ct-grid [tabindex="0"]').count(),1);
    await p.focus(cell('JJ'));
    await p.keyboard.press('ArrowRight');await p.keyboard.press('Space');
    assert.match(await p.inputValue('#ct-range'),/JTs:0\.5/);
    assert.match(await p.innerText('#ct-tally'),/折合 14 \//);
    assert.equal(requests.length,1);
    const second=await run();
    close(second.r.call_ev,50/7);
    assert.equal(second.r.verdict,'call');
    await p.click('.ct-comparison summary');
    assert.match(await p.innerText('.ct-comparison'),/-3\.846/);
    await shot('compare');
    await width(390);await shot('compare-390');
    await p.click('#ct-change');
    await p.fill('#ct-range','KsAs:0.125 2s2d:0.4 QJs:.5 88+ A5s-A3s');
    await p.fill('#ct-weight','12.5');
    await p.click(cell('JTo'));
    const exact=await p.inputValue('#ct-range');
    for(const term of ['KsAs:0.125','2s2d:0.4','QJs:0.5','JTo:0.125','88','AA','A4s'])assert.ok(exact.split(' ').includes(term),term);
    await p.click(cell('AKs'));
    assert.equal(await p.inputValue('#ct-range'),exact);
    assert.match(await p.innerText('#ct-problem'),/指定具体花色/);
    await shot('suits-390');
    await p.click(cell('JTo'));
    assert.doesNotMatch(await p.inputValue('#ct-range'),/JTo/);
    const specific=await run('#ct-mobile-go');
    assert.match(specific.q.ranges[1],/KsAs:0.125/);
    assert.equal(specific.r.ranges[1].combos,Number((await p.textContent('#ct-tally')).split(' ')[0]));
    await width(320);
    await p.click('#ct-change');
    await p.click('[data-ct-set="all"]');
    assert.equal(await p.innerText('#ct-tally'),'990 组合 · 按权重折合 990 / 990');
    await shot('matrix-320');
    await p.click('#ct-zoom');
    await p.click(cell('72o'));
    assert.equal(await p.getAttribute(cell('72o'),'aria-pressed'),'mixed');
    await p.click('#ct-zoom');
    await p.click('[data-ct-set="broadway"]');
    assert.ok(await p.isHidden('#ct-problem'));
    await p.click('[data-ct-set="clear"]');
    // With these exposed cards at least one combo remains for each class.
    // The 169 grid actions must partition all 45 choose 2 combinations.
    await weight(100);
    await p.locator('#ct-grid button').evaluateAll(buttons=>buttons.forEach(b=>b.click()));
    assert.equal((await p.inputValue('#ct-range')).split(' ').length,169);
    assert.equal(await p.innerText('#ct-tally'),'990 组合 · 按权重折合 990 / 990');
    const full=await run('#ct-mobile-go');
    assert.equal(full.r.ranges[1].combos,990);
    assert.equal(full.r.boards,990);
    await p.click('#ct-change');
    await p.click('[data-ct-set="clear"]');
    const before=requests.length;
    for(const input of ['', 'AA AK AKs','AcKd','AKo:0','22-23o','AJs:1.1','AcKd KdAc','AK,','* 22','<img src=x>','TT'+'　'.repeat(8000)+'JJ']){
      await p.fill('#ct-range',input);
      await p.click('#ct-mobile-go');
      assert.ok(await p.isVisible('#ct-problem'),input.slice(0,25));
      assert.equal(await p.locator('#ct-panel img').count(),0);
    }
    assert.equal(requests.length,before);
    await p.click('[data-ct-set="tight"]');
    await p.fill('#ct-board','Ac 2d 3s');
    await p.click('#ct-calculate');
    assert.match(await p.innerText('#ct-message'),/重复/);
    await p.click('[data-ct-pick="board"]');
    assert.ok(await p.isDisabled('[data-ct-card="Ac"]'));
    await p.click('#ct-clear');
    await p.click('[data-ct-card="2d"]');
    await p.click('[data-ct-card="2c"]');
    assert.ok(await p.isDisabled('#ct-apply'));
    await p.click('[data-ct-card="2h"]');
    await shot('cards-320');
    await p.click('#ct-apply');
    assert.ok(await p.isDisabled(cell('22')));
    await p.fill('#ct-call','51');
    await p.click('#ct-calculate');
    assert.match(await p.innerText('#ct-message'),/最高投入/);
    await p.click('#ct-match');
    assert.equal(await p.inputValue('#ct-call'),'50');
    assert.equal(requests.length,before);
    await example('side');
    await p.fill('#ct-paid-4','1501');await p.click('#ct-calculate');
    assert.match(await p.innerText('#ct-message'),/已弃牌/);
    await p.fill('#ct-paid-4','3');
    await p.locator('#ct-fee summary').click();
    await p.fill('#ct-rate','2.251');await p.click('#ct-calculate');
    assert.match(await p.innerText('#ct-message'),/两位小数/);
    await p.fill('#ct-rate','2.25');
    await p.fill('#ct-cap','0');await p.click('#ct-calculate');
    assert.match(await p.innerText('#ct-message'),/封顶/);
    assert.equal(requests.length,before);
    await example('side');
    const side=await run();
    assert.equal(side.r.pot,4503);
    assert.equal(side.r.rake,10);
    assert.deepEqual(side.r.pots.map(s=>[s.gross,s.eligible]),[[2003,[0,1,2,3]],[1500,[0,1,3]],[1000,[0,3]]]);
    assert.equal(side.q.ranges[4],null);
    assert.ok(await p.isHidden('.ct-comparison details'));
    await p.click('.ce-ledger summary');
    await shot('side-320');
    await width(1360);await shot('side');
    await p.click('#ct-edit-3');
    assert.equal(await p.inputValue('#ct-range'),'Ts9s AKs');
    await p.fill('#ct-range','JJ 99');
    await p.check('#ct-fold-3');
    assert.notEqual(await p.inputValue('#ct-opponent'),'3');
    await p.uncheck('#ct-fold-3');
    await p.selectOption('#ct-opponent','3');
    assert.equal(await p.inputValue('#ct-range'),'JJ 99');
    await example('short');
    const short=await run();
    assert.equal(short.r.refund,40);assert.equal(short.r.pot,160);
    assert.equal(short.r.contestable,160);
    await example('pre');
    const pre=await run();
    assert.equal(pre.r.method,'sampled');
    assert.equal(pre.r.samples,32768);
    await width(390);
    await shot('preflop-390');
    const more=await run('[data-ce-more]');
    assert.equal(more.r.samples,131072);
    assert.ok(more.r.margin95<pre.r.margin95);
    for(const n of [3,4,5,6,7,8,9]){
      await p.selectOption('#ct-count',String(n));
      assert.ok(await p.isHidden('[data-ce-result]'));
      if(n===9){
        await p.selectOption('#ct-viewer','8');
        await p.selectOption('#ct-button','7');
        await p.fill('#ct-paid-8','20');
        await p.check('#ct-fold-0');
      }
      const {q,r}=await run();
      assert.equal(q.scenario.seats.length,n);assert.equal(r.pot,100*n-(n===9?80:0));
      if(n===9){
        assert.equal(q.scenario.viewer,8);assert.equal(q.scenario.button,7);
        assert.equal(q.ranges[0],null);
        assert.equal(q.ranges[8],null);
        await p.click('.ce-assumptions summary');
        await shot('nine-390');
      }
    }
    await example('wide');
    await p.fill('#ct-paid-1','10000000000');
    await p.fill('#ct-paid-0','9999999950');
    const large=await run();
    assert.equal(large.r.pot,20000000000);
    await width(320);await shot('large-320');
    // Delay an actual backend response and verify that editing, changing
    // tabs or ending the account never leaves a stale result in the panel.
    async function interrupted(change){
      let resume,ready,settle,timeout;
      const started=new Promise((r,reject)=>{
        ready=r;
        timeout=setTimeout(()=>reject(Error('call-equity response timed out')),18000);
      });
      const hold=new Promise(r=>{resume=r;});
      const complete=new Promise(r=>{settle=r;});
      const delayed=async route=>{
        const response=await route.fetch();
        ready();await hold;
        await route.fulfill({response}).catch(()=>{});
        settle();
      };
      await p.route(url+endpoint,delayed);
      try{
        await p.click('#ct-calculate');
        await started;
        await change();
      }finally{
        clearTimeout(timeout);
        resume();
        await p.unroute(url+endpoint,delayed);
      }
      await complete;
      await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      assert.equal(await p.locator('[data-ce-result]').count(),0);
    }
    await example('river');
    await interrupted(()=>p.fill('#ct-call','49'));
    await interrupted(()=>p.click('[data-key="equity"]'));
    await p.click('[data-key="call-equity"]');
    assert.equal(await p.inputValue('#ct-call'),'49');
    await interrupted(()=>p.evaluate(()=>window.dispatchEvent(new Event('pokerlab-account-reset'))));
    assert.equal(await p.inputValue('#ct-call'),'50');
    assert.equal(await p.locator('.ct-comparison details').count(),0);
    assert.equal(await p.getAttribute('#ct-practice','href'),'/practice/calls');

    // Enter from a completed practice exercise. Use a non-default hero,
    // fee, turn board, assigned suits, short stack and folded contribution.
    const key='pokerlab.call.practice.v1';
    const transfer=async value=>{
      const n=requests.length;
      await p.evaluate(([k,v])=>sessionStorage.setItem(k,v),[key,value]);
      await p.reload();
      await p.waitForSelector('#ct-grid button');
      assert.equal(await p.evaluate(k=>sessionStorage.getItem(k),key),null);
      assert.equal(requests.length,n);
      assert.ok(await p.isHidden('[data-ce-result]'));
    };
    await transfer(await fs.readFile('sdk/examples/call-equity.json','utf8'));
    assert.equal(await p.inputValue('#ct-button'),'0');
    assert.equal(await p.inputValue('#ct-example'),'practice');
    const exercise={
      model:'uniform',ranges:['KK+:0.75 QJs','AhKd:0.5 A5s-A2s',null,null],
      scenario:{button:1,viewer:2,call_add:40,hole:['Ad','As'],board:['Jh','Tc','2d','6s'],
        seats:[{paid:100,folded:false},{paid:80,folded:false},{paid:60,folded:false},{paid:8,folded:true}],
        rake_bps:250,rake_cap:10}
    };
    await transfer(JSON.stringify(exercise));
    assert.equal(await p.inputValue('#ct-viewer'),'2');
    assert.equal(await p.inputValue('#ct-board'),'Jh Tc 2d 6s');
    assert.equal(await p.inputValue('#ct-rate'),'2.5');
    assert.equal(await p.inputValue('#ct-range'),exercise.ranges[1]);
    assert.ok(await p.isChecked('#ct-fold-3'));
    await width(1360);await shot('practice');
    const after=await run();
    assert.deepEqual(after.q.scenario,exercise.scenario);
    assert.deepEqual(after.q.ranges,exercise.ranges);
    await p.reload();await p.waitForSelector('#ct-grid button');
    assert.equal(await p.inputValue('#ct-example'),'river');
    const {scenario:s}=exercise,extra={...s.seats[1],hole:['Kh','Ac']};
    for(const bad of [
      '{',JSON.stringify({...exercise,position:{viewer:2}}),JSON.stringify({...exercise,room:'private'}),
      JSON.stringify({...exercise,scenario:{...s,seats:[s.seats[0],extra,...s.seats.slice(2)]}}),
      JSON.stringify({...exercise,scenario:{...s,board:['<img src=x>','2d','2s']}}),
      JSON.stringify({...exercise,ranges:['<img src=x>','KK',null,null]}),
      JSON.stringify({...exercise,scenario:{...s,call_add:41}}),
      JSON.stringify({...exercise,ranges:['KK','JJ','TT',null]})
    ]){
      await transfer(bad);
      assert.equal(await p.inputValue('#ct-example'),'river');
      assert.equal(await p.locator('#call-equity img').count(),0);
    }
    assert.deepEqual(errors,[]);
    console.log('PASS call tools · 169 classes, hand blockers, weighted bluffs flip EV, 2–9 seats, fees, chips, exact/estimated, interrupted results, one-time manual practice import, 320/390/1360');
  }finally{await browser?.close();child.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
