'use strict';

const assert = require('node:assert/strict');

// Two real sessions and two open seats. Exercise the entire transition over WebSocket.
async function checkAutoplay(visit, screenshot) {
  const host = await visit(844, 390);
  const guest = await visit(667, 375);
  const op = (p, cmd) => p.locator('[data-do="' + cmd + '"]').first();
  try {
    const solo = await visit(844, 390);
    try {
      await op(solo, 'solo').tap();
      await op(solo, 'autoplay').tap();
      await solo.waitForSelector('[data-do=autoplay][aria-pressed=true]');
      await op(solo, 'pause').tap();
      await solo.waitForSelector('.pause-cover');
      const paused = await solo.evaluate(() => room.events.length);
      await solo.tap('.pause-cover [data-do=autoplay]');
      await solo.waitForFunction(() => room.paused && !room.autoplay[room.me]);
      assert.equal(await solo.evaluate(() => room.events.length), paused);
      await solo.tap('.pause-cover [data-do=pause]');
      await solo.waitForFunction(() => !room.paused && !document.querySelector('.desk').inert);
    } finally {
      await solo.close();
    }
    await host.tap('[data-entry=create]');
    assert.equal(await host.innerText('#friend-seconds option:checked'), '倒计时 30 秒');
    await host.selectOption('#friend-seconds', '0');
    await op(host, 'create').tap();
    const code = await host.innerText('.invite strong');
    await guest.tap('[data-entry=join]');
    await guest.fill('#code', code);
    await guest.tap('[data-position="1"]');
    await op(guest, 'join').tap();
    await host.waitForFunction(() => room.humans[1]);
    await op(host, 'start').tap();
    await guest.waitForSelector('#rack');
    await op(guest, 'autoplay').tap();
    await host.waitForFunction(() => room.autoplay[1]);
    await op(guest, 'autoplay').tap();
    await host.waitForFunction(() => !room.autoplay[1]);
    await guest.waitForFunction(() => !document.querySelector('.desk').inert);
    await host.selectOption('#pace', '150');
    await host.waitForFunction(() => room.pace === 150);
    await Promise.all([op(guest, 'autoplay').tap(), op(host, 'autoplay').tap()]);
    await host.waitForFunction(() => room.autoplay[1] && room.autoplay[0]);
    assert.ok(await host.locator('.desk').evaluate((el) => el.inert));
    await guest.reload();
    await guest.waitForSelector('[data-do=autoplay][aria-pressed=true]');
    await screenshot(guest, 'auto-guest');
    const finish = (p) => p.waitForSelector('.round-showdown', { timeout: 50000 });
    await Promise.all([finish(host), finish(guest)]);
    for (const p of [host, guest]) {
      assert.equal(await p.locator('.results, #turn-clock, [data-do=autoplay]').count(), 0);
      assert.ok(await p.evaluate(() => room.events.some((e) => e.autoplay) &&
        room.events.every((e) => !e.timeout) && !room.autoplay.some(Boolean)));
      assert.ok(await p.evaluate(() => room.end_hands.every((h, i) =>
        document.querySelectorAll('[data-seat="' + i + '"] .remaining .face').length === h.length)));
    }
    await op(guest, 'next').tap();
    await host.waitForFunction(() => room.ready[1]);
    await guest.waitForSelector('[data-do=next]:disabled');
    await screenshot(host, 'friend-ready');
    await op(guest, 'thisReview').tap();
    await guest.waitForSelector('.four-hands');
    await op(host, 'next').tap();
    for (const p of [host, guest]) {
      await p.waitForFunction(() => room.round === 2 && !!document.querySelector('#rack'));
      assert.ok(await p.evaluate(() => !room.end_hands && !room.autoplay.some(Boolean) && !room.ready));
      assert.equal(await p.locator('.round-showdown,.four-hands').count(), 0);
    }
    console.log('PASS delegation, reclaim, reload, reveal, independent ready and return from replay');
  } finally {
    await Promise.all([host.close(), guest.close()]);
  }
}

module.exports = { checkAutoplay };
