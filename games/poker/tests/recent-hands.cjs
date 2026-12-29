'use strict';
// Real private rooms with ephemeral accounts. Only completed hands from the
// authenticated seat are eligible. Never log session tokens or seat tickets.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomBytes,createHash}=require('node:crypto');
const {mkdir,writeFile,unlink}=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');

(async()=>{
  const bin=process.env.POKERLAB_BIN||'target/release/pokerlab'+(process.platform==='win32'?'.exe':'');
  const dir=process.env.SHOTS||require('node:os').tmpdir();
  await mkdir(dir,{recursive:true});
  const users=['localA','localB','localC'].map(username=>({username,key:randomBytes(32).toString('hex')}));
  const accounts=path.resolve(dir,'qa-'+randomBytes(12).toString('hex')+'.json');
  await writeFile(accounts,JSON.stringify(users.map(({username,key})=>({
    username,role:'member',key_hash:createHash('sha256').update(key).digest('hex')
  }))),{flag:'wx',mode:0o600});
  const env={...process.env,POKERLAB_ACCOUNTS:accounts};
  for(const k of ['POKERLAB_CACHE','POKERLAB_STATE','POKERLAB_STATE_KEY_FILE'])delete env[k];
  const server=spawn(bin,['--bind','127.0.0.1:0'],{windowsHide:true,env});
  let browser;
  try{
    const [banner]=await once(server.stdout,'data');
    const url=String(banner).trim().split(/\s+/)[1];
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const errors=[],seatKey='pokerlab.seat.v1',authKey='pokerlab.auth.v1',recentKey='pokerlab.recent.v1';
    const api=async (endpoint,data,user,method=data?'POST':'GET')=>{
      const res=await fetch(url+'/api/'+endpoint,{method,
        headers:{'Content-Type':'application/json',...(user?{'X-Session':user.session}:{}),
          ...(user?.seat?{'X-Room':user.seat.room,'X-Token':user.seat.token}:{})},
        body:data?JSON.stringify(data):undefined});
      assert.ok(res.ok,endpoint+' '+res.status);
      return res.json();
    };
    const login=async i=>api('auth/session',users[i]);
    const host=await login(0),guest=await login(1),late=await login(2);
    const create=user=>api('create',{name:'SecretOwner',capacity:4,bots:0,sb:10,bb:20,buy_in:2000,min_buy_in:500,max_buy_in:5000},user);
    host.seat=await create(host);
    const join=(user,name)=>api('join',{name,room:host.seat.room,buy_in:2000},user);
    guest.seat=await join(guest,'PrivateAlias');
    let game=await api('state',null,host);
    async function send(user,action){
      game=await api('command',{seq:game.seq,action},user);
    }
    async function deal(full=false){
      await send(host,'start');
      while(game.hand.street!=='finished'){
        const h=game.hand,user=[host,guest,late][h.seats[h.actor].roster_index];
        const mine=await api('state',null,user);
        await send(user,mine.hand.legal.check?'check':full?'call':'fold');
      }
      // Only the river replay needs a projection from the host's seat.
      return full?api('state',null,host):game;
    }
    async function view(user,width=390){
      const p=await browser.newPage({viewport:{width,height:850},reducedMotion:'reduce'});
      p.setDefaultTimeout(10000);
      p.on('pageerror',err=>errors.push(err.message));
      if(process.env.POKERLAB_WEB_OVERLAY)await p.route(/\/(?:table\.css|(?:session|app|table|replay)\.js)$/,r=>
        r.fulfill({path:path.resolve(__dirname,'../apps/web',new URL(r.request().url()).pathname.slice(1))}));
      await p.goto(url);
      await p.evaluate(({user,authKey,seatKey})=>{
        sessionStorage.setItem(authKey,JSON.stringify({username:user.username,session:user.session}));
        sessionStorage.setItem(seatKey,JSON.stringify({room:user.seat.room,token:user.seat.token}));
      },{user,authKey,seatKey});
      await p.reload();
      await p.waitForSelector('#accountBar');
      await p.waitForSelector('#table-head .hand-info');
      return p;
    }
    const p=await view(host);
    const open=()=>p.click('#load-history'),close=()=>p.click('#close-history');
    const action=k=>'[data-replay="recent-'+k+'"]',click=k=>p.click(action(k));
    const raw=page=>page.evaluate(key=>sessionStorage.getItem(key),recentKey);
    const rows=async()=>JSON.parse(await raw(p)).rows;
    const waitHand=async n=>{
      await p.waitForFunction(({n,key})=>JSON.parse(sessionStorage.getItem(key))?.rows[0]?.hand_no===n,{n,key:recentKey});
      await p.waitForSelector('.hand-net');
    };
    const shot=async name=>{
      const dialog=p.locator('#history');
      assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      if(process.env.SHOTS)await dialog.screenshot({path:path.resolve(dir,'recent-'+name+'.png')});
    };
    await deal();
    await p.waitForSelector('.hand-net');
    assert.equal(await raw(p),null);
    await open();await click('on');await waitHand(1);await close();
    const original=await deal(true);
    await waitHand(2);
    const next=await deal();await waitHand(3);
    assert.deepEqual((await rows()).map(d=>d.hand_no),[3,2,1]);
    assert.ok(!await p.evaluate(k=>localStorage.getItem(k),recentKey));
    const stored=await raw(p);
    for(const word of [host.seat.token,host.seat.room,host.session,'SecretOwner','PrivateAlias','localA',
      '"room"','"token"','"session"','"players"','"turn_deadline_ms"'])assert.ok(!stored.includes(word));
    const [third,second]=(await rows());
    assert.equal(third.replay.at(-1).street,'finished');
    assert.deepEqual(third.replay.at(-1).seats[1].cards,[]);
    assert.ok(second.replay.slice(0,-1).every(f=>!f.seats[1].cards.length));
    assert.deepEqual(second.replay.at(-1).seats[1].cards,original.hand.seats[1].cards);
    await p.reload();await waitHand(3);
    await open();
    for(const width of [390,320,1360]){
      await p.setViewportSize({width,height:850});
      await shot(width);
    }
    await p.setViewportSize({width:390,height:850});
    await p.click('[data-hand="2"]');
    const mine=original.replay.flatMap((f,i)=>f.legal?[i]:[]);
    assert.equal(Number(await p.inputValue('#seek')),mine.at(-1));
    assert.match(await p.innerText('#counter'),/河牌/);
    await p.selectOption('#recent-move',String(mine[0]));
    assert.match(await p.innerText('#counter'),/翻牌前/);
    await p.waitForSelector('#review .rr-question');
    await shot('decision');
    const answer=p.waitForResponse(r=>r.url()===url+'/api/study/review');
    await p.click('#review [data-move="check"], #review [data-move="call"]');
    const response=await answer;
    assert.equal(response.status(),200);
    const req=response.request().postDataJSON();
    assert.deepEqual(req.hole,original.hand.seats[0].cards);
    assert.deepEqual(req.board,[]);
    assert.ok(!('players' in req)&&!('payouts' in req));
    await p.waitForSelector('#review .rr-answer',{timeout:40000});
    await click('back');await click('stop');await click('cancel');
    assert.equal((await rows()).length,3);
    await close();
    await p.reload();await waitHand(next.hand_no);
    for(let n=4;n<=21;n++){
      // These hands end in one fold. Pace the burst below the server's
      // 60 requests per account per second, including the connected UI.
      await new Promise(resolve=>setTimeout(resolve,120));
      await deal();await waitHand(n);
    }
    assert.deepEqual((await rows()).map(doc=>doc.hand_no),Array.from({length:20},(_,i)=>21-i));
    // A guest who arrives after payout has no right to archive this hand.
    late.seat=await join(late,'FreshVisitor');
    const q=await view(late,320);
    await q.click('#load-history');await q.click(action('on'));
    assert.deepEqual(JSON.parse(await raw(q)).rows,[]);
    assert.equal((await rows()).length,20);
    await q.click('#close-history');
    game=await api('state',null,host);
    await deal();
    await waitHand(22);
    await q.waitForFunction(key=>JSON.parse(sessionStorage.getItem(key))?.rows.length===1,recentKey);
    await q.click('[data-ui=leave]');
    await q.click('#confirm-action [type=submit]');
    await q.waitForSelector('#enter');
    assert.equal(await raw(q),null);
    await q.click('#enter');
    await q.waitForSelector('#room-panel:not([hidden])');
    await q.click('#load-history');await q.waitForSelector(action('on'));
    assert.equal(await raw(q),null);
    await q.close();
    game=await api('state',null,host);
    await deal();
    await waitHand(23);
    await open();await click('stop');await click('clear');
    assert.equal(await raw(p),null);
    await close();await p.reload();await p.waitForSelector('.hand-net');
    assert.equal(await raw(p),null);
    await p.evaluate(key=>{
      const write=Storage.prototype.setItem;
      Storage.prototype.setItem=function(k,...args){
        if(k===key)throw new DOMException('quota','QuotaExceededError');
        return write.call(this,k,...args);
      };
    },recentKey);
    await open();await click('on');
    await p.waitForSelector('#recent-controls [role=alert]');
    assert.equal(await raw(p),null);
    await close();await p.reload();await p.waitForSelector('.hand-net');
    await open();await click('on');await close();
    const tab=p.context().waitForEvent('page');
    assert.ok(await p.evaluate(()=>window.riverAccount.openLab('practice-'+'a'.repeat(32))));
    const lab=await tab;
    await lab.waitForURL('**/lab*');
    assert.equal(await raw(lab),null);await lab.close();
    assert.equal((await rows()).length,1);
    await p.click('#accountBar button');
    await p.waitForSelector('#accountLogin');
    assert.equal(await raw(p),null);
    assert.equal(await p.evaluate(k=>sessionStorage.getItem(k),seatKey),null);
    const g=await view(guest);
    await g.click('#load-history');await g.click(action('on'));
    const guestRows=JSON.parse(await raw(g)).rows;
    assert.equal(guestRows[0].me,1);
    assert.deepEqual(guestRows[0].replay[0].seats[0].cards,[]);
    await api('auth/session',null,guest,'DELETE');
    await g.reload();await g.waitForSelector('#accountLogin');
    assert.equal(await raw(g),null);
    assert.deepEqual(errors,[]);
    console.log('Passed recent hands, replay decisions, live review, viewer redaction, isolation, cancellation, logout and expiry');
  }finally{
    await browser?.close();server.kill();await unlink(accounts);
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
