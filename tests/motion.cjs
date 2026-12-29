// Drive a real four-seat table with three HTTP clients and one Chromium renderer.
// The seats take turns at server speed, without artificial animation delays.
'use strict';
const assert = require('node:assert/strict');
async function checkMotion(visit, origin) {
  const page = await visit(844, 390);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => {
    const fn = Element.prototype.animate;
    window.clips = [];
    Element.prototype.animate = function (frames, opts) {
      const a = fn.call(this, frames, opts);
      if (a.id) clips.push({ id: a.id, pace: room.pace, duration: a.effect.getTiming().duration });
      return a;
    };
  });
  const credentials = [];
  const post = async (path, args) => {
    const res = await page.request.post(new URL('/api/' + path, origin).href, { data: args });
    assert.equal(res.status(), 200, await res.text());
    return res.json();
  };
  await page.tap('[data-entry=create]');
  await page.selectOption('#friend-seconds', '0');
  await page.tap('[data-do=create]');
  const code = await page.innerText('.invite strong');
  credentials.push(await page.evaluate(() => ({ ...auth })));
  for (let seat = 1; seat <= 3; seat++) {
    const guest = await post('join', { name: '客' + seat, code, seat });
    assert.equal(guest.state.me, seat);
    credentials.push({ code, token: guest.token });
  }
  await page.waitForFunction(() => room.humans.every(Boolean));
  await page.tap('[data-do=start]');
  await page.waitForSelector('#rack');
  let current = await post('state', credentials[0]);
  const sync = () => page.waitForFunction((seq) => room.seq === seq, current.seq);
  async function command(path, i, args) {
    current = await post(path, { ...credentials[i], seq: current.seq, ...args });
    await sync();
  }
  const leader = current.turn;
  let hand = (await post('state', credentials[leader])).hand;
  async function lead() {
    assert.equal(current.turn, leader);
    assert.equal(current.top, null);
    await command('act', leader, { action: 'play', cards: [hand.pop()] });
  }
  async function finishTrick() {
    for (let i = 0; i < 3; i++) await command('act', current.turn, { action: 'pass' });
    assert.equal(current.top, null);
  }
  await page.tap('[data-do=modes]');
  await page.waitForSelector('#strategies');
  const updated =
    leader === 0
      ? null
      : page.waitForResponse(
          (r) => r.url().endsWith('/api/arrange') && r.request().postDataJSON().played?.length === 1
        );
  await lead();
  if (updated) {
    assert.ok((await updated).ok());
    await page.waitForSelector('[data-do=apply-plan]:enabled');
    await page.tap('dialog [data-do=close]');
  } else {
    assert.equal(await page.locator('dialog[open]').count(), 0);
  }
  await finishTrick();
  for (const pace of [1300, 850, 440, 150]) {
    await command('pace', 0, { pace });
    await lead();
    await finishTrick();
    await page.waitForSelector('.collecting', { state: 'detached' });
  }
  const clips = await page.evaluate(() => clips.slice());
  assert.ok(clips.some((x) => x.id === 'deal'));
  for (const pace of [1300, 850, 440, 150]) {
    for (const id of ['play', 'pass', 'collect', 'lead']) {
      const events = clips.filter((x) => x.pace === pace && x.id === id);
      assert.ok(events.length > 0, JSON.stringify({ id, pace, clips }));
      for (const e of events) assert.ok(e.duration <= Math.min(230, pace * 0.7 + 1));
    }
  }
  await page.tap('[data-do=settings]');
  await page.uncheck('#motion');
  await page.tap('dialog [data-do=close]');
  const size = await page.evaluate(() => clips.length);
  await lead();
  await finishTrick();
  assert.equal(await page.evaluate(() => clips.length), size);
  await page.tap('[data-do=settings]');
  await page.check('#motion');
  await page.tap('dialog [data-do=close]');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await lead();
  await finishTrick();
  assert.equal(await page.evaluate(() => clips.length), size);
  await page.close();
  console.log('PASS four live seats, silent deal, play, pass, collection and both motion preferences');
}
module.exports = { checkMotion };
