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
const platform=join(__dirname,'../../../platform/web');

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
    async function open({id,name,room='',role=room?'player':'member',width=1280,fragment='',delayResume,replay}){
      const page=await browser.newPage({viewport:{width,height:800},reducedMotion:'reduce'});
      page.setDefaultTimeout(8000);
      page.on('pageerror',e=>errors.push(e.message));
      if(replay){
        await page.route('**/_hub/replay/*',async route=>{
          assert.equal(new URL(route.request().url()).pathname,'/_hub/replay/'+replay.id);
          assert.equal(route.request().headers()['x-page-session'],'revision');
          const personal=replay.replays[id];
          await route.fulfill({status:personal?200:404,json:{replay:personal}});
        });
      }
      // Supply test-only trusted headers at the local request boundary.
      await page.route('**/api/**',async route=>{
        const request=route.request();
        const headers=request.headers();
        assert.equal(new URL(request.url()).origin,base);
        assert.equal(headers['x-session'],undefined);
        if(new URL(request.url()).pathname==='/api/platform/resume'){
          assert(!replay,'Opening a saved replay must not mark a live seat online');
        }
        if(delayResume&&new URL(request.url()).pathname==='/api/platform/resume'){
          delayResume.started();
          await delayResume.release;
        }
        await route.continue({headers:{...headers,'X-Platform-Key':key,
          'X-Platform-User':id,'X-Platform-Role':role,
          ...(room?{'X-Platform-Room':room}:{})}});
      });
      await page.addInitScript({path:join(platform,'header.js')});
      await page.addInitScript(profile=>{
        // The gateway WebSocket handshake is covered in gateway_rooms.cjs.
        // This test exercises the HTTP fallback and a fresh device.
        window.WebSocket=undefined;
        window.updateWindows=[];
        window.GameHub={...profile,revision:'revision',
          setUpdateWindow(safe){window.updateWindows.push(safe);},
          mountHeader(options){
            window.DockHeader.mount({...options,user:this,home:'/',game:true,
              navigate:async key=>{if(await options.beforeNavigate(key))this[key]();}});
          },
          home(){window.openedHome=true;},
          invite:async(code,buyin)=>location.origin+'/invite#invite='+code+'-'+buyin,
          account(){window.openedAccount=true;},
          history(){window.openedHistory=true;},
          async logout(){window.loggedOut=true;}
        };
      },{id,name,username:id,room,guest:!!room,owner:role==='member'});
      await load(page,fragment);
      assert.equal(await page.locator('#accountBar').count(),0);
      return page;
    }
    async function load(page,path){
      await page.goto(base+path);
      await page.waitForSelector('header.dock-header');
      await page.addStyleTag({path:join(platform,'header.css')});
      assert.equal(await page.textContent('header .dock-section'),'德州扑克');
    }
    async function menu(page,key){
      await page.click('header [data-action=account]');
      await page.click('#dock-menu [data-destination='+key+']');
    }
    const owner={id:'owner',name:'房主甲'};
    let ready,release;
    const started=new Promise(resolve=>{ready=resolve;});
    const delayResume={started:ready,release:new Promise(resolve=>{release=resolve;})};
    let host=await open({...owner,delayResume});
    let creates=0;
    host.on('request',req=>{if(new URL(req.url()).pathname==='/api/create')creates++;});
    await Promise.race([started, new Promise((_,reject)=>setTimeout(()=>reject(Error('Missing resume request')),4000).unref())]);
    assert.deepEqual(await host.evaluate(()=>window.updateWindows),[false],'wait for confirmed seat state');
    await menu(host,'account');
    assert.ok(await host.evaluate(()=>window.openedAccount));
    await host.click('#hub-home');
    assert.ok(await host.evaluate(()=>window.openedHome));
    const layout=()=>host.evaluate(()=>{
      const bounds=s=>document.querySelector(s).getBoundingClientRect();
      const panel=bounds('.setup-portal'),tabs=bounds('#setup .tabs'),cta=bounds('#entry .primary');
      return [panel.width,panel.height,tabs.y,cta.y,cta.right];
    });
    const initial=await layout();
    assert.equal(initial[0],840);
    assert.ok(await host.isHidden('#list-room'));
    assert.equal(await host.locator('.preview-bot').count(),5);
    assert.equal(await host.textContent('#preview-name'),owner.name);
    await host.click('[data-mode=join]');
    assert.ok(await host.isHidden('#list-room'));
    assert.deepEqual(await layout(),initial);
    await host.fill('#code','abc234');
    assert.equal(await host.textContent('#preview-blinds'),'ABC234');
    assert.equal(await host.locator('#preview-seats > *').count(),0);
    await host.click('[data-mode=host]');
    assert.ok(await host.isVisible('#list-room')&&await host.isChecked('#list-room'));
    assert.deepEqual(await layout(),initial);
    assert.equal(await host.locator('.preview-open').count(),5);
    await host.selectOption('#capacity','9');
    await host.selectOption('#bots','2');
    assert.equal(await host.locator('.preview-bot').count(),2);
    assert.equal(await host.locator('.preview-open').count(),6);
    await host.selectOption('#bots','0');
    await host.selectOption('#game-mode','tournament');
    assert.ok(await host.isVisible('#levels'));
    await host.selectOption('#game-mode','cash');
    assert.deepEqual(await layout(),initial);
    assert.equal(await host.getAttribute('[data-mode=host]','aria-pressed'),'true');
    assert.equal(await host.inputValue('#nickname'),owner.name);
    assert.ok(await host.isHidden('#nickname'));
    await host.evaluate(()=>{
      window.GameHub.name='新名字';
      dispatchEvent(new CustomEvent('gamedock:profile',{detail:{name:'新名字'}}));
    });
    assert.equal(await host.inputValue('#nickname'),'新名字');
    assert.equal(await host.textContent('#preview-name'),'新名字');
    await host.selectOption('#capacity','4');
    await host.click('[aria-controls=blind-presets]');
    await host.click('[data-blinds="1/2"]');
    assert.equal(await host.inputValue('#bb'),'2');
    assert.equal(await host.textContent('#preview-blinds'),'1 / 2');
    assert.equal(await host.textContent('#preview-buyin'),'200 筹码');
    assert.ok(await host.isDisabled('#enter'));
    await host.locator('#entry').evaluate(form=>form.requestSubmit());
    assert.equal(await host.locator('.roster').count(),0);
    release();
    await host.waitForSelector('#enter:enabled');
    assert.equal(await host.evaluate(()=>window.updateWindows.at(-1)),true);
    assert.equal(creates,0);
    assert.equal(await host.getAttribute('[data-mode=host]','aria-pressed'),'true');
    assert.equal(await host.inputValue('#capacity'),'4');
    assert.equal(await host.inputValue('#bb'),'2');
    await host.uncheck('#list-room');
    await host.click('#enter');
    await host.waitForSelector('[data-list-room]:not(:checked)');
    await host.waitForFunction(()=>window.updateWindows.at(-1)===true);
    const directory=async()=>(await api('platform/rooms','dock_service')).rooms[0];
    assert.equal((await directory()).listed,false);
    await host.click('[data-list-room]');
    await host.waitForSelector('[data-list-room]:checked:enabled');
    assert.ok((await directory()).listed);
    for(const [width,height] of [[1366,768],[844,390],[568,320]]){
      await host.setViewportSize({width,height});
      const aligned=await host.evaluate(()=>{
        const box=selector=>document.querySelector(selector).getBoundingClientRect();
        const panel=box('#room-panel'),table=box('#stage'),toggle=box('[data-list-room]');
        const action=box('#room-panel .primary');
        return Math.abs(table.top-panel.top)<1&&Math.abs(table.bottom-panel.bottom)<1&&
          toggle.top>=panel.top+6&&toggle.right<=panel.right-6&&action.bottom<=panel.bottom-6;
      });
      assert.ok(aligned,'host listing and room controls must fit at '+width);
    }
    await host.setViewportSize({width:1280,height:800});
    const stale=await open({id:'player3',name:'小方',fragment:'#join='+(await directory()).code+'&buyin=200&listing=outdated'});
    await stale.click('#enter');
    await stale.waitForSelector('#form-error:visible');
    assert.match(await stale.innerText('#form-error'),/返回大厅/);
    await stale.fill('#code','ABC234');
    await stale.fill('#code',(await directory()).code);
    await stale.click('#enter');
    await stale.waitForSelector('.roster');
    assert.equal(await stale.locator('[data-list-room]').count(),0);
    await stale.click('[data-ui=leave]');
    await stale.click('#confirm-action button[type=submit]');
    await stale.waitForSelector('#entry');
    await stale.close();
    await host.click('[data-ui=invite]');
    assert.equal(creates,1);
    const invitation=new URL(await host.inputValue('#invite-url'));
    assert.equal(await host.evaluate(()=>window.updateWindows.at(-1)),false,'do not refresh an open invitation');
    const match=/^#invite=([A-Z0-9]{6})-(\d+)$/.exec(invitation.hash);
    assert.ok(match);
    const [,room,buyin]=match;
    await host.keyboard.press('Escape');
    const guest=await open({id:'g'+'a'.repeat(20),name:'新名字',room,width:390,
      fragment:'#join='+room+'&buyin='+buyin});
    assert.ok(await guest.isHidden('[data-mode=host]'));
    assert.equal(await guest.inputValue('#code'),room);
    assert.equal(await guest.inputValue('#buyin'),buyin);
    assert.equal(await guest.inputValue('#nickname'),'新名字');
    assert.ok(await guest.isHidden('#nickname'));
    assert.equal(await guest.locator('header nav > *').count(),0);
    await guest.click('#enter');
    await guest.waitForSelector('#nickname:visible');
    assert.match(await guest.innerText('#form-error'),/本桌昵称/);
    await guest.fill('#nickname','访客乙');
    assert.equal(await guest.textContent('#preview-name'),'访客乙');
    await guest.click('#enter');
    await guest.waitForSelector('.roster');
    assert.equal(await guest.locator('[data-ui=invite]').count(),0);
    await host.waitForSelector('.roster-item:has-text("访客乙") [data-ui=transfer]');
    assert.match(await host.innerText('.roster'),/访客乙/);
    await host.close();
    host=await open(owner);
    await host.waitForSelector('[data-ui=transfer]');
    assert.equal(await host.locator('.roster-item').count(),2);
    await host.click('[data-ui=transfer]');
    await host.click('#confirm-action button[type=submit]');
    await guest.waitForSelector('[data-ui=transfer]');
    assert.equal(await guest.locator('[data-ui=invite]').count(),0);
    assert.equal(await guest.locator('[data-list-room]').count(),0);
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
    await menu(guest,'logout');
    assert.ok(await guest.evaluate(()=>window.loggedOut));
    await host.click('[data-ui=leave]');
    await host.click('#confirm-action button[type=submit]');
    await host.waitForSelector('#entry');
    await host.click('[data-mode=solo]');
    assert.ok(await host.isHidden('#list-room'));
    await host.selectOption('#capacity','2');
    await host.click('#quick-seat');
    await host.waitForSelector('.at-table [data-ui=leave]');
    await menu(host,'logout');
    await host.waitForSelector('#navigate-table');
    await host.keyboard.press('Escape');
    await host.waitForSelector('#dialog:not([open])',{state:'attached'});
    assert.equal(await host.evaluate(()=>window.loggedOut),undefined);
    assert.equal(await host.locator('.at-table [data-ui=leave]').count(),1);
    await host.click('.at-table [data-ui=leave]');
    await host.click('#confirm-action button[type=submit]');
    await host.waitForSelector('#entry');
    await host.click('#load-history');
    await host.waitForSelector('dialog#history[open]');
    await host.click('#close-history');
    for(const path of ['/practice','/practice/calls','/practice/preflop','/lab','/tools']){
      await load(host,path);
      assert.equal(await host.locator('#navigation').count(),1);
      assert.equal(await host.locator('header nav > *').count(),5);
      assert.equal(await host.getAttribute('header [aria-current=page]','href'),path.startsWith('/practice')?'/practice':path);
    }
    const player=await open({id:'player2',name:'小杨',role:'player'});
    assert.equal(await player.locator('header nav > *').count(),2);
    assert.ok(await player.isVisible('#load-history'));
    await player.goto(base+'/tools');
    await player.waitForURL(base+'/');
    await player.waitForSelector('#load-history');
    // Use a completed hand from the Rust server. The profile route exposes
    // only this user's export, exactly as the production gateway does.
    async function api(path,user,body,seat){
      const response=await fetch(base+'/api/'+path,{method:body?'POST':'GET',headers:{
          'X-Platform-User':user,'X-Platform-Role':'member','X-Platform-Key':key,
          'Content-Type':'application/json',...(seat?{'X-Room':seat.room,'X-Token':seat.token}:{})
        },body:body?JSON.stringify(body):undefined});
      assert.equal(response.status,200,path);
      return response.json();
    }
    const solo=await api('create',owner.id,{name:owner.name,capacity:2,bots:1,
      sb:1,bb:2,buy_in:200,min_buy_in:20,max_buy_in:400});
    const info=await api('platform/resume',owner.id);
    const deal=await api('command',owner.id,{action:'start',seq:info.seq},solo);
    const finish=await api('command',owner.id,{action:'fold',seq:deal.seq},solo);
    await api('command',owner.id,{action:'leave',seq:finish.seq},solo);
    const {results}=await api('platform/results','dock_service');
    const replay=results.find(row=>row.room===solo.room);
    assert.ok(replay);
    const fragment='#replay='+replay.id;
    const archive=await open({...owner,fragment,replay});
    await archive.waitForSelector('#history[open] #seek');
    assert.deepEqual(await archive.evaluate(()=>window.updateWindows),[false]);
    assert.match(await archive.innerText('#history-title'),/第 1 手/);
    await archive.click('#close-history');
    await archive.waitForFunction(()=>window.openedHistory);
    const blocked=await open({id:'player1',name:'Other',fragment,replay});
    await blocked.waitForSelector('#history[open] [role=alert]');
    assert.match(await blocked.innerText('#history [role=alert]'),/未能载入/);
    assert.equal(await blocked.locator('#seek').count(),0);
    const live=await api('create','player3',{name:'小王',capacity:2,bots:0,
      sb:1,bb:2,buy_in:200,min_buy_in:20,max_buy_in:400});
    await api('join','player4',{room:live.room,name:'小张',buy_in:200});
    const seated=await api('platform/resume','player3');
    await api('command','player3',{action:'start',seq:seated.seq},live);
    const active=await open({id:'player3',name:'小王'});
    await active.waitForSelector('.at-table');
    assert.deepEqual(await active.evaluate(()=>window.updateWindows),[false]);
    await active.click('#hub-home');
    await active.click('#navigate-table [value=stay]');
    assert.equal(await active.evaluate(()=>window.openedHome),undefined);
    await active.click('#hub-home');
    await active.click('#navigate-table [value=go]');
    await active.waitForFunction(()=>window.openedHome);
    assert.equal((await api('platform/resume','player3')).active,true);
    await active.click('[data-cmd=fold]');
    await active.waitForFunction(()=>window.updateWindows.at(-1)===true);
    assert.equal(await active.evaluate(()=>state.hand.street),'finished');
    assert.equal(await active.locator('#stage[aria-busy=true]').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS hosted navigation, nickname sync and collision, guest join, seat recovery, transfer, ban, cancel logout and private replay');
  }finally{
    await browser?.close();
    server?.kill();
    await rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
