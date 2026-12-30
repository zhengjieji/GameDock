'use strict';

// Run with the authenticated HTTP/WS fixture in rooms.cjs.
// node tests/rooms.cjs <path to guandanlab> --ritual-only
const assert = require('node:assert/strict');

const button = (op) => '[data-do="' + op + '"]';
async function toggle(page, op, enabled) {
  const [response] = await Promise.all([
    page.waitForResponse('**/api/ritual'),
    page.tap(button(op)),
  ]);
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).rituals[op], enabled);
  await page.waitForSelector(button(op) + '[aria-pressed="' + enabled + '"]');
}

async function reject(page, action, round, expected) {
  const status = await page.evaluate(async ({ action, round }) => {
    const r = await fetch('/api/ritual', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(authData({ action, round, enabled: true })),
    });
    return r.status;
  }, { action, round });
  assert.equal(status, expected);
}

// Record a frame when the real table changes. Do not depend on the test
// process sampling four independent tabs within one short animation.
async function observeIntro(page) {
  await page.evaluate(() => {
    window.openings = [];
    const seats = (el, selector) => [...el.querySelectorAll(selector)]
      .map(node => Number(node.dataset.seat)).sort();
    new MutationObserver(() => {
      const el = document.querySelector('#deal-intro');
      if (!el) return;
      if (openings.at(-1)?.round !== room.round) {
        openings.push({
          round: room.round, phase: room.phase, duration: room.intro.duration_ms,
          wash: seats(el, '.wash-scene'), cut: seats(el, '.cut-pack'),
          cards: room.hand?.length || 0, events: room.events?.length || 0,
          exposed: Boolean(document.querySelector('#rack, #turn-clock, .resist-scene, .round-showdown')),
          next: document.querySelector('[data-do=cut]')?.getAttribute('aria-pressed'),
          animated: [],
        });
      }
      const opening = openings.at(-1);
      for (const [name, selector] of [['wash', '.wash-scene'], ['cut', '.cut-pack']]) {
        const pieces = [...el.querySelectorAll(selector)].filter(p => p.offsetWidth);
        if (!pieces.length || opening.animated.at(-1) === name) continue;
        const valid = pieces.every(p => {
          const seat = Number(p.dataset.seat);
          const pos = (seat + 4 - room.me) % 4;
          const anchor = pos ? p.closest('.player.p' + pos) : p.closest('.desk');
          const label = anchor?.querySelector('.seat-meta strong');
          if (!label?.textContent.includes(room.names[seat]) || !p.getAttribute('aria-label')?.includes(room.names[seat])) return false;
          const frame = document.querySelector('#game').getBoundingClientRect();
          const cue = p.getBoundingClientRect();
          const name = label.getBoundingClientRect();
          const caption = p.querySelector('.cue-caption');
          const expected = selector === '.wash-scene' ? '沐手' : '切牌';
          if (caption?.textContent !== expected || !p.getAttribute('aria-label').endsWith(' ' + expected)) return false;
          const text = caption.getBoundingClientRect();
          if (!text.width || text.height < 12 || parseFloat(getComputedStyle(caption).fontSize) < 12 ||
              text.left < frame.left || text.right > frame.right ||
              text.bottom > frame.bottom || text.top < cue.bottom - .5 || text.top > cue.bottom + .5 ||
              Math.abs(text.left + text.width/2 - (cue.left + cue.width/2)) > .5 ||
              [...el.querySelectorAll('.seat-meta, .backs, .seat-cue:not([hidden])')].some(node => {
                const b = node.getBoundingClientRect();
                return node !== p && b.left < text.right && b.right > text.left && b.top < text.bottom && b.bottom > text.top;
              })) return false;
          if (cue.width > frame.width * .1 || cue.height > frame.height * .15 ||
              cue.left < frame.left || cue.right > frame.right ||
              cue.top < frame.top || cue.bottom > frame.bottom ||
              (cue.left < name.right && cue.right > name.left && cue.top < name.bottom && cue.bottom > name.top)) return false;
          if (el.querySelector('h2') || el.querySelectorAll('.felt .player').length !== 3) return false;
          if (matchMedia('(prefers-reduced-motion: reduce)').matches) return !p.getAnimations({subtree:true}).length;
          return p.getAnimations({ subtree: true }).some(animation => {
            const frames = animation.effect.getKeyframes();
            return animation.effect.getTiming().duration > 0 &&
              new Set(frames.map(frame => frame.transform).filter(Boolean)).size > 1;
          });
        });
        opening.animated.push(valid ? name : name + ' incorrect size, seat, name, caption or animation');
      }
    }).observe(document.getElementById('game'), { childList: true, subtree: true, attributeFilter: ['hidden'] });
  });
}

async function verifyIntro(pages, round, wash, cut) {
  await Promise.all(pages.map(async p => {
    await p.waitForFunction(n => room.round === n && room.phase !== 'ritual', round);
    assert.deepEqual(await p.evaluate(() => openings.at(-1)), {
      round, phase: 'ritual', duration: (wash.length ? 1550 : 0) + (cut.length ? 1450 : 0),
      wash, cut, cards: 0, events: 0, exposed: false, next: 'false',
      animated: [...(wash.length ? ['wash'] : []), ...(cut.length ? ['cut'] : [])],
    });
  }));
}

// Observe each painted revision. The next player can finish just one move
// later, so waiting for a fixed point in the deal would miss some watchers.
async function followPartner(page) {
  return page.evaluate(() => {
    const { me } = room;
    const partner = (me + 2) % 4;
    const stats = window.partnerChecks = { errors: [], reconstructed: [], settled: false, next: false };
    const ids = cards => cards.slice().sort((a, b) => a - b).join(',');
    const check = (ok, label) => {
      if (!ok) stats.errors.push('seat ' + me + ', revision ' + room.seq + ': ' + label);
    };
    let last;
    new MutationObserver(() => {
      if (!room || room.seq === last) return;
      last = room.seq;
      const desk = document.querySelector('.watching-partner');
      const expected = room.phase === 'play' && room.finish.includes(me) && !room.finish.includes(partner);
      const view = room.partner_view;
      check(room.me === me, 'authenticated seat changed');
      check(Boolean(view) === expected && Boolean(desk) === expected, 'wrong watching interval');
      if (room.phase === 'round_end') stats.settled = true;
      if (room.round === 2 && room.phase !== 'ritual') stats.next = true;
      if (!expected || !view || !desk || room.round !== 1) return;
      check(!room.hand.length && view.seat === partner && Number(desk.dataset.seat) === partner, 'wrong perspective');
      check(document.querySelector('.p2 strong')?.textContent === '我', 'watcher missing from opposite seat');
      check(desk.querySelector('.dock strong')?.textContent.includes(room.names[partner]), 'partner label');
      check(!desk.querySelector('button,[data-card]') && !document.querySelector('.auto-toggle'), 'interactive partner controls');
      const shown = [...desk.querySelectorAll('#rack [data-shown]')].map(c => Number(c.dataset.shown));
      check(shown.length && ids(shown) === ids(view.hand), 'hand not shown exactly once');
      if (view.groups) check(ids(view.groups.flatMap(g => g.cards)) === ids(shown), 'stale layout');
      for (const out of document.querySelectorAll('.felt .out[data-out]')) {
        const position = (Number(out.dataset.out) + 4 - partner) % 4;
        check(out.classList.contains('o' + position), 'play displayed on wrong side');
      }
      const played = room.events.filter(e => e.seat === partner && e.action === 'play').flatMap(e => e.play.cards);
      stats.reconstructed.push(ids([...played, ...shown]));
    }).observe(document.querySelector('main'), { childList: true, subtree: true });
    return ids(room.hand);
  });
}

async function verifyPartner(pages, hands) {
  const stats = await Promise.all(pages.map(p => p.evaluate(() => partnerChecks)));
  assert.ok(stats.some(s => s.reconstructed.length), 'no player watched a live partner');
  for (const [seat, s] of stats.entries()) {
    assert.deepEqual(s.errors, []);
    assert.ok(s.settled && s.next, 'missing settlement or next deal');
    for (const ids of s.reconstructed) assert.equal(ids, hands[(seat + 2) % 4], 'wrong partner cards');
  }
}

async function capture(page, shot, ms, name) {
  if (!process.env.SHOTS) return;
  await page.waitForSelector('#deal-intro');
  await page.waitForFunction(offset => !room.intro ||
    room.intro.duration_ms - room.intro.remaining_ms + performance.now() - clockStart >= offset, ms);
  if (await page.isVisible('#deal-intro')) await shot(page, name);
}

// Use the real owner's control set, including solo pause and speed. These
// fixture changes affect only the header, never a server or a player's hand.
async function headerBounds(page, shot) {
  const failures = [];
  const sizes = [[568, 320], [667, 375], [844, 390], [960, 540], [961, 540], [1366, 768], [2682, 1510]];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    const issues = await page.evaluate(() => {
      const live = room;
      const errors = [];
      const box = el => el.getBoundingClientRect();
      const read = selector => document.querySelector(selector);
      const frame = box(read('#game'));
      try {
        for (const [level, levels, mountain] of [[5, [2, 5], [0, 0]], [10, [14, 10], [2, 0]], [14, [14, 14], [2, 3]]]) {
          for (const [solo, enabled] of [[false, false], [false, true], [true, false], [true, true]]) {
            room = {
              ...live, solo, code: 'WWWWWW', round: 128, level, level_team: 1, levels, mountain,
              autoplay: [enabled, false, false, false],
              rituals: { ...live.rituals, wash: enabled, cut: enabled },
            };
            nav();
            table();
            const score = read('.score');
            const prefix = 'grade ' + level + ', solo ' + solo + ', autoplay ' + enabled + ': ';
            for (const op of ['wash', 'cut', 'autoplay']) {
              const control = read('#live-bar [data-do=' + op + ']');
              if (!control?.offsetWidth) {
                errors.push(prefix + op + ' hidden');
                continue;
              }
              for (const edge of ['top', 'bottom']) {
                if (Math.abs(box(score)[edge] - box(control)[edge]) > 0.5)
                  errors.push(prefix + op + ' ' + edge + ' ' + box(score)[edge] + ' vs ' + box(control)[edge]);
              }
              if (getComputedStyle(control).fontSize !== getComputedStyle(score).fontSize)
                errors.push(prefix + op + ' font mismatch');
            }
            let right = frame.left;
            const nodes = document.querySelectorAll('.head .score, .head button, .head select');
            for (const node of nodes) {
              const r = box(node);
              if (!r.width || !r.height) continue;
              const label = node.dataset.do || node.id || node.className;
              if (r.left < right - 0.5 || r.right > frame.right + 0.5 ||
                  r.top < frame.top - 0.5 || r.bottom > box(read('.head')).bottom + 0.5)
                errors.push(prefix + label + ' overlaps or escapes header ' +
                  JSON.stringify({ right, edge: frame.right, x: r.x, rightEdge: r.right, y: r.y, bottom: r.bottom }));
              if (node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1)
                errors.push(prefix + label + ' content clipped');
              right = r.right;
            }
          }
        }
      } finally {
        room = live;
        nav();
        table();
      }
      return errors;
    });
    if (process.env.SHOTS) {
      await page.evaluate(() => {
        const live = room;
        room = { ...live, solo: true, round: 128, level: 10, level_team: 1,
          levels: [14, 10], mountain: [2, 0], autoplay: [true, false, false, false],
          rituals: { ...live.rituals, wash: true, cut: true } };
        nav();
        table();
        room = live;
      });
      await shot(page, 'header-long-' + width);
      await page.evaluate(() => { nav(); table(); });
    }
    failures.push(...issues.map(issue => width + 'px ' + issue));
    if ([568, 1366].includes(width)) await shot(page, 'header-owner-' + width);
  }
  return failures;
}

module.exports = async function rituals({ user, click, people, dock, fits, shot }) {
  const create = async id => {
    const p = await user(id);
    await p.click('[data-entry=create]');
    await p.selectOption('#friend-seconds', '0');
    await click(p, 'create');
    await p.waitForSelector('.waiting');
    return p;
  };
  const finish = async pages => {
    const { rooms } = await dock('rooms');
    assert.equal(rooms.length, 1);
    const { id, code } = rooms[0];
    await dock('close', { id, code });
    await Promise.all(pages.map(p => p.close()));
  };

  const single = await create('owner');
  await toggle(single, 'wash', true);
  await toggle(single, 'wash', false);
  await toggle(single, 'cut', true);
  await toggle(single, 'cut', false);
  const [start] = await Promise.all([single.waitForResponse('**/api/start'), click(single, 'start')]);
  assert.equal((await start.json()).phase, 'play', 'no extra delay after cancelling');
  await single.waitForSelector('#rack');
  const failures = await headerBounds(single, shot);
  await finish([single]);

  const host = await create('player1');
  const code = await host.innerText('.invite strong');
  const pages = [host];
  const ownerName = people.owner.name;
  people.owner.name = '小陈';
  people.g123.room = code;
  for (const id of ['player2', 'owner', 'g123']) {
    const p = await user(id, '/#join=' + code);
    await p.click('#setup-table [data-position="' + pages.length + '"]');
    await click(p, 'join');
    await p.waitForSelector('.waiting');
    assert.equal(await p.evaluate(() => room.me), pages.length);
    pages.push(p);
  }
  const [, member, owner, guest] = pages;
  await host.waitForFunction(() => room.humans.every(Boolean));
  await Promise.all(pages.map(async p => {
    await p.emulateMedia({ reducedMotion: 'no-preference' });
    await fits(p);
    if (p !== owner) {
      assert.equal(await p.locator(button('wash')).count(), 0);
      await reject(p, 'wash', 0, 403);
    }
    await toggle(p, 'cut', true);
  }));
  await toggle(owner, 'wash', true);
  await owner.reload();
  await owner.addStyleTag({ url: '/_hub/header.css' });
  await owner.waitForSelector('[data-do=wash][aria-pressed=true]');
  assert.equal(await owner.getAttribute(button('cut'), 'aria-pressed'), 'true');
  await host.waitForFunction(() => room.online.every(Boolean));
  const viewports = [[568,320],[844,390],[1366,768],[667,375]];
  await Promise.all(pages.map((p,i) => p.setViewportSize({ width:viewports[i][0], height:viewports[i][1] })));
  await guest.emulateMedia({ reducedMotion: 'reduce' });
  await Promise.all(pages.map(observeIntro));
  await click(host, 'start');
  await Promise.all(pages.map(async (p,i) => {
    const suffix = p === owner ? '' : '-' + viewports[i][0];
    await capture(p, shot, 750, 'opening-wash' + suffix);
    await capture(p, shot, 2250, 'opening-cuts' + suffix);
  }));
  await verifyIntro(pages, 1, [2], [0, 1, 2, 3]);
  await reject(guest, 'cut', 0, 409);
  await Promise.all(pages.map(async p => {
    await p.waitForSelector('#rack');
    assert.ok(await p.evaluate(() => room.hand.length === 27 && !room.events.length));
    assert.equal(await p.getAttribute(button('cut'), 'aria-pressed'), 'false');
    assert.equal(await p.locator(button('wash')).count(), p === owner ? 1 : 0);
  }));
  assert.equal(await owner.getAttribute(button('wash'), 'aria-pressed'), 'false');
  await toggle(member, 'cut', true);
  await toggle(member, 'cut', false);
  const hands = await Promise.all(pages.map(followPartner));
  await host.selectOption('#pace', '150');
  await host.waitForFunction(() => room.pace === 150);
  await Promise.all(pages.map(p => click(p, 'autoplay')));
  await guest.waitForFunction(() => room.autoplay.every(Boolean));
  await toggle(guest, 'cut', true);
  if (process.env.SHOTS) {
    const watcher = await Promise.any(pages.map(async p => {
      await p.waitForSelector('.watching-partner', { timeout: 50000 });
      return p;
    }));
    await shot(watcher, 'partner-view');
  }
  await Promise.all(pages.map(p => p.waitForSelector('.round-showdown', { timeout: 50000 })));
  await toggle(owner, 'wash', true);
  await toggle(owner, 'wash', false);
  await Promise.all(pages.map(p => click(p, 'next')));
  await capture(guest, shot, 700, 'opening-cut');
  await verifyIntro(pages, 2, [], [3]);
  await verifyPartner(pages, hands);
  await finish(pages);
  const { results } = await dock('results');
  await dock('ack', { ids: results.map(r => r.id) });
  delete people.g123.room;
  people.owner.name = ownerName;
  assert.deepEqual(failures, []);
  console.log('PASS aligned header, owner-only wash, independent cuts, cancellation and two synchronized openings');
  console.log('PASS read-only partner view, play positions, card identities, settlement and return to own seat');
};
