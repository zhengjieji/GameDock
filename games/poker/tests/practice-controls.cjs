'use strict';
// Exercise the embedded trainer against a local solver. Only the deal is seeded.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {chromium} = require('playwright');

const bin = process.env.POKERLAB_BIN || 'target/release/pokerlab' + (process.platform === 'win32' ? '.exe' : '');

(async () => {
  const server = spawn(bin, ['--bind', '127.0.0.1:0'], {windowsHide: true});
  let browser;
  try {
    const [line] = await once(server.stdout, 'data');
    const url = String(line).trim().split(/\s+/)[1] + '/practice';
    browser = await chromium.launch({headless: true, executablePath: process.env.CHROME_BIN || undefined});
    const errors = [];
    const p = await browser.newPage({viewport: {width: 1360, height: 900}, reducedMotion: 'reduce', hasTouch: true});
    p.on('pageerror', error => errors.push(error.message));
    await p.addInitScript(() => { Math.random = () => 0; });
    const draw = value => p.evaluate(v => { Math.random = () => v; }, value);
    const read = selector => p.locator(selector).innerText();
    const score = () => read('#session-stats');
    const hand = () => p.locator('.pr-table').getAttribute('data-hand');

    async function blind(mode = 'action') {
      const input = mode === 'action' ? '[data-answer]' : '[data-frequency]';
      await p.waitForSelector(input + ':visible, .pr-failure:visible');
      if (await p.isVisible('.pr-failure')) throw Error(await read('.pr-failure'));
      assert.equal(await p.locator('[data-exercise][aria-pressed=true]').getAttribute('data-exercise'), mode);
      assert.equal(await p.locator('.pr-back').count(), 2);
      assert.equal(await p.locator('[data-result],[data-loss],[data-policy-main],[data-choice-share],[data-mix-result],.is-best').count(), 0);
      assert.doesNotMatch(await read('#feedback'), /最高 EV|推荐行动|EV 损失|常用打法/);
      return [await hand(), await read('.pr-board'), await p.locator('.pr-table').getAttribute('data-node')];
    }

    await p.goto(url);
    const first = await blind();
    assert.equal(first[0], 'AsAd');
    assert.ok(await p.isHidden('#practice-config'));
    await p.click('#practice-settings');
    assert.ok(await p.isVisible('#entry'));
    await p.keyboard.press('Escape');
    assert.equal(await p.getAttribute('#practice-settings', 'aria-expanded'), 'false');
    await p.goto(url+'#flops');
    await p.waitForSelector('#pack-dialog:visible');
    await p.click('#pack-close');
    await p.waitForFunction(()=>!location.hash);
    assert.deepEqual(await blind(),first,'closing the picker must retain the current question');
    assert.equal(await read('.pr-prompt h2'), '一对 A');
    const empty = await score();
    assert.match(empty, /首答题数\s*0/);
    await draw(0.99);
    await p.click('#pr-skip');
    const second = await blind();
    assert.notDeepEqual(second, first);
    assert.equal(await score(), empty);
    assert.ok(await p.isDisabled('#mistakes'));

    // A mode switch keeps an unseen hand. Skipping it clears the draft.
    await p.click('[data-exercise="frequency"]');
    assert.deepEqual(await blind('frequency'), second);
    const mixEmpty = await score();
    assert.match(mixEmpty, /频率首答\s*0/);
    await p.fill('[data-frequency="0"]', '80');
    await draw(0);
    await p.click('#pr-skip');
    const third = await blind('frequency');
    assert.notDeepEqual(third, second);
    assert.ok(await p.locator('[data-frequency]').evaluateAll(inputs => inputs.every(input => input.value === '')));
    assert.equal(await score(), mixEmpty);
    await p.click('[data-exercise="action"]');
    assert.deepEqual(await blind(), third);

    // Loading again must leave the skipped opening deal eligible for a first answer.
    await p.reload();
    assert.deepEqual(await blind(), first);
    assert.equal(await score(), empty);
    const actions = p.locator('[data-answer]');
    const last = await actions.count() - 1;
    assert.ok(last > 0);
    await actions.first().focus();
    for (const [key, index] of [['ArrowLeft', last], ['ArrowRight', 0], ['ArrowDown', 1], ['ArrowUp', 0],
      ['Shift+ArrowDown', 0], ['ArrowUp', last]]) {
      await p.keyboard.press(key);
      assert.equal(await p.locator('[data-answer]:focus').getAttribute('data-answer'), String(index), key);
    }
    assert.deepEqual(await blind(), first);
    assert.equal(await score(), empty);
    await p.keyboard.press('Enter');
    assert.equal(await p.locator('[data-result].is-choice').getAttribute('data-result'), String(last));
    assert.equal(await p.locator('#pr-skip').count(), 0);
    const scored = await score();
    assert.match(scored, /首答题数\s*1/);
    await p.click('#retry');
    assert.deepEqual(await blind(), first);
    assert.equal(await p.locator('#pr-skip').count(), 0);
    await actions.first().press('Space');
    await p.waitForSelector('[data-result="0"].is-choice');
    assert.equal(await score(), scored);
    await p.reload();
    await blind();
    await draw(0.99);
    await p.click('#pr-skip');
    await blind();
    assert.equal(await score(), scored);

    // Measure before tapping. Playwright's automatic scrolling could otherwise
    // hide a regression that places the choices below the phone viewport.
    await draw(0);
    for (const [width, board, label] of [
      [390, '2c 3d 4h', '一对 A'],
      [320, '9c 9d 9h 9s', '四条 9'],
      [390, 'As 2c 3d 4h 5s', '5 高顺子'],
      [320, 'As Ks Qs Js Ts', '皇家同花顺'],
    ]) {
      await p.setViewportSize({width, height: 755});
      await p.tap('#practice-settings');
      await p.tap('#pick-board');
      await p.tap('[data-source="fixed"]');
      await p.fill('#board-input', board);
      await p.tap('#board-apply');
      await blind();
      await p.tap('#practice-settings');
      assert.equal(await p.locator('.pr-board .pr-card:not(.pr-slot)').count(), board.split(' ').length);
      assert.equal(await read('.pr-prompt h2'), label, board);
      assert.ok(await p.evaluate(() => {
        const visible = [...document.querySelectorAll('.pr-hero, .pr-middle, [data-answer]')].every(el => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && box.height > 0 && box.left >= 0 && box.top >= 0 &&
            box.right <= innerWidth && box.bottom <= innerHeight;
        });
        return visible && document.documentElement.scrollWidth <= innerWidth;
      }), 'Cards and controls must fit at ' + width + 'px on ' + board);
    }
    await actions.last().tap();
    await p.waitForSelector('[data-result].is-choice');
    const ev = (await p.locator('[data-result] b').allInnerTexts()).map(Number);
    assert.ok(ev.length >= 2 && ev.every(Number.isFinite));
    assert.ok(Math.abs(Number(await read('[data-loss]')) - (Math.max(...ev) - ev.at(-1))) < 0.0002);

    // Rank two actual missed calls by loss relative to the pot. Force the
    // ordinary random picker to prefer the other hand on the following load.
    await p.click('#restart');
    await p.click('#restart-dialog [value="clear"]');
    await p.waitForFunction(() => !localStorage.getItem('pokerlab.practice.v2.local'));
    await p.goto(url);
    await blind();
    await p.click('#practice-settings');
    await p.selectOption('#entry', 'respond');
    await p.click('#practice-settings');
    const mistakes = [];
    for (let i = 0; i < 2; i++) {
      if (i) await p.click('#next');
      const question = await blind();
      const pot = Number(await read('.pr-pot b'));
      await actions.last().click();
      const ratio = Number(await read('[data-loss]')) / pot;
      assert.ok(ratio > .005);
      mistakes.push({question, ratio});
    }
    const saved = () => p.evaluate(() => JSON.parse(localStorage.getItem('pokerlab.practice.v2.local')));
    const before = await saved();
    const initialScore = await score();
    assert.equal(before.missed.length, 2);
    before.missed.forEach((id, i) => assert.ok(Math.abs(before.reviewLosses[id] - mistakes[i].ratio) < 1e-6));
    const expensive = mistakes[0].ratio > mistakes[1].ratio ? 0 : 1;
    await p.reload();
    await blind();
    await draw(expensive ? 0 : .99);
    await p.selectOption('#review-order', 'loss');
    await p.click('#mistakes');
    assert.deepEqual(await blind(), mistakes[expensive].question);
    assert.equal(await p.locator('.pr-open-study, #pr-skip').count(), 0);
    await actions.first().tap();
    const after = await saved();
    assert.deepEqual(after.missed, [before.missed[1 - expensive]]);
    assert.deepEqual(Object.keys(after.reviewLosses), after.missed);
    assert.equal(await score(), initialScore);
    assert.ok(await p.isHidden('#review-order'));
    assert.deepEqual(errors, []);
    console.log('Practice controls passed: blind skips, scoring, keyboard, hand classes, mobile decisions and EV-prioritized review.');
  } finally {
    await browser?.close();
    server.kill();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
