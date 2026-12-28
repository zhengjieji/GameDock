'use strict';
// Read real completed hands. Only the order of File.text completions and
// deliberate read failures are controlled. No room or study job is needed.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {readFile}=require('node:fs/promises');
const path=require('node:path');
const {chromium}=require('playwright');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('POKERLAB_')));
  const server=spawn(bin,['--bind','127.0.0.1:0'],{env,windowsHide:true,stdio:['ignore','pipe','inherit']});
  let browser;
  try{
    await once(server,'spawn');
    const [banner]=await once(server.stdout,'data',{signal:AbortSignal.timeout(10000)});
    const base=String(banner).trim().split(/\s+/)[1];
    assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const page=await browser.newPage({reducedMotion:'reduce'});
    page.setDefaultTimeout(5000);
    if(process.env.POKERLAB_WEB_OVERLAY==='1'){
      await page.route(u=>u.origin===base&&/^\/(?:[\w-]+\.(?:js|css)|index\.html)?$/.test(u.pathname),
        r=>r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1)||'index.html')}));
    }
    const errors=[],posts=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(r.method()==='POST')posts.push(r.url());});
    await page.goto(base+'/#replay');
    await page.waitForSelector('#history[open]');
    await page.evaluate(async()=>{
      await window.riverAccount.ready;
      const read=File.prototype.text;
      const pending=window.pendingImports=new Map();
      File.prototype.text=async function(){
        const text=await read.call(this);
        return new Promise((resolve,reject)=>pending.set(this.name,fail=>
          fail?reject(new DOMException('read interrupted','NotReadableError')):resolve(text)));
      };
    });
    const hands=await Promise.all(['BB-replay','multiway'].map(async name=>
      JSON.parse(await readFile(path.join('docs/examples',name+'.json'),'utf8'))));
    async function start(n){
      const name=n+'.json',doc={...hands[n%2],hand_no:n};
      await page.setInputFiles('#history-file',{name,mimeType:'application/json',buffer:Buffer.from(JSON.stringify(doc))});
      await page.waitForFunction(key=>window.pendingImports.has(key),name);
    }
    async function finish(n,fail=false){
      await page.evaluate(async({name,fail})=>{
        const pending=window.pendingImports;
        pending.get(name)(fail);
        pending.delete(name);
        // Let the async change handler finish before inspecting the UI.
        await new Promise(requestAnimationFrame);
      },{name:n+'.json',fail});
    }
    async function shown(n){
      assert.equal(await page.isVisible('#history'),true);
      assert.equal(await page.innerText('#history-title'),'牌谱回放 · 第 '+n+' 手');
      assert.equal(await page.getAttribute('#seek','max'),String(hands[n%2].replay.length-1));
    }
    async function closed(){
      assert.equal(await page.isVisible('#history'),false);
      assert.equal(await page.locator('#history-body').textContent(),'');
    }
    async function reopen(){
      await page.click('#load-history');
      await page.waitForSelector('#history[open] [data-replay=upload]');
    }
    // Newer choice wins even if the older selection succeeds or fails last.
    await start(1);await start(2);await finish(2);await shown(2);
    await finish(1);await shown(2);
    await start(3);await start(4);await finish(4);await shown(4);
    await finish(3,true);await shown(4);
    // While a newer read is pending, obsolete completions must never flash
    // an old hand or an error. Only a current failure should reach the menu.
    await start(5);await start(6);await finish(5);await shown(4);
    await finish(6);await shown(6);
    await start(7);await start(8);await finish(7,true);await shown(6);
    await finish(8,true);
    assert.match(await page.innerText('#history-body .error'),/无法读取/);
    assert.equal(await page.locator('#seek').count(),0);
    // Closing must invalidate the read even if the same dialog reopens.
    await start(9);await page.click('#close-history');
    await page.waitForSelector('#history-body:empty',{state:'attached'});
    await finish(9);await closed();
    await reopen();await start(10);await page.click('#close-history');
    await reopen();await start(11);await finish(11);await finish(10,true);await shown(11);
    // Exercise the actual account-reset listener independently of navigation.
    // Simulate a second owner on this page so a reload cannot mask a leak.
    await start(12);
    await page.evaluate(()=>{
      window.dispatchEvent(new Event('pokerlab-account-reset'));
      Object.defineProperty(window.riverAccount,'username',{configurable:true,value:'second-owner'});
    });
    await page.waitForSelector('#history-body:empty',{state:'attached'});
    await closed();await reopen();await start(13);await finish(13);await finish(12);await shown(13);
    // A change of owner also invalidates pending reads before the dialog
    // closes. No additional selection should be necessary to supersede them.
    await start(14);
    await page.evaluate(()=>Object.defineProperty(window.riverAccount,'username',{value:'next-owner'}));
    await finish(14);await shown(13);
    await start(15);await start(16);await finish(16,true);
    const error=await page.innerText('#history-body .error');
    assert.match(error,/无法读取/);
    await finish(15);
    assert.equal(await page.locator('#seek').count(),0);
    assert.equal(await page.innerText('#history-body .error'),error);
    assert.equal(await page.evaluate(()=>window.pendingImports.size),0);
    assert.deepEqual(errors,[]);
    assert.deepEqual(posts,[]);
    console.log('PASS replay import · overlapping successes and errors, close, reopen, account reset, no uploads');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
