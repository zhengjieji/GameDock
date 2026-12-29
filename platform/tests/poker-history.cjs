'use strict';
// Run with stack.cjs --script poker-history.cjs against an isolated test domain.
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {chromium}=require('playwright');
const domain=process.env.QA_DOMAIN;
assert.match(domain,/^superuoji\.test:\d+$/);
const lobby='https://'+domain;
const poker='https://poker.'+domain;
const send=action=>'form[data-action='+action+'] button[type=submit]';
const errors=[];
let browser,step='launch';

async function client(){
  const context=await browser.newContext({ignoreHTTPSErrors:true,reducedMotion:'reduce',
    viewport:{width:1366,height:840}});
  const page=await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror',error=>errors.push(error.message));
  page.on('response',r=>{
    if(r.status()>=400&&new URL(r.url()).pathname!=='/favicon.ico')
      console.log('HTTP',r.status(),new URL(r.url()).pathname.split('/').slice(0,3).join('/'));
  });
  return page;
}

async function register(admin,username,name){
  await admin.click('[data-action=codes]');
  await admin.click('dialog [data-action=create]');
  const code=await admin.innerText('#codes code');
  await admin.click('dialog [data-action=close]');
  const p=await client();
  await p.goto(lobby+'/#register='+encodeURIComponent(code));
  await p.fill('#field-name',name);
  await p.fill('#field-username',username);
  await p.fill('#field-password',randomBytes(16).toString('hex'));
  await p.click(send('register'));
  await p.waitForSelector('a[href$="/history"]');
  return p;
}

async function leave(p){
  await p.click('[data-ui=leave]');
  await p.click('#confirm-action button[type=submit]');
  await p.waitForSelector('#entry');
  await p.click('#hub-home');
  await p.waitForURL(lobby+'/');
}

async function history(p,seat,room,amount){
  await p.click('a[href$="/history"]');
  await p.waitForURL(lobby+'/history');
  await p.selectOption('#history-game','poker');
  await p.selectOption('#history-mode','human');
  const card=p.locator('#history [data-record]').filter({hasText:room});
  for(let retry=0;retry<10&&!await card.count();retry++){
    await p.waitForTimeout(350);
    if(!await card.count())await p.locator('#history-mode').dispatchEvent('change');
  }
  await card.first().waitFor();
  assert.equal(await card.count(),1);
  assert.equal(await card.locator('.score strong').innerText(),amount);
  await card.click();
  assert.match(await p.innerText('dialog'),/青松/);
  assert.match(await p.innerText('dialog'),/白露/);
  const link=p.locator('dialog a[href*="#replay="]');
  const path=await link.getAttribute('href');
  assert.ok(path.startsWith(poker+'/#replay='));
  const response=p.waitForResponse(r=>new URL(r.url()).pathname.startsWith('/_hub/replay/'));
  await link.click();
  const loaded=await response;
  assert.equal(loaded.status(),200);
  const {replay}=await loaded.json();
  assert.equal(replay.me,seat);
  assert.equal(replay.hand_no,1);
  assert.ok(replay.replay.length>=2);
  for(const frame of [replay.hand,...replay.replay]){
    assert.equal(frame.seats[seat].cards.length,2);
    assert.deepEqual(frame.seats[1-seat].cards,[]);
  }
  await p.waitForSelector('#history[open] #seek');
  assert.match(await p.innerText('#history-title'),/第 1 手/);
  await p.click('#close-history');
  await p.waitForSelector('#history-mode');
  assert.equal(await p.inputValue('#history-game'),'poker');
  assert.equal(await p.inputValue('#history-mode'),'human');
  return path;
}

(async()=>{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,
    args:['--host-resolver-rules=MAP superuoji.test 127.0.0.1, MAP *.superuoji.test 127.0.0.1','--no-proxy-server']});
  try{
    step='sign in and issue two registration codes';
    const admin=await client();
    await admin.goto(lobby);
    await admin.fill('#field-username','owner');
    await admin.fill('#field-password',process.env.QA_OWNER);
    await admin.click(send('login'));
    const host=await register(admin,'host_poker','青松');
    const other=await register(admin,'friend_poker','白露');
    step='create table';
    await host.goto(poker);
    await host.click('[data-mode=host]');
    await host.selectOption('#capacity','2');
    await host.selectOption('#bots','0');
    await host.click('[aria-controls=blind-presets]');
    await host.click('[data-blinds="1/2"]');
    await host.click('#enter');
    await host.click('[data-ui=invite]');
    const invite=await host.inputValue('#invite-url');
    const room=await host.inputValue('#dialog-content label:first-of-type input');
    assert.match(room,/^[A-Z0-9]{6}$/);
    await host.click('#dismiss');
    step='join via signed invitation';
    await other.goto(invite);
    await other.click('[data-action=enter]');
    await other.waitForSelector('#code');
    assert.equal(await other.inputValue('#code'),room);
    await other.click('#enter');
    await other.waitForSelector('.roster-item');
    step='deal, fold and settle';
    await host.click('[data-cmd=start]');
    await host.click('[data-cmd=fold]');
    await host.waitForSelector('.next-hand [data-ui=leave]');
    await other.waitForSelector('.next-hand [data-ui=leave]');
    step='leave both seats and return to lobby';
    await leave(other);
    await leave(host);
    step='host personal history and replay';
    const link=await history(host,0,room,'-1');
    step='opponent private history and replay';
    assert.equal(await history(other,1,room,'+1'),link);
    step='deny replay to non-participating administrator';
    const forbidden=admin.waitForResponse(r=>new URL(r.url()).pathname.startsWith('/_hub/replay/'));
    await admin.goto(link);
    const denied=await forbidden;
    assert.ok([403,404].includes(denied.status()));
    await admin.waitForSelector('#history[open] [role=alert]');
    const redacted=await admin.evaluate(async path=>{
      const reply=await fetch(path,{cache:'no-store',headers:{'X-Page-Session':window.GameHub.revision}});
      const body=await reply.json();
      return [403,404].includes(reply.status)&&!body.replay&&!body.hand&&!body.replays;
    },new URL(denied.url()).pathname);
    assert.equal(redacted,true);
    assert.equal(await admin.locator('#seek').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS TLS, two registrations, game invite, settlement, history, private replays and outsider denial');
  }catch(error){
    console.error('FAIL',step,error.name,error.message.split('\n').slice(0,4).join(' '));
    process.exitCode=1;
  }finally{await browser.close();}
})();
