'use strict';

const assert = require('node:assert/strict');
const { deal } = require('./deal.cjs');

// Represent the same public event from different seats. Never add another
// player's hand to an in-play snapshot.
function cardsFor(owners) {
  const hands = [[], [], [], []];
  owners.forEach((s, i) => hands[s].push(i ? 107 : 53));
  let seat = 0;
  for (let c = 0; c < 107; c++) {
    if (c === 53) continue;
    while (hands[seat % 4].length === 27) seat++;
    hands[seat++ % 4].push(c);
  }
  return hands;
}

async function checkResistance(page, origin) {
  const owners = [1, 3];
  const names = ['清川', '青禾', '南星', '云朵'];
  await deal(page, origin, cardsFor(owners)[0]);
  const shot = async (name) => {
    if (process.env.SHOTS)
      await page.screenshot({ path: process.env.SHOTS + '/resist-' + name + '.png' });
  };
  const show = async (jokers, me, mode = 'new', labels = names) => {
    const event = { action: 'resist', seat: 1, to: 0 };
    if (mode !== 'legacy') event.jokers = jokers;
    return page.evaluate(({ me, event, hand, mode, labels }) => {
      const old = { ...room, phase: 'round_end', round: 1 };
      tab = 'table';
      room = {
        ...room, me, round: 2, turn: 0, leader: 0, top: null, pace: 150, hand, names: labels,
        humans: labels.map((_, i) => i === me), events: [event], phase: 'play', paused: false,
      };
      resetCards();
      render(mode === 'reconnect' ? undefined : old);
      const moves = [];
      for (const a of document.getAnimations()) {
        if (a.id === 'resist') {
          a.pause();
          a.currentTime = 0;
          const el = a.effect.target;
          const pos = (Number(el.dataset.holder) + 4 - me) % 4;
          const source = document.querySelector(pos ? '.p' + pos + ' .backs' :
            '#rack [data-card="' + el.dataset.joker + '"]');
          const origin = source.getBoundingClientRect(), card = el.getBoundingClientRect();
          if (Math.abs(card.left + card.right - origin.left - origin.right) > 1 ||
              Math.abs(card.top + card.bottom - origin.top - origin.bottom) > 1)
            throw new Error('joker did not start at its owner');
          if (a.effect.getTiming().duration > 600) throw new Error('reveal too slow');
          moves.push(Number(el.dataset.joker));
          if (mode === 'moving') {
            a.currentTime = a.effect.getTiming().duration / 5;
            continue;
          }
        }
        a.finish();
      }
      return moves.sort((a, b) => a - b);
    }, { me, hand: cardsFor(jokers)[me], mode, event, labels });
  };
  const text = (sel) => page.locator(sel).textContent();
  const bounds = async () => {
    const problems = await page.evaluate(() => {
      const box = (el) => el.getBoundingClientRect();
      const clash = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const mid = box(document.querySelector('.resist-message'));
      const felt = box(document.querySelector('.felt'));
      const errors = [];
      if (Math.abs(mid.left + mid.right - felt.left - felt.right) > 1)
        errors.push('announcement off center');
      const objects = [...document.querySelectorAll('.resist-message,.resist-card .face')];
      for (const el of objects) {
        const rect = box(el);
        if (rect.top < felt.top || rect.bottom > felt.bottom || el.scrollWidth > el.clientWidth + 1)
          errors.push('clipped ' + el.className);
        for (const other of [...objects, ...document.querySelectorAll('.player, #controls, #rack')])
          if (el !== other && clash(rect, box(other))) errors.push('overlap ' + other.className);
      }
      return errors;
    });
    assert.deepEqual(problems, [], JSON.stringify(page.viewportSize()));
  };

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const [width, height] of [[1366, 768], [844, 390], [568, 320]]) {
    await page.setViewportSize({ width, height });
    assert.deepEqual(await show(owners, 0), [53, 107]);
    assert.match(await text('.resist-message'), /云朵、青禾各亮一张大王请你先出/);
    assert.deepEqual(await page.locator('.resist-card').evaluateAll((a) => a.map((el) =>
      [el.dataset.holder, el.dataset.joker])), [['3', '107'], ['1', '53']]);
    await bounds();
    await shot('split-' + width);
    assert.deepEqual(await show([1, 1], 1), [53, 107]);
    assert.match(await text('.resist-message'), /你亮出两张大王清川领出/);
    await bounds();
    await shot('both-' + width);
    assert.deepEqual(await show(owners, 3, 'new', names.map((s) => s.repeat(5))), [53, 107]);
    await bounds();
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  assert.deepEqual(await show(owners, 0, 'moving'), [53, 107]);
  await shot('moving');
  await page.click('#controls [data-do=hint]', { trial: true });
  await page.evaluate(() => {
    const old = room;
    const top = { kind: 'single', cards: [room.hand[0]], high: 15, wild_as: [] };
    room = { ...room, turn: 1, hand: room.hand.slice(1), top,
      events: [...room.events, { seat: 0, action: 'play', play: top }] };
    render(old);
  });
  assert.equal(await page.locator('.resistance').count(), 0, 'a lead immediately replaces the reveal');
  assert.equal(await page.locator('.out.lead .face').count(), 1);
  assert.deepEqual(await show(owners, 2, 'reconnect'), []);
  assert.equal(await page.locator('.resist-card').count(), 2);
  await page.evaluate(() => render(room));
  assert.equal(await page.evaluate(() => document.getAnimations().filter((a) => a.id === 'resist').length), 0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await show(owners, 0), []);
  assert.equal(await page.locator('.resist-card').count(), 2);
  await page.click('[data-do=actions]');
  assert.match(await text('.log'), /青禾、云朵各亮一张大王抗贡 · 清川领出/);
  await page.keyboard.press('Escape');

  // Follow the actual replay controls. Seat 0 goes out on singles, then
  // seat 2 takes the wind. Both losing seats retain their original hands.
  const replayDeal = async (pair) => page.evaluate((hands) => {
    const events = [...room.events];
    for (const s of [0, 2]) {
      while (hands[s].length) {
        const card = hands[s].pop();
        events.push({ seat: s, action: 'play', play: { kind: 'single', cards: [card], high: rank(card), wild_as: [] } });
        if (s === 2 && !hands[s].length) break;
        for (const p of s === 0 ? [1, 2, 3] : [3, 1]) events.push({ seat: p, action: 'pass' });
      }
      if (s === 0) events.push({ seat: 0, action: 'wind', to: 2 });
    }
    openReplay({ ...room, phase: 'round_end', end_hands: hands, finish: [0, 2], events, review: [] });
  }, cardsFor(pair));
  for (const pair of [owners, [1, 1]]) {
    await show(pair, 0);
    await replayDeal(pair);
    await page.click('[data-frame=next]');
    assert.equal(await page.locator('.shown-hand [data-shown]').count(), 108);
    assert.equal(await page.locator('.replay-seat.just-acted').count(), new Set(pair).size);
    for (const [i, card] of [53, 107].entries())
      assert.equal(await page.locator('[data-seat="' + pair[i] + '"] .revealed-joker[data-shown="' + card + '"]').count(), 1);
    assert.match(await text('.replay-move'), /抗贡.*大王.*自己 领出/);
    await shot('replay-' + pair.join(''));
    await page.click('[data-frame=next]');
    assert.equal(await page.locator('.revealed-joker').count(), 0);
    await page.click('[data-frame=prev]');
    assert.equal(await page.locator('.revealed-joker').count(), 2);
    await page.click('[data-frame=first]');
    assert.equal(await page.locator('.revealed-joker').count(), 0);
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  assert.deepEqual(await show(owners, 0, 'legacy'), []);
  assert.match(await text('.felt .center'), /青禾 抗贡/);
  assert.equal(await page.locator('.resist-card').count(), 0);
  await replayDeal(owners);
  await page.click('[data-frame=next]');
  assert.doesNotMatch(await text('.replay-move'), /大王|上家/);
  assert.equal(await page.locator('.revealed-joker').count(), 0);
  console.log('PASS joker owners, resistance animation, reduced motion, reconnect, log and replay');
}

module.exports = { checkResistance };
