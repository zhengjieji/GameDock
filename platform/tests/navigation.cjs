'use strict';
// Full platform and all four games via stack.cjs, with disposable credentials.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const fs=require('node:fs'), path=require('node:path');
const domain=process.env.QA_DOMAIN;
assert.match(domain,/^superuoji\.test:\d+$/);
const home='https://'+domain, poker='https://poker.'+domain, gd='https://gd.'+domain;
const screens=[[1366,768],[1134,720],[1024,740],[844,390],[760,520],[667,375],[568,320]];
const shots=process.env.HOST_SHOTS;
const errors=[],layout=new Map();
const bar='.dock-header', menu='#dock-menu', profile=bar+' [data-action=account]';
const form=action=>'form[data-action='+action+'] [type=submit]';
const password=randomBytes(18).toString('hex');
const next=randomBytes(18).toString('hex');
let browser,step='start';
const entryLayouts=new Map();
async function checkUpdate(p,label){
  const current=await p.evaluate(async()=> (await fetch('/_hub/me')).json());
  assert.match(current.release,/^[a-f0-9]{20}$/);
  assert.equal(current.release,await p.evaluate(()=>GameHub.release));
  assert.equal(await p.locator('#dock-update').count(),0);
  const version='next-'+label;
  await p.route('**/_hub/me',route=>route.fulfill({json:{...current,release:version}}));
  const verify=async()=>{
    const checked=p.waitForResponse(async r=>r.url().endsWith('/_hub/me')&&(await r.json()).release===version);
    await p.evaluate(()=>dispatchEvent(new Event('online')));
    await (await checked).finished();
    await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  };
  await verify();
  if(['practice','lab','tools'].includes(label)){
    assert.equal(await p.locator('#dock-update').count(),0);
  }else{
    await p.waitForSelector('#dock-update');
    await p.evaluate(()=>dispatchEvent(new Event('offline')));
    assert.equal(await p.locator('#dock-update').count(),0);
    await verify();
    await p.locator('#dock-update').getByText('稍后').click();
    await verify();
    assert.equal(await p.locator('#dock-update').count(),0);
    await open(p,'update');
    await p.locator('#dock-update').getByText('更新并继续').waitFor();
  }
  await p.unroute('**/_hub/me');
  if(label==='sss'){
    await Promise.all([p.waitForEvent('load'),p.locator('#dock-update').getByText('更新并继续').click()]);
    await p.waitForSelector('#setup');assert.equal(await p.locator('#dock-update').count(),0);
  }
}
async function compareEntry(p,label,key){
  const [attr,portal,tabs,launch]=label==='gd'?['entry','.portal','.entry-modes','.portal .launch']:
    label==='poker'?['mode','.setup-portal','#setup .tabs','#entry .primary']:
    ['do','.portal','.tabs','#setup button[type=submit]'];
  for(const mode of ['join',label==='poker'?'host':'create','solo']){
    await p.click('[data-'+attr+'='+mode+']');
    const geometry=await p.evaluate(([panelSelector,tabsSelector,ctaSelector])=>{
      const rect=selector=>document.querySelector(selector).getBoundingClientRect();
      const panel=rect(panelSelector);
      const tabs=rect(tabsSelector);
      const cta=rect(ctaSelector);
      return [panel.x,panel.y,panel.width,panel.height,tabs.x,tabs.y,tabs.width,tabs.height,cta.y,cta.right,cta.height];
    },[portal,tabs,launch]);
    if (!entryLayouts.has(key)) entryLayouts.set(key, geometry);
    const expected=entryLayouts.get(key);
    if (geometry.some((v,i)=>Math.abs(v-expected[i])>1) || geometry[8]+geometry[10]>p.viewportSize().height)
      errors.push({label,mode,key,geometry,expected});
  }
}
async function page(ctx){
  const p=await ctx.newPage();
  p.setDefaultTimeout(10000);
  p.on('pageerror',e=>errors.push([e.name,e.stack?.split('\n')[1]?.split(/[?#]/)[0]]));
  return p;
}
async function open(p,action){
  await p.click(profile);
  await p.click(menu+' [data-destination='+action+']');
}
async function login(p,name,pass){
  await p.fill('#field-username',name);
  await p.fill('#field-password',pass);
  await p.click(form('login'));
}
async function roomsTab(p){
  assert.equal(await p.locator('#active,#join-room,#public-rooms').count(),0);
  assert.deepEqual(await p.locator('#navigation a').allTextContents(),['游戏','房间','战绩','管理']);
  assert.equal(await p.innerText('#navigation [aria-current=page]'),'游戏');
  await p.setViewportSize({width:390,height:844});
  if(await p.isVisible('.dock-switch'))await p.click('.dock-switch');
  await p.click('#navigation a[href$="/rooms"]');
  await p.waitForURL(home+'/rooms');
  await p.waitForSelector('#refresh-rooms:enabled');
  assert.equal(await p.locator('.games').count(),0);
  assert.equal(await p.locator('#navigation [aria-current=page]').textContent(),'房间');
  assert.ok(await p.isVisible('#join-room'));
  await p.reload();
  await p.waitForSelector('#refresh-rooms:enabled');
  assert.equal(new URL(p.url()).pathname,'/rooms');
  await measure(p,'rooms');
  await p.click('#navigation a[href$="/"]');
  await p.waitForSelector('.games a.game.gd');
  assert.equal(new URL(p.url()).pathname,'/');
}
async function measure(p,label){
  await p.waitForSelector('#hub-home');
  const problems=[];
  for(const [width,height] of screens) {
    await p.setViewportSize({width,height});
    await p.evaluate(()=>document.fonts.ready);
    const metrics=await p.evaluate(()=>{
      const rect=e=>e.getBoundingClientRect();
      const locate=selector=>rect(document.querySelector(selector));
      const header=locate('header.dock-header'), avatar=locate('.dock-avatar');
      const logo=locate('#hub-home svg');
      const nav=locate('#navigation');
      const conflicts=[];
      const buttons=Array.from(document.querySelectorAll('.dock-header a,.dock-header button')).filter(e=>rect(e).width);
      for(const [index,button] of buttons.entries()){
        const a=rect(button);
        if(a.left<0 || a.right>innerWidth+.1 || a.bottom>header.bottom+.1 || a.top<header.top-.1)conflicts.push(['out of bounds',button.id]);
        for(const other of buttons.slice(index+1)){
          const b=rect(other);
          if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>0.5 && Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>0.5)conflicts.push(['overlap',button.id,other.id]);
        }
      }
      return {geometry:[header.y,header.height,logo.x,logo.y,logo.width,avatar.x,avatar.y,avatar.width],
        center:nav.width?nav.x+nav.width/2:innerWidth/2,conflicts,duplicates:['hub-home','navigation','actions','dock-menu'].filter(id=>document.querySelectorAll('#'+id).length>1)};
    });
    const key=width+'x'+height;
    if(['gd','poker','sss','ddz'].includes(label)) await compareEntry(p,label,key);
    if (!layout.has(key)) layout.set(key,metrics.geometry);
    const expected=layout.get(key);
    if(metrics.geometry.some((v,i)=>Math.abs(v-expected[i])>1) || metrics.conflicts.length || metrics.duplicates.length ||
       metrics.geometry[1]!==((width<=760||height<=540)?52:64) || Math.abs(metrics.center-width/2)>1)
      problems.push({label,width,expected,...metrics});
    if(shots && [1366,844,568].includes(width)){
      fs.mkdirSync(shots,{recursive:true});
      await p.screenshot({path:path.join(shots,label+'-'+width+'.png')});
    }
  }
  errors.push(...problems);
  await p.setViewportSize({width:1366,height:768});
}
(async()=>{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN,
    args:['--host-resolver-rules=MAP superuoji.test 127.0.0.1, MAP *.superuoji.test 127.0.0.1','--no-proxy-server']});
  try {
    const ctx=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1366,height:768},reducedMotion:'reduce'});
    const p=await page(ctx);
    step='sign in and measure lobby';
    await p.goto(home);
    await login(p,'owner',process.env.QA_OWNER);
    await p.waitForSelector('a.game.gd');
    await measure(p,'lobby');
    await open(p,'account');
    await p.click('[data-action=edit-name]');
    await p.fill('#field-name','春江潮水连海平明月升');
    await p.click(form('profile'));
    await p.waitForSelector('.notice:not(:empty)');
    layout.clear();
    await p.click('#return-link');
    await p.waitForSelector('a.game.gd');
    await measure(p,'lobby');
    step='navigate to rooms in portrait, reload and verify header alignment';
    await roomsTab(p);
    await p.click(profile);
    await p.keyboard.press('Escape');
    assert.equal(await p.isVisible(menu),false);
    for(const [label,url] of [['history',home+'/history'],['admin',home+'/admin'],['account',home+'/account'],
        ['gd',gd],['ddz','https://ddz.'+domain],['sss','https://sss.'+domain],
        ['poker',poker],['practice',poker+'/practice'],['lab',poker+'/lab'],['tools',poker+'/tools']]){
      step='check shared navigation on '+label;
      await p.goto(url);
      await p.waitForSelector(profile);
      assert.equal(new URL(p.url()).pathname,new URL(url).pathname);
      await measure(p,label);
      if(!url.startsWith(home))await checkUpdate(p,label);
    }
    step='return to exact game screen';
    await open(p,'account');
    await p.waitForSelector('[data-action=edit-name]');
    await p.click('#return-link');
    await p.waitForURL(poker+'/tools');
    await p.click('#hub-home');
    await p.waitForSelector('a.game.poker');
    step='use a registration invite while signed in';
    await p.click('[data-action=codes]');
    await p.click('[data-action=create]');
    const code=await p.innerText('#codes code');
    const link=home+'/#register='+code;
    await p.goto(link);
    await p.click('[data-action=keep]');
    await p.waitForSelector('a.game.gd');
    await p.goto(link);
    await p.click('[data-action=logout]');
    await p.waitForSelector(form('register'));
    assert.equal(await p.inputValue('#field-code'),code);
    await p.fill('#field-username','newUser');
    await p.fill('#field-name','竹影');
    await p.click('.tabs [data-action=login]');
    await p.click('.tabs [data-action=register]');
    assert.equal(await p.inputValue('#field-username'),'newUser');
    assert.equal(await p.inputValue('#field-code'),code);
    await p.fill('#field-password',password);
    await p.click(form('register'));
    await p.waitForSelector('a.game.gd');
    step='rename, synchronize two game tabs and preserve the login name';
    const a=await page(ctx), b=await page(ctx);
    await a.goto(gd);
    await b.goto(poker);
    for(const tab of [a,b])await tab.waitForSelector(profile);
    await open(p,'account');
    await p.click('[data-action=edit-name]');
    await p.fill('#field-name','新昵称');
    await p.click(form('profile'));
    await p.waitForSelector('.notice:not(:empty)');
    for(const tab of [a,b]) {
      await tab.bringToFront();
      await tab.waitForFunction(()=>window.GameHub.name==='新昵称' && document.querySelector('.user-name').textContent==='新昵称');
      assert.equal(await tab.locator('[data-destination=admin]').count(),0);
    }
    step='change password from hosted game menu';
    await open(b,'password');
    await b.fill('#field-current',password);
    await b.fill('#field-password',next);
    await b.fill('#field-confirm',next);
    await b.click(form('password'));
    await b.waitForSelector('.notice:not(:empty)');
    await b.click('#return-link');
    await b.waitForSelector('[data-mode=host]');
    await open(b,'logout');
    await b.waitForSelector(form('login'));
    assert.equal(new URL(b.url()).origin,home);
    step='old password is retired, new one works';
    await login(b,'newUser',password);
    await b.waitForSelector('form [role=alert]:not(:empty)');
    await login(b,'newUser',next);
    await b.waitForSelector('.games');
    assert.equal(await b.innerText('.user-name'),'新昵称');
    step='check header geometry';
    assert.deepEqual(errors,[]);
    console.log('PASS 12 views × 7 sizes, four game setups, rooms, invitation while signed in, return routes, profile sync, password rotation and sign-out');
  }finally{await browser.close();}
})().catch(e=>{
  console.error('FAIL',step,e.name,(e.stack||'').split('\n').filter(t=>t.includes('navigation.cjs:')).slice(0,2).join(' '));
  if(errors.length)console.error(JSON.stringify(errors.slice(0,10)));
  process.exitCode=1;
});
