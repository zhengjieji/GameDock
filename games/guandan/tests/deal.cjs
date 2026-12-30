'use strict';

const assert = require('node:assert/strict');

// Fixed hands are for rack interaction only. A test that plays a turn must
// omit hand so the server's own deal and live socket stay authoritative.
async function deal(page, origin, hand) {
  if (hand) {
    assert.ok(hand.length > 0 && hand.length <= 27);
    assert.ok(hand.every((id) => Number.isInteger(id) && id >= 0 && id < 108));
    assert.equal(new Set(hand).size, hand.length, 'a physical card can appear only once');
    await page.route(
      '**/api/create',
      async (route) => {
        if (!route.request().postDataJSON().solo) return route.continue();
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const json = await response.json();
        json.state.hand = hand;
        json.state.counts[json.state.me] = hand.length;
        // Short racks represent a partially played deal. Supply a public
        // history consistent with the number of cards already shed, so
        // arrangement exercises the same seat bounds as a real game.
        if (hand.length < 27) {
          const spent = Array.from({ length: 108 }, (_, id) => id)
            .filter(id => !hand.includes(id))
            .slice(0, 27 - hand.length);
          const me = json.state.me;
          for (const id of spent) {
            const rank = 2 + Math.floor(id / 4);
            const high = rank === json.state.level ? 15 : rank;
            json.state.events.push({ seat: me, action: 'play',
              play: { kind: 'single', high, cards: [id], wild_as: [] } });
            for (let i = 1; i < 4; i++) {
              json.state.events.push({ seat: (me + i) % 4, action: 'pass' });
            }
          }
          json.state.trick = json.state.events.length;
        }
        await route.fulfill({ response, json });
      },
      { times: 1 }
    );
    // Don't let a live room snapshot replace the fixed rack.
    await page.routeWebSocket('**/ws', () => {});
  }
  await page.goto(origin);
  await page.locator('[data-do="solo"]').click();
  await page.waitForSelector('#rack [data-card]');
  await page.locator('#rack').evaluate(async (rack) => {
    await document.fonts.ready;
    await Promise.all(rack.getAnimations({ subtree: true }).map((animation) => animation.finished));
  });
  if (hand) {
    const ids = await page
      .locator('#rack [data-card]')
      .evaluateAll((nodes) => nodes.map((c) => Number(c.dataset.card)));
    assert.deepEqual(ids.sort(), [...hand].sort(), 'the rack must show the fixed solo deal');
  }
}

// Observe the actual room countdown on an idle table. No UI click or
// new state message is needed to suppress an update before automatic play.
async function checkUpdateCountdown(page) {
  await page.evaluate(() => {
    window.GameHub = { setUpdateWindow(safe) { window.canReload = safe; } };
    syncUpdateWindow();
  });
  await page.waitForFunction(() => window.canReload && nextDealSeconds(room) > 2);
  await page.waitForFunction(() => room.round === 2 && nextDealSeconds(room, true) <= 1.5 &&
    !window.canReload, null, {timeout: 10000});
}

module.exports = { deal, checkUpdateCountdown };
