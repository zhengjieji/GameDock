// Four equally tall runs with both tens, all suits, an ace-low run and a wild heart.
'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { chromium } = require('playwright');
const { deal } = require('./deal.cjs');

const runs = [
  ['10♦', 'J♦', 'Q♦', 'K♦', 'A♦'],
  ['9♠', '10♠', 'J♠', 'Q♣', 'K♠'],
  ['5♣', '6♦', '2♥', '8♥', '9♥'],
  ['A♥', '2♠', '3♥', '4♦', '5♠'],
];
const ranks = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const id = (name) => 4 * ranks.indexOf(name.slice(0, -1)) + '♣♦♥♠'.indexOf(name.at(-1));

async function lockRuns(p) {
  for (const [n, run] of runs.entries()) {
    // Wait for the complete five-card declaration rather than locking a partial result.
    const resolved = p.waitForResponse(
      (r) => r.url().endsWith('/api/resolve') && r.request().postDataJSON().cards.length === run.length
    );
    for (const name of run) {
      await p.locator('#rack [data-card="' + id(name) + '"]').click({ position: { x: 8, y: 7 } });
    }
    const result = await resolved;
    assert.ok(result.ok());
    assert.ok((await result.json()).length, 'the server must recognize the selected run');
    await p.waitForSelector('[data-do="play"]:enabled');
    await p.locator('[data-do="lock"]').click();
    await p.locator('#rack .group.fixed').nth(n).waitFor();
  }
  const actual = await p
    .locator('#rack .group')
    .evaluateAll((groups) =>
      groups.map((g) => Array.from(g.querySelectorAll('[data-card]'), (c) => Number(c.dataset.card)))
    );
  assert.deepEqual(actual.sort(), runs.map((run) => run.map(id)).sort());
}

async function measure(p) {
  const rack = p.locator('#rack');
  await rack.scrollIntoViewIfNeeded();
  return rack.evaluate(async (el) => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const bounds = (node) => {
      const r = node.getBoundingClientRect();
      if (
        !r.width ||
        !r.height ||
        (node instanceof Element && getComputedStyle(node).visibility !== 'visible')
      ) {
        throw Error('Missing visible element: ' + (node.outerHTML || String(node)).slice(0, 130));
      }
      return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
    };
    // An aligned slot can still contain an off-center illustration.
    const suitBounds = (slot) => {
      const shape = bounds(slot.querySelector('svg path'));
      return { ...bounds(slot), shape };
    };
    return Array.from(el.querySelectorAll('.group'), (g) => {
      const cards = Array.from(g.querySelectorAll('[data-card]'));
      const unlock = g.querySelector('[data-do="unlock"]');
      const target = bounds(unlock);
      const label = g.querySelector('.group-label');
      const text = document.createRange();
      text.selectNodeContents(label);
      return {
        target,
        icon: bounds(unlock.querySelector('svg')),
        clickable: unlock.contains(document.elementFromPoint(target.cx, target.cy)),
        cards: cards.map((c) => ({
          name: c.getAttribute('aria-label'),
          card: bounds(c),
          rank: bounds(c.querySelector(':scope > span > b')),
          suit: suitBounds(c.querySelector(':scope > span > i')),
        })),
        pip: suitBounds(cards.at(-1).querySelector(':scope > em')),
        label: bounds(label),
        caption: bounds(text),
        foot: bounds(g.querySelector('.group-foot')),
        rack: bounds(el),
      };
    });
  });
}

function check(groups, view) {
  function clearOfLock(name, slot) {
    if (slot.shape) clearOfLock(name + ' artwork', slot.shape);
    for (const group of groups) {
      for (const part of ['icon', 'target']) {
        const lock = group[part];
        const dx = Math.min(slot.x + slot.w, lock.x + lock.w) - Math.max(slot.x, lock.x);
        const dy = Math.min(slot.y + slot.h, lock.y + lock.h) - Math.max(slot.y, lock.y);
        assert.ok(
          dx <= 0.25 || dy <= 0.25,
          view + ' lock ' + part + ' overlaps ' + name + ' by ' + dx + ' × ' + dy + ' CSS px'
        );
      }
    }
  }
  function aligned(name, values) {
    const spread = Math.max(...values) - Math.min(...values);
    assert.ok(
      spread <= 0.25,
      view + ' ' + name + ' differs by ' + spread + ' CSS px: ' + values.join(', ')
    );
  }
  const cards = groups.flatMap((g) => g.cards);
  for (const part of ['card', 'rank', 'suit']) {
    aligned(
      part + ' width',
      cards.map((c) => c[part].w)
    );
    aligned(
      part + ' height',
      cards.map((c) => c[part].h)
    );
    aligned(
      part + ' horizontal offset',
      cards.map((c) => c[part].cx - c.card.x)
    );
    aligned(
      part + ' vertical offset',
      cards.map((c) => c[part].cy - c.card.y)
    );
  }
  const rows = [];
  for (const group of groups) {
    const first = group.cards[0].card;
    const row = rows.find((row) => Math.abs(row[0].cards[0].card.y - first.y) < first.h / 2);
    if (row) row.push(group);
    else rows.push([group]);
    aligned(
      'card column',
      group.cards.map((c) => c.card.x)
    );
    aligned('large suit centered', [group.pip.cx, group.pip.shape.cx, first.cx]);
    aligned('large suit artwork', [group.pip.cy, group.pip.shape.cy]);
    aligned('label centered', [group.label.cx, group.caption.cx, first.cx]);
    // A centered button may still push its text out of the rack with padding.
    for (const area of [group.foot, group.rack]) {
      const text = group.caption;
      assert.ok(
        text.x >= area.x - 0.5 &&
          text.x + text.w <= area.x + area.w + 0.5 &&
          text.y >= area.y - 0.5 &&
          text.y + text.h <= area.y + area.h + 0.5,
        view + ' group label text is clipped'
      );
    }
    assert.ok(group.clickable, view + ' lock is not clickable');
    clearOfLock(group.cards.at(-1).name + ' large suit', group.pip);
    const steps = group.cards.slice(1).map((c, i) => c.card.y - group.cards[i].card.y);
    aligned('row spacing', steps);
    for (const [i, c] of group.cards.entries()) {
      const limit = group.cards[i + 1]?.card.y ?? group.pip.y;
      aligned(c.name + ' corner suit x', [c.suit.cx, c.suit.shape.cx]);
      aligned(c.name + ' corner suit y', [c.suit.cy, c.suit.shape.cy]);
      clearOfLock(c.name + ' rank', c.rank);
      clearOfLock(c.name + ' corner suit', c.suit);
      assert.ok(c.rank.x + c.rank.w <= c.suit.x + 0.25, c.name + ' rank overlaps its suit');
      for (const slot of [c.rank, c.suit]) {
        assert.ok(
          slot.x >= c.card.x - 0.25 && slot.x + slot.w <= c.card.x + c.card.w + 0.25,
          c.name + ' overflows'
        );
        assert.ok(
          slot.y >= c.card.y - 0.25 && slot.y + slot.h <= limit + 0.25,
          c.name + ' clipped vertically'
        );
      }
    }
  }
  assert.ok(
    rows.some((row) => row.length > 1),
    view + ' has no horizontally comparable piles'
  );
  for (const row of rows) {
    for (let i = 0; i < runs[0].length; i++) {
      for (const part of ['card', 'rank', 'suit']) {
        aligned(
          part + ' row ' + (i + 1),
          row.map((g) => g.cards[i][part].cy)
        );
      }
    }
    aligned(
      'large suit row',
      row.map((g) => g.pip.cy)
    );
    aligned(
      'label row',
      row.map((g) => g.label.cy)
    );
    aligned(
      'label bottom',
      row.map((g) => g.label.y + g.label.h)
    );
    aligned(
      'label text row',
      row.map((g) => g.caption.cy)
    );
  }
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
    for (const scale of [1, 1.25, 2]) {
      const p = await browser.newPage({
        viewport: { width: 1366, height: 900 },
        deviceScaleFactor: scale,
        reducedMotion: 'reduce',
      });
      p.setDefaultTimeout(7000);
      p.on('pageerror', (e) => errors.push(e.message));
      await deal(p, origin, runs.flat().map(id));
      await lockRuns(p);
      await p.mouse.move(0, 0);
      for (const [width, height] of [
        [1366, 900],
        [1024, 768],
        [768, 1024],
        [390, 844],
        [320, 724],
      ]) {
        const view = width + 'x' + height + '@' + scale;
        await p.setViewportSize({ width, height });
        const groups = await measure(p);
        if (process.env.SHOTS)
          await p
            .locator('#rack')
            .screenshot({ path: process.env.SHOTS + '/alignment-' + view + '.png' });
        try {
          check(groups, view);
        } catch (error) {
          errors.push(error.message);
        }
      }
      await p.close();
      if (!errors.length)
        console.log(
          'PASS four runs at ' +
            scale +
            '×: card edges, ranks, corner suits, central suits, captions and locks'
        );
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
