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

module.exports = { deal };
