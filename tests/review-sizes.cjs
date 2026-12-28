// The player types a street total, compares exact amounts, and inspects the
// corresponding simulated replies. Keep sizing pilot deals out of the answer.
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
      crypto.getRandomValues=a=>a instanceof Uint32Array&&a.length===1?a.fill(1718231948):random(a);
    });
    const shot=async name=>{
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'size-'+name+'.png'),animations:'disabled'});
    };
    async function act(selector){
      const wait=p.waitForResponse(r=>r.url()===review);
      await p.click(selector);
      const r=await wait;
      assert.equal(r.status(),200);
      return r.json();
    }
    await p.goto(url+'/?test=amounts#multiway');
    assert.equal(await p.locator('[data-other-sizes]').count(),0);
    await p.fill('#rr-amount','55');
    const before=await act('[data-move=raise_to]');
    const base=await act('[data-other-sizes]');
    assert.equal(sent.length,2);
    assert.deepEqual(sent[1].include_to,[49,55]);
    assert.ok(sent[1].optimize_sizes&&sent[1].explain);
    assert.equal(base.sizing.status,'validated');
    assert.equal(base.sizing.rounds.length,3);
    assert.deepEqual(base.sizing.fixed_to,[44,71,120,142]);
    const total=a=>a.action==='all_in'?142:a.to||a.action;
    const row=t=>'[data-rs-to="'+t+'"]';
    const money=t=>row(t)+' b';
    const verify=async r=>{
      await p.waitForSelector('#rs-input:enabled');
      assert.equal(await p.locator('[data-rs-to]').count(),r.actions.length);
      for(const a of r.actions){
        close(await p.innerText(money(total(a))),a.ev);
        const v=before.actions.find(b=>total(b)===total(a));
        if(v&&r.samples===before.samples)assert.equal(v.ev,a.ev);
      }
    };
    await verify(base);
    assert.match(await p.innerText('.rs-message strong'),/弃牌/);
    assert.equal(await p.locator('[data-rs-to="142"]').count(),1);
    await p.locator('#history .flights').waitFor({state:'detached'});
    assert.equal(await p.innerText('#history .pot b'),'131');
    assert.match(await p.innerText(row(55)),/你选的/);
    assert.match(await p.innerText(row(49)),/原行动/);
    await shot('compare');
    for(const width of [941,780,390,320,1360]){
      await p.setViewportSize({width,height:844});
      const dim=await p.locator('#review-sizes').evaluate(e=>[e.scrollWidth,e.clientWidth]);
      assert.ok(dim[0]<=dim[1]+1,width+' '+dim);
      if(width===390)await shot('phone');
    }
    await p.click(row(49));
    await p.click('#rs-insight');
    const original=base.actions.findIndex(a=>a.to===49);
    assert.equal(await p.inputValue('#ri-action'),String(original));
    close(await p.innerText('#ri-ev strong'),base.actions[original].ev);
    await p.click('[data-ri-close]');
    await p.fill('#rs-input','43');
    await p.click('#rs-form button');
    assert.equal(sent.length,2);
    await p.fill('#rs-input','142');
    await p.click('#rs-form button');
    assert.equal(sent.length,2);
    assert.equal(await p.getAttribute(row(142),'aria-pressed'),'true');
    const fresh=[...Array(97)].map((_,i)=>88+i%51).filter(t=>!base.actions.some(a=>total(a)===t));
    for(const t of fresh.slice(0,2)){
      await p.fill('#rs-input',String(t));
      const data=await act('#rs-form button');
      await p.waitForSelector(row(t)+'[aria-pressed=true]');
      assert.equal(data.samples,base.samples);
      const q=sent.at(-1);
      assert.ok(q.include_to.includes(t)&&!q.optimize_sizes&&q.explain);
      assert.equal(q.seed,sent[1].seed);
      assert.equal(q.include_to.length,new Set(q.include_to).size);
      assert.ok(q.include_to.length<=8);
      await verify(data);
      for(const a of base.actions)assert.equal(data.actions.find(b=>total(b)===total(a)).ev,a.ev);
      await p.click('#rs-insight');
      assert.equal(await p.inputValue('#ri-action'),String(data.actions.findIndex(a=>a.to===t)));
      await p.click('[data-ri-close]');
      if(t===fresh[0])await shot('manual');
    }
    await context.setOffline(true);
    await p.fill('#rs-input',String(fresh[2]));
    await p.click('#rs-form button');
    await p.waitForFunction(()=>document.querySelector('#rs-feedback').textContent.length>0&&
      !document.querySelector('#rs-input').disabled);
    assert.match(await p.innerText('#rs-feedback'),/重试/);
    assert.equal(await p.locator(row(fresh[1])).count(),1);
    await p.click('[data-rs-close]');
    await p.click('[data-other-sizes]');
    await p.waitForSelector('#rs-progress button');
    await context.setOffline(false);
    await p.click('#rs-progress button');
    await p.waitForSelector('#rs-input');
    await p.keyboard.press('Escape');
    await p.waitForSelector('#review-sizes',{state:'hidden'});
    assert.equal(await p.innerText('#history .pot b'),'131');
    await p.click('[data-other-sizes]');
    await p.click('[data-rs-close]');
    await p.click('[data-replay=retry]');
    await p.waitForSelector('#rr-amount');
    assert.equal(await p.innerText('#history .pot b'),'76');
    assert.deepEqual(errors,[]);
    console.log('SIZES OK · 3 rounds, fixed vs custom, exact EV, 2 probes, all-in, nested replies, 320px, retry and abort');
  }finally{await browser?.close();service.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
