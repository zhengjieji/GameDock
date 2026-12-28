// Run with the same Playwright environment as tests/browser.cjs.
'use strict';
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {mkdir,readFile}=require('node:fs/promises');

(async()=>{
  const binary=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(binary,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
      args:['--disable-background-networking']});
    const p=await browser.newPage({viewport:{width:1360,height:900}});
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:lab|(?:lab|range-view|range-equity|practice)\.(?:css|js))$/,r=>{
        const file=new URL(r.request().url()).pathname.slice(1);
        return r.fulfill({path:path.join('apps/web',file.includes('.')?file:file+'.html')});
      });
    }
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route('**/examples/BTN-BB-Js8h4c.json',r=>r.fulfill({path:'docs/examples/BTN-BB-Js8h4c.json'}));
    }
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    p.setDefaultTimeout(12000);
    const on=selector=>p.locator(selector);
    const doc=JSON.parse(await readFile('docs/examples/BTN-BB-Js8h4c.json','utf8'));
    const click=selector=>on(selector).click();
    let calls=0,jobs=0,last;
    const study='**/api/study/range-equity';
    p.on('request',r=>{
      if(r.url().endsWith('/range-equity'))calls++;
      if(r.url().endsWith('/jobs')&&r.method()==='POST')jobs++;
    });
    const shot=async name=>{
      const dir=process.env.SHOTS;
      if(!dir)return;
      await mkdir(dir,{recursive:true});
      await on('#context').evaluate(el=>el.scrollIntoView({block:'start'}));
      await p.screenshot({path:path.join(dir,'duel-'+name+'.png'),animations:'disabled'});
    };
    async function fit(width){
      await p.setViewportSize({width,height:width<=500?844:988});
      const check=await p.evaluate(()=>[
        document.documentElement.scrollWidth,
        [...document.querySelectorAll('#range-duel .eq-half,#range-duel button,#range-duel table,#eq-deals,.eq-bands')]
          .filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+2)
          .map(e=>e.outerHTML.slice(0,100))
      ]);
      assert.deepEqual(check,[width,[]]);
    }
    const panel=s=>'[data-eq-panel="'+s+'"]';
    const cell=(s,h)=>panel(s)+' [data-eq-class="'+h+'"]';
    const tab=t=>click('[data-eq-tab="'+t+'"]');
    const ready=async()=>{
      await p.waitForSelector('#eq-body:visible,#range-duel [role=alert]:visible');
      if(await p.isVisible('#range-duel [role=alert]'))throw Error(await p.innerText('#range-duel [role=alert]'));
    };
    const score=x=>+((100*x).toFixed(2))+'%';
    async function checkScore(){
      for(const s of ['oop','ip']){
        assert.equal(await on('[data-eq-score="'+s+'"]').textContent(),score(last[s].equity));
      }
    }
    async function query(fn){
      const response=p.waitForResponse(r=>r.url().endsWith('/range-equity')&&r.status()===200);
      await fn();
      last=await (await response).json();
      await ready();await checkScore();
      return last;
    }
    await p.goto(url+'/lab');
    await p.setInputFiles('#file',{name:'study.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(doc))});
    await p.waitForSelector('#browser:visible,#problem:visible');
    if(await p.isVisible('#problem'))throw Error(await p.innerText('#problem'));
    assert.equal(calls,0);
    const first=await query(()=>click('#view-equity'));
    assert.deepEqual(first.board,['Js','8h','4c']);
    assert.equal(first.oop.combos.length,1151);
    assert.equal(first.ip.combos.length,1176);
    assert.equal(await on('.eq-cells > *').count(),338);
    assert.equal(await on('#policy-workspace').isVisible(),false);
    await click(cell('oop','AQs'));
    const chosen=first.oop.combos.filter(c=>/^A(.)Q\1$/.test(c.combo));
    for(const h of chosen){
      assert.equal(await on(panel('oop')+' [data-eq-combo="'+h.combo+'"] td b').textContent(),score(h.equity));
    }
    assert.ok(chosen.length>=3);
    await fit(1360);await shot('matrix-1360');
    await fit(780);await fit(390);await shot('matrix-390');await fit(320);
    await click('[data-eq-side="ip"]');
    assert.ok(await p.isHidden(panel('oop')));
    assert.ok(await p.isVisible(panel('ip')));
    await fit(1360);
    await tab('dist');
    const bins=await on('[data-eq-kind="band"]').evaluateAll(rows=>rows.map(row=>[+row.dataset.eqBin,...[...row.querySelectorAll('b')].map(b=>b.textContent)]));
    for(const [i,a,b] of bins){
      for(const [side,pct] of [['oop',a],['ip',b]]){
        const hands=first[side].combos.filter(c=>c.reach>0&&Math.min(4,Math.floor(c.equity*5))===i);
        assert.equal(pct,score(hands.reduce((s,c)=>s+c.reach,0)));
      }
    }
    const slider=on('#eq-percentile');
    await slider.focus();await slider.press('End');
    for(const s of ['oop','ip']){
      const hi=Math.max(...first[s].combos.filter(c=>c.reach).map(c=>c.equity));
      assert.equal(await on('#eq-readout [data-eq-player="'+s+'"] b').textContent(),score(hi));
    }
    await slider.evaluate(e=>{e.value='62';e.dispatchEvent(new Event('input'))});
    await slider.blur();
    await shot('distribution-1360');await fit(390);await shot('distribution-390');await fit(320);
    const button=on('[data-eq-show][data-eq-player="oop"]'),picked=await button.getAttribute('data-eq-show');
    await button.click();
    assert.equal(await on(panel('oop')+' [data-eq-combo="'+picked+'"]').count(),1);
    await tab('dist');await click('[data-eq-kind="band"][data-eq-bin="2"]');
    assert.equal(await on('[data-eq-unfilter]').innerText(),'40–60% ×');
    await fit(320);await click('[data-eq-unfilter]');
    await tab('dist');await on('[data-eq-kind="made"]').first().click();await click('[data-eq-unfilter]');
    await tab('next');await fit(320);await shot('next-320');await fit(1360);
    assert.equal(await on('[data-eq-deal]').count(),49);
    await click('[data-eq-side="ip"]');
    await on('[data-eq-deal="Ah"]').hover();
    assert.ok((await on('#eq-impact').innerText()).includes(score(first.next.find(r=>r.card==='Ah').probability)));
    await shot('next-1360');
    assert.equal(calls,1);
    const turn=await query(()=>click('[data-eq-deal="Ah"]'));
    assert.equal(score(turn.ip.equity),score(first.next.find(r=>r.card==='Ah').ip));
    assert.equal(await on('[data-eq-policy]').count(),0);
    await tab('next');
    const river=await query(()=>click('[data-eq-deal="2d"]'));
    assert.equal(score(river.oop.equity),score(turn.next.find(r=>r.card==='2d').oop));
    assert.deepEqual(river.board,['Js','8h','4c','Ah','2d']);
    assert.equal(await on('[data-eq-tab="next"]').count(),0);
    assert.equal(await on('.eq-runout .card').count(),5);
    assert.ok(await p.isHidden('#test-here'));
    await fit(320);await shot('river-320');await fit(1360);
    await click('[data-eq-undo]');await ready();last=turn;await checkScore();
    await click('[data-eq-clear]');await ready();last=first;await checkScore();
    assert.equal(calls,3);
    assert.ok(await p.isVisible('#test-here'));
    await click(cell('oop','AQs'));
    const single=await query(()=>click(panel('oop')+' [data-eq-pin="AsQs"]'));
    assert.equal(single.oop.combos.length,1);
    assert.equal(score(single.oop.equity),score(chosen.find(r=>r.combo==='AsQs').equity));
    for(const r of single.ip.combos)if(r.combo.includes('As')||r.combo.includes('Qs'))assert.equal(r.reach,0);
    await tab('next');
    assert.equal(await on('[data-eq-deal]').count(),47);
    await tab('grid');await click('[data-eq-policy]');
    const selection=await p.evaluate(()=>rangeView.selection());
    assert.equal(selection.exact,'AsQs');
    assert.ok(await p.isVisible('#range-hand'));
    assert.ok(await p.isHidden('#range-duel'));
    await click('#view-equity');await ready();
    await click('.eq-tools [data-eq-unpin]');await ready();
    assert.equal(calls,4);
    const afterCheck=await query(()=>p.selectOption('#eq-line','0'));
    assert.notEqual(afterCheck.oop.equity,first.oop.equity);
    await click('#view-policy');await click('#actions [data-child="1"]');
    const asIp=await query(()=>click('#view-equity'));
    assert.deepEqual(asIp,afterCheck);
    const afterBet=await query(()=>p.selectOption('#eq-line','1'));
    assert.notEqual(afterBet.ip.equity,asIp.ip.equity);
    await click('#view-policy');await click('#actions [data-child="2"]');
    const asOop=await query(()=>click('#view-equity'));
    assert.deepEqual(asOop,afterBet);
    for(const row of asOop.oop.combos){
      const expected=doc.result.nodes[2].combos.find(c=>c.combo===row.combo);
      assert.ok(expected&&Math.abs(expected.reach-row.reach)<1e-8);
    }
    await click('#trail [data-step="0"]');
    assert.equal(jobs,0);
    await p.route(study,r=>r.fulfill({status:429,body:'busy'}),{times:1});
    await click('#view-equity');await on('#range-duel [role=alert]').waitFor();
    assert.match(await p.innerText('#range-duel'),/队列繁忙/);
    await query(()=>click('[data-eq-retry]'));
    let release;
    const gate=new Promise(resolve=>{release=resolve});
    const intercept=new Promise(resolve=>p.route(study,async r=>{resolve();await gate;await r.abort().catch(()=>{});},{times:1}));
    await p.selectOption('#eq-line','1');
    await intercept;
    await click('[data-eq-exit]');release();
    assert.ok(await p.isHidden('#range-duel'));
    assert.ok(await p.isVisible('#policy-workspace'));
    await p.goto(url+'/');
    await query(()=>p.goto(url+'/lab#ranges'));
    assert.deepEqual(last,first);
    await click('#edit');
    const [popup]=await Promise.all([p.waitForEvent('popup'),click('#ranges-example')]);
    await popup.waitForSelector('#eq-body:visible');
    assert.equal(await popup.textContent('[data-eq-score="ip"]'),score(first.ip.equity));
    assert.ok(await popup.evaluate(()=>!window.opener));
    await popup.close();
    assert.ok(await p.isVisible('#builder'));
    assert.equal(jobs,0);
    assert.deepEqual(errors,[]);
    console.log('DUEL OK · 1151 vs 1176, two actors, exact hand EV, ranges after check and bet, percentiles, filters, hypothetical runouts, cancellation, retry, mobile');
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
