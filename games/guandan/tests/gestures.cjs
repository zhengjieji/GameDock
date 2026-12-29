// Exercise the solo table with browser hit testing and native mouse and touch input.
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { deal } = require('./deal.cjs');
const { checkRack, sizes, phones } = require('./alignment.cjs');

const deck = [
  53, 52, 2, 48, 47, 43, 42, 40, 39, 38, 35, 34, 33, 31, 27, 23, 22, 21, 20, 19, 18, 15, 14, 13, 11, 10,
  9,
];
const sample = [[2], [43, 41, 40], [31], [27], [23, 22, 21, 20], [19], [15]];
const sorted = (ids) => [...ids].sort((a, b) => a - b);
const button = (p, name) => p.locator('[data-do="' + name + '"]').first();
const click = (p, name) => button(p, name).click();
const card = (p, id) => p.locator('#rack [data-card="' + id + '"]');
const label = (p, id) =>
  p
    .locator('#rack .group')
    .filter({ has: p.locator('[data-card="' + id + '"]') })
    .locator('[data-group-btn]');
const settle = (p) =>
  p.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
async function layout(p) {
  return p
    .locator('#rack .group')
    .evaluateAll((groups) =>
      groups.map((g) => Array.from(g.querySelectorAll('[data-card]'), (c) => Number(c.dataset.card)))
    );
}
async function expectLayout(p, expected, reason) {
  assert.deepEqual(await layout(p), expected, reason);
}
async function selected(p, expected, reason) {
  const ids = await p
    .locator('#rack [data-card][aria-pressed="true"]')
    .evaluateAll((nodes) => nodes.map((c) => Number(c.dataset.card)));
  assert.deepEqual(sorted(ids), sorted(expected), reason);
}
async function point(p, id) {
  // Hit the visible rank, not the hidden center of an overlapped card.
  const b = await card(p, id).boundingBox();
  const pos = [Math.round(b.x + b.width / 2), Math.round(b.y + 7)];
  const hit = await p.evaluate(
    ([x, y]) => document.elementFromPoint(x, y)?.closest('[data-card]')?.dataset.card,
    pos
  );
  assert.equal(hit, String(id), 'card ' + id + ' must be reachable at ' + pos);
  return pos;
}
async function drag(p, from, to, during) {
  await p.mouse.move(...from);
  await p.mouse.down();
  await p.mouse.move(...to);
  if (during) await during();
  await p.mouse.up();
}
async function arrange(p) {
  const free = await p
    .locator('#rack .group:not(.fixed) [data-card]')
    .evaluateAll((nodes) => nodes.map((node) => Number(node.dataset.card)));
  const rack = await p.locator('#rack').elementHandle();
  const [response] = await Promise.all([p.waitForResponse('**/api/arrange'), click(p, 'arrange')]);
  assert.ok(response.ok());
  assert.deepEqual(
    sorted(response.request().postDataJSON().cards),
    sorted(free),
    'submit only unlocked cards'
  );
  // Undo may already be enabled after manual edits.
  await rack.waitForElementState('hidden');
  await p.waitForSelector('[data-do="undo"]:enabled');
}

// Compare the same physical cards, including cards that move from the top
// of a pile to its exposed end. Measure glyphs as well as button boxes.
async function dimensions(p, ids) {
  await settle(p);
  const state = await p.locator('#rack').evaluate((rack) => {
    const bounds = rack.getBoundingClientRect();
    const errors = [];
    const metrics = {};
    if (document.documentElement.scrollWidth > innerWidth + 1) errors.push('page overflows');
    for (const c of rack.querySelectorAll('[data-card]')) {
      const id = c.dataset.card;
      const r = c.getBoundingClientRect();
      const title = c.querySelector('span');
      const value = title.getBoundingClientRect();
      const suit = title.querySelector('i');
      const rank = title.querySelector('b');
      const range = document.createRange();
      range.selectNodeContents(rank);
      const glyph = range.getBoundingClientRect();
      // Keep Chromium's 1/64 CSS pixel layout units. Translated rects carry
      // extra floating-point noise (e.g. 83.187499 and 83.187501).
      metrics[id] = [
        r.width,
        r.height,
        getComputedStyle(rank).fontSize,
        glyph.height,
        getComputedStyle(suit).fontSize,
        suit.getBoundingClientRect().height,
      ].map((v) => (typeof v === 'number' ? Math.round(v * 64) / 64 : v));
      const limit = c.nextElementSibling?.getBoundingClientRect().top ?? r.bottom;
      if (
        r.left < bounds.left - 1 ||
        r.right > bounds.right + 1 ||
        r.left < 0 ||
        r.right > innerWidth + 1
      )
        errors.push('card ' + id + ' outside rack');
      if (value.left < r.left - 1 || value.right > r.right + 1 || value.bottom > limit + 1)
        errors.push(['clipped rank', id, value.width, r.width, value.bottom - limit]);
      if (glyph.height < 9 || r.width < 24 || r.height < 32) errors.push('unreadable ' + id);
    }
    return { errors, metrics };
  });
  assert.deepEqual(state.errors, []);
  await checkRack(p);
  assert.deepEqual(sorted(Object.keys(state.metrics).map(Number)), sorted(ids));
  const first = state.metrics[ids[0]];
  for (const [id, m] of Object.entries(state.metrics)) {
    assert.deepEqual(m.slice(0, 2), first.slice(0, 2), 'all cards use the same dimensions');
    if (id % 54 < 52)
      assert.deepEqual(
        m.slice(2),
        state.metrics[ids.find((i) => i % 54 < 52)].slice(2),
        'rank and suit size must not depend on pile position'
      );
  }
  return state.metrics;
}
async function checkArt(p) {
  const jokers = await p.locator('#rack .joker').evaluateAll((nodes) =>
    nodes.map((el) => {
      const s = el.querySelector('svg');
      const b = s?.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return {
        name: el.getAttribute('aria-label'),
        text: el.textContent,
        visible:
          b &&
          b.width > 18 &&
          b.height > 18 &&
          b.bottom <= r.bottom + 1 &&
          b.right <= r.right + 1 &&
          b.left >= r.left - 1 &&
          getComputedStyle(s).visibility === 'visible',
        shape: s && Array.from(s.querySelectorAll('path'), (v) => v.getAttribute('d')).join(''),
      };
    })
  );
  assert.deepEqual(jokers.map((j) => j.name).sort(), ['大王', '小王']);
  for (const j of jokers) {
    assert.ok(j.visible && j.shape, j.name + ' must have visible artwork inside the card');
    assert.doesNotMatch(j.text, /[★☆]/);
  }
  assert.notEqual(jokers[0].shape, jokers[1].shape, 'the jokers must be distinguishable without color');
}
async function playLiveDeal(p) {
  const initial = sorted((await layout(p)).flat());
  assert.equal(initial.length, 27);
  const before = await dimensions(p, initial);
  await arrange(p);
  assert.deepEqual(await dimensions(p, initial), before, 'a live deal must not resize when arranged');
  const single = initial.find((id) => id % 54 > 3 && id % 54 < 52);
  await card(p, single).click({ position: { x: 8, y: 7 } });
  await selected(p, [single], 'pick a physical card after arranging');
  const [response] = await Promise.all([p.waitForResponse('**/api/act'), click(p, 'play')]);
  assert.ok(response.ok());
  assert.deepEqual(response.request().postDataJSON().cards, [single]);
  await card(p, single).waitFor({ state: 'detached' });
  assert.deepEqual(
    sorted((await layout(p)).flat()),
    initial.filter((id) => id !== single)
  );
  await selected(p, [], 'playing a card clears the selection');
  console.log('PASS live 27-card deal, arrange, select and play through the server');
}

async function fanOut(p, original, before, phone) {
  async function capture(stage) {
    if (!process.env.SHOTS) return;
    await p.locator('#rack .moving-faces').first().waitFor({ state: 'detached' });
    const { width, height } = p.viewportSize();
    await p.screenshot({ path: process.env.SHOTS + '/' + stage + '-' + width + 'x' + height + '.png' });
  }
  for (const pile of original) await label(p, pile[0]).click();
  const ids = original.flat();
  const singles = ids.map((id) => [id]);
  await selected(p, ids, 'all 27 cards selected before splitting');
  await click(p, 'split');
  await expectLayout(p, singles, 'each card gets its own column');
  await capture('spread');
  assert.deepEqual(await dimensions(p, ids), before, 'spreading all 27 preserves card and glyph sizes');
  const positions = await p.locator('#rack [data-card] > span > b').evaluateAll((ranks) =>
    ranks.map((rank) => {
      const r = rank.getBoundingClientRect();
      return [r.x + r.width / 2, r.y + r.height / 2];
    })
  );
  assert.equal(positions.length, ids.length);
  // Use screen coordinates so Playwright can never scroll a hidden card into view.
  for (const [i, point] of positions.entries()) {
    if (phone) await p.touchscreen.tap(...point);
    else await p.mouse.click(...point);
    await selected(p, ids.slice(0, i + 1), 'rank hit at column ' + (i + 1));
  }
  await click(p, 'clear');
  // The tallest manual pile must still share the other piles' baseline.
  for (const point of positions.slice(0, 10)) await p.mouse.click(...point);
  await click(p, 'lock');
  await expectLayout(
    p,
    [ids.slice(0, 10), ...singles.slice(10)],
    'a ten-card pile and seventeen single cards fit together'
  );
  await capture('tall');
  assert.deepEqual(await dimensions(p, ids), before, 'maximum pile depth preserves card and glyph sizes');
  await click(p, 'undo');
  await expectLayout(p, singles, 'undo the ten-card pile');
  await click(p, 'undo');
  await expectLayout(p, original, 'undo all 27 columns in one step');
}

async function sizing(p, viewports, touch) {
  const original = await layout(p);
  assert.deepEqual(sorted(original.flat()), sorted(deck));
  assert.equal(await button(p, 'box').count(), 0);
  assert.equal(await button(p, 'reset-hand').innerText(), '一键还原');
  for (const [width, height] of viewports) {
    await p.setViewportSize({ width, height });
    const before = await dimensions(p, deck);
    await checkArt(p);
    assert.ok(await button(p, 'reset-hand').isDisabled());
    await arrange(p);
    assert.notDeepEqual(await layout(p), original, 'layout must actually change');
    assert.deepEqual(await dimensions(p, deck), before, 'one-click arrangement at ' + width);
    const arranged = await layout(p);
    await click(p, 'reset-hand');
    await expectLayout(p, original, 'one tap restores rank order');
    assert.ok(await button(p, 'reset-hand').isDisabled());
    await click(p, 'undo');
    await expectLayout(p, arranged, 'undo restores the automatic arrangement');
    await click(p, 'undo');
    await expectLayout(p, original, 'undo must restore the original order');
    await click(p, 'manual');
    assert.deepEqual(await dimensions(p, deck), before, 'manual arrangement at ' + width);
    await fanOut(p, original, before, touch);
    await click(p, 'manual');
  }
  console.log(
    'PASS one-row 16:9 table, full 27-column hit test, both jokers and undo at ' +
      viewports.length +
      ' viewports'
  );
}

async function mouseSelection(p) {
  await expectLayout(p, sample, 'two overlapping piles and four exposed sevens');
  const sevens = [23, 22, 21, 20],
    queens = [43, 41, 40];
  await drag(p, await point(p, 23), await point(p, 20), async () => {
    await selected(p, sevens, 'a fast swipe must include every crossed card');
    await p.mouse.move(...(await point(p, 22)));
    await selected(p, [23, 22], 'backtracking shortens the preview');
  });
  await selected(p, [23, 22], 'release commits only the remaining path');
  await drag(p, await point(p, 22), await point(p, 23));
  await selected(p, [], 'swiping from a selected card removes the path');
  await p.mouse.click(...(await point(p, 2)));
  await drag(p, await point(p, 43), await point(p, 40), async () => {
    await selected(p, [2, ...queens], 'a second gesture adds to the original selection');
    await p.keyboard.press('Escape');
  });
  await selected(p, [2], 'Escape during a drag restores the previous selection');
  const rack = await p.locator('#rack').boundingBox();
  await drag(p, await point(p, 43), [rack.x - 24, rack.y + 24]);
  await selected(p, [2], 'releasing outside the rack cancels a swipe');
  await label(p, 43).click();
  await selected(p, [2, ...queens], 'clicking a group adds all of its cards');
  await label(p, 43).click();
  await selected(p, [2], 'clicking a selected group removes only that group');
  await click(p, 'clear');
  await selected(p, [], 'cancel button');
  await drag(p, await point(p, 20), await point(p, 23));
  await selected(p, sevens, 'upward swipes work too');
  await p.mouse.click(...(await point(p, 22)), { button: 'right' });
  await selected(p, [], 'right-click cancels');
  await p.mouse.click(...(await point(p, 43)));
  await p.keyboard.press('Escape');
  await selected(p, [], 'Escape after release clears');
  await card(p, 43).press('Space');
  await selected(p, [43], 'keyboard selection toggles a single physical card');
  await p.locator('.felt').click({ position: { x: 10, y: 10 } });
  await selected(p, [], 'clicking the table clears');
  const first = await card(p, 43).boundingBox();
  const gap = [first.x - 3, first.y + 4];
  await drag(p, gap, await point(p, 40), async () => {
    assert.ok(await p.isVisible('.selection-frame'), 'show the area while dragging from a gap');
  });
  await selected(p, queens, 'box from blank space');
  await p.mouse.click(...gap);
  await selected(p, [], 'clicking empty space clears');
  const all = [...sevens, 31, 27, ...queens];
  await p.keyboard.down('Shift');
  await drag(p, await point(p, 23), await point(p, 40));
  await p.keyboard.up('Shift');
  await selected(p, all, 'Shift selects an area, including cards away from the diagonal');
  await p.keyboard.press('Escape');
  await p.keyboard.down('Shift');
  await drag(p, await point(p, 40), await point(p, 23));
  await p.keyboard.up('Shift');
  await selected(p, all, 'Shift drag in the reverse direction');
  await click(p, 'clear');
  await expectLayout(p, sample, 'selection never mutates the deal');
  console.log('PASS drag and backtrack, additive group picks, cancellation and box selection');
}

async function manual(p) {
  await click(p, 'manual');
  const initial = await dimensions(p, sample.flat());
  for (const group of sample) await label(p, group[0]).click();
  await selected(p, sample.flat(), 'group handles add to selection while editing');
  assert.equal(await button(p, 'lock').isEnabled(), false);
  if (await button(p, 'right').isEnabled()) await click(p, 'right');
  await expectLayout(p, sample, 'moving selected cards cannot bypass the ten-card group limit');
  await click(p, 'clear');
  const column = async (id) =>
    p
      .locator('#rack .group')
      .filter({ has: p.locator('[data-card="' + id + '"]') })
      .boundingBox();
  const seven = await column(23);
  const left = [seven.x + 2, seven.y + seven.height / 2];
  await drag(p, await point(p, 41), left, async () => {
    assert.ok(await p.isVisible('.drag-ghost'), 'dragged card must be visible');
    await p.keyboard.press('Escape');
  });
  await expectLayout(p, sample, 'cancelled drag');
  assert.equal(await p.locator('.drag-ghost,.selection-frame,.drop-line').count(), 0);
  await drag(p, await point(p, 41), left);
  const across = [[2], [43, 40], [31], [27], [41], [23, 22, 21, 20], [19], [15]];
  await expectLayout(p, across, 'drop on the left edge inserts a new group');
  await drag(p, await point(p, 41), await point(p, 40), async () => {
    assert.ok(await p.isVisible('.drop-line'), 'the insertion point should be visible');
  });
  await expectLayout(p, sample, 'drop between two queens');
  await drag(p, await point(p, 40), await point(p, 43));
  const reordered = [[2], [40, 43, 41], ...sample.slice(2)];
  await expectLayout(p, reordered, 'change the order inside one pile');
  const handle = await label(p, 43).boundingBox();
  const target = await column(23);
  await drag(
    p,
    [handle.x + handle.width / 2, handle.y + handle.height / 2],
    [target.x + target.width - 2, target.y + target.height / 2]
  );
  const moved = [[2], [31], [27], [23, 22, 21, 20], [40, 43, 41], [19], [15]];
  await expectLayout(p, moved, 'moving a group preserves internal order');
  await click(p, 'undo');
  await expectLayout(p, reordered, 'undo the move');
  await click(p, 'redo');
  await expectLayout(p, moved, 'redo the move');
  await p.keyboard.press('Control+z');
  await expectLayout(p, reordered, 'undo by keyboard');
  await p.keyboard.press('Control+Shift+z');
  await expectLayout(p, moved, 'redo by keyboard');
  await label(p, 23).click();
  await selected(p, sample[4], 'group handles also support clicks');
  await click(p, 'split');
  await expectLayout(
    p,
    [[2], [31], [27], [23], [22], [21], [20], [40, 43, 41], [19], [15]],
    'split a pile'
  );
  for (const id of [31, 27, 23]) await p.mouse.click(...(await point(p, id)));
  await click(p, 'lock');
  const custom = [[2], [31, 27, 23], [22], [21], [20], [40, 43, 41], [19], [15]];
  await expectLayout(p, custom, 'group arbitrary cards independently of play legality');
  assert.equal(await p.locator('.fixed:has([data-card="31"]) [data-card]').count(), 3);
  await label(p, 31).click();
  await click(p, 'left');
  await expectLayout(p, [custom[1], custom[0], ...custom.slice(2)], 'move left');
  await click(p, 'right');
  await expectLayout(p, custom, 'move right');
  await click(p, 'clear');
  await p.mouse.click(...(await point(p, 21)));
  await p.mouse.click(...(await point(p, 19)));
  await drag(p, await point(p, 19), await point(p, 43));
  await expectLayout(
    p,
    [[2], [31, 27, 23], [22], [20], [40, 21, 19, 43, 41], [15]],
    'all selected cards move together'
  );
  await click(p, 'undo');
  await expectLayout(p, custom, 'undo a multi-card drop');
  await click(p, 'manual');
  await selected(p, [], 'finish without keeping a play selected');
  assert.deepEqual(await dimensions(p, sample.flat()), initial, 'editing must not resize the hand');
  await arrange(p);
  assert.deepEqual(
    (await layout(p)).find((g) => g.includes(31)),
    [31, 27, 23],
    'preserve a custom group during automatic arrangement'
  );
  await click(p, 'undo');
  await expectLayout(p, custom, 'undo returns to the manual arrangement');
  const pile = p.locator('#rack .group:has([data-card="31"])');
  await pile.locator('[data-do="unlock"]').click();
  await expectLayout(p, custom, 'unlocking preserves the order');
  assert.equal(await pile.locator('[data-do="unlock"]').count(), 0);
  await click(p, 'undo');
  assert.equal(await pile.locator('[data-do="unlock"]').count(), 1);
  await click(p, 'manual');
  await label(p, 31).click();
  await selected(p, [31, 27, 23], 'selected locked group');
  await click(p, 'reset-hand');
  await expectLayout(p, sample, 'rank just the remaining cards');
  await selected(p, [], 'reset clears the selection');
  assert.equal(await p.locator('.fixed,.editing,[data-do="split"]').count(), 0);
  assert.equal(await button(p, 'manual').getAttribute('aria-pressed'), 'false');
  assert.ok(await button(p, 'reset-hand').isDisabled());
  await click(p, 'undo');
  await expectLayout(p, custom, 'reset can be undone without losing the manual arrangement');
  assert.equal(await pile.locator('[data-do="unlock"]').count(), 1);
  await click(p, 'redo');
  await expectLayout(p, sample, 'redo clears locks without adding cards');
  assert.equal(await p.locator('.fixed').count(), 0);
  console.log(
    'PASS insertion, reordering, moving a complete group, split, free grouping, locks, undo and redo'
  );
}

async function touchInput(p) {
  const cdp = await p.context().newCDPSession(p);
  async function finger(type, pos) {
    const touchPoints = pos ? [{ x: pos[0], y: pos[1], id: 1, radiusX: 2, radiusY: 2 }] : [];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touch' + type, touchPoints });
  }
  return { finger, detach: () => cdp.detach() };
}
async function touch(p, steps) {
  await expectLayout(p, sample, 'touch starts from the same deal');
  const { finger, detach } = await touchInput(p);
  // Move through the rack and decelerate at the target before lifting the finger.
  async function dragFinger(from, to) {
    const [sx, sy] = await point(p, from);
    const [tx, ty] = await point(p, to);
    await finger('Start', [sx, sy]);
    for (let i = 1; i <= steps; i++) {
      const t = 1 - (1 - i / steps) ** 2;
      await finger('Move', [sx + (tx - sx) * t, sy + (ty - sy) * t]);
    }
    await finger('End');
  }
  await p.touchscreen.tap(...(await point(p, 2)));
  await selected(p, [2], 'single tap toggles once');
  await finger('Start', await point(p, 23));
  await finger('Move', await point(p, 20));
  await selected(p, [2, 23, 22, 21, 20], 'touch preview');
  await finger('Cancel');
  await selected(p, [2], 'native touch cancellation rolls the preview back');
  await finger('Start', await point(p, 23));
  await finger('Move', await point(p, 20));
  await finger('Move', await point(p, 21));
  await finger('End');
  await selected(p, [2, 23, 22, 21], 'swipe, reverse and release');
  await button(p, 'clear').tap();
  await selected(p, [], 'touch cancellation');
  const top = await card(p, 23).boundingBox();
  await finger('Start', [top.x + top.width / 2, top.y - 8]);
  await finger('Move', await point(p, 40));
  await finger('End');
  await selected(p, [23, 22, 21, 20, 31, 27, 43, 41, 40], 'touch box from above the cards');
  await button(p, 'clear').tap();
  await selected(p, [], 'clear the box');
  await button(p, 'manual').tap();
  await finger('Start', await point(p, 40));
  await finger('Move', await point(p, 23));
  await finger('Cancel');
  await expectLayout(p, sample, 'touchcancel while moving a card');
  await dragFinger(40, 23);
  await expectLayout(p, [[2], [43, 41], [31], [27], [40, 23, 22, 21, 20], [19], [15]], 'touch drop');
  await button(p, 'undo').tap();
  await expectLayout(p, sample, 'touch undo');
  await button(p, 'redo').tap();
  await button(p, 'manual').tap();
  await p.locator('#rack .group:has([data-card="40"]) [data-do="unlock"]').tap();
  await selected(p, [], 'tapping the lock must not select a card');
  await expectLayout(p, [[2], [43, 41], [31], [27], [40, 23, 22, 21, 20], [19], [15]], 'touch unlock');
  await button(p, 'reset-hand').tap();
  await expectLayout(p, sample, 'one tap to restore deal order');
  assert.ok(await button(p, 'reset-hand').isDisabled());
  assert.equal(await p.locator('.drag-ghost,.drop-line,.selection-frame').count(), 0);
  await detach();
  console.log('PASS touch tap, swipe, reverse, cancel, box, drag and undo with ' + steps + '-step drags');
}

async function reflow(p) {
  const before = await layout(p);
  await arrange(p);
  await checkRack(p);
  // Inspect both ends of a real move before the compositor advances the clock.
  const movement = await button(p, 'undo').evaluate((undo) => {
    const buttons = (root) => [...root.querySelectorAll('[data-card]')];
    const box = (el) => el.getBoundingClientRect();
    const previous = new Map(
      buttons(document.querySelector('#rack')).map((el) => [el.dataset.card, box(el)])
    );
    undo.click();
    let count = 0,
      error = 0;
    for (const layer of document.querySelectorAll('#rack .moving-faces')) {
      if (!layer.inert || layer.querySelector('[data-card]')) throw Error('duplicate card hit target');
      const originals = buttons(layer.parentElement);
      for (const [i, copy] of [...layer.children].entries()) {
        const animation = copy.getAnimations().find((a) => a.effect.getKeyframes()[0].transform);
        if (!animation) continue;
        count++;
        animation.pause();
        const card = originals[i];
        const dest = box(card);
        const start = previous.get(card.dataset.card);
        const duration = animation.effect.getTiming().duration;
        for (const [time, target] of [
          [0, start],
          [duration, dest],
        ]) {
          animation.currentTime = time;
          const r = box(copy);
          error = Math.max(
            error,
            ...['x', 'y', 'width', 'height'].map((k) => Math.abs(r[k] - target[k]))
          );
        }
        animation.currentTime = duration / 2;
      }
    }
    return { count, error };
  });
  assert.ok(movement.count > 1, 'rearrangement moves individual physical cards');
  assert.ok(movement.error < 0.3, 'flight begins and ends on the same card: ' + movement.error);
  await expectLayout(p, before);
  await p.mouse.click(...(await point(p, 43)));
  await selected(p, [43], 'a new input interrupts motion at the final hit target');
  assert.equal(await p.locator('.moving-faces, #rack [data-card][style*="opacity"]').count(), 0);
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await click(p, 'redo');
  assert.equal(await p.locator('.moving-faces').count(), 0, 'reduced motion skips reflow');
  await checkRack(p);
  console.log('PASS physical card motion, interruptible targets and reduced motion');
}

// Fix just the opening snapshot. Every swipe uses the real rules service.
async function openingReply(p, hand, top) {
  await p.routeWebSocket('**/ws', () => {});
  await p.route('**/api/create', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    const s = json.state;
    s.hand = hand;
    s.counts[s.me] = s.hand.length;
    s.turn = s.me;
    s.leader = (s.me + 3) % 4;
    s.top = { ...top, wild_as: [] };
    s.events = [{ action: 'play', seat: s.leader, play: s.top }];
    s.trick = 0;
    await route.fulfill({ response, json });
  });
}
async function straightReply(p) {
  const anchors = () =>
    p.locator('#hand-tools button:not(.mini), .actions button').evaluateAll((buttons) =>
      buttons.map((button) => {
        const r = button.getBoundingClientRect();
        return [button.dataset.do, r.x, r.y, r.width, r.height];
      })
    );
  const layout = await anchors();
  await drag(p, await point(p, 43), await point(p, 19));
  await button(p, 'restore-selection').waitFor();
  await p.waitForSelector('[data-do=play]:enabled');
  await selected(
    p,
    [38, 32, 29, 27, 22],
    'seven touched cards contain two winning straights, use jack high'
  );
  assert.deepEqual(await anchors(), layout, 'adding restore leaves existing buttons in place');
  if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + '/smart-swipe.png' });
  await button(p, 'restore-selection').tap();
  await selected(p, [43, 38, 32, 29, 27, 22, 19], 'touch restore on the smallest landscape layout');
  console.log('PASS straight selection and stable action positions on a phone');
}
async function replies(p) {
  let picks = 0,
    plays = 0;
  p.on('request', (req) => {
    if (req.url().endsWith('/api/pick')) picks++;
    if (req.url().endsWith('/api/act')) plays++;
  });
  async function sweep(ids) {
    await p.mouse.move(...(await point(p, ids[0])));
    await p.mouse.down();
    for (const id of ids.slice(1)) await p.mouse.move(...(await point(p, id)));
    await selected(p, ids, 'preview every touched card');
    await p.mouse.up();
  }
  async function assisted(ids, why) {
    await button(p, 'restore-selection').waitFor();
    await p.waitForSelector('[data-do=play]:enabled');
    await selected(p, ids, why);
  }
  const raw = [43, 42, 38];
  const { finger, detach } = await touchInput(p);
  await finger('Start', await point(p, 43));
  for (const id of raw.slice(1)) await finger('Move', await point(p, id));
  await finger('End');
  await detach();
  await assisted([43, 42], 'touch overshoot selects a winning pair');
  await button(p, 'restore-selection').tap();
  await selected(p, raw, 'restore the swept region');
  await click(p, 'lock');
  const locked = p.waitForResponse('**/api/pick');
  await sweep(raw);
  assert.ok((await locked).ok());
  await settle(p);
  await selected(p, raw, 'never split a locked pile');
  await click(p, 'undo');
  await sweep([43, 42, 38, 39]);
  await assisted([39, 38], 'use the lower of two winning pairs');
  await p.keyboard.press('Control+z');
  await selected(p, [43, 42, 38, 39], 'undo selection before hand edits');
  await click(p, 'clear');
  await sweep([39, 38, 35, 31, 20, 21]);
  await assisted([39, 38], 'preserve the four sevens');
  await click(p, 'clear');
  await sweep([2, 42, 38, 39]);
  await assisted([39, 38], 'preserve the wild card when a natural pair wins');
  await click(p, 'clear');
  const count = picks;
  await sweep([23, 22, 21, 20]);
  await p.waitForSelector('[data-do=play]:enabled');
  await selected(p, [23, 22, 21, 20], 'an intentional bomb stays intact');
  await click(p, 'clear');
  await p.mouse.click(...(await point(p, 35)));
  await sweep([43, 42, 38, 35]);
  await selected(p, [43, 42, 38, 35], 'a swipe extends the previous precise selection');
  await click(p, 'clear');
  await p.keyboard.down('Shift');
  await drag(p, await point(p, 43), await point(p, 38));
  await p.keyboard.up('Shift');
  await selected(p, [43, 42, 39, 38], 'box selection remains exact');
  await click(p, 'clear');
  await click(p, 'settings');
  await p.uncheck('#smart-swipe');
  await click(p, 'close');
  await Promise.all([p.waitForResponse('**/api/resolve'), sweep(raw)]);
  await settle(p);
  await selected(p, raw, 'disabled assistance leaves raw selection intact');
  assert.equal(picks, count, 'no pick request for precise or disabled gestures');
  await click(p, 'clear');
  await click(p, 'settings');
  assert.equal(await p.isChecked('#smart-swipe'), false);
  await p.check('#smart-swipe');
  await click(p, 'close');
  let release;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  await p.route(
    '**/api/pick',
    async (route) => {
      await wait;
      await route.continue();
    },
    { times: 1 }
  );
  await Promise.all([p.waitForRequest('**/api/pick'), sweep(raw)]);
  await click(p, 'clear');
  const late = p.waitForResponse('**/api/pick');
  release();
  assert.ok((await late).ok());
  await settle(p);
  await selected(p, [], 'late advice cannot undo a cancellation');
  assert.equal(plays, 0, 'gestures never play cards automatically');
  console.log('PASS reversible mouse and touch replies, locks, exact input and stale responses');
}

(async () => {
  const service = spawn(process.argv[2], ['--bind', '127.0.0.1:0'], { windowsHide: true });
  let browser;
  const errors = [];
  try {
    const origin = String((await once(service.stdout, 'data'))[0])
      .trim()
      .split(/\s+/)[1];
    browser = await chromium.launch({
      executablePath: process.env.CHROME_BIN || undefined,
      headless: true,
    });
    if (process.env.SHOTS) await fs.mkdir(process.env.SHOTS, { recursive: true });
    async function checkStartup() {
      const p = await browser.newPage({ viewport: { width: 1024, height: 768 } });
      const startupErrors = [];
      p.on('pageerror', (error) => startupErrors.push(error.message));
      // Hold the hand script across a real resize and the first layout callback.
      let release;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      await p.route('**/hand.js', async (route) => {
        await pending;
        await route.continue();
      });
      await p.goto(origin, { waitUntil: 'commit' });
      await p.waitForFunction(() => typeof window.boot === 'function', null, { timeout: 7000 });
      await p.setViewportSize({ width: 844, height: 390 });
      await settle(p);
      release();
      await p.locator('[data-do="solo"]').click({ timeout: 7000 });
      await p.waitForSelector('#rack [data-card]', { timeout: 7000 });
      await settle(p);
      assert.deepEqual(startupErrors, [], 'resizing while the hand script is loading');
      await checkRack(p);
      await p.close();
      console.log('PASS resize while hand script is loading');
    }
    await checkStartup();
    async function visit(width, height, hand, hasTouch = false, setup) {
      const p = await browser.newPage({
        viewport: { width, height },
        hasTouch,
        reducedMotion: 'no-preference',
      });
      p.setDefaultTimeout(7000);
      p.on('pageerror', (e) => errors.push(e.message));
      if (setup) await setup(p);
      await deal(p, origin, hand);
      return p;
    }
    await require('./strategy.cjs').checkPlans(visit);
    const live = await visit(1366, 850);
    await playLiveDeal(live);
    await live.close();
    const motion = await visit(1366, 900, deck);
    await reflow(motion);
    await motion.close();
    const following = await visit(844, 390, undefined, true, (p) =>
      openingReply(p, [2, 43, 42, 39, 38, 35, 31, 23, 22, 21, 20], {
        kind: 'pair',
        high: 6,
        cards: [16, 17],
      })
    );
    await replies(following);
    await following.close();
    const straight = await visit(667, 375, undefined, true, (p) =>
      openingReply(p, [43, 38, 32, 29, 27, 22, 19, 15], {
        kind: 'straight',
        high: 10,
        cards: [17, 20, 24, 28, 33],
      })
    );
    await straightReply(straight);
    await straight.close();
    // A tall desktop window remains playable. On a touch device portrait mode asks for rotation.
    for (const mobile of [false, true]) {
      const viewports = sizes.filter((size) => phones.includes(size) === mobile);
      const [width, height] = viewports[0];
      const full = await visit(width, height, deck, mobile);
      await sizing(full, viewports, mobile);
      await full.close();
    }
    const p = await visit(1366, 900, sample.flat());
    await mouseSelection(p);
    await manual(p);
    await p.close();
    // A fling must not swallow the very next tap on Clear or Undo.
    for (const [width, height] of phones) {
      for (const steps of [1, 12]) {
        const phone = await visit(width, height, sample.flat(), true);
        await touch(phone, steps);
        await phone.close();
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    service.kill();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
