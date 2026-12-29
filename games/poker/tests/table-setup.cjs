'use strict';

// Exercise the public lobby and replay against an isolated local server.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {readFile} = require('node:fs/promises');
const {chromium} = require('playwright');

async function checkSetup(host) {
  const input = id => host.inputValue('#' + id);
  const blinds = async pair => {
    await host.click('[aria-controls=blind-presets]');
    await host.click('[data-blinds="' + pair + '"]');
    assert.ok(await host.isHidden('#blind-presets'));
  };
  const valid = () => host.locator('#entry').evaluate(form => form.checkValidity());
  const creates = [];
  host.on('request', req => {
    if (new URL(req.url()).pathname === '/api/create') creates.push(req.postDataJSON());
  });

  for (const seats of [2, 9, 6]) {
    await host.selectOption('#capacity', String(seats));
    assert.equal(await input('bots'), String(seats - 1));
    assert.equal(await host.locator('#bots option').count(), seats-1);
  }
  await host.selectOption('#bots', '3');
  await host.selectOption('#capacity', '9');
  assert.equal(await input('bots'), '3');
  assert.equal(await input('capacity'), '9');
  assert.ok(await host.isHidden('#stage'));
  await host.click('#stack-menu');
  await host.keyboard.press('Escape');
  assert.equal(await host.getAttribute('#stack-menu','aria-expanded'),'false');

  await blinds('2/5');
  assert.equal(await input('buyin'), '500');
  await host.fill('#buyin-bb', '30.1');
  assert.equal(await input('buyin'), '');
  assert.equal(await valid(), false);
  await host.click('#limits summary');
  await host.fill('#nickname', 'Host');
  await host.click('#limits summary');
  await host.click('#quick-seat');
  assert.equal(creates.length, 0, 'fractional chips must not create a table');
  await blinds('5/10');
  assert.equal(await valid(), true);
  assert.equal(await input('buyin'), '301');
  assert.equal(await input('min-buy'), '301');
  await host.fill('#buyin', '2800');
  await blinds('2/5');
  assert.equal(await input('buyin'), '2800');
  assert.equal(await input('buyin-bb'), '560');
  assert.equal(await input('max-buy'), '2800');

  await host.click('#limits summary');
  await host.fill('#max-buy', '3000');
  await host.fill('#buyin-bb', '610');
  await host.click('#quick-seat');
  assert.equal(await input('max-buy'), '3000', 'explicit limits must survive buy-in edits');
  assert.ok(await host.isVisible('#form-error'));
  assert.equal(creates.length, 0);
  await host.click('#stack-menu');
  await host.click('[data-bb="150"]');
  await host.fill('#sb', '3');
  await host.fill('#bb', '7');
  assert.equal(await input('buyin'), '1050');
  assert.equal(await host.locator('[data-blinds][aria-pressed=true]').count(), 0);
  await host.click('[data-mode=host]');
  assert.equal(await input('bots'), '0');
  await host.click('[data-mode=solo]');
  assert.equal(await input('bots'), '3');
  await host.click('[data-mode=host]');
  await host.click('#enter');
  await host.waitForSelector('[data-ui=invite]');
  assert.equal(creates.length, 1);
  const {capacity, bots, sb, bb, buy_in, max_buy_in} = creates[0];
  assert.deepEqual([capacity, bots, sb, bb, buy_in, max_buy_in], [9, 0, 3, 7, 1050, 3000]);
}

async function checkInvite(host, guest, base) {
  const room = (await host.innerText('.copy-button')).trim();
  assert.match(room, /^[A-Z0-9]{6}$/);
  await host.click('[data-ui=invite]');
  const link = await host.inputValue('#invite-url');
  // Compare the whole URL without ever printing a potentially leaked credential.
  assert.ok(link === base + '/#join=' + room + '&buyin=1050', 'unexpected invitation data');
  const joins = [];
  guest.on('request', req => {
    if (new URL(req.url()).pathname === '/api/join') joins.push(req);
  });
  await guest.goto(link);
  await guest.waitForSelector('#enter:enabled');
  assert.ok(guest.url() === base + '/', 'clear the fragment after reading it');
  assert.equal(await guest.inputValue('#code'), room);
  assert.equal(await guest.inputValue('#buyin'), '1050');
  assert.equal(await guest.isVisible('#stage'), false);
  assert.equal(joins.length, 0, 'opening a link must not claim a seat');
  await guest.fill('#nickname', 'Guest');
  await guest.click('#enter');
  await guest.waitForSelector('.roster-item:nth-child(2)');
  assert.equal(joins.length, 1);
  assert.ok(!joins[0].headers()['x-token'] && !joins[0].headers()['x-session']);
  assert.deepEqual(Object.keys(joins[0].postDataJSON()).sort(), ['buy_in', 'name', 'room']);
  await host.click('#dismiss');
  for(const [width,height] of [[568,320],[844,390],[921,650],[1024,768],[1280,720],[1522,800],[1920,1080],[1366,768]]) {
    await host.setViewportSize({width,height});
    const errors=await host.evaluate(()=>{
      const box=s=>document.querySelector(s).getBoundingClientRect();
      const table=box('#stage'),panel=box('#room-panel'),tools=box('.table-tools');
      const name=document.querySelector('#stage .mine .seat-name');
      return [table.top-panel.top,table.bottom-panel.bottom,tools.right-panel.right,
        name.scrollWidth-name.clientWidth,document.documentElement.scrollWidth-innerWidth,
        Math.max(0,box('.room-actions').bottom-innerHeight)];
    });
    assert.ok(errors.every(v=>Math.abs(v)<=1),'waiting table edges, names and toolbar at '+width+'px '+errors);
  }
  await host.click('[data-cmd=start]');
  await host.waitForSelector('[data-cmd=fold]');
  assert.equal(await host.locator('#stage [data-player]').count(), 2);
}

async function checkShortcuts(host) {
  const sent = [];
  host.on('request', req => {
    if (new URL(req.url()).pathname === '/api/command') sent.push(req.postDataJSON());
  });
  const focus = () => host.evaluate(() => document.activeElement.dataset.cmd);
  const press = key => host.keyboard.press(key);
  await host.bringToFront();
  await press('f');
  assert.equal(await focus(), undefined);
  await host.click('[data-ui=shortcuts]');
  await host.check('#table-keys [name=enabled]');
  await host.fill('#table-keys [name=fold]', 'c');
  await host.click('#table-keys .primary');
  await host.waitForSelector('#table-keys [role=alert]:visible');
  await host.fill('#table-keys [name=fold]', 'x');
  await host.click('#table-keys .primary');
  await host.reload();
  await host.waitForSelector('[data-cmd=fold][aria-keyshortcuts=X]');
  const motion = host.getByRole('combobox', {name: '牌桌动画速度'});
  assert.ok(await motion.isHidden(), 'respect system reduced motion');
  await host.emulateMedia({reducedMotion:'no-preference'});
  await motion.focus();
  await press('ArrowDown');
  assert.equal(await motion.inputValue(), '2');
  await press('x');
  assert.equal(await focus(), undefined, 'editing motion preferences cannot select a wager');
  await host.reload();
  await host.waitForSelector('[data-cmd=fold]:enabled');
  assert.equal(await motion.inputValue(), '2');
  await motion.selectOption('0');
  await host.reload();
  await host.waitForSelector('[data-cmd=fold]:enabled');
  assert.equal(await motion.inputValue(), '0');
  await press('f');
  await press('Shift+x');
  assert.equal(await focus(), undefined);
  await press('x');
  assert.equal(await focus(), 'fold');
  await press('Escape');
  assert.equal(await focus(), undefined);
  await host.fill('#raise', '100');
  await press('1');
  assert.equal(await host.inputValue('#raise'), '1001');
  await host.click('[data-ui=log]');
  await press('x');
  assert.equal(await focus(), undefined);
  await host.click('#dismiss');
  await press('2');
  assert.equal(await focus(), 'raise_to');
  assert.equal(await host.inputValue('#raise'), await host.locator('.quick [data-target]').nth(1).getAttribute('data-target'));
  await host.fill('#raise', '1050');
  await host.locator('#raise').blur();
  await press('r');
  await press('Enter');
  await host.waitForSelector('#confirm-all-in');
  await press('Escape');
  await host.waitForSelector('#confirm-all-in', {state: 'detached'});
  assert.deepEqual(sent, [], 'editing, choosing and canceling must not submit a wager');
  await press('c');
  assert.equal(await focus(), 'call');
  const applied = host.waitForResponse(r => new URL(r.url()).pathname === '/api/command');
  await press('Enter');
  assert.ok((await applied).ok());
  await host.waitForSelector('#below .waiting');
  await press('x');
  assert.equal(await focus(), undefined);
  assert.deepEqual(sent.map(cmd => cmd.action), ['call']);
}

async function checkReplay(page, base) {
  const file = 'docs/examples/multiway.json';
  const {me, replay} = JSON.parse(await readFile(file, 'utf8'));
  const starts = replay.flatMap((hand, i) => hand.street !== replay[i - 1]?.street ? [i] : []);
  const decisions = replay.flatMap((hand, i) =>
    hand.legal && hand.seats[hand.actor]?.roster_index === me ? [i] : []);
  await page.goto(base);
  await page.setInputFiles('#history-file', file);
  const chapters = page.locator('[data-replay=street]');
  await chapters.first().waitFor();
  assert.equal(await chapters.count(), starts.length);
  for (const [index, frame] of starts.entries()) {
    await chapters.nth(index).click();
    assert.equal(Number(await page.inputValue('#seek')), frame);
    assert.equal(await chapters.nth(index).getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('#history .board .face').count(), replay[frame].board.length);
  }
  await page.selectOption('#recent-move', String(decisions[1]));
  assert.equal(Number(await page.inputValue('#seek')), decisions[1]);
  assert.ok(await page.locator('#history').evaluate(el => el.scrollWidth <= el.clientWidth + 1));

  // Advance virtual time so the speed assertion is independent of machine load.
  const now = new Date('2025-01-01T00:00:00Z');
  await page.clock.install({time: now});
  await page.clock.pauseAt(new Date(now.getTime() + 60000));
  await chapters.first().click();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.inputValue('#seek'), '1');
  await page.keyboard.press('End');
  assert.equal(Number(await page.inputValue('#seek')), replay.length - 1);
  await page.keyboard.press('Home');
  assert.equal(await page.inputValue('#seek'), '0');
  for (const speed of [0.5, 2]) {
    await page.selectOption('#replay-speed', String(speed));
    await page.click('#autoplay');
    await page.clock.runFor(900 / speed - 1);
    assert.equal(await page.inputValue('#seek'), '0');
    await page.clock.runFor(1);
    assert.equal(await page.inputValue('#seek'), '1');
    await page.click('#rewind');
    await page.clock.runFor(3000);
    assert.equal(await page.inputValue('#seek'), '0', 'manual navigation stops playback');
  }
  // Change rate while playing. The first 150 real ms at 2x cover 300 ms.
  await page.click('#autoplay');
  await page.clock.runFor(150);
  await page.selectOption('#replay-speed', '1');
  await page.clock.runFor(599);
  assert.equal(await page.inputValue('#seek'), '0');
  await page.clock.runFor(1);
  assert.equal(await page.inputValue('#seek'), '1');
  await page.click('#rewind');
  await page.check('#pause-turn');
  const next = decisions.find(i => i > 0);
  assert.ok(next);
  await page.click('#autoplay');
  await page.clock.runFor(replay.length * 2000);
  assert.equal(await page.inputValue('#seek'), String(next));
  assert.equal(await page.innerText('#autoplay'), '播放');
  assert.ok(await page.isHidden('#rr-loss'), 'pause before revealing the decision outcome');
}

async function checkReplayMotion(page, base) {
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.goto(base);
  const file = 'docs/examples/multiway.json';
  await page.setInputFiles('#history-file', file);
  await page.selectOption('#replay-speed', '0.5');
  await page.reload();
  await page.setInputFiles('#history-file', file);
  assert.equal(await page.inputValue('#replay-speed'), '0.5');
  const beforeSettlement = () => page.locator('#seek').evaluate(input => {
    input.value = input.max - 1;
    input.dispatchEvent(new Event('input'));
  });
  await beforeSettlement();
  await page.click('#forward');
  assert.equal(await page.innerText('#delta'), '结算中', 'the log must not spoil the payout');
  assert.equal(await page.innerText('#autoplay'), '跳过');
  const stage = page.locator('#history .stage');
  const rates = () => stage.evaluate(el => [...new Set(el.getAnimations({subtree:true}).map(a => a.playbackRate))]);
  assert.deepEqual(await rates(), [0.5]);
  await page.selectOption('#replay-speed', '2');
  await page.waitForFunction(() => {
    const motions = document.querySelector('#history .stage').getAnimations({subtree:true});
    return motions.length && motions.every(a => a.playbackRate === 2);
  });
  await page.click('#autoplay');
  await page.waitForSelector('#history .showdown-inspect');
  assert.equal(await page.innerText('#autoplay'), '播放');
  assert.notEqual(await page.innerText('#delta'), '结算中');
  assert.deepEqual(await rates(), []);
  // A seek during an award must retire the old reveal and its skip button.
  await beforeSettlement();
  await page.selectOption('#replay-speed', '0.5');
  await page.click('#forward');
  await page.click('#rewind');
  assert.equal(await page.innerText('#autoplay'), '播放');
  assert.equal(await page.locator('#history .showdown-inspect,#history .flight').count(), 0);
  assert.ok(await page.locator('#history').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.locator('#seek').press('End');
  assert.deepEqual(await rates(), [], 'scrubbing one frame forward is an instant seek');
  await page.locator('#seek').press('Home');

  // Delay the browser animation independently of the autoplay timer. No
  // automatic step can cancel the cards still being dealt on the flop.
  const now = new Date('2025-01-01T00:00:00Z');
  await page.clock.install({time: now});
  await page.clock.pauseAt(new Date(now.getTime() + 60000));
  await page.evaluate(() => {
    const seek = document.querySelector('#seek');
    seek.value = 4;
    seek.dispatchEvent(new Event('input'));
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const a = animate.apply(this, args);
      if (this.matches('#history .board .card')) a.pause();
      return a;
    };
  });
  await page.click('#autoplay');
  await page.clock.runFor(6000);
  assert.equal(await page.inputValue('#seek'), '5');
  assert.equal(await page.innerText('#delta'), '翻牌');
  await stage.evaluate(el => el.getAnimations({subtree:true}).forEach(a => a.finish()));
  await page.clock.runFor(400);
  assert.equal(await page.inputValue('#seek'), '6');
  await page.click('#autoplay');
}

(async () => {
  const bin = process.env.POKERLAB_BIN || 'target/release/pokerlab' + (process.platform === 'win32' ? '.exe' : '');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('POKERLAB_')));
  const server = spawn(bin, ['--bind', '127.0.0.1:0'], {env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit']});
  let browser;
  try {
    await once(server, 'spawn');
    const [banner] = await once(server.stdout, 'data', {signal: AbortSignal.timeout(10000)});
    const base = String(banner).trim().split(/\s+/)[1];
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || undefined, headless: true});
    const errors = [];
    async function newPage(width, height) {
      const page = await browser.newPage({viewport: {width, height}, reducedMotion: 'reduce'});
      if (process.env.POKERLAB_WEB_OVERLAY === '1') {
        await page.route(/\/(?:table\.css|(?:table|app|replay)\.js)$/, route =>
          route.fulfill({path: 'apps/web' + new URL(route.request().url()).pathname}));
      }
      page.setDefaultTimeout(10000);
      page.on('pageerror', e => errors.push(e.message));
      return page;
    }
    const host = await newPage(1366, 768);
    await host.goto(base);
    await host.waitForSelector('#quick-seat:enabled');
    await checkSetup(host);
    await checkInvite(host, await newPage(320, 640), base);
    await checkShortcuts(host);
    await checkReplay(await newPage(320, 844), base);
    await checkReplayMotion(await newPage(390, 844), base);
    assert.deepEqual(errors, []);
    console.log('PASS table setup, exact buy-ins, invitation privacy, guarded shortcuts, motion speeds, navigation and decision pauses');
  } finally {
    await browser?.close();
    server.kill();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
