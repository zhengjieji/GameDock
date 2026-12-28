'use strict';
// Pause the actual solve request while inspecting the page, then let it run.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs');
const path=require('node:path');
(async()=>{
  const child=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const url=String((await once(child.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined});
    const p=await browser.newPage({viewport:{width:390,height:844}});
    const errors=[];
    p.on('pageerror',e=>errors.push(e.message));
    const selected=()=>p.locator('[data-street][aria-pressed=true]').evaluateAll(nodes=>nodes.map(n=>+n.dataset.street));
    for(const [street,label] of [[3,'翻牌'],[4,'转牌'],[5,'河牌']]){
      let release;
      const gate=new Promise(resolve=>{release=resolve});
      await p.route('**/api/jobs',async route=>{
        await gate;
        await route.continue();
      },{times:1});
      await p.goto(url+'/practice/preflop');
      const request=p.waitForRequest(r=>r.method()==='POST'&&r.url()===url+'/api/jobs');
      await p.click('a[href="/practice?street='+street+'"]');
      try{
        const q=(await request).postDataJSON();
        assert.equal(q.board.length,street);
        assert.deepEqual(await selected(),[street]);
        assert.ok((await p.innerText('#preparing')).includes(label));
        assert.equal(await p.locator('[data-answer],[data-result]').count(),0);
        if(process.env.SHOTS){
          fs.mkdirSync(process.env.SHOTS,{recursive:true});
          await p.screenshot({path:path.join(process.env.SHOTS,'street-'+street+'-loading.png')});
        }
      }finally{release();}
      await p.waitForSelector('[data-answer]',{timeout:120000});
      assert.deepEqual(await selected(),[street]);
      assert.equal(await p.locator('[data-result]').count(),0);
      await p.click('.pr-pre');
      await p.waitForSelector('#pf-deal');
      assert.equal(await p.locator('[data-pf-act]').count(),2);
      console.log('PASS street',street,'before and after a real solve, no early answer, back to preflop');
    }
    assert.deepEqual(errors,[]);
  }finally{child.kill();if(browser)await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
