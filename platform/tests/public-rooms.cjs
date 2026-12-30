'use strict';

// stack.cjs provides three real TLS origins, two game servers and disposable accounts.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const domain = process.env.QA_DOMAIN;
assert.match(domain, /^superuoji\.test:\d+$/);
const home = 'https://' + domain;
const rooms = home + '/rooms';
const origin = game => 'https://' + game + '.' + domain;
const submit = action => 'form[data-action=' + action + '] button[type=submit]';
const row = code => '#public-rooms [data-join-room="' + code + '"]';
const shots = process.env.HOST_SHOTS;
let browser, step = 'sign in';
const errors = [];

async function client() {
  const page = await browser.newPage({ignoreHTTPSErrors:true, viewport:{width:1366,height:768}});
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(e.name));
  return page;
}

async function request(page, url, data, expected = 200) {
  const {status, result} = await page.evaluate(async ({url,data}) => {
    const {revision} = await (await fetch('/_hub/me')).json();
    const headers = {'X-Page-Session':revision, 'Content-Type':'application/json'};
    const response = await fetch(url, {headers, ...(data && {method:'POST', body:JSON.stringify(data)})});
    return {status:response.status, result:await response.json()};
  }, {url,data});
  assert.equal(status, expected, url);
  return result;
}

async function openRooms(p) {
  await p.waitForSelector('.games a.game.gd');
  assert.equal(new URL(p.url()).pathname, '/');
  assert.equal(await p.locator('#active,#join-room,#public-rooms').count(), 0);
  assert.deepEqual(await p.locator('#navigation a').allTextContents(), ['游戏','房间','战绩']);
  await p.click('#navigation a[href$="/rooms"]');
  await p.waitForURL(rooms);
  await p.waitForSelector('#refresh-rooms:enabled');
  assert.equal(await p.innerText('#navigation [aria-current=page]'), '房间');
  assert.equal(await p.locator('.games').count(), 0);
  assert.ok(await p.isVisible('#join-room'));
}

async function register(owner, username, name) {
  const {code} = await request(owner, '/_hub/codes', {});
  const p = await client();
  await p.goto(home + '/#register=' + code);
  await p.fill('#field-name', name);
  await p.fill('#field-username', username);
  await p.fill('#field-password', randomBytes(16).toString('hex'));
  await p.click(submit('register'));
  await openRooms(p);
  return p;
}

async function create(host, game, listed) {
  const gd = game === 'gd';
  await host.goto(origin(game));
  await host.click(gd ? '[data-entry=create]' : '[data-mode=host]');
  await host.waitForSelector('#list-room');
  if (!listed) await host.uncheck('#list-room');
  assert.equal(await host.isChecked('#list-room'), listed);
  if (!gd) {
    await host.selectOption('#capacity','2');
    if (await host.isVisible('#bots')) await host.selectOption('#bots','0');
    await host.fill('#buyin','2400');
  }
  await host.click(gd ? '[data-do=create]' : '#enter');
  await host.waitForSelector('[data-list-room]');
  assert.equal(await host.isChecked('[data-list-room]'), listed);
  const seat = await request(host, '/api/platform/resume');
  assert.ok(seat.active && seat.host);
  return gd ? seat.code : seat.room;
}

async function toggle(host, game, listed) {
  const endpoint = game === 'gd' ? '/api/listing' : '/api/command';
  const [response] = await Promise.all([
    host.waitForResponse(r => new URL(r.url()).pathname === endpoint),
    host.setChecked('[data-list-room]', listed)
  ]);
  assert.equal(response.status(), 200);
  assert.equal(response.request().postDataJSON().listed, listed);
}

async function privateRoom(host, game, visitor) {
  step = game + ' / private from creation, still accessible by exact code';
  const code = await create(host, game, false);
  assert.deepEqual((await request(visitor, '/_hub/lobby')).publicRooms, []);
  const {matches} = await request(visitor, '/_hub/find', {code});
  assert.equal(matches.length, 1);
  assert.equal(matches[0].game, game);
  await visitor.click('#join-room');
  await visitor.fill('#room-code', code);
  await visitor.click('#find-room button[type=submit]');
  await visitor.waitForSelector('#code');
  assert.equal(new URL(visitor.url()).origin, origin(game));
  assert.equal(await visitor.inputValue('#code'), code);
  await visitor.goto(rooms);
  await visitor.waitForSelector('#refresh-rooms:enabled');
  const gd = game === 'gd';
  await host.click(gd ? '.waiting [data-do=leave]' : '[data-ui=leave]');
  await host.click(gd ? 'dialog [data-do=quit]' : '#confirm-action button[type=submit]');
  await host.waitForSelector(gd ? '[data-entry=create]' : '#entry:visible');
}

async function refresh(p, codes) {
  await p.click('#refresh-rooms');
  await p.waitForFunction(codes => {
    const visible = [...document.querySelectorAll('#public-rooms [data-join-room]')]
      .filter(el => el.getClientRects().length).map(el => el.dataset.joinRoom);
    return visible.length === codes.length && codes.every(code => visible.includes(code));
  }, codes);
}

async function measure(p) {
  if (shots) fs.mkdirSync(shots, {recursive:true});
  for (const [width,height] of [[390,844],[844,390],[1366,768]]) {
    await p.setViewportSize({width,height});
    await p.evaluate(() => document.fonts.ready);
    const fits = await p.evaluate(() => {
      const boxes = [...document.querySelectorAll('#room-search,#room-game,#refresh-rooms,#public-rooms [data-join-room]')]
        .map(el => el.getBoundingClientRect());
      return document.documentElement.scrollWidth <= innerWidth && boxes.length === 5 &&
        boxes.every((r,i) => r.width && r.height && r.left >= 0 && r.right <= innerWidth + .5 &&
          boxes.slice(i+1).every(b => r.bottom <= b.top || b.bottom <= r.top || b.right <= r.left || r.right <= b.left));
    });
    assert.ok(fits, 'Search and join controls at ' + width);
    if (shots) await p.screenshot({path:path.join(shots,'public-rooms-' + width + '.png'),fullPage:true});
  }
}

async function join(p, host, room) {
  const {game,code,id} = room;
  const gd = game === 'gd';
  step = game + ' / host closes listing after a player opens the join form';
  await p.click(row(code));
  await p.waitForSelector('#code');
  assert.equal(new URL(p.url()).origin, origin(game));
  assert.equal(await p.inputValue('#code'), code);
  await toggle(host, game, false);
  assert.ok(!(await request(p, '/_hub/lobby')).publicRooms.some(r => r.game === game));
  await request(p, '/_hub/find', {game,code,listing:id}, 409);
  const stale = gd ? {code,listing:id} : {room:code,name:'青竹',buy_in:2400,listing:id};
  await request(p, '/api/join', stale, gd ? 400 : 403);
  assert.equal((await request(p, '/api/platform/resume')).active, false);

  step = game + ' / reopen, search by code, choose seat or buy-in';
  await p.goto(rooms);
  await toggle(host, game, true);
  await p.click('#refresh-rooms');
  await p.waitForSelector(row(code));
  await p.fill('#room-search', code.toLowerCase());
  await refresh(p, [code]);
  assert.equal(await p.inputValue('#room-search'), code.toLowerCase());
  await p.click(row(code));
  await p.waitForSelector('#code');
  if (gd) await p.click('[data-position="2"]');
  else assert.equal(await p.inputValue('#buyin'), '2400');
  const [reply] = await Promise.all([
    p.waitForResponse(r => new URL(r.url()).pathname === '/api/join'),
    p.click(gd ? '[data-do=join]' : '#enter')
  ]);
  assert.equal(reply.status(), 200);
  assert.equal(reply.request().postDataJSON().listing, id);
  await p.waitForSelector(gd ? '.waiting [data-do=leave]' : '.roster-item');
  assert.equal(await p.isVisible('[data-list-room]'), false);
  const seat = await request(p, '/api/platform/resume');
  assert.ok(seat.active && !seat.host);
  assert.equal(gd ? seat.code : seat.room, code);
  const mine = await request(p, '/_hub/lobby');
  assert.ok(mine.rooms.some(r => r.game === game && r.code === code));
  assert.ok(!mine.publicRooms.some(r => r.game === game && r.code === code));
}

(async () => {
  browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_BIN,
    args:['--host-resolver-rules=MAP superuoji.test 127.0.0.1, MAP *.superuoji.test 127.0.0.1','--no-proxy-server']});
  try {
    const poker = await client();
    await poker.goto(home);
    await poker.fill('#field-username','owner');
    await poker.fill('#field-password',process.env.QA_OWNER);
    await poker.click(submit('login'));
    await poker.waitForSelector('.games a.game.poker');
    const gd = await register(poker, 'table_host', '春江花月夜');
    const visitor = await register(poker, 'visitor', '青竹');
    await privateRoom(gd, 'gd', visitor);
    await privateRoom(poker, 'poker', visitor);

    step = 'two public rooms from different hosts';
    const g = await create(gd, 'gd', true);
    const t = await create(poker, 'poker', true);
    await refresh(visitor, [g,t]);
    const {publicRooms} = await request(visitor, '/_hub/lobby');
    assert.equal(publicRooms.length, 2);
    const byGame = Object.fromEntries(publicRooms.map(r => [r.game,r]));
    for (const [game,code,host,capacity] of [['gd',g,'春江花月夜',4],['poker',t,'owner',2]]) {
      const r = byGame[game];
      assert.deepEqual([r.code,r.host,r.capacity,r.humans,r.bots], [code,host,capacity,1,0]);
      assert.ok(r.id);
      assert.doesNotMatch(JSON.stringify(r), /"players"|"uid"|"token"|table_host/);
      await request(visitor, '/_hub/find', {game,code,listing:r.id + '0'}, 409);
    }
    await measure(visitor);
    step = 'filter by nickname and game';
    await visitor.fill('#room-search','花月');
    await visitor.waitForSelector(row(t), {state:'hidden'});
    await visitor.waitForSelector(row(g));
    await visitor.selectOption('#room-game','poker');
    await visitor.waitForSelector(row(g), {state:'hidden'});
    await visitor.fill('#room-search','');
    await visitor.waitForSelector(row(t));
    assert.equal(await visitor.isVisible(row(g)), false);
    await visitor.selectOption('#room-game','');
    await visitor.waitForSelector(row(g));

    step = 'an invitation guest cannot browse other rooms';
    const {url} = await request(gd, '/_hub/invite', {room:g});
    const guest = await client();
    await guest.goto(url);
    await guest.click(submit('guest'));
    await guest.waitForSelector('#code');
    assert.equal(await guest.inputValue('#code'), g);
    assert.deepEqual((await request(guest, '/_hub/lobby')).publicRooms ?? [], []);
    await request(guest, '/_hub/find', {code:t}, 403);
    await guest.click('[data-position="1"]');
    await guest.click('[data-do=join]');
    await guest.waitForSelector('.waiting [data-do=leave]');
    assert.ok(!await guest.isVisible('[data-list-room]'));

    await join(visitor, poker, byGame.poker);
    step = 'full poker room disappears for an unseated player';
    assert.deepEqual((await request(gd, '/_hub/lobby')).publicRooms, []);
    step = 'resume the same seat from the rooms tab';
    await visitor.goto(home);
    await openRooms(visitor);
    const resume = visitor.locator('#active a[href*="#join=' + t + '"]');
    await resume.waitFor();
    assert.equal(await resume.count(), 1);
    assert.ok(!await visitor.isVisible(row(t)));
    await resume.click();
    await visitor.waitForSelector('.roster-item');
    const seat = await request(visitor, '/api/platform/resume');
    assert.ok(seat.active && !seat.host && seat.room === t);
    await visitor.goto(rooms);
    await visitor.waitForSelector(row(g));
    await join(visitor, gd, byGame.gd);
    step = 'no new seats after the first deal';
    assert.equal((await request(poker, '/_hub/lobby')).publicRooms[0].humans, 3);
    await gd.click('[data-do=start]');
    await gd.waitForSelector('#rack [data-card]');
    assert.deepEqual((await request(poker, '/_hub/lobby')).publicRooms, []);
    assert.deepEqual(errors, []);
    console.log('PASS public lobby, private rooms, guest scope, search, revalidation and joining both games');
  } catch (error) {
    console.error('FAIL', step, error.name, (error.stack || '').split('\n').filter(s=>s.includes('public-rooms.cjs:')).slice(0,3));
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
})();
