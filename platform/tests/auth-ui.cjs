'use strict';

// Fully intercepted browser fixtures. No production account or network is used.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const web = path.resolve(__dirname, '../web');
const out = process.env.GAMEDOCK_UI_SHOTS || path.join(require('node:os').tmpdir(),'gamedock-ui');
const sizes = [[1366,768], [390,844], [320,568], [844,390], [667,375], [568,320]];
const regular = {id:'foo',username:'test_01',name:'明月',guest:false,owner:false,legacy:false,game:'',room:''};
const owner = {...regular, id:'owner', username:'owner', name:'春江花月夜', owner:true,legacy:true};
const ticket = 'sample-ticket-only';
const code = {id:'example',code:'ABCDEFGH12345678',expires:Math.floor(Date.now()/1000)+3600};
const host = game => `https://${game ? game+'.' : ''}games.test:9443`;
const join = game => `${host(game)}/invite#invite=${ticket}`;
const secret = 'not-a-real-password';
const problems = [];
const post = [];
const games = [
  {id:'gd',name:'掼蛋',title:'GuanDanLab',art:'gd',url:host('gd')+'/',min:1,max:4,capabilities:['rooms','history','replay']},
  {id:'poker',name:'德州扑克',title:'PokerLab',art:'poker',url:host('poker')+'/',min:1,max:9,capabilities:['rooms','history','replay']}
];
const sampleRoom = {id:'r1',code:'ROOM42',game:'gd',phase:'playing',capacity:4,humans:3,bots:1,
  host:true,can_join:false,solo:false,url:host('gd')+'/#resume',
  players:[{name:'青禾',uid:'a',host:true,online:true},{name:'秋水',uid:'b',online:false},
    {name:'明月',uid:'c',online:true},{name:'Bot 1',bot:true}]};
const admin = {
  rooms:[sampleRoom], users:[{...owner,online:true},{...regular,online:true,last_seen:1770004000},
    {...regular,id:'other',username:'hidden',name:'小桥',online:false,disabled:true}],
  usage:{online:3,humans:3,rooms:1,bots:1,solves:0,cpu:8.5,free_memory:4.2,free_disk:16.5,pressure:false},
  limits:{humans:32,rooms:8,bots:16,solves:1,maintenance:false,pause_solves:false},
  audit:[{action:'disable',target:'小桥',at:1770004000,reason:'测试'}], unavailable:[]
};
const first = {id:'hand1',game:'gd',room:'ROOM42',ended:1770004000,mode:'mixed',win:true,rank:1,delta:2,
  players:[{name:'明月',me:true,rank:1,team:0,win:true,delta:2,actual_delta:0,ace_try:2},{name:'秋水',rank:2,team:1,win:false,delta:0},
    {name:'青禾',rank:3,team:0,win:true,delta:2,actual_delta:0,ace_try:2},{name:'Bot 1',bot:true,rank:4,team:1,win:false,delta:0}],
  replay_url:host('gd')+'/#replay=hand1'};
const second = {id:'hand2',game:'poker',room:'HAND23',ended:1770000000,mode:'human',win:false,delta:-250,bb:20,
  players:[{name:'明月',me:true,win:false,delta:-250},{name:'秋水',win:true,delta:250}]};
const summary = [{game:'gd',played:1,wins:1,first:1,upgrades:2},{game:'poker',played:1,wins:0,net:-250,bb:-12.5}];
const fixture = {user:null,revision:'',blocked:[],codes:[],rooms:[],history:[first,second]};
let version = 0;
function switchSession(user) {
  fixture.user = user;
  fixture.revision = user ? 'session-' + (++version) : '';
  return {user,revision:fixture.revision};
}

async function mock(route) {
  const req = route.request();
  const url = new URL(req.url());
  const game = games.map(item=>item.id).find(k => url.origin === host(k)) || '';
  const pathname = url.pathname;
  const json = (obj, status = 200) => route.fulfill({status,json:obj});
  if (url.origin !== host(game) || req.url().includes(ticket)) {
    problems.push('Unexpected URL ' + pathname);
    return route.abort();
  }
  if (pathname === '/_hub/client.js') {
    const script = fs.readFileSync(path.join(web,'client.js'),'utf8');
    const profile = {...fixture.user,revision:fixture.revision,game,homeUrl:host('')+'/',storagePrefixes:['demo.']};
    return route.fulfill({contentType:'application/javascript',body:script.replace('/*SESSION*/null',JSON.stringify(profile))});
  }
  if (/^\/_hub\/[a-z]+\.(css|js)$/.test(pathname)) {
    return route.fulfill({path:path.join(web,path.basename(pathname))});
  }
  if (pathname === '/favicon.ico') return route.fulfill({status:204});
  if (pathname.startsWith('/_hub/')) {
    const api = pathname.slice('/_hub/'.length);
    const sent = req.headers()['x-page-session'];
    if (api === 'me') {
      assert.equal(sent,undefined);
      return json({user:fixture.user,revision:fixture.revision,game,reason:fixture.reason,home:host('')+'/',games});
    }
    assert.ok(sent,'Unbound request '+api);
    if (sent !== (fixture.revision || 'anonymous')) {
      fixture.blocked.push({api,sent});
      return json({error:'账号已切换',code:'replaced'},401);
    }
    if (req.method() === 'GET') {
      if (api === 'catalog') return json({games,maintenance:fixture.maintenance,unavailable:fixture.unavailable});
      if (api === 'lobby') return json({games,rooms:fixture.rooms,publicRooms:fixture.publicRooms,maintenance:fixture.maintenance,unavailable:fixture.unavailable});
      if (api === 'admin') return json(admin);
      if (api === 'history') {
        const selected = url.searchParams.get('game');
        const mode = url.searchParams.get('mode');
        const offset = Number(url.searchParams.get('offset'));
        const rows=fixture.history.filter(row=>(!selected || row.game===selected) && (mode==='all'||mode===row.mode));
        return json({items:rows.slice(offset,offset+20),total:rows.length,
          summary:summary.filter(item=>rows.some(row=>row.game===item.game))});
      }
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
        case 'find': return json({matches:fixture.matches || []});
        case 'admin': return fixture.failAdmin ? json({error:'操作失败'},400) : json({ok:true});
        case 'login':
          if (fixture.conflict && !data.replace) return json({code:'session_active',error:'已登录'},409);
          if (data.password !== secret) return json({error:'账号或密码不正确'},401);
          return json(switchSession(owner));
        case 'register':
          if (data.code !== code.code) return json({error:'邀请码已失效'},400);
          return json(switchSession({...regular, name:data.name, username:data.username}));
        case 'inspect':
          if (data.ticket !== ticket) return json({error:'invalid ' + data.ticket},410);
          if (fixture.full && !fixture.user) return json({code:'room_unavailable'},410);
          return json({game,room:'ROOM42',buyin:game==='gd'?null:2400,name:'Guest 1',expires:code.expires,
            seated:!!fixture.user && !!fixture.full});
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
  if (game && fixture.user && pathname === '/') return route.fulfill({contentType:'text/html',
    body:'<head><script src="/_hub/client.js"></script></head><body>Mock game</body>'});
  const page = fs.readFileSync(path.join(web,'index.html'),'utf8');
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
      assert.deepEqual(await page.evaluate(()=>[
        Object.keys(localStorage),Object.keys(sessionStorage).filter(key=>key!=='hub.identity')
      ]),[[],[]]);
    };
    const geometry = new Map();
    let checked = 0;
    const check = async (name,scroll=false) => {
      checked++;
      for (const [width,height] of sizes) {
        await page.setViewportSize({width,height});
        const bounds = await page.evaluate(() => {
          const rect = el => el.getBoundingClientRect();
          const visible = el => rect(el).height && rect(el).width;
          const nodes = [...document.querySelectorAll('button,input,select,.game-copy,header,.panel,.games a,dialog,.line,#navigation a')].filter(visible);
          const clip = nodes.filter(el => rect(el).left < 0 || rect(el).right > innerWidth + .1 || el.scrollWidth > el.clientWidth + 1);
          const controls = [...document.querySelectorAll('button,input,select,#navigation a')].filter(visible);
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
        if (name==='account') {
          const spacing=await page.evaluate(()=>{
            const rect=selector=>document.querySelector(selector).getBoundingClientRect();
            const card=rect('.preferences'),title=rect('.account-heading'),avatar=rect('.personal .avatar');
            const lock=rect('.account-row .icon'),logout=rect('.account-row.danger .icon');
            const center=e=>e.x+e.width/2;
            return {
              gutter:card.left, top:card.top-title.bottom,
              inset:Math.min(avatar.left-card.left,avatar.top-card.top),
              row:rect('.account-row').height,
              delta:Math.max(Math.abs(center(avatar)-center(lock)), Math.abs(center(avatar)-center(logout)),
                Math.abs(rect('.personal h2').left-rect('.account-row span').left),
                Math.abs(card.left-title.left), Math.abs(card.right-title.right))
            };
          });
          if(spacing.gutter<16||spacing.top<12||spacing.inset<16||spacing.row<48||spacing.delta>1)
            problems.push({label,spacing});
        }
        if (name==='nickname'||name==='password') {
          const fits=await page.locator('dialog').evaluate(el=>el.scrollHeight<=el.clientHeight+1);
          if (!fits) problems.push({label,issue:'The save action needs scrolling'});
        }
        if (['login','register','guest','guest-login','poker','poker-login','member'].includes(name)) {
          const boxes=await page.evaluate(()=>['.panel','.cover','.sheet','.tabs','.sheet button.primary'].map(sel=>{
            const {x,y,width,height}=document.querySelector(sel).getBoundingClientRect();
            return [x,y,width,height].map(value=>Math.round(value));
          }));
          if(['login','guest','poker'].includes(name))geometry.set(width,boxes);
          else if (JSON.stringify(boxes)!==JSON.stringify(geometry.get(width)))problems.push({label,boxes,expected:geometry.get(width)});
        }
        await page.screenshot({path:path.join(out,label+'.png'),fullPage:true});
        if (bounds.width>width || bounds.clip.length || bounds.collisions.length || !bounds.aligned ||
            !scroll && bounds.height>height+1) problems.push([label,bounds]);
      }
      await page.setViewportSize({width:1366,height:768});
    };

    await open(host('') + '/?reason=replaced','form');
    assert.match(await get('#content').textContent(), /其他设备/);
    const invalidated=await get('.panel').boundingBox();
    await press('register');
    assert.deepEqual(await get('.panel').boundingBox(),invalidated);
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
    await submit();
    await wait('dialog [data-action=replace]');
    await check('takeover');
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>!document.querySelector('button[type=submit]').disabled);
    await submit();
    await press('replace');
    await wait('.games');
    assert.equal(post.at(-1).data.replace,true);
    fixture.conflict = false;
    await page.reload();
    await wait('.games');
    await check('lobby');
    assert.equal(await get('#public-rooms,#active,#join-room').count(),0);
    assert.deepEqual(await get('#navigation a').allTextContents(),['游戏','房间','战绩','管理']);
    assert.deepEqual(await get('.games a').evaluateAll(nodes=>nodes.map(el=>el.href)),games.map(game=>game.url));
    fixture.publicRooms = [
      {id:'table1',code:'SAME22',game:'gd',host:'秋水',humans:2,bots:0,capacity:4},
      {id:'table2',code:'SAME22',game:'poker',host:'春江花月夜',humans:3,bots:2,capacity:6,buy_in:2000}
    ];
    await get('#navigation a[href$="/rooms"]').click();
    await wait('.public-room');
    assert.equal(await get('.games').count(),0);
    assert.equal(await get('#navigation [aria-current=page]').innerText(),'房间');
    await check('room-browser',true);
    await get('#room-search').fill('same');
    assert.equal(await get('[data-join-room]').count(),2);
    await get('#room-search').fill('秋水');
    assert.equal(await get('[data-join-room]').count(),1);
    await get('#room-game').selectOption('poker');
    assert.equal(await get('[data-join-room]').count(),0);
    await get('#room-game').selectOption('');
    await get('#room-search').fill('');
    fixture.publicRooms = [];
    await get('#refresh-rooms').click();
    await get('.public-room').first().waitFor({state:'detached'});
    await get('#navigation a').first().click();
    await wait('.games');
    fixture.failCodes = true;
    await press('codes');
    await wait('dialog [role=alert]');
    assert.equal(await get('button[data-action=create]').isDisabled(),true);
    fixture.failCodes = false;
    await get('dialog button[data-action=codes]').click();
    await press('create');
    await wait('.item');
    await check('codes');
    await press('copy-code');
    await wait('.copy-field,dialog [role=status]:not(:empty)');
    if (await get('.copy-field').count()) assert.equal(await get('.copy-field').inputValue(),code.code);
    await press('copy');
    await wait('.copy-field,dialog [role=status]:not(:empty)');
    if (await get('.copy-field').count()) assert.equal(await get('.copy-field').inputValue(),host('')+'/#register='+code.code);
    await press('close');
    await press('codes');
    await wait('.item');
    assert.equal(await get('.item').count(),1);
    await press('revoke');
    await press('cancel-revoke');
    assert.equal(fixture.codes.length,1);
    await press('revoke');
    await press('confirm-revoke');
    await get('.item').waitFor({state:'hidden'});
    assert.deepEqual(post.at(-1).data,{id:code.id});
    assert.equal(fixture.codes.length,0);
    await press('close');
    await press('account');
    await get('#dock-menu [data-destination=account]').click();
    await wait('.preferences');
    await check('account');
    assert.equal(await get('.preferences input').count(),0);
    await press('edit-name');
    await check('nickname');
    assert.equal(await get('form[data-action=profile] [type=submit]').isDisabled(),true);
    await fill('name','不要保存');
    await page.keyboard.press('Escape');
    await get('dialog').waitFor({state:'hidden'});
    await press('edit-name');
    assert.equal(await get('input[name=name]').inputValue(),fixture.user.name);
    await fill('name','秋水');
    await submit();
    await wait('[role=status]');
    assert.equal(fixture.user.name,'秋水');
    await press('password');
    await check('password');
    await fill('current','demo-old-password');
    await fill('password',secret);
    await fill('confirm','not-the-same');
    await submit();
    await wait('dialog [role=alert]');
    assert.match(await get('dialog [role=alert]').textContent(), /不一致/);
    await fill('confirm',secret);
    await submit();
    await get('dialog').waitFor({state:'hidden'});
    await page.waitForSelector('dialog[open]',{state:'detached'});
    assert.equal(await get('button[data-action=password]').textContent(),'修改密码');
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
    assert.equal(await get('[data-action=guest][aria-pressed=true]').innerText(), '游客加入');
    assert.equal(await get('form[data-action=guest] [type=submit]').innerText(), '加入房间');
    assert.equal(await get('[name=name]').inputValue(),'Guest 1');
    await press('login');
    await check('guest-login');
    await press('guest');
    await submit();
    await wait('[role=alert]');
    assert.equal(await get('[name=name]').inputValue(),'Guest 2');
    await submit();
    await page.waitForURL(host('gd')+'/#join=ROOM42');
    await open(host('')+'/','[data-action=return]');
    assert.equal(await get('.games').count(),0);
    assert.equal(await get('#content [data-action=logout]').innerText(), '退出登录');
    await press('account');
    assert.equal(await get('.dock-id small').innerText(), '游客');
    assert.equal(await get('#dock-menu [data-destination=account]').innerText(), '房间信息');
    assert.equal(await get('#dock-menu [data-destination=logout]').innerText(), '退出登录');
    await press('account');
    await press('return');
    await page.waitForURL(host('gd')+'/#join=ROOM42');
    switchSession(null);
    await open(join('poker'),'form[data-action=guest]');
    await check('poker');
    await fill('name','青禾');
    await press('login');
    await check('poker-login');
    await fill('username','foo');
    await fill('password',secret);
    await press('guest');
    assert.equal(await get('[name=name]').inputValue(),'青禾');
    await press('login');
    assert.equal(await get('[name=username]').inputValue(),'foo');
    assert.equal(await get('[name=password]').inputValue(),'');
    await fill('username','foo');
    await fill('password',secret);
    await submit();
    await page.waitForURL(host('poker')+'/#join=ROOM42&buyin=2400');
    await open(join('poker'),'[data-action=enter]');
    await check('member');
    await press('guest');
    await fill('name','夜雨');
    await submit();
    await press('close');
    assert.equal(fixture.user,owner);
    await press('login');
    await press('enter');
    await page.waitForURL(host('poker')+'/#join=ROOM42&buyin=2400');
    await open(join('gd'),'[data-action=enter]');
    await press('guest');
    await fill('name','夜雨');
    await submit();
    await press('replace');
    await page.waitForURL(host('gd')+'/#join=ROOM42');
    assert.equal(fixture.user.guest,true);
    assert.equal(post.at(-1).data.switch_session,true);
    switchSession(null);
    fixture.full=true;
    await open(join('poker'),'form[data-action=login]');
    assert.match(await get('h1').textContent(),/暂时无法加入/);
    assert.equal(await get('form[data-action=guest]').count(),0);
    await fill('username','foo');
    await fill('password',secret);
    await submit();
    await page.waitForURL(host('poker')+'/#join=ROOM42&buyin=2400');
    assert.equal(post.at(-1).api,'inspect');
    await open(join('poker'),'button[data-action=enter]');
    assert.equal(await get('button[data-action=enter]').textContent(),'返回房间');
    assert.equal(await get('button[data-action=guest]').count(),0);
    fixture.full=false;
    switchSession(null);
    await press('enter');
    await wait('form[data-action=guest]');
    assert.equal(await get('button[data-action=login]').count(),1);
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
    assert.equal(await get('[data-action=account] .user-name').textContent(),owner.name);

    await open(host('')+'/account','.preferences');
    await press('edit-name');
    await fill('name','旧标签');
    switchSession(regular);
    await submit();
    await wait('button[data-action=reload]');
    assert.deepEqual(fixture.blocked.pop(),{api:'profile',sent:active});
    assert.equal(fixture.user.name,regular.name);
    await press('reload');
    await wait('.preferences');
    assert.equal(await get('.personal h2').textContent(),regular.name);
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
    switchSession(owner);
    fixture.rooms = [sampleRoom];
    await open(host('')+'/rooms', '#active a');
    assert.equal(await get('#active a').getAttribute('href'),sampleRoom.url);
    await check('continuation',true);
    await get('#join-room').click();
    await wait('#find-room');
    await check('join',true);
    await fill('code','a');
    await submit();
    await wait('#find-room [role=alert]');
    await fill('code','room42');
    await submit();
    await wait('#find-room [role=alert]');
    assert.deepEqual(post.at(-1),{api:'find',data:{code:'ROOM42'}});
    fixture.matches = games.map(game=>({game:game.id,url:game.url+'#join=ROOM42'}));
    await submit();
    await wait('#matches a');
    assert.equal(await get('#matches a').count(),2);
    await press('close');
    fixture.matches = fixture.matches.slice(0,1);
    await get('#join-room').click();
    await fill('code','room42');
    await submit();
    await page.waitForURL(host('gd')+'/#join=ROOM42');
    fixture.rooms = [];
    await page.evaluate(()=>window.GameHub.home());
    await wait('.games');
    assert.equal(page.url(),host('')+'/');
    games.push({id:'table',name:'新游戏',title:'NewGame',url:host('table')+'/',art:'unknown',min:2,max:6,capabilities:[]});
    fixture.unavailable = ['gd'];
    fixture.maintenance = true;
    await open(host('')+'/','a.table');
    await wait('a.gd[aria-disabled]');
    assert.equal(await get('a.gd').getAttribute('href'),null);
    assert.match(await get('.service-note').textContent(),/维护/);
    fixture.unavailable = [];
    fixture.maintenance = false;
    assert.equal(await get('a.table .art').count(),1);
    assert.equal(await get('a.table').getAttribute('href'),host('table')+'/');
    games.pop();
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await wait('a.game.gd[href]');
    assert.equal(await get('a.table, .service-note:visible').count(),0);
    await get('#navigation a[href$="history"]').click();
    await wait('[data-record]');
    await check('history',true);
    assert.equal(await get('[data-record]').count(),2);
    assert.match(await get('[data-record="0"]').textContent(),/第 2 次翻山 · 成功/);
    assert.match(await get('[data-record="1"]').textContent(),/-12\.5 BB/);
    await get('[data-record="0"]').click();
    await wait('dialog a');
    await check('detail',true);
    assert.equal(await get('dialog .line').count(),4);
    assert.equal(await get('dialog').getByText('我方',{exact:true}).count(),2);
    assert.equal(await get('dialog').getByText('对方',{exact:true}).count(),2);
    const [saved] = await Promise.all([page.waitForEvent('download'), get('#export-result').click()]);
    assert.equal(saved.suggestedFilename(),'GameDock-gd-hand1.json');
    let exported = '';
    for await (const chunk of await saved.createReadStream()) exported += chunk.toString('utf8');
    const {players,replay_url,...ownResult} = first;
    assert.deepEqual(JSON.parse(exported), {...ownResult,actual_delta:0,ace_try:2});
    assert.equal(await get('dialog a').getAttribute('href'),first.replay_url);
    await press('close');
    await get('[data-record="1"]').click();
    assert.equal(await get('dialog a').count(),0);
    await press('close');
    await get('#history-mode').selectOption('solo');
    await wait('#history .empty');
    await get('#history-game').selectOption('poker');
    await get('#history-mode').selectOption('human');
    await wait('[data-record]');
    assert.equal(await get('[data-record]').count(),1);
    fixture.history = Array.from({length:21},(_,id)=>({...first,id}));
    await page.reload();
    await wait('.pager');
    await get('[aria-label=下一页]').click();
    await wait('.pager button:last-child:disabled');
    assert.equal(await get('[data-record]').count(),1);
    await get('[aria-label=上一页]').click();
    await wait('.pager button:first-child:disabled');
    assert.equal(await get('[data-record]').count(),20);
    fixture.history=[first,second];

    await get('#navigation a[href$="admin"]').click();
    await wait('[data-room]');
    await check('admin',true);
    const section = name=>get('[data-section="'+name+'"]').click();
    const action = name=>get('[data-admin-action="'+name+'"]').click();
    const confirm = async name=>{
      await fill('reason','   ');
      await submit();
      await wait('dialog [role=alert]');
      await fill('reason','测试操作');
      await submit();
      await get('dialog').waitFor({state:'hidden'});
      assert.equal(post.at(-1).api,'admin');
      assert.equal(post.at(-1).data.action,name);
      assert.equal(post.at(-1).data.reason,'测试操作');
    };
    await get('[data-room]').click();
    await check('room',true);
    assert.equal(await get('dialog .line').count(),4);
    await action('revoke');
    await confirm('revoke');
    assert.deepEqual(post.at(-1).data,{action:'revoke',reason:'测试操作',id:sampleRoom.id,code:sampleRoom.code,game:sampleRoom.game});
    await get('[data-room]').click();
    await action('close');
    await confirm('close');
    await section('users');
    await wait('[data-member]');
    await check('users',true);
    await get('[data-member="0"]').click();
    assert.equal(await get('dialog [data-admin-action]').count(),0);
    await press('close');
    await get('input[type=search]').fill('明月');
    assert.equal(await get('[data-member]').count(),1);
    await get('[data-member]').click();
    await action('logout');
    await confirm('logout');
    assert.equal(post.at(-1).data.uid,regular.id);
    await get('[data-member]').click();
    await action('disable');
    await confirm('disable');
    await get('input[type=search]').fill('hidden');
    await get('[data-member]').click();
    await action('enable');
    await confirm('enable');
    await section('limits');
    await wait('#limits');
    await check('limits',true);
    assert.match(await get('#limits').innerText(), /房间数上限/);
    await fill('humans','48');
    await get('[name=pause_solves]').check();
    fixture.failAdmin = true;
    await submit();
    await wait('#limits [role=alert]');
    fixture.failAdmin = false;
    await submit();
    await wait('[role=status]');
    assert.deepEqual(post.at(-1).data,{...admin.limits,action:'limits',humans:48,pause_solves:true});
    await section('audit');
    await wait('.audit');
    assert.match(await get('.audit').textContent(),/停用账号/);
    admin.unavailable=['gd'];
    await get('#refresh').click();
    await wait('.service-note');
    assert.match(await get('.service-note').textContent(),/掼蛋/);
    switchSession({...regular,guest:true,game:'gd',room:'ROOM42'});
    await open(host('')+'/history','[data-record]');
    assert.equal(await get('[data-record]').count(),1);
    assert.equal(await get('[href$="admin"]').count(),0);
    await open(host('')+'/admin','[data-action=return]');
    assert.equal(await get('#admin-body').count(),0);
    assert.deepEqual(problems,[]);
    console.log(`Auth UI passed, ${checked} views × ${sizes.length} layouts. Screenshots in ${out}`);
  } finally {
    await browser.close();
  }
}
run().catch(err=>{console.error(err,JSON.stringify(problems));process.exitCode=1;});
