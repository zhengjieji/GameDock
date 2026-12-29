'use strict';

const assert = require('node:assert/strict');
const sorted = cards => [...cards].sort((a,b) => a-b);
const button = (p, op) => p.locator('[data-do="' + op + '"]:visible').last();
const tap = (p, op) => button(p, op).tap();
const card = (p, id) => p.locator('#rack [data-card="' + id + '"]').tap({position:{x:7,y:6}});
const ids = (p, suffix = '') => p.locator('#rack [data-card]' + suffix)
  .evaluateAll(nodes => nodes.map(c => Number(c.dataset.card))).then(sorted);

async function highlights(p, hand, options) {
  assert.deepEqual(await ids(p), sorted(hand));
  assert.deepEqual(await ids(p, '.eligible'), sorted(options));
  assert.deepEqual(await ids(p, '.dim'), sorted(hand.filter(c => !options.includes(c))));
  assert.equal(await p.locator('#rack [aria-pressed=true]').count(), 0);
  assert.ok(await button(p,'exchange').isDisabled());
}

async function pinned(p, cards) {
  const piles = await p.locator('#rack .fixed').evaluateAll(els =>
    els.map(g => Array.from(g.querySelectorAll('[data-card]'), c => Number(c.dataset.card))));
  assert.deepEqual(piles.map(sorted), [sorted(cards)]);
}

// Use two different ranks to make a custom pile, including a dimmed card
// where possible. Leave the card to be transferred out of this pile.
async function pin(p, skip) {
  const {hand,level,options} = await p.evaluate(() => room);
  const pool = hand.filter(c => c !== skip && c%54 !== (level-2)*4+2);
  const first = pool.find(c => !options.includes(c)) ?? pool[0];
  const pair = [first, pool.find(c => Math.floor(c%54/4) !== Math.floor(first%54/4))];
  await tap(p, 'manual');
  await p.waitForSelector('#rack.editing');
  assert.equal(await p.locator('#rack .dim,#rack .eligible').count(), 0);
  for (const id of pair) await card(p,id);
  assert.deepEqual(await ids(p, '[aria-pressed=true]'), sorted(pair));
  await tap(p, 'lock');
  await pinned(p,pair);
  await tap(p, 'manual');
  await p.waitForSelector('#rack:not(.editing)');
  return pair;
}

async function inspectTurn(p, sent, checkTable, screenshot) {
  const {hand,options,seq,phase,turn,me,events,turn_ms} = await p.evaluate(() => room);
  assert.equal(me,turn);
  assert.equal(turn_ms,90000);
  assert.equal(hand.length,phase === 'tribute' ? 27 : 28);
  if (phase === 'return') {
    const gift = events.find(e => e.action === 'tribute' && e.to === me);
    assert.ok(gift && hand.includes(gift.play.cards[0]));
  }
  const id = options[0];
  assert.ok(hand.includes(id));
  const clock = parseInt(await p.innerText('#clock-value'),10);
  await highlights(p,hand,options);
  await card(p,id);
  assert.deepEqual(await ids(p, '[aria-pressed=true]'), [id]);
  assert.ok(await button(p,'exchange').isEnabled());
  await tap(p, 'reset-hand');
  await p.waitForFunction(() => inDealOrder());
  await highlights(p,hand,options);
  await tap(p,'undo');
  assert.ok(await p.evaluate(() => !inDealOrder()));
  await tap(p,'redo');
  assert.ok(await p.evaluate(() => inDealOrder()));

  const [response] = await Promise.all([p.waitForResponse('**/api/arrange'), tap(p,'arrange')]);
  assert.ok(response.ok());
  assert.deepEqual(sorted(response.request().postDataJSON().cards), sorted(hand));
  await p.waitForFunction(() => groups.every(g => g.kind !== 'rank'));
  assert.deepEqual(await p.evaluate(() => groups), (await response.json()).groups);
  await highlights(p,hand,options);
  await card(p,id);
  const locked = await pin(p,id);
  await highlights(p,hand,options);
  await checkTable(p);
  await screenshot(p,phase + '-layout');
  await p.waitForFunction(start => parseInt(document.querySelector('#clock-value').textContent,10) < start, clock);
  assert.equal(await p.evaluate(() => room.seq),seq);
  assert.equal(sent.length,0,'editing submitted an exchange');
  const blocked = hand.find(c => !options.includes(c));
  if (blocked !== undefined) {
    await card(p,blocked);
    await highlights(p,hand,options);
  }
  await card(p,id);
  assert.equal(sent.length,0,'selecting a card submitted it');
  assert.deepEqual(await ids(p, '[aria-pressed=true]'), [id]);
  await tap(p,'exchange');
  await p.waitForFunction(revision => room.seq > revision,seq);
  assert.equal(sent.length,1);
  assert.equal(sent[0].action,phase);
  assert.deepEqual(sent[0].cards,[id]);
  return locked;
}

async function finish(pages) {
  await Promise.all(pages.map(p => tap(p,'autoplay')));
  await Promise.all(pages.map(p => p.waitForSelector('.round-showdown',{timeout:60000})));
  return pages[0].evaluate(() => ({round:room.round,winner:room.finish[0]}));
}

// Four independent clients take every action through the live UI and WebSockets.
async function checkExchangeLayout(visit, screenshot, checkTable) {
  const host = await visit(844,390);
  const pages = [host];
  try {
    await host.tap('[data-entry=create]');
    await host.selectOption('#friend-seconds','90');
    await tap(host,'create');
    const code = await host.innerText('.invite strong');
    for (const i of [1,2,3]) {
      const p = await visit(667,375,'#join=' + code);
      pages.push(p);
      await p.fill('#nickname','牌友' + i);
      await p.selectOption('#seat',String(i));
      await tap(p,'join');
      await p.waitForSelector('.waiting');
      assert.equal(await p.evaluate(() => room.me),i);
    }
    await host.waitForFunction(() => room.humans.every(Boolean));
    await tap(host,'start');
    await Promise.all(pages.map(async p => {
      await p.waitForSelector('#rack');
      await tap(p,'settings');
      await p.selectOption('#next-mode','balanced');
      await p.tap('dialog [data-do=close]');
    }));
    await host.selectOption('#pace','150');
    await host.waitForFunction(() => room.pace === 150);
    const sent = pages.map(() => []);
    pages.forEach((p,i) => p.on('request', req => {
      if (req.url().endsWith('/api/act')) sent[i].push(req.postDataJSON());
    }));
    let previous;
    for (;;) {
      previous = await finish(pages);
      await Promise.all(pages.map(p => tap(p,'autoplay')));
      await host.waitForFunction(() => !room.autoplay.some(Boolean));
      await Promise.all(pages.map(p => tap(p,'next')));
      await Promise.all(pages.map(p => p.waitForFunction(n => room.round === n+1, previous.round)));
      if (await host.evaluate(() => room.phase === 'tribute')) break;
      // Two red jokers can legitimately skip both exchanges.
      assert.ok(await host.evaluate(() => room.events[0]?.action === 'resist'));
    }
    await Promise.all(pages.map(async p => {
      await p.waitForFunction(() => groups.length && groups.every(g => g.kind !== 'rank'));
      assert.equal(await p.locator('#rack [data-card]').count(),27);
    }));
    const locks = new Map();
    locks.set(previous.winner, await pin(pages[previous.winner]));
    let steps = 0;
    while (await host.evaluate(() => room.phase !== 'play')) {
      const {turn,seq} = await host.evaluate(() => room);
      assert.ok(++steps <= 4);
      locks.set(turn,await inspectTurn(pages[turn],sent[turn],checkTable,screenshot));
      await Promise.all(pages.map(p => p.waitForFunction(n => room.seq > n,seq)));
      for (const [seat,locked] of locks) await pinned(pages[seat],locked);
    }
    assert.ok(steps === 2 || steps === 4);
    const deck = [];
    for (const [seat,p] of pages.entries()) {
      const hand = await ids(p);
      assert.equal(hand.length,27);
      if (locks.has(seat)) {
        // History from before the exchange may not resurrect a sent card.
        await tap(p,'undo');
        assert.deepEqual(await ids(p),hand);
        await tap(p,'redo');
        assert.deepEqual(await ids(p),hand);
        await pinned(p,locks.get(seat));
      }
      deck.push(...hand);
    }
    assert.equal(new Set(deck).size,108);
    const ended = await finish(pages);
    assert.equal(ended.round,previous.round+1);
    console.log('PASS four live seats, timed tribute, 28-card return, grouping, undo and confirmation');
  } finally {
    await Promise.all(pages.map(p => p.close()));
  }
}

module.exports = { checkExchangeLayout };
