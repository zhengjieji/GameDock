'use strict';
// This test updates the wide exercise. Use only a disposable copy of 0.37.
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {chromium}=require('playwright');
const path=require('node:path');

(async()=>{
  const port=Number(process.env.LIVEPORT);
  assert.ok(port>0&&port<=65535&&process.env.POKERLAB_TEST_COPY==='1','A disposable copy of the original seven exercises is required');
  const root='http://127.0.0.1:'+port;
  const lib=root+'/api/study/practice-library';
  const rows=async()=>(await (await fetch(lib)).json()).entries;
  const original=await rows(),index=original.findIndex(r=>r.oop===1148&&r.ip===1176);
  const row=original[index];
  assert.equal(row.iterations,118);
  const outputs=process.env.SHOTS;
  if(outputs)await fs.mkdir(outputs,{recursive:true});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
  const errors=[],checks=[],writes=[];
  try{
    const ctx=await browser.newContext({viewport:{width:1360,height:960},reducedMotion:'reduce'});
    ctx.setDefaultTimeout(180000);
    ctx.on('weberror',e=>errors.push(e.error().message));
    ctx.on('request',req=>{
      if(req.method()!=='POST')return;
      const url=new URL(req.url());
      assert.notEqual(url.pathname,'/api/jobs');
      if(url.pathname.endsWith('/practice'))writes.push(req.postDataJSON());
    });
    const p=await ctx.newPage();
    await p.goto(root+'/practice#library');
    await p.locator('[data-library-open]').nth(index).click();
    await p.waitForSelector('[data-answer]');
    const hand=await p.getAttribute('.pr-table','data-hand');
    await p.locator('[data-answer]').first().click();
    const opened=ctx.waitForEvent('page');
    await p.click('#study-spot');
    const lab=await opened;
    await lab.waitForSelector('#browser:visible');
    const shot=async key=>{
      assert.ok(await lab.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&
        [...document.querySelectorAll('dialog[open]')].every(d=>d.scrollWidth<=d.clientWidth+1)));
      if(outputs)await lab.screenshot({path:path.join(outputs,'refine-'+key+'.png'),animations:'disabled'});
    };
    const assertReady=async sel=>{
      await lab.waitForSelector(sel+',#problem:visible,#resume-error:visible');
      for(const id of ['#problem','#resume-error'])if(await lab.isVisible(id))throw Error(await lab.innerText(id));
    };
    const first=await lab.innerText('#result-label');
    assert.match(first,/118 轮/);
    const entry=async()=>(await rows()).find(e=>e.line===row.line);
    for(const [completed,total] of [[118,150],[150,250]]){
      const reached=completed===150;
      if(reached)await lab.setViewportSize({width:390,height:844});
      const quoted=lab.waitForResponse(r=>r.url()===root+'/api/jobs/estimate');
      await lab.click('#continue-checkpoint');
      await assertReady('#checkpoint-dialog[open]');
      const plan=await (await quoted).json();
      assert.equal(plan.max_iterations,118);
      assert.equal(+await lab.getAttribute('#resume-iterations','max'),completed+118);
      assert.equal(+await lab.getAttribute('#resume-iterations','min'),completed+1);
      assert.ok(await lab.isVisible('#resume-gap'));
      await lab.fill('#resume-iterations',String(total));
      if(reached){
        const old=await lab.inputValue('#resume-gap');
        assert.equal(+old,.05);
        await lab.fill('#resume-gap','0.1');
        await lab.click('#resume-run');
        await lab.waitForSelector('#resume-error:visible',{timeout:3000});
        await lab.fill('#resume-gap',old);
      }else assert.equal(await lab.inputValue('#resume-gap'),'');
      await shot('before-'+completed);
      const resumed=lab.waitForResponse(r=>r.url().endsWith('/resume'));
      const start=performance.now();
      await lab.click('#resume-run');
      const response=await resumed;
      assert.ok(response.ok(),await response.text());
      const data=await response.json(),body=response.request().postDataJSON();
      assert.equal(data.resumed_from,completed);
      assert.equal(body.iterations,total);
      assert.ok(Math.abs(data.request.target_gap-(reached ? .011 : .022))<1e-14);
      if(reached)assert.equal(body.target_gap,data.request.target_gap);
      else assert.ok(!('target_gap' in body));
      await lab.waitForFunction(old=>{
        const error=['problem','resume-error'].some(id=>document.getElementById(id).getClientRects().length>0);
        const label=document.getElementById('result-label');
        return error||label.getClientRects().length>0&&!label.textContent.includes(old+' 轮');
      },completed);
      await assertReady('#update-exercise:visible');
      const result=await (await fetch(root+'/api/jobs/'+data.id)).json();
      const info=result.result;
      assert.equal(result.status,'done');
      assert.equal(info.backend,'cuda');
      assert.ok(info.iterations<=total&&info.iterations>completed);
      assert.equal(info.iterations,result.checkpoint_iteration);
      assert.equal(await lab.getAttribute('#range-hand [data-suit][aria-pressed=true]','data-suit'),hand);
      if(!reached)assert.ok(info.mean_gap_pct<=.1&&info.stop_reason==='target');
      assert.equal((await entry()).entry,row.entry);
      checks.push({from:completed,to:info.iterations,limit:completed+118,target:data.request.target_gap,
        gap_pct:info.mean_gap_pct,reason:info.stop_reason,backend:info.backend,elapsed_ms:Math.round(performance.now()-start)});
      console.log('PASS',JSON.stringify(checks.at(-1)));
    }
    await lab.click('#update-exercise');
    assert.ok(await lab.locator('#exercise-cancel').evaluate(el=>el.getBoundingClientRect().height<=55));
    await shot('compare');
    await lab.click('#exercise-cancel');
    assert.equal(writes.length,0);
    await lab.click('#update-exercise');
    const replaced=lab.waitForResponse(r=>r.url().endsWith('/practice'));
    await lab.click('#exercise-save');
    const response=await replaced;
    assert.ok(response.ok(),await response.text());
    const saved=await response.json();
    assert.equal(saved.iterations,checks.at(-1).to);
    assert.ok(saved.mean_gap_pct<checks[0].gap_pct);
    assert.deepEqual(saved,await entry());
    assert.notEqual(saved.entry,row.entry);
    assert.deepEqual(writes,[{line:row.line}]);
    assert.deepEqual((await rows()).filter(x=>x.line!==row.line),original.filter(x=>x.line!==row.line));
    assert.deepEqual(errors,[]);
    if(outputs)await fs.writeFile(path.join(outputs,'practice-refine.json'),JSON.stringify({hand,row,checks,saved},null,2)+'\n');
    console.log('PASS direct continuation beyond full work allowance, lower goal, explicit save, unchanged siblings');
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
