// Test the local training room, saved hands and both sides of a match.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {readFile} = require('node:fs/promises');
const {chromium} = require('playwright');

(async () => {
  const exe = process.env.POKERLAB_BIN || ('target/release/pokerlab' + (process.platform === 'win32' ? '.exe' : ''));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('POKERLAB_')));
  const server = spawn(exe, ['--bind', '127.0.0.1:0'], {windowsHide:true, env});
  let browser;
  try {
    const [line] = await once(server.stdout, 'data');
    const url = String(line).trim().split(/\s+/)[1];
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    browser = await chromium.launch({executablePath:process.env.CHROME_BIN || undefined,
      headless:true, args:['--disable-background-networking']});
    const errors = [];
    const mobile = {width:390, height:844};
    const desktop = {width:1360, height:850};
    async function setup(viewport) {
      const page = await browser.newPage({viewport});
      page.setDefaultTimeout(8000);
      page.on('pageerror', e => errors.push(String(e)));
      await page.goto(url);
      return page;
    }
    async function fits(page) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
    const lobby = await setup(desktop);
    assert.equal(await lobby.inputValue('#bot-kind'), '');
    assert.equal(await lobby.isVisible('#hybrid-note'), false);
    await lobby.selectOption('#capacity', '9');
    await lobby.selectOption('#bots', '6');
    await lobby.selectOption('#bot-kind', 'hybrid');
    await lobby.waitForSelector('#hybrid-note');
    assert.match(await lobby.innerText('#hybrid-note'), /7–9 人.*稳健型.*翻牌后.*策略库.*2–6 人/);
    const avatar = '[title="大桌混合 AI"]';
    assert.ok(await lobby.isHidden('#stage'));
    const created = lobby.waitForRequest(url + '/api/create');
    await lobby.click('#enter');
    assert.equal((await created).postDataJSON().bot_kind, 'hybrid');
    await lobby.waitForSelector('.roster-item:nth-child(7)');
    assert.equal(await lobby.locator('#seats ' + avatar).count(), 6);
    await lobby.click('[data-ui=add_bot]');
    const add = '#confirm-action [name=kind]';
    assert.equal(await lobby.inputValue(add), 'steady');
    assert.equal(await lobby.isVisible('#add-hybrid-note'), false);
    await lobby.selectOption(add, 'hybrid');
    await lobby.waitForSelector('#add-hybrid-note');
    const command = lobby.waitForRequest(url + '/api/command');
    await lobby.click('#confirm-action button');
    assert.equal((await command).postDataJSON().kind, 'hybrid');
    await lobby.waitForSelector('.roster-item:nth-child(8)');
    await lobby.setViewportSize(mobile);
    await lobby.reload();
    await lobby.waitForSelector('.roster-item:nth-child(8)');
    assert.equal(await lobby.locator('.roster-item').filter({hasText:'大桌混合 AI'}).count(), 7);
    await fits(lobby);
    await lobby.click('[data-cmd=start]');
    await lobby.waitForSelector('[data-ui=log]');
    await lobby.click('[data-ui=log]');
    await lobby.waitForSelector('.events li');
    await lobby.click('#dismiss');
    assert.equal(await lobby.locator('#seats ' + avatar).count(), 7);
    await lobby.close();

    // Heads-up guarantees the human can immediately fold and export a hand.
    const table = await setup(mobile);
    await table.selectOption('#capacity', '2');
    await table.selectOption('#bot-kind', 'hybrid');
    await fits(table);
    await table.click('#enter');
    await table.click('[data-cmd=start]');
    await table.click('[data-cmd=fold]');
    const hand = table.waitForEvent('download');
    await table.click('[data-ui=export]');
    const file = await (await hand).path();
    const doc = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(doc.hand.seats[1].kind, 'hybrid');
    const review = await setup(desktop);
    await review.click('#load-history');
    await review.setInputFiles('#history-file', file);
    await review.waitForSelector('.replay-seats ' + avatar);
    await table.close();

    await review.goto(url + '/tools');
    await review.click('[data-key=match]');
    const kind = '#match [name=kind]', baseline = '#match [name=baseline]';
    assert.equal(await review.inputValue(kind), 'tight');
    assert.equal(await review.inputValue(baseline), 'steady');
    assert.equal(await review.isVisible('#match-note'), false);
    await review.fill('#match [name=rounds]', '3');
    await review.selectOption(kind, 'hybrid');
    assert.match(await review.innerText('#match-note'), /6 人桌.*全程用策略库/);
    await review.fill('#match [name=players]', '7');
    assert.match(await review.innerText('#match-note'), /7 人桌.*翻牌前用稳健型/);
    await review.click('#go');
    await review.waitForSelector('#export');
    assert.match(await review.innerText('#report'), /大桌混合 对阵 稳健.*7 人桌/);
    await review.setViewportSize(mobile);
    await review.selectOption(kind, 'book');
    await review.selectOption(baseline, 'hybrid');
    await review.fill('#match [name=players]', '9');
    await review.click('#go');
    await review.waitForSelector('#export');
    assert.match(await review.innerText('#match-note'), /9 人桌.*翻牌后用策略库/);
    assert.match(await review.innerText('#report'), /策略库 对阵 大桌混合.*9 人桌/);
    const match = review.waitForEvent('download');
    await review.click('#export');
    const data = JSON.parse(await readFile(await (await match).path(), 'utf8'));
    assert.equal(data.input.baseline, 'hybrid');
    assert.equal(data.result.hands, 27);
    await fits(review);
    assert.deepEqual(errors, []);
    console.log('Hybrid UI passed: setup, add, reconnect, deal, replay, match and exports.');
  } finally {
    if (browser) await browser.close();
    server.kill();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
