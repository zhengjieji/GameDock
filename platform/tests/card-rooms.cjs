'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const {once}=require('node:events');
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
// Exercise every hand size in the live table's coordinate system without
// depending on the deal, the sequence of plays, or a particular screen size.
function checkHand(){
  const hand=document.querySelector('.hand').cloneNode(false);
  // Keep the probe hit-testable to detect a neighbour covering a button.
  hand.style.opacity='0';
  document.querySelector('#table').append(hand);
  try{
    const cards=Array.from({length:ddz?20:13},(_,i)=>(ddz?53:44)-i);
    const area=hand.getBoundingClientRect();
    let first,step,lastOffset;
    for(let n=cards.length;n>0;n--){
      hand.innerHTML=pile(cards.slice(-n),'own',true);
      const faces=[...hand.querySelectorAll('.card')];
      const boxes=faces.map(el=>el.getBoundingClientRect());
      first??=boxes[0];
      if(n===cards.length)step=boxes[1].left-first.left;
      const left=boxes[0].left,right=boxes.at(-1).right;
      const fail=why=>{throw Error(game+' '+innerWidth+'px, '+n+' cards: '+why);};
      if(left<area.left-1||right>area.right+1||Math.abs(left+right-area.left-area.right)>1)fail('off center');
      boxes.forEach((b,i)=>{
        if(Math.abs(b.left-left-i*step)>1)fail('spacing changed');
        if(ddz?Math.abs(step/b.width-.61)>.04:step<b.width)fail('incorrect overlap');
        if(b.width!==first.width||b.height!==first.height||b.top!==first.top)fail('card resized or shifted');
        const el=faces[i];
        if(!el.matches('.joker')&&(el.querySelectorAll('.suit').length!==1||
          /[♠♥♣♦]/.test(el.textContent)))fail('missing or duplicate suit');
        if(ddz){
          const edge=boxes[i+1]?.left??b.right;
          if(i===boxes.length-1){
            const offset=el.querySelector('b').getBoundingClientRect().left-b.left;
            lastOffset??=offset;
            if(Math.abs(offset-lastOffset)>.5)fail('rank moved on last card');
          }
          if(el.matches('.joker')&&el.querySelector('b svg')?.getAttribute('aria-label')!==el.getAttribute('aria-label'))
            fail('missing joker rank');
          for(const part of [el.querySelector('b'),...el.querySelectorAll('svg')]){
            const r=part.getBoundingClientRect();
            if(!r.width||!r.height||r.left<b.left-.5||r.right>edge+.5||r.top<b.top-.5||r.bottom>b.bottom+.5)
              fail('clipped rank or symbol on '+el.getAttribute('aria-label'));
            if(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('.card')!==el)
              fail('wrong card receives the tap');
          }
        }
      });
    }
  }finally{hand.remove();}
}
function checkSettlement(){
  const v=structuredClone(state);
  // Guarantee both caption styles, even if no one declared a special hand.
  const regular=v.round.layouts[0];
  regular.special=null;
  regular.labels=regular.rows.map(row=>strength(row).name);
  v.round.layouts[1]={rows:[[45,47,1],[33,35,27,25,0],[43,40,17,16,14]],special:'六对半'};
  const temp=document.createElement('div');
  temp.innerHTML=finished(v);
  const probe=temp.querySelector('.results');
  probe.style.visibility='hidden';
  document.querySelector('#table').append(probe);
  try{
    if(probe.querySelectorAll('.result-line:first-child .hand-label').length!==3||
      probe.querySelector('.result-line:nth-child(2) .hand-label.special')?.textContent!=='六对半')
      throw Error('Missing settlement labels');
    let captionOffset;
    for(const line of document.querySelectorAll('.results .result-line')){
      const groups=[...line.querySelectorAll('.mini')].map(el=>el.getBoundingClientRect());
      if(groups.length!==3||groups.some(g=>Math.abs(g.top-groups[0].top)>.5||Math.abs(g.bottom-groups[0].bottom)>.5))
        throw Error('Misaligned settlement at '+innerWidth+'px: '+line.textContent);
      for(const [i,label] of [...line.querySelectorAll('.hand-label')].entries()){
        const box=label.getBoundingClientRect();
        const group=groups[label.matches('.special')?1:i];
        const offset=box.top-group.bottom;
        captionOffset??=offset;
        if(offset<0||Math.abs(offset-captionOffset)>.5||Math.abs(box.left+box.right-group.left-group.right)>1)
          throw Error('Misaligned caption: '+label.textContent);
      }
    }
  }finally{probe.remove();}
}
function checkPlayMotion(){
  const move=document.createElement('div');
  move.className='move south';
  move.style.visibility='hidden';
  move.innerHTML=describe({cards:[32,33,34,35],kind:'炸弹'});
  document.querySelector('.trick').append(move);
  try{
    const gap=()=>move.querySelector('small').getBoundingClientRect().top-
      move.querySelector('.played').getBoundingClientRect().bottom;
    const start=gap();
    for(const animation of move.getAnimations({subtree:true}))animation.finish();
    if(start<=0||Math.abs(start-gap())>.1)throw Error('The play and its caption moved apart');
  }finally{move.remove();}
}
async function measure(p,game){
  const views=[[844,390],[1366,768]];
  if(['sss-hand','ddz-deal','sss-four-result'].includes(game))views.unshift([667,375],[1920,1080]);
  for(const [width,height] of views){
    await p.setViewportSize({width,height});
    if(game==='sss-hand'||game==='ddz-deal')await p.evaluate(checkHand);
    if(game==='ddz-deal')await p.evaluate(checkPlayMotion);
    if(game==='sss-four-result')await p.evaluate(checkSettlement);
    const ok=await p.evaluate(()=>{
      const fit=el=>{
        const b=el.getBoundingClientRect();
        if(ddz&&el.matches('.card')&&Math.abs(b.height/b.width-1.37)>.015)return false;
        return b.left>=-1 && b.top>=-1 && b.right<=innerWidth+1 && b.bottom<=innerHeight+1;
      };
      const hand=document.querySelector('.hand');
      const commands=document.querySelector('.commands');
      return [...document.querySelectorAll('#table button,.seat,.card,.lane,.foul')].every(fit) &&
        [...document.querySelectorAll('.alternatives span')].every(el=>el.scrollWidth<=el.clientWidth+1) &&
        (!commands || !hand || commands.getBoundingClientRect().bottom<=hand.getBoundingClientRect().top);
    });
    await shot(p,game+'-'+width);
    assert.ok(ok,game+' fits '+width);
  }
}
const act=key=>'[data-do="'+key+'"]';
async function restartDuringPlay(p,code){
  const cycle=async op=>{
    const reply=once(process,'message');
    process.send(op);
    assert.equal((await reply)[0],'ok');
  };
  const cards=()=>p.locator('[data-card]').evaluateAll(els=>els.map(el=>el.dataset.card));
  const before=await api(p,'/api/state',{code}),visible=await cards();
  await cycle('stop');
  await p.waitForSelector('body.offline');
  await cycle('restart');
  await p.waitForSelector('body:not(.offline)');
  const after=await api(p,'/api/state',{code});
  for(const k of ['id','code','me','round','totals','step','number'])assert.deepEqual(after[k],before[k],k);
  assert.ok(after.remaining<=before.remaining+2000,'countdown was reset');
  assert.deepEqual(await cards(),visible);
  await p.reload();await p.waitForSelector('.hand');
  assert.deepEqual(await cards(),visible);
  console.log('Recovered after gateway restart, timer change in ms',after.remaining-before.remaining);
}
async function closeTable(p){
  await p.click(act('leave'));await p.click(act('quit'));await p.waitForSelector('#setup');
}
async function testThirteen(p){
  await p.click('a.game.sss');
  await p.click(act('create'));
  await p.selectOption('[name=capacity]','2');
  await p.uncheck('[name=special]');await p.uncheck('[name=shooting]');
  await p.click(act('join'));await p.fill('[name=code]','QXGZFD');
  await p.click(act('solo'));await p.click(act('join'));
  await p.reload();await p.waitForSelector('[name=code]');
  assert.equal(await p.inputValue('[name=code]'),'QXGZFD');
  await p.click(act('create'));
  assert.equal(await p.inputValue('[name=capacity]'),'2');
  assert.equal(await p.isChecked('[name=special]'),false);
  assert.equal(await p.isChecked('[name=shooting]'),false);
  // Lose the response after the server has committed. A retry must find
  // this seat without opening an extra table or clearing the settings.
  await p.evaluate(()=>{
    const send=window.fetch;
    window.fetch=async(...args)=>{
      const reply=await send(...args);
      if(args[0]==='/api/create'&&reply.ok){
        window.fetch=send;
        window.lostRoom=(await reply.json()).code;
        throw new TypeError('Connection lost');
      }
      return reply;
    };
  });
  await p.click('#setup button[type=submit]');
  await p.waitForSelector(act('start'));
  const {code,id}=await api(p,'/api/platform/resume');
  assert.equal(await p.evaluate(()=>window.lostRoom),code);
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
  const anchors=()=>p.evaluate(()=>[...document.querySelectorAll('.slots,.commands button,#clock')].map(el=>{
    const {x,y,width,height}=el.getBoundingClientRect();return [x,y,width,height];
  }));
  const empty=await anchors();
  assert.deepEqual(await p.evaluate(()=>{
    const value=cards=>strength(cards).value;
    return [
      value([48,1,6,11,12])<value([1,6,11,12,17]),
      value([48,49,50])>value([44,45,46,40,36]),
      value([48,49,44])<value([48,49,44,40,36]),
      value([48,45,40,37,8])>value([49,44,41,36,4]),
      strength([48,0,4]).name,strength([48,0,4,8,12]).name
    ];
  }),[true,true,true,true,'高牌','同花顺']);
  await p.locator('.hand .card').first().click();
  await p.click('.lane[data-row="0"] .slots');
  assert.equal(await p.locator('.lane .card').count(),1);
  await p.click(act('undo'));assert.equal(await p.locator('.hand .card').count(),13);
  await p.locator('.hand .card').first().dragTo(p.locator('.lane[data-row="0"] .slots'));
  await restartDuringPlay(p,code);
  await p.waitForSelector('.lane[data-row="0"] .card');
  assert.equal(await p.locator('.hand .card').count(),12);
  await p.click(act('reset'));
  await p.click(act('arrange'));await measure(p,'sss-arranged');
  assert.deepEqual(await anchors(),empty,'arranging must not move slots, controls or timer');
  const choices=first.round.choices;
  const layout=()=>p.locator('.lane').evaluateAll(els=>els.map(el=>[...el.querySelectorAll('[data-card]')].map(c=>Number(c.dataset.card))));
  assert.deepEqual(await layout(),choices[0]);
  for(let i=choices.length-1;i>=0&&choices.length>1;i--){
    await p.tap(act('choice-'+i));
    assert.deepEqual(await layout(),choices[i]);
    assert.equal(await p.isEnabled(act('submit')),true);
    assert.equal(await p.getAttribute(act('choice-'+i),'aria-pressed'),'true');
  }
  if(choices.length>1){
    await p.click(act('arrange'));assert.deepEqual(await layout(),choices[1]);
    await p.click(act('undo'));assert.deepEqual(await layout(),choices[0]);
  }
  // Swap the middle and back rows using only the table controls.
  const [,middle,back]=choices[0];
  for(let i=0;i<5;i++){
    await p.click('[data-card="'+middle[i]+'"]');
    await p.click('[data-card="'+back[i]+'"]');
    await p.click(act('swap'));
  }
  const unequal=await p.evaluate(([a,b])=>strength(a).value!==strength(b).value,[middle,back]);
  if(unequal){
    assert.equal(await p.isEnabled(act('submit')),false);
    assert.match(await p.textContent('.foul'),/中墩大于尾墩/);
    await measure(p,'sss-invalid');
  }
  for(let i=0;i<5;i++)await p.click(act('undo'));
  assert.deepEqual(await layout(),choices[0]);
  assert.deepEqual(await anchors(),empty);
  const head=p.locator('.lane[data-row="0"] .card').first();
  const mid=p.locator('.lane[data-row="1"] .card').first();
  const before=await head.getAttribute('data-card');
  await head.click();await mid.click();await p.click(act('swap'));
  assert.ok(await p.locator('.lane[data-row="1"] [data-card="'+before+'"]').count());
  await p.click(act('undo'));assert.equal(await head.getAttribute('data-card'),before);
  const [submitted]=await Promise.all([
    p.waitForResponse(r=>r.url().endsWith('/api/play')),p.click(act('submit'))
  ]);
  assert.equal(submitted.status(),200);
  const view=await api(q,'/api/state',{code});
  assert.deepEqual(view.round.submitted,[true,false]);
  assert.equal(view.round.layouts,undefined);assert.equal(view.round.mine,null);
  await q.reload();await q.waitForSelector('.lanes');
  assert.deepEqual((await api(q,'/api/state',{code})).round.hand,other.round.hand);
  const version=await q.evaluate(()=>window.GameHub.release);
  assert.match(version,/^[0-9a-f]{20}$/);
  // Only change the advertised client version, leaving the real session
  // and the real service in place.
  const current=await api(q,'/_hub/me');
  assert.equal(current.release,version);
  await q.route('**/_hub/me',route=>route.fulfill({json:{...current,release:'next-release'}}));
  async function verifyVersion(){
    const checked=q.waitForResponse(async r=>r.url().endsWith('/_hub/me')&&(await r.json()).release==='next-release');
    await q.evaluate(()=>dispatchEvent(new Event('online')));
    await (await checked).finished();
    await q.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  }
  await verifyVersion();
  assert.equal(await q.locator('#dock-update').count(),0);
  await q.click(act('arrange'));await q.click(act('submit'));
  await p.waitForSelector('.results');await q.waitForSelector('.results');
  await q.locator('#dock-update').getByText('稍后').click();
  await verifyVersion();
  assert.equal(await q.locator('#dock-update').count(),0);
  await q.unroute('**/_hub/me');
  await p.click(act('details'));await p.waitForSelector('.breakdown');
  const net=()=>p.evaluate(()=>Number.parseInt(document.querySelector('.tally strong').textContent));
  const points=await net();
  await p.selectOption('.tally select','1');
  assert.equal((await net())+points,0);
  await p.click(act('dismiss'));
  await measure(p,'sss-results');
  const result=await api(p,'/api/state',{code});
  assert.equal(result.score.reduce((a,b)=>a+b),0);
  await p.waitForSelector('.lanes',{timeout:20000});
  assert.equal((await api(p,'/api/state',{code})).number,2);
  // Keep the page alive for a timer tick while the account page loads.
  await q.waitForSelector('.lanes');
  await q.evaluate(()=>addEventListener('pagehide',()=>{
    sessionStorage.setItem('table-cleared',String(document.querySelector('#table').hidden&&!document.querySelector('#clock')));
  },{once:true}));
  await q.route('**/account',async route=>{
    await new Promise(resolve=>setTimeout(resolve,350));
    await route.continue();
  });
  await q.click(act('leave'));await q.click(act('quit'));await q.waitForURL('**/account');
  assert.equal(await q.evaluate(()=>sessionStorage.getItem('table-cleared')),'true');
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
  await restartDuringPlay(p,code);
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
  await p.setViewportSize({width:844,height:390});
  const touch=await p.context().newCDPSession(p);
  try{
    for(const [type,index] of [['touchStart',3],['touchMove',2],['touchMove',0]]){
      const {x,y,width,height}=await p.locator('.hand .card').nth(index).boundingBox();
      await touch.send('Input.dispatchTouchEvent',{type,touchPoints:[{x:x+width/3,y:y+height/2}]});
    }
    await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    assert.equal(await chosen.count(),4);
  }finally{await touch.detach();}
  await p.keyboard.press('Escape');assert.equal(await chosen.count(),0);
  await p.setViewportSize({width:1366,height:768});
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
      if(game==='ddz'){
        const last=await p.locator('.frame .card').count();
        assert.ok(last>0);
        await p.keyboard.press('Home');
        assert.doesNotMatch(await p.innerText('.results'),/地主|农民|累计/);
        assert.deepEqual(await p.locator('.results .mini').evaluateAll(groups=>groups.map(el=>el.children.length)),[17,17,17]);
        await p.keyboard.press('ArrowRight');assert.ok(await p.isEnabled(act('prev')));
        await p.keyboard.press('End');assert.equal(await p.locator('.frame .card').count(),last);
      }
      await p.click(act('back'));await p.waitForURL(home+'/history');
    }
    assert.deepEqual(errors,[]);console.log('Account history and both replays passed');
  }catch(e){if(player)await shot(player,'cards-error');throw e;}
  finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
