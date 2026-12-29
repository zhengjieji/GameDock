'use strict';
const assert = require('node:assert/strict');
const rack = (p) => p.evaluate(() => groups.map((g) => g.cards));
const tap = (p, op) => p.tap('[data-do="' + op + '"]');

// Keep the real server result in flight while the player selects a card.
async function lateReply(page, op) {
  const url = '**/api/' + (op === 'hint' ? 'hint' : 'arrange');
  let release;
  const hold = new Promise((resolve) => (release = resolve));
  await page.route(
    url,
    async (route) => {
      const response = await route.fetch();
      await hold;
      await route.fulfill({ response });
    },
    { times: 1 }
  );
  const result = page.waitForResponse(url);
  const request = page.waitForRequest(url);
  await tap(page, op);
  await request;
  const before = await rack(page);
  const id = before.at(-1).at(-1);
  try {
    await page.tap('[data-card="' + id + '"]');
    await page.waitForSelector('[data-do=play]:enabled');
  } finally {
    release();
  }
  const reply = await result;
  assert.ok(reply.ok());
  await reply.finished();
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  assert.deepEqual(await rack(page), before, op + ' changed a hand after a new input');
  assert.deepEqual(await page.evaluate(() => selected), [id]);
  assert.equal(await page.locator('.actions[data-hint]').count(), 0);
  await tap(page, 'clear');
}

async function checkAssistance(visit, screenshot) {
  const page = await visit(844, 390);
  await page.selectOption('#deal-mode', 'balanced');
  const first = page.waitForResponse('**/api/arrange');
  await tap(page, 'solo');
  const response = await first;
  assert.equal(response.request().postDataJSON().mode, 'balanced');
  await page.waitForSelector('[data-do=undo]:enabled');
  assert.deepEqual(
    await rack(page),
    (await response.json()).groups.map((g) => g.cards)
  );
  await screenshot(page, 'deal-balanced');
  await lateReply(page, 'hint');
  await lateReply(page, 'arrange');
  // Undo the opening arrangement. A reload must respect this manual choice.
  await tap(page, 'undo');
  const original = await rack(page);
  const requests = [];
  page.on('request', (req) => {
    if (req.url().endsWith('/api/arrange')) requests.push(req);
  });
  await page.reload();
  await page.waitForSelector('#rack');
  assert.deepEqual(await rack(page), original);
  assert.equal(requests.length, 0);
  await page.close();
  const slowDeal = await visit(667, 375);
  await slowDeal.selectOption('#deal-mode', 'balanced');
  await lateReply(slowDeal, 'solo');
  await slowDeal.close();
  await checkAutoPass(await visit(844, 390), screenshot);
  console.log('PASS automatic deal layout, late suggestions, and optional forced passes');
}

// Have the opening seat shed all but its three lowest cards and a high card.
// Two single-card exchanges then exercise both branches of can_beat without
// mocking any deals, prompts, turn changes or actions.
async function checkAutoPass(page, screenshot) {
  const post = async (path, data) => {
    const r = await page.request.post(new URL('/api/' + path, page.url()).href, { data });
    assert.ok(r.ok(), await r.text());
    return r.json();
  };
  const issued = [await post('create', { level: 2, seconds: 0 })];
  const code = issued[0].state.code;
  for (let seat = 1; seat < 4; seat++) issued.push(await post('join', { code, seat }));
  const seatKey = (i) => ({ code, token: issued[i].token });
  let state = await post('start', { ...seatKey(0), seq: issued[3].state.seq });
  const lead = state.turn;
  const hands = await Promise.all(issued.map((_, i) => post('state', seatKey(i))));
  const sorted = await page.evaluate(
    (hands) =>
      hands.map(({ hand, level }) =>
        hand.map((id) => ({ id, high: weight(id, level) })).sort((a, b) => a.high - b.high)
      ),
    hands
  );
  const cards = sorted[lead];
  const others = sorted.flatMap((h, i) => (i === lead ? [] : h.map((c) => ({ ...c, seat: i }))));
  const first = others.find((c) => c.high > cards[0].high && c.high < cards.at(-1).high);
  const second = others.find((c) => c.high > cards[2].high && c !== first);
  assert.ok(first && second, 'need two distinct replies to the two low singles');
  const act = async (play = null) => {
    state = await post('act', {
      ...seatKey(state.turn),
      seq: state.seq,
      ...(play ? { action: 'play', ...play } : { action: 'pass' }),
    });
  };
  const cycle = async (reply = null) => {
    for (let i = 0; i < 3; i++) await act(state.turn === reply?.seat ? { cards: [reply.id] } : null);
    assert.equal(state.turn, lead);
  };
  const plan = await post('arrange', { cards: cards.slice(3, -1).map((c) => c.id), level: 2 });
  for (const play of plan.groups) {
    await act(play);
    await cycle();
  }
  // Resume that seat in the actual UI and opt in via the table settings.
  await page.evaluate((key) => save('seat', key, sessionStorage), seatKey(lead));
  await page.reload();
  await page.waitForSelector('#rack');
  await tap(page, 'settings');
  assert.equal(await page.isChecked('#auto-pass'), false);
  await page.check('#auto-pass');
  await page.tap('dialog [data-do=close]');
  const replies = [];
  page.on('request', (req) => {
    if (req.url().endsWith('/api/act')) replies.push(req.postDataJSON().action);
  });
  const single = async (card) => {
    await page.waitForFunction((seq) => room.seq === seq, state.seq);
    await page.tap('[data-card="' + card.id + '"]', { position: { x: 6, y: 6 } });
    const result = page.waitForResponse('**/api/act');
    await tap(page, 'play');
    state = await (await result).json();
  };
  await single(cards[0]);
  await cycle(first);
  await page.waitForFunction(() => room.can_beat === true);
  await page.waitForTimeout(900);
  assert.deepEqual(replies, ['play']);
  await single(cards.at(-1));
  await cycle();
  await single(cards[1]);
  await cycle(second);
  await page.waitForFunction(() => room.can_beat === false);
  assert.match(await page.innerText('#controls'), /无牌可压/);
  await screenshot(page, 'forced-pass');
  await page.waitForFunction((seq) => room.seq === seq + 1, state.seq);
  assert.deepEqual(replies, ['play', 'play', 'play', 'pass']);
  const last = await page.evaluate(() => room.events.at(-1));
  assert.equal(last.action, 'pass');
  assert.equal(last.seat, lead);
  assert.ok(!last.timeout);
  await page.close();
}
module.exports = { checkAssistance };
