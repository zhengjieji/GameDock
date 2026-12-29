'use strict';
// Run against the actual executable, without a workstation, book or archive.
// Only the optional development overlay may replace static browser assets.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {randomBytes, createHash} = require('node:crypto');
const {writeFile, unlink} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');

const bin = process.env.POKERLAB_BIN || 'target/release/pokerlab' + (process.platform === 'win32' ? '.exe' : '');
const pack = '/api/study/practice-pack';
const flop = pack + '/flop';
const body = ({entry, line}) => ({entry, line, runout: []});
const session = p => p.evaluate(() => JSON.parse(sessionStorage.getItem('pokerlab.auth.v1'))?.session);
const near = (actual, expected, tolerance = .000051) => {
  assert.ok(actual.trim() && Number.isFinite(expected), 'Missing numerical result');
  assert.ok(Math.abs(Number(actual) - expected) <= tolerance, actual + ' differs from ' + expected);
};

async function verify(browser, base, [alice, bob, player]) {
  const ctx = await browser.newContext({viewport: {width: 1360, height: 980}, reducedMotion: 'reduce'});
  ctx.setDefaultTimeout(10000);
  const errors = [], reads = [];
  let studyOnly = true;
  ctx.on('page', page => page.on('pageerror', e => errors.push(e.message)));
  ctx.on('request', req => {
    const url = new URL(req.url());
    if (url.origin !== base) {
      if (url.protocol === 'http:' || url.protocol === 'https:') errors.push('Unexpected external request');
      return;
    }
    const endpoint = url.pathname;
    if (studyOnly && endpoint.startsWith('/api/') &&
        !['/api/auth/session', '/api/health', pack, flop].includes(endpoint))
      errors.push('Unexpected dependency ' + req.method() + ' ' + endpoint);
    if (endpoint === pack || endpoint === flop) {
      if (!req.headers()['x-session'] || url.search) errors.push('Missing session or unexpected query on ' + endpoint);
      if (endpoint === flop) reads.push(req);
    }
  });
  if (process.env.POKERLAB_WEB_OVERLAY) {
    await ctx.route(u => u.origin === base &&
      /^\/(?:practice|lab|styles|session|flop-report|flop-trainer|flop-origins|range-view|range-equity)(?:\.css|\.js)?$/.test(u.pathname),
    route => {
      const file = new URL(route.request().url()).pathname.slice(1);
      return route.fulfill({path: path.join('apps/web', file.includes('.') ? file : file + '.html')});
    });
  }
  const p = await ctx.newPage();
  const url = base + '/practice#flops';
  const count = async n => assert.equal(await p.locator('#session-stats b').first().textContent(), String(n));
  const login = async ({username, key, role}, previous) => {
    const before = reads.length;
    await p.fill('#accountName', username);
    await p.fill('#accountKey', key);
    const [response] = await Promise.all([
      role === 'player' ? null : p.waitForResponse(base + pack), p.click('#accountLogin button')
    ]);
    await p.waitForSelector('#accountBar');
    assert.equal(await p.evaluate(() => window.riverAccount.username), username);
    const token = await session(p);
    assert.ok(token && !await p.evaluate(t => JSON.stringify(localStorage).includes(t), token));
    if (response) {
      assert.equal(response.status(), 200);
      assert.ok(response.request().headers()['x-session'] === token);
      const {entries, enabled} = await response.json();
      assert.equal(enabled, true);
      assert.equal(entries.length, 120);
      assert.equal(new Set(entries.map(r => r.entry)).size, 120);
      assert.ok(entries.every(r => r.source === 'pack'));
      await p.waitForSelector('#pack-dialog[open] [data-pack-single]');
      assert.equal(await p.locator('[data-pack-single]').count(), entries.length);
      assert.equal(reads.length, before, 'Opening the catalog should not load any answers');
      assert.equal(await p.locator('[data-result], [data-answer]').count(), 0);
      assert.equal(p.url(), url);
      await count(previous);
      return entries;
    }
  };
  const logout = async () => {
    const token = await session(p);
    await p.click('#accountBar button');
    await p.waitForSelector('#accountLogin');
    assert.ok(!await session(p));
    assert.equal((await ctx.request.get(base + pack, {headers: {'X-Session': token}})).status(), 401);
    assert.equal(await p.locator('[data-pack-single], [data-answer], [data-result], [data-fr-open]').count(), 0);
  };

  await p.goto(url);
  await p.waitForSelector('#accountLogin');
  const entries = await login(alice, 0);
  const row = entries.find(r => r.board.join('') === '2c5d8s' && r.line.startsWith('b2-6-3-5-'));
  assert.ok(row);
  const single = '[data-pack-single="' + row.entry + '"]';

  // A C-bet decision has no previous flop investment. The displayed EV
  // must match the exact hand in the HTTP document without an offset.
  await p.click('[data-pack-scene="cbet"]');
  const [reply] = await Promise.all([p.waitForResponse(base + flop), p.click(single)]);
  assert.equal(reply.status(), 200);
  assert.deepEqual(reply.request().postDataJSON(), body(row));
  const doc = await reply.json();
  assert.equal(doc.request.save_checkpoint, false);
  await p.waitForSelector('[data-answer]');
  assert.equal(reads.length, 1);
  const {hand, node} = await p.locator('.pr-table').evaluate(el => ({...el.dataset}));
  const spot = row.spots.find(s => s.id === +node);
  assert.deepEqual(spot?.path, ['Check']);
  assert.equal(spot.actor, 'ip');
  const decision = doc.result.nodes.find(n => n.id === spot.id);
  assert.deepEqual(decision.board, row.board);
  assert.equal(decision.pot, row.pot);
  const chosen = decision.combos.find(c => c.combo === hand);
  assert.ok(chosen && chosen.reach > 1e-8);
  assert.equal(await p.locator('[data-answer]').count(), decision.actions.length);
  assert.equal(await p.locator('[data-result], [data-choice-share], [data-loss], [data-policy-main]').count(), 0);
  assert.doesNotMatch(await p.innerText('#feedback'), /(?:EV|策略频率)\s*[:：]?\s*[<>+\-\d]|最高|常用打法/);
  await p.click('[data-answer="0"]');
  await p.waitForSelector('[data-result]');
  const feedback = await p.locator('[data-result]').evaluateAll(els => els.map(el => ({
    index: +el.dataset.result, ev: el.querySelector('b').textContent, share: el.children[1].textContent,
    loss: el.lastElementChild.textContent, selected: el.classList.contains('is-choice'),
    highest: el.classList.contains('is-best') && el.innerText.includes('最高')
  })));
  assert.equal(feedback.length, chosen.strategy.length);
  const best = Math.max(...chosen.action_ev);
  feedback.forEach(({index, ev, share, loss, selected, highest}, i) => {
    assert.equal(index, i);
    assert.equal(selected, i === 0);
    assert.equal(highest, chosen.action_ev[i] === best);
    near(ev, chosen.action_ev[i]);
    near(loss, best - chosen.action_ev[i]);
    const frequency = chosen.strategy[i];
    if (frequency > 0 && frequency < .0001) assert.equal(share, '<0.01%');
    else if (frequency > .9999 && frequency < 1) assert.equal(share, '>99.99%');
    else near(share.replace('%', ''), 100 * frequency, .00501);
  });
  near(await p.innerText('[data-loss]'), best - chosen.action_ev[0]);
  await count(1);
  await logout();

  // Compare only two matched boards. Verify the weighted EV and the
  // exact in-position node reopened in a fresh, authenticated study tab.
  const members = await login(bob, 0);
  const signature = r => [r.line.replace('-' + r.board.join('') + '-', '-*-'), r.pot, r.stack].join('/');
  const pair = members.filter(r => ['As7d2h', 'As7s2h'].includes(r.board.join('')) &&
    r.line.startsWith('b2-9-0-1-1-2-200-0-5-0-'));
  assert.equal(pair.length, 2);
  assert.equal(signature(pair[0]), signature(pair[1]));
  await p.uncheck('#pack-all');
  for (const r of pair) await p.check('[data-pack-include="' + r.entry + '"]');
  const before = reads.length;
  await p.click('#pack-compare');
  await p.waitForSelector('#flop-rows article');
  await p.selectOption('#flop-actor', 'ip');
  assert.equal(await p.locator('#flop-rows article').count(), 2);
  assert.equal(reads.length - before, 2);
  const boards = new Map();
  for (const req of reads.slice(before)) {
    const entry = pair.find(r => r.entry === req.postDataJSON().entry);
    assert.ok(entry);
    assert.deepEqual(req.postDataJSON(), body(entry));
    const {result} = await (await req.response()).json();
    const id = result.nodes[0].actions.find(a => a.label === 'Check').child;
    const ip = result.nodes.find(n => n.id === id);
    assert.equal(ip.actor, 'ip');
    const live = ip.combos.filter(c => c.reach > 0);
    const mean = live.reduce((s, c) => s + c.reach * c.ev, 0) / live.reduce((s, c) => s + c.reach, 0);
    const board = entry.board.join('');
    near(await p.innerText('[data-board="' + board + '"] [data-fr-ev]'), mean);
    boards.set(board, {id, entry});
  }
  assert.equal(boards.size, 2);
  const first = p.locator('#flop-rows article').first();
  const board = await first.getAttribute('data-board');
  const expected = boards.get(board);
  const [lab] = await Promise.all([ctx.waitForEvent('page'), first.locator('[data-fr-open]').click()]);
  await lab.waitForSelector('#browser:visible, #problem:visible');
  assert.ok(await lab.isHidden('#problem'), await lab.innerText('#problem'));
  assert.equal(lab.url(), base + '/lab');
  assert.ok(await session(lab) === await session(p));
  assert.deepEqual(await lab.evaluate(() => {
    const node = nodes.get(route.at(-1).id);
    return {user: window.riverAccount.username, detached: !window.opener, depth: route.length,
      id: node.id, actor: node.actor, board: node.board.join(''), drill: document.getElementById('drill').open};
  }), {user: bob.username, detached: true, depth: 2, id: expected.id, actor: 'ip', board, drill: false});
  assert.equal(reads.length - before, 3);
  assert.deepEqual(reads.at(-1).postDataJSON(), body(expected.entry));

  await p.bringToFront();
  await p.click('#flop-close');
  await p.click(single);
  await p.waitForSelector('[data-answer]');
  await count(0);
  await logout();
  await login(alice, 1);
  // The previous user's study tab must not adopt the next user's token.
  const [stale] = await Promise.all([lab.waitForResponse(base + pack),
    lab.evaluate(endpoint => fetch(endpoint).catch(() => null), pack)]);
  assert.equal(stale.status(), 401);
  await lab.waitForSelector('#accountLogin');
  assert.ok(!await session(lab));
  assert.ok(await lab.isHidden('#browser'), 'Expired session still showing the former study');
  assert.ok(await lab.isHidden('#accountBar'), 'Expired session still showing the former account');
  const staleReads = reads.length;
  await lab.fill('#accountName', alice.username);
  await lab.fill('#accountKey', alice.key);
  await lab.click('#accountLogin button');
  await lab.waitForSelector('#accountBar');
  await lab.waitForSelector('#builder');
  assert.equal(await lab.evaluate(() => window.riverAccount.username), alice.username);
  assert.ok(await lab.isHidden('#browser'), 'Logging in restored a different account’s board');
  assert.equal(reads.length, staleReads);
  await lab.close();
  await p.click(single);
  await p.waitForSelector('[data-answer]');
  await logout();

  // A player is redirected to the table. A direct URL or API request
  // in that same signed-in tab must not reveal the catalog or a solution.
  studyOnly = false;
  await login(player);
  assert.equal(new URL(p.url()).pathname, '/');
  studyOnly = true;
  const playerReads = reads.length;
  await p.goto(url);
  await p.waitForSelector('#accountBar');
  assert.equal(await p.evaluate(() => window.riverAccount.canStudy), false);
  await p.waitForSelector('#no-study');
  assert.match(await p.innerText('#no-study'), /当前账号没有研究权限/);
  assert.ok(await p.isHidden('#trainer'));
  assert.ok(await p.isHidden('#pack-open'));
  assert.ok(await p.isVisible('#no-study a[href="/"]'));
  assert.equal(reads.length, playerReads);
  const denied = await p.evaluate(async ({pack, flop, request}) => [
    (await fetch(pack)).status,
    (await fetch(flop, {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(request)})).status
  ], {pack, flop, request: body(row)});
  assert.deepEqual(denied, [403, 403]);
  assert.equal(await p.locator('[data-pack-single], [data-answer], [data-result], [data-fr-open]').count(), 0);
  studyOnly = false;
  await p.click('#no-study a[href="/"]');
  await p.waitForURL(base + '/');
  await p.waitForSelector('#accountBar');
  assert.equal(await p.evaluate(() => window.riverAccount.username), player.username);
  assert.deepEqual(errors, []);
  console.log('PASS pack accounts: blind C-bet EV and frequencies, two IP boards, study, logout, isolation, player denial');
}

(async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('POKERLAB_')));
  const users = ['analyst', 'member', 'player'].map((role, i) => ({
    username: ['alice', 'bob', 'charlie'][i], role, key: randomBytes(32).toString('hex')
  }));
  env.POKERLAB_ACCOUNTS = path.join(tmpdir(), 'rr-pack-' + randomBytes(12).toString('hex') + '.json');
  await writeFile(env.POKERLAB_ACCOUNTS, JSON.stringify(users.map(({username, key, role}) => ({
    username, role, key_hash: createHash('sha256').update(key).digest('hex')
  }))), {flag: 'wx', mode: 0o600});
  let browser, server;
  try {
    server = spawn(bin, ['--bind', '127.0.0.1:0'], {env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit']});
    await once(server, 'spawn');
    const [banner] = await once(server.stdout, 'data', {signal: AbortSignal.timeout(10000)});
    const base = String(banner).trim().split(/\s+/)[1];
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
    browser = await chromium.launch({executablePath: process.env.CHROME_BIN || undefined, headless: true});
    await verify(browser, base, users);
  } finally {
    if (server?.pid && server.kill()) await once(server, 'exit');
    try { await unlink(env.POKERLAB_ACCOUNTS); }
    finally { await browser?.close(); }
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
