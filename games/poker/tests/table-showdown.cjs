'use strict';
// Real completed cash hand, the public solver, and a viewer who folded.
// No manufactured winner, equity response or next-card probabilities.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {mkdir,mkdtemp,writeFile,unlink,rmdir}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {createHash,randomBytes}=require('node:crypto');
const path=require('node:path');
const assert=require('node:assert/strict');
const pretty=n=>n.toLocaleString('en-US',{maximumFractionDigits:2});

(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const url=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    async function api(endpoint,data,ticket){
      const r=await fetch(url+'/api/'+endpoint,{method:data?'POST':'GET',body:data?JSON.stringify(data):undefined,
        headers:{'Content-Type':'application/json',...(ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{})}});
      const v=await r.json();
      assert.equal(r.status,200,endpoint+' '+v.error);
      return v;
    }
    const host=await api('create',{name:'Nora',capacity:5,bots:0,sb:10,bb:20,
      buy_in:2000,min_buy_in:500,max_buy_in:5000,rake_bps:500,rake_cap:10});
    const players=[host];
    for(const [name,buy_in] of [['Sam',1500],['Lee',1000],['Kai',500],['Theo',2000]]){
      players.push(await api('join',{room:host.room,name,buy_in}));
    }
    let game=await api('state',null,host);
    async function act(action){
      const ticket=action==='start'?host:players[game.hand.seats[game.hand.actor].roster_index];
      game=await api('command',{seq:game.seq,action},ticket);
    }
    await act('start');await act('all_in');await act('all_in');await act('fold');await act('call');
    const p=await browser.newPage({viewport:{width:1360,height:920},reducedMotion:'no-preference'});
    p.setDefaultTimeout(12000);
    const errors=[],requests=[],endpoint=url+'/api/study/showdown';
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{if(r.url()===endpoint)requests.push(r);});
    if(process.env.POKERLAB_WEB_OVERLAY){
      await p.route(/\/(?:table\.css|(?:chips|table|app|replay|showdown)\.js)$/,r=>
        r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
    }
    await p.addInitScript(({room,token})=>sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token})),host);
    async function shot(name){
      const good=await p.evaluate(()=>[document.documentElement,document.querySelector('#sd-review')].every(
        el=>!el||el.scrollWidth<=el.clientWidth+1));
      if(process.env.SHOTS){
        await mkdir(process.env.SHOTS,{recursive:true});
        await p.screenshot({path:path.join(process.env.SHOTS,name+'.png')});
      }
      assert.ok(good,name+' horizontal overflow');
    }
    await p.goto(url);
    await p.waitForSelector('#stage.playing');
    assert.equal(await p.locator('.sd-open').count(),0);
    await act('call');
    const {hand:h}=await api('state',null,host);
    assert.equal(h.locked_board,0);
    assert.equal(h.seats[0].cards.length,2);
    assert.equal(h.seats[0].state,'folded');
    assert.equal(h.seats[0].paid,0);
    await p.waitForSelector('#stage .flight[data-kind=payout]',{state:'attached'});
    assert.equal(await p.locator('.sd-open').count(),0);
    await p.click('#below .sd-open');
    assert.ok((await p.innerText('.sd-privacy')).includes('不会发送已弃玩家的底牌、昵称或登录凭据'));
    assert.equal(await p.locator('.sd-preview>div').count(),4);
    assert.equal(requests.length,0);
    await shot('showdown-before');
    const input=len=>({button:h.button,board:h.board.slice(0,len),rake_bps:500,rake_cap:10,
      seats:h.seats.map(s=>({cards:s.state==='folded'?[]:s.cards,paid:s.paid}))});
    async function solve(len,selector){
      const wait=p.waitForResponse(endpoint,{timeout:45000});
      await p.click(selector);
      const response=await wait;
      assert.equal(response.status(),200);
      const r=response.request(),payload=r.postDataJSON();
      assert.deepEqual(payload,input(len));
      assert.equal(r.headers()['x-room'],undefined);
      assert.equal(r.headers()['x-token'],undefined);
      const result=await response.json();
      await p.waitForSelector('.sd-rows,[role=alert]:visible');
      assert.equal(await p.locator('#sd-review [role=alert]').count(),0,await p.innerText('.sd-body'));
      assert.equal(await p.locator('.sd-board .face').count(),len);
      assert.ok((await p.innerText('.sd-line')).includes(pretty(result.boards)));
      return result;
    }
    const first=await solve(0,'[data-sd-compute]');
    assert.equal(first.boards,1086008); // C(44,5)
    assert.deepEqual(first.pots.map(q=>q.gross),[2000,1500,1000]);
    assert.equal(first.rake,10);
    for(const i of [1,2,3,4]){
      const amounts=await p.locator('[data-sd-row="'+i+'"] td').allInnerTexts();
      assert.equal(amounts[0],pretty(first.seats[i].payout));
      assert.equal(amounts[1],pretty(h.payouts[i]));
    }
    await p.click('[data-sd-pool="2"]');
    assert.deepEqual(await p.locator('[data-sd-player]').evaluateAll(bs=>bs.map(b=>+b.dataset.sdPlayer)),[1,4]);
    for(const i of [1,4]){
      const actual=await p.locator('[data-sd-row="'+i+'"] td').allInnerTexts();
      const probability=first.pots[2].seats[i];
      assert.deepEqual(actual,['win','tie','share'].map(k=>{
        const pct=100*probability[k];
        return pct>0&&pct<.01?'<0.01%':pct<100&&pct>99.99?'>99.99%':pretty(pct)+'%';
      }));
    }
    await shot('showdown-side');
    await p.click('[data-sd-pool="-1"]');
    const street=n=>'[data-sd-street="'+n+'"]';
    const flop=await solve(3,street(3));
    assert.equal(flop.boards,820);
    assert.equal(await p.locator('[data-sd-next]').count(),41);
    await p.click('[data-sd-player="3"]');
    const other=flop.next.find(c=>c.card!==h.board[3]);
    await p.click('[data-sd-next="'+other.card+'"]');
    assert.equal(await p.innerText('.sd-forecast strong'),pretty(other.payouts[3]));
    assert.equal(requests.length,2);
    await shot('showdown-flop');
    await p.setViewportSize({width:320,height:780});
    await shot('showdown-flop-320');
    const turn=await solve(4,street(4));
    assert.equal(turn.boards,40);
    assert.equal(await p.locator('[data-sd-next]').count(),40);
    await p.click('[data-sd-pool="0"]');
    await shot('showdown-turn-320');
    await p.click('[data-sd-pool="-1"]');
    const river=await solve(5,street(5));
    assert.deepEqual(river.seats.map(s=>s.payout),h.payouts);
    assert.equal(await p.locator('.sd-next').count(),0);
    await p.click(street(3));
    assert.equal(requests.length,4);
    await p.click('[data-sd-close]');

    await p.emulateMedia({reducedMotion:'reduce'});
    await p.click('[data-ui=replay]');
    await p.waitForSelector('#history[open]');
    assert.equal(await p.locator('#history .sd-open').count(),0);
    await p.locator('#seek').evaluate(n=>{
      n.value=n.max;
      n.dispatchEvent(new Event('input',{bubbles:true}));
    });
    await p.click('#history .sd-open');
    assert.equal(requests.length,4);
    await p.click(street(4));
    assert.equal(requests.length,4);
    assert.deepEqual(await solve(4,'[data-sd-compute]'),turn);
    await p.click('[data-sd-close]');
    await p.click('#close-history');
    async function upload(hand){
      // Reopen the importer as a player does. A new file assigned to the
      // hidden input of the closing dialog belongs to a cancelled replay.
      await p.click('#load-history');
      const [picker]=await Promise.all([p.waitForEvent('filechooser'),p.click('[data-replay=upload]')]);
      await picker.setFiles({name:'archived.json',mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify({hand}))});
      await p.waitForSelector('#history[open] .stage');
    }
    const legacy=structuredClone(h);
    delete legacy.locked_board;
    await upload(legacy);
    await p.click('#history .sd-open');
    assert.equal(await p.innerText('[data-sd-compute]'),'计算翻牌前权益');
    await p.click('[data-sd-close]');
    await p.click('#close-history');
    legacy.events=legacy.events.filter(e=>['rake','payout'].includes(e.kind));
    await upload(legacy);
    await p.click('#history .sd-open');
    assert.ok(await p.isDisabled('[data-sd-compute]'));
    await p.click('[data-sd-close]');
    await p.click('#close-history');
    legacy.seats[2].cards=[];
    await upload(legacy);
    assert.equal(await p.locator('#history .sd-open').count(),0);
    assert.ok((await p.innerText('#history #review')).includes('无法核对'));
    await p.click('#close-history');
    assert.equal(requests.length,5);
    // Hold a real response until a different street finishes. The old
    // answer must not replace the currently selected board.
    // Keep one routing subscription for both holds. Removing a one-shot
    // route while registering its replacement can briefly turn interception
    // off in Chromium even though Playwright still observes the request.
    let hold=null;
    await p.route(endpoint,async route=>{
      const gate=hold;
      if(!gate)return route.continue();
      hold=null;
      try{
        assert.equal(route.request().postDataJSON().board.length,gate.len);
        const response=await route.fetch({timeout:11000});
        assert.equal(response.status(),200);
        gate.received();
        await gate.release;
        await route.fulfill({response}).catch(()=>{}); // old fetch was cancelled
      }catch(error){
        gate.failed(error);
        await route.abort().catch(()=>{});
      }finally{
        gate.finished();
      }
    });
    function delayed(len){
      assert.equal(hold,null);
      let unblock,received,failed;
      const gate=new Promise(resolve=>unblock=resolve);
      const arrived=new Promise((resolve,reject)=>{received=resolve;failed=reject;});
      let finished;
      const complete=new Promise(resolve=>finished=resolve);
      hold={len,received,failed,release:gate,finished};
      // A click that never reaches the route must fail the test instead
      // of leaving the browser and the locally spawned server alive.
      const waiting=async()=>{
        let watchdog;
        const timeout=new Promise((_,reject)=>{
          watchdog=setTimeout(()=>reject(new Error('No intercepted showdown reply after 12 s, requests: '+requests.length)),12000);
        });
        try{await Promise.race([arrived,timeout]);}
        finally{clearTimeout(watchdog);}
      };
      return {waiting,unblock:()=>{unblock();return complete;}};
    }
    await p.click('#below .sd-open');
    await p.click(street(3));
    const slow=delayed(3);
    await p.click('[data-sd-compute]');
    await slow.waiting();
    await solve(4,street(4));
    await slow.unblock();
    await p.waitForFunction(()=>document.querySelectorAll('[data-sd-next]').length===40);
    const pending=delayed(5);
    await p.click(street(5));
    await pending.waiting();
    await act('start');
    await p.waitForSelector('#sd-review',{state:'detached'});
    await pending.unblock();
    assert.equal(await p.locator('.sd-open').count(),0);
    await upload(h);
    assert.equal(await p.locator('#history .sd-open').count(),0);
    await p.click('#close-history');
    assert.equal(requests.length,8);
    // A real table-only account may still open the replay, without
    // disclosing it to the study endpoint.
    const temp=await mkdtemp(path.join(tmpdir(),'pokerlab-showdown-'));
    const auth=path.join(temp,'accounts.json'),key=randomBytes(32).toString('hex');
    const username='replay-player';
    await writeFile(auth,JSON.stringify([{role:'player',username,key_hash:createHash('sha256').update(key).digest('hex')}]));
    const privateServer=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],
      {windowsHide:true,env:{...process.env,POKERLAB_ACCOUNTS:auth}});
    try{
      const base=String((await once(privateServer.stdout,'data'))[0]).trim().split(/\s+/)[1];
      const restricted=await browser.newPage({reducedMotion:'reduce'});
      restricted.setDefaultTimeout(8000);
      restricted.on('pageerror',e=>errors.push(e.message));
      restricted.on('request',r=>{if(r.url().endsWith('/api/study/showdown'))requests.push(r);});
      if(process.env.POKERLAB_WEB_OVERLAY)await restricted.route(/\/(?:table\.css|(?:chips|table|app|replay|showdown)\.js)$/,r=>
        r.fulfill({path:path.join('apps/web',new URL(r.request().url()).pathname.slice(1))}));
      await restricted.goto(base);
      await restricted.fill('#accountName',username);
      await restricted.fill('#accountKey',key);
      await restricted.click('#accountLogin button[type=submit]');
      await restricted.waitForSelector('#accountBar');
      await restricted.click('#load-history');
      await restricted.setInputFiles('#history-file',{name:'finished.json',mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify({hand:h}))});
      await restricted.waitForSelector('#history[open] .stage');
      assert.equal(await restricted.locator('.sd-open').count(),0);
      assert.ok((await restricted.innerText('#history #review')).includes('研究权限'));
      assert.equal(requests.length,8);
      await restricted.close();
    }finally{
      privateServer.kill();
      await unlink(auth);
      await rmdir(temp);
    }
    assert.deepEqual(errors,[]);
    console.log('SHOWDOWN OK · live and replay, privacy, three pots, all four streets, next cards, legacy imports, stale responses and player permissions');
  }finally{
    await browser?.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
