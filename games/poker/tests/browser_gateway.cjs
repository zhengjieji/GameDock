'use strict';

// Run a real hosted table with ephemeral credentials and two browser profiles.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {once}=require('node:events');
const {mkdtemp,rm,writeFile}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {chromium}=require('playwright');

(async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pokerlab-test-'));
  const key=randomBytes(32).toString('hex');
  const file=join(dir,'gateway.key');
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('POKERLAB_')));
  let browser,server;
  try{
    await writeFile(file,key,{mode:0o600});
    env.POKERLAB_PLATFORM_KEY_FILE=file;
    server=spawn(bin,['--bind','127.0.0.1:0'],{env,windowsHide:true,stdio:['ignore','pipe','inherit']});
    await once(server,'spawn');
    const [banner]=await once(server.stdout,'data',{signal:AbortSignal.timeout(10000)});
    const base=String(banner).trim().split(/\s+/)[1];
    assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/);
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const errors=[];
    async function open({id,name,room='',width=1280,fragment='',delayResume}){
      const page=await browser.newPage({viewport:{width,height:800},reducedMotion:'reduce'});
      page.setDefaultTimeout(8000);
      page.on('pageerror',e=>errors.push(e.message));
      // Supply test-only trusted headers at the local request boundary.
      await page.route('**/api/**',async route=>{
        const request=route.request();
        const headers=request.headers();
        assert.equal(new URL(request.url()).origin,base);
        assert.equal(headers['x-session'],undefined);
        if(delayResume&&new URL(request.url()).pathname==='/api/platform/resume'){
          delayResume.started();
          await delayResume.release;
        }
        await route.continue({headers:{...headers,'X-Platform-Key':key,
          'X-Platform-User':id,'X-Platform-Role':room?'player':'member',
          ...(room?{'X-Platform-Room':room}:{})}});
      });
      await page.addInitScript(profile=>{
        // The gateway WebSocket handshake is covered in gateway_rooms.py.
        // This test exercises the HTTP fallback and a fresh device.
        window.WebSocket=undefined;
        window.GameHub={...profile,
          invite:async(code,buyin)=>location.origin+'/invite#invite='+code+'-'+buyin,
          account(){window.openedAccount=true;},
          async logout(){window.loggedOut=true;}
        };
      },{id,name,room,guest:!!room});
      await page.goto(base+fragment);
      await page.waitForSelector('#accountBar');
      return page;
    }
    const owner={id:'owner',name:'房主甲'};
    let ready,release;
    const started=new Promise(resolve=>{ready=resolve;});
    const delayResume={started:ready,release:new Promise(resolve=>{release=resolve;})};
    let host=await open({...owner,delayResume});
    let creates=0;
    host.on('request',req=>{if(new URL(req.url()).pathname==='/api/create')creates++;});
    await Promise.race([started, new Promise((_,reject)=>setTimeout(()=>reject(Error('Missing resume request')),4000).unref())]);
    await host.click('#accountBar button[title=个人资料]');
    assert.ok(await host.evaluate(()=>window.openedAccount));
    await host.click('[data-mode=host]');
    assert.equal(await host.getAttribute('[data-mode=host]','aria-pressed'),'true');
    assert.equal(await host.inputValue('#nickname'),owner.name);
    await host.selectOption('#capacity','4');
    await host.click('[aria-controls=blind-presets]');
    await host.click('[data-blinds="1/2"]');
    assert.equal(await host.inputValue('#bb'),'2');
    assert.ok(await host.isDisabled('#enter'));
    await host.locator('#entry').evaluate(form=>form.requestSubmit());
    assert.equal(await host.locator('.roster').count(),0);
    release();
    await host.waitForSelector('#enter:enabled');
    assert.equal(creates,0);
    assert.equal(await host.getAttribute('[data-mode=host]','aria-pressed'),'true');
    assert.equal(await host.inputValue('#capacity'),'4');
    assert.equal(await host.inputValue('#bb'),'2');
    await host.click('#enter');
    await host.click('[data-ui=invite]');
    assert.equal(creates,1);
    const invitation=new URL(await host.inputValue('#invite-url'));
    const match=/^#invite=([A-Z0-9]{6})-(\d+)$/.exec(invitation.hash);
    assert.ok(match);
    const [,room,buyin]=match;
    await host.keyboard.press('Escape');
    const guest=await open({id:'g'+'a'.repeat(20),name:'Guest 1',room,width:390,
      fragment:'#join='+room+'&buyin='+buyin});
    assert.ok(await guest.isHidden('[data-mode=host]'));
    assert.equal(await guest.inputValue('#code'),room);
    assert.equal(await guest.inputValue('#buyin'),buyin);
    assert.equal(await guest.inputValue('#nickname'),'Guest 1');
    await guest.fill('#nickname','访客乙');
    await guest.click('#enter');
    await guest.waitForSelector('.roster');
    assert.equal(await guest.locator('[data-ui=invite]').count(),0);
    await host.waitForSelector('[data-ui=transfer]');
    assert.match(await host.innerText('.roster'),/访客乙/);
    await host.close();
    host=await open(owner);
    await host.waitForSelector('[data-ui=transfer]');
    assert.equal(await host.locator('.roster-item').count(),2);
    await host.click('[data-ui=transfer]');
    await host.click('#confirm-action button[type=submit]');
    await guest.waitForSelector('[data-ui=transfer]');
    assert.equal(await guest.locator('[data-ui=invite]').count(),0);
    assert.ok(await guest.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if(process.env.QA_TABLE_SHOT)await guest.screenshot({path:process.env.QA_TABLE_SHOT,fullPage:true});
    await guest.click('[data-ui=transfer]');
    await guest.click('#confirm-action button[type=submit]');
    await host.waitForSelector('[data-ui=remove]');
    await host.click('[data-ui=remove]');
    await host.click('#confirm-action button[type=submit]');
    await guest.waitForSelector('#entry');
    await guest.click('#enter');
    await guest.waitForSelector('#form-error:visible');
    assert.match(await guest.innerText('#form-error'),/重新加入/);
    await guest.click('#accountBar button:last-child');
    assert.ok(await guest.evaluate(()=>window.loggedOut));
    await host.click('[data-ui=leave]');
    await host.click('#confirm-action button[type=submit]');
    await host.waitForSelector('#entry');
    await host.click('[data-mode=solo]');
    await host.selectOption('#capacity','2');
    await host.click('#quick-seat');
    await host.waitForSelector('.at-table [data-ui=leave]');
    await host.click('.at-table [data-ui=leave]');
    await host.click('#confirm-action button[type=submit]');
    await host.waitForSelector('#entry');
    assert.deepEqual(errors,[]);
    console.log('PASS seat recovery, guest join, host transfer, room ban and solo leave');
  }finally{
    await browser?.close();
    server?.kill();
    await rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
