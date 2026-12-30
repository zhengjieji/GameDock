// Start a fresh packaged server. All hands, actions and suggested plays come from it.
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { checkSeats, checkPositions } = require('./table.cjs');

const layout = (page) =>
  page
    .locator('#rack .group')
    .evaluateAll((list) =>
      list.map((g) => Array.from(g.querySelectorAll('[data-card]'), (el) => Number(el.dataset.card)))
    );

async function checkTable(page, live = true) {
  const issues = await page.evaluate((live) => {
    const errors = [];
    const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
    const rack = rect('#rack');
    const piles = [...document.querySelectorAll('#rack .pile')].map((el) => el.getBoundingClientRect());
    for (let i = 1; i < piles.length; i++) {
      if (Math.abs(piles[i].bottom - piles[0].bottom) > 1 || piles[i].left <= piles[i - 1].left)
        errors.push(['hand must form one row', i, piles[i].left, piles[i].bottom, piles[0].bottom]);
    }
    for (const card of document.querySelectorAll('#rack [data-card]')) {
      const b = card.getBoundingClientRect();
      if (
        b.left < rack.left - 1 ||
        b.right > rack.right + 1 ||
        b.top < rack.top - 1 ||
        b.bottom > rack.bottom + 1
      )
        errors.push(['card outside rack', card.dataset.card, b.toJSON(), rack.toJSON()]);
    }

    const game = rect('#game');
    const { innerWidth: width, innerHeight: height } = window;
    if (game.width <= 0 || Math.abs((game.width * 9) / 16 - game.height) > 1)
      errors.push(['table must be 16:9', game.width, game.height]);
    if (Math.abs(game.left + game.right - width) > 2 || Math.abs(game.top + game.bottom - height) > 2)
      errors.push(['table must be centered', width, height, game.toJSON()]);
    if (game.left < -1 || game.right > width + 1 || game.top < -1 || game.bottom > height + 1)
      errors.push(['table outside viewport', width, height, game.toJSON()]);
    if (
      document.documentElement.scrollWidth > width + 1 ||
      document.documentElement.scrollHeight > height + 1
    )
      errors.push(['document overflow', width, height]);
    for (const el of document.querySelectorAll(
      '.desk,.bar,.controlbar,.player,.rack,.group-label,#hand-tools,nav'
    )) {
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height) continue;
      if (
        b.right > game.right + 1 ||
        b.left < game.left - 1 ||
        b.bottom > game.bottom + 1 ||
        b.top < game.top - 1
      )
        errors.push(['outside table', el.className || el.id, b.toJSON(), game.toJSON()]);
    }
    if (rect('#controls').bottom > rack.top + 1 || rect('#hand-tools').top < rack.bottom - 1)
      errors.push('actions must be above cards and arrangement below');
    if (!live) {
      const rows = [...document.querySelectorAll('.compare .resultrow')];
      for (const row of rows) {
        const b = row.getBoundingClientRect();
        if (b.bottom > rect('.decision').top + 1 || row.scrollWidth > row.clientWidth + 1)
          errors.push(['card comparison overflow', row.outerHTML.slice(0, 60), b.toJSON()]);
      }
      return errors;
    }
    const seats = [...document.querySelectorAll('.felt .player')];
    if (seats.length !== 3 || seats.some((el) => !el.getBoundingClientRect().width))
      errors.push('all three other seats must be visible');
    const regions = seats.map((seat) => [seat.className, seat.getBoundingClientRect()]);
    for (const el of document.querySelectorAll('.felt .timing,.felt .center,.desk .caption')) {
      if (el.classList.contains('caption')) {
        // The caption spans the table. Only the centered text occupies space.
        const range = document.createRange();
        range.selectNodeContents(el);
        for (const line of range.getClientRects()) regions.push(['caption', line]);
      } else regions.push([el.className, el.getBoundingClientRect()]);
    }
    for (const [i, [name, a]] of regions.entries()) {
      for (const [other, b] of regions.slice(i + 1)) {
        if (name === other) continue;
        const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (dx > 1 && dy > 1) errors.push(['overlap', name, other, a.toJSON(), b.toJSON()]);
      }
    }
    return errors;
  }, live);
  assert.deepEqual(issues, []);
}

async function screenshot(page, name) {
  if (!process.env.SHOTS) return;
  await fs.mkdir(process.env.SHOTS, { recursive: true });
  await page.screenshot({
    path: process.env.SHOTS + '/' + name + '.png',
    fullPage: true,
    animations: 'disabled',
  });
}

async function rotateAndFullscreen(visit, audioCalls) {
  const phone = await visit(390, 844);
  await phone.waitForSelector('#rotate strong');
  assert.match(await phone.innerText('#rotate strong'), /横屏/);
  assert.equal(await phone.isVisible('#game'), false);
  await screenshot(phone, 'rotate');
  assert.deepEqual(audioCalls, [], 'silent orientation prompt');
  await phone.setViewportSize({ width: 844, height: 390 });
  await phone.waitForSelector('#rotate', { state: 'hidden' });
  await phone.tap('[data-do=solo]');
  await phone.waitForSelector('#rack');
  await checkTable(phone);
  const hand = await layout(phone);
  const enter = '#live-bar [data-do=fullscreen][aria-label="全屏"]';
  const exit = '#live-bar [data-do=fullscreen][aria-label="退出全屏"]';
  await phone.tap(enter);
  await phone.waitForFunction(() => document.fullscreenElement === document.documentElement);
  await phone.waitForSelector(exit);
  await checkTable(phone);
  await screenshot(phone, 'fullscreen');
  await phone.tap(exit);
  await phone.waitForFunction(() => document.fullscreenElement === null);
  await phone.waitForSelector(enter);
  await checkTable(phone);
  assert.deepEqual(await layout(phone), hand, 'fullscreen changes preserve the hand');
  console.log('PASS silent portrait prompt, landscape, native fullscreen entry and exit');
  return phone;
}

// Exercise clock controls and timeouts through a real user session.
async function clockAndTimeout(phone, visit) {
  const click = (action) =>
    phone
      .locator('[data-do="' + action + '"]')
      .first()
      .tap();
  const read = () => phone.innerText('#clock-value');
  await click('arrange');
  await phone.waitForSelector('[data-do=undo]:enabled');
  const organized = await layout(phone);
  await checkTable(phone);
  assert.equal(await phone.locator('audio, [data-do=audio], [data-sound]').count(), 0);
  await phone.reload();
  await phone.waitForSelector('#rack');
  await checkTable(phone);
  assert.deepEqual(await layout(phone), organized, 'refresh retains the exact arrangement');
  assert.equal(await read(), '不限时');
  await click('settings');
  assert.equal(await phone.locator('#dialog-clock').count(), 0, 'unlimited games have no countdown');
  await phone.selectOption('#clock-setting', '5');
  await phone.waitForSelector('#turn-clock.urgent');
  await phone.waitForSelector('#clock-value.urgent');
  assert.match(await read(), /^[1-5]s$/);
  await click('pause');
  await phone.waitForSelector('.pause-cover');
  const saved = await read();
  await phone.reload();
  await phone.waitForSelector('.pause-cover');
  await phone.waitForTimeout(1100);
  assert.equal(await read(), saved, 'pause persists through refresh and stops the clock');
  await phone.locator('.pause-cover [data-do=pause]').tap();
  await phone.waitForSelector('.pause-cover', { state: 'detached' });
  await click('modes');
  await phone.waitForSelector('#strategies');
  const timers = require('./timed-play.cjs');
  await timers.checkCountdown(phone);
  await screenshot(phone, 'timed-plan');
  await phone.waitForFunction(() => document.querySelectorAll('#rack [data-card]').length < 27);
  assert.equal(await phone.locator('dialog[open]').count(), 0, 'timeout must dismiss plans');
  assert.match(await phone.innerText('#toast'), /超时/);
  await checkTable(phone);
  await click('actions');
  assert.match(await phone.innerText('.log'), /超时/);
  await timers.checkTimedPass(visit, screenshot);
  await phone.close();
  console.log('PASS saved hand, clock, pause, refresh, resume and timeout');
}

(async () => {
  const service = spawn(process.argv[2], ['--bind', '127.0.0.1:0'], { windowsHide: true });
  let browser;
  const errors = [];
  const audioCalls = [];
  try {
    const origin = String((await once(service.stdout, 'data'))[0])
      .trim()
      .split(/\s+/)[1];
    browser = await chromium.launch({
      executablePath: process.env.CHROME_BIN || undefined,
      headless: true,
    });
    async function visit(width, height, hash = '') {
      const p = await browser.newPage({
        viewport: { width, height },
        isMobile: width <= 960,
        hasTouch: width <= 960,
        reducedMotion: 'reduce',
      });
      p.setDefaultTimeout(8000);
      p.on('pageerror', (e) => errors.push(String(e)));
      // Observe every navigation, including reloads, from before the first application script.
      await p.exposeFunction('recordAudioCall', (name) => audioCalls.push(name));
      await p.addInitScript(() => {
        for (const name of ['AudioContext', 'webkitAudioContext']) {
          if (!window[name]) continue;
          window[name] = new Proxy(window[name], {
            construct(target, args) {
              window.recordAudioCall(name);
              return Reflect.construct(target, args);
            },
          });
        }
        if (window.speechSynthesis) {
          const speak = speechSynthesis.speak.bind(speechSynthesis);
          speechSynthesis.speak = (line) => {
            window.recordAudioCall('speechSynthesis.speak');
            return speak(line);
          };
        }
        document.addEventListener('play', () => window.recordAudioCall('media playback'), true);
      });
      await p.goto(origin + hash);
      return p;
    }
    await require('./motion.cjs').checkMotion(visit, origin);
    await checkSeats(visit, screenshot);
    await require('./flush.cjs')(await visit(844, 390), origin, screenshot);
    await require('./assistance.cjs').checkAssistance(visit, screenshot);
    const phone = await rotateAndFullscreen(visit, audioCalls);
    await clockAndTimeout(phone, visit);
    await require('./autoplay.cjs').checkAutoplay(visit, screenshot);
    await require('./exchange-layout.cjs').checkExchangeLayout(visit, screenshot, checkTable);
    await require('./finish.cjs').checkFinish(visit, screenshot);
    const p = await visit(1366, 850);
    const op = (action, page = p) => page.locator('[data-do="' + action + '"]').first();
    const click = async (action, page = p) => op(action, page).click();
    const see = async (selector) => p.waitForSelector(selector);
    const shot = (name) => screenshot(p, name);
    const cards = () =>
      p
        .locator('#rack [data-card]')
        .evaluateAll((els) => els.map((e) => Number(e.dataset.card)).sort((a, b) => a - b));
    await see('.portal');
    await shot('lobby');
    await p.selectOption('#level', '12');
    await see('.map-level [aria-label^=Q]');
    await p.click('[data-entry=create]');
    await p.fill('#nickname', '陈一');
    await p.selectOption('#level', '11');
    await p.click('[data-entry=join]');
    assert.equal(await p.inputValue('#nickname'), '陈一');
    await p.fill('#code', 'abc234');
    await p.click('[data-position="2"]');
    await p.click('[data-entry=create]');
    assert.equal(await p.inputValue('#level'), '11');
    await p.click('[data-entry=join]');
    assert.equal(await p.inputValue('#code'), 'ABC234');
    assert.equal(await p.inputValue('#seat'), '2');
    assert.equal(
      await p.locator('[data-position="2"]').evaluate((el) => getComputedStyle(el).color),
      'rgb(20, 45, 49)'
    );
    await shot('join');
    await p.click('[data-entry=solo]');
    assert.equal(await p.inputValue('#level'), '12');
    await p.selectOption('#level', '2');
    await click('solo');
    await see('#rack');
    await see('[data-do=hint]');
    assert.equal(await op('pass').isDisabled(), true, 'cannot pass when leading');
    assert.equal(await p.locator('.felt .seat-meta span').count(), 0, 'no live counts for other seats');
    const slots = await checkPositions(p);
    assert.equal(await p.locator('[data-do=train]').count(), 0);
    assert.equal(await p.locator('[data-do=pass]:enabled').count(), 0, 'the opening lead cannot pass');
    const hand = await cards();
    assert.equal(hand.length, 27);
    assert.equal(new Set(hand).size, 27);
    const preview = [
      [1366, 850],
      [1024, 768],
      [880, 1029],
      [844, 390],
      [667, 375],
    ];
    for (const [width, height] of preview) {
      await p.setViewportSize({ width, height });
      await p.evaluate(
        () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      );
      await checkTable(p);
      await shot('initial-' + width);
    }
    await click('arrange');
    await see('[data-do="undo"]:enabled');
    assert.deepEqual(await cards(), hand);
    await checkTable(p);
    // Pin two cards from different stacks of this deal. Match physical IDs even in a double deck.
    const arranged = await layout(p);
    const picked = [arranged[0][0], arranged.at(-1)[0]];
    const selector = (id) => '[data-card="' + id + '"]';
    const pinned = p.locator('#rack .fixed').filter({ has: p.locator(selector(picked[0])) });
    const pinnedIDs = () =>
      pinned
        .locator('[data-card]')
        .evaluateAll((els) => els.map((el) => Number(el.dataset.card)).sort((a, b) => a - b));
    for (const id of picked) {
      await p.locator(selector(id)).click({ position: { x: 8, y: 7 } });
    }
    assert.equal(await p.locator('#rack [data-card][aria-pressed=true]').count(), 2);
    await click('lock');
    await pinned.waitFor();
    await checkTable(p);
    assert.equal(await p.locator('#rack .fixed').count(), 1, 'only the two chosen cards are locked');
    const locked = await layout(p);
    const snapshot = () => p.evaluate(() => ({ groups, depth: snapshots.length }));
    const beforePlan = await snapshot();
    const pair = [...picked].sort((a, b) => a - b);
    assert.deepEqual(await pinnedIDs(), pair);
    await click('modes');
    await p.click('[data-mode="control"]');
    assert.deepEqual(await cards(), hand);
    await p.keyboard.press('Escape');
    await p.waitForFunction(() => !preview);
    assert.deepEqual(await layout(p), locked, 'Cancel restores exact hand layout');
    const arrangement = p.waitForResponse((r) => r.url().endsWith('/api/arrange'));
    await click('modes');
    await p.click('[data-mode="fewest"]');
    await shot('plan');
    assert.equal(
      await p.locator('#strategies [aria-pressed="true"]').getAttribute('data-mode'),
      'fewest'
    );
    assert.match(await p.innerText('#metrics'), /小单/);
    await click('apply-plan');
    const response = await arrangement;
    assert.ok(response.ok(), await response.text());
    const request = response.request().postDataJSON();
    assert.equal(request.compare, true);
    assert.equal(await p.evaluate(() => get('mode')), 'fewest');
    assert.deepEqual(
      request.locked.map((group) => group.sort((a, b) => a - b)),
      [pair]
    );
    assert.deepEqual(request.played, []);
    assert.ok(
      pair.every((id) => !request.cards.includes(id)),
      'locked cards are not rearranged'
    );

    assert.deepEqual(await pinnedIDs(), pair, 'the chosen pair stays together');
    assert.deepEqual(await cards(), hand);
    await checkTable(p);
    await shot('locked');
    // Card positions alone cannot detect a change from a rank pile to a declared play.
    const applied = await snapshot();
    if (JSON.stringify(applied.groups) !== JSON.stringify(beforePlan.groups)) {
      assert.equal(applied.depth, beforePlan.depth + 1);
      await click('undo');
    }
    assert.deepEqual(await snapshot(), beforePlan, 'undo also restores declarations and lock state');
    assert.deepEqual(await layout(p), locked, 'undo restores all stacks');
    await checkTable(p);
    assert.deepEqual(await pinnedIDs(), pair);
    await pinned.locator('[data-do=unlock]').click();
    assert.equal(await pinned.count(), 0);
    assert.deepEqual(await layout(p), locked, 'unlock changes no card positions');
    await checkTable(p);
    await click('undo');
    assert.deepEqual(await pinnedIDs(), pair, 'undo restores the lock');
    await click('undo');
    assert.deepEqual(await layout(p), arranged, 'undo restores the original arrangement');
    assert.equal(await p.locator('.fixed').count(), 0);
    await p.setViewportSize({ width: 1366, height: 850 });
    await p.reload();
    await see('#rack');
    assert.deepEqual(await cards(), hand);
    await p.selectOption('#pace', '150');
    await p.waitForSelector('#pace option[value="150"]:checked', { state: 'attached' });
    const arrangedAgain = p.waitForResponse((r) => r.url().endsWith('/api/arrange'));
    await click('arrange');
    const again = await arrangedAgain;
    assert.equal(again.request().postDataJSON().mode, 'fewest');
    const expected = (await again.json()).groups.map((g) => g.cards);
    await p.waitForFunction(
      (plan) => JSON.stringify(plan) === JSON.stringify(groups.map((g) => g.cards)),
      expected
    );
    assert.deepEqual(await layout(p), expected);
    await checkTable(p);
    await shot('arranged');
    let n = 0;
    let unseen;
    const singleAt = async (id) => {
      await p.locator('#rack [data-card="' + id + '"]').click({ position: { x: 5, y: 5 } });
      await see('[data-do="play"]:enabled');
      await click('play');
    };
    let checkedClose = false;
    let captured = false;
    for (; n < 100; n++) {
      await see('.round-showdown, [data-do=hint]');
      if (await p.isVisible('.round-showdown')) break;
      await click('hint');
      await see('.actions[data-hint]');
      await checkTable(p);
      const move = await p.getAttribute('.actions[data-hint]', 'data-hint');
      assert.equal(await p.innerText('.decision .caption'), '', 'no text or reasons in live hints');
      assert.deepEqual(
        await p.evaluate(() => selected),
        await p.evaluate(() => coach[hintIndex].play?.cards ?? []),
        'keep the exact physical cards selected by the server'
      );
      if (move === 'pass') {
        assert.equal(await p.locator('[data-do=pass].primary:enabled').count(), 1);
        assert.equal(await p.locator('#rack [aria-pressed=true]').count(), 0);
      }
      await checkPositions(p, slots);
      if (!checkedClose && (await op('hint').innerText()) === '收起') {
        await click('hint');
        assert.equal(await p.locator('.actions[data-hint]').count(), 0);
        await click('hint');
        await see('.actions[data-hint]');
        assert.equal(await p.getAttribute('.actions[data-hint]', 'data-hint'), move);
        checkedClose = true;
      }
      if (!captured && (await p.locator('.out .face').count()) >= 5 && (await cards()).length >= 15) {
        await shot('current-table');
        captured = true;
      }
      if (n === 1) await shot('in-play');
      const after = p.waitForResponse((r) => r.url().endsWith('/api/act'));
      if (!n) {
        const others = await p.evaluate(() =>
          room.hand.filter(
            (c) => !coach.some((x) => x.play?.cards.length === 1 && rank(x.play.cards[0]) === rank(c))
          )
        );
        unseen = others.find((c) => c % 54 !== others[0] % 54);
        await click('clear');
        await singleAt(others[0]);
      } else if (move === 'pass') await click('pass');
      else {
        await click('play');
        if (await p.isVisible('dialog.declare[open]')) await click('declare');
      }
      const response = await after;
      assert.ok(response.ok(), await response.text());
      await p.waitForFunction(
        () => !document.querySelector('.actions[data-hint]') || !!document.querySelector('.round-showdown')
      );
    }
    assert.ok(n > 1 && n < 100, 'a round must complete');
    await shot('end');
    assert.equal(await p.locator('.results').count(), 0);
    assert.equal(await p.locator('.end-seat').count(), 4);
    assert.deepEqual(
      await p.evaluate(() => room.end_hands.map((_, i) =>
        document.querySelectorAll('[data-seat="' + i + '"] .remaining .face').length)),
      await p.evaluate(() => room.end_hands.map((h) => h.length))
    );
    assert.equal(await p.innerText('[data-do=thisReview]'), '四家回放');
    assert.equal(await p.innerText('[data-do=focus-review]'), '出牌对比');
    await click('focus-review');
    assert.equal(await p.inputValue('#jump'), '0');
    assert.match(await p.innerText('#jump option:checked'), /与 AI 不同/);
    assert.match(await p.innerText('.compare'), /实际出牌[\s\S]*AI 建议/);
    assert.equal(await p.innerText('[data-do=retry]'), '重新出牌');
    assert.equal(await p.innerText('[data-do=alternatives]'), '出牌方案');
    assert.ok(await p.evaluate(() => room.paused && room.next_in_ms > 0));
    await p.locator('.reviewbar [data-do=table]').click();
    await click('thisReview');
    await see('.four-hands');
    const paused = await p.evaluate(() => room.paused && room.next_in_ms);
    assert.ok(paused && paused <= 10000);
    await require('./replay.cjs').checkReplay(p, screenshot);
    await click('analyze');
    await see('#jump');
    assert.equal(await p.locator('#jump option').count(), n);
    assert.equal(
      await p.locator('.resultrow').count(),
      3,
      'show the chosen and recommended leads side by side'
    );
    assert.ok(
      await p
        .locator('.compare .face b')
        .evaluateAll((els) =>
          els.every((el) => getComputedStyle(el).color === getComputedStyle(el.closest('.face')).color)
        ),
      'ranks must inherit suit color'
    );
    await checkTable(p, false);
    assert.deepEqual(await layout(p), expected, 'restore actual layout from the turn');
    await p.locator('.resultrow.recommended').click();
    assert.equal(
      await p.locator('#rack [aria-pressed=true]').count(),
      await p.locator('.recommended .face').count()
    );
    const reason = await p.evaluate(() => replay.entry.advice[replay.index][0].reason);
    assert.ok(reason && (await p.innerText('.decision .caption')).includes(reason), 'review shows the reason');
    await shot('review-start');
    for (const part of ['chosen', 'best']) {
      await p.click('[data-part="' + part + '"]');
      const line = await p.evaluate(
        (key) => (key === 'chosen' ? replay.assessment : replay.entry.advice[replay.index][0]),
        part
      );
      assert.deepEqual(
        await layout(p),
        line.groups.map((g) => g.cards)
      );
      assert.equal(line.groups.length, line.plan.turns);
      assert.ok(await p.locator('#rack').evaluate((r) => r.inert));
      await checkTable(p, false);
    }
    await shot('review-rest');
    await p.keyboard.press('Escape');
    assert.deepEqual(
      await layout(p),
      expected,
      'restore the editable original after comparing remainders'
    );
    await click('retry');
    const evaluated = p.waitForResponse((r) => r.url().endsWith('/api/remaining'));
    await singleAt(unseen);
    const remaining = await evaluated;
    assert.equal(remaining.request().postDataJSON().cards.length, 26);
    await see('.compare');
    assert.match(await p.innerText('.compare'), /重新出牌[\s\S]*难出的单张/);
    await p.click('[data-part="chosen"]');
    assert.deepEqual(
      await layout(p),
      (await remaining.json()).groups.map((g) => g.cards)
    );
    await p.click('[data-part=""]');
    await click('forward');
    assert.equal(await p.inputValue('#jump'), '1');
    await p.keyboard.press('ArrowLeft');
    assert.equal(await p.inputValue('#jump'), '0');
    await click('scene');
    await see('.felt');
    await checkTable(p);
    await click('actions');
    assert.match(await p.innerText('dialog'), /还没有人出牌/);
    await p.locator('dialog [data-do=close]').click();
    await click('scene');
    await click('alternatives');
    await see('.variation-list');
    await p.locator('dialog [data-do=close]').click();
    await p.selectOption('#jump', String(n - 1));
    const before = await cards();
    await see('.resultrow');
    const shortcut = p.locator('[data-do=difference]');
    assert.equal(await shortcut.innerText(), '对比第 1 步');
    await shortcut.click();
    assert.equal(await p.inputValue('#jump'), '0');
    await p.selectOption('#jump', String(n - 1));
    await checkTable(p, false);
    await shot('review');
    await p.setViewportSize({ width: 667, height: 375 });
    await checkTable(p, false);
    await shot('review-phone');
    await click('retry');
    assert.equal(await p.locator('.resultrow').count(), 0);
    assert.deepEqual(await cards(), before);
    await checkTable(p);
    assert.equal(await p.locator('.recommended,.compare,[data-do=alternatives]').count(), 0);
    if (await op('pass').isVisible()) await click('pass');
    else {
      await p
        .locator('#rack [data-card]')
        .first()
        .click({ position: { x: 5, y: 5 } });
      await click('play');
    }
    await see('.resultrow');
    assert.match(await p.innerText('.compare'), /重新出牌/);
    await checkTable(p, false);
    assert.equal(await p.evaluate(async () => (await api('state',auth)).next_in_ms),paused);
    await p.locator('.reviewbar [data-do=table]').click();
    await see('.round-showdown [data-do=next] .deal-clock');
    assert.ok(await p.evaluate(() => !room.paused && room.next_in_ms > 0));
    await p.setViewportSize({ width: 1366, height: 850 });
    await shot('solo-next');
    await p.waitForFunction(() => document.querySelector('.score')?.textContent.includes('第 2 副'), null, {timeout:15000});
    for (let i = 0; i < 5; i++) {
      await see('.eligible, [data-do="play"]');
      await checkTable(p);
      if (await op('play').count()) break;
      await p
        .locator('.eligible')
        .first()
        .click({ position: { x: 6, y: 6 } });
      await click('exchange');
      await p.waitForSelector('.eligible', { state: 'hidden' });
    }
    await see('[data-do="play"]');
    await checkTable(p);
    console.log(
      'PASS layout, lock, reorder, undo, reload, ' + n + ' human decisions, review, retry and next deal'
    );
    assert.ok(await p.locator('#friends').isVisible(), 'desktop friend entry in the header');
    await p.close();
    const host = await visit(844, 390);
    await host.tap('[data-entry="create"]');
    await host.fill('#nickname', '房主');
    await host.tap('[data-do="create"]');
    await host.waitForSelector('.invite strong');
    const invite = await host.innerText('.invite strong');
    const guest = await visit(667, 375, '#join=' + invite);
    await guest.fill('#nickname', '同伴');
    await guest.tap('[data-position="2"]');
    assert.equal(await guest.inputValue('#seat'), '2');
    await guest.fill('#code', '');
    await guest.locator('#code').evaluate((el, code) => {
      const data = new DataTransfer();
      data.setData('text/plain', 'http://127.0.0.1/#join=' + code.toLowerCase());
      el.dispatchEvent(
        new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data })
      );
    }, invite);
    assert.equal(await guest.inputValue('#code'), invite);
    await guest.tap('[data-do="join"]');
    await host.getByText('同伴', { exact: true }).waitFor();
    await screenshot(host, 'waiting');
    await host.tap('[data-do="start"]');
    await host.waitForSelector('#rack');
    await guest.waitForSelector('#rack');
    await checkTable(host);
    await checkTable(guest);
    const mine = (await layout(host)).flat();
    const theirs = (await layout(guest)).flat();
    assert.ok(mine.length > 0 && theirs.length > 0 && !mine.some((c) => theirs.includes(c)));
    await host.waitForFunction(() => room.humans[room.turn]);
    const actor = await host.evaluate(() => room.turn === room.me) ? host : guest;
    await actor.waitForSelector('[data-do=hint]');
    await op('hint', actor).tap();
    await actor.waitForSelector('.actions[data-hint]');
    assert.equal(await actor.innerText('.decision .caption'), '');
    assert.ok(await actor.evaluate(() => eqCards(selected, coach[hintIndex].play?.cards || [])));
    assert.equal(await op('hint', actor === host ? guest : host).count(), 0);
    await guest.reload();
    await guest.waitForSelector('#rack');
    await checkTable(guest);
    await guest.tap('[data-do="settings"]');
    await guest.tap('dialog [data-do="friends"]');
    assert.equal(await guest.innerText('dialog .invite strong'), invite);
    await guest.close();
    await host.close();
    assert.deepEqual(errors, []);
    assert.deepEqual(audioCalls, [], 'no audio during play, review or timed turns');
    console.log('PASS separate friend seats, live updates, AI fill, private cards, reload');
  } finally {
    await browser?.close();
    service.kill();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
