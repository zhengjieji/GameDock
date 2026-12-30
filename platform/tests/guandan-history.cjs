'use strict';

// Run with stack.cjs --script guandan-history.cjs. Use the isolated TLS stack only.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const domain = process.env.QA_DOMAIN || '';
assert.ok(/^superuoji\.test:\d+$/.test(domain) && process.env.QA_OWNER);
const origin = 'https://' + domain;
const gd = 'https://gd.' + domain;
let step = 'start';

(async () => {
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.CHROME_BIN,
    args: ['--host-resolver-rules=MAP superuoji.test 127.0.0.1, MAP *.superuoji.test 127.0.0.1', '--no-proxy-server'],
  });
  try {
    const options = { ignoreHTTPSErrors: true, viewport: { width: 1280, height: 720 } };
    let page = await browser.newPage(options);
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    page.on('response', response => {
      const path = new URL(response.url()).pathname;
      if (response.status() >= 400 && path !== '/favicon.ico') console.log(response.status(), path.split('/').slice(0, 3).join('/'));
    });
    step = 'sign in';
    await page.goto(origin);
    await page.fill('#field-username', 'owner');
    await page.fill('#field-password', process.env.QA_OWNER);
    await page.click('form[data-action=login] button[type=submit]');
    await page.click('a.game.gd');
    step = 'play one complete solo deal';
    await page.selectOption('#solo-pace', '150');
    await page.click('[data-do=solo]');
    await page.waitForSelector('#rack');
    assert.equal(new URL(page.url()).origin, gd);
    assert.equal(await page.getAttribute('meta[name=gd-build]', 'content'), 'qa_history');
    assert.equal(await page.locator('script[src="/ui/qa_history/updates.js"]').count(), 1);
    step = 'recover the same solo table in a new authenticated browser';
    const initial = await page.evaluate(() => ({ code: room.code, hand: room.hand }));
    await page.click('[data-do=settings]');
    await page.click('dialog [data-do=home]');
    await page.click('#navigation a[href$="/rooms"]');
    await page.waitForSelector('#active a[href*="#join=' + initial.code + '"]');
    const oldDevice = page;
    page = await browser.newPage(options);
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.name));
    await page.goto(origin);
    await page.fill('#field-username', 'owner');
    await page.fill('#field-password', process.env.QA_OWNER);
    await page.click('form[data-action=login] button[type=submit]');
    await page.click('dialog [data-action=replace]');
    await page.click('#navigation a[href$="/rooms"]');
    await page.click('#active a[href*="#join=' + initial.code + '"]');
    await page.waitForSelector('.pause-cover');
    assert.deepEqual(await page.evaluate(() => ({ code: room.code, hand: room.hand })), initial);
    await oldDevice.close();
    await page.click('.pause-cover [data-do=pause]');
    step = 'finish the recovered deal';
    await page.click('[data-do=autoplay]');
    await page.waitForSelector('[data-do=autoplay][aria-pressed=true]');
    await page.waitForSelector('.round-showdown', { timeout: 65000 });
    const dealt = await page.evaluate(() => ({
      code: room.code, round: room.round, me: room.me, events: room.events,
      winner: room.winner, finish: room.finish, review: room.review, advice: room.advice,
    }));
    assert.ok(dealt.events.length && dealt.review.length && dealt.review.every(s => s.seat === dealt.me));
    step = 'release seat, return to the central lobby';
    await page.click('[data-do=settings]');
    await page.click('dialog [data-do=leave]');
    await page.click('dialog [data-do=quit]');
    await page.waitForSelector('[data-entry=create]');
    await page.click('#hub-home');
    await page.waitForSelector('a.game.gd');
    assert.equal(new URL(page.url()).origin, origin);

    step = 'find the result in the personal history';
    await page.click('a[href$="/history"]');
    await page.waitForSelector('#history-mode');
    assert.equal(new URL(page.url()).pathname, '/history');
    // Waiting for ingestion may require refreshing the filters on slow CI workers.
    let records;
    for (let attempt = 0; attempt < 5; attempt++) {
      const loaded = page.waitForResponse(res => {
        const u = new URL(res.url());
        return u.pathname === '/_hub/history' && u.searchParams.get('game') === 'gd' &&
          u.searchParams.get('mode') === 'solo';
      });
      if (attempt === 0) await page.selectOption('#history-game', 'gd');
      else await page.selectOption('#history-mode', 'all');
      await page.selectOption('#history-mode', 'solo');
      const response = await loaded;
      assert.equal(response.status(), 200);
      records = await response.json();
      if (records.total) break;
      await page.waitForTimeout(750);
    }
    assert.equal(records.total, 1);
    const [record] = records.items;
    assert.equal(record.game, 'gd');
    assert.equal(record.room, dealt.code);
    assert.equal(record.seat, dealt.me);
    assert.equal(record.win, dealt.winner === dealt.me % 2);
    assert.equal(record.players.length, 4);
    assert.equal(record.players.filter(p => p.me).length, 1);
    assert.equal(record.players.filter(p => p.bot).length, 3);
    assert.ok(!('replay' in record) && record.players.every(p => !('uid' in p)));
    await page.click('#history [data-record="0"]');
    const open = page.locator('dialog a[href*="#replay="]');
    assert.equal(await open.getAttribute('href'), record.replay_url);
    assert.equal(new URL(record.replay_url).origin, gd);
    step = 'open authorized replay and compare the original seat decisions';
    const film = page.waitForResponse(r => new URL(r.url()).pathname === '/_hub/replay/' + record.id);
    await open.click();
    const response = await film;
    assert.equal(response.status(), 200);
    const { replay: entry } = await response.json();
    assert.ok(!('views' in entry) && !('token' in entry));
    for (const field of ['code','round','me','events','winner','finish','review','advice']) {
      assert.deepEqual(entry[field], dealt[field]);
    }
    await page.waitForSelector('.four-hands');
    assert.equal(await page.locator('.replay-seat').count(), 4);
    await page.click('[data-frame=last]');
    assert.equal(Number(await page.inputValue('#replay-at')), dealt.events.length);
    await page.click('[data-do=analyze]');
    await page.waitForSelector('#jump');
    assert.equal(await page.locator('#jump option').count(), dealt.review.length);
    await page.click('.reviewbar [data-do=back-history]');
    await page.waitForSelector('#history-mode');
    assert.equal(await page.inputValue('#history-game'), 'gd');
    assert.equal(await page.inputValue('#history-mode'), 'solo');
    assert.deepEqual(errors, []);
    console.log('PASS TLS login, cross-device solo recovery, settlement, released seat, history filters, four hands and private decision replay');
  } finally {
    await browser.close();
  }
})().catch(e => {
  // Keep login details and full private hands out of build logs.
  const at = (e.stack || '').split('\n').find(line => line.includes('guandan-history.cjs:'));
  console.error('FAIL', step, e.name, at || '');
  process.exitCode = 1;
});
