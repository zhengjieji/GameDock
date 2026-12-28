// Exercise real training and grading. Interrupt only transport, never
// synthesize EVs, frequencies or a successful solver response.
'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');

(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  const blockers=[];
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const base=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'});
    p.setDefaultTimeout(30000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:practice\/preflop|(?:preflop|table|chips|styles|session)\.(?:css|js))(?:\?.*)?$/,route=>{
        const f=new URL(route.request().url()).pathname.split('/').pop();
        return route.fulfill({path:path.join('apps/web',f.includes('.')?f:f+'.html')});
      });
    }
    const errors=[],calls=[],sent=[],plan=[];
    p.on('pageerror',e=>errors.push(e.message));
    const click=s=>p.locator(s).click();
    const read=s=>p.locator(s).innerText();
    const wait=s=>p.locator(s).first().waitFor();
    const scratch=()=>p.evaluate(()=>localStorage.getItem('pokerlab.preflop.v3.null'));
    const count=async s=>p.locator(s).count();
    const shot=async name=>{
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'preflop-resume-'+name+'.png'),animations:'disabled'});
    };
    function hold(){
      let arrived,release;
      const ready=new Promise(resolve=>{arrived=resolve;});
      const blocked=new Promise(resolve=>{release=resolve;});
      const gate={arrived,blocked,release,wait:()=>Promise.race([ready,new Promise((_,reject)=>{
        setTimeout(()=>reject(Error('Expected a pending verification request')),30000).unref();
      })])};
      blockers.push(gate);
      return gate;
    }
    const endpoint=base+'/api/study/preflop_drill';
    await p.route(endpoint,async route=>{
      const q=route.request().postDataJSON();
      if(!q.inspect||q.training_seed==null)return route.continue();
      calls.push(q);
      const stage=plan.shift();
      if(stage==='busy')return route.fulfill({status:429,json:{error:'分析队列繁忙'}});
      if(stage==='stale'){
        // An authentic but stale reply must fail validation and not count
        // as the next independent training step.
        return route.fulfill({response:sent[0].response});
      }
      if(stage&&stage.blocked){
        stage.arrived(q);
        await stage.blocked;
        return route.abort().catch(()=>{});
      }
      if(stage!=='run'){
        errors.push('unexpected extra verification');
        return route.abort();
      }
      const response=await route.fetch({timeout:30000});
      sent.push({response,data:await response.json()});
      return route.fulfill({response});
    });
    const choose=async action=>{
      const response=p.waitForResponse(r=>r.url()===endpoint&&!!r.request().postDataJSON().answer);
      await click('[data-pf-act][data-action="'+action+'"]');
      const data=await (await response).json();
      await wait('#pf-range');
      return data;
    };
    const startManual=async()=>{
      if(await count('#pf-verify'))await click('#pf-verify');
    };
    const progress=async(done,label)=>{
      const text=await read('#pf-review [role=status]');
      assert.ok(text.includes('已完成 '+done+'/3'),text);
      assert.ok(text.includes(label),text);
      assert.equal(await count('#pf-compare,[data-estimate]'),0);
      assert.ok(await p.evaluate(()=>{
        const box=id=>document.querySelector(id).getBoundingClientRect();
        const bar=box('#pf-review');
        return bar.top>=0&&bar.bottom<=innerHeight&&bar.bottom<=box('#pf-estimates').top;
      }),'Review progress and the next action should precede the results and be visible');
    };

    await p.goto(base+'/practice/preflop?mode=cash');
    await wait('#pf-deal');
    await click('#pf-config');
    await p.selectOption('#pf-n','2');
    await p.selectOption('#pf-spot','shove');
    for(const [field,value] of [['sb',2],['bb',11],['ante',0],['buy',220],['cards','AsAh']])
      await p.fill('#pf-'+field,String(value));
    await click('#pf-form button[type=submit]');
    await wait('#pf-deal');
    // Folding aces to the small blind's jam triggers automatic review.
    const last=hold();
    plan.push('run','busy','stale','run',last,'run');
    const first=await choose('fold');
    const seed=first.adaptive.seed;
    await wait('#pf-review [role=alert]');
    await progress(1,'第一次重训');
    assert.match(await read('#pf-review [role=alert]'),/队列繁忙/);
    assert.match(await read('#pf-verify'),/继续复核/);
    assert.match(await read('.pf-role'),/未计分/);
    assert.equal(calls.length,2);
    assert.equal(calls[0].training_seed,seed);
    assert.notEqual(calls[0].seed,seed);
    assert.equal(calls[1].seed,seed);
    assert.notEqual(calls[1].training_seed,seed);
    const provisional=await scratch();
    const before=JSON.parse(provisional).cash;
    assert.equal(before.count,1);
    assert.equal(before.conflicts,1);
    assert.equal(before.misses.length,0);
    assert.doesNotMatch(provisional,/training_seed|action_ev|frequencies|difference_se/);
    await shot('busy');
    await click('#pf-verify');
    await wait('#pf-review [role=alert]');
    await progress(1,'第一次重训');
    assert.match(await read('#pf-review [role=alert]'),/无法复核/);
    assert.deepEqual(calls[2],calls[1]);
    await click('#pf-verify');
    await last.wait();
    await progress(2,'正在第二次重训');
    assert.deepEqual(calls[3],calls[1]);
    assert.equal(calls[4].seed,seed);
    assert.notEqual(calls[4].training_seed,calls[1].training_seed);
    assert.equal(await read('#pf-stop'),'停止等待');
    await shot('running');
    await click('#pf-stop');
    last.release();
    await progress(2,'已停止等待');
    assert.equal(await scratch(),provisional);
    await shot('stopped');
    // Formatting and redrawing the same result must not invalidate it.
    await click('#pf-unit');
    await p.setViewportSize({width:320,height:740});
    await p.locator('#pf-verify').scrollIntoViewIfNeeded();
    await progress(2,'已停止等待');
    await shot('narrow');
    await click('#pf-verify');
    await wait('#pf-compare,#pf-review [role=alert]');
    assert.equal(await count('#pf-compare'),1,await read('#pf-review'));
    assert.deepEqual(calls[5],calls[4]);
    assert.equal(calls.length,6);
    assert.equal(sent.length,3);
    assert.equal(await count('#pf-review [role=status],#pf-stop,#pf-verify'),0);
    const result=JSON.parse(await scratch()).cash;
    assert.equal(result.count,1);
    assert.equal(result.conflicts,0);
    assert.equal(result.misses.length,1);
    const fits=sent.map(s=>s.data.adaptive);
    for(const [i,a] of first.adaptive.actions.entries()){
      const mean=(a.ev+fits[1].actions[i].ev+fits[2].actions[i].ev)/3;
      const row='[data-result="'+a.action+'"] b';
      assert.equal(Number((await read(row)).replaceAll(',','')),+mean.toFixed(3));
    }
    await click('[data-estimate=redraw]');
    for(const a of fits[0].actions){
      const row='[data-result="'+a.action+'"] b';
      assert.equal(Number((await read(row)).replaceAll(',','')),+a.ev.toFixed(3));
    }

    // Even the identical question and seed must start over after a new
    // answer. Changing deals while waiting must discard all old progress.
    await p.setViewportSize({width:1360,height:900});
    for(let i=0;i<2;i++){
      await click('#pf-retry');
      await wait('#pf-deal');
      assert.equal(await count('#pf-review,[data-result]'),0);
      const blocked=hold();
      plan.push('run',blocked);
      const offset=calls.length;
      const retry=await choose('call');
      assert.equal(retry.adaptive.seed,seed);
      await startManual();
      await blocked.wait();
      assert.deepEqual(calls.slice(offset),calls.slice(0,2));
      await progress(1,'正在第一次重训');
      await click('#pf-stop');
      blocked.release();
      await progress(1,'已停止等待');
    }
    const pending=hold();
    plan.push(pending);
    await click('#pf-next');
    await wait('#pf-deal');
    assert.equal(await count('#pf-review,[data-result]'),0);
    const next=await choose('call');
    await startManual();
    const query=await pending.wait();
    assert.equal(query.training_seed,next.adaptive.seed);
    assert.notEqual(query.training_seed,seed);
    await progress(0,'正在换牌估值');
    await click('#pf-next');
    pending.release();
    await wait('#pf-deal');
    assert.equal(await count('#pf-review,[data-result]'),0);
    assert.equal(plan.length,0);
    assert.deepEqual(errors,[]);
    console.log('PASS cash review resume, stale results, manual stop, re-answer and new deal');
  }finally{
    for(const h of blockers)h.release();
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
