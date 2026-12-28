// Real heads-up all-in decisions. Only delay the first redraw request,
// and never manufacture any policy, outcome or verification response.
'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {chromium}=require('playwright');
const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');

(async()=>{
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser,release;
  try{
    const [line]=await once(server.stdout,'data');
    const base=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:1360,height:900},reducedMotion:'reduce'});
    p.setDefaultTimeout(20000);
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/preflop\.js(?:\?.*)?$/,route=>route.fulfill({path:path.join('apps/web','preflop.js')}));
    }
    const errors=[],inspections=[];
    p.on('pageerror',e=>errors.push(e.message));
    const click=s=>p.locator(s).click();
    const read=s=>p.locator(s).innerText();
    const wait=s=>p.locator(s).first().waitFor();
    const cash=()=>p.evaluate(()=>JSON.parse(localStorage.getItem('pokerlab.preflop.v3.null')).cash);
    const endpoint=base+'/api/study/preflop_drill';
    const choose=async action=>{
      const response=p.waitForResponse(r=>r.url()===endpoint&&r.request().postDataJSON().answer?.action===action);
      await click('[data-pf-act][data-action="'+action+'"]');
      const data=await (await response).json();
      await wait('#pf-range');
      assert.equal(data.hero,'AsAh');
      assert.deepEqual(data.choices.map(a=>a.action),['fold','call']);
      assert.equal(data.answer.action,action);
      return data;
    };
    const gate=new Promise(resolve=>{release=resolve;});
    await p.route(endpoint,async route=>{
      const q=route.request().postDataJSON();
      if(!q.inspect||q.training_seed==null)return route.continue();
      inspections.push(q);
      if(inspections.length!==1)return route.continue();
      await gate;
      return route.abort().catch(()=>{});
    });
    await p.goto(base+'/practice/preflop?mode=cash');
    await wait('#pf-deal');
    await click('#pf-config');
    await p.selectOption('#pf-n','2');
    await p.selectOption('#pf-spot','shove');
    for(const [field,value] of [['sb',2],['bb',11],['ante',0],['buy',220],['cards','AsAh']])
      await p.fill('#pf-'+field,String(value));
    await click('#pf-form button[type=submit]');
    await wait('#pf-deal');
    const pending=p.waitForRequest(r=>r.url()===endpoint&&r.postDataJSON().inspect);
    const first=await choose('fold');
    await pending;
    await click('#pf-stop');
    release();
    assert.match(await read('#pf-review'),/已停止等待/);
    const stopped=await cash();
    assert.equal(stopped.count,1);
    assert.equal(stopped.conflicts,1);
    assert.equal(stopped.misses.length,0);
    await click('#pf-retry');
    await wait('#pf-deal');
    const second=await choose('fold');
    assert.equal(second.adaptive.seed,first.adaptive.seed);
    await wait('#pf-compare,#pf-review [role=alert]');
    assert.equal(inspections.length,4);
    assert.deepEqual(inspections[0],inspections[1]);
    assert.match(await read('#pf-prompt'),/四次都明显优于弃牌/);
    assert.match(await read('.pf-role'),/建议复练/);
    const verified=await cash();
    const {misses,...totals}=verified;
    assert.equal(misses.length,1,'A fully confirmed retry must be available for correction');
    assert.deepEqual(totals,{count:1,conflicts:1,close:0,loss:0},'The first attempt remains ungraded');
    assert.equal(misses[0].hero,'AsAh');
    assert.equal(misses[0].s,first.adaptive.seed);
    assert.match(await read('#pf-misses'),/错题复练\s*·\s*1/);
    assert.match(await read('#pf-stats'),/未计分\s*1/);

    // Reload before opening the queue. A second mistake in the same
    // spot should neither duplicate the entry nor retroactively score it.
    await p.reload();
    await wait('#pf-deal');
    await click('#pf-misses');
    await wait('[data-pf-act][data-action=fold]');
    assert.match(await read('.pf-role'),/错题复练/);
    const replay=await choose('fold');
    assert.deepEqual(replay.position,first.position);
    assert.equal(replay.adaptive.seed,first.adaptive.seed);
    await wait('#pf-compare,#pf-review [role=alert]');
    assert.match(await read('.pf-role'),/建议复练/);
    assert.deepEqual(await cash(),verified);

    await click('#pf-misses');
    await wait('[data-pf-act][data-action=call]');
    const fixed=await choose('call');
    assert.deepEqual(fixed.position,first.position);
    assert.equal(fixed.adaptive.seed,first.adaptive.seed);
    assert.match(await read('#pf-misses'),/错题复练\s*·\s*0/);
    assert.equal(await p.isDisabled('#pf-misses'),true);
    assert.deepEqual(await cash(),stopped);
    assert.deepEqual(errors,[]);
    console.log('PASS stopped ungraded first answer, verified retry, saved correction and removal');
  }finally{
    release?.();
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
