'use strict';
// One real 60-second turn, with independent tables sharing the wait.
// No timestamp overrides, injected hands or altered server settings.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const {mkdtemp,readFile,writeFile,rm}=require('node:fs/promises');
const {watch}=require('node:fs');
const {randomBytes}=require('node:crypto');

(async()=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'pokerlab-clock-'));
  const key=path.join(base,'server.key');
  const servers=new Set();
  async function launch(label){
    const dir=path.join(base,label);
    const env={...process.env,POKERLAB_STATE:dir,POKERLAB_STATE_KEY_FILE:key};
    delete env.POKERLAB_ACCOUNTS;
    const proc=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',
      ['--bind','127.0.0.1:0'],{windowsHide:true,env});
    servers.add(proc);
    const url=String((await once(proc.stdout,'data',{signal:AbortSignal.timeout(8000)}))[0])
      .trim().split(/\s+/)[1];
    assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
    return {proc,url,dir};
  }
  async function stop({proc}){
    if(proc.exitCode==null&&proc.signalCode==null){
      const done=once(proc,'exit',{signal:AbortSignal.timeout(8000)});
      proc.kill();
      await done;
    }
    servers.delete(proc);
  }
  let browser;
  try {
    await writeFile(key,randomBytes(32).toString('hex'),{mode:0o600});
    let server=await launch('rooms');
    let damaged=await launch('failure');
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,
      headless:true,args:['--disable-background-networking']});
    const errors=[],commands=[];
    async function api(endpoint,body,seat,status=200,service=server) {
      const response=await fetch(service.url+'/api/'+endpoint,{
        method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
        signal:AbortSignal.timeout(8000),
        headers:{'Content-Type':'application/json',...(seat?{'X-Room':seat.room,'X-Token':seat.token}:{})}
      });
      const data=await response.json();
      assert.equal(response.status,status,endpoint+' '+(data.error||response.status));
      return data;
    }
    const get=(seat,service)=>api('state',null,seat,200,service);
    async function deal(bots=0,service=server) {
      const host=await api('create',{name:'Hero',capacity:2,bots,sb:10,bb:20,
        min_buy_in:500,buy_in:1500,max_buy_in:4500},null,200,service);
      const guest=bots?null:await api('join',{room:host.room,name:'Guest',buy_in:1500},null,200,service);
      const {seq}=await get(host,service);
      const live=await api('command',{seq,action:'start'},host,200,service);
      assert.equal(live.hand.actor,0);
      return {host,guest,live};
    }
    async function view(seat,viewport) {
      const page=await browser.newPage({viewport,reducedMotion:'reduce'});
      page.setDefaultTimeout(8000);
      page.on('pageerror',e=>errors.push(e.message));
      page.on('request',r=>{if(r.url().endsWith('/api/command'))commands.push(r.postDataJSON().action);});
      await page.addInitScript(({room,token})=>{
        sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
      },seat);
      await page.goto(server.url);
      await page.waitForSelector('.seat.turn #turn-clock');
      return page;
    }
    // Leave the room completely offline. Check the encrypted generation
    // before any subsequent GET, then restore the actual outcome on reboot.
    const offline=await deal();
    const receipt=(instance,table)=>path.join(instance.dir,table.host.room+'.rr1.head');
    const initial=await readFile(receipt(server,offline));
    // Fail an automated write in a separate, disposable store. Recovery must
    // authenticate the last good snapshot and finish only the overdue turn.
    const failed=await deal(0,damaged);
    const file=receipt(damaged,failed),original=await readFile(file);
    await writeFile(path.join(damaged.dir,failed.host.room+'.rr1.pending'),'incomplete',{flag:'wx'});

    // An unraised BB can check. A paused bot decision cannot expire.
    const free=await deal();
    const called=await api('command',{seq:free.live.seq,action:'call'},free.host);
    assert.equal((await get(free.guest)).hand.legal.check,true);
    const solo=await deal(1);
    const paused=await api('command',{seq:solo.live.seq,action:'call',review:true},solo.host);
    assert.equal(paused.hand.review_paused,true);
    assert.equal(paused.hand.turn_deadline_ms,undefined);

    // A single human retains manual control, including after reconnecting
    // from a second browser. Keep an open hint across same-seq expiry.
    const {host,live}=await deal(1);
    const hero=await view(host,{width:390,height:844});
    const other=await view(host,{width:1360,height:850});
    await hero.click('[data-ui=hint]');
    await hero.waitForSelector('#suggest-form');
    await other.click('[data-cmd=all_in]');
    await other.waitForSelector('#confirm-all-in');
    const shared=await deal();
    const owner=await view(shared.host,{width:390,height:844});
    const guest=await view(shared.guest,{width:1360,height:850});
    await owner.click('[data-ui=hint]');
    await owner.waitForSelector('#suggest-form');
    await Promise.all([
      ...[hero,other].map(page=>page.waitForSelector('[data-cmd=advance]:enabled',{timeout:66000})),
      ...[owner,guest].map(page=>page.waitForSelector('.results',{timeout:66000}))
    ]);
    assert.deepEqual(commands,[]);
    assert.ok(Date.now()>=shared.live.hand.turn_deadline_ms);
    const committed=await readFile(receipt(server,offline));
    assert.ok(!initial.equals(committed),'offline generation must advance without a reader');
    const automatic=await get(shared.host);
    assert.equal(automatic.seq,shared.live.seq+1);
    assert.equal(automatic.hand_no,1);
    assert.equal(automatic.hand.street,'finished');
    assert.equal(automatic.hand.seats[0].state,'folded');
    assert.deepEqual(automatic.players.map(p=>p.stack),[1490,1510]);
    assert.deepEqual(automatic.replay[0].legal,shared.live.hand.legal);
    for(const page of [owner,guest]){
      assert.equal(await page.locator('.seat.turn,#turn-clock,.moves,[data-ui=hint],dialog[open],[data-cmd=advance]').count(),0);
      assert.doesNotMatch(await page.title(),/轮到你了|行动超时/);
    }
    for(const action of ['advance','all_in'])
      await api('command',{seq:shared.live.seq,action},shared.host,409);
    assert.deepEqual(await get(shared.host),automatic);
    const expired=await get(host);
    assert.equal(expired.seq,live.seq);
    assert.equal(expired.hand.timeout_ready,true);
    assert.equal(await other.locator('#all-in-preview').count(),0);
    assert.equal(expired.hand.legal,null);
    assert.ok(Date.now()>=live.hand.turn_deadline_ms);
    // Deliver the actual earlier response out of order. A late poll may
    // carry the same seq as the expiry notification from the stream.
    await hero.evaluate(response=>accept(response),live);
    assert.ok(await hero.isVisible('[data-cmd=advance]'));
    for(const page of [hero,other]){
      assert.match(await page.title(),/^行动超时/);
      assert.equal(await page.innerText('[data-player="0"] .seat-flag'),'已超时');
      assert.equal(await page.locator('.seat.turn,#turn-clock,.moves,[data-ui=hint],dialog[open]').count(),0);
      assert.match(await page.innerText('.waiting'),/能过牌则过牌，否则弃牌/);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(process.env.SHOTS)await page.screenshot({
        path:path.join(process.env.SHOTS,'timeout-'+(page===hero?'phone':'desktop')+'.png'),fullPage:true});
    }
    for(const action of ['all_in','raise_to','call','fold']){
      const denied=await api('command',{seq:live.seq,action,to:action==='raise_to'?65:0},host,409);
      assert.match(denied.error,/超时/);
      assert.deepEqual(await get(host),expired);
    }
    // The second browser advances once. Folding cannot commit extra chips.
    await other.click('[data-cmd=advance]');
    await hero.waitForSelector('.results');
    const settled=await get(host);
    assert.equal(settled.seq,live.seq+1);
    assert.deepEqual(settled.players.map(p=>p.stack),[1490,1510]);
    assert.deepEqual(settled.replay[0].legal,live.hand.legal);
    assert.equal(settled.hand.seats[0].state,'folded');
    await api('command',{seq:live.seq,action:'advance'},host,409);
    assert.deepEqual(await get(host),settled);
    await owner.click('[data-cmd=start]');
    await guest.waitForSelector('[data-cmd=call]:enabled');
    assert.match(await guest.innerText('.seat.turn .seat-flag'),/行动中/);
    assert.match(await guest.title(),/^轮到你了/);

    const checkedOwner=await get(free.host);
    assert.equal(checkedOwner.seq,called.seq+1);
    assert.equal(checkedOwner.hand.events.filter(e=>e.kind==='check').length,1);
    await api('command',{seq:called.seq,action:'advance'},free.guest,409);
    const checked=await get(free.guest);
    assert.equal(checked.seq,called.seq+1);
    assert.equal(checked.hand.street,'flop');
    assert.equal(checked.hand.legal.check,true);
    assert.equal(checked.hand.timeout_ready,false);
    assert.ok(checked.hand.turn_deadline_ms>Date.now());
    assert.deepEqual(await get(solo.host),paused);
    const resumed=await api('command',{seq:paused.seq,action:'resume_review'},solo.host);
    assert.equal(resumed.seq,paused.seq+1);
    assert.equal(resumed.hand.timeout_ready,false);
    assert.deepEqual(errors,[]);
    await browser.close();
    browser=null;
    await stop(server);
    server=await launch('rooms');
    assert.deepEqual(await readFile(receipt(server,offline)),committed);
    const restored=await get(offline.host);
    assert.equal(restored.seq,offline.live.seq+1);
    assert.equal(restored.hand_no,1);
    assert.equal(restored.hand.street,'finished');
    assert.deepEqual(restored.players.map(p=>p.stack),[1490,1510]);
    assert.equal(restored.hand.events.filter(e=>e.kind==='fold').length,1);
    await api('command',{seq:offline.live.seq,action:'call'},offline.host,409);

    assert.deepEqual(await readFile(file),original);
    await api('state',null,failed.host,503,damaged);
    await stop(damaged);
    let notify;
    const published=new Promise(resolve=>{notify=resolve;});
    const updates=watch(damaged.dir,(_,name)=>{if(name===path.basename(file))notify();});
    let timeout;
    try {
      damaged=await launch('failure');
      // Watch actual filesystem publication, without polling the room.
      if((await readFile(file)).equals(original)){
        const limit=new Promise((_,reject)=>{
          timeout=setTimeout(()=>reject(Error('offline retry did not publish')),8000);
        });
        await Promise.race([published,limit]);
      }
      assert.ok(!(await readFile(file)).equals(original));
    } finally {updates.close();clearTimeout(timeout);}
    const recovered=await get(failed.host,damaged);
    assert.equal(recovered.seq,failed.live.seq+1);
    assert.equal(recovered.hand.events.filter(e=>e.kind==='fold').length,1);
    assert.deepEqual(recovered.players.map(p=>p.stack),[1490,1510]);
    console.log('OK real 60s automatic check/fold, offline commit + reboot, storage recovery, 409, solo manual advance, replay, next hand, paused review, desktop and mobile');
  } finally {
    if(browser)await browser.close();
    await Promise.all([...servers].map(proc=>stop({proc})));
    await rm(base,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
