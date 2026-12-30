'use strict';

const assert = require('node:assert/strict');

// Reuse the four-player match so that played ranks, promotions and stored
// reviews come from the same server snapshots. Keep the replay viewer in seat 0.
async function aceSnapshots(url) {
  const { aceAttempts } = await import('./match.mjs');
  const { request } = await import('./server.mjs');
  const tokens = [], starts = [], ends = [];
  let code;
  await aceAttempts({
    async post(path, actor, data) {
      const body = { code, token: tokens[actor], ...data };
      if (['create', 'join'].includes(path)) body.name = ['清川', '青禾', '南星', '云朵'][data.seat || 0];
      const reply = await request(url, path, {}, body, 200);
      if (reply.token) {
        code = reply.state.code;
        tokens[reply.state.me] = reply.token;
        return reply.state;
      }
      if (reply.phase === 'play' && reply.top && !starts[reply.round - 1])
        starts[reply.round - 1] = await request(url, 'state', {}, { code, token: tokens[0] }, 200);
      if (reply.phase?.endsWith('_end') && !ends[reply.round - 1])
        ends[reply.round - 1] = await request(url, 'state', {}, { code, token: tokens[0] }, 200);
      return reply;
    }
  });
  return {starts, ends};
}

async function checkBounds(page, name) {
  const issues = await page.evaluate(() => {
    const errors = [];
    const game = document.querySelector('#game').getBoundingClientRect();
    const rect = (s) => document.querySelector(s).getBoundingClientRect();
    for (const element of document.querySelectorAll(
      '.score, .score small, .round-note, .final-card, .replay-level, .reviewbar > div, .head .tools'
    )) {
      const r = element.getBoundingClientRect();
      if (!r.width) continue;
      if (r.left < game.left - 1 || r.right > game.right + 1 ||
          r.top < game.top - 1 || r.bottom > game.bottom + 1 ||
          element.scrollWidth > element.clientWidth + 1)
        errors.push(element.className + ' clipped');
    }
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    if (document.querySelector('.score')) {
      const frame = getComputedStyle(document.querySelector('.score'));
      if (!(parseFloat(frame.borderTopWidth) && parseFloat(frame.borderRadius))) errors.push('missing score frame');
      const center = (el) => el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2;
      for (const el of document.querySelectorAll('.score *')) {
        const style = getComputedStyle(el);
        if (style.fontSize !== frame.fontSize || style.lineHeight !== frame.lineHeight)
          errors.push('different score typography: ' + el.textContent);
        if (Math.abs(center(el) - center(document.querySelector('.score'))) > 0.5)
          errors.push('score text not centered: ' + el.textContent);
      }
      if (rect('.gamebar > .inline').left - rect('.score').right < rem / 2)
        errors.push('score crowds controls');
      const count = document.querySelector('.level small');
      if (count && getComputedStyle(count).color !== getComputedStyle(count.parentElement).color)
        errors.push('active attempt lost its highlight');
    } else {
      const middle = rect('.reviewbar > div:nth-child(2)');
      if (middle.left - rect('.replay-level').right < rem / 2) errors.push('level crowds replay');
      if (rect('.reviewbar > div:last-child').left - middle.right < rem / 2)
        errors.push('replay crowds actions');
      if (Math.abs(middle.left + middle.right - game.left - game.right) > 1)
        errors.push('replay controls off center');
    }
    return errors;
  });
  assert.deepEqual(issues, [], name + ' ' + JSON.stringify(page.viewportSize()) + ': ' + issues);
  if (process.env.SHOTS)
    await page.screenshot({ path: process.env.SHOTS + '/mountain-' + name + '-' + page.viewportSize().width + '.png' });
}

async function checkMountains(page, origin) {
  const { starts, ends } = await aceSnapshots(new URL(origin));
  const side = ends[3].level_team === 0 ? '我方' : '对方';
  const other = side === '我方' ? '对方' : '我方';
  const text = async (selector) => (await page.locator(selector).textContent()).replace(/\s/g, '');
  const show = (state) => page.evaluate((data) => {
    room = data;
    render();
    syncClock(data);
  }, state);
  await page.goto(origin);
  await show(starts[0]);
  assert.equal(await text('.level'), '双方打A翻山1/3');
  assert.equal(await page.locator('.teams').count(), 0);
  await checkBounds(page, 'opening');
  await show(ends[0]);
  assert.match(await text('.round-note'), /双方第1次翻山失败/);
  await show(ends[1]);
  assert.equal(await page.locator('.final-card').count(), 0, 'a non-playing team cannot finish at ace');
  const promotion = { ...ends[0], level: 13, level_team: ends[0].winner, mountain: [0, 0] };
  await show(promotion);
  assert.equal(await page.locator('.score small').count(), 0, 'reaching ace does not count as an attempt');
  assert.doesNotMatch(await text('.round-note'), /翻山/);
  await show({ ...starts[0], level: 10, level_team: 1, levels: [14, 10], mountain: [2, 0] });
  assert.equal(await text('.level'), '对方打10');
  assert.equal(await text('.teams'), '我方A翻山暂停2/3对方10');

  const sizes = [[1366, 768], [844, 390], [568, 320]];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    for (const [me, team, label] of [[0, null, '双方'], [0, 0, '我方'], [0, 1, '对方'], [1, 1, '我方'], [3, 0, '对方']]) {
      const round = team === null ? 1 : 9;
      await show({ ...starts[0], me, round, level: 2, levels: [2, 2], level_team: team, mountain: [0, 0] });
      assert.equal(await text('.level'), label + '打2');
      assert.equal(await text('.teams'), '我方2对方2');
      assert.equal(await page.evaluate(() => reviewGrade(room)), label + '打 2');
      await checkBounds(page, 'same-grade-' + me + '-' + team);
    }
    await show({ ...starts[0], round: 9, level: 11, levels: [10, 11], level_team: 1, mountain: [0, 0] });
    assert.equal(await text('.level'), '对方打J');
    await checkBounds(page, 'grade-j');
    await show({ ...starts[1], solo: true, owner: 0 });
    assert.equal(await text('.level'), side + '打A翻山2/3');
    assert.equal(await text('.teams'), other + 'A暂停1/3');
    await checkBounds(page, 'second');
    await show(ends[3]);
    assert.equal(await text('.level'), side + '打A翻山3/3');
    assert.equal(await text('.teams'), other + 'A暂停2/3');
    assert.ok((await text('.round-note')).includes(side + '第3次翻山失败，退回2'));
    assert.ok((await text('.round-note')).endsWith('下一副' + other + '打A'));
    await checkBounds(page, 'reset');
    await show(ends[4]);
    assert.equal(await page.locator('.teams small').count(), 0);
    assert.match(await text('.final-card'), /第3次翻山成功/);
    await checkBounds(page, 'won');
    await page.click('[data-do=reveal-end]');
    assert.match(await text('.round-note'), /第3次翻山成功/);
    await page.click('[data-do=final]');
  }

  // Reload both stores. Older records must keep the rank without guessing
  // who played that rank or how often they tried.
  await page.evaluate(([old, solo, friends]) => {
    delete old.level_team;
    delete old.mountain;
    archive(old);
    archive({ ...solo, solo: true });
    archive(friends);
  }, ends.slice(2));
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.reload();
  await page.click('nav [data-do=review]');
  const row = (i) => '[data-do=history][data-id="' + ends[i].code + '-' + ends[i].round + '"]';
  assert.equal(await text(row(2) + ' strong'), '第3副·打A');
  assert.equal(await text(row(3) + ' strong'), '第4副·' + side + '打A·翻山3/3');
  assert.equal(await text(row(4) + ' strong'), '第5副·' + other + '打A·翻山3/3');
  await page.click(row(2));
  assert.equal(await text('.replay-level'), '打A');
  await page.click('.reviewbar [data-do=review]');
  await page.click(row(3));
  assert.equal(await text('.replay-level'), side + '打A翻山3/3');

  // Exercise the hosted replay route with the viewer's final server snapshot.
  await page.addInitScript(() => {
    window.GameHub = { id: 'viewer', revision: 'test', mountHeader() {} };
  });
  await page.route('**/_hub/replay/ace', (route) => route.fulfill({ json: { replay: ends[4] } }));
  await page.goto('about:blank');
  await page.goto(new URL('#replay=ace', origin).href);
  await page.waitForSelector('.reviewbar [data-do=back-history]');
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    assert.equal(await text('.replay-level'), other + '打A翻山3/3');
    await checkBounds(page, 'hands');
    await page.click('[data-do=analyze]');
    assert.equal(await text('.replay-level'), other + '打A翻山3/3');
    await checkBounds(page, 'decision');
    // Exercise the longest two-digit step label even on short deals.
    await page.evaluate(() => {
      const jump = document.querySelector('#jump');
      jump.selectedOptions[0].textContent = '27 / 27 · 与 AI 不同';
    });
    await checkBounds(page, 'long-step');
    await page.click('[data-do=four-seats]');
  }
  console.log('PASS ace attempts, pause, demotion, settlement, stored and hosted replays');
}

module.exports = { checkMountains };
