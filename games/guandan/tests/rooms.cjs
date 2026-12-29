// Exercise the browser's real disconnect, reload and moderation paths on an ephemeral table.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright');

const errors = [];
const key = crypto.randomBytes(32).toString('hex');
let stored;
const people = {
  owner: { name: '房主小陈' },
  player1: { name: '同桌' },
  g123: { name: 'Guest 1', guest: true },
};

// A loopback proxy supplies the same headers for page requests and WS upgrades.
async function relay(port) {
  const upstream = (req) => {
    const id = req.headers.cookie.split('=')[1];
    const who = people[id];
    return http.request({
      host: '127.0.0.1', port, method: req.method, path: req.url,
      headers: {
        ...req.headers, 'x-platform-key': key, 'x-platform-user': id,
        'x-platform-name': encodeURIComponent(who.name), 'x-platform-room': who.room || '',
      },
    });
  };
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/_hub/replay/')) {
      const uid = req.headers.cookie.split('=')[1];
      const actor = stored?.players.find((p) => p.uid === uid && !p.bot);
      if (!actor || req.url !== '/_hub/replay/' + stored.id) {
        res.writeHead(403);
        return res.end();
      }
      const { views, ...shared } = stored.replay;
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ replay: { ...shared, me: actor.seat, ...views[actor.seat] } }));
    }
    const link = upstream(req);
    link.on('response', (response) => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    link.on('error', () => res.destroy());
    req.pipe(link);
  });
  server.on('upgrade', (req, client, head) => {
    const link = upstream(req);
    link.on('upgrade', (res, socket, data) => {
      const lines = Object.entries(res.headers).map(([k,v]) => k + ': ' + v);
      client.write(['HTTP/1.1 101 Switching Protocols', ...lines, '', ''].join('\r\n'));
      if (head.length) socket.write(head);
      if (data.length) client.write(data);
      socket.on('error', () => client.destroy());
      client.on('error', () => socket.destroy());
      client.on('close', () => socket.destroy());
      socket.on('close', () => client.destroy());
      client.pipe(socket).pipe(client);
    });
    link.on('error', () => client.destroy());
    link.on('response', () => client.destroy());
    link.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

async function shot(page, name) {
  if (!process.env.SHOTS) return;
  await fs.mkdir(process.env.SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(process.env.SHOTS, 'rooms-' + name + '.png') });
}
async function fits(page) {
  assert.deepEqual(await page.evaluate(() => {
    const errors = [];
    const selectors = '.portal,.setup,.room-line,.resume-seat,dialog[open],#roster > div,button:not([hidden])';
    for (const el of document.querySelectorAll(selectors)) {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) continue;
      if (box.left < -1 || box.top < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1 ||
          el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2) {
        errors.push([el.tagName, el.id || el.className, el.textContent.slice(0, 15)]);
      }
    }
    return errors;
  }), []);
}

(async () => {
  const scratch = await fs.mkdtemp(path.resolve('.room-test-'));
  const file = path.join(scratch, 'key');
  await fs.writeFile(file, key);
  const service = spawn(process.argv[2], ['--bind', '127.0.0.1:0'], {
    windowsHide: true,
    env: { ...process.env, GUANDANLAB_PLATFORM_KEY_FILE: file },
  });
  let browser, server;
  try {
    const addr = new URL(String((await once(service.stdout, 'data'))[0]).trim().split(/\s+/)[1]);
    async function dock(route, req) {
      const response = await fetch(addr.origin + '/api/platform/' + route, {
        method: req ? 'POST' : 'GET',
        headers: { 'x-platform-user': 'dock_service', 'x-platform-key': key, 'content-type': 'application/json' },
        body: req && JSON.stringify(req),
      });
      assert.ok(response.ok, 'service route ' + route);
      return response.json();
    }
    server = await relay(Number(addr.port));
    const url = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, headless: true });
    async function user(id, invite = '') {
      const p = await browser.newPage({ viewport: { width: 667, height: 375 }, hasTouch: true });
      p.setDefaultTimeout(6500);
      p.on('pageerror', (e) => errors.push(e.message));
      await p.context().addCookies([{ name: 'session', value: id, url }]);
      await p.addInitScript((who) => {
        window.GameHub = {
          ...who,
          invite: async (code) => location.origin + '/invite#invite=fixture' + code,
          logout() { document.body.dataset.loggedOut = 'true'; },
          account() { document.body.dataset.profileOpen = 'true'; },
          home() { document.body.dataset.atHome = 'true'; },
        };
      }, { id, room: '', ...people[id] });
      await p.goto(url + invite);
      return p;
    }
    const click = (page, op) => page.locator('[data-do="' + op + '"]:visible').last().click();
    const host = await user('owner');
    await click(host, 'home');
    assert.equal(await host.getAttribute('body', 'data-at-home'), 'true');
    await host.click('[data-entry=create]');
    await click(host, 'profile');
    assert.equal(await host.getAttribute('body', 'data-profile-open'), 'true');
    await host.selectOption('#friend-seconds', '0');
    await click(host, 'create');
    const code = await host.innerText('.invite strong');
    await host.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await click(host, 'copy');
    await host.waitForSelector('#toast:not([hidden])');
    assert.equal(await host.evaluate(() => navigator.clipboard.readText()), url + '/invite#invite=fixture' + code);
    people.g123.room = code;
    const guest = await user('g123', '/#join=' + code);
    assert.equal(await guest.inputValue('#nickname'), 'Guest 1');
    assert.equal(await guest.getAttribute('#code', 'readonly'), '');
    assert.equal(await guest.locator('[data-entry]').count(), 0);
    await fits(guest);
    await shot(guest, 'guest');
    await guest.fill('#nickname', '房主小陈');
    await click(guest, 'join');
    await guest.getByText(/昵称已被占用/).waitFor();
    await guest.fill('#nickname', '客人');
    await click(guest, 'join');
    await host.getByText('客人', { exact: true }).waitFor();
    assert.equal(await guest.locator('[data-do=copy]').count(), 0);
    const other = await user('player1', '/#join=' + code);
    await other.waitForSelector('main:not([aria-busy])');
    assert.equal(await other.evaluate(() => requestedRoom()), code);
    assert.equal(await other.evaluate(() => entryMode), 'join');
    assert.equal(await other.inputValue('#code'), code);
    await click(other, 'join');
    await host.getByText('同桌', { exact: true }).waitFor();
    await fits(host);
    await shot(host, 'lobby');
    await guest.context().setOffline(true);
    await guest.waitForSelector('#connection:not([hidden])');
    await host.getByText(/对家 · 离线/).waitFor({ timeout: 22000 });
    assert.equal(await host.evaluate(() => room.online.filter(Boolean).length), 2);
    await guest.context().setOffline(false);
    await host.waitForFunction(() => room.online.filter(Boolean).length === 3);
    await guest.waitForSelector('#connection[hidden]', { state: 'hidden' });
    await guest.reload();
    await guest.getByText('客人', { exact: true }).waitFor();
    await other.close();
    const member = await user('player1');
    await member.waitForSelector('.resume-seat');
    await fits(member);
    await shot(member, 'resume');
    await click(member, 'resume-seat');
    await member.waitForSelector('.invite strong');
    await click(host, 'friends');
    await host.waitForSelector('#roster');
    await fits(host);
    await shot(host, 'manage');
    await host.click('[data-do=transfer][data-seat="1"]');
    await click(host, 'confirm-member');
    await member.waitForSelector('[data-do=start]');
    await click(member, 'friends');
    await member.click('[data-do=kick][data-seat="2"]');
    await click(member, 'confirm-member');
    await guest.waitForSelector('[data-do=logout]');
    await click(guest, 'logout');
    assert.equal(await guest.getAttribute('body', 'data-logged-out'), 'true');
    await click(member, 'start');
    await host.waitForSelector('#rack');
    await member.waitForSelector('#rack');
    await click(member, 'settings');
    await click(member, 'friends');
    assert.equal(await member.locator('[data-do=kick]').count(), 0);
    await click(member, 'leave');
    await click(member, 'close');
    assert.equal(await member.locator('#rack').count(), 1);
    await click(member, 'settings');
    await click(member, 'leave');
    await click(member, 'quit');
    await member.waitForSelector('[data-entry=create]');
    await host.waitForFunction(() => room.owner === room.me && room.humans.filter(Boolean).length === 1);
    assert.deepEqual(await host.evaluate(() => room.names.slice(1)), ['Bot 3','Bot 1','Bot 2']);
    await host.selectOption('#pace', '150');
    await host.waitForFunction(() => room.pace === 150);
    await click(host, 'autoplay');
    await host.waitForFunction(() => room.autoplay[room.me]);
    const [live] = (await dock('rooms')).rooms;
    assert.equal(live.players.filter((p) => p.bot).length, 3);
    assert.ok(live.players[0].autoplay && !live.players[0].bot && live.players[0].uid === 'owner');
    await host.waitForSelector('.round-showdown', { timeout: 50000 });
    [stored] = (await dock('results')).results;
    assert.equal(stored.players[1].uid, 'player1');
    assert.equal(stored.players[1].left, true);
    assert.equal(stored.players.filter((p) => p.bot).length, 2);
    assert.equal(stored.room_id, live.id);
    await dock('close', { id: live.id, code });
    await host.getByText('管理员已关闭房间').waitFor();
    await dock('ack', { ids: [stored.id] });
    const review = await user('owner', '/#replay=' + stored.id);
    await review.waitForSelector('.four-hands');
    assert.equal(await review.locator('.replay-seat').count(), 4);
    assert.equal(await review.evaluate(() => replay.entry.me), 0);
    assert.equal(await review.evaluate(() => replay.entry.views), undefined);
    assert.equal(await review.evaluate(() => sessionStorage.getItem('gd1.owner.friend-reviews')), null);
    await shot(review, 'remote-replay');
    await click(review, 'analyze');
    await review.waitForSelector('#jump');
    await click(review, 'home');
    assert.equal(await review.getAttribute('body', 'data-at-home'), 'true');
    const denied = await user('g123', '/#replay=' + stored.id);
    await denied.getByText('暂时无法查看这副牌').waitFor();
    assert.equal(await denied.locator('.replay-seat').count(), 0);

    // Simulate another signed-in device with a clean sessionStorage.
    const solo = await user('owner');
    await click(solo, 'solo');
    await solo.waitForSelector('#rack');
    const original = await solo.evaluate(() => ({ code: room.code, hand: room.hand }));
    await solo.close();
    const resumed = await user('owner');
    await resumed.getByRole('heading', {name:'单人对战'}).waitFor();
    await click(resumed, 'resume-seat');
    await resumed.waitForSelector('#rack');
    assert.deepEqual(await resumed.evaluate(() => room.hand), original.hand);
    await click(resumed, 'settings');
    await click(resumed, 'new');
    await resumed.waitForSelector('dialog [data-do=switch-seat]');
    await click(resumed, 'close');
    assert.equal(await resumed.evaluate(() => room.code), original.code);
    await resumed.close();
    const linked = await user('owner', '/#join=' + original.code);
    await linked.waitForSelector('#rack');
    assert.deepEqual(await linked.evaluate(() => room.hand), original.hand);
    await linked.close();
    await member.click('[data-entry=create]');
    await click(member, 'create');
    const destination = await member.innerText('.invite strong');
    const switching = await user('owner', '/#join=' + destination);
    await switching.locator('.resume-seat p').filter({hasText: destination}).waitFor();
    await click(switching, 'leave');
    await switching.getByText('本局进度将不再保留。').waitFor();
    await click(switching, 'quit');
    await switching.waitForSelector('#code');
    assert.equal(await switching.inputValue('#code'), destination);
    await click(switching, 'join');
    await switching.waitForSelector('.invite strong');
    assert.equal(await switching.innerText('.invite strong'), destination);
    await click(switching, 'leave');
    await click(switching, 'quit');
    await switching.click('[data-entry=solo]');
    await click(switching, 'solo');
    await switching.waitForSelector('#rack');
    await click(switching, 'settings');
    await click(switching, 'friends');
    await switching.click('dialog [data-entry=join]');
    await switching.fill('#code', destination);
    await click(switching, 'join');
    await click(switching, 'switch-seat');
    await switching.waitForSelector('.invite strong');
    assert.equal(await switching.innerText('.invite strong'), destination);
    assert.deepEqual(errors, []);
    console.log('PASS invites, guest scope, real connection loss, seat recovery, transfer, kick, lobby and play');
    console.log('PASS live AI count, original participants, administrative close and private replay after receipt');
    console.log('PASS solo recovery from a new device, invite conflict, cancellation and explicit seat release');
  } finally {
    await browser?.close();
    server?.close();
    service.kill();
    await fs.unlink(file);
    await fs.rmdir(scratch);
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
