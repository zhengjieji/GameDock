'use strict';

const assert = require('node:assert/strict');
const { checkPositions } = require('./table.cjs');
const id = (rank, suit, copy = 0) => (rank - 2) * 4 + suit + copy * 54;
const range = (suit, ranks, copy) => ranks.map(r => id(r, suit, copy));
const sorted = cards => [...cards].sort((a, b) => a - b);

// Start from a real deal, then vary the visible hand and check the resulting
// declarations against Rust's move resolver, including exact physical copies.
module.exports = async function checkSuitFlush(p, origin, screenshot) {
  await p.waitForSelector('.portal');
  await p.tap('[data-do=solo]');
  await p.waitForSelector('#rack');
  await p.evaluate(() => closeFeed());
  const posts = [];
  p.on('request', r => { if (r.url().endsWith('/api/act')) posts.push(r.url()); });
  const key = suit => p.locator('[data-do=extract-flush][data-suit="' + suit + '"]');
  const tap = action => p.tap('[data-do="' + action + '"]');
  const layout = () => p.evaluate(() => groups);
  async function show(hand, phase = 'play', l = 2, custom = null) {
    await p.evaluate(({ hand, phase, l, custom }) => {
      resetCards();
      room = { ...room, level: l, round: room.round + 1, phase, hand, options: [hand[0]],
        turn: phase === 'play' ? 1 : 0, names: ['ABCDEFGHIJ', '下家', '队友', '上家'],
        autoplay: [false, false, false, false] };
      render();
      if (custom) { groups = custom; paintRack(); }
    }, { hand, phase, l, custom });
    assert.equal(await p.locator('.suit-flush button').count(), 4);
  }
  async function verify(hand, expected) {
    const after = await layout();
    assert.deepEqual(sorted(after.flatMap(g => g.cards)), sorted(hand));
    const flushes = after.filter(g => g.kind === 'flush' && g.locked);
    assert.equal(flushes.length, expected);
    for (const { cards, high, wild_as } of flushes) {
      const declarations = await p.evaluate(cards => api('resolve', { cards, level: room.level }), cards);
      const result = declarations.find(play => play.kind === 'flush' && play.high === high);
      assert.ok(result, 'Rust must accept the extracted cards');
      assert.deepEqual(result.wild_as, wild_as);
    }
    assert.equal(await p.locator('#rack [aria-pressed=true]').count(), 0);
    return flushes;
  }

  const all = [range(0, [14, 2, 3, 4, 5]), range(1, [6, 7, 8, 9, 10]),
    range(2, [7, 8, 9, 10, 11]), range(3, [10, 11, 12, 13, 14])].flat();
  await show(all);
  const initial = await layout();
  assert.equal(await p.locator('.suit-flush button:enabled').count(), 4);
  for (const [width, height] of [[1440, 900], [844, 390], [568, 320]]) {
    await p.setViewportSize({ width, height });
    const before = await checkPositions(p);
    await tap('manual');
    await p.evaluate(() => choose([room.hand[0], room.hand[1]]));
    await checkPositions(p, before);
    assert.ok(await p.evaluate(() => {
      const dock = document.querySelector('.dock');
      const first = dock.querySelector('[data-do=extract-flush]').getBoundingClientRect();
      return dock.scrollWidth <= dock.clientWidth + 1 && first.left >= dock.getBoundingClientRect().left;
    }), 'flush keys must fit the dock');
    await tap('manual');
  }
  await p.setViewportSize({ width: 844, height: 390 });
  await screenshot(p, 'flush-suits');
  for (const s of [0, 1, 2, 3]) {
    await key(s).tap();
    assert.ok(await key(s).isDisabled());
    await verify(all, s + 1);
  }
  for (let i = 0; i < 4; i++) await tap('undo');
  assert.deepEqual(await layout(), initial);
  await tap('redo');
  assert.equal((await verify(all, 1))[0].high, 5);
  await tap('reset-hand');
  assert.deepEqual(await layout(), initial);

  const run = range(3, [5, 6, 7, 8, 9]);
  const twice = [...run, ...range(3, [5, 6, 7, 8, 9], 1)];
  await show(twice);
  await key(3).tap();
  assert.ok(await key(3).isEnabled());
  await key(3).tap();
  await verify(twice, 2);
  assert.ok(await key(3).isDisabled());

  const pair = { cards: [run[0], id(5, 0)], kind: 'pair', high: 5 };
  const loose = [...run.slice(1), id(5, 3, 1)];
  const custom = [pair, ...loose.map(c => ({ cards: [c], kind: 'rank' }))];
  const copies = [...pair.cards, ...loose];
  await show(copies, 'play', 2, custom);
  await key(3).tap();
  assert.deepEqual((await verify(copies, 1))[0].cards, [loose[4], ...run.slice(1)]);
  assert.deepEqual((await layout())[1], pair);
  await show(copies, 'play', 2, [{ ...pair, locked: true }, ...custom.slice(1)]);
  await key(3).tap();
  assert.deepEqual((await layout())[0], { ...pair, locked: true });
  assert.ok(await key(3).isDisabled());

  const wilds = [id(2, 2), id(2, 2, 1)];
  const wildHand = [...range(1, [6, 8, 9]), ...wilds];
  for (const phase of ['tribute', 'return']) {
    await show(wildHand, phase);
    await key(1).tap();
    await p.waitForSelector('dialog.flush-picker[open]');
    await screenshot(p, 'flush-options-' + phase);
    await p.tap('[data-do=select-flush][data-high="10"]');
    assert.deepEqual((await verify(wildHand, 1))[0].wild_as, ['7D', 'TD']);
    assert.equal(await p.locator('#rack .wild small').allTextContents().then(a => a.join(',')), '→7,→10');
    assert.ok(await p.locator('[data-do=exchange]').isDisabled());
    assert.deepEqual(await p.locator('#rack .eligible').evaluateAll(nodes =>
      nodes.map(el => +el.dataset.card)), [wildHand[0]]);
  }

  const bomb = [...run, id(5, 0), id(5, 1), id(5, 2)];
  await show(bomb);
  await key(3).tap();
  await p.waitForSelector('.flush-picker[open]');
  assert.match(await p.innerText('.flush-options'), /拆炸弹/);
  await p.tap('dialog [data-do=close]');
  await verify(bomb, 0);
  await show([...bomb, wilds[0]]);
  await key(3).tap();
  await p.tap('[data-do=select-flush][data-high="9"]');
  assert.deepEqual((await verify([...bomb, wilds[0]], 1))[0].wild_as, ['5S']);
  assert.ok((await layout()).some(g => g.cards.length === 4));

  // An unlocked flush from one-click arrangement can change windows.
  // A locked one cannot, and the exact layout is recoverable with undo.
  const higher = id(10, 3);
  const overlap = [...run, higher];
  const automatic = [
    { kind: 'flush', high: 9, cards: run, wild_as: [] },
    { kind: 'rank', cards: [higher] }
  ];
  await show(overlap, 'play', 2, automatic);
  await key(3).tap();
  assert.match(await p.innerText('.flush-options'), /拆同花顺/);
  assert.equal(await p.locator('[data-do=select-flush]').count(), 1);
  await p.tap('[data-do=select-flush][data-high="10"]');
  assert.deepEqual((await verify(overlap, 1))[0].cards, overlap.slice(1));
  await tap('undo');
  assert.deepEqual(await layout(), automatic);
  automatic[0].locked = true;
  await show(overlap, 'play', 2, automatic);
  assert.ok(await key(3).isDisabled());
  // Taking a natural five leaves four fives. Spending the only wild to
  // save a fifth copy is unnecessary. A six-card bomb keeps precedence.
  const five = [...bomb, id(5, 0, 1), wilds[0]];
  for (const hand of [five, [...five, id(5, 1, 1)]]) {
    await show(hand);
    await key(3).tap();
    const choice = p.locator('[data-do=select-flush][data-high="9"]');
    assert.match(await choice.innerText(), hand === five ? /炸弹变小/ : /配 5/);
    await choice.tap();
    const [chosen] = await verify(hand, 1);
    assert.equal(chosen.wild_as.length, hand === five ? 0 : 1);
    assert.ok((await layout()).some(g => g.cards.length === (hand === five ? 4 : 6)));
  }

  await p.evaluate(() => { room.autoplay[room.me] = true; render(); });
  assert.equal(await p.locator('[data-do=extract-flush]').count(), 0);
  assert.deepEqual(posts, [], 'arranging never submits a play or tribute');
  await p.evaluate(() => api('leave', auth));
  await p.close();
  console.log('PASS all suit keys, low and high ace, copies, wilds, locks, exchanges and undo');
};
