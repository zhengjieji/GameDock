'use strict';

const assert = require('node:assert/strict');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {setTimeout:sleep} = require('node:timers/promises');
const {chromium} = require('playwright');

const binary = path.resolve(process.argv[2]);
const sheet = 'dialog.update-sheet[open]';
const tap = (p, op) => p.locator('[data-do="' + op + '"]:visible').last().tap();
const build = p => p.getAttribute('meta[name=gd-build]', 'content');
const seat = p => p.evaluate(() => [auth.code,auth.token,room.me,room.round].join('/'));
const notice = p => p.waitForSelector(sheet, {timeout:60000});
const closed = p => p.waitForSelector(sheet, {state:'detached'});

// Attach only the platform update callback. The standalone server still
// runs real seat handoffs and the native room vote.
async function observePlatform(page) {
  await page.evaluate(() => {
    window.GameHub = { setUpdateWindow(safe) {
      window.mayRefresh = safe;
      if (safe && (room?.update?.version || tab !== 'table' || dialog.open ||
        (room && room.phase !== 'lobby' && !isEnd(room)))) {
        throw Error('Platform refresh competes with the table');
      }
    } };
    syncUpdateWindow();
  });
}
const safeToRefresh = async (page, expected) =>
  page.waitForFunction(value => window.mayRefresh === value, expected);

async function stage(dir, origin, version) {
  await promisify(execFile)(binary,['--stage-ui',dir,version],{windowsHide:true});
  const limit = Date.now()+10000;
  while (Date.now()<limit) {
    const body = await (await fetch(origin)).text();
    if (body.includes('name="gd-build" content="' + version + '"')) return;
    await sleep(100);
  }
  assert.fail('Staged UI was not published');
}

async function inspect(p, name) {
  assert.equal(await p.innerText(sheet + ' h2'), '有新版本');
  const fits = await p.evaluate(() => {
    const box = document.querySelector('.update-sheet').getBoundingClientRect();
    const actions = [...document.querySelectorAll('.update-actions button')].map(b => b.getBoundingClientRect());
    return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth &&
      actions.length === 3 && actions.every((a,i) => a.top === actions[0].top &&
        a.bottom === actions[0].bottom && a.bottom <= box.bottom && (!i || a.left > actions[i-1].right));
  });
  assert.ok(fits, name);
  if (process.env.SHOTS) {
    await fs.mkdir(process.env.SHOTS, {recursive:true});
    await p.screenshot({path:path.join(process.env.SHOTS,'update-' + name + '.png')});
  }
}

async function switched(p, version, identity, selector) {
  await p.waitForSelector('meta[name=gd-build][content="' + version + '"]',{state:'attached'});
  await p.waitForSelector(selector);
  assert.ok(await seat(p) === identity, 'the same seat and deal must survive a client update');
  assert.equal(new URL(p.url()).searchParams.get('build'), version);
  assert.ok(await p.evaluate(() => room.build === document.querySelector('meta[name=gd-build]').content &&
    !room.update && !room.ready?.some(Boolean)));
  await closed(p);
}

async function reconnectAfterUpdate(host, guest) {
  await tap(guest,'next');
  await Promise.all([host,guest].map(p => p.waitForFunction(() => room.round === 3 && room.autoplay[room.me])));
  const identities = await Promise.all([host,guest].map(seat));
  await guest.context().setOffline(true);
  await notice(host);
  // During the grace period the absent player is still entitled to a vote.
  assert.equal(await host.locator('#update-seats b').last().innerText(),'待确认');
  assert.match(await host.innerText('#dialog-clock'), /^下一副 \d+ 秒$/);
  await tap(host,'confirm-update');
  await host.waitForFunction(() => room.update?.confirmed[0]);
  await closed(host);
  await host.waitForFunction(() => room.round === 4, null, {timeout:15000});
  assert.equal(await build(host),'client_2');
  await closed(host);
  await host.waitForFunction(() => !room.online[1] && !room.away[1],null,{timeout:25000});
  // No second click, even if the guest missed the first countdown. The
  // pending confirmation takes effect at settlement once the guest is away.
  await host.waitForFunction(() => room?.update?.confirmed[0] || room?.build === 'client_3',null,{timeout:90000});
  await closed(host);
  await host.waitForSelector('meta[name=gd-build][content=client_3]', {state:'attached',timeout:105000});
  await host.waitForSelector('.round-showdown,.results');
  const round = await host.evaluate(() => room.round);
  await switched(host,'client_3',identities[0].replace(/\d+$/,round),'.round-showdown,.results');
  await guest.context().setOffline(false);
  await switched(guest,'client_3',identities[1].replace(/\d+$/,round),'.round-showdown,.results');
}

async function run(browser, origin, dir) {
  const errors = [];
  async function visit(url, width = 844, height = 390) {
    const p = await browser.newPage({viewport:{width,height},hasTouch:true,reducedMotion:'reduce'});
    p.setDefaultTimeout(10000);
    p.on('pageerror',error => errors.push(error.message));
    await p.goto(new URL(url,origin).href);
    return p;
  }
  const host = await visit('/?lang=zh#host');
  await observePlatform(host);
  await safeToRefresh(host, true);
  await host.click('[data-entry=create]');
  await host.fill('#nickname','房主');
  await host.selectOption('#friend-seconds','0');
  await tap(host,'create');
  const code = await host.innerText('.invite strong');
  await safeToRefresh(host, true);
  await host.context().setOffline(true);
  await safeToRefresh(host, false);
  await host.context().setOffline(false);
  await safeToRefresh(host, true);
  assert.equal(await build(host),'bundled');
  await stage(dir,origin,'client_2');
  // A new visitor must load the existing room's build, even from a newer lobby.
  const guest = await visit('/#join=' + code,568,320);
  assert.equal(await build(guest),'client_2');
  await guest.fill('#nickname','同伴');
  await guest.tap('[data-position="1"]');
  await tap(guest,'join');
  await guest.waitForSelector('meta[name=gd-build][content=bundled]',{state:'attached'});
  await guest.waitForSelector('.waiting');
  assert.ok(await guest.evaluate(() => room.me === 1 && !room.update));
  await host.waitForFunction(() => room.humans[1]);
  // Reach the final scoreboard first. The friends' table now continues
  // automatically, so it cannot wait at settlement for the solo match.
  const solo = await visit('/',667,375);
  await observePlatform(solo);
  await solo.selectOption('#level','14');
  await solo.selectOption('#solo-pace','150');
  await tap(solo,'solo');
  await tap(solo,'autoplay');
  await safeToRefresh(solo, false);
  for (;;) {
    await solo.waitForSelector('.results,.round-showdown',{timeout:60000});
    if (await solo.locator('.results').count()) break;
    await tap(solo,'next');
    await solo.waitForSelector('#rack');
  }
  const saved = await seat(solo);
  await safeToRefresh(solo, true);
  await tap(solo,'thisReview');
  await solo.waitForSelector('.four-hands');
  await safeToRefresh(solo, false);
  await tap(host,'start');
  await safeToRefresh(host, false);
  await host.selectOption('#pace','150');
  await host.waitForFunction(() => room.pace === 150);
  const players = [host,guest];
  for (const p of players) {
    await p.waitForSelector('#rack');
    assert.ok(await p.evaluate(() => !room.update && room.build === 'bundled'));
    await tap(p,'autoplay');
  }
  await Promise.all(players.map(notice));
  await safeToRefresh(host, false);
  await inspect(guest,'multiplayer');
  assert.equal(await guest.locator('#update-seats > div').count(),2);
  await tap(guest,'update-cards');
  await guest.waitForSelector('.round-showdown [data-do=open-update]');
  await tap(guest,'thisReview');
  await guest.waitForSelector('.four-hands');
  await tap(host,'confirm-update');
  await closed(host);
  await tap(host,'open-update');
  await host.waitForSelector('[data-do=confirm-update]:disabled');
  await guest.waitForFunction(() => room.update.confirmed[0]);
  await closed(guest);
  assert.ok(await guest.locator('.four-hands').isVisible());
  await guest.tap('.reviewbar [data-do=table]');
  await closed(guest);
  await tap(guest,'open-update');
  assert.equal(await guest.locator('#update-seats .confirmed').count(),1);
  // Even a player who initially agreed may choose later while others decide.
  await tap(host,'defer-update');
  await closed(host);
  await safeToRefresh(host, false);
  await guest.waitForFunction(() => room.update?.deferred[0] && !room.update.confirmed[0]);
  await guest.waitForSelector(sheet);
  await tap(guest,'defer-update');
  await closed(guest);
  await host.waitForFunction(() => room.update?.deferred[1]);
  await Promise.all(players.map(p => tap(p,'next')));
  for (const p of players) {
    await p.waitForFunction(() => room.round === 2 && room.update?.version === 'client_2',null,{timeout:60000});
    assert.ok(await p.evaluate(() => room.update.deferred[0] && room.update.deferred[1]));
    await closed(p);
  }
  const identities = await Promise.all(players.map(seat));
  await tap(host,'open-update');
  await tap(host,'confirm-update');
  await guest.waitForFunction(() => room.update.confirmed[0]);
  // Simulate recovery on the new default page. Preserve URL state and suppress
  // the already dismissed dialog, while keeping the vote reachable.
  await guest.goto(new URL('/?lang=zh#keep',origin).href);
  await guest.waitForSelector('meta[name=gd-build][content=bundled]',{state:'attached'});
  await guest.waitForSelector('.round-showdown');
  await closed(guest);
  await tap(guest,'open-update');
  assert.equal(await guest.locator('#update-seats .confirmed').count(),1);
  await tap(guest,'confirm-update');
  await Promise.all(players.map((p,i) => switched(p,'client_2',identities[i],'.round-showdown')));
  assert.equal(new URL(guest.url()).searchParams.get('lang'),'zh');
  assert.equal(new URL(guest.url()).hash,'#keep');
  assert.equal(new URL(host.url()).searchParams.get('lang'),'zh');
  assert.equal(new URL(host.url()).hash,'#host');
  await tap(host,'next');
  await guest.waitForFunction(() => room.ready[0]);

  // Publishing during a replay must leave it open. A table where somebody
  // already readied also waits until a later settlement.
  await stage(dir,origin,'client_3');
  await solo.waitForFunction(() => room.update?.version === 'client_3');
  assert.ok(await solo.locator('.four-hands').isVisible());
  await closed(solo);
  assert.ok(await guest.evaluate(() => room.ready[0] && !room.update && room.build === 'client_2'));
  await Promise.all([
    reconnectAfterUpdate(host,guest),
    (async () => {
      await solo.tap('.reviewbar [data-do=table]');
      await notice(solo);
      await safeToRefresh(solo, false);
      await inspect(solo,'solo');
      assert.equal(await solo.locator('#update-seats > div').count(),0);
      await tap(solo,'update-cards');
      await solo.waitForSelector('.round-showdown');
      await tap(solo,'open-update');
      await tap(solo,'confirm-update');
      await switched(solo,'client_3',saved,'.results');
    })(),
  ]);
  assert.deepEqual(errors,[]);
  console.log('PASS live client staging, room pinning, defer, replay, reconnect, confirmation and preserved seats');
}

(async () => {
  const {withServer} = await import('./server.mjs');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'guandan-update-'));
  try {
    await withServer(binary,{GUANDANLAB_UPDATES:dir},async origin => {
      const browser = await chromium.launch({executablePath:process.env.CHROME_BIN || undefined,headless:true});
      try { await run(browser,origin,dir); }
      finally { await browser.close(); }
    });
  } finally {
    await fs.rm(dir,{recursive:true,force:true});
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
