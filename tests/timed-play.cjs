'use strict';

const assert = require('node:assert/strict');

async function checkCountdown(page) {
  await page.waitForSelector('#dialog-clock.urgent');
  const state = await page.locator('#dialog-clock').evaluate((timer) => {
    const b = timer.getBoundingClientRect();
    const close = document.querySelector('dialog [data-do=close]').getBoundingClientRect();
    const title = document.querySelector('dialog h2').getBoundingClientRect();
    return {
      text: timer.textContent,
      table: document.querySelector('#clock-value').textContent,
      visible: document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2) === timer,
      aligned:
        title.right < b.left &&
        b.right < close.left &&
        Math.abs(b.top + b.bottom - close.top - close.bottom) < 2,
    };
  });
  assert.match(state.table, /^[1-5]s$/);
  assert.equal(state.text, '剩余 ' + state.table[0] + ' 秒');
  assert.ok(state.visible && state.aligned, JSON.stringify(state));
}

// Real human seats keep the second action a follow, regardless of the opening
// cards or which seat the server randomly chooses to lead.
async function checkTimedPass(visit, screenshot) {
  const pages = await Promise.all(Array.from({ length: 4 }, () => visit(667, 375)));
  const host = pages[0];
  try {
    await host.tap('[data-entry=create]');
    await host.selectOption('#friend-seconds', '5');
    await host.tap('[data-do=create]');
    const code = await host.innerText('.invite strong');
    await Promise.all(
      pages.slice(1).map(async (guest, i) => {
        await guest.tap('[data-entry=join]');
        await guest.fill('#code', code);
        await guest.tap('[data-position="' + (i + 1) + '"]');
        await guest.tap('[data-do=join]');
        await guest.waitForSelector('.invite strong');
      })
    );
    await host.waitForFunction(() => room.humans.every(Boolean));
    await host.tap('[data-do=start]');
    await host.waitForSelector('#rack');
    const turn = await host.evaluate(() => room.turn);
    const lead = pages[turn];
    const follow = pages[(turn + 1) % 4];
    await follow.tap('[data-do=actions]');
    assert.equal(await follow.locator('#dialog-clock').count(), 0, 'no countdown for another seat');
    await lead.locator('#rack [data-card]').last().tap();
    await lead.tap('[data-do=play]');
    await checkCountdown(follow);
    await follow.tap('dialog [data-do=close]');
    await follow.tap('[data-do=settings]');
    await follow.evaluate(() => {
      const modal = document.querySelector('dialog');
      modal.scrollTop = modal.scrollHeight;
    });
    await checkCountdown(follow);
    await screenshot(follow, 'timed-settings');
    await follow.tap('dialog [data-do=close]');
    const layout = () => follow.evaluate(() => groups);
    const original = await layout();
    await follow.tap('[data-do=modes]');
    await follow.waitForSelector('#strategies');
    await checkCountdown(follow);
    // Let the server expire the turn during the socket reconnect delay.
    await follow.waitForFunction(
      () => document.querySelector('#dialog-clock')?.textContent === '剩余 1 秒'
    );
    await follow.evaluate(() => ws.close());
    await follow.waitForSelector('dialog[open]', { state: 'hidden' });
    assert.match(await follow.innerText('#toast'), /你超时，已自动过牌/);
    assert.deepEqual(await layout(), original, 'auto-pass must restore the original piles');
    await follow.waitForFunction(() => ws?.readyState === WebSocket.OPEN);
    await follow.tap('[data-do=actions]');
    assert.equal(await follow.locator('#dialog-clock').count(), 0, 'next seat is playing');
    assert.match(await follow.innerText('.log'), /超时/);
    console.log('PASS timed dialogs, reconnect across a forced pass, and unmodified hand');
  } finally {
    await Promise.all(pages.map((p) => p.close()));
  }
}

module.exports = { checkCountdown, checkTimedPass };
