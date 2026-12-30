'use strict';

// Destructive actions here are confined to stack.cjs's temporary accounts, TLS
// origins and game processes. Refuse any external or production domain.
const { chromium } = require('playwright');
const { randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');
const domain = process.env.QA_DOMAIN || '';
assert.ok(/^superuoji\.test:\d+$/.test(domain) && process.env.QA_OWNER);
const home = 'https://' + domain;
const gd = 'https://gd.' + domain;
const username = 'room_member';
const nickname = '小周';
const password = randomBytes(18).toString('hex');
const errors = [];
let step = 'start';

const formButton = action => 'form[data-action=' + action + '] button[type=submit]';
const section = key => '[data-section=' + key + ']';
const response = (page, path, method = 'POST') => page.waitForResponse(r =>
  new URL(r.url()).pathname === path && !new URL(r.url()).search && r.request().method() === method);

async function clickFor(page, button, path, status, code) {
  const waiting = response(page, path);
  await page.click(button);
  const res = await waiting;
  if(res.status()!==status)console.error(path,'expected',status,'received',res.status(),(await res.json()).code);
  assert.equal(res.status(), status, path);
  const data = await res.json();
  if (code) assert.equal(data.code, code);
  return data;
}

async function login(page, who, secret, disabled = false) {
  await page.goto(home);
  await page.fill('#field-username', who);
  await page.fill('#field-password', secret);
  if (disabled) {
    await clickFor(page, formButton('login'), '/_hub/login', 403, 'disabled');
    await page.locator('form[data-action=login] [role=alert]').filter({ hasText: '已停用' }).waitFor();
    assert.equal(await page.locator('a.game').count(), 0);
  } else {
    await clickFor(page, formButton('login'), '/_hub/login', 200);
    await page.waitForSelector('a.game.gd');
  }
}

async function denyMember(page) {
  assert.equal(await page.locator('a[href$="/admin"]').count(), 0);
  const denied = await page.evaluate(async () => {
    const { revision } = await (await fetch('/_hub/me')).json();
    const headers = { 'X-Page-Session': revision, 'Content-Type': 'application/json' };
    const read = await fetch('/_hub/admin', { headers });
    const write = await fetch('/_hub/admin', { method:'POST', headers,
      body: JSON.stringify({ action: 'limits', maintenance: true }) });
    return [read.status, write.status];
  });
  assert.deepEqual(denied, [403, 403]);
  await page.goto(home + '/admin');
  await page.waitForSelector('a.game.gd');
  assert.equal(new URL(page.url()).pathname, '/');
  assert.equal(await page.locator('#admin-body').count(), 0);
}

async function reloadAdmin(admin) {
  const refreshed = response(admin, '/_hub/admin', 'GET');
  await admin.click('#refresh');
  const res = await refreshed;
  assert.equal(res.status(), 200);
  await admin.waitForSelector('#refresh:enabled');
  return res.json();
}

async function save(admin, submit, expected) {
  const reload = response(admin, '/_hub/admin', 'GET');
  await clickFor(admin, submit, '/_hub/admin', 200);
  assert.equal((await reload).status(), 200);
  await admin.waitForSelector('#refresh:enabled');
  assert.equal(await admin.locator('main [role=status]').innerText(), expected);
}

async function confirm(admin, action) {
  await admin.click('dialog [data-admin-action=' + action + ']');
  const reason = '验收 ' + action;
  const submit = '#confirm-admin button[type=submit]';
  if (action === 'revoke') {
    await admin.fill('#reason', '   ');
    await admin.click(submit);
    await admin.locator('#confirm-admin [role=alert]').filter({ hasText: '请输入操作原因' }).waitFor();
  }
  await admin.fill('#reason', reason);
  await save(admin, submit, {close:'房间已关闭',revoke:'邀请链接已撤销',logout:'玩家已下线',disable:'账号已停用',enable:'账号已启用'}[action]);
  await admin.waitForSelector('dialog[open]', { state: 'hidden' });
}

async function memberAction(admin, key) {
  await admin.click(section('users'));
  await reloadAdmin(admin);
  await admin.fill('input[aria-label="搜索玩家"]', username);
  const account = admin.locator('[data-member]').filter({ hasText: username });
  assert.equal(await account.count(), 1);
  if (key === 'enable') assert.match(await account.innerText(), /已停用/);
  await account.click();
  await confirm(admin, key);
}

async function limits(admin, rooms, bots, maintenance) {
  await admin.click(section('limits'));
  await admin.fill('#limits [name=rooms]', String(rooms));
  await admin.fill('#limits [name=bots]', String(bots));
  await admin.locator('#limits [name=maintenance]').setChecked(maintenance);
  await save(admin, '#limits button[type=submit]', '服务设置已保存');
  assert.equal(await admin.inputValue('#limits [name=rooms]'), String(rooms));
  assert.equal(await admin.inputValue('#limits [name=bots]'), String(bots));
  assert.equal(await admin.isChecked('#limits [name=maintenance]'), maintenance);
}

async function delegationQuota(admin, member, defaults) {
  const code = await member.innerText('.invite strong');
  const toggle = '[data-do=autoplay]';
  async function checkSeats(active) {
    await member.waitForSelector(toggle + '[aria-pressed=' + active + ']');
    const { rooms, usage } = await reloadAdmin(admin);
    assert.equal(rooms.length, 1);
    const [table] = rooms;
    assert.equal(table.code, code);
    assert.equal(table.phase, 'playing');
    assert.deepEqual([table.humans, table.bots, table.delegated], [1, 3, Number(active)]);
    assert.equal(usage.bots, active ? 4 : 3);
  }
  step = 'three bots fill the room, manual play still works at the quota';
  await limits(admin, defaults[0], 3, false);
  await clickFor(member, '[data-do=start]', '/api/start', 200);
  await clickFor(member, toggle, '/api/autoplay', 429, 'bots_full');
  await checkSeats(false);
  const [hint] = await clickFor(member, '[data-do=hint]', '/api/hint', 200);
  const action = response(member, '/api/act');
  await member.click(hint.play ? '[data-do=play]:enabled' : '[data-do=pass]:enabled');
  const preferred = 'dialog[open] [data-do=declare].preferred';
  if (await member.isVisible(preferred)) await member.click(preferred);
  assert.equal((await action).status(), 200);

  step = 'retries of the same delegation do not allocate another bot';
  await limits(admin, defaults[0], 4, false);
  const enabled = response(member, '/api/autoplay');
  await member.click(toggle);
  const res = await enabled;
  assert.equal(res.status(), 200);
  await checkSeats(true);
  // Replay the accepted request verbatim, even if a bot already acted.
  const retry = () => member.evaluate(async body => {
    const reply = await fetch('/api/autoplay', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    });
    return reply.status;
  }, res.request().postData());
  assert.equal(await retry(), 200);
  await checkSeats(true);
  await limits(admin, defaults[0], 3, false);
  assert.equal(await retry(), 200);
  await checkSeats(true);

  step = 'cancelling delegation frees its slot and a new request checks the quota again';
  await clickFor(member, toggle, '/api/autoplay', 200);
  await checkSeats(false);
  await clickFor(member, toggle, '/api/autoplay', 429, 'bots_full');
  await checkSeats(false);
  await limits(admin, ...defaults, false);
  await clickFor(member, toggle, '/api/autoplay', 200);
  await checkSeats(true);
}

(async () => {
  const browser = await chromium.launch({
    headless: true, executablePath: process.env.CHROME_BIN,
    args: ['--host-resolver-rules=MAP superuoji.test 127.0.0.1, MAP *.superuoji.test 127.0.0.1', '--no-proxy-server'],
  });
  async function client(context) {
    const ctx = context || await browser.newContext({
      ignoreHTTPSErrors: true, viewport: { width: 1366, height: 768 },
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', e => errors.push(e.name));
    return page;
  }
  try {
    step = 'invite registration and non-admin denial';
    const admin = await client();
    const member = await client();
    await login(admin, 'owner', process.env.QA_OWNER);
    step = 'manage a solver job through the public gateway methods';
    const lab=await client(admin.context());
    await lab.goto('https://poker.'+domain+'/account');
    const statuses=await lab.evaluate(async()=>{
      async function call(path,method,payload) {
        return fetch('/api/jobs'+path,{method,headers:{'Content-Type':'application/json'},
          body:payload?JSON.stringify(payload):undefined});
      }
      const submitted=await call('','POST',{board:['As','Kd','2h'],oop:['AhAc','3c4c'],ip:['KsKh'],
        pot:100,stack:50,bets:[50],iterations:1301,root_only:true});
      if(submitted.status!==202)return [submitted.status];
      const path='/'+(await submitted.json()).id;
      const results=[submitted.status];
      try {
        for(const pause of [true,false])results.push((await call(path,'PATCH',{pause})).status);
      } finally {results.push((await call(path,'DELETE')).status);}
      return results;
    });
    assert.deepEqual(statuses,[202,200,200,200]);
    await lab.close();
    step = 'invite registration and non-admin denial';
    await admin.click('[data-action=codes]');
    await admin.click('[data-action=create]');
    const code = await admin.innerText('#codes code');
    await admin.click('dialog [data-action=close]');
    await member.goto(home + '/#register=' + code);
    await member.fill('#field-name', nickname);
    await member.fill('#field-username', username);
    await member.fill('#field-password', password);
    await member.click(formButton('register'));
    await member.waitForSelector('a.game.gd');
    await denyMember(member);

    step = 'create a room and an unclaimed invitation';
    await member.click('a.game.gd');
    await member.click('[data-entry=create]');
    await member.click('[data-do=create]');
    const room = await member.innerText('.invite strong');
    const invitation = await clickFor(member, '[data-do=copy]', '/_hub/invite', 200);
    assert.ok(invitation.url.startsWith(gd + '/invite#invite='));
    const invited = await client();
    await invited.goto(invitation.url);
    await invited.waitForSelector('form[data-action=guest]');

    step = 'inspect the room and revoke its outstanding link';
    await admin.click('a[href$="/admin"]');
    const row = admin.locator('#admin-body [data-room]').filter({ hasText: room });
    await row.waitFor();
    const live = await admin.evaluate(async()=> (await fetch('/_hub/admin?view=rooms')).json());
    assert.equal(live.rooms[0].code,room);
    assert.equal(live.users,undefined);assert.equal(live.audit,undefined);
    await row.click();
    const detail = await admin.innerText('dialog');
    for (const text of ['掼蛋', room, nickname, '房主', '在线']) assert.ok(detail.includes(text), text);
    await confirm(admin, 'revoke');
    await clickFor(invited, formButton('guest'), '/_hub/guest', 410, 'invite_expired');
    await invited.getByRole('heading', { name: '邀请已失效' }).waitFor();
    await invited.close();
    await row.waitFor();

    step = 'cap rooms and automated seats';
    await admin.click(section('limits'));
    const defaults = [Number(await admin.inputValue('#limits [name=rooms]')),
      Number(await admin.inputValue('#limits [name=bots]'))];
    await limits(admin, 1, 0, false);
    const other = await client(admin.context());
    await other.goto(gd);
    await other.click('[data-entry=create]');
    await clickFor(other, '[data-do=create]', '/api/create', 429, 'rooms_full');
    await clickFor(member, '[data-do=start]', '/api/start', 429, 'bots_full');
    await member.waitForSelector('[data-do=start]:enabled');

    step = 'pause openings while an existing room remains accessible';
    await limits(admin, ...defaults, true);
    await clickFor(other, '[data-do=create]', '/api/create', 503, 'maintenance');
    await member.reload();
    assert.equal(await member.innerText('.invite strong'), room);
    await admin.click(section('rooms'));
    await row.click();
    step = 'administratively close a room and notify the connected browser';
    await confirm(admin, 'close');
    await member.getByText('管理员已关闭房间').waitFor();
    assert.equal(await row.count(), 0);
    await clickFor(other, '[data-do=create]', '/api/create', 503, 'maintenance');
    await limits(admin, ...defaults, false);
    await other.close();

    step = 'force an active account offline';
    await memberAction(admin, 'logout');
    await member.bringToFront();
    await member.waitForSelector('#field-username', { timeout: 18000 });
    assert.equal(await member.evaluate(async () => (await (await fetch('/_hub/me')).json()).user), null);
    await login(member, username, password);
    step = 'disable an account and reject the valid password';
    await memberAction(admin, 'disable');
    await member.bringToFront();
    await member.waitForSelector('#field-username', { timeout: 18000 });
    await login(member, username, password, true);
    step = 'enable the account and restore play';
    await memberAction(admin, 'enable');
    await login(member, username, password);
    await denyMember(member);
    await member.click('a.game.gd');
    await member.click('[data-entry=create]');
    await clickFor(member, '[data-do=create]', '/api/create', 200);
    await delegationQuota(admin, member, defaults);
    await member.click('[data-do=settings]');
    await member.click('dialog [data-do=leave]');
    await member.click('dialog [data-do=quit]');
    await member.waitForSelector('[data-entry=create]');
    const afterLeave = await reloadAdmin(admin);
    assert.equal(afterLeave.usage.rooms, 0);
    assert.equal(afterLeave.usage.bots, 0);

    step = 'verify the action trail and reasons';
    await admin.click(section('audit'));
    await reloadAdmin(admin);
    const entries = admin.locator('.audit .line');
    for (const op of ['revoke','close','logout','disable','enable']) {
      const record = entries.filter({ hasText: '验收 ' + op });
      assert.equal(await record.count(), 1, op);
      assert.ok((await record.innerText()).includes(['revoke','close'].includes(op) ? room : username));
    }
    // Three room and maintenance changes, then four delegation limits.
    assert.equal(await entries.filter({ hasText: '更新服务设置' }).count(), 7);
    assert.equal(await entries.filter({ hasText: '暂停创建房间' }).count(), 1);
    assert.deepEqual(errors, []);
    console.log('PASS admin authorization, room roster, revoked invitation, forced close, quotas, delegation retries and release, maintenance, logout, account suspension, recovery and audit');
  } finally {
    await browser.close();
  }
})().catch(e => {
  // Do not log passwords, invitations or authentication headers.
  const at = (e.stack || '').split('\n').find(line => line.includes('admin.cjs:'));
  console.error('FAIL', step, e.name, at || '');
  process.exitCode = 1;
});
