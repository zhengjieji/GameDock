// Check server-side continuation and operator opt-in with a small live tree.
// No multi-GiB allocations are needed to verify the browser transport.
'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0','--high-memory'],{windowsHide:true});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true,
      args:['--disable-background-networking']});
    const p=await browser.newPage({viewport:{width:1360,height:930}});
    p.setDefaultTimeout(20000);
    const errors=[], requests=[];
    p.on('pageerror',e=>errors.push(String(e)));
    p.on('request',r=>{
      if(r.url().startsWith(url+'/api/jobs'))requests.push([r.method(),r.url().slice(url.length+9)]);
    });
    await p.goto(url+'/lab');
    await p.waitForSelector('#large_tree:visible');
    assert.equal(await p.isChecked('#large_tree'),false);
    assert.match(await p.innerText('#large-mode'),/高内存/);
    assert.match(await p.textContent('#large-file-limit'),/10 GiB/);
    await p.click('[data-example="flop"]');
    await p.check('#large_tree');
    assert.equal(await p.textContent('#checkpoint-size'),'10 GiB');
    await p.fill('#iterations','4');
    const plan=p.waitForResponse(r=>r.url()===url+'/api/jobs/estimate');
    await p.click('#estimate');
    assert.equal((await (await plan).json()).limits.tree_bytes,10000000000);
    await p.click('#run');
    await p.waitForSelector('#choose-line:visible,#problem:visible');
    assert.ok(await p.isHidden('#problem'),await p.textContent('#problem'));
    const original=await p.evaluate(()=>downloadable.path);
    await p.click('#choose-line');
    await p.click('[data-card="6s"]');
    await p.click('#board-apply');
    await p.waitForFunction(()=>solved.request.export_runout[0]==='6s');
    await p.click('#continue-checkpoint');
    await p.waitForSelector('#checkpoint-dialog[open]');
    assert.match(await p.innerText('#checkpoint-info'),/已完成 4 轮/);
    assert.ok(await p.isHidden('#open-saved'));
    await p.fill('#resume-iterations','7');
    const extended=p.waitForResponse(r=>r.url()===url+'/api/jobs'+original+'/resume');
    await p.click('#resume-run');
    const res=await extended;
    assert.equal(res.status(),202);
    assert.deepEqual(res.request().postDataJSON(),{iterations:7});
    const info=await res.json();
    assert.equal(info.resumed_from,4);
    assert.notEqual('/'+info.id,original);
    await p.waitForFunction(()=>!busy&&solved.result.iterations===7);
    assert.deepEqual(await p.evaluate(()=>solved.request.export_runout),['6s']);
    assert.equal(await p.evaluate(()=>downloadable.path),'/'+info.id);
    assert.deepEqual(requests.filter(([,path])=>path.includes('checkpoint')||path.startsWith('/resume?')),[]);
    assert.deepEqual(requests.filter(([method])=>method==='POST').map(([,path])=>path),
      ['/estimate','',original+'/view','/estimate',original+'/resume','/'+info.id+'/view']);
    assert.deepEqual(errors,[]);
    console.log('High-memory opt-in and server-side resume passed. Chosen turn retained, zero checkpoint transfers.');
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
