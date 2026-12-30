'use strict';

// node tests/rooms.cjs <path to guandanlab> --partner-only
const assert = require('node:assert/strict');
const opposite = seat => (seat + 2) % 4;
const ordered = hand => [...hand].sort((a, b) => a - b);

// Each action comes from its own account. WebSocket delivery is asynchronous,
// so use the revision acknowledged by the previous move for the next one.
async function play(pages, state, cards) {
  const result = await pages[state.turn].evaluate(async ({ seq, cards }) => {
    const move = cards ? { action: 'play', cards } : { action: 'pass' };
    const r = await api('act', authData({ seq, ...move }));
    return { seq: r.seq, turn: r.turn, top: !!r.top, finish: r.finish };
  }, { seq: state.seq, cards });
  Object.assign(state, result);
}

async function passUntil(pages, state, done) {
  for (let i = 0; !done() && i < 3; i++) await play(pages, state);
  assert.ok(done(), 'play did not advance around the table');
}

async function caughtUp(pages, state) {
  await Promise.all(pages.map(p => p.waitForFunction(seq => room.seq === seq, state.seq)));
}

async function playToTwoFinishes(pages) {
  const state = await pages[0].evaluate(() => ({ seq: room.seq, turn: room.turn }));
  const hands = await Promise.all(pages.map(p => p.evaluate(() =>
    room.hand.map(id => ({ id, value: weight(id, room.level), rank: rank(id) }))
      .sort((a, b) => b.value - a.value)
  )));
  const leadOut = async seat => {
    while (hands[seat].length) {
      assert.equal(state.turn, seat);
      await play(pages, state, [hands[seat].shift().id]);
      if (hands[seat].length) await passUntil(pages, state, () => !state.top);
    }
  };
  // Save a small single for the last lead. An opponent must take the
  // trick to avoid a double victory and leave one player on each team.
  const first = state.turn;
  const lowest = hands[first].at(-1).value;
  const rivals = [(first + 1) % 4, (first + 3) % 4];
  let second = rivals.find(i => hands[i][0].value > lowest);
  let reply;
  if (second !== undefined) reply = [hands[second].shift().id];
  else {
    for (const i of rivals) {
      const cards = hands[i].find(c => hands[i].filter(d => d.rank === c.rank).length >= 4);
      if (!cards) continue;
      second = i;
      reply = hands[i].filter(c => c.rank === cards.rank).slice(0, 4).map(c => c.id);
      hands[i] = hands[i].filter(c => !reply.includes(c.id));
      break;
    }
  }
  assert.ok(reply);
  await leadOut(first);
  assert.deepEqual(state.finish, [first]);
  await passUntil(pages, state, () => state.turn === second);
  await play(pages, state, reply);
  await passUntil(pages, state, () => !state.top);
  await leadOut(second);
  assert.deepEqual(state.finish, [first, second]);
  await caughtUp(pages, state);
  return [first, second];
}

async function checkView(pages, seat) {
  const partner = opposite(seat);
  const viewer = pages[seat];
  const live = await pages[partner].evaluate(() => room.hand);
  const actual = await viewer.evaluate(() => ({
    me: room.me, hand: room.hand, seat: room.partner_view?.seat,
    cards: room.partner_view?.hand, top: document.querySelector('.p2 strong')?.textContent,
    editable: !!document.querySelector('.watching-partner button, #rack [data-card], #controls button'),
    shown: [...document.querySelectorAll('#rack [data-shown]')].map(c => Number(c.dataset.shown)),
  }));
  assert.equal(actual.me, seat);
  assert.equal(actual.seat, partner);
  assert.equal(actual.top, '我');
  assert.deepEqual(actual.hand, []);
  assert.ok(!actual.editable);
  assert.deepEqual(actual.cards, live);
  assert.deepEqual(ordered(actual.shown), ordered(live));
}

async function checkPermissions(pages, seat) {
  const actor = pages[seat];
  const result = await actor.evaluate(async () => {
    const other = (room.me + 1) % 4;
    // The seat field can never select which private projection is returned.
    const state = await api('state', authData({ seat: other }));
    const attempt = async (op, fields) => {
      try {
        await api(op, authData({ seat: room.turn, ...fields }));
        return 200;
      } catch (e) { return e.status; }
    };
    return {
      me: state.me, view: state.partner_view?.seat, action: await attempt('act', { action: 'pass' }),
      hint: await attempt('hint', {}),
      edit: await attempt('partner-layout', { round: room.round, layout: room.partner_view.hand.map(id => [id]) }),
    };
  });
  assert.deepEqual(result, { me: seat, view: opposite(seat), action: 400, hint: 400, edit: 409 });
  const player = pages[opposite(seat)];
  assert.ok(await player.evaluate(async () => {
    const state = await api('state', authData({ seat: (room.me + 2) % 4 }));
    return state.me === room.me && !state.partner_view && !state.end_hands && !state.review;
  }));
}

async function checkLayout(pages, seat, click, shot) {
  const player = pages[opposite(seat)], watcher = pages[seat];
  // Split first so the arrangement will always change, even for hands
  // that naturally fall into all their strongest groups.
  await click(player, 'manual');
  await player.evaluate(() => document.querySelectorAll('#rack [data-group-btn]').forEach(b => b.click()));
  await click(player, 'split');
  await click(player, 'manual');
  await watcher.waitForFunction(() => room.partner_view.layout?.length === 27);
  const before = await player.evaluate(() => api('state', authData()));
  await Promise.all(pages.map(p => p.evaluate(() => {
    const frames = [];
    window.arrangementFrames = frames;
    ws.addEventListener('message', event => {
      if (event.data === 'pong') return;
      const data = JSON.parse(event.data);
      frames.push([data.seq, data.partner_view?.seat]);
    });
  })));
  const [response] = await Promise.all([
    player.waitForResponse('**/api/partner-layout'),
    click(player, 'arrange'),
  ]);
  assert.equal(response.status(), 200);
  const layout = await player.evaluate(() => [...document.querySelectorAll('#rack .group')].map(g =>
    [...g.querySelectorAll('[data-card]')].map(c => Number(c.dataset.card))
  ));
  assert.ok(layout.length < 27);
  await watcher.waitForFunction(order =>
    JSON.stringify(room.partner_view.layout) === JSON.stringify(order), layout);
  assert.deepEqual(await watcher.evaluate(() => [...document.querySelectorAll('#rack .group')].map(g =>
    [...g.querySelectorAll('[data-shown]')].map(c => Number(c.dataset.shown))
  )), layout);
  const after = await player.evaluate(() => api('state', authData()));
  assert.equal(after.seq, before.seq);
  assert.equal(after.turn, before.turn);
  assert.ok(after.elapsed_ms >= before.elapsed_ms, 'layout reset the active turn clock');
  for (const [index, p] of pages.entries()) {
    assert.deepEqual(await p.evaluate(() => arrangementFrames),
      index === seat ? [[before.seq, opposite(seat)]] : [], 'layout sent to wrong viewer');
  }
  const place = await watcher.evaluate(() => room.finish.indexOf(room.me) + 1);
  await shot(watcher, 'partner-place-' + place);
}

async function checkNextPlay(pages) {
  // Two passes grant the second finisher's partner the lead. Confirm that
  // a layout shared before the play cannot resurrect the departed card.
  const state = await pages[0].evaluate(() => ({ seq: room.seq, turn: room.turn, top: !!room.top }));
  await passUntil(pages, state, () => !state.top);
  await caughtUp(pages, state);
  const actor = state.turn;
  const card = await pages[actor].evaluate(() => room.hand[0]);
  await play(pages, state, [card]);
  await caughtUp(pages, state);
  const watcher = pages[opposite(actor)];
  await watcher.waitForFunction(() => room.partner_view.layout?.flat().length === 26);
  assert.equal(await watcher.locator('#rack [data-shown="' + card + '"]').count(), 0);
  assert.equal(await watcher.getAttribute('.o0[data-out]', 'data-out'), String(actor));
  await checkView(pages, opposite(actor));
}

module.exports = async function partner({ user, click, people, dock, shot }) {
  const host = await user('owner');
  await host.click('[data-entry=create]');
  await host.selectOption('#friend-seconds', '0');
  await click(host, 'create');
  const code = await host.innerText('.invite strong');
  people.g123.room = code;
  const pages = [host];
  for (const id of ['player1', 'player2', 'g123']) {
    const p = await user(id, '/#join=' + code);
    await p.click('#setup-table [data-position="' + pages.length + '"]');
    await click(p, 'join');
    await p.waitForSelector('.waiting');
    assert.equal(await p.evaluate(() => room.me), pages.length);
    pages.push(p);
  }
  await host.waitForFunction(() => room.online.every(Boolean));
  await Promise.all(pages.map(async p => {
    await p.emulateMedia({ reducedMotion: 'reduce' });
    if (process.env.SHOTS) await p.setViewportSize({ width: 1366, height: 768 });
  }));
  await click(host, 'start');
  await Promise.all(pages.map(p => p.waitForSelector('#rack [data-card]')));
  const [first, second] = await playToTwoFinishes(pages);
  for (const i of [first, second]) {
    await checkView(pages, i);
    await checkPermissions(pages, i);
  }
  for (const i of [first, second]) {
    await checkLayout(pages, i, click, shot);
    const p = pages[i];
    const original = await p.evaluate(() => room.partner_view.layout);
    await p.reload();
    await p.addStyleTag({ url: '/_hub/header.css' });
    await p.waitForSelector('.watching-partner #rack [data-shown]');
    await checkView(pages, i);
    assert.deepEqual(await p.evaluate(() => room.partner_view.layout), original);
  }
  await checkNextPlay(pages);
  const { rooms: [live] } = await dock('rooms');
  assert.ok(!JSON.stringify(live).includes('partner_view'));
  await dock('close', { code, id: live.id });
  await Promise.all(pages.map(p => p.close()));
  delete people.g123.room;
  console.log('PASS two human finishers, private layout sync, read-only views, reload and unchanged turn clock');
};
