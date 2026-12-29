'use strict';

const assert = require('node:assert/strict');

const map = '#setup-table';
const join = '[data-do=join].launch';
const seat = (offset) => map + ' [data-position="' + offset + '"]';

async function owner(page, name) {
  const chair = page.locator(map + ' .c0');
  await chair.getByText(name, {exact:true}).waitFor();
  assert.equal(await chair.locator('span').innerText(), '房主');
  assert.ok(await page.evaluate(() => !room && !auth));
}

async function waiting(page, counts) {
  await page.waitForFunction(expected =>
    room?.selecting?.length === 4 && expected.every((n, i) => room.selecting[i] === n), counts);
}

async function intent(page, chart, offset, count) {
  const spot = page.locator(chart + ' .chair.c' + offset + '.selecting strong');
  await spot.filter({hasText:count === 2 ? /2\s*人在选/ : /选座中/}).waitFor();
}

async function occupied(page, offset, name) {
  const chair = page.locator(seat(offset) + '.occupied:disabled');
  await chair.locator('strong').filter({hasText:name}).waitFor();
  assert.ok(await page.locator('#seat option[value="' + offset + '"]').evaluate(option => option.disabled));
}

// Keep the request the browser actually submitted in flight while the other
// player confirms a seat or transfers the room. Never synthesize a response.
async function delayedJoin(page, offset, reason, change) {
  const path = '**/api/join';
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  await page.route(path, async route => {
    await hold;
    await route.continue();
  }, {times:1});
  const result = page.waitForResponse(path, {timeout:20000});
  try {
    const [request] = await Promise.all([page.waitForRequest(path), page.click(join)]);
    const fields = request.postDataJSON();
    assert.equal(fields.preview_owner, 0);
    assert.equal(fields.offset, offset);
    await change();
  } finally {
    release();
  }
  const response = await result;
  assert.ok([400,409].includes(response.status()));
  assert.match((await response.json()).error, reason);
  await page.waitForFunction(() => !busy && document.querySelector('.launch')?.disabled);
  assert.equal(await page.inputValue('#seat'), '');
  assert.ok(await page.evaluate(() => !room && !auth));
}

async function compete({host, guest, other, ownerName, sameAccount, fits, shot}) {
  await owner(guest, ownerName);
  await owner(other, ownerName);
  const revision = await host.evaluate(() => room.seq);
  await guest.click(seat(2));
  await intent(other, map, 2, 1);
  await intent(host, '.waiting', 2, 1);
  assert.ok(await other.locator(seat(2)).isEnabled());
  await other.selectOption('#seat', '2');
  await waiting(host, [0,0,2,0]);
  for (const p of [guest,other]) {
    await intent(p, map, 2, 2);
    assert.equal(await p.getAttribute(seat(2), 'aria-pressed'), 'true');
    assert.ok(await p.locator(join).isEnabled());
    await fits(p);
  }
  await intent(host, '.waiting', 2, 2);
  assert.equal(await host.evaluate(() => room.humans.filter(Boolean).length), 1);
  assert.equal(await guest.inputValue('#nickname'), '客人');
  assert.doesNotMatch(await other.innerText(map), /客人/);
  await shot(other, 'seat-competing');
  await shot(host, 'seat-waiting');

  await other.click(seat(1));
  await waiting(host, [0,1,1,0]);
  await intent(guest, map, 1, 1);
  // A second tab for the same account moves the intention, never doubles it.
  const second = await sameAccount();
  await owner(second, ownerName);
  await second.click(seat(3));
  await waiting(host, [0,0,1,1]);
  await other.waitForSelector(join + ':disabled');
  assert.equal(await other.inputValue('#seat'), '');
  assert.equal(await other.getAttribute(seat(1), 'aria-pressed'), 'false');
  await second.close();
  await waiting(host, [0,0,1,0]);
  await other.click(seat(1));
  await waiting(host, [0,1,1,0]);
  await other.click(seat(''));
  await waiting(host, [0,0,1,0]);
  assert.equal(await other.inputValue('#seat'), '');
  await other.click(seat(2));
  await waiting(host, [0,0,2,0]);
  assert.equal(await host.evaluate(() => room.seq), revision, 'preview changes must not invalidate host commands');
  await delayedJoin(other, 2, /座位已有人/, async () => {
    await guest.click(join);
    await guest.waitForSelector('.waiting');
    assert.equal(await guest.evaluate(() => room.me), 2);
    await host.getByText('客人', {exact:true}).waitFor();
  });
  await occupied(other, 2, '客人');
  await waiting(host, [0,0,0,0]);
  await other.click(seat(''));
  await other.waitForSelector(join + ':enabled');
  assert.equal(await other.inputValue('#seat'), '');
  await other.click(seat(1));
  await waiting(host, [0,1,0,0]);
  await other.click(join);
  await other.waitForSelector('.waiting');
  assert.equal(await other.evaluate(() => room.me), 1);
  await waiting(host, [0,0,0,0]);
}

async function transfer({host, member, chooser, code, ownerName, memberName, transferHost, fits, shot}) {
  await chooser.setViewportSize({width:568,height:320});
  await chooser.click('[data-entry=join]');
  await chooser.fill('#code', code);
  await owner(chooser, ownerName);
  await occupied(chooser, 1, memberName);
  await occupied(chooser, 2, '客人');
  await chooser.click(seat(3));
  await waiting(host, [0,0,0,1]);
  await intent(member, '.waiting', 2, 1);
  await chooser.click('[data-entry=solo]');
  await waiting(host, [0,0,0,0]);
  await chooser.click('[data-entry=join]');
  await chooser.fill('#code', code);
  await owner(chooser, ownerName);
  await chooser.selectOption('#seat', '3');
  await waiting(host, [0,0,0,1]);
  await chooser.context().setOffline(true);
  await waiting(host, [0,0,0,0]);
  await chooser.waitForSelector(join + ':disabled');
  await chooser.context().setOffline(false);
  await waiting(host, [0,0,0,1]);
  await chooser.waitForSelector(join + ':enabled');
  await owner(chooser, ownerName);
  assert.equal(await chooser.inputValue('#seat'), '3');
  await fits(chooser);
  await shot(chooser, 'seat-preview-compact');
  await delayedJoin(chooser, 3, /房主已变更/, transferHost);
  await owner(chooser, memberName);
  await occupied(chooser, 1, '客人');
  await occupied(chooser, 3, ownerName);
  await waiting(member, [0,0,0,0]);
  await fits(chooser);
  await shot(chooser, 'seat-transferred');
  await chooser.click(seat(2));
  await waiting(member, [0,0,0,1]);
  const [request] = await Promise.all([chooser.waitForRequest('**/api/join'), chooser.click(join)]);
  assert.equal(request.postDataJSON().preview_owner, 1);
  assert.equal(request.postDataJSON().offset, 2);
  await chooser.waitForSelector('.waiting');
  assert.equal(await chooser.evaluate(() => room.me), 3);
  await waiting(member, [0,0,0,0]);
  await chooser.click('[data-do=leave]');
  await chooser.click('[data-do=quit]');
  await member.waitForFunction(() => !room.humans[3]);
  // Closing the tab while still choosing must not leave a phantom player.
  await chooser.click('[data-entry=join]');
  await chooser.fill('#code', code);
  await owner(chooser, memberName);
  await chooser.click(seat(2));
  await waiting(member, [0,0,0,1]);
  await chooser.close();
  await waiting(member, [0,0,0,0]);
  console.log('PASS live seat previews, competing choices, reconnect, occupancy and host-relative seating');
}

module.exports = { compete, transfer };
