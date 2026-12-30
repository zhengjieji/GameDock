'use strict';
// Fresh browser storage and real, read-only study requests. Optional LIVEPORT
// points to an existing loopback server which this test never starts or stops.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {mkdir} = require('node:fs/promises');
const path = require('node:path');
const {chromium} = require('playwright');
const {flopScore} = require('./flop-scoring.cjs');

const pack = '/api/study/practice-pack';
const mixKey = 'pokerlab.practice.frequency.v1.local';
const actionKey = 'pokerlab.practice.v2.local';
const near = (a, b, digits = 4) => assert.ok(Number.isFinite(b) && Math.abs(+a - b) <= .501 * 10 ** -digits,
  String(a) + ' differs from ' + b);

async function exercise(browser, base) {
  const ctx = await browser.newContext({viewport: {width: 390, height: 860}, reducedMotion: 'reduce'});
  ctx.setDefaultTimeout(12000);
  const errors = [], reads = [];
  if (process.env.POKERLAB_WEB_OVERLAY) {
    await ctx.route(u => u.origin === base &&
      /^\/(?:practice|flop-trainer|flop-report|flop-origins|styles|session)(?:\.css|\.js)?$/.test(u.pathname), route => {
      const file = new URL(route.request().url()).pathname.slice(1);
      return route.fulfill({path: path.join('apps/web', file.includes('.') ? file : file + '.html')});
    });
  }
  const p = await ctx.newPage();
  p.on('pageerror', e => errors.push(e.message));
  await p.route('**/api/**', route => {
    const req = route.request(), u = new URL(req.url());
    if (u.origin === base && req.method() === 'GET' &&
        ['/api/health', '/api/auth/session', pack, '/api/study/practice-library'].includes(u.pathname))
      return route.continue();
    if (u.origin === base && req.method() === 'POST' && u.pathname === pack + '/flop') {
      reads.push(req.postDataJSON());
      return route.continue();
    }
    errors.push('Unexpected request ' + req.method() + ' ' + u.pathname);
    return route.abort();
  });
  const click = selector => p.locator(selector).click();
  const shown = selector => p.locator(selector).first().waitFor();
  const stored = (key = mixKey) => p.evaluate(k => JSON.parse(localStorage.getItem(k)), key);
  const fit = async (width, label) => {
    await p.setViewportSize({width, height: width < 600 ? 860 : 940});
    const wide = await p.evaluate(() => [...document.querySelectorAll(
      'html,dialog[open],.pr-first-row,.pr-summary,#pack-reviews,#set-hands,#session-board'
    )].filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1).map(e => e.id || e.className || e.tagName));
    assert.deepEqual(wide, []);
    if (process.env.SHOTS) {
      await mkdir(process.env.SHOTS, {recursive: true});
      await p.screenshot({path: path.join(process.env.SHOTS, 'mix-retry-' + label + '-' + width + '.png')});
    }
  };
  const rows = (await (await p.request.get(base + pack)).json()).entries;
  const target = rows.find(r => r.line.startsWith('b2-9-4-6-') && r.line.includes('Js8h4c') && r.line.includes('~m'));
  const ungraded = rows.find(r => r.line.startsWith('b2-4-0-1-') && r.line.includes('Qc9s9h'));
  assert.ok(target && ungraded);
  const payload = {entry: target.entry, line: target.line, runout: []};
  const doc = await (await p.request.post(base + pack + '/flop', {data: payload})).json();
  const node = doc.result.nodes[1];
  assert.equal(node.actor, 'ip');
  assert.deepEqual(node.board, ['Js', '8h', '4c']);
  // Same hand class and board, but only one of these two suits is safe
  // to use for a persistent mistake after evaluating continuation EVs.
  const assess = combo => flopScore(doc, node, node.combos.find(c => c.combo === combo));
  assert.ok(assess('AsKs').scored);
  assert.ok(assess('AdKd').reasons.includes('threshold'));
  const single = '[data-pack-single="' + target.entry + '"]';
  const hand = () => p.locator('.pr-table').evaluate(el => ({id: +el.dataset.node, combo: el.dataset.hand}));
  const values = q => node.combos.find(c => c.combo === q.combo).action_ev;
  const low = q => values(q).indexOf(Math.min(...values(q)));
  const high = q => values(q).indexOf(Math.max(...values(q)));
  const answer = async (q, bad) => {
    if (bad) await p.fill('[data-frequency="' + low(q) + '"]', '80');
    await click('[data-remaining="' + high(q) + '"]');
    await click('#mix-submit');
    await shown('[data-mix-result]');
  };
  const blind = async () => {
    await shown('#mix-submit');
    assert.equal(await p.locator('#feedback [data-result],#feedback [data-mix-result],#feedback [data-loss]').count(), 0);
    assert.ok(await p.locator('[data-frequency]').evaluateAll(inputs => inputs.every(el => el.value === '')));
    assert.ok(await p.isDisabled('#mix-submit'));
    return hand();
  };

  await p.goto(base + '/practice#flops');
  await shown(single);
  assert.ok(await p.isHidden('#pack-reviews'));
  await click('[data-pack-scene="cbet"]');
  await p.selectOption('#pack-mode', 'frequency');
  await click('[data-pack-single="' + ungraded.entry + '"]');
  const unscored = await blind();
  const reference = await (await p.request.post(base + pack + '/flop',
    {data: {entry: ungraded.entry, line: ungraded.line, runout: []}})).json();
  const uncertainNode = reference.result.nodes[unscored.id];
  const quality = flopScore(reference, uncertainNode, uncertainNode.combos.find(c => c.combo === unscored.combo));
  assert.ok(!quality.scored && quality.br);
  await click('#mix-even');
  await click('#mix-submit');
  await shown('[data-mix-result]');
  assert.match(await p.innerText('.pr-summary'), /未计分/);
  await click('#next');
  await shown('#set-dialog[open]');
  assert.deepEqual((await stored()).attempted, []);
  assert.deepEqual((await stored()).missed, []);
  assert.equal(await p.locator('#set-hands [data-queue]').count(), 0);
  await click('#set-leave');

  // Start with a real action-mode miss. Two queues and aggregate scores
  // must remain independent even when they refer to the same pack item.
  await shown(single);
  await p.selectOption('#pack-mode', 'action');
  await click('#pack-filters summary');
  await p.selectOption('#pack-players', '9');
  await p.selectOption('#pack-position', 'BTN');
  await p.selectOption('#pack-hand', 'exact');
  await shown(single);
  assert.equal(await p.inputValue('#pack-pocket'), 'AKs');
  await p.selectOption('#pack-combo', 'AsKs');
  await click(single);
  await shown('[data-answer]');
  const ordinary = await hand();
  assert.deepEqual(ordinary, {id: 1, combo: 'AsKs'});
  await click('[data-answer="' + low(ordinary) + '"]');
  await shown('[data-result]');
  const actions = await stored(actionKey);
  assert.equal(actions.missed.length, 1);
  await click('#next');
  await click('#set-leave');
  await shown(single);
  await p.selectOption('#pack-mode', 'frequency');
  await click(single);
  const q = await blind();
  assert.deepEqual(q, ordinary);
  const solution = node.combos.find(c => c.combo === q.combo);
  const best = high(q), worst = low(q);
  const loss = .8 * (solution.action_ev[best] - solution.action_ev[worst]);
  const tv = solution.strategy.reduce((s, v, i) => s + Math.abs(v - (i === best ? .2 : i === worst ? .8 : 0)), 0) / 2;
  assert.ok(loss / node.pot > .005);
  await answer(q, true);
  near(await p.innerText('[data-loss]'), loss);
  assert.match(await p.innerText('[data-mix-review]'), /加入频率复练/);
  const first = await stored();
  const id = ['3/deep', target.line, node.source_id ?? node.id, q.combo].join('/');
  assert.deepEqual(first.attempted, [id]);
  assert.deepEqual(first.missed, [id]);
  assert.ok(first.reviewLosses[id] > .005);
  assert.deepEqual(first.packRefs, {[id]: target.entry});
  assert.ok(first.references[id].startsWith(doc.result.iterations + '@'));
  assert.doesNotMatch(JSON.stringify(first), /action_ev|strategy|session|token|password/);
  near(first.total, loss, 10);
  near(first.ratios, loss / node.pot, 10);
  near(first.deviation, tv, 10);

  // A retry with the revealed answer cannot clear a miss or replace the
  // first distribution on the report. Only a new blind decision can do so.
  await click('#retry');
  assert.deepEqual(await blind(), q);
  await answer(q, false);
  near(await p.innerText('[data-loss]'), 0);
  assert.deepEqual(await stored(), first);
  await click('#next');
  await shown('#set-dialog[open]');
  near((await p.innerText('[data-set-loss]')).replace('%', ''), 100 * loss / node.pot, 2);
  near(parseFloat(await p.innerText('[data-set-score]')), 100 * tv, 2);
  assert.match(await p.innerText('#set-hands [data-queue]'), /重新分配频率/);
  await fit(320, 'report');
  await click('#set-hands [data-queue]');
  assert.deepEqual(await blind(), q);
  assert.deepEqual(reads.at(-1), payload);
  assert.match(await p.innerText('.pr-caption'), /频率复练/);
  await answer(q, true);
  assert.deepEqual(await stored(), first);
  await fit(1360, 'repeat');

  // Exercise restoration after a page reload and reject mismatched local
  // references. The requests stay on the read-only pack endpoint.
  const reload = async record => {
    if (record) await p.evaluate(([k, value]) => localStorage.setItem(k, JSON.stringify(value)), [mixKey, record]);
    await p.reload();
    await shown(single);
  };
  const openQueue = async () => {
    await click('#pack-review-summary');
    await shown('#pack-review-choice');
    assert.equal(await p.locator('#pack-review-choice option').count(), 1);
  };
  await reload({...first, packRefs: {}});
  assert.ok(await p.isHidden('#pack-reviews'));
  assert.equal(await p.locator('#session-stats b').first().textContent(), '1');
  for (const damaged of [
    {...first, packRefs: {[id]: ungraded.entry}},
    {...first, references: {[id]: '1@0.001'}}
  ]) {
    await reload(damaged);
    await openQueue();
    const start = reads.length;
    await click('#pack-review-start');
    await shown('.pr-failure');
    assert.ok(await p.isHidden('#mix-submit'));
    assert.deepEqual(await stored(), damaged);
    for (const read of reads.slice(start)) assert.deepEqual(read, payload);
  }
  await reload(first);
  await openQueue();
  await fit(390, 'queue');
  await click('#pack-review-start');
  assert.deepEqual(await blind(), q);
  assert.deepEqual(reads.at(-1), payload);
  assert.equal(await p.locator('#set-dialog[open]').count(), 0);
  await answer(q, false);
  assert.match(await p.innerText('[data-mix-review]'), /移出频率复练/);
  const solved = await stored();
  assert.deepEqual(solved.missed, []);
  assert.equal(solved.reviewLosses, undefined);
  assert.equal(solved.packRefs, undefined);
  assert.equal(solved.references, undefined);
  for (const k of ['attempted', 'total', 'ratios', 'deviation']) assert.deepEqual(solved[k], first[k]);
  assert.deepEqual(await stored(actionKey), actions);
  await reload();
  assert.ok(await p.isHidden('#pack-reviews'));
  assert.deepEqual(await stored(), solved);
  assert.deepEqual(errors, []);
  console.log('PASS exact mix replay, ungraded skip, immutable first answer, stale source rejection, independent queues, 320/390/1360');
}

(async () => {
  let server, browser;
  try {
    let base;
    if (process.env.LIVEPORT) {
      const port = Number(process.env.LIVEPORT);
      assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535);
      base = 'http://127.0.0.1:' + port;
    } else {
      const bin = process.env.POKERLAB_BIN || 'target/release/pokerlab' + (process.platform === 'win32' ? '.exe' : '');
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('POKERLAB_')));
      server = spawn(bin, ['--bind', '127.0.0.1:0', '--no-preflop-library'], {windowsHide: true, env});
      await once(server, 'spawn');
      const [banner] = await once(server.stdout, 'data', {signal: AbortSignal.timeout(10000)});
      base = String(banner).trim().split(/\s+/)[1];
      assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
    }
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || undefined, headless: true});
    await exercise(browser, base);
  } finally {
    if (server?.pid && server.kill()) await once(server, 'exit');
    await browser?.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
