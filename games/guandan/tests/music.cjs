'use strict';

// Optional local integration check. Supply an MP3 via GUANDANLAB_REPORT_MUSIC.
// The test observes playback in Chromium; no recording or media fixture is written.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {chromium} = require('playwright');
const binary = process.argv[2];
const music = process.env.GUANDANLAB_REPORT_MUSIC;
const mute = '#live-bar [data-do=report-music]';
const four = [10, 7, 1, 9];
const three = [10, 7, null, 9];

function observePlayback() {
  const starts = window.musicStarts = [];
  const original = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (...args) {
    const result = original.apply(this, args);
    const buffer = this.buffer;
    // Ignore an empty buffer used to unlock the audio device on a touch gesture.
    if (!buffer || buffer.length <= 1) return result;
    let audible = false;
    for (let channel = 0; channel < buffer.numberOfChannels && !audible; channel++) {
      audible = buffer.getChannelData(channel).some(sample => Math.abs(sample) > .001);
    }
    const event = {duration:buffer.duration, audible, ended:false};
    starts.push(event);
    const clock = this.context;
    const initial = clock.currentTime;
    Object.defineProperties(event, {
      state: {get: () => clock.state},
      elapsed: {get: () => clock.currentTime - initial},
    });
    this.addEventListener('ended', () => { event.ended = true; }, {once:true});
    return result;
  };
}

async function show(page, round, reports, finish = []) {
  await page.evaluate(({round,reports,finish}) => {
    const old = room;
    tab = 'table';
    replay = null;
    room = {...initialTable, seq:old.seq + 1, round, reports, finish};
    room.hand = room.hand.slice(0, reports[room.me] ?? 11);
    room.counts = reports;
    render();
  }, {round,reports,finish});
}

async function settle(page) {
  await page.evaluate(() => {
    const end_hands = [[0], [], [2,3], []];
    const end_groups = end_hands.map(hand => hand.map(card =>
      ({kind:'single', cards:[card], high:rank(card), wild_as:[]})));
    room = {...room, phase:'round_end', finish:[1,3], winner:1, end_hands, end_groups, review:[]};
    render();
  });
  await page.waitForSelector('.round-showdown');
}

async function expectStarts(page, count, playing = false) {
  if (playing) {
    await page.waitForFunction(n => musicStarts[n-1]?.state === 'running' && musicStarts[n-1].elapsed > .05, count);
  } else if (count) {
    await page.waitForFunction(n => musicStarts[n-1]?.ended, count);
  }
  // Let async fetch/decode and at least several audio render quanta complete.
  await page.waitForTimeout(250);
  const events = await page.evaluate(() => musicStarts.map(event => ({...event})));
  assert.equal(events.length, count, 'one source per eligible deal');
  for (const [index,event] of events.entries()) {
    assert.ok(event.audible && event.duration > 0, 'decoded audio must contain non-silent samples');
    assert.equal(event.ended, !(playing && index === count - 1), 'playing sources');
  }
  return events.at(-1)?.duration;
}

async function capture(page, name) {
  if (!process.env.SHOTS) return;
  const {width,height} = page.viewportSize();
  await page.mouse.click(width / 2, height / 4);
  await fs.mkdir(process.env.SHOTS, {recursive:true});
  await page.screenshot({path:path.join(process.env.SHOTS, name + '-' + width + '.png')});
}

async function exercise(page, url, enabled) {
  const errors = [], media = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(e.name));
  page.on('response', res => {
    if (new URL(res.url()).pathname === '/media/report.mp3')
      media.push([res.status(), res.headers()['content-type']]);
  });
  await page.addInitScript(observePlayback);
  await page.goto(url.href);
  await page.click('[data-do=solo]');
  await page.waitForSelector('#rack [data-card]');
  await page.click('[data-do=settings]');
  await page.waitForSelector('dialog[open]');
  assert.ok(!await page.isVisible('dialog[open] [data-do=report-music]'));
  await page.keyboard.press('Escape');
  assert.equal(await page.isVisible(mute), enabled);
  await page.evaluate(() => {
    // Retain the real deal and client. Isolate rendering from incoming state
    // while stepping through the boundary conditions in a fixed order.
    closeFeed();
    window.initialTable = room;
  });
  assert.equal(await page.evaluate(() => !!room.report_music), enabled);
  if (!enabled) {
    await show(page, 1, four);
    await expectStarts(page, 0);
    assert.deepEqual(media, []);
    assert.deepEqual(errors, []);
    return;
  }
  assert.equal(await page.getAttribute(mute, 'aria-pressed'), 'false');
  for (const [width,height] of [[844,390],[1366,768]]) {
    await page.setViewportSize({width,height});
    const fits = await page.locator(mute).evaluate(button => {
      const icon = button.getBoundingClientRect();
      return icon.left >= 0 && icon.right <= innerWidth && icon.top >= 0 &&
        [...button.parentElement.children].every(el => {
          const other = el.getBoundingClientRect();
          return el === button || !other.width || other.right <= icon.left || other.left >= icon.right;
        });
    });
    assert.ok(fits, 'mute control fits with the live table controls at ' + width);
    await capture(page, 'report-music');
  }

  await show(page, 1, three);
  await expectStarts(page, 0);
  await show(page, 1, [10,7,11,9]);
  await expectStarts(page, 0);
  await show(page, 1, four, [2]);
  await expectStarts(page, 0);

  await page.evaluate(reports => {
    room = {...initialTable, round:2, reports};
    const end_hands = [0,1,2,3].map(seat => Array.from({length:27}, (_,i) => seat*27+i));
    openReplay({...room, phase:'round_end', end_hands, end_groups:null, events:[], review:[]});
  }, four);
  await page.waitForSelector('.four-hands');
  await expectStarts(page, 0);

  await show(page, 3, three);
  await show(page, 3, four);
  const duration = await expectStarts(page, 1, true);
  assert.ok(media.length && media.every(([code,type]) => code === 200 && type === 'audio/mpeg'));
  await page.evaluate(() => { for (let i=0; i<4; i++) render(); });
  await show(page, 3, [9,5,1,8]);
  await expectStarts(page, 1, true);
  await show(page, 3, [9,5,null,8], [2]);
  await expectStarts(page, 1, true);
  await settle(page);
  await expectStarts(page, 1);

  await show(page, 4, three);
  await show(page, 4, four);
  await expectStarts(page, 2, true);
  await page.setViewportSize({width:844, height:390});
  await page.click(mute);
  await page.waitForFunction(() => musicStarts[1].state === 'suspended');
  assert.equal(await page.getAttribute(mute, 'aria-pressed'), 'true');
  await capture(page, 'report-muted');
  const time = await page.evaluate(() => musicStarts[1].elapsed);
  await show(page, 4, [9,5,1,8]);
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => musicStarts[1].elapsed), time, 'a muted track does not advance');
  await page.click(mute);
  assert.equal(await page.getAttribute(mute, 'aria-pressed'), 'false');
  await page.waitForFunction(t => musicStarts[1].elapsed > t + .05, time);
  await expectStarts(page, 2, true);
  await settle(page);
  await expectStarts(page, 2);
  await show(page, 5, three);
  await page.click(mute);
  await show(page, 5, four);
  assert.equal(await page.getAttribute(mute, 'aria-pressed'), 'true');
  await expectStarts(page, 2);
  await page.click(mute);
  await expectStarts(page, 3, true);
  await settle(page);
  await expectStarts(page, 3);
  assert.deepEqual(errors, []);
  console.log('PASS local audio ('+duration.toFixed(2)+' s), report threshold, finish, replay, redraw, settlement, next deal and mute');
}

(async () => {
  assert.ok(binary && music, 'Provide a game binary and set GUANDANLAB_REPORT_MUSIC');
  const {withServer} = await import('./server.mjs');
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_BIN});
  try {
    for (const enabled of [false,true]) {
      await withServer(binary, {GUANDANLAB_REPORT_MUSIC:enabled ? music : undefined}, async url => {
        const page = await browser.newPage({viewport:{width:1366,height:768}, reducedMotion:'reduce'});
        try { await exercise(page, url, enabled); } finally { await page.close(); }
      });
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
