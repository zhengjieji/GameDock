'use strict';
// Only interrupt transport. All accepted commands, hands and review estimates
// come from a real server, including the committed raise with a lost reply.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const path=require('node:path');
const {chromium}=require('playwright');

(async()=>{
  const server=spawn(process.env.POKERLAB_BIN||'target/release/pokerlab',['--bind','127.0.0.1:0'],{windowsHide:true});
  let browser;
  try{
    const base=String((await once(server.stdout,'data'))[0]).trim().split(/\s+/)[1];
    async function api(endpoint,ticket,data){
      const response=await fetch(base+'/api/'+endpoint,{method:data?'POST':'GET',body:data?JSON.stringify(data):undefined,
        headers:{'Content-Type':'application/json',...(ticket?{'X-Room':ticket.room,'X-Token':ticket.token}:{})}});
      const value=await response.json();
      assert.ok(response.ok,endpoint+' '+value.error);
      return value;
    }
    const host=await api('create',null,{name:'Nora',capacity:3,bots:0,sb:1,bb:2,buy_in:200,min_buy_in:50,max_buy_in:400});
    const join=(name,buy_in)=>api('join',null,{name,room:host.room,buy_in});
    const sb=await join('Theo',200),bb=await join('Mira',80);
    const act=async (ticket,action)=>api('command',ticket,{seq:(await api('state',ticket)).seq,action});
    const start=await act(host,'start');
    assert.equal(start.hand.legal.min_raise_to,4);
    browser=await chromium.launch({executablePath:process.env.CHROME_BIN||undefined,headless:true});
    const p=await browser.newPage({viewport:{width:1360,height:960},reducedMotion:'reduce'});
    p.setDefaultTimeout(8000);
    const errors=[],commands=[];
    p.on('pageerror',e=>errors.push(e.message));
    if(process.env.POKERLAB_WEB_OVERLAY)
      await p.route(/\/(?:(?:styles|table)\.css|(?:app|table|transport|replay)\.js)(?:\?.*)?$/,route=>
        route.fulfill({path:path.join('apps/web',new URL(route.request().url()).pathname.slice(1))}));
    // Exercise the polling fallback so that a healthy stream cannot mask a failed poll.
    await p.addInitScript(({room,token})=>{
      window.WebSocket=undefined;
      sessionStorage.setItem('pokerlab.seat.v1',JSON.stringify({room,token}));
    },host);
    let offline=false;
    await p.route(base+'/api/state',r=>offline?r.abort():r.continue());
    await p.route(base+'/api/command',async r=>{
      commands.push(r.request().postDataJSON());
      if(commands.length===1)return r.fulfill({status:429,json:{error:'稍后重试'}});
      if(commands.length===2){
        const response=await r.fetch();
        if(!response.ok())errors.push('could not commit raise');
        return r.abort();
      }
      await r.continue();
    });
    const submit='[data-cmd=raise_to]';
    const reconnect=async()=>{
      offline=true;
      await p.waitForSelector('#below .waiting [data-ui=reset]');
      assert.equal(await p.locator('#raise').count(),0);
      offline=false;
      await p.waitForSelector('#raise:enabled');
    };
    await p.goto(base);
    await p.fill('#raise','13');
    await p.click(submit);
    await p.waitForSelector('#notice:has-text("稍后重试")');
    await p.waitForSelector(submit+':enabled');
    assert.equal(await p.inputValue('#raise'),'13');
    assert.equal(await p.innerText('#raise-label'),'13');
    await p.setViewportSize({width:390,height:844});
    await p.click('[data-ui=bb]');
    await p.click('[data-cmd=all_in]');
    assert.ok(await p.isVisible('#confirm-all-in'));
    await reconnect();
    assert.equal(await p.locator('#all-in-preview').count(),0);
    assert.equal(await p.inputValue('#raise'),'6.5');
    assert.equal(await p.inputValue('#slider'),'13');
    assert.equal(await p.innerText('#raise-label'),'6.5 BB');
    assert.equal(commands.length,1,'reconnection must never submit the draft');
    assert.equal((await api('state',host)).seq,start.seq);
    await p.fill('#raise','');
    await reconnect();
    assert.equal(await p.inputValue('#raise'),'');
    assert.ok(await p.isDisabled(submit),'partial input must not become a valid minimum raise');
    await p.fill('#raise','6.5');
    await p.click(submit);
    await p.waitForSelector('#below .waiting:has-text("Theo")');
    assert.equal(commands.length,2);
    assert.deepEqual(commands[1],commands[0]);
    assert.equal(commands[1].to,13);
    assert.equal((await api('state',host)).hand.seats[0].bet,13);
    await act(sb,'fold');
    await act(bb,'call');
    await act(bb,'check');
    await p.waitForSelector('#raise:enabled');
    assert.equal(await p.inputValue('#raise'),'1','new decision must not carry the previous amount');
    assert.equal(await p.inputValue('#slider'),'2');
    assert.equal(await p.innerText('#raise-label'),'1 BB');
    await p.fill('#raise','3.5');
    await p.click(submit);
    await p.waitForSelector('#below .waiting:has-text("Mira")');
    assert.equal(commands[2].to,7);
    // Mira's shove is smaller than our stack. Calling leaves 120 behind
    // and must stay a one-click action even though the hand will end.
    await act(bb,'all_in');
    await p.waitForSelector('[data-cmd=call]:enabled');
    assert.equal(await p.innerText('[data-cmd=call] b'),'30 BB');
    await p.click('[data-cmd=call]');
    assert.equal(await p.locator('#all-in-preview').count(),0);
    await p.click('[data-ui=replay]');
    const hostReplay=(await api('state',host)).replay;
    const flop=hostReplay.findIndex(f=>f.street==='flop'&&f.legal&&f.seats[f.actor].roster_index===0);
    assert.ok(flop>0);
    await p.click('#jump');
    assert.equal(await p.inputValue('#seek'),String(flop));
    const facingJam=hostReplay.findIndex((f,i)=>i>flop&&f.legal&&f.seats[f.actor].roster_index===0);
    assert.ok(facingJam>flop&&hostReplay[facingJam].legal.call_add===60);
    await p.click('#jump');
    assert.equal(await p.inputValue('#seek'),String(facingJam));
    await p.click('#jump');
    assert.equal(await p.inputValue('#seek'),'0','the next distinct decision wraps to the first');
    await p.click('#close-history');
    // The dialog's asynchronous close handler clears the old controls and
    // cancels outstanding reads. Finish that close before importing a file.
    await p.waitForSelector('#jump',{state:'detached'});

    // The small blind acted exactly once. Same-frame navigation must neither
    // discard the response nor submit another study request.
    const {me,replay}=await api('state',sb);
    let requests=0;
    p.on('request',r=>{if(r.url()===base+'/api/study/review')requests++;});
    await p.setInputFiles('#history-file',{name:'sb.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({me,replay}))});
    await p.click('#jump');
    assert.equal(await p.inputValue('#seek'),'1');
    assert.ok(await p.isHidden('#jump'));
    await p.click('#review [data-move=fold]');
    await p.waitForSelector('.rr-answer',{timeout:45000});
    const result=await p.innerText('.rr-answer');
    await p.dispatchEvent('#seek','input');
    await p.dispatchEvent('#jump','click');
    assert.equal(await p.inputValue('#seek'),'1');
    assert.equal(await p.innerText('.rr-answer'),result);
    assert.equal(requests,1);
    await p.click('[data-replay=retry]');
    await p.waitForSelector('#review [data-move=fold]');
    assert.equal(await p.locator('.rr-answer').count(),0);
    assert.equal(commands.length,4);
    assert.equal(commands[3].action,'call');
    assert.deepEqual(errors,[]);
    console.log('TABLE RECOVERY OK · 429, reconnect, invalid draft, lost acknowledgement, new street and replay navigation');
  }finally{
    if(browser)await browser.close();
    server.kill();
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
