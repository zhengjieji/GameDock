'use strict';

// Fully intercepted browser fixtures. No production account or network is used.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const web = path.resolve(__dirname, '../web');
const out = path.resolve(__dirname, '../../.build-tools/superuoji/auth-shots');
const sizes = [[1366,768], [390,844], [320,568], [844,390], [667,375], [568,320]];
const regular = {id:'foo',username:'test_01',name:'明月',guest:false,owner:false,legacy:false,game:'',room:''};
const owner = {...regular, id:'owner', username:'owner', name:'春江花月夜', owner:true,legacy:true};
const ticket = 'sample-ticket-only';
const code = {id:'example',code:'ABCDEFGH12345678',expires:Math.floor(Date.now()/1000)+3600};
const host = game => `https://${game ? game+'.' : ''}games.test`;
const join = game => `${host(game)}/invite#invite=${ticket}`;
const secret = 'not-a-real-password';
const problems = [];
const post = [];
const fixture = {user:null,revision:'',blocked:[],codes:[]};
let version = 0;
function switchSession(user) {
  fixture.user = user;
  fixture.revision = user ? 'session-' + (++version) : '';
  return {user,revision:fixture.revision};
}

async function mock(route) {
  const req = route.request();
  const url = new URL(req.url());
  const game = ['gd','poker'].find(k => url.origin === host(k)) || '';
  const pathname = url.pathname;
  const json = (obj, status = 200) => route.fulfill({status,json:obj});
  if (url.origin !== host(game) || req.url().includes(ticket)) {
    problems.push('Unexpected URL ' + pathname);
    return route.abort();
  }
  if (pathname === '/_hub/auth.css' || pathname === '/_hub/auth.js') {
    return route.fulfill({path:path.join(web,path.basename(pathname))});
  }
  if (pathname === '/favicon.ico') return route.fulfill({status:204});
  if (pathname.startsWith('/_hub/')) {
    const api = pathname.slice('/_hub/'.length);
    const sent = req.headers()['x-page-session'];
    if (api === 'me') {
      assert.equal(sent,undefined);
      return json({user:fixture.user,revision:fixture.revision,game,reason:fixture.reason});
    }
    assert.ok(sent,'Unbound request '+api);
    if (sent !== (fixture.revision || 'anonymous')) {
      fixture.blocked.push({api,sent});
      return json({error:'账号已切换',code:'replaced'},401);
    }
    if (req.method() === 'GET') {
      if (api === 'codes') {
        if (fixture.failCodes) return json({error:'稍后重试'},503);
        return json({codes:fixture.codes});
      }
    } else {
      assert.equal(req.method(), 'POST');
      assert.match(req.headers()['content-type'], /application\/json/);
      assert.equal(req.headers().origin, url.origin);
      const data = req.postDataJSON();
      post.push({api,data});
      switch (api) {
        case 'login':
          if (fixture.conflict && !data.replace) return json({code:'session_active',error:'已登录'},409);
          if (data.password !== secret) return json({error:'账号或密码不正确'},401);
          return json(switchSession(owner));
        case 'register':
          if (data.code !== code.code) return json({error:'邀请码已失效'},400);
          return json(switchSession({...regular, name:data.name, username:data.username}));
        case 'inspect':
          if (data.ticket !== ticket) return json({error:'invalid ' + data.ticket},410);
          return json({game,room:'ROOM42',buyin:game==='gd'?null:2400,name:'Guest 1',expires:code.expires});
        case 'guest':
          if (data.name==='Guest 1') return json({error:'昵称已被使用',code:'name_taken',name:'Guest 2'},409);
          return json(switchSession({...regular, game,room:'ROOM42',name:data.name,guest:true}));
        case 'profile':
          fixture.user = {...fixture.user,name:data.name};
          return json({user:fixture.user});
        case 'password':
          return json(switchSession({...fixture.user,legacy:false}));
        case 'logout':
          switchSession(null);
          return json({});
        case 'codes':
          fixture.codes.unshift(code);
          return json(code);
        case 'revoke':
          fixture.codes = fixture.codes.filter(item=>item.id!==data.id);
          return json({});
      }
    }
    problems.push('Unexpected API ' + api);
    return json({},404);
  }
  if (game && fixture.user && pathname === '/') return route.fulfill({contentType:'text/html',body:'<body>Mock game</body>'});
  let page = fs.readFileSync(path.join(web,'index.html'),'utf8');
  if (fixture.user?.guest && !game) {
    page = page.replaceAll('.superuoji.com/', '.games.test/');
  }
  return route.fulfill({
    contentType:'text/html; charset=utf-8', body:page,
    headers:{'Content-Security-Policy':"default-src 'self'; object-src 'none'; base-uri 'none'"}
  });
}

async function run() {
  fs.mkdirSync(out,{recursive:true});
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN || undefined, headless:true});
  try {
    const context = await browser.newContext({locale:'zh-CN',serviceWorkers:'block'});
    await context.route('**/*', mock);
    const page = await context.newPage();
    page.setDefaultTimeout(3500);
    page.on('pageerror', err => problems.push(err.message));
    page.on('console',msg => {
      if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) problems.push(msg.text());
    });
    const get = selector => page.locator(selector);
    const press = action => get(`button[data-action="${action}"]:visible`).first().click();
    const fill = (name,text) => get(`input[name="${name}"]:visible`).fill(text);
    const submit = () => get('button[type="submit"]:visible').last().click();
    const wait = selector => get(selector).first().waitFor({state:'visible'});
    const open = async (url,selector) => {
      await page.goto(url);
      await wait(selector);
      assert.ok(!page.url().includes('invite=') && !page.url().includes('register='));
      assert.deepEqual(await page.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
    };
    const check = async name => {
      for (const [width,height] of sizes) {
        await page.setViewportSize({width,height});
        const bounds = await page.evaluate(() => {
          const rect = el => el.getBoundingClientRect();
          const visible = el => rect(el).height && rect(el).width;
          const nodes = [...document.querySelectorAll('button,input,.label,header,.panel,.games a,dialog')].filter(visible);
          const clip = nodes.filter(el => rect(el).left < 0 || rect(el).right > innerWidth + .1 || el.scrollWidth > el.clientWidth + 1);
          const controls = [...document.querySelectorAll('button,input')].filter(visible);
          const collisions=[];
          for(const [idx,ctrl] of controls.entries()) {
            const a=rect(ctrl);
            for(const other of controls.slice(idx+1)) {
              if(ctrl.closest('dialog')!==other.closest('dialog') || ctrl.parentElement.classList.contains('secret') && other.parentElement===ctrl.parentElement) continue;
              const b=rect(other);
              if(Math.min(a.right,b.right) - Math.max(a.left,b.left) > .5 && Math.min(a.bottom,b.bottom) - Math.max(a.top,b.top) > .5) collisions.push([ctrl.outerHTML.slice(0,60),other.outerHTML.slice(0,60)]);
            }
          }
          const labels=[...document.querySelectorAll('.games a')].map(el=>rect(el));
          return {
            width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight,
            clip:clip.map(el=>el.outerHTML.slice(0,60)),collisions,
            aligned:!labels.length || labels[0].width===labels[1].width && Math.abs(labels[0].height-labels[1].height) < .1
          };
        });
        const label = `${name}-${width}x${height}`;
        await page.screenshot({path:path.join(out,label+'.png'),fullPage:true});
        if (bounds.width>width || bounds.clip.length || bounds.collisions.length || !bounds.aligned ||
            bounds.height>height+1) problems.push([label,bounds]);
      }
      await page.setViewportSize({width:1366,height:768});
    };

    await open(host('') + '/?reason=replaced','form');
    assert.match(await get('#content').textContent(), /其他设备/);
    await open(host('')+'/', 'form');
    await check('login');
    await fill('username','foo');
    await fill('password','wrong');
    await get('button.show').click();
    assert.equal(await get('[name=password]').getAttribute('type'),'text');
    await submit();
    await wait('[role=alert]');
    assert.match(await get('[role=alert]').textContent(), /账号或密码/);
    await fill('password',secret);
    fixture.conflict = true;
    page.once('dialog', d=>d.dismiss());
    await submit();
    await page.waitForFunction(()=>!document.querySelector('button[type=submit]').disabled);
    page.once('dialog', d=>d.accept());
    await submit();
    await wait('.games');
    assert.equal(post.at(-1).data.replace,true);
    fixture.conflict = false;
    await page.reload();
    await wait('.games');
    await check('lobby');
    assert.deepEqual(await get('.games a').evaluateAll(nodes=>nodes.map(el=>el.href)),['https://gd.superuoji.com/','https://poker.superuoji.com/']);
    fixture.failCodes = true;
    await press('codes');
    await wait('dialog [role=alert]');
    assert.equal(await get('button[data-action=create]').isDisabled(),true);
    fixture.failCodes = false;
    await get('dialog button[data-action=codes]').click();
    await press('create');
    await wait('.item');
    await check('codes');
    await press('copy');
    await wait('.copy-field,dialog [role=status]:not(:empty)');
    if (await get('.copy-field').count()) assert.equal(await get('.copy-field').inputValue(),'https://superuoji.com/#register='+code.code);
    await press('close');
    await press('codes');
    await wait('.item');
    assert.equal(await get('.item').count(),1);
    page.once('dialog', d=>d.accept());
    await press('revoke');
    await get('.item').waitFor({state:'hidden'});
    assert.deepEqual(post.at(-1).data,{id:code.id});
    assert.equal(fixture.codes.length,0);
    await press('close');
    await press('account');
    await wait('form[data-action=profile]');
    await check('account');
    await fill('name','秋水');
    await submit();
    await wait('[role=status]');
    assert.equal(fixture.user.name,'秋水');
    await press('password');
    await check('password');
    await fill('current','demo-old-password');
    await fill('password',secret);
    await submit();
    await get('dialog').waitFor({state:'hidden'});
    assert.equal(await get('[data-action=password]').textContent(),'修改密码');
    await press('logout');
    await wait('form[data-action=login]');
    assert.equal(fixture.user,null);
    await page.reload();
    await wait('form[data-action=login]');
    assert.equal(await get('.games').count(),0);
    await open(host('')+'/#register='+code.code, 'form[data-action=register]');
    await page.reload();
    await wait('form[data-action=register]');
    assert.equal(await get('[name=code]').inputValue(),code.code);
    await check('register');
    await fill('username','22');
    await fill('name','柠檬');
    await fill('password',secret);
    await submit();
    await wait('[role=alert]');
    await fill('username','myAccount');
    await submit();
    await wait('.games');
    assert.equal(await get('[data-action=codes]').count(),0);
    switchSession(null);
    fixture.reason = 'removed';
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await wait('form[data-action=login]');
    assert.match(await get('#content').textContent(),/移出房间/);
    fixture.reason = '';
    await open(host('gd')+'/invite#invite=bad-ticket', '.sheet h1');
    assert.match(await get('h1').textContent(), /失效/);
    assert.doesNotMatch(await get('body').textContent(), /bad-ticket/);
    await open(join('gd'),'form[data-action=guest]');
    await page.reload();
    await wait('form[data-action=guest]');
    await check('guest');
    assert.equal(await get('[name=name]').inputValue(),'Guest 1');
    await submit();
    await wait('[role=alert]');
    assert.equal(await get('[name=name]').inputValue(),'Guest 2');
    await submit();
    await page.waitForURL(host('gd')+'/#join=ROOM42');
    await open(host('')+'/','[data-action=return]');
    assert.equal(await get('.games').count(),0);
    await press('return');
    await page.waitForURL(host('gd')+'/#join=ROOM42');
    switchSession(null);
    await open(join('poker'),'form[data-action=guest]');
    await check('poker');
    await press('login');
    await fill('username','foo');
    await fill('password',secret);
    await submit();
    await page.waitForURL(host('poker')+'/#join=ROOM42&buyin=2400');
    await open(join('poker'),'[data-action=enter]');
    await press('enter');
    await page.waitForURL(host('poker')+'/#join=ROOM42&buyin=2400');
    switchSession(null);
    await open(host('gd')+'/','form');
    await fill('username','foo');
    await fill('password',secret);
    await submit();
    await get('body').getByText('Mock game').waitFor();
    assert.equal(page.url(),host('gd')+'/');
    assert.deepEqual(fixture.blocked,[]);

    // Simulate the shared cookie changing in a second tab before the first
    // tab's next visibility event. No rejected action should be replayed.
    const other = await context.newPage();
    other.setDefaultTimeout(3500);
    const otherLogin = async () => {
      await other.goto(host('')+'/');
      await other.locator('[name=username]').fill('owner');
      await other.locator('[name=password]').fill(secret);
      await other.locator('button[type=submit]').click();
      await other.locator('.games').waitFor();
    };
    switchSession(null);
    await open(host('')+'/','form[data-action=login]');
    await fill('username','someone');
    await fill('password',secret);
    await otherLogin();
    const active = fixture.revision;
    await submit();
    await wait('button[data-action=reload]');
    assert.equal(fixture.revision,active);
    assert.deepEqual(fixture.blocked.pop(),{api:'login',sent:'anonymous'});
    assert.equal(await get('[name=password]').count(),0);
    await press('reload');
    await wait('.games');
    assert.equal(await get('[data-action=account] span').textContent(),owner.name);

    await open(host('')+'/account','form[data-action=profile]');
    await fill('name','旧标签');
    switchSession(regular);
    await submit();
    await wait('button[data-action=reload]');
    assert.deepEqual(fixture.blocked.pop(),{api:'profile',sent:active});
    assert.equal(fixture.user.name,regular.name);
    await press('reload');
    await wait('form[data-action=profile]');
    assert.equal(await get('input[name=name]').inputValue(),regular.name);
    const before = fixture.revision;
    switchSession(owner);
    await press('logout');
    await wait('button[data-action=reload]');
    assert.deepEqual(fixture.blocked.pop(),{api:'logout',sent:before});
    assert.equal(fixture.user,owner);
    await other.close();

    switchSession(null);
    await open(host('')+'/#register='+code.code, 'form[data-action=register]');
    await fill('name','春风');
    await fill('username','another');
    await fill('password',secret);
    switchSession(owner);
    await submit();
    await wait('button[data-action=reload]');
    assert.deepEqual(fixture.blocked.pop(),{api:'register',sent:'anonymous'});
    assert.equal(fixture.user,owner);

    // A room invite can survive sign-out, but the next guest action must be
    // bound to the now anonymous page, not the signed-out account.
    await open(join('gd'),'button[data-action=enter]');
    await press('logout');
    await wait('form[data-action=guest]');
    assert.equal(fixture.user,null);
    await fill('name','青禾');
    await submit();
    await page.waitForURL(host('gd')+'/#join=ROOM42');
    assert.equal(fixture.user.name,'青禾');
    assert.equal(fixture.user.guest,true);
    switchSession(null);
    await open(join('gd'),'form[data-action=guest]');
    await fill('name','青禾');
    switchSession(owner);
    await submit();
    await wait('button[data-action=reload]');
    assert.deepEqual(fixture.blocked.pop(),{api:'guest',sent:'anonymous'});
    assert.equal(fixture.user,owner);
    await press('reload');
    await wait('button[data-action=enter]');
    switchSession(regular);
    await press('enter');
    await wait('button[data-action=reload]');
    assert.equal(page.url(),host('gd')+'/invite');

    await open(host('')+'/', '.games');
    switchSession(owner);
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await wait('button[data-action=reload]');
    assert.equal(await get('[data-action=account]').count(),0);
    assert.deepEqual(fixture.blocked,[]);
    assert.deepEqual(problems,[]);
    console.log('Auth UI passed, 8 views × 6 layouts. Screenshots in '+out);
  } finally {
    await browser.close();
  }
}
run().catch(err=>{console.error(err,problems);process.exitCode=1;});
