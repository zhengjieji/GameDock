'use strict';
// Run through stack.cjs. Each player has a separate browser context and cookie jar.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const domain = process.env.QA_DOMAIN;
const local = /^superuoji\.test:\d+$/.test(domain);
const lobby = 'https://' + domain;
const root = game => 'https://' + game + '.' + domain;
const submit = action => 'form[data-action='+action+'] button[type=submit]';
const form = '#field-';
let browser, phase = 'start';
const errors = [];
const step = label => {phase=label; console.log('•',label)};
async function client(ctx, mobile=false){
  if(!ctx) ctx=await browser.newContext({
    ignoreHTTPSErrors:local, hasTouch:mobile,
    viewport:mobile?{width:844,height:390}:{width:1366,height:768}
  });
  const p=await ctx.newPage();
  p.setDefaultTimeout(local?6500:18000);
  p.framesSeen=0;
  p.on('websocket',ws=>ws.on('framereceived',()=>p.framesSeen++));
  p.on('pageerror',e=>errors.push(e.name));
  p.on('response',async r=>{
    const u=new URL(r.url());
    if(r.status()>=400 && u.pathname!='/favicon.ico')console.log(' ',r.status(),u.pathname);
    if(local && r.status()>=500) console.log('  service:',(await r.json().catch(()=>({}))).code);
  });
  return p;
}
async function sign(p,url,user,pw,replace=false) {
  await p.goto(url);
  await submitLogin(p,user,pw,replace);
}
async function submitLogin(p,user,pw,replace) {
  await p.fill(form+'username',user);
  await p.fill(form+'password',pw);
  await p.click(submit('login'));
  if(replace) await p.click('dialog [data-action=replace]');
  await p.waitForSelector(form+'username',{state:'detached'});
}
async function post(p,endpoint,body={}){
  return p.evaluate(async ({endpoint,body})=>{
    const res=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    return res.status;
  },{endpoint,body});
}
async function resume(p){
  return p.evaluate(async()=>{const r=await fetch('/api/platform/resume');return r.json()});
}
async function setup(){
  step('Issue code, register, verify access on both origins');
  const admin=await client();
  await sign(admin,lobby,'owner',process.env.QA_OWNER);
  await admin.click('[data-action=codes]');
  await admin.click('[data-action=create]');
  const code=await admin.innerText('#codes code');
  const h=await client(), password=randomBytes(15).toString('hex');
  await h.goto(lobby+'/#register='+code);
  await h.waitForSelector(form+'code');
  await h.reload();
  assert.ok((await h.inputValue(form+'code'))===code);
  await h.fill(form+'name','青松');
  await h.fill(form+'username','table_host');
  await h.fill(form+'password',password);
  await h.click(submit('register'));
  await h.waitForSelector('a.gd');
  assert.equal(await post(h,'/_hub/codes'),403);
  assert.equal(await post(admin,'/_hub/register',{name:'重用',username:'reuse',password,code}),400);
  if(process.argv[2]!=='--abandoned')await admin.context().close();
  return {h,admin,user:'table_host',password};
}
async function invite(h,gd){
  if(!gd){
    await h.click('[data-ui=invite]');
    const link=await h.inputValue('#invite-url');
    await h.click('#dismiss');
    return link;
  }
  const response=h.waitForResponse(r=>new URL(r.url()).pathname==='/_hub/invite');
  await h.bringToFront();
  await h.click('[data-do=copy]');
  const result=await response;
  assert.equal(result.status(),200);
  return (await result.json()).url;
}
async function joinGuest(origin,link,gd,name) {
  const g=await client(null,true);
  assert.ok(link.startsWith(origin+'/invite#invite='));
  await g.goto(link);
  await g.waitForSelector(form+'name');
  await g.reload();
  assert.equal(await g.inputValue(form+'name'),'Guest 1');
  if(name)await g.fill(form+'name',name);
  await g.tap(submit('guest'));
  await g.waitForSelector('#code');
  assert.ok((await g.inputValue('#code')).length===6);
  assert.equal(await post(g,'/api/create'),403);
  if(gd)await g.tap('[data-position="2"]');
  await g.tap(gd?'[data-do=join]':'#enter');
  await g.waitForSelector(gd?'.invite strong':'.roster-item');
  assert.ok((await resume(g)).active);
  return g;
}
async function joinMember(h,link,gd,hostSeat){
  const member=await client();
  await member.goto(link);
  await member.waitForSelector('form[data-action=guest]');
  await member.click('button[data-action=login]');
  // The first sign-in takes over the session that issued the registration code.
  await submitLogin(member,'owner',process.env.QA_OWNER,gd || process.argv[2]==='poker');
  await member.waitForSelector('#code');
  const code=gd?hostSeat.code:hostSeat.room;
  assert.equal(await member.inputValue('#code'),code);
  assert.deepEqual(await member.evaluate(()=>[GameHub.guest,GameHub.name]),[false,'owner']);
  if(gd)await member.click('[data-position="2"]');
  else {
    assert.equal(await member.inputValue('#nickname'),'owner');
    assert.equal(await member.inputValue('#buyin'),String(hostSeat.buy_in));
  }
  await member.click(gd?'[data-do=join]':'#enter');
  await member.waitForSelector(gd?'.waiting [data-do=leave]':'.roster-item');
  const player=gd?'.seat-map .chair.c2 strong':'.roster-item .person-name';
  await h.locator(player).filter({hasText:'owner'}).waitFor();
  const seat=await resume(member);
  assert.ok(seat.active && !seat.host);
  assert.equal(gd?seat.code:seat.room,code);
  await quit(member,gd,false);
  assert.ok(!(await resume(member)).active);
  // Viewing the guest form, cancelling and submitting an invalid name must
  // all leave the signed-in session intact. Only confirmation can replace it.
  await member.goto(link);
  await member.click('button[data-action=guest]');
  await member.fill(form+'name','雨桐');
  await member.click(submit('guest'));
  await member.click('dialog .takeover [data-action=close]');
  await member.click('button[data-action=login]');
  assert.ok(await member.isVisible('button[data-action=enter]'));
  await member.click('button[data-action=guest]');
  assert.equal(await member.inputValue(form+'name'),'雨桐');
  await member.fill(form+'name','Bot 3');
  await member.click(submit('guest'));
  await member.click('dialog [data-action=replace]');
  await member.waitForSelector('[role=alert]:visible');
  assert.equal(await member.evaluate(async()=>(await (await fetch('/_hub/me')).json()).user.owner),true);
  await member.fill(form+'name','雨桐');
  await member.click(submit('guest'));
  await member.click('dialog [data-action=replace]');
  await member.waitForSelector('#code');
  assert.deepEqual(await member.evaluate(()=>[GameHub.guest,GameHub.name,GameHub.room]),[true,'雨桐',code]);
  await member.evaluate(()=>window.GameHub.logout()).catch(()=>{});
  await member.waitForSelector(form+'username');
  await member.context().close();
}
async function manage(h,gd,kick) {
  if(gd){
    await h.click('.room-line [data-do=friends]');
    await h.click(kick?'[data-do=kick]':'[data-do=transfer]');
    await h.click('dialog [data-do=confirm-member]');
  } else {
    await h.click(kick?'[data-ui=remove]':'[data-ui=transfer]');
    await h.click('#confirm-action button[type=submit]');
  }
}
async function quit(p,gd,guest){
  if(gd && await p.isVisible('.waiting [data-do=leave]'))await p.click('.waiting [data-do=leave]');
  else {
    await p.click(gd?'[data-do=settings]':'[data-ui=leave]');
    if(gd)await p.click('dialog [data-do=leave]');
  }
  await p.click(gd?'dialog [data-do=quit]':'#confirm-action button[type=submit]');
  await p.waitForSelector(guest?form+'username':gd?'[data-entry=create]':'#entry:visible');
}
async function abandon(account){
  const pending=[];
  for(const game of ['gd','poker']){
    const gd=game==='gd',origin=root(game);
    const hostContext=(gd?account.h:account.admin).context();
    const h=await client(hostContext);
    await h.goto(origin);
    await h.click(gd?'[data-entry=create]':'[data-mode=host]');
    if(!gd) {
      await h.selectOption('#capacity','2');
      if(await h.isVisible('#bots'))await h.selectOption('#bots','0');
    }
    await h.click(gd?'[data-do=create]':'#enter');
    await h.waitForSelector(gd?'.invite strong':'.roster-item');
    const link=await invite(h,gd);
    const g=await joinGuest(origin,link,gd);
    await g.close();
    await h.close();
    pending.push({game,origin,link,hostContext});
  }
  step('All seats gone / wait 65 seconds for initial reconnect check');
  await new Promise(resolve=>setTimeout(resolve,65000));
  for(const {game,origin,hostContext} of pending){
    const p=await client(hostContext);
    await p.goto(origin+'/account');
    assert.ok((await resume(p)).active);
    await p.close();
    console.log('PASS reserved after 65s',game);
  }
  step('No active game clients / wait until 315 seconds');
  await new Promise(resolve=>setTimeout(resolve,250000));
  for(const {game,origin,link,hostContext} of pending){
    const p=await client(hostContext);
    await p.goto(origin+'/account');
    assert.equal((await resume(p)).active,false);
    const ticket=new URLSearchParams(new URL(link).hash.slice(1)).get('invite');
    assert.equal(await post(p,'/_hub/inspect',{ticket}),410);
    console.log('PASS no seats or usable invitations after 315s',game);
  }
}
async function journey(game,account){
  const gd=game==='gd', origin=root(game);
  const {user,password}=account;
  let h=account.h;
  step(game+' / create private room');
  await h.goto(origin);
  await h.click(gd?'[data-entry=create]':'[data-mode=host]');
  await h.uncheck('#list-room');
  if(gd) await h.selectOption('#friend-seconds','0');
  else {
    await h.selectOption('#capacity','2');
    if(await h.isVisible('#bots'))await h.selectOption('#bots','0');
    if(local)await h.fill('#buyin','2400');
  }
  await h.click(gd?'[data-do=create]':'#enter');
  const wait=gd?'.invite strong':'.roster-item';
  await h.waitForSelector(wait);
  assert.equal(await h.isChecked('[data-list-room]'),false);
  const hostSeat=await resume(h);
  assert.ok(hostSeat.active && hostSeat.host);
  const link=await invite(h,gd);
  if(local){
    step(game+' / sign in from invitation and release the seat');
    await joinMember(h,link,gd,hostSeat);
  }
  step(game+' / guest from invitation');
  let g=await joinGuest(origin,link,gd);
  await h.getByText(/Guest 1/).first().waitFor();
  if(local){
    step(game+' / kick and invalidate outstanding links');
    await manage(h,gd,true);
    await g.waitForSelector(form+'username',{timeout:12000});
    const ticket=new URLSearchParams(new URL(link).hash.slice(1)).get('invite');
    assert.equal(await post(g,'/_hub/inspect',{ticket}),410);
    const nextLink=await invite(h,gd);
    const nextToken=new URLSearchParams(new URL(nextLink).hash.slice(1)).get('invite');
    assert.equal(await post(g,'/_hub/guest',{ticket:nextToken}),403);
    await g.context().close();
    g=await joinGuest(origin,nextLink,gd,'小桥');
    await h.getByText(/小桥/).first().waitFor();
    if(process.argv.includes('--timing')){
      step(game+' / wait for real disconnect, grace period, then automatic handover');
      const oldCtx=h.context();
      await h.close();
      const since=Date.now();
      await g.getByText(/离线/).first().waitFor({timeout:23500});
      assert.ok(!(await resume(g)).host);
      await g.waitForSelector(gd?'[data-do=start]':'[data-ui=transfer]:visible, [data-ui=remove]:visible',{timeout:55000});
      const elapsed=(Date.now()-since)/1000;
      assert.ok((await resume(g)).host && elapsed>=53 && elapsed<73);
      console.log('  automatic handover after',elapsed,'s');
      h=account.h=await client(oldCtx);
      await h.goto(origin);
      if(gd)await h.click('[data-do=resume-seat]');
      await h.waitForSelector(wait);
      assert.ok(!(await resume(h)).host);
      await manage(g,gd,false);
      await h.waitForSelector(gd?'[data-do=start]':'[data-ui=transfer]');
    }
    step(game+' / transfer host and return control');
    await manage(h,gd,false);
    await g.waitForSelector(gd?'[data-do=start]':'[data-ui=transfer]');
    assert.ok((await resume(g)).host);
    await manage(g,gd,false);
    await h.waitForSelector(gd?'[data-do=start]':'[data-ui=transfer]');
  }
  step(game+' / verify private deal, live updates and browser exit recovery');
  await h.click(gd?'[data-do=start]':'[data-cmd=start]:enabled');
  const cards=gd?'#rack [data-card]':'#seats .seat.mine .hole .card.face';
  for(const p of [h,g]){
    await p.waitForSelector(cards);
    assert.equal(await p.locator(cards).count(),gd?27:2);
    assert.ok(p.framesSeen>0, 'No WebSocket messages');
    if(!gd)assert.equal(await p.locator('#seats .seat:not(.mine) .hole .card.back').count(),2);
  }
  const old=await resume(g),ctx=g.context();
  await ctx.setOffline(true);
  await g.close();
  await ctx.setOffline(false);
  g=await client(ctx);
  await g.goto(origin);
  await g.waitForSelector(cards);
  assert.ok((await resume(g)).token===old.token);
  if(local){
    step(game+' / take over on a new device, retire old session');
    const second=await client();
    await sign(second,origin,user,password,true);
    if(gd)await second.click('[data-do=resume-seat]');
    await second.waitForSelector(cards);
    assert.ok((await resume(second)).token===hostSeat.token);
    await h.waitForSelector(form+'username',{timeout:14000});
    assert.equal(await h.evaluate(async()=>(await fetch('/api/platform/resume')).status),401);
    await h.context().close();
    account.h=h=second;
  }
  step(game+' / leave explicitly and release both seats');
  if(!gd){
    await h.click('[data-cmd=fold]');
    await g.waitForSelector('[data-ui=leave]');
  }
  await quit(g,gd,true);
  await g.context().close();
  await quit(h,gd,false);
  assert.ok(!(await resume(h)).active);
  console.log('PASS',game);
}
async function run(accountFactory=setup){
  if(!local&&!accountFactory.live)throw Error('Requires isolated test domain');
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,
    args:local?['--host-resolver-rules=MAP superuoji.test 127.0.0.1, MAP *.superuoji.test 127.0.0.1','--no-proxy-server']:[]});
  try{
    const account=await accountFactory({client,sign,lobby});
    if(local && process.argv[2]==='--abandoned')return await abandon(account);
    for(const game of ['gd','poker'])if(!process.argv[2]||process.argv[2]===game)await journey(game,account);
    assert.deepEqual(errors,[]);
    await account.h.evaluate(()=>window.GameHub.logout()).catch(()=>{});
    await account.h.waitForSelector(form+'username');
  }catch(e){
    // Keep credentials and invitations out of failure details.
    console.error('FAIL',phase,e.name,(e.stack||'').split('\n').filter(l=>l.includes('journey.cjs:')).slice(0,2).join(' '));
    if(local){
      for(const ctx of browser.contexts())for(const p of ctx.pages()){
        const summary=await p.evaluate(()=>document.body.innerText.slice(0,225)).catch(()=>'');
        console.log(new URL(p.url()).pathname,summary.replace(/[A-Za-z0-9_-]{16,}/g,'…'));
      }
    }
    process.exitCode=1;
  }finally{await browser.close()}
}
if(require.main===module)run();
module.exports=run;
