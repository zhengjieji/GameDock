'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const domain=process.env.QA_DOMAIN;
assert.match(domain,/^superuoji\.test:\d+$/);
const home='https://'+domain;
const shots=process.env.HOST_SHOTS;
const errors=[];
let browser,player;
async function client(){
  const p=await browser.newPage({ignoreHTTPSErrors:true,hasTouch:true,viewport:{width:1366,height:768}});
  p.on('pageerror',e=>{console.log(String(e));errors.push(e.name);});
  p.setDefaultTimeout(12500);
  return p;
}
async function shot(p,name){
  if(!shots)return;
  fs.mkdirSync(shots,{recursive:true});
  await p.screenshot({path:path.join(shots,name+'.png')});
}
async function api(p,url,data,status=200){
  const res=await p.evaluate(async ({url,data})=>{
    const {revision}=await (await fetch('/_hub/me')).json();
    const raw=await fetch(url,{headers:{'X-Page-Session':revision,'Content-Type':'application/json'},...(data?{method:'POST',body:JSON.stringify(data)}:{})});
    return {status:raw.status,value:await raw.json()};
  },{url,data});
  assert.equal(res.status,status,url+' '+(res.value.error||''));
  return res.value;
}
async function measure(p,game){
  for(const [width,height] of [[844,390],[1366,768]]){
    await p.setViewportSize({width,height});
    const ok=await p.evaluate(()=>{
      const fit=el=>{
        const b=el.getBoundingClientRect();
        return b.left>=-1 && b.top>=-1 && b.right<=innerWidth+1 && b.bottom<=innerHeight+1;
      };
      const hand=document.querySelector('.hand');
      const commands=document.querySelector('.commands');
      return [...document.querySelectorAll('#table button,.seat,.card,.lane')].every(fit) &&
        (!commands || !hand || commands.getBoundingClientRect().bottom<=hand.getBoundingClientRect().top);
    });
    await shot(p,game+'-'+width);
    assert.ok(ok,game+' fits '+width);
  }
}
const act=key=>'[data-do="'+key+'"]';
async function closeTable(p){
  await p.click(act('leave'));await p.click(act('quit'));await p.waitForSelector('#setup');
}
async function testThirteen(p){
  await p.click('a.game.sss');
  await p.click(act('create'));
  await p.selectOption('[name=capacity]','2');
  await p.uncheck('[name=special]');await p.uncheck('[name=shooting]');
  await p.click('#setup button[type=submit]');
  await p.waitForSelector(act('start'));
  const {code,id}=await api(p,'/api/platform/resume');
  const {url}=await api(p,'/_hub/invite',{room:code});
  const q=await client();
  await q.goto(url);await q.click('form[data-action=guest] button[type=submit]');
  await q.waitForSelector('#setup input[name=code]');
  assert.equal(await q.inputValue('input[name=code]'),code);
  await q.click('#setup button[type=submit]');
  await q.waitForSelector('.list');
  await api(q,'/api/start',{id,code},403);
  await p.click(act('start'));
  await q.waitForSelector('.lanes');
  await p.waitForSelector('.lanes');
  const first=await api(p,'/api/state',{code});
  const other=await api(q,'/api/state',{code});
  assert.equal(first.capacity,2);
  assert.deepEqual(first.rules,{special:false,shooting:false});
  assert.equal(new Set(first.round.hand.concat(other.round.hand)).size,26);
  assert.equal(other.round.layouts,undefined);
  await measure(p,'sss-hand');
  await p.locator('.hand .card').first().click();
  await p.click('.lane[data-row="0"] .slots');
  assert.equal(await p.locator('.lane .card').count(),1);
  await p.click(act('undo'));assert.equal(await p.locator('.hand .card').count(),13);
  await p.locator('.hand .card').first().dragTo(p.locator('.lane[data-row="0"] .slots'));
  await p.reload();
  await p.waitForSelector('.lane[data-row="0"] .card');
  assert.equal(await p.locator('.hand .card').count(),12);
  await p.click(act('reset'));
  await p.click(act('arrange'));await measure(p,'sss-arranged');
  const head=p.locator('.lane[data-row="0"] .card').first();
  const mid=p.locator('.lane[data-row="1"] .card').first();
  const before=await head.getAttribute('data-card');
  await head.click();await mid.click();await p.click(act('swap'));
  assert.ok(await p.locator('.lane[data-row="1"] [data-card="'+before+'"]').count());
  await p.click(act('undo'));assert.equal(await head.getAttribute('data-card'),before);
  await p.click(act('submit'));
  const view=await api(q,'/api/state',{code});
  assert.deepEqual(view.round.submitted,[true,false]);
  assert.equal(view.round.layouts,undefined);assert.equal(view.round.mine,null);
  await q.reload();await q.waitForSelector('.lanes');
  assert.deepEqual((await api(q,'/api/state',{code})).round.hand,other.round.hand);
  await q.click(act('arrange'));await q.click(act('submit'));
  await p.waitForSelector('.results');await q.waitForSelector('.results');
  await p.click(act('details'));await p.waitForSelector('.breakdown');await p.click(act('dismiss'));
  await measure(p,'sss-results');
  const result=await api(p,'/api/state',{code});
  assert.equal(result.score.reduce((a,b)=>a+b),0);
  await p.waitForSelector('.lanes',{timeout:20000});
  assert.equal((await api(p,'/api/state',{code})).number,2);
  await q.close();await closeTable(p);
  await p.goto(home);
}
async function fourSeatLayout(p){
  await p.click('a.game.sss');
  await p.click('#setup button[type=submit]');
  await p.waitForSelector('.lanes');
  await p.click(act('arrange'));
  await measure(p,'sss-four');
  await p.click(act('submit'));
  await p.waitForSelector('.results');
  assert.equal(await p.locator('.result-line').count(),4);
  await measure(p,'sss-four-result');
  await closeTable(p);
  await p.goto(home);
}
async function testLandlord(p){
  const registration=await api(p,'/_hub/codes',{});
  await p.click('a.game.ddz');
  await p.click(act('create'));
  await p.click('#setup button[type=submit]');
  await p.waitForSelector(act('start'));
  const {code,id}=await api(p,'/api/platform/resume');
  const member=await client(),guest=await client();
  await member.goto(home+'/#register='+registration.code);
  await member.fill('#field-name','小乔');
  await member.fill('#field-username','cards_member');
  await member.fill('#field-password',randomBytes(16).toString('hex'));
  await member.click('form[data-action=register] button[type=submit]');
  await member.waitForSelector('a.game.ddz');
  await member.click('#navigation a[href$="/rooms"]');
  await member.click('[data-join-room="'+code+'"]');
  await member.waitForSelector('input[name=code]');
  const [join]=await Promise.all([member.waitForResponse(r=>r.url().endsWith('/api/join')),member.click('#setup button[type=submit]')]);
  assert.equal(join.request().postDataJSON().listing,id);
  await member.waitForSelector('.list');
  const {url}=await api(p,'/_hub/invite',{room:code});
  await guest.goto(url);
  await guest.click('form[data-action=guest] button[type=submit]');
  await guest.click('#setup button[type=submit]');
  await guest.waitForSelector('.list');
  await p.click(act('start'));
  const players=[p,member,guest];
  await Promise.all(players.map(q=>q.waitForSelector('.hand')));
  const views=await Promise.all(players.map(q=>api(q,'/api/state',{code})));
  assert.equal(new Set(views.flatMap(v=>v.round.hand)).size,51);
  for(const v of views){
    assert.equal(v.round.hands,undefined);
    assert.equal(v.round.bottom,undefined);
    assert.equal(v.round.hand.length,17);
    assert.ok(v.players.every(player=>!player.bot));
  }
  await Promise.all([guest,member].map(q=>q.click(act('auto'))));
  await p.reload();await p.waitForSelector('.hand');
  await measure(p,'ddz-deal');
  await p.waitForSelector(act('bid-3')+':enabled, '+act('hint')+':enabled');
  if(await p.locator(act('bid-3')+':enabled').count())await p.click(act('bid-3'));
  await p.waitForSelector(act('hint')+':enabled');
  const chosen=p.locator('.hand [aria-pressed=true]');
  const c=p.locator('.hand .card').last();
  await c.tap();assert.equal(await chosen.count(),1);
  await c.tap();assert.equal(await chosen.count(),0);
  const first=await p.locator('.hand .card').first().boundingBox();
  const last=await p.locator('.hand .card').nth(3).boundingBox();
  await p.mouse.move(first.x+6,first.y+24);await p.mouse.down();
  await p.mouse.move(last.x+6,last.y+24,{steps:6});await p.mouse.up();
  assert.equal(await chosen.count(),4);
  await p.keyboard.press('Escape');assert.equal(await chosen.count(),0);
  const hint=await Promise.all([p.waitForResponse(r=>r.url().endsWith('/api/hint')),p.click(act('hint'))]);
  const move=await hint[0].json();
  if(move.pass){
    await p.waitForSelector(act('pass')+'.active');
    await p.click(act('pass'));
  }else{
    await p.waitForSelector('.hand [aria-pressed=true]');
    assert.equal(await chosen.count(),move.cards.length);
    await p.click(act('play'));
  }
  await p.waitForSelector(act('hint')+':disabled');
  await p.click(act('auto'));
  await p.waitForSelector('.played',{timeout:15000});
  await measure(p,'ddz-play');
  await p.waitForSelector('.results',{timeout:140000});
  const result=await api(p,'/api/state',{code});
  assert.equal(result.score.reduce((a,b)=>a+b),0);
  assert.equal(result.round.hands.flat().length+result.round.events.flatMap(e=>e.cards||[]).length,54);
  await p.click(act('prev'));await measure(p,'ddz-review');
  await Promise.all([member,guest].map(async q=>{
    await q.waitForSelector('.results');
    const view=await api(q,'/api/state',{code});
    assert.deepEqual(view.score,result.score);
    assert.deepEqual(view.round.events,result.round.events);
    await q.close();
  }));
  await p.click(act('next'));await closeTable(p);
}
(async()=>{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,
    args:['--host-resolver-rules=MAP superuoji.test 127.0.0.1, MAP *.superuoji.test 127.0.0.1','--no-proxy-server']});
  try{
    const p=player=await client();
    await p.goto(home);await p.fill('#field-username','owner');await p.fill('#field-password',process.env.QA_OWNER);
    await p.click('form[data-action=login] button[type=submit]');
    await p.waitForSelector('a.game.sss');await shot(p,'games-four');
    assert.equal(await p.locator('a.game').count(),4);
    console.log('Four games on the home screen');
    if(process.argv.includes('--landlord'))return await testLandlord(p);
    await testThirteen(p);console.log('Thirteen: guest, private hands, reload, manual and auto layout, settlement, next deal');
    await fourSeatLayout(p);
    await testLandlord(p);console.log('Landlord: full deal and replay');
    await p.goto(home+'/history');
    for(const game of ['sss','ddz']){
      let item;
      for(let n=0;n<15&&!item;n++){
        item=(await api(p,'/_hub/history?game='+game)).items.find(row=>row.replay_url);
        if(!item)await p.waitForTimeout(500);
      }
      assert.ok(item);await p.goto(item.replay_url);await p.waitForSelector('.results');
      await p.click(act('back'));await p.waitForURL(home+'/history');
    }
    assert.deepEqual(errors,[]);console.log('Account history and both replays passed');
  }catch(e){if(player)await shot(player,'cards-error');throw e;}
  finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
