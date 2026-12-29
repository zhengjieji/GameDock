// Fixed public snapshots isolate the geometry of each seat. Gameplay is
// exercised against a separate, unmodified server session in browser.cjs.
'use strict';
const assert = require('node:assert/strict');

async function checkPositions(page, reference) {
  const result = await page.evaluate(() => {
    const box = (selector) => {
      const b = document.querySelector(selector)?.getBoundingClientRect();
      return (
        b && b.width && { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height }
      );
    };
    const errors = [];
    const center = box('#game').x;
    const same = (a, b, label) => {
      if (Math.abs(a - b) > 0.75) errors.push([label, a, b]);
    };
    const mirror = (a, b) => {
      const l = box(a),
        r = box(b);
      if (l && r) {
        same((l.x + r.x) / 2, center, a + ' horizontal reflection');
        same(l.y, r.y, a + ' vertical alignment');
      }
    };
    mirror('.p1', '.p3');
    mirror('.o1', '.o3');
    for (const selector of ['.p2', '.o2', '.o0', '#controls .actions', '#controls .edit-actions']) {
      const b = box(selector);
      if (b) same(b.x, center, selector + ' center');
    }
    if (box('.o1') && box('.o2') && box('.o0'))
      same((box('.o2').y + box('.o0').y) / 2, box('.o1').y, 'card cross');
    for (const selector of [
      '.score > span',
      '#live-bar .gamebar > .inline > *',
      '#controls button',
      '#hand-tools button',
    ]) {
      const nodes = [...document.querySelectorAll(selector)]
        .map((n) => n.getBoundingClientRect())
        .filter((b) => b.width);
      for (const [i, b] of nodes.entries()) {
        same(b.top + b.height / 2, nodes[0].top + nodes[0].height / 2, selector + ' baseline');
        if (i && nodes[i - 1].right > b.left + 0.5) errors.push([selector, 'overlapping targets']);
      }
    }
    const order = [
      'pass',
      'hint',
      'play',
      'manual',
      'undo',
      'redo',
      'reset-hand',
      'arrange',
      'modes',
      'settings',
      'actions',
    ];
    const slots = Object.fromEntries(
      order.map((op) => [op, box('[data-do="' + op + '"]')]).filter(([, b]) => b)
    );
    if (slots.pass && slots.hint && slots.play) {
      same(slots.pass.w, slots.play.w, 'action widths');
      same(slots.pass.w, slots.hint.w, 'middle button width');
      same(slots.hint.x - slots.pass.x, slots.play.x - slots.hint.x, 'action gaps');
    }
    const targets = [
      ...document.querySelectorAll(
        '.out,.out .lead-tag,.felt .timing,.felt .seat-meta strong,.felt .seat-meta span,.felt .backs,.decision .actions,.decision .caption'
      ),
    ];
    for (const [i, node] of targets.entries()) {
      const a = node.getBoundingClientRect();
      if (!a.width || !a.height) continue;
      for (const n of targets.slice(i + 1)) {
        if (node.contains(n)) continue;
        const b = n.getBoundingClientRect();
        if (
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
        )
          errors.push(['overlap', node.className, n.className, a.toJSON(), b.toJSON()]);
      }
    }
    return { slots, errors };
  });
  assert.deepEqual(result.errors, []);
  for (const [op, b] of Object.entries(result.slots)) {
    const base = reference?.[op];
    if (base)
      for (const k of ['x', 'y', 'w', 'h'])
        assert.ok(
          Math.abs(base[k] - b[k]) < 1,
          op + ' changed ' + k + ' from ' + base[k] + ' to ' + b[k]
        );
  }
  return result.slots;
}

async function checkSeats(visit, screenshot) {
  for (const [width, height] of [
    [1366, 850],
    [844, 390],
    [667, 375],
  ]) {
    const page = await visit(width, height);
    await page.waitForSelector('.portal');
    await screenshot(page, 'lobby-' + width);
    await page.routeWebSocket('**/ws', () => {});
    const play = (seat, rank) => ({
      seat,
      action: 'play',
      play: {
        kind: 'full',
        high: rank,
        cards: [rank * 4 - 8, rank * 4 - 7, rank * 4 - 6, rank * 4 - 4, rank * 4 - 3],
        wild_as: [],
      },
    });
    const events = [play(0, 4), play(1, 6), play(2, 8), play(3, 10)];
    await page.route('**/api/create', async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      assert.equal(json.state.me, 0);
      Object.assign(json.state, {
        level: 10,
        levels: [10, 14],
        round: 12,
        turn: 0,
        leader: 3,
        top: events[3].play,
        events,
        names: ['我', '下家', '对家队友', '上家'],
        hand: [0, 1, 2, 3, 4, 5, 6, 7, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53],
        counts: [22, null, null, null],
        reports: [null, 10, 8, null],
      });
      await route.fulfill({ response, json });
    });
    await page.click('[data-do=solo]');
    await page.waitForSelector('.o1');
    assert.equal(await page.innerText('.score .level b'), '10');
    assert.equal(await page.innerText('.p1 .report'), '报 10');
    assert.equal(await page.innerText('.p2 .report'), '报 8');
    assert.equal(await page.locator('.p3 .seat-meta span').count(), 0);
    const ref = await checkPositions(page);
    await screenshot(page, 'seats-' + width);
    await page.click('[data-do=manual]');
    await checkPositions(page, ref);
    await page.click('[data-do=manual]');
    await checkPositions(page, ref);
    await page.close();
  }
  console.log('PASS centered controls, mirrored plays, level and current report markers');
}
module.exports = { checkSeats, checkPositions };
