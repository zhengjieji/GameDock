'use strict';

// Real seats in separate browser contexts. Observe requests without rewriting
// the table state, the price or the order in which players act.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {chromium} = require('playwright');

const pre = key => 'button[data-preaction="' + key + '"]';
const cmd = key => 'button[data-cmd="' + key + '"]';
const act = (page, key) => page.click(cmd(key) + ':enabled');
const turn = (page, key) => page.waitForSelector(cmd(key) + ':enabled');
const street = (page, name) => page.locator('#table-head').getByText(name, {exact:true}).waitFor();
const pressed = page => page.locator('[data-preaction][aria-pressed=true]').evaluateAll(
  buttons => buttons.map(b => b.dataset.preaction));

async function select(page, key, expected = key) {
  const sent = page.actions.length;
  await page.click(pre(key) + ':enabled');
  assert.deepEqual(await pressed(page), expected ? [expected] : []);
  assert.equal(page.actions.length, sent, 'an intent must stay local until the player acts');
}

async function options(page, keys, selected = null) {
  await page.waitForSelector(pre(keys[0]) + ':enabled');
  const buttons = await page.locator('button[data-preaction]').evaluateAll(nodes => nodes.map(node => {
    const {x, y, width, height} = node.getBoundingClientRect();
    return {
      key:node.dataset.preaction, pressed:node.getAttribute('aria-pressed'), x, y, width, height,
      fits:x >= 0 && x + width <= innerWidth + 1 && node.scrollWidth <= node.clientWidth + 1
    };
  }));
  assert.deepEqual(buttons.map(b => b.key), keys);
  for (const b of buttons) {
    assert.equal(b.pressed, String(b.key === selected));
    assert.ok(b.fits && b.height >= 44, JSON.stringify(b));
    assert.equal(b.y, buttons[0].y);
    assert.equal(b.height, buttons[0].height);
  }
  if (buttons.length === 2) assert.ok(buttons[0].x + buttons[0].width < buttons[1].x);
}

async function raise(page, amount) {
  await page.fill('#raise', String(amount));
  await act(page, 'raise_to');
}

async function deal(pages, base, blinds) {
  const [host, ...others] = pages;
  await host.goto(base);
  await host.waitForSelector('#quick-seat:enabled');
  await host.click('[data-mode=host]');
  await host.selectOption('#capacity', String(pages.length));
  await host.click('[aria-controls=blind-presets]');
  await host.click('[data-blinds="' + blinds + '"]');
  await host.click('#enter');
  await host.click('[data-ui=invite]');
  const link = await host.inputValue('#invite-url');
  await host.click('#dismiss');
  for (const [i, guest] of others.entries()) {
    await guest.goto(link);
    await guest.waitForSelector('#enter:enabled');
    await guest.fill('#nickname', 'Player' + (i + 2));
    await guest.click('#enter');
    await host.waitForSelector('.roster-item:nth-child(' + (i + 2) + ')');
  }
  await act(host, 'start');
  await Promise.all(pages.map(p => street(p, '翻牌前')));
  for (const p of pages) assert.equal(await p.innerText('.hand-info small'), blinds.replace('/', ' / '));
}

async function headsUp([button, big]) {
  // The BB can wait for a limp. Canceling must leave a live decision.
  await options(big, ['check', 'check-fold']);
  await select(big, 'check');
  await select(big, 'check', null);

  // Reconnect as soon as the browser reports a loss, without waiting for
  // a failed HTTP poll. A short interruption must also disarm a wager.
  await select(big, 'check-fold');
  const offline = await big.evaluateHandle(() => {
    const seen = {event:false};
    window.addEventListener('offline', () => { seen.event = true; }, {once:true});
    return seen;
  });
  await big.context().setOffline(true);
  await big.waitForFunction(seen => seen.event, offline);
  await big.context().setOffline(false);
  await offline.dispose();
  await big.waitForFunction(() => navigator.onLine);
  await options(big, ['check', 'check-fold']);
  await act(button, 'call');
  await turn(big, 'check');
  assert.equal(await big.locator('.your-turn small').first().innerText(), '大盲可过牌或加注');
  assert.ok(await big.isEnabled(cmd('raise_to')));
  await options(button, ['fold']);
  assert.equal(await button.innerText(pre('fold')), '遇加注弃牌');
  assert.deepEqual(big.actions, []);
  await act(big, 'check');
  await street(button, '翻牌');

  // The button now acts last. Only one of the two choices can be armed.
  await options(button, ['check', 'check-fold']);
  await select(button, 'check-fold');
  await select(button, 'check');
  await act(big, 'check');
  await street(button, '转牌');
  assert.deepEqual(button.actions, ['call', 'check']);
  await options(button, ['check', 'check-fold']);
  await select(button, 'check-fold');
  await act(big, 'check');
  await street(button, '河牌');
  assert.deepEqual(button.actions, ['call', 'check', 'check']);
  await select(button, 'check-fold');
  await raise(big, 10);
  await street(big, '本手结束');
  assert.deepEqual(button.actions, ['call', 'check', 'check', 'fold']);
  assert.equal(await button.locator('[data-preaction]').count(), 0);

  // The button rotates. A check cannot fold or call a new raise.
  await act(button, 'start');
  await options(button, ['check', 'check-fold']);
  await select(button, 'check');
  await raise(big, 20);
  await turn(button, 'call');
  assert.deepEqual(button.actions, ['call', 'check', 'check', 'fold']);
  await act(button, 'fold');
  await street(big, '本手结束');

  // A reconnected player should not unexpectedly act on an old selection.
  await act(button, 'start');
  await select(big, 'check-fold');
  await big.context().setOffline(true);
  await big.locator('#table-head').getByText('重连中', {exact:true}).waitFor({timeout:15000});
  assert.equal(await big.locator('[data-preaction]').count(), 0);
  await big.context().setOffline(false);
  await options(big, ['check', 'check-fold']);
  await act(button, 'call');
  await turn(big, 'check');
  assert.deepEqual(big.actions, ['check', 'check', 'check', 'raise_to', 'raise_to']);
}

async function threeHanded([button, small, big]) {
  // 2/5 blinds: match the additional three chips, not the full five.
  await options(small, ['fold', 'call']);
  assert.equal(await small.innerText(pre('call')), '跟注 3');
  await select(small, 'call');
  await options(big, ['check', 'check-fold']);
  await select(big, 'check');
  await act(button, 'call');
  await street(small, '翻牌');
  await turn(small, 'check');
  assert.deepEqual(small.actions, ['call']);
  assert.deepEqual(big.actions, ['check']);

  // A conditional fold should remain visible and cancellable while
  // another player is still deciding whether to match the bet.
  await street(button, '翻牌');
  await select(button, 'check-fold');
  await raise(small, 15);
  await options(button, ['fold', 'call'], 'fold');
  await select(button, 'call');
  await select(button, 'call', null);
  await act(big, 'call');
  await turn(button, 'call');
  assert.deepEqual(button.actions, ['call']);
  await act(button, 'fold');
  await street(small, '转牌');
  assert.equal(await button.locator('[data-preaction]').count(), 0);
}

async function fourHanded([button, small, big, first]) {
  // A change in price invalidates both a fixed call and a bare check,
  // including the case where another player is still ahead in line.
  await select(button, 'call');
  await select(small, 'call');
  await select(big, 'check');
  await raise(first, 30);
  await turn(button, 'call');
  await options(big, ['fold', 'call']);
  await small.getByRole('button', {name:'跟注 25', exact:true}).waitFor();
  await options(small, ['fold', 'call']);
  assert.deepEqual(button.actions, []);
  await select(small, 'fold');
  await select(big, 'call');
  await act(button, 'all_in');
  await button.click('#confirm-all-in');
  await turn(big, 'call');
  assert.deepEqual(small.actions, ['fold']);
  assert.deepEqual(big.actions, []);
  assert.equal(await big.getAttribute(cmd('call'), 'aria-haspopup'), 'dialog');
  await options(first, ['fold']);
  await act(big, 'call');
  await big.click('#cancel-all-in');
  assert.deepEqual(big.actions, []);
  await act(big, 'fold');
  await act(first, 'fold');
  await street(button, '本手结束');
  assert.deepEqual(button.actions, ['all_in']);
  assert.deepEqual(small.actions, ['fold']);
  assert.deepEqual(big.actions, ['fold']);
  assert.deepEqual(first.actions, ['raise_to', 'fold']);
}

const topInput = '#confirm-action input[name=buy_in]';
const topSubmit = '#confirm-action [type=submit]';
const pending = (page, target) => page.waitForFunction(n => state?.top_up?.pending === n, target);
const balances = page => page.evaluate(() => state.players.map(p => p.stack));
const handState = page => page.evaluate(() => ({
  seq:state.seq, actor:state.hand.actor, deadline:state.hand.turn_deadline_ms,
  pot:state.hand.pot, seats:state.hand.seats.map(s => [s.bet, s.stack, s.paid]),
  stacks:state.players.map(p => p.stack)
}));

async function reserve(page, target) {
  await page.click('[data-ui=reserve_rebuy]');
  if (target === null) {
    await page.click('#top-cancel');
  } else {
    await page.fill(topInput, String(target));
    await page.click(topSubmit);
  }
  await page.locator(topInput).waitFor({state:'hidden'});
  await pending(page, target);
}

async function reserveDuringPoll(page, seq) {
  // Hold the real, older HTTP reply while the reservation commits. Both
  // responses have the same betting sequence but different private revisions.
  let release, received, failed;
  const blocked = new Promise(resolve => { release = resolve; });
  const original = new Promise((resolve, reject) => { received = resolve; failed = reject; });
  const timeout = setTimeout(() => failed(Error('Missing in-flight state poll')), 10000);
  await page.route('**/api/state*', async route => {
    try {
      const response = await route.fetch();
      const {seq, top_up} = await response.json();
      received([seq, top_up.revision, top_up.pending]);
      await blocked;
      await route.fulfill({response});
    } catch (e) { failed(e); }
  }, {times:1});
  try {
    await page.evaluate(() => { void poll(); });
    assert.deepEqual(await original, [seq, 0, null]);
    await reserve(page, 1000);
  } finally {
    clearTimeout(timeout);
    release();
  }
  await page.waitForFunction(() => !polling && !working);
  assert.deepEqual(await page.evaluate(() => [state.seq, state.top_up.revision, state.top_up.pending]),
    [seq, 1, 1000], 'a slow poll cannot erase a confirmed reservation');
  assert.match(await page.innerText('[data-ui=reserve_rebuy]'), /1,000/);
}

async function duplicateSeat(big, seq) {
  // Opening the same seat in a second tab copies its session, not its
  // pre-action. Claiming either tab must disarm the other one.
  let stream;
  big.context().once('page', p => { stream = p.waitForEvent('websocket', {timeout:10000}); });
  const popup = big.waitForEvent('popup');
  await big.evaluate(() => { window.open(location.href, '_blank'); });
  const copy = await popup;
  copy.setDefaultTimeout(10000);
  try {
    await options(copy, ['check', 'check-fold']);
    await big.waitForSelector(pre('check') + '[aria-pressed=false]');
    await copy.click(pre('check-fold'));
    await copy.waitForSelector(pre('check-fold') + '[aria-pressed=true]');
    await select(big, 'check');
    await copy.waitForSelector(pre('check-fold') + '[aria-pressed=false]');

    // No betting action will publish a new sequence. Confirm the private
    // change really reaches the second tab over its existing WebSocket.
    const socket = await stream;
    const [event] = await Promise.all([
      socket.waitForEvent('framereceived', {
        timeout:10000, predicate:e => JSON.parse(e.payload).top_up?.revision === 1
      }),
      reserve(big, 500)
    ]);
    const snapshot = JSON.parse(event.payload);
    assert.deepEqual([snapshot.seq, snapshot.top_up.pending], [seq, 500]);
    await pending(copy, 500);
    assert.match(await copy.innerText('[data-ui=reserve_rebuy]'), /500/);
  } finally {
    await copy.close();
  }
}

async function topUps([button, big]) {
  // The live 2/5 hand starts with both players buying in for 500.
  await turn(button, 'call');
  const initial = await handState(button);
  assert.deepEqual(initial.stacks, [498, 495]);
  assert.ok(initial.deadline > 0);
  assert.deepEqual(await button.evaluate(() => state.top_up),
    {min:499, max:1250, pending:null, after_hand:true, revision:0});
  assert.equal(await button.isEnabled(cmd('raise_to')),true,'the default legal raise is actionable');
  await button.fill('#raise', '20');
  await select(big, 'check');
  await reserveDuringPoll(button, initial.seq);
  assert.equal(await button.inputValue('#raise'), '20');
  assert.equal(await button.isEnabled(cmd('raise_to')),true,'a reservation cannot lock the raise');
  assert.deepEqual(await handState(button), initial, 'a top-up must not restart the decision');
  assert.deepEqual(await pressed(big), ['check']);
  await pending(big, null);
  await duplicateSeat(big, initial.seq);
  assert.deepEqual(await pressed(big), ['check']);
  await big.reload();
  await options(big, ['check', 'check-fold']);
  await pending(big, 500);
  assert.match(await big.innerText('[data-ui=reserve_rebuy]'), /500/);
  await reserve(big, 650);
  assert.match(await big.innerText('[data-ui=reserve_rebuy]'), /650/);
  assert.equal(await big.evaluate(() => state.top_up.revision), 2);
  await reserve(big, null);
  await big.reload();
  await options(big, ['check', 'check-fold']);
  await pending(big, null);
  assert.equal(await big.evaluate(() => state.top_up.revision), 3);
  await reserve(big, 500);
  assert.equal(await big.evaluate(() => state.top_up.revision), 4);
  await pending(button, 1000);
  assert.deepEqual(await handState(big), initial, 'both seats still see the original live wagers');
  assert.equal(await button.inputValue('#raise'), '20');

  // Give the BB the pot deterministically. Its balance exceeds its target.
  await act(button, 'fold');
  for (const [page, net] of [[button, '-2'], [big, '2']]) {
    await street(page, '本手结束');
    await pending(page, null);
    assert.deepEqual(await balances(page), [1000, 502]);
    assert.deepEqual(await page.evaluate(() => state.hand.seats.map(s => s.stack)), [498, 502]);
    assert.equal(await page.getAttribute('.hand-net', 'data-net'), net);
    assert.equal(await page.locator('[data-ui=reserve_rebuy]').count(), 0);
  }

  // A normal rebuy at settlement can also raise a nonzero stack.
  await button.click('#room-panel [data-ui=rebuy]');
  assert.equal(await button.getAttribute(topInput, 'min'), '1001');
  assert.equal(await button.getAttribute(topInput, 'max'), '1250');
  await button.fill(topInput, '1000');
  assert.equal(await button.locator(topInput).evaluate(i => i.checkValidity()), false);
  await button.fill(topInput, '1100');
  assert.match(await button.innerText('#top-delta'), /\b100\b/);
  await button.click('#top-max');
  assert.equal(await button.inputValue(topInput), '1250');
  assert.match(await button.innerText('#top-delta'), /\b250\b/);
  await button.click(topSubmit);
  await big.waitForFunction(() => state.players[0].stack === 1250);
  await button.waitForFunction(() => state.top_up.min === null && !state.top_up.after_hand);
  assert.equal(await button.locator('#room-panel [data-ui=rebuy]').count(), 0);
  assert.equal(await button.getAttribute('.hand-net', 'data-net'), '-2');
  assert.deepEqual(await balances(big), [1250, 502]);

  // New money belongs only to the next hand. An explicitly canceled
  // reservation must never fire even if the seat subsequently loses.
  await act(button, 'start');
  await turn(big, 'call');
  assert.deepEqual(await balances(big), [1245, 500]);
  await reserve(big, 750);
  await reserve(big, null);
  // An unsent draft on the other browser expires with the hand.
  await button.click('[data-ui=reserve_rebuy]');
  await button.locator(topInput).waitFor();
  await act(big, 'fold');
  await street(button, '本手结束');
  await button.locator(topInput).waitFor({state:'hidden'});
  assert.deepEqual(await balances(button), [1252, 500]);
  assert.equal(await button.getAttribute('.hand-net', 'data-net'), '2');
}

async function nextHand([host,guest]) {
  const clock='.next-hand [data-deal-clock]';
  const at=page=>page.evaluate(()=>state.next_hand?.deadline_ms);
  await act(host,'fold');
  await Promise.all([host,guest].map(p=>p.waitForSelector(clock)));
  const deadline=await at(host);
  assert.ok(Number.isSafeInteger(deadline) && deadline>Date.now());
  assert.equal(await at(guest),deadline);
  for (const p of [host,guest]) {
    assert.match(await p.innerText(clock),/秒后发牌/);
    assert.doesNotMatch(await p.innerText('#room-panel'),/等待房主/);
    assert.equal(await p.locator('[data-cmd=pause_next]').count(),0);
    if(process.env.SHOTS)await p.screenshot({path:process.env.SHOTS+'/next-'+p.viewportSize().width+'.png',fullPage:true});
  }
  const sent=[];
  for(const p of [host,guest])p.on('request',r=>{
    if(r.url().endsWith('/api/command'))sent.push(r.postDataJSON().action);
  });
  await host.reload();
  await host.waitForSelector(clock);
  assert.equal(await at(host),deadline);
  await guest.click('[data-ui=replay]');
  await guest.waitForSelector('#history[open] [data-deal-clock]');
  await Promise.all([host,guest].map(p=>p.waitForFunction(()=>state?.hand_no===2,null,{timeout:15000})));
  assert.ok(Date.now()>=deadline);
  assert.deepEqual(sent,[], 'no client issues a start command');
  await guest.waitForSelector('#history[open]',{state:'detached'});
  assert.equal(await at(guest),undefined);
  await turn(guest,'fold');
}

async function soloReview(browser,base,errors) {
  const p=await browser.newPage({viewport:{width:1280,height:800},reducedMotion:'reduce'});
  p.on('pageerror',error=>errors.push(error.message));
  try {
    await p.goto(base);
    await p.waitForSelector('#quick-seat:enabled');
    await p.selectOption('#capacity','2');
    await p.click('#quick-seat');
    await act(p,'fold');
    await turn(p,'pause_next');
    if(process.env.SHOTS)await p.screenshot({path:process.env.SHOTS+'/next-solo.png',fullPage:true});
    await act(p,'pause_next');
    await turn(p,'resume_next');
    await p.click('[data-ui=replay]');
    await p.click('#close-history');
    await turn(p,'resume_next');
    await act(p,'resume_next');
    await turn(p,'pause_next');
    const deadline=await p.evaluate(()=>state.next_hand.deadline_ms);
    await p.click('[data-ui=replay]');
    await p.waitForFunction(()=>state.next_hand?.paused);
    await p.waitForTimeout(Math.max(0,deadline-Date.now()+350));
    assert.equal(await p.evaluate(()=>state.hand_no),1);
    await p.click('#close-history');
    await turn(p,'pause_next');
    const restarted=await p.evaluate(()=>state.next_hand.deadline_ms);
    assert.ok(restarted>deadline);
    await p.waitForFunction(()=>state.hand_no===2,null,{timeout:15000});
    assert.ok(Date.now()>=restarted);
  } finally {await p.close();}
}

(async () => {
  const bin = process.env.POKERLAB_BIN || 'target/release/pokerlab' + (process.platform === 'win32' ? '.exe' : '');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('POKERLAB_')));
  const server = spawn(bin, ['--bind', '127.0.0.1:0'], {env, windowsHide:true, stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    await once(server, 'spawn');
    const [banner] = await once(server.stdout, 'data', {signal:AbortSignal.timeout(10000)});
    const base = String(banner).trim().split(/\s+/)[1];
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
    browser = await chromium.launch({executablePath:process.env.CHROME_BIN || undefined});
    const errors = [];
    await soloReview(browser,base,errors);
    for (const [count, blinds, play] of [
      [2, '10/20', nextHand],
      [2, '2/5', topUps], [2, '5/10', headsUp], [3, '2/5', threeHanded], [4, '5/10', fourHanded]
    ]) {
      const pages = [];
      for (let seat = 0; seat < count; seat++) {
        const viewport = seat === 1 ? {width:320, height:640} : {width:1366, height:768};
        const p = await browser.newPage({viewport, reducedMotion:count === 3 ? 'no-preference' : 'reduce'});
        p.setDefaultTimeout(10000);
        p.actions = [];
        p.on('pageerror', error => errors.push(error.message));
        p.on('request', req => {
          if (new URL(req.url()).pathname !== '/api/command') return;
          const {action} = req.postDataJSON();
          if (action !== 'start') p.actions.push(action);
        });
        p.on('response', res => {
          if (new URL(res.url()).pathname === '/api/command' && !res.ok()) errors.push('Command failed: ' + res.status());
        });
        pages.push(p);
      }
      await deal(pages, base, blinds);
      await play(pages);
      await Promise.all(pages.map(p => p.close()));
    }
    assert.deepEqual(errors, []);
    console.log('PASS automatic deals, replay pauses, pre-actions, price changes, all-in safeguards, cash top-ups and hand results');
  } finally {
    await browser?.close();
    server.kill();
  }
})().catch(error => {console.error(error); process.exitCode = 1;});
