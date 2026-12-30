'use strict';

const assert = require('node:assert/strict');

async function checkFinish(visit, screenshot) {
  const {checkOpeningLevel,checkSettlement} = await import('./match.mjs');
  const page = await visit(844, 390);
  const press = (op) => page.locator('[data-do="' + op + '"]').first().tap();
  try {
    await page.selectOption('#level', '14');
    await page.selectOption('#solo-pace', '150');
    await press('solo');
    await page.waitForSelector('[data-do=autoplay][aria-pressed=false]');
    await press('autoplay');
    let previous = null;
    for (let round = 1; ; round++) {
      assert.ok(round <= 50, 'The match must end');
      await page.waitForFunction(n => room.round === n && room.autoplay[room.me], round);
      const start = await page.evaluate(() => room);
      checkOpeningLevel(start,previous,14);
      await page.waitForSelector('.results,.round-showdown', { timeout: 60000 });
      const end = await page.evaluate(() => room);
      const { end_hands } = end;
      const success = checkSettlement(start,end);
      assert.equal(await page.locator('.results').count(), success ? 1 : 0);
      if (!success) {
        previous = end;
        assert.ok(await page.evaluate(() => room.autoplay[room.me] && !room.ready[room.me]));
        await press('next');
        continue;
      }
      assert.equal(await page.locator('[data-do=autoplay]').count(), 0);
      assert.ok(await page.evaluate(() => !room.autoplay.some(Boolean)));
      assert.equal(await page.locator('[data-do=next]').count(), 0);
      assert.equal(end.next_in_ms, null);
      assert.equal(await page.locator('.deal-clock').count(),0);
      assert.ok((await page.innerText('.results')).includes('翻山成功'));
      await screenshot(page, 'match-finish');
      await press('reveal-end');
      assert.equal(await page.locator('.remaining .face').count(), end_hands.flat().length);
      await screenshot(page, 'final-hands');
      await press('final');
      await press('thisReview');
      await page.waitForSelector('.four-hands');
      await page.locator('.reviewbar [data-do=table]').tap();
      await press('finish');
      await page.waitForSelector('#solo-pace');
      assert.ok(await page.evaluate(() => !room && !auth));
      await page.locator('nav [data-do=review]').tap();
      await page.locator('[data-do=history]').first().tap();
      await page.waitForSelector('.four-hands');
      assert.equal(await page.evaluate(() => replay.entry.round), round);
      console.log('PASS final score only after passing A, remaining cards, replay and exit');
      break;
    }
  } finally {
    await page.close();
  }
}

module.exports = { checkFinish };
