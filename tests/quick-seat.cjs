'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir}=require('node:fs/promises');

(async()=>{
  const env={...process.env};
  for(const k of Object.keys(env))if(k.startsWith('POKERLAB_'))delete env[k];
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true,env});
  let browser;
  try{
    const [line]=await once(server.stdout,'data');
    const url=String(line).trim().split(/\s+/)[1],errors=[];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    async function lobby(width,height) {
      const p=await browser.newPage({viewport:{width,height},reducedMotion:'reduce'});
      p.setDefaultTimeout(10000);
      p.on('pageerror',e=>errors.push(String(e)));
      if(process.env.POKERLAB_WEB_OVERLAY==='1'){
        await p.route(u=>u.origin===url&&['/','/app.js','/table.js','/hint.js','/table.css','/styles.css'].includes(u.pathname),route=>{
          const file=new URL(route.request().url()).pathname.slice(1)||'index.html';
          return route.fulfill({path:path.join('apps/web',file)});
        });
      }
      const sends=[];
      p.on('request',r=>{
        if(r.method()==='POST'&&/^\/api\/(create|command|join)$/.test(new URL(r.url()).pathname))
          sends.push(r.postDataJSON());
      });
      await p.goto(url);
      await p.waitForSelector('#quick-seat:enabled');
      return {p,sends};
    }

    async function shot(p,name){
      if(!process.env.SHOTS)return;
      await mkdir(process.env.SHOTS,{recursive:true});
      await p.screenshot({path:path.join(process.env.SHOTS,'quick-seat-'+name+'.png')});
    }
    const footprint=p=>p.evaluate(()=>({
      first:document.documentElement.scrollWidth<=innerWidth&&!scrollY,
      seats:document.querySelectorAll('#stage [data-player]').length,
      actions:['quick-seat','enter'].map(id=>{
        const el=document.getElementById(id);
        const {top,bottom,left,right,width,height}=el.getBoundingClientRect();
        const hit=document.elementFromPoint(left+width/2,top+height/2);
        return {top,bottom,usable:height>=44&&bottom<=innerHeight&&top>=0&&right<=innerWidth&&left>=0&&el.contains(hit)};
      })
    }));
    const manual=p=>p.waitForSelector('[data-cmd=start]:enabled');
    const dealt=p=>p.waitForSelector('main.at-table [data-ui=log]');
    for(const [width,height] of [[320,640],[390,844],[1366,768]]){
      const {p,sends}=await lobby(width,height);
      const area=await footprint(p);
      assert.ok(area.first&&area.actions.every(a=>a.usable));
      assert.equal(area.seats,0);
      assert.ok(await p.isHidden('#stage'));
      assert.deepEqual(await Promise.all(['capacity','bots','sb','bb','buyin','buyin-bb'].map(id=>p.inputValue('#'+id))),['6','5','10','20','2000','100']);
      assert.ok(await p.isHidden('#presets') && await p.isHidden('#blind-presets'));
      assert.ok(await p.isHidden('#nickname') && await p.isHidden('#ante'));
      const bounds=await p.locator('#entry .setting-pair:visible').evaluateAll(rows=>rows.map(row=>
        [...row.children].map(c=>{const {x,width,y,height}=c.getBoundingClientRect();return [x,width,y,height];})));
      assert.equal(bounds.length,4);
      for(const row of bounds)for(let i=0;i<2;i++){
        const [x,w,y,h]=row[i];
        assert.ok(Math.abs(x-bounds[0][i][0])<1&&Math.abs(w-bounds[0][i][1])<1);
        assert.equal(y,row[0][2]);
        assert.equal(h,row[0][3]);
      }
      assert.ok(!await p.getByRole('checkbox',{name:'答后点评',exact:true}).isChecked());
      const coach=await p.locator('#quick-coach-option').boundingBox();
      assert.ok(coach.height>=44&&coach.y>0&&coach.y+coach.height<=area.actions[0].top);
      await shot(p,'lobby-'+width);
      if(width===320){
        await p.selectOption('#capacity','9');
        await p.selectOption('#bots','3');
        await p.selectOption('#game-mode','tournament');
        await p.fill('#sb','2');await p.fill('#bb','5');await p.click('#limits summary');await p.fill('#ante','1');
        await p.click('#stack-menu');
        await p.click('[data-bb="150"]');
        await p.selectOption('#bot-kind','tight');
        assert.deepEqual(await Promise.all(['capacity','bots','sb','bb','buyin','buyin-bb'].map(id=>p.inputValue('#'+id))),['9','3','2','5','750','150']);
        assert.ok(await p.isHidden('#presets'));
        // Rapid clicks, an alternate submit and a form submission made
        // before the first response must not reserve extra seats.
        await p.evaluate(()=>{
          const quick=document.getElementById('quick-seat');
          quick.click();quick.click();
          document.getElementById('enter').click();
          document.getElementById('entry').requestSubmit();
        });
      }else if(width===390){
        await p.emulateMedia({reducedMotion:'no-preference'});
        await p.selectOption('#capacity','2');
        await p.click('#limits summary');
        await p.fill('#nickname','Mica');
        await p.click('#quick-seat');
      }else await p.click('#quick-seat');
      await dealt(p);
      if(width===390){
        await p.waitForSelector('#stage[aria-busy=true] .flights',{state:'attached'});
        await p.waitForSelector('[data-cmd=fold]:enabled');
      }
      const active=await footprint(p);
      assert.ok(active.first);
      assert.equal(active.seats,width===320?4:width===390?2:6);
      assert.equal(sends.length,2);
      assert.equal(sends[1].action,'start');
      assert.ok(Number.isInteger(sends[1].seq));
      const game=await p.evaluate(()=>({hand:state.hand_no,
        actor:state.players[0].name,bots:state.players.slice(1).map(b=>b.kind),
        mode:state.mode,capacity:state.capacity,blind:[state.sb,state.bb,state.ante]}));
      assert.equal(game.hand,1);
      if(width===320){
        assert.deepEqual(game.blind,[2,5,1]);assert.deepEqual(game.bots,['tight','tight','tight']);
        assert.equal(game.mode,'tournament');assert.equal(game.capacity,9);
        assert.equal(sends[0].buy_in,750);
      }else if(width===390){
        assert.equal(game.actor,'Mica');
        await shot(p,'hand-'+width);
        await p.reload();
        await p.waitForSelector('[data-cmd=fold]:enabled');
        assert.equal(sends.length,2,'reload started another hand');
        await p.click('[data-cmd=fold]');
        await p.waitForSelector('.hand-summary');
        assert.ok(!sends[2].review);
        await p.click('[data-ui=coach]');
        await p.waitForSelector('[data-ui=coach][aria-pressed=true]');
        await p.click('[data-ui=leave]');
        await p.click('#confirm-action button');
        await p.waitForSelector('#quick-seat:enabled');
        assert.ok(await p.isChecked('#quick-coach'),'table preference was lost on return');
        assert.equal(await p.evaluate(()=>sessionStorage.getItem('pokerlab.seat.v1')),null);
        assert.ok((await footprint(p)).first);
      }else{
        assert.deepEqual(game.blind,[10,20,0]);assert.equal(game.mode,'cash');
        assert.equal(sends[0].buy_in,2000);
      }
      console.log('PASS',width+'×'+height,'opening button',area.actions[0]);
      await p.close();
    }

    // The lobby and the table share one opt-in. No request to evaluate
    // the hand should precede the player's first action.
    const {p:solo,sends:soloSent}=await lobby(320,640);
    const reviews=[];
    solo.on('request',r=>{if(r.url()===url+'/api/decisions')reviews.push(r.postDataJSON());});
    await solo.click('#quick-coach-label');
    assert.ok(await solo.isChecked('#quick-coach'));
    await solo.reload();
    await solo.waitForSelector('#quick-coach:enabled:checked');
    await solo.selectOption('#capacity','2');
    await shot(solo,'coach-on-320');
    await solo.click('#quick-seat');
    await solo.waitForSelector('[data-cmd=call]:enabled');
    assert.equal(await solo.getAttribute('[data-ui=coach]','aria-pressed'),'true');
    assert.equal(reviews.length,0);
    const result=solo.waitForResponse(url+'/api/decisions');
    await solo.click('[data-cmd=call]');
    const reply=await (await result).json();
    await solo.waitForSelector('#coach-panel #continue-play[data-cmd=resume_review]');
    assert.equal(reviews.length,1);
    assert.equal(soloSent.length,3);
    assert.equal(soloSent[2].action,'call');
    assert.equal(soloSent[2].review,true);
    assert.equal(reviews[0].seq,soloSent[2].seq);
    assert.ok(await solo.evaluate(()=>state.hand.review_paused&&state.hand.actor===1&&
      document.documentElement.scrollWidth<=innerWidth));
    assert.equal(await solo.locator('.choice-ev tbody tr').count(),reply.actions.length);
    const ev=reply.actions.find(a=>a.action==='call').ev;
    const shown=await solo.textContent('.choice-ev .picked[data-choice=call] td:first-of-type');
    assert.ok(Math.abs(Number(shown)-ev)<=.0051);
    await shot(solo,'coach-pause-320');
    await solo.click('#continue-play');
    await solo.waitForFunction(()=>!state.hand.review_paused&&!document.getElementById('coach-panel'));
    assert.equal(soloSent[3].action,'resume_review');
    assert.equal(reviews.length,1);
    await solo.close();
    console.log('PASS opt-in from lobby and table, first action paused, EV and resume');

    // Permissions and form errors are handled before any deal request.
    const {p:check,sends:tries}=await lobby(390,844);
    await check.click('#limits summary');
    await check.fill('#nickname','');
    await check.click('#limits summary');
    await check.click('#quick-seat');
    assert.equal(await check.evaluate(()=>document.activeElement.id),'nickname');
    await check.fill('#nickname','Tester');
    await check.fill('#sb','30');await check.click('#quick-seat');
    assert.match(await check.innerText('#form-error'),/小盲/);
    await check.fill('#sb','10');
    await check.fill('#rake','2');
    await check.click('#quick-seat');
    assert.match(await check.innerText('#form-error'),/抽水/);
    assert.equal(tries.length,0);
    await check.fill('#rake-cap','4');
    await check.route('**/api/create',r=>r.fulfill({status:403,json:{error:'当前账号不可入座'}}),{times:1});
    await check.click('#quick-seat');
    await check.waitForSelector('#form-error:visible');
    assert.match(await check.innerText('#form-error'),/当前账号/);
    assert.equal(tries.length,1);
    // Manual seating is still available in the solo tab.
    await check.click('#enter');await manual(check);
    assert.equal(tries.length,2);
    assert.equal(tries[1].rake_bps,200);assert.equal(tries[1].rake_cap,4);
    assert.equal(await check.evaluate(()=>state.hand),null);
    await check.close();

    const {p:host,sends:hostSent}=await lobby(1366,768);
    const {p:guest,sends:guestSent}=await lobby(320,640);
    await host.click('[data-mode=host]');
    await host.fill('#nickname','Host');
    await host.selectOption('#bots','1');
    assert.ok(await host.isHidden('#quick-seat'));
    assert.ok(await host.isHidden('#quick-coach-option')&&await host.isDisabled('#quick-coach'));
    await host.click('#enter');await manual(host);
    await guest.click('[data-mode=join]');
    assert.ok(await guest.isHidden('#quick-seat'));
    assert.ok(await guest.isHidden('#quick-coach-option')&&await guest.isDisabled('#quick-coach'));
    await guest.fill('#code',(await host.innerText('.copy-button')).trim());
    await guest.click('#enter');await guest.waitForSelector('.roster-item:nth-child(3)');
    await host.waitForSelector('.roster-item:nth-child(3)');
    assert.equal(hostSent.length,1);assert.equal(guestSent.length,1);
    assert.equal(await guest.locator('[data-cmd=start]').count(),0);
    await host.click('[data-cmd=start]');await dealt(guest);
    assert.equal(hostSent[1].action,'start');
    await guest.close();await host.close();

    // A friend joins before the first state read. The original consent
    // covered only bots. A human opponent requires explicit confirmation.
    const {p:race,sends:raceSent}=await lobby(390,844);
    await race.check('#quick-coach');
    await race.selectOption('#bots','1');
    await race.route('**/api/create',async r=>{
      const response=await r.fetch(),{room}=await response.json();
      const joined=await race.request.post(url+'/api/join',{data:{room,name:'Chris',buy_in:2000}});
      assert.ok(joined.ok());
      await r.fulfill({response});
    });
    await race.click('#quick-seat');
    await race.waitForSelector('.roster-item:nth-child(3)');
    await manual(race);
    assert.equal(raceSent.length,1);
    assert.equal(await race.locator('[data-ui=coach]').count(),0);
    assert.equal(await race.evaluate(()=>state.hand),null);
    await race.close();

    const {p:locked,sends:lockedSent}=await lobby(320,640);
    await locked.route('**/api/auth/session',r=>r.fulfill({json:{required:true,authenticated:false}}));
    await locked.reload();
    await locked.waitForSelector('#accountLogin');
    assert.ok(await locked.isHidden('#quick-seat')&&await locked.isDisabled('#quick-seat'));
    assert.ok(await locked.isHidden('#quick-coach')&&await locked.isDisabled('#quick-coach'));
    assert.equal(lockedSent.length,0);
    await locked.close();

    // A failed state read must not trigger a new creation or an automatic
    // retry of 'start'. A lost acknowledgment may mean the deal succeeded.
    for(const failure of ['state','command','ack']){
      const {p,sends}=await lobby(390,844);
      await p.selectOption('#capacity','2');
      await p.route('**/api/'+(failure==='state'?'state':'command'),async route=>{
        if(failure==='ack'){
          const first=await route.fetch();assert.ok(first.ok());
          return route.abort('failed');
        }
        return route.fulfill({status:503,json:{error:'offline'}});
      },{times:1});
      await p.click('#quick-seat');
      if(failure==='ack')await dealt(p);else await manual(p);
      const room=await p.innerText('.copy-button');
      assert.equal(sends.length,failure==='state'?1:2);
      await p.reload();
      if(failure==='ack')await dealt(p);else await manual(p);
      assert.equal(await p.innerText('.copy-button'),room);
      assert.equal(sends.length,failure==='state'?1:2,'silent retry after reload');
      if(failure!=='ack'){await p.click('[data-cmd=start]');await dealt(p);}
      assert.equal(await p.evaluate(()=>state.hand_no),1);
      await p.close();
    }
    console.log('PASS validation, manual seating, host confirmation, dropped state/start/ack');
    assert.deepEqual(errors,[]);
  }finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
