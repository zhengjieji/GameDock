// Start a fresh packaged server. All hands, actions and suggested plays come from it.
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');

const layout = (page) =>
  page
    .locator('#rack .group')
    .evaluateAll((list) =>
      list.map((g) => Array.from(g.querySelectorAll('[data-card]'), (el) => Number(el.dataset.card)))
    );

// Exercise clock controls and timeouts through a real user session.
async function clockAndTimeout(visit) {
  const phone = await visit(390, 844);
  const click = (action) =>
    phone
      .locator('[data-do="' + action + '"]')
      .first()
      .click();
  const read = () => phone.innerText('#clock-value');
  await phone.waitForSelector('#rack');
  await click('arrange');
  await phone.waitForSelector('[data-do=undo]:enabled');
  const organized = await layout(phone);
  assert.equal(await phone.locator('audio, [data-do=audio], [data-sound]').count(), 0);
  await phone.reload();
  await phone.waitForSelector('#rack');
  assert.deepEqual(await layout(phone), organized, 'refresh retains the exact arrangement');
  await phone.waitForFunction(() => !document.querySelector('#clock-value').textContent.endsWith(':00'));
  await click('settings');
  await phone.selectOption('#clock-setting', '5');
  await phone.waitForSelector('#turn-clock.urgent');
  await click('pause');
  await phone.waitForSelector('.pause-cover');
  const saved = await read();
  await phone.reload();
  await phone.waitForSelector('.pause-cover');
  await phone.waitForTimeout(1100);
  assert.equal(await read(), saved, 'pause persists through refresh and stops the clock');
  await phone.locator('.pause-cover [data-do=pause]').click();
  await phone.waitForSelector('.pause-cover', { state: 'detached' });
  await phone.waitForFunction(() => document.querySelectorAll('#rack [data-card]').length < 27);
  assert.match(await phone.innerText('#toast'), /超时/);
  await click('actions');
  assert.match(await phone.innerText('.log'), /超时/);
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
      const p = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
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
    await clockAndTimeout(visit);
    const p = await visit(1366, 850);
    const op = (action, page = p) => page.locator('[data-do="' + action + '"]').first();
    const click = async (action, page = p) => op(action, page).click();
    const see = async (selector) => p.waitForSelector(selector);
    const shot = async (name) => {
      if (!process.env.SHOTS) return;
      await fs.mkdir(process.env.SHOTS, { recursive: true });
      await p.screenshot({
        path: process.env.SHOTS + '/' + name + '.png',
        fullPage: true,
        animations: 'disabled',
      });
    };
    const cards = () =>
      p
        .locator('#rack [data-card]')
        .evaluateAll((els) => els.map((e) => Number(e.dataset.card)).sort((a, b) => a - b));
    const check = async () => {
      const issues = await p.evaluate(() => {
        const errors = [];
        if (document.documentElement.scrollWidth > window.innerWidth + 1)
          errors.push('document overflow');
        for (const el of document.querySelectorAll(
          '.desk,.bar,.controlbar,.player,.rack,.group-label,#hand-tools,nav'
        )) {
          const b = el.getBoundingClientRect();
          if (b.right > window.innerWidth + 1 || b.left < -1) errors.push(el.className);
        }
        const bounds = document.querySelector('#rack')?.getBoundingClientRect();
        if (bounds) {
          const rows = new Map();
          for (const pile of document.querySelectorAll('#rack .group')) {
            const key = pile.style.gridRow;
            rows.set(key, 1 + (rows.get(key) || 0));
          }
          if (Math.max(...rows.values()) - Math.min(...rows.values()) > 1) errors.push('uneven rows');
          const desk = document.querySelector('.desk');
          const control = document.querySelector('#controls');
          const tools = document.querySelector('#hand-tools');
          if (getComputedStyle(desk).backgroundColor !== 'rgba(0, 0, 0, 0)')
            errors.push('separate hand surface');
          if (
            control.getBoundingClientRect().bottom > bounds.top ||
            tools.getBoundingClientRect().top < bounds.bottom
          )
            errors.push('actions must be above cards and arrangement below');
          for (const card of document.querySelectorAll('[data-card]')) {
            const b = card.getBoundingClientRect();
            if (b.left < bounds.left - 1 || b.right > bounds.right + 1)
              errors.push([
                'card outside rack',
                window.innerWidth,
                b.left,
                b.right,
                bounds.left,
                bounds.right,
              ]);
          }
        }
        return errors;
      });
      assert.deepEqual(issues, []);
    };
    await see('#rack');
    await see('[data-do=hint]');
    assert.equal(await op('pass').isVisible(), false, 'cannot pass when leading');
    assert.equal(await p.locator('[data-do=train]').count(), 0);
    assert.equal(await p.locator('[data-do=pass]').count(), 0, 'the opening lead cannot pass');
    const hand = await cards();
    assert.equal(hand.length, 27);
    assert.equal(new Set(hand).size, 27);
    const preview = [
      [1366, 850],
      [1024, 768],
      [880, 1029],
      [844, 390],
      [667, 375],
      [768, 1024],
      [390, 844],
      [320, 724],
    ];
    for (const [width, height] of preview) {
      await p.setViewportSize({ width, height });
      await p.evaluate(
        () =>
          new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      );
      await check();
      if (width === 1366 || width === 390) await shot('initial-' + width);
    }
    await click('arrange');
    await see('[data-do="undo"]:enabled');
    assert.deepEqual(await cards(), hand);
    await check();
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
    assert.equal(await p.locator('#rack .fixed').count(), 1, 'only the two chosen cards are locked');
    const locked = await layout(p);
    const pair = [...picked].sort((a, b) => a - b);
    assert.deepEqual(await pinnedIDs(), pair);
    await click('modes');
    const oldRack = await p.locator('#rack').elementHandle();
    const arrangement = p.waitForResponse((r) => r.url().endsWith('/api/arrange'));
    await p.click('[data-mode="fewest"]');
    const response = await arrangement;
    assert.ok(response.ok(), await response.text());
    const request = response.request().postDataJSON();
    assert.equal(request.mode, 'fewest');
    assert.ok(
      pair.every((id) => !request.cards.includes(id)),
      'locked cards are not rearranged'
    );
    await oldRack.waitForElementState('hidden');
    assert.deepEqual(await pinnedIDs(), pair, 'the chosen pair stays together');
    assert.deepEqual(await cards(), hand);
    await check();
    await shot('locked');
    await click('undo');
    assert.deepEqual(await layout(p), locked, 'undo restores all stacks');
    assert.deepEqual(await pinnedIDs(), pair);
    await pinned.locator('[data-do=unlock]').click();
    assert.equal(await pinned.count(), 0);
    assert.deepEqual(await layout(p), locked, 'unlock changes no card positions');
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
    await click('arrange');
    await see('[data-do="undo"]:enabled');
    await shot('arranged');
    let n = 0;
    for (; n < 100; n++) {
      await see('.results, [data-do=hint]');
      if (await p.isVisible('.results')) break;
      await click('hint');
      await see('.coach');
      const move = await p.innerText('.coach');
      if (n === 1) await shot('in-play');
      const after = p.waitForResponse((r) => r.url().endsWith('/api/act'));
      if (move.includes('建议过牌')) await click('pass');
      else {
        await click('play');
        if (await p.isVisible('dialog.declare[open]')) await click('declare');
      }
      const response = await after;
      assert.ok(response.ok(), await response.text());
      await p.waitForFunction(
        () => !document.querySelector('.coach') || !!document.querySelector('.results')
      );
    }
    assert.ok(n > 1 && n < 100, 'a round must complete');
    await shot('end');
    await click('thisReview');
    await see('#jump');
    assert.equal(await p.locator('#jump option').count(), n);
    await click('forward');
    assert.equal(await p.inputValue('#jump'), '1');
    await p.selectOption('#jump', String(n - 1));
    const before = await cards();
    await see('.resultrow');
    await shot('review');
    await click('retry');
    assert.equal(await p.locator('.resultrow').count(), 0);
    assert.deepEqual(await cards(), before);
    if (await op('pass').isVisible()) await click('pass');
    else {
      await p
        .locator('#rack [data-card]')
        .first()
        .click({ position: { x: 5, y: 5 } });
      await click('play');
    }
    await see('.resultrow');
    assert.match(await p.innerText('.compare'), /重练/);
    await click('table');
    await click('next');
    await p.waitForFunction(() => document.querySelector('.score')?.textContent.includes('第 2 副'));
    for (let i = 0; i < 5; i++) {
      await see('.eligible, [data-do="play"]');
      if (await op('play').count()) break;
      await p
        .locator('.eligible')
        .first()
        .click({ position: { x: 6, y: 6 } });
      await click('exchange');
      await p.waitForSelector('.eligible', { state: 'hidden' });
    }
    await see('[data-do="play"]');
    console.log(
      'PASS layout, lock, reorder, undo, reload, ' + n + ' human decisions, review, retry and next deal'
    );
    await click('friends');
    await p.fill('#nickname', '房主');
    await click('create');
    await see('.invite strong');
    const invite = await p.innerText('.invite strong');
    const guest = await visit(390, 844, '#join=' + invite);
    await guest.fill('#nickname', '同伴');
    await guest.selectOption('#seat', '2');
    await click('join', guest);
    await p.getByText('同伴', { exact: true }).waitFor();
    await click('start');
    await see('#rack');
    await guest.waitForSelector('#rack');
    const mine = await cards();
    const theirs = await guest
      .locator('#rack [data-card]')
      .evaluateAll((nodes) => nodes.map((el) => Number(el.dataset.card)));
    assert.ok(mine.length > 0 && theirs.length > 0 && !mine.some((c) => theirs.includes(c)));
    assert.equal(await op('hint', guest).count(), 0);
    await guest.reload();
    await guest.waitForSelector('#rack');
    await click('settings', guest);
    await guest.locator('dialog [data-do="friends"]').click();
    assert.equal(await guest.innerText('dialog .invite strong'), invite);
    await guest.close();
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
