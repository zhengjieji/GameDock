'use strict';
const assert = require('node:assert/strict');

// Keep the room and the recorded deal untouched. Exercise the widest legal
// reveals with real card IDs, including both copies of each face.
async function checkShowdownBounds(page) {
  const issues = await page.evaluate(() => {
    const errors = [];
    const { entry, frames } = replay;
    const dealt = frames[0];
    const names = Array(4).fill('春风又绿江南岸明月何');
    const round = {
      ...entry,
      phase: 'round_end',
      solo: false,
      names,
      me: 0,
      winner: 0,
      humans: [true, true, true, true],
      ready: [false, true, true, true],
      hand: [],
    };
    const double = { ...round, finish: [0, 2], end_hands: [[], dealt[1], [], dealt[3]] };
    const one = { ...round, finish: [0, 1, 2, 3], end_hands: [[], [], [], dealt[3].slice(-1)] };
    for (const r of [double, one]) {
      r.end_groups = r.end_hands.map((h) =>
        h.map((id) => ({ kind: 'single', cards: [id], high: rank(id), wild_as: [] })));
    }
    const rect = (el) => el.getBoundingClientRect();
    const inside = (box, bounds) =>
      box.left >= bounds.left - 1 &&
      box.right <= bounds.right + 1 &&
      box.top >= bounds.top - 1 &&
      box.bottom <= bounds.bottom + 1;
    const bounds = rect(main);
    const check = (name, html, expected) => {
      main.innerHTML = html;
      const hands = Array.from(main.querySelectorAll('.end-seat .remaining'));
      if (hands.map((h) => h.querySelectorAll('.face').length).join() !== expected.join())
        errors.push(name + ': missing cards');
      if (main.scrollWidth > main.clientWidth + 1 || main.scrollHeight > main.clientHeight + 1)
        errors.push(name + ': table overflow');
      for (const el of main.querySelectorAll(
        '.end-seat, .end-name, .controlbar button, .final-teams span, .final-teams b'
      )) {
        if (!inside(rect(el), bounds)) errors.push(name + ': clipped ' + el.tagName);
      }
      for (const hand of hands) {
        const cards = Array.from(hand.querySelectorAll('.face'));
        for (const [i, card] of cards.entries()) {
          const next = cards[i + 1];
          if (!inside(rect(card), bounds) || Math.abs(rect(card).top - rect(cards[0]).top) > 0.5)
            errors.push(name + ': clipped or wrapped card');
          if (next && rect(card.querySelector('b')).right > rect(next).left + 0.5)
            errors.push(name + ': covered card rank');
        }
      }
      if (hands.length === 2 && rect(hands[0]).right > rect(hands[1]).left)
        errors.push(name + ': overlapping opposing hands');
      for (const player of main.querySelectorAll('.final-teams span')) {
        if (rect(player).right > rect(player.nextElementSibling).left + 0.5)
          errors.push(name + ': name overlaps finish');
      }
    };
    try {
      check('double', settled(double), [27, 27]);
      check('single', settled(one), [1]);
      check('match', matchBoard({ ...double, phase: 'match_end', levels: [14, 13] }), []);
    } finally {
      render();
    }
    return errors;
  });
  assert.deepEqual(issues, [], 'showdown at width ' + page.viewportSize().width);
}

// Enter via the actual completed deal. Walk forward through the rendered
// hands, independently of the client's backwards reconstruction.
async function checkReplay(p, screenshot) {
  await p.waitForSelector('.four-hands');
  const viewport = p.viewportSize();
  assert.equal(await p.locator('.shown-hand .face').count(), 108);
  assert.equal(await p.locator('[data-card]').count(), 0);
  assert.ok(await p.isDisabled('[data-frame=prev]'));
  assert.deepEqual(
    await p.evaluate(() => {
      const { entry } = replay;
      if (replayFrames({ ...entry, phase: 'play' }) || replayFrames({ ...entry, end_hands: null }))
        return ['unavailable hands should stay private'];
      const read = (i) =>
        Array.from(document.querySelectorAll('[data-seat="' + i + '"] [data-shown]'), (n) =>
          Number(n.dataset.shown)
        );
      const seats = [0, 1, 2, 3];
      const hands = seats.map(read);
      if (new Set(hands.flat()).size !== 108 || !hands.every((h) => h.length === 27))
        return ['invalid deal'];
      for (const [i, e] of entry.events.entries()) {
        const d = entry.review.find((s) => s.index === i);
        if (d && !eqCards(d.hand, hands[d.seat])) return ['wrong decision hand', i];
        for (const id of e.play?.cards ?? []) {
          const hand = hands[e.seat];
          if (!hand.includes(id)) return ['missing card', i, id];
          hand.splice(hand.indexOf(id), 1);
          if (e.action !== 'play') hands[e.to].push(id);
        }
        document.querySelector('[data-frame=next]').click();
        if (replay.at !== i + 1 || seats.some((s) => !eqCards(read(s), hands[s])))
          return ['wrong cards', i];
        if (e.autoplay && !document.querySelector('.replay-move').textContent.includes('AI 托管'))
          return ['wrong autoplay label', i];
      }
      if (seats.some((s) => !eqCards(read(s), entry.end_hands[s]))) return ['wrong final cards'];
      return [];
    }),
    []
  );
  assert.equal(await p.locator('.four-hands .replay-place').count(), 4);
  assert.ok(await p.isDisabled('[data-frame=next]'));
  await screenshot(p, 'four-hands-last');
  await p.click('[data-frame=first]');
  await p.keyboard.press('ArrowRight');
  assert.equal(await p.inputValue('#replay-at'), '1');
  await p.keyboard.press('ArrowLeft');
  assert.equal(await p.inputValue('#replay-at'), '0');
  await p.locator('#replay-at').fill('2');
  assert.equal(await p.evaluate(() => replay.at), 2);
  await p.click('[data-frame=prev]');
  assert.equal(await p.inputValue('#replay-at'), '1');
  await p.click('[data-frame=first]');

  // Exercise both directions of a transfer even on a first deal without tribute.
  await p.evaluate(() => {
    const r = replay.entry;
    const a = replay.frames[0][0][0],
      b = replay.frames[0][2][0];
    const hands = replay.frames[0].map((h) => [...h]);
    hands[0][0] = b;
    hands[2][0] = a;
    const exchange = [
      { seat: 0, to: 2, action: 'tribute', play: { cards: [a] } },
      { seat: 2, to: 0, action: 'return', play: { cards: [b] } },
    ];
    const positions = replayFrames({ ...r, events: exchange, end_hands: hands });
    if (
      !eqCards(positions[0][0], replay.frames[0][0]) ||
      !eqCards(positions[0][2], replay.frames[0][2]) ||
      positions[1][0].length !== 26 ||
      positions[1][2].length !== 28 ||
      !positions[1][2].includes(a) ||
      !positions[1][2].includes(b)
    )
      throw new Error('tribute and return must move physical cards once');
  });

  for (const [width, height] of [
    [1366, 768],
    [844, 390],
    [667, 375],
  ]) {
    await p.setViewportSize({ width, height });
    await checkShowdownBounds(p);
    assert.deepEqual(
      await p.evaluate(() => {
        const errors = [];
        const main = document.querySelector('main').getBoundingClientRect();
        for (const row of document.querySelectorAll('.replay-seat')) {
          const cards = Array.from(row.querySelectorAll('.face'));
          for (const [i, card] of cards.entries()) {
            const r = card.getBoundingClientRect();
            const rowRect = row.getBoundingClientRect();
            if (r.top < rowRect.top || r.bottom > rowRect.bottom || r.right > main.right)
              errors.push('card overflow');
            const next = cards[i + 1]?.getBoundingClientRect();
            if (
              next &&
              (Math.abs(next.top - r.top) > 0.5 ||
                card.querySelector('b').getBoundingClientRect().right > next.left + 0.5)
            )
              errors.push('covered rank');
          }
        }
        for (const e of document.querySelectorAll('.reviewbar, .replay-strip, #replay-at')) {
          const r = e.getBoundingClientRect();
          if (r.left < main.left || r.right > main.right || r.bottom > main.bottom + 1)
            errors.push('controls clipped');
        }
        return errors;
      }),
      []
    );
    await screenshot(p, 'four-hands-' + width);
  }
  await p.setViewportSize(viewport);
  await p.click('[data-frame=last]');
  assert.ok(await p.evaluate(() => replay.entry.end_groups.every((plan, seat) => {
    const shown = [...document.querySelectorAll('[data-seat="' + seat + '"] .end-set')];
    return shown.length === plan.length && shown.every((set, i) =>
      set.dataset.kind === plan[i].kind && JSON.stringify([...set.querySelectorAll('[data-shown]')]
        .map((card) => +card.dataset.shown)) === JSON.stringify(plan[i].cards));
  })));
  await p.click('[data-frame=first]');
  await p.evaluate(() => {
    const { entry } = replay;
    openReplay({ ...entry, review: [], advice: [] });
    if (!document.querySelector('.four-hands') || !document.querySelector('[data-do=analyze]:disabled'))
      throw new Error('hand history must work without personal decisions');
    openReplay({ ...entry, end_hands: undefined });
    if (!document.querySelector('#jump') || document.querySelector('[data-shown],[data-do=four-seats]'))
      throw new Error('older deals must only offer personal decisions');
    openReplay(entry);
  });
  await p.click('[data-do=analyze]');
  await p.click('[data-do=four-seats]');
  assert.equal(await p.evaluate(() => replay.at === replay.entry.review[0].index + 1), true);
  await p.click('[data-frame=first]');
}

module.exports = { checkReplay };
