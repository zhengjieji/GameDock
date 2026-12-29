'use strict';
const assert = require('node:assert/strict');
const button = (page, name) => page.locator('[data-do="' + name + '"]').first();

async function checkComparison(page) {
  const mode = button(page, 'modes');
  for (const [width, height] of [
    [667, 375],
    [844, 390],
    [1280, 720],
  ]) {
    await page.setViewportSize({ width, height });
    await mode.tap();
    await page.waitForSelector('#strategies');
    for (const name of ['control', 'fewest', 'balanced']) {
      await page.tap('[data-mode="' + name + '"]');
      const result = await page.evaluate(() => {
        const header = Array.from(document.querySelectorAll('#metrics span'), (c) =>
          c.getBoundingClientRect()
        );
        const rows = Array.from(document.querySelectorAll('#strategies button'), (b) =>
          [...b.children].map((c) => c.getBoundingClientRect())
        );
        const aligned = rows.every(
          (row) =>
            row.length === header.length &&
            row.every(
              (r, i) => Math.abs(r.left - header[i].left) < 1 && Math.abs(r.width - header[i].width) < 1
            )
        );
        const first = Math.min(
          ...Array.from(
            document.querySelectorAll('#rack .face,.unlock'),
            (c) => c.getBoundingClientRect().top
          )
        );
        const action = document.querySelector('[data-do=apply-plan]').getBoundingClientRect();
        return {
          aligned,
          gap: first - dialog.getBoundingClientRect().bottom,
          action: document.elementFromPoint(action.x + action.width / 2, action.y + action.height / 2)
            ?.dataset.do,
        };
      });
      assert.ok(result.aligned);
      assert.equal(result.action, 'apply-plan');
      assert.ok(result.gap >= 1, JSON.stringify({ width, height, name, result }));
    }
    await page.tap('dialog [data-do=close]');
  }
}
async function checkPlans(visit) {
  // A real deal from a game at level 2. The opening six can be followed by kings.
  const hand = [
    58, 59, 7, 61, 44, 98, 99, 64, 2, 25, 27, 81, 33, 35, 75, 23, 77, 40, 97, 70, 17, 71, 50, 51, 52, 106,
    1,
  ];
  const p = await visit(844, 390, hand, true);
  await checkComparison(p);
  await button(p, 'modes').tap();
  await p.waitForSelector('#strategies');
  const expect = await p.evaluate(() => {
    const { lead, reply } = preview.plan.recoveries[0];
    return [lead.cards, reply.cards].map((ids) => [...ids].sort());
  });
  await p.tap('[data-return="0"]');
  const pair = await p.evaluate(() =>
    ['open', 'reply'].map((kind) =>
      [...document.querySelectorAll('.plan-' + kind + ' [data-card]')].map((c) => +c.dataset.card).sort()
    )
  );
  assert.deepEqual(pair, expect);
  await p.tap('[data-return="0"]');
  assert.equal(await p.locator('.plan-open,.plan-reply').count(), 0);
  await p.tap('[data-do=apply-plan]');
  assert.equal(await p.locator('#rack [data-card]').count(), 27);
  await p.close();
  // Two overlapping club flushes. Explicit selection is a reversible lock.
  const suited = await visit(667, 375, [4, 8, 12, 16, 20, 24, 2, 51, 53], true);
  const original = await suited.evaluate(() => groups);
  await button(suited, 'modes').tap();
  await suited.waitForSelector('#flush-choice');
  const index = await suited.evaluate(() => preview.flushes.findIndex((p) => p.high === 7));
  assert.notEqual(index, -1);
  await suited.selectOption('#flush-choice', String(index));
  await suited.waitForSelector('#rack .fixed');
  const kept = await suited.evaluate(() => preview.pinned);
  assert.equal(kept.kind, 'flush');
  assert.equal(kept.high, 7);
  assert.deepEqual(kept.wild_as, [], 'prefer the natural realization');
  assert.deepEqual(kept.cards, [4, 8, 12, 16, 20]);
  await suited.selectOption('#flush-choice', '');
  await suited.waitForSelector('#rack .fixed', { state: 'detached' });
  await suited.selectOption('#flush-choice', String(index));
  await suited.waitForSelector('#rack .fixed');
  await button(suited, 'apply-plan').tap();
  await button(suited, 'arrange').tap();
  await suited.waitForFunction(() => groups.some((g) => g.locked && g.kind === 'flush' && g.high === 7));
  assert.deepEqual(await suited.evaluate(() => groups.find((g) => g.locked).cards), kept.cards);
  await button(suited, 'undo').tap();
  assert.deepEqual(await suited.evaluate(() => groups), original);
  await suited.close();

  // Ten of one rank including both wilds is the tallest single legal pile.
  const tall = await visit(667, 375, [4, 5, 6, 7, 58, 59, 60, 61, 2, 56, 48, 50], true);
  await tall.evaluate(async () => {
    const bomb = (await api('resolve', { level: 2, cards: [4, 5, 6, 7, 58, 59, 60, 61, 2, 56] })).find(
      (p) => p.kind === 'bomb'
    );
    setLayout([{ ...bomb, locked: true }, ...natural([48, 50], 2)]);
  });
  await checkComparison(tall);
  await tall.close();
  // The hint and the arranged hand can both specify a weaker declaration.
  // Exercise the actual chooser without submitting a synthetic deal.
  const run = [4, 8, 12, 16, 2];
  const p2 = await visit(667, 375, run, true);
  for (const hint of [true, false]) {
    await p2.evaluate(
      async ({ run, hint }) => {
        const plays = await api('resolve', { level: 2, cards: run });
        const straight = plays.find((p) => p.kind === 'straight' && p.high === 6);
        setLayout([hint ? plays.find((p) => p.kind === 'flush') : straight]);
        coach = hint ? [{ play: straight, reason: '顺子' }] : [];
        await choose(run, hint);
        declare(choices, (p) => (window.chosenDeclaration = p));
      },
      { run, hint }
    );
    const choice = button(p2, 'declare');
    if (hint) {
      assert.doesNotMatch(await choice.innerText(), /建议/);
      assert.equal(await p2.innerText('.decision .caption'), '');
    } else assert.match(await choice.innerText(), /已理牌/);
    await choice.tap();
    assert.deepEqual(await p2.evaluate(() => [chosenDeclaration.kind, chosenDeclaration.high]), [
      'straight',
      6,
    ]);
  }
  const fields = await p2.evaluate(async (cards) => {
    const options = await api('resolve', { level: 2, cards });
    setLayout([{ ...options.find((p) => p.kind === 'straight' && p.high === 6), locked: true }]);
    return visiblePiles();
  }, run);
  assert.deepEqual(fields.declarations, [['straight', 6]]);
  assert.deepEqual(fields.locked.flat().sort((a,b) => a-b), [...run].sort((a,b) => a-b));
  await p2.close();

  // Both decks supply the same pair. The live hint must use its given IDs
  // even if another matching pile appears first on the rack.
  const twin = await visit(844, 390, [4, 5, 58, 59], true);
  await twin.evaluate(async () => {
    const pair = (cards) => ({ kind: 'pair', high: 3, cards, wild_as: [] });
    setLayout([pair([4, 5]), pair([58, 59])]);
    coach = [{ play: pair([4, 5]) }, { play: pair([58, 59]), reason: '不应该出现' }];
    hintIndex = 0;
    await hint();
  });
  assert.deepEqual(await twin.evaluate(() => selected), [58, 59]);
  assert.equal(await twin.innerText('.decision .caption'), '');
  await twin.close();
  console.log('PASS plan geometry, ten-card lock, recovery IDs and weaker wildcard declarations');
}
module.exports = { checkPlans };
