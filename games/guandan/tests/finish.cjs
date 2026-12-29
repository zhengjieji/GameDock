'use strict';

const assert = require('node:assert/strict');

async function checkFinish(visit, screenshot) {
  const page = await visit(844, 390);
  const press = (op) => page.locator('[data-do="' + op + '"]').first().tap();
  try {
    await page.selectOption('#level', '14');
    await page.selectOption('#solo-pace', '150');
    await press('solo');
    for (let round = 1; ; round++) {
      assert.ok(round <= 20, 'The match must end');
      await page.waitForSelector('[data-do=autoplay][aria-pressed=false]');
      await press('autoplay');
      await page.waitForSelector('.results,.round-showdown', { timeout: 60000 });
      const { phase, finish, end_hands, winner, levels } = await page.evaluate(() => room);
      assert.equal(levels[winner], 14);
      const success = finish.length === 2 || finish[3] % 2 !== winner;
      assert.equal(phase, success ? 'match_end' : 'round_end');
      assert.equal(await page.locator('.results').count(), success ? 1 : 0);
      if (!success) {
        await press('next');
        continue;
      }
      assert.equal(await page.locator('[data-do=next]').count(), 0);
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
