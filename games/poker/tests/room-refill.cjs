'use strict';
// Real local service, genuine random deals and the same public room
// commands as a player. No simulated state or forced cards.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const {readFile}=require('node:fs/promises');
const path=require('node:path');

(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',
    ['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try {
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,
      headless:true,args:['--disable-background-networking']});
    const errors=[];
    const desktop={width:1360,height:850}, mobile={width:390,height:844};
    async function api(endpoint,body,seat) {
      const r=await fetch(url+'/api/'+endpoint,{
        method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
        headers:{'Content-Type':'application/json',...(seat?{'X-Room':seat.room,'X-Token':seat.token}:{})}
      });
      const data=await r.json();
      assert.equal(r.status,200,endpoint+' '+(data.error||''));
      return data;
    }
    const get=seat=>api('state',null,seat);
    const join=(host,name)=>api('join',{name,room:host.room,buy_in:1500});
    async function denied(endpoint,body,seat,match) {
      const r=await fetch(url+'/api/'+endpoint,{
        method:'POST',body:JSON.stringify(body),
        headers:{'Content-Type':'application/json',...(seat?{'X-Room':seat.room,'X-Token':seat.token}:{})}
      });
      assert.ok(r.status>=400 && r.status<500,endpoint+' '+r.status);
      assert.match((await r.json()).error,match);
    }
    async function command(seat,action) {
      return api('command',{seq:(await get(seat)).seq,action},seat);
    }
    // All players have posted their stacks as antes. A normal runout
    // settles immediately. Choose the first outright win for this seat.
    async function busted(bots,mode='cash',winner=0,spare=0) {
      const players=bots?bots+1:2,capacity=players+spare;
      for(let i=0;i<48;i++){
        const host=await api('create',{name:'Host',capacity,bots,mode,sb:10,bb:20,ante:1500,
          buy_in:1500,min_buy_in:1500,max_buy_in:4500});
        const guest=bots?null:await join(host,'Guest');
        const snap=await command(host,'start');
        assert.equal(snap.hand.street,'finished');
        if(snap.players[winner].stack===1500*players)return {host,guest,snap};
        if(mode==='cash') {
          if(guest)await command(guest,'leave');
          await command(host,'leave');
        }
      }
      throw Error('No outright win for selected seat in 48 real all-ins');
    }
    async function pageFor(seat,viewport=desktop) {
      const p=await browser.newPage({viewport,reducedMotion:'reduce'});
      p.setDefaultTimeout(8000);
      if(process.env.POKERLAB_WEB_OVERLAY){
        await p.route(/\/(app\.js|styles\.css)$/,route=>route.fulfill({
          path:path.join('apps/web',new URL(route.request().url()).pathname.slice(1))}));
      }
      p.on('pageerror',e=>errors.push(e.message));
      await p.addInitScript(({room,token})=>{
        sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
      },seat);
      await p.goto(url);
      await p.waitForSelector('[data-ui=export]');
      return p;
    }
    async function fits(p,name) {
      const ok=await p.evaluate(()=>{
        if(document.documentElement.scrollWidth>innerWidth)return false;
        const scope=document.querySelector('#dialog[open]')||document.querySelector('#room-panel');
        if(scope.scrollWidth>scope.clientWidth+1)return false;
        const rects=Array.from(scope.querySelectorAll('button,summary,input,select'))
          .map(b=>b.getBoundingClientRect()).filter(r=>r.width&&r.height);
        return rects.every((r,i)=>r.left>=0 && r.right<=innerWidth+1 && rects.slice(i+1).every(s=>
          Math.min(r.right,s.right)-Math.max(r.left,s.left)<1 ||
          Math.min(r.bottom,s.bottom)-Math.max(r.top,s.top)<1));
      });
      assert.ok(ok,name+' overflow or overlapping controls');
      if(process.env.SHOTS)await p.screenshot({path:path.join(process.env.SHOTS,name+'.png'),fullPage:true});
    }
    async function save(p,snap) {
      assert.match(await p.innerText('.history-warning'),/清除.*第 1 手.*回放/);
      const pending=p.waitForEvent('download');
      await p.click('#save-last-hand');
      const download=await pending;
      const content=JSON.parse(await readFile(await download.path(),'utf8'));
      const {hand_no,sb,bb,ante,me,hand,replay}=snap;
      assert.deepEqual(content,{hand_no,sb,bb,ante,me,hand,replay});
      assert.ok(content.replay.length);
      assert.ok(await p.isVisible('#confirm-action'));
    }
    const replace='[data-ui=replace_bots]';
    const submit='#confirm-action [type=submit]';
    const price='#confirm-action input[name=buy_in]';
    const solo=await busted(2);
    const p=await pageFor(solo.host);
    const writes=[];
    p.on('request',r=>{if(r.url()===url+'/api/command')writes.push(r.postDataJSON());});
    assert.equal(await p.locator('[data-ui=add_bot],[data-cmd=start]').count(),0);
    assert.match(await p.innerText('.seat-notice'),/2 位 AI/);
    assert.ok(await p.isEnabled('.primary'+replace));
    await fits(p,'room-refill');
    await p.setViewportSize(mobile);
    await fits(p,'room-refill-phone');
    await p.click(replace);
    await fits(p,'room-refill-confirm');
    await save(p,solo.snap);
    await p.click('#dismiss');
    assert.equal((await get(solo.host)).seq,solo.snap.seq);
    await p.click(replace);
    assert.equal(await p.inputValue('[name=seat]'),'all');
    assert.equal(await p.innerText(submit),'更换 2 位 AI');
    assert.equal(await p.inputValue('[name=kind]'),'');
    assert.equal(await p.inputValue(price),'1500');
    await p.fill(price,'1499');
    await p.click(submit);
    assert.equal((await get(solo.host)).seq,solo.snap.seq);
    const request={seq:solo.snap.seq,action:'replace_bots',buy_in:2000};
    for(const invalid of [{buy_in:1499},{buy_in:4501},{buy_in:null},{kind:'human'},{seat:0},{seat:3}])
      await denied('command',{...request,...invalid},solo.host,/买入|类型|座位/);
    assert.deepEqual(await get(solo.host),solo.snap);
    await p.fill(price,'2000');
    await p.click(submit);
    await p.waitForSelector('[data-cmd=start]:enabled');
    const replaced=await get(solo.host);
    assert.deepEqual(replaced.players,solo.snap.players.map((v,i)=>i?{...v,stack:2000}:v));
    assert.deepEqual(writes,[request]);
    assert.equal(replaced.seq,solo.snap.seq+1);
    assert.equal(replaced.hand,null);
    assert.deepEqual(replaced.replay,[]);
    await denied('command',request,solo.host,/更新/);
    await denied('command',{...request,seq:replaced.seq},solo.host,/只能更换筹码已用完的 AI/);
    assert.deepEqual(await get(solo.host),replaced);
    await fits(p,'room-refill-ready');
    await p.click('[data-cmd=start]');
    await p.waitForFunction(()=>state?.hand_no===2);
    assert.equal((await get(solo.host)).hand.seats.length,3);
    await p.close();

    const mixed=await busted(2);
    const m=await pageFor(mixed.host,{width:320,height:720});
    await m.click(replace);
    await m.selectOption('[name=seat]','2');
    assert.equal(await m.innerText(submit),'更换 '+mixed.snap.players[2].name);
    await m.selectOption('[name=kind]','hybrid');
    await fits(m,'room-refill-narrow');
    const single=m.waitForRequest(url+'/api/command');
    await m.click(submit);
    assert.deepEqual((await single).postDataJSON(),{
      action:'replace_bots',seq:mixed.snap.seq,seat:2,kind:'hybrid',buy_in:1500});
    await m.waitForSelector('[data-cmd=start]:enabled');
    const partial=await get(mixed.host);
    assert.equal(partial.seq,mixed.snap.seq+1);
    assert.deepEqual(partial.players.slice(0,2),mixed.snap.players.slice(0,2));
    assert.equal(partial.players[2].kind,'hybrid');
    assert.equal(partial.players[2].stack,1500);
    await fits(m,'room-refill-narrow-ready');

    // Competing commands use the same version. A simultaneous join must
    // find a full room. Only one replacement can commit, with no retries.
    let attempts=0;
    await m.route('**/api/command',async r=>{
      attempts++;
      const cmd=r.request().postDataJSON();
      assert.deepEqual(cmd,{action:'replace_bots',seq:partial.seq,seat:1,buy_in:1500});
      await Promise.all([
        api('command',{...cmd,buy_in:1687,kind:'search'},mixed.host),
        denied('join',{room:mixed.host.room,name:'Newcomer',buy_in:1500},null,/已满/)
      ]);
      await r.continue();
    });
    await m.click(replace);
    await m.click(submit);
    await m.waitForFunction(()=>state.players[1].stack===1687);
    assert.match(await m.innerText('#notice'),/更新/);
    const afterRace=await get(mixed.host);
    assert.equal(afterRace.seq,partial.seq+1);
    assert.deepEqual(afterRace.players,partial.players.map((p,i)=>i===1?{...p,stack:1687,kind:'search'}:p));
    assert.equal(attempts,1);
    await m.close();

    // Drop the acknowledgment after the real server commits. The client
    // should read back both replacements without retrying the write.
    const lost=await busted(2);
    const recovered=await pageFor(lost.host);
    let sends=0;
    await recovered.route('**/api/command',async r=>{
      sends++;
      assert.equal(r.request().postDataJSON().action,'replace_bots');
      const ack=await r.fetch();
      assert.equal(ack.status(),200);
      await r.abort();
    });
    await recovered.click(replace);
    await recovered.click(submit);
    await recovered.waitForSelector('[data-cmd=start]:enabled');
    assert.equal(sends,1);
    const committed=await get(lost.host);
    assert.equal(committed.seq,lost.snap.seq+1);
    assert.deepEqual(committed.players.map(p=>p.stack),[4500,1500,1500]);
    assert.equal(await recovered.locator(replace).count(),0);
    await recovered.close();

    // Full human room. A guest can refill only their own stack. An older
    // remove confirmation must not evict someone who has already rebought.
    const duo=await busted(0);
    const host=await pageFor(duo.host);
    const guestPage=await pageFor(duo.guest,mobile);
    await denied('command',{...request,seq:duo.snap.seq,seat:1},duo.guest,/房主/);
    await denied('command',{...request,seq:duo.snap.seq,seat:1},duo.host,/只能更换筹码已用完的 AI/);
    assert.match(await host.innerText('.seat-notice'),/已满座，等待其他玩家补充筹码/);
    assert.equal(await host.locator('[data-ui=add_bot],[data-cmd=start],'+replace).count(),0);
    await host.click('[data-ui=manage]');
    await host.click('[data-ui=remove]');
    await save(host,duo.snap);
    assert.equal(await guestPage.locator('[data-ui=remove],[data-ui=add_bot],'+replace).count(),0);
    await fits(guestPage,'room-refill-player');
    await guestPage.click('.primary[data-ui=rebuy]');
    assert.equal(await guestPage.inputValue(price),'1500');
    await guestPage.fill(price,'1731');
    await guestPage.click(submit);
    await host.waitForFunction(()=>state.players[1].stack===1731);
    await host.click(submit);
    await host.waitForSelector('[data-cmd=start]:enabled');
    const ready=await get(duo.host);
    assert.equal(ready.seq,duo.snap.seq+1);
    assert.deepEqual(ready.players.map(p=>p.stack),[3000,1731]);
    assert.deepEqual(ready.replay,duo.snap.replay);
    await host.close();
    await guestPage.close();

    // No human has chips, so a solo player must rebuy. A second funded
    // human may join, allowing the host to deal without being dealt in.
    const broke=await busted(1,'cash',1,1);
    const owner=await pageFor(broke.host,mobile);
    assert.ok(await owner.isEnabled('.primary[data-ui=rebuy]'));
    assert.equal(await owner.locator('[data-cmd=start]').count(),0);
    await join(broke.host,'Second');
    await owner.waitForSelector('[data-cmd=start]:enabled');
    assert.equal(await owner.innerText('[data-cmd=start]'),'发牌并观战');
    await owner.click('.primary[data-ui=rebuy]');
    await owner.fill(price,'1800');
    await owner.click(submit);
    await owner.waitForSelector('.primary[data-cmd=start]');
    assert.deepEqual((await get(broke.host)).players.map(p=>p.stack),[1800,3000,1500]);
    await owner.close();
    const tournament=await busted(1,'tournament');
    await denied('command',{...request,seq:tournament.snap.seq},tournament.host,/锦标赛开始后，不能补充筹码或更换玩家/);
    const locked=await pageFor(tournament.host);
    assert.match(await locked.innerText('#room-panel'),/冠军/);
    assert.equal(await locked.locator('[data-ui=remove],[data-ui=rebuy],[data-ui=add_bot],'+replace).count(),0);
    assert.deepEqual(errors,[]);
    console.log('OK real room refill, save, cancel, atomic batch and single replacement, stale write, join race, self-only rebuy, tournament lock');
  } finally {
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
