// Start a fresh packaged server. All hands, actions and suggested plays come from it.
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');

// Exercise clock controls and timeouts through a real user session.
async function clockAndAudio(visit) {
  const phone = await visit(390, 844);
  const click = (action) =>
    phone
      .locator('[data-do="' + action + '"]')
      .first()
      .click();
  const read = () => phone.innerText('#clock-value');
  const layout = () =>
    phone
      .locator('#rack .group')
      .evaluateAll((list) =>
        list.map((g) => Array.from(g.querySelectorAll('[data-card]'), (el) => Number(el.dataset.card)))
      );
  await phone.waitForSelector('#rack');
  await click('arrange');
  await phone.waitForSelector('[data-do=undo]:enabled');
  const organized = await layout();
  await click('audio');
  await phone.locator('[data-sound=effects]').uncheck();
  await phone.locator('[data-sound=voice]').uncheck();
  await phone.locator('#volume').press('Home');
  await phone.locator('#volume').press('ArrowRight');
  assert.equal(await phone.innerText('#volume-label'), '1%');
  await phone.locator('dialog [data-do=close]').first().click();
  await phone.reload();
  await phone.waitForSelector('#rack');
  assert.deepEqual(await layout(), organized, 'refresh retains the exact arrangement');
  await click('audio');
  assert.equal(await phone.isChecked('[data-sound=voice]'), false);
  assert.equal(await phone.isChecked('[data-sound=effects]'), false);
  assert.equal(await phone.inputValue('#volume'), '1');
  await phone.locator('[data-sound=voice]').check();
  await click('listen');
  await phone.locator('dialog [data-do=close]').first().click();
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
  console.log('PASS saved hand, sound toggles, clock, pause, refresh, resume and timeout');
}

(async () => {
  const service = spawn(process.argv[2], ['--bind', '127.0.0.1:0'], { windowsHide: true });
  let browser;
  const errors = [];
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
      await p.goto(origin + hash);
      return p;
    }
    await clockAndAudio(visit);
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
    const hand = await cards();
    assert.equal(hand.length, 27);
    assert.equal(new Set(hand).size, 27);
    const preview = [
      [1366, 850],
      [1024, 768],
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
    await click('train');
    await click('sample');
    await see('[data-card="40"]');
    const sample = await cards();
    assert.equal(sample.length, 12);
    // Select three queens and a wild to lock a bomb.
    for (const id of [40, 41, 43, 2]) {
      await p.locator('[data-card="' + id + '"]').click({ position: { x: 8, y: 7 } });
    }
    await click('lock');
    await see('.fixed');
    await click('modes');
    await p.click('[data-mode="fewest"]');
    await see('[data-do="compare"]');
    assert.equal(await p.locator('.group').count(), 3);
    assert.equal(await p.locator('.fixed [data-card]').count(), 4);
    assert.deepEqual(await cards(), sample);
    await shot('locked');
    await click('table');
    assert.deepEqual(await cards(), hand);
    await click('train');
    assert.deepEqual(await cards(), sample);
    await see('.fixed');
    await click('undo');
    await click('undo');
    assert.equal(await p.locator('.fixed').count(), 0);
    await click('arrange');
    await see('[data-do="compare"]');
    assert.equal(await p.locator('.group').count(), 3);
    assert.match(await p.innerText('.caption'), /最少 3/);
    await click('edit');
    await click('clear-all');
    await p.click('[data-pick="52"]');
    await p.click('[data-pick="52"]');
    await click('use-hand');
    assert.deepEqual(await cards(), [52, 106]);
    await click('table');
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
      await see('.results, .hero.turn');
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
    if (await op('pass').isEnabled()) await click('pass');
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
      await see('.hero.turn, [data-do="play"]');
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
    assert.equal(await guest.innerText('#friends'), invite);
    await guest.close();
    assert.deepEqual(errors, []);
    console.log('PASS separate friend seats, live updates, AI fill, private cards, reload');
  } finally {
    await browser?.close();
    service.kill();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
