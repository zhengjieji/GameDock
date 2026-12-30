'use strict';

const assert = require('node:assert/strict');
const op = (p, cmd) => p.locator('[data-do="' + cmd + '"]').first();
const pileKey = p => JSON.stringify([p.kind,p.high,p.cards,p.wild_as]);

// Release an actual arrangement response after control has changed.
async function delegateWhileEditing(solo) {
  await solo.locator('#rack [data-card]').last().tap();
  await op(solo, 'lock').tap();
  await solo.waitForSelector('#rack .fixed');
  await op(solo, 'manual').tap();
  await solo.waitForSelector('.desk.manual');
  const url = '**/api/arrange';
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  await solo.route(url, async route => {
    const response = await route.fetch();
    await hold;
    await route.fulfill({ response });
  }, {times:1});
  const response = solo.waitForResponse(url);
  try {
    await Promise.all([solo.waitForRequest(url), op(solo, 'arrange').tap()]);
    await op(solo, 'autoplay').tap();
    await solo.waitForSelector('[data-do=autoplay][aria-pressed=true]');
    await op(solo, 'pause').tap();
    await solo.waitForSelector('.pause-cover');
  } finally {
    release();
  }
  await (await response).finished();
  await solo.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(await solo.evaluate(() => !manual && !selected.length && !snapshots.length && !redoStack.length));
  assert.equal(await solo.locator('#rack .fixed,.desk.manual').count(), 0);
  assert.equal(await solo.locator('#hand-tools button').count(), 0);
  const { plan, shown } = await solo.evaluate(() => ({ plan: room.autoplay_groups, shown: groups }));
  assert.deepEqual(shown.map(pileKey).sort(), plan.map(pileKey).sort());
  return shown;
}

// Observe each rendered revision, including exchanges that last only one AI turn.
async function observeHands(page) {
  await page.evaluate(() => {
    const frames = window.delegatedHands = [];
    new MutationObserver(() => {
      if (!room?.autoplay[room.me] || tab !== 'table' || isEnd(room) || !document.querySelector('#rack')) return;
      if (frames.at(-1)?.seq === room.seq) return;
      // A finished viewer sees their partner's cards, never their own controls.
      if (room.partner_view) {
        const shown = Array.from(document.querySelectorAll('#rack [data-shown]'),
          card => Number(card.dataset.shown)).sort((a, b) => a - b);
        frames.push({ seq:room.seq, round:room.round, phase:room.phase, hand:room.hand,
          watched:room.partner_view.hand, shown, actions:document.querySelectorAll('.desk button').length });
        return;
      }
      const piles = Array.from(document.querySelectorAll('#rack .group'), pile =>
        Array.from(pile.querySelectorAll('[data-card]'), card => Number(card.dataset.card)));
      frames.push({
        seq:room.seq, round:room.round, phase:room.phase, hand:room.hand, plan:room.autoplay_groups,
        rendered:groups, piles, editing:manual || snapshots.length || redoStack.length || selected.length,
      });
    }).observe(document.querySelector('main'), {childList:true,subtree:true});
  });
}
async function checkHands(page) {
  const hands = await page.evaluate(() => window.delegatedHands);
  for (const round of [1,2]) {
    const frames = hands.filter(f => f.round === round);
    assert.equal(frames[0]?.hand.length,27);
    assert.ok(frames.some(f => f.hand.length < 27));
    let previous;
    for (const f of frames) {
      const context = [round,f.seq,f.phase].join(' ');
      if (f.watched) {
        assert.equal(f.hand.length, 0, context);
        assert.equal(f.actions, 0, context);
        assert.deepEqual(f.shown, f.watched.slice().sort((a,b) => a-b), context);
        continue;
      }
      assert.ok(!f.editing, context);
      assert.deepEqual(f.piles,f.rendered.map(p => p.cards),context);
      assert.deepEqual(f.rendered.map(pileKey).sort(),f.plan.map(pileKey).sort(),context);
      if (previous) {
        const before = previous.rendered.map(pileKey), after = f.rendered.map(pileKey);
        if (previous.hand.length === f.hand.length && previous.hand.every(c => f.hand.includes(c)))
          assert.deepEqual(after,before,'unchanged hand moved on revision ' + context);
        assert.deepEqual(before.filter(g => after.includes(g)),after.filter(g => before.includes(g)),context);
      }
      previous = f;
    }
  }
}

// Two real sessions and two open seats. Exercise the entire transition over WebSocket.
async function checkAutoplay(visit, screenshot) {
  const host = await visit(844, 390);
  const guest = await visit(667, 375);
  try {
    const solo = await visit(844, 390);
    try {
      await solo.selectOption('#solo-pace', '1300');
      await op(solo, 'solo').tap();
      const shown = await delegateWhileEditing(solo);
      const paused = await solo.evaluate(() => room.events.length);
      await solo.reload();
      await solo.waitForSelector('.pause-cover');
      assert.ok(await solo.evaluate(() => room.paused && room.autoplay[room.me]));
      assert.deepEqual(await solo.evaluate(() => groups),shown);
      await solo.tap('.pause-cover [data-do=autoplay]');
      await solo.waitForFunction(() => room.paused && !room.autoplay[room.me]);
      assert.equal(await solo.evaluate(() => room.events.length), paused);
      assert.deepEqual(await solo.evaluate(() => groups),shown);
      assert.ok(await solo.evaluate(() => !('autoplay_groups' in room)));
      await solo.tap('.pause-cover [data-do=pause]');
      await solo.waitForFunction(() => !room.paused && !document.querySelector('.desk').inert);
      assert.equal(await op(solo, 'autoplay').getAttribute('aria-pressed'), 'false');
      assert.ok(await op(solo, 'undo').isDisabled());
      assert.ok(await op(solo, 'redo').isDisabled());
      await op(solo, 'autoplay').tap();
      await solo.waitForSelector('[data-do=autoplay][aria-pressed=true]');
      await op(solo, 'pause').tap();
      await solo.tap('.pause-cover [data-do=pause]');
      await solo.waitForFunction(() => !room.paused && room.autoplay[room.me] && document.querySelector('.desk').inert);
    } finally {
      await solo.close();
    }
    await host.tap('[data-entry=create]');
    assert.equal(await host.innerText('#friend-seconds option:checked'), '倒计时 30 秒');
    await host.selectOption('#friend-seconds', '0');
    await op(host, 'create').tap();
    const code = await host.innerText('.invite strong');
    await guest.tap('[data-entry=join]');
    await guest.fill('#code', code);
    await guest.tap('[data-position="1"]');
    await op(guest, 'join').tap();
    await host.waitForFunction(() => room.humans[1]);
    await op(host, 'start').tap();
    await guest.waitForSelector('#rack');
    await op(guest, 'autoplay').tap();
    await host.waitForFunction(() => room.autoplay[1]);
    await op(guest, 'autoplay').tap();
    await host.waitForFunction(() => !room.autoplay[1]);
    await guest.waitForFunction(() => !document.querySelector('.desk').inert);
    await host.selectOption('#pace', '150');
    await host.waitForFunction(() => room.pace === 150);
    await observeHands(host);
    await Promise.all([op(guest, 'autoplay').tap(), op(host, 'autoplay').tap()]);
    await host.waitForFunction(() => room.autoplay[1] && room.autoplay[0]);
    assert.ok(await host.locator('.desk').evaluate((el) => el.inert));
    await guest.reload();
    await guest.waitForSelector('[data-do=autoplay][aria-pressed=true]');
    await screenshot(guest, 'auto-guest');
    const finish = (p) => p.waitForSelector('.round-showdown', { timeout: 50000 });
    await Promise.all([finish(host), finish(guest)]);
    for (const p of [host, guest]) {
      assert.equal(await p.locator('.results, #turn-clock').count(), 0);
      assert.equal(await op(p, 'autoplay').getAttribute('aria-pressed'), 'true');
      assert.deepEqual(await p.evaluate(() => room.autoplay), [true,true,false,false]);
      assert.deepEqual(await p.evaluate(() => room.ready), [false,false,false,false]);
      assert.ok(await p.evaluate(() => room.events.some((e) => e.autoplay) &&
        room.events.every((e) => !e.timeout)));
      assert.ok(await p.evaluate(() => room.end_hands.every((h, i) =>
        document.querySelectorAll('[data-seat="' + i + '"] .remaining .face').length === h.length)));
    }
    await op(guest, 'next').tap();
    await host.waitForFunction(() => room.ready[1]);
    await guest.waitForSelector('[data-do=next]:disabled');
    // The guest can still reclaim control after readying. The host keeps delegating.
    await op(guest, 'autoplay').tap();
    await host.waitForFunction(() => !room.autoplay[1]);
    assert.deepEqual(await host.evaluate(() => room.ready), [false,true,false,false]);
    await guest.reload();
    await finish(guest);
    assert.equal(await op(guest, 'autoplay').getAttribute('aria-pressed'), 'false');
    assert.ok(await op(guest, 'next').isDisabled());
    await screenshot(host, 'friend-ready');
    await op(guest, 'thisReview').tap();
    await guest.waitForSelector('.four-hands');
    await op(host, 'next').tap();
    for (const p of [host, guest]) {
      await p.waitForFunction(() => room.round === 2 && !!document.querySelector('#rack'));
      assert.ok(await p.evaluate(() => !room.end_hands && !room.ready && !room.paused));
      assert.deepEqual(await p.evaluate(() => room.autoplay), [true,false,false,false]);
      assert.equal(await op(p, 'autoplay').getAttribute('aria-pressed'), String(p === host));
      assert.equal(await p.locator('.round-showdown,.four-hands').count(), 0);
    }
    await op(guest, 'autoplay').tap();
    await host.waitForFunction(() => room.events.some(e =>
      e.seat === room.me && e.autoplay && !e.timeout && ['play','pass'].includes(e.action)));
    await Promise.all([finish(host), finish(guest)]);
    await checkHands(host);
    for (const p of [host, guest]) {
      assert.deepEqual(await p.evaluate(() => room.autoplay), [true,true,false,false]);
      assert.ok(await p.evaluate(() => room.round === 2 && !room.ready.some(Boolean)));
    }
    const readyRequests = [];
    for (const p of [host, guest]) {
      p.on('request', req => {
        if (new URL(req.url()).pathname === '/api/next') readyRequests.push(req.method());
      });
      assert.ok(await p.evaluate(() => room.next_in_ms > 0 && room.next_in_ms <= 10000));
    }
    const start = await op(host, 'next').boundingBox();
    assert.match(await op(host, 'next').innerText(), /^下一副\s*\d+s$/);
    await op(guest, 'thisReview').tap();
    await guest.waitForSelector('.four-hands');
    await guest.waitForSelector('.reviewbar .deal-clock');
    assert.equal(await guest.evaluate(() => room.paused),false);
    await host.waitForFunction(() => parseInt(document.querySelector('.deal-clock').textContent) <= 8);
    assert.deepEqual(await op(host, 'next').boundingBox(),start, 'timer changes must not move the controls');
    await screenshot(host,'next-countdown');
    await screenshot(guest,'review-countdown');
    await host.reload();
    await host.waitForFunction(() => room?.round === 2 && room.next_in_ms < 9000);
    await require('./deal.cjs').checkUpdateCountdown(host);
    await Promise.all([host, guest].map(p => p.waitForFunction(() =>
      room.round === 3 && tab === 'table' && room.next_in_ms === null &&
      !!document.querySelector('#rack') && !document.querySelector('.deal-clock,.four-hands'),
    null,{timeout:14000})));
    assert.equal(await host.evaluate(() => window.canReload), false);
    assert.deepEqual(readyRequests,[], 'only the server advances an unattended countdown');
    console.log('PASS delegated hands, late edits, reload, early readiness and timed deal during review');
  } finally {
    await Promise.all([host.close(), guest.close()]);
  }
}

module.exports = { checkAutoplay };
