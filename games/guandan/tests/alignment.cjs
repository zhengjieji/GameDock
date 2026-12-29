// Four equally tall runs with both tens, all suits, an ace-low run and a wild heart.
'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const { chromium } = require('playwright');
const { deal } = require('./deal.cjs');
const { checkPositions } = require('./table.cjs');
const { checkMountains } = require('./mountain.cjs');
const { checkResistance } = require('./resistance.cjs');

const phones = [
  [844, 390],
  [667, 375],
];
const sizes = [[1366, 900], [1024, 768], [880, 1029], ...phones];

// Check both mixed-height piles and equal runs in the table's actual coordinate system.
async function checkRack(p) {
  const violations = await p.locator('#rack').evaluate(async (rack) => {
    await Promise.all(rack.getAnimations({ subtree: true }).map((a) => a.finished));
    const game = rack.closest('#game');
    const frame = game.getBoundingClientRect();
    const table = rack.getBoundingClientRect();
    const errors = [];
    const expected = Math.min(innerWidth, (innerHeight * 16) / 9);
    if (
      Math.abs(frame.width - expected) > 1 ||
      Math.abs(frame.height - (frame.width * 9) / 16) > 0.5 ||
      Math.abs(frame.left + frame.right - innerWidth) > 1 ||
      Math.abs(frame.top + frame.bottom - innerHeight) > 1
    )
      errors.push('16:9 frame is not centered or fitted: ' + JSON.stringify(frame));
    if (getComputedStyle(game).transform !== 'none' || getComputedStyle(game).rotate !== 'none')
      errors.push('table is transformed');
    if (
      table.left < frame.left - 1 ||
      table.right > frame.right + 1 ||
      table.top < frame.top - 1 ||
      table.bottom > frame.bottom + 1 ||
      rack.scrollHeight > rack.clientHeight + 1 ||
      rack.scrollWidth > rack.clientWidth + 1
    )
      errors.push('rack does not fit the table');
    const groups = [...rack.querySelectorAll('.group')];
    let baseline, faceBottom;
    let previous = -Infinity;
    for (const group of groups) {
      const rect = group.getBoundingClientRect();
      const nodes = [...group.querySelectorAll('[data-card]')];
      const cards = nodes.map((el) => el.getBoundingClientRect());
      baseline ??= rect.bottom;
      faceBottom ??= cards.at(-1).bottom;
      if (
        Math.abs(rect.bottom - baseline) > 0.25 ||
        Math.abs(cards.at(-1).bottom - faceBottom) > 0.25 ||
        cards[0].left <= previous
      )
        errors.push('piles wrap, reverse order or have different baselines');
      previous = cards[0].left;
      for (const [i, card] of cards.entries()) {
        if (Math.abs(card.left - cards[0].left) > 0.25 || (i && card.top <= cards[i - 1].top))
          errors.push('pile is not vertical');
        if (
          card.top < table.top - 1 ||
          card.bottom > table.bottom + 1 ||
          card.left < table.left - 1 ||
          card.right > table.right + 1
        )
          errors.push('card outside rack');
        // A pile on the right may cover blank paper, never the rank or suit.
        const node = nodes[i];
        const rank = node.querySelector(':scope > span > b');
        const suit = node.querySelector(':scope > span > i');
        const exposedBottom = cards[i + 1]?.top ?? card.bottom;
        const text = document.createRange();
        text.selectNodeContents(rank);
        for (const element of [rank, text, suit.querySelector('svg path') || suit]) {
          const box = element.getBoundingClientRect();
          const y = box.top + box.height / 2;
          if (element !== text && (box.top < card.top - 0.25 || box.bottom > exposedBottom + 0.25))
            errors.push(node.getAttribute('aria-label') + ' index clipped by next card');
          for (const x of [box.left + 0.5, box.left + box.width / 2, box.right - 0.5]) {
            if (!node.contains(document.elementFromPoint(x, y)))
              errors.push(node.getAttribute('aria-label') + ' rank or suit is obscured');
          }
        }
      }
    }
    return [...new Set(errors)];
  });
  assert.deepEqual(violations, [], JSON.stringify(p.viewportSize()) + ' ' + violations.join(', '));
}
module.exports = { checkRack, sizes, phones };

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
  for (const group of groups) {
    const first = group.cards[0].card;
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
  assert.equal(groups.length, runs.length);
  for (let i = 0; i < runs[0].length; i++) {
    for (const part of ['card', 'rank', 'suit']) {
      aligned(
        part + ' row ' + (i + 1),
        groups.map((g) => g.cards[i][part].cy)
      );
    }
  }
  aligned(
    'large suit row',
    groups.map((g) => g.pip.cy)
  );
  aligned(
    'label row',
    groups.map((g) => g.label.cy)
  );
  aligned(
    'label bottom',
    groups.map((g) => g.label.y + g.label.h)
  );
  aligned(
    'label text row',
    groups.map((g) => g.caption.cy)
  );
}

// The edges of a rotated card and the ink inside the AI label can both
// extend beyond their layout boxes. Measure the visible content on each turn.
async function checkSeatSpacing(p, view) {
  const issues = await p.evaluate(() => {
    const errors = [];
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const box = (selector) => {
      const b = document.querySelector(selector)?.getBoundingClientRect();
      if (!b?.width || !b.height) throw Error('Missing ' + selector);
      return b;
    };
    const space = (label, minimum, ...gaps) => {
      const value = Math.min(...gaps);
      if (value < minimum * rem - 0.1) errors.push(label + ': ' + value.toFixed(2) + 'px');
    };
    for (const auto of [false, true]) {
      for (let turn = 0; turn < 4; turn++) {
        const events = [0, 1, 2, 3].map((i) => ({
          seat: (turn + i) % 4,
          action: 'play',
          play: {
            kind: 'full',
            high: 4 + i * 2,
            cards: [62, 63, 64, 66, 67].map((id) => id + i * 8),
            wild_as: [],
          },
        }));
        Object.assign(room, {
          turn, events, trick: 0, top: events[3].play, leader: events[3].seat,
          names: ['我', '下家', '对家队友', '上家'],
          hand: room.hand.slice(0, 10),
          counts: [10, null, null, null],
          reports: [10, 10, 10, 10],
          humans: Array(4).fill(true),
          autoplay: Array(4).fill(auto),
          seconds: 180, remaining_ms: 180000, turn_ms: 180000,
        });
        render();
        syncClock(room);
        const clock = box('.p' + turn + ' .timing');
        if (!auto) box('#clock-value');
        if (!turn && !auto) space('my clock', 1, box('#controls').left - clock.right);
        if (auto) {
          const mark = box('.dock .delegated');
          space('my status', 0.5, mark.left - box('.dock strong').right, box('.mine').left - mark.right);
        }
        const own = box('.o0'), partner = box('.o2'), table = box('#game');
        const middle = (own.top + partner.bottom) / 2;
        const center = (middle - table.top) / table.height;
        if (center < 0.26 || center > 0.32) errors.push('play area center ' + center);
        if (own.top - partner.bottom < 0.67 * partner.height) errors.push('stacked plays too close');
        space('middle plays', 2.3, own.top - partner.bottom);
        for (const s of [1, 3]) {
          const b = box('.p' + s);
          if (Math.abs((b.top + b.bottom)/2 - middle) > 0.75) errors.push('side seat not on middle line');
        }
        space('actions', 0.35, box('.decision').top - box('.o0').bottom);
        for (const seat of [1, 2, 3]) {
          const prefix = '.p' + seat + ' ';
          const name = box(prefix + 'strong');
          const count = box(prefix + '.report');
          const back = box(prefix + '.backs i');
          const front = box(prefix + '.backs i + i');
          const bottom = Math.max(back.bottom, front.bottom);
          if (auto) {
            const text = document.createRange();
            text.selectNodeContents(document.querySelector(prefix + '.auto-seat'));
            const ai = text.getBoundingClientRect();
            const border = parseFloat(getComputedStyle(document.querySelector(prefix + '.backs i + i')).borderWidth);
            space(prefix + 'AI inset', 0.125, ai.left - front.left - border,
              front.right - ai.right - border, ai.top - front.top - border, front.bottom - ai.bottom - border);
            if (!ai.width || Math.abs(ai.left + ai.right - front.left - front.right) > 1)
              errors.push(prefix + 'AI off center');
          }
          if (seat === 2) {
            space('partner play', 0.75, box('.o2').top - bottom);
            space('partner seat', 0.5, back.left - count.right, name.left - front.right);
            if (turn === seat) space('partner clock', 0.5, clock.left - name.right);
          } else {
            space(prefix + 'name and count', 0.45, name.top - bottom, count.top - name.bottom);
            if (turn === seat) space(prefix + 'clock', 0.5, Math.min(back.top, front.top) - clock.bottom);
          }
        }
      }
    }
    return [...new Set(errors)];
  });
  assert.deepEqual(issues, [], view + ' ' + issues.join(', '));
  await checkPositions(p);
}

async function run() {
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
      for (const [width, height] of sizes) {
        const view = width + 'x' + height + '@' + scale;
        await p.setViewportSize({ width, height });
        const groups = await measure(p);
        if (process.env.SHOTS)
          await p
            .locator('#rack')
            .screenshot({ path: process.env.SHOTS + '/alignment-' + view + '.png' });
        try {
          await checkRack(p);
          check(groups, view);
        } catch (error) {
          errors.push(error.message);
        }
      }
      for (const [width, height] of [...sizes, [568, 320]]) {
        await p.setViewportSize({ width, height });
        await checkSeatSpacing(p, width + 'x' + height + '@' + scale);
      }
      await p.close();
      if (!errors.length)
        console.log(
          'PASS four runs at ' +
            scale +
            '×: card edges, ranks, suits, captions, locks, four seats, AI labels, reports and clocks'
        );
    }
    const page = await browser.newPage({ reducedMotion: 'reduce' });
    page.on('pageerror', (e) => errors.push(e.message));
    await checkMountains(page, origin);
    await page.close();
    const reveal = await browser.newPage();
    reveal.on('pageerror', (e) => errors.push(e.message));
    await checkResistance(reveal, origin);
    await reveal.close();
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    service.kill();
  }
}
if (require.main === module)
  run().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
