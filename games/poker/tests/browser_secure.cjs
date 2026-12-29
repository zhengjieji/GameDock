// Private ephemeral server and a replay exported from an authenticated hand.
'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');

async function loadRiver(page){
  const doc=JSON.parse(await fs.readFile(process.env.QA_REPLAY,'utf8'));
  const i=doc.replay.findIndex((frame,n)=>frame.street==='river'&&frame.actor===doc.me&&
    doc.replay[n+1]?.events[0]?.kind==='bet');
  assert.ok(i>0);
  await page.setInputFiles('#history-file',process.env.QA_REPLAY);
  await page.waitForSelector('#history[open] #seek');
  await page.locator('#seek').evaluate((el,index)=>{
    el.value=index;
    el.dispatchEvent(new Event('input'));
  },i);
  assert.match(await page.innerText('#counter'),/河牌/);
  return doc.replay[i];
}

async function checkMemberReplay(page,url,errors){
  const frame=await loadRiver(page);
  const ctx=page.context();
  const [session,seat]=await page.evaluate(()=>[
    JSON.parse(sessionStorage.getItem('pokerlab.auth.v1'))?.session,
    JSON.parse(sessionStorage.getItem('pokerlab.seat.v1'))?.token
  ]);
  // A seat must exist in the opener for this test to exercise its removal.
  assert.ok(session&&seat);
  const secrets=[session,seat,process.env.QA_KEY];
  const clean=text=>secrets.every(s=>!text.includes(s));
  await ctx.addInitScript(()=>{
    // Verify the destination before the lab's scripts could clear its storage.
    if(location.pathname==='/lab')window.studyEntry={
      detached:window.opener===null,
      noSeat:sessionStorage.getItem('pokerlab.seat.v1')===null,
      fragment:location.hash
    };
  });
  await page.evaluate(()=>{
    const send=BroadcastChannel.prototype.postMessage;
    window.replayTransfers=[];
    BroadcastChannel.prototype.postMessage=function(value){
      if(this.name.startsWith('pokerlab-review-'))window.replayTransfers.push(JSON.stringify(value));
      return send.call(this,value);
    };
  });
  const unsafe=[];
  const inspect=req=>{
    const headers=req.headers();
    // A same-origin authenticated HTTP header is the only allowed transport.
    if(!clean(req.url())||!clean(req.postData()||'')||
       (headers['x-session']&&!req.url().startsWith(url+'/api/')))unsafe.push(req.method());
    if(req.url().startsWith(url+'/api/study/')||req.url().startsWith(url+'/api/jobs')){
      const {'x-session':auth,...other}=headers;
      if(auth!==session||other['x-token']||other['x-room']||!clean(JSON.stringify(other)))unsafe.push('study headers');
    }
  };
  ctx.on('request',inspect);
  for(const mode of ['drill','study']){
    const quick=mode==='drill';
    const child=ctx.waitForEvent('page');
    const book=quick?ctx.waitForEvent('response',r=>r.url()===url+'/api/study/book_ranges'):null;
    await page.click('[data-replay="'+mode+'"]');
    const lab=await child;
    lab.on('pageerror',e=>errors.push(e.message));
    await lab.waitForSelector('#accountBar:visible,#accountLogin:visible');
    assert.ok(await lab.isVisible('#accountBar'),'study tab lost member session');
    assert.match(await lab.innerText('#accountBar'),/alice/);
    if(quick){
      const response=await book;
      assert.equal(response.status(),200);
      assert.ok(response.request().headers()['x-session']===session);
      assert.deepEqual(response.request().postDataJSON().board,frame.board.slice(0,3));
      await lab.waitForSelector('#quick-edit:enabled');
      assert.match(await lab.innerText('#quick-title'),/河牌/);
      assert.ok(await lab.isHidden('#browser'));
      assert.ok(await lab.isHidden('#review-answer'));
      // No large automatic solve. The quote depends on dealt cards and the
      // member can edit even when a full-range solve exceeds the host budget.
      await lab.click('#quick-edit');
    }
    await lab.waitForSelector('#review-origin:visible');
    assert.ok(lab.url()===url+'/lab');
    const entry=await lab.evaluate(()=>window.studyEntry);
    assert.ok(entry.detached&&entry.noSeat);
    assert.ok(clean(entry.fragment)&&(quick?/^#retrain-[a-f0-9]{32}$/:/^#review-[a-f0-9]{32}$/).test(entry.fragment));
    assert.ok(await lab.evaluate(()=>window.opener===null&&!sessionStorage.getItem('pokerlab.seat.v1')));
    assert.ok(clean(await lab.evaluate(()=>JSON.stringify([window.name,location.href,localStorage,document.body.innerText]))));
    const payload=await page.evaluate(()=>window.replayTransfers.at(-1));
    assert.ok(payload&&clean(payload),'credentials in public replay transfer');
    const transferred=JSON.parse(payload);
    assert.deepEqual(transferred.board,frame.board);
    assert.deepEqual(transferred.prior,[[0,7,7],[0,0]]);
    assert.equal(transferred.original.to,11);
    if(!quick){
      // Exercise a real authenticated solve with an explicitly entered range.
      const blocked=new Set([...frame.board,...frame.seats[frame.actor].cards]);
      const deck=[...'23456789TJQKA'].flatMap(r=>[...'cdhs'].map(s=>r+s)).filter(c=>!blocked.has(c));
      await lab.click('#range-entry summary');
      await lab.fill('#raw-range',deck.slice(0,2).join(''));
      await lab.click('#apply');
      await lab.fill('#iterations','3');
      const posting=lab.waitForResponse(r=>r.url()===url+'/api/jobs'&&r.request().method()==='POST');
      await lab.click('#run');
      const response=await posting;
      assert.equal(response.status(),202);
      assert.ok(response.request().headers()['x-session']===session);
      await lab.waitForSelector('#review-answer:visible,#problem:visible');
      assert.ok(await lab.isHidden('#problem'));
      assert.match(await lab.innerText('#review-answer'),/原行动.*11.*EV/);
    }
    await lab.close();
    await page.bringToFront();
    assert.ok((await page.evaluate(()=>JSON.parse(sessionStorage.getItem('pokerlab.seat.v1'))?.token))===seat);
  }
  ctx.off('request',inspect);
  assert.deepEqual(unsafe,[]);
  assert.equal(await page.evaluate(()=>window.replayTransfers.length),2);
  await page.click('#close-history');
}

async function checkPlayerReplay(browser,url){
  const player=await browser.newPage();
  player.setDefaultTimeout(12000);
  const joins=[];
  player.on('request',req=>{
    if(new URL(req.url()).pathname==='/api/join')joins.push(req);
  });
  const fragment='#join=Z2PMG5&buyin=1050';
  await player.goto(url+'/'+fragment);
  await player.waitForSelector('#accountLogin');
  assert.equal(new URL(player.url()).hash,fragment);
  await player.fill('#accountName','practice');
  await player.fill('#accountKey',process.env.QA_PLAYER_KEY);
  await player.click('#accountLogin button');
  await player.waitForSelector('#accountBar');
  assert.match(await player.innerText('#accountBar'),/practice/);
  await player.waitForSelector('#enter:enabled');
  assert.equal(new URL(player.url()).hash,'');
  assert.ok(await player.isVisible('#code'));
  assert.equal(await player.inputValue('#code'),'Z2PMG5');
  assert.equal(await player.inputValue('#buyin'),'1050');
  assert.equal(joins.length,0,'signing in must not claim a seat');
  await player.click('[data-mode=solo]');
  await loadRiver(player);
  for(const selector of ['#study-frame','#replay-drill','[data-replay=study]']){
    assert.ok(await player.isHidden(selector),'study action visible to player');
  }
  await player.close();
}

async function runBrowser(){
  const url=process.env.QA_ORIGIN;
  assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||undefined,
    args:['--disable-background-networking']});
  const errors=[],frames=[];
  try{
    const page=await browser.newPage({viewport:{width:1312,height:930}});
    page.setDefaultTimeout(12000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('websocket',ws=>ws.on('framereceived',r=>frames.push(JSON.parse(r.payload))));
    const shot=async name=>{
      await page.screenshot({path:path.join(process.env.SHOTS||'target',name+'.png'),fullPage:true});
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name);
    };
    await page.goto(url);
    await page.fill('#accountName','alice');
    await page.fill('#accountKey',process.env.QA_KEY);
    await page.click('#accountLogin button');
    await page.waitForSelector('#accountBar');
    assert.equal((await page.evaluate(()=>JSON.stringify(sessionStorage))).includes(process.env.QA_KEY),false);
    await page.selectOption('#bot-kind','book');
    await page.click('#enter');
    await page.click('[data-cmd=start]');
    await page.waitForSelector('.action-dock, [data-ui=export]');
    await page.waitForTimeout(400);
    assert.ok(frames.some(r=>r.players?.some(p=>p.kind==='book')));
    await page.goto(url+'/tools');
    await page.click('[data-key=book]');
    await page.waitForSelector('#bookGrid button');
    assert.equal(await page.locator('#bookGrid button').count(),169);
    await page.locator('#bookGrid button').first().click();
    assert.match(await page.innerText('#bookActions'),/AA/);
    await shot('book-04');
    await page.setViewportSize({width:390,height:844});
    await shot('book-mobile-04');
    await page.fill('#book [name=history]','F 8 24');
    await page.click('#go');
    await page.waitForSelector('#bookGrid button');
    await page.setViewportSize({width:1312,height:930});
    await page.goto(url+'/lab');
    await page.fill('#iterations','15');
    await page.click('#solver-options summary');
    if(process.env.QA_GPU) await page.selectOption('#backend','cuda');
    await page.check('#save-checkpoint');
    await page.click('#run');
    await page.waitForSelector('#download-checkpoint:visible, #problem:visible');
    if(await page.isVisible('#problem'))throw Error(await page.innerText('#problem'));
    const dl=page.waitForEvent('download');
    await page.click('#download-checkpoint');
    const data=await fs.readFile(await (await dl).path());
    assert.ok(data.length>32);
    const opening=page.waitForResponse(r=>r.url()===url+'/api/jobs/checkpoint-open');
    await page.setInputFiles('#checkpoint-file',{name:'example.rrcp',mimeType:'application/octet-stream',buffer:data});
    const opened=await (await opening).json();
    assert.equal(opened.opened_at,15);
    await page.fill('#resume-iterations','35');
    await shot('resume-04');
    const resume=page.waitForResponse(r=>r.url()===url+'/api/jobs/'+opened.id+'/resume');
    await page.click('#resume-run');
    const response=await resume;
    assert.deepEqual(response.request().postDataJSON(),{iterations:35});
    assert.equal((await response.json()).resumed_from,15);
    await page.waitForSelector('#download-checkpoint:visible');
    await page.goto(url);
    await page.waitForSelector('[data-ui=export], .action-dock');
    await checkMemberReplay(page,url,errors);
    await checkPlayerReplay(browser,url);
    console.log('Authenticated replay study and drill tabs isolated, player study controls hidden.');
    await page.click('#accountBar button');
    await page.waitForSelector('#accountLogin');
    assert.ok(await page.evaluate(()=>!sessionStorage.getItem('pokerlab.auth.v1')&&!sessionStorage.getItem('pokerlab.seat.v1')));
    const scoped=page;
    await scoped.goto(url+'/practice');
    async function login(name,secret){
      await scoped.fill('#accountName',name);
      await scoped.fill('#accountKey',secret);
      await scoped.click('#accountLogin button');
      await scoped.waitForSelector('#accountBar');
      await scoped.waitForSelector('[data-answer]');
      return scoped.locator('#session-stats b').first().innerText();
    }
    assert.equal(await login('alice',process.env.QA_KEY),'0');
    await scoped.click('[data-answer="0"]');
    assert.equal(await scoped.locator('#session-stats b').first().innerText(),'1');
    const safe=await scoped.evaluate(()=>{
      const session=JSON.parse(sessionStorage.getItem('pokerlab.auth.v1'));
      return !!session.session&&!JSON.stringify(localStorage).includes(session.session);
    });
    assert.ok(safe);
    await scoped.click('#accountBar button');
    assert.equal(await login('bob',process.env.QA_KEY_B),'0');
    await scoped.click('#accountBar button');
    assert.equal(await login('alice',process.env.QA_KEY),'1');
    await scoped.close();
    console.log('Authenticated practice records isolated across account switches.');
    assert.deepEqual(errors,[]);
    console.log('PASS session, table, book, WS, checkpoint, reload and logout');
  }finally{await browser.close();}
}

async function replayFixture(server){
  const sessions = [await server.login('practice'),await server.login('bob')];
  const host=await server.api('create',{name:'FixtureBTN',capacity:2,bots:0,sb:1,bb:2,
    buy_in:200,min_buy_in:40,max_buy_in:400},sessions[0]);
  const guest=await server.api('join',{name:'FixtureBB',room:host.room,buy_in:200},sessions[1]);
  for(const [actor,move] of [[0,'start'],[0,5],[1,'call'],[1,'check'],[0,7],[1,'call'],
    [1,'check'],[0,'check'],[1,'check'],[0,11],[1,'fold']]){
    const seat=[host,guest][actor],session=sessions[actor];
    const state=await server.api('state',null,session,seat);
    if(move!=='start')assert.equal(state.hand.actor,actor);
    const command=typeof move==='number'?{action:'raise_to',to:move}:{action:move};
    await server.api('command',{seq:state.seq,...command},session,seat);
  }
  const {hand,me,replay}=await server.api('state',null,sessions[0],host);
  assert.equal(hand.street,'finished');
  const file=path.join(server.base,'hand.json');
  await fs.writeFile(file,JSON.stringify({me,replay}));
  return file;
}

async function main(){
  if(process.env.QA_ORIGIN)return runBrowser();
  await require('./private-server.cjs').withServer(async server=>{
    Object.assign(process.env,{QA_ORIGIN:server.url,QA_KEY:server.keys.alice,
      QA_KEY_B:server.keys.bob,QA_PLAYER_KEY:server.keys.practice,QA_REPLAY:await replayFixture(server)});
    await runBrowser();
  });
}
main().catch(e=>{console.error(e);process.exitCode=1;});
