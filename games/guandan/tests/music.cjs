'use strict';

// Local integration check. Supply GUANDANLAB_REPORT_MUSIC, GUANDANLAB_TABLE_MUSIC or both.
// The test observes playback in Chromium; no recording or media fixture is written.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {chromium} = require('playwright');
const binary = process.argv[2];
const music = process.env.GUANDANLAB_REPORT_MUSIC;
const table = process.env.GUANDANLAB_TABLE_MUSIC;
const button = '#live-bar [data-do=report-music]';
const panel = '#music-volume';
const slider = '#music-slider';
const mute = '#music-volume [data-do=music-mute]';
const four = [10, 7, 1, 9];
const three = [10, 7, null, 9];

function observePlayback() {
  const starts = window.musicStarts = [];
  document.addEventListener('click', e => {
    const event = starts.at(-1);
    if (event && e.target.closest('[data-do=music-mute][aria-pressed=false]'))
      event.muteAt = event.elapsed;
  }, true);
  const gains = new WeakMap();
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (destination, ...args) {
    if (destination instanceof GainNode) gains.set(this, destination);
    return connect.call(this, destination, ...args);
  };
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
    const voice = gains.get(this);
    const gain = voice?.gain;
    const clock = this.context;
    const initial = clock.currentTime;
    const event = {duration:buffer.duration, audible, ended:false, loop:this.loop, start:initial};
    // Sample gain and the Web Audio clock only. No PCM or recordings leave the page.
    const envelope = [];
    const timer = setInterval(() => {
      if (clock.state === 'running') envelope.push({at:clock.currentTime, gain:gain?.value});
    }, 16);
    starts.push(event);
    Object.defineProperties(event, {
      envelope: {value:envelope},
      state: {get: () => clock.state},
      elapsed: {get: () => clock.currentTime - initial},
      volume: {get: () => gain?.value},
      master: {get: () => gains.get(voice)?.gain.value},
    });
    this.addEventListener('ended', () => {
      clearInterval(timer);
      event.ended = true;
      event.end = clock.currentTime;
    }, {once:true});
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
    const event = musicStarts.at(-1);
    if (event) event.settlement = event.start + event.elapsed;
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
  assert.equal(events.length, count, 'unexpected playback restart');
  for (const [index,event] of events.entries()) {
    assert.ok(event.audible && event.duration > 0, 'decoded audio must contain non-silent samples');
    assert.equal(event.ended, !(playing && index === count - 1), 'playing sources');
  }
  return events.at(-1);
}

async function checkEntry(page) {
  await page.waitForFunction(() => musicStarts.at(-1).elapsed >= 1.4);
  const {mid,rise} = await page.evaluate(() => {
    const e = musicStarts.at(-1);
    const mid = e.envelope.find(s => s.at >= e.start + .55);
    const full = e.envelope.find(s => s.gain >= e.volume * .995);
    return {mid:mid?.gain / e.volume, rise:full?.at - e.start};
  });
  assert.ok(mid > .1 && mid < .9, 'volume rises gradually on entry');
  assert.ok(rise > .85 && rise < 1.4, 'expected a 1.2 s fade-in, observed '+rise+' s');
}

async function checkEnding(page, count) {
  await page.waitForFunction(() => musicStarts.at(-1).elapsed > 1.4);
  await settle(page);
  await expectStarts(page, count);
  const {length,mid,tail} = await page.evaluate(() => {
    const e = musicStarts.at(-1);
    const length = e.end - e.settlement;
    const before = e.envelope.findLast(s => s.at <= e.settlement);
    const mid = e.envelope.find(s => s.at >= e.settlement + length * .45);
    return {length, mid:mid?.gain / before?.gain, tail:e.envelope.at(-1)?.gain / before?.gain};
  });
  assert.ok(length > .8 && length < 1.8, 'unexpected settlement fade duration '+length+' s');
  assert.ok(mid > .04 && mid < .95 && tail < .12, 'settlement should fade through an intermediate gain to silence');
  return length;
}

async function capture(page, name) {
  if (!process.env.SHOTS) return;
  const {width,height} = page.viewportSize();
  if (!await page.isVisible(panel)) await page.mouse.click(width / 2, height / 4);
  await fs.mkdir(process.env.SHOTS, {recursive:true});
  await page.screenshot({path:path.join(process.env.SHOTS, name + '-' + width + '.png')});
}

async function openVolume(page) {
  assert.equal(await page.getAttribute(button, 'aria-label'), '音乐音量');
  assert.equal(await page.getAttribute(button, 'aria-expanded'), 'false');
  await page.click(button);
  await page.waitForSelector(panel);
  assert.equal(await page.getAttribute(button, 'aria-expanded'), 'true');
  assert.deepEqual(await page.locator(slider).evaluate(s => [s.type,s.min,s.max]), ['range','0','100']);
  assert.ok(await page.isVisible(mute));
}

async function closeVolume(page, outside = false) {
  if (outside) {
    const {width,height} = page.viewportSize();
    await page.mouse.click(width/2, height/2);
  } else await page.keyboard.press('Escape');
  await page.waitForSelector(panel, {state:'hidden'});
  assert.equal(await page.getAttribute(button, 'aria-expanded'), 'false');
}

async function checkPanel(page) {
  await openVolume(page);
  const aligned = await page.evaluate(({button,panel,slider,mute}) => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const [icon,menu,range,speaker,bounds] = [button,panel,slider,mute,'#game'].map(box);
    const inside = (a,b) => a.left >= b.left - 1 && a.right <= b.right + 1 &&
      a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
    const center = r => (r.top + r.bottom)/2;
    return inside(menu,bounds) && inside(range,menu) && inside(speaker,menu) &&
      menu.top >= icon.bottom - 1 && menu.left <= icon.right && menu.right >= icon.left &&
      Math.abs(center(range) - center(speaker)) <= 1 && range.left >= speaker.right;
  }, {button,panel,slider,mute});
  assert.ok(aligned, 'volume control alignment at ' + page.viewportSize().width);
  assert.equal(await page.inputValue(slider), '65');
  assert.equal(await page.getAttribute(mute, 'aria-pressed'), 'false');
  await capture(page, 'music-volume');
  await closeVolume(page, true);
}

async function muteAndResume(page, count) {
  await page.setViewportSize({width:844, height:390});
  await openVolume(page);
  const before = await page.evaluate(() => musicStarts.at(-1).master);
  assert.ok(before > 0);
  const rect = await page.locator(slider).boundingBox();
  await page.mouse.click(rect.x + rect.width * .32, rect.y + rect.height/2);
  const value = await page.inputValue(slider);
  assert.ok(+value > 15 && +value < 50);
  await page.waitForFunction(before => musicStarts.at(-1).master < before * .9, before);
  await page.evaluate(() => render());
  assert.ok(await page.isVisible(panel));
  assert.equal(await page.inputValue(slider), value);
  await page.click(mute);
  await page.waitForFunction(() => musicStarts.at(-1).state === 'suspended');
  assert.equal(await page.getAttribute(mute, 'aria-pressed'), 'true');
  assert.equal(await page.inputValue(slider), '0');
  const time = await page.evaluate(() => musicStarts.at(-1).elapsed);
  assert.ok(time - await page.evaluate(() => musicStarts.at(-1).muteAt) < .2, 'mute should suspend immediately');
  await page.evaluate(() => render());
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => musicStarts.at(-1).elapsed), time, 'a muted track does not advance');
  await page.click(mute);
  assert.equal(await page.getAttribute(mute, 'aria-pressed'), 'false');
  assert.equal(await page.inputValue(slider), value);
  await page.waitForFunction(t => musicStarts.at(-1).elapsed > t + .05, time);
  await page.press(slider,'Home');
  await page.waitForFunction(() => musicStarts.at(-1).state === 'suspended');
  assert.equal(await page.getAttribute(mute,'aria-pressed'), 'true');
  await page.click(mute);
  assert.equal(await page.inputValue(slider), value);
  await page.press(slider,'End');
  assert.equal(await page.inputValue(slider), '100');
  await page.waitForFunction(before => musicStarts.at(-1).master > before, before);
  await closeVolume(page);
  await expectStarts(page, count, true);
}

async function background(page, withReport) {
  const normal = await expectStarts(page, 1, true);
  assert.ok(normal.loop, 'the background must loop');
  await checkEntry(page);
  await muteAndResume(page, 1);
  await show(page, 1, three);
  await settle(page);
  await expectStarts(page, 1, true);
  await show(page, 2, three);
  await expectStarts(page, 1, true);
  const before = await page.evaluate(() => musicStarts[0].volume);
  assert.ok(before > 0);
  await show(page, 2, four);
  if (!withReport) {
    await expectStarts(page, 1, true);
    await settle(page);
    await expectStarts(page, 1, true);
    console.log('PASS background loop ('+normal.duration.toFixed(2)+' s) across ordinary settlements');
    return;
  }
  // Observe the real audio parameters rather than inferring a fade from network requests.
  await page.waitForFunction(before => {
    const [outgoing,incoming] = musicStarts;
    return incoming && !outgoing.ended && outgoing.volume > 0 &&
      outgoing.volume < before && incoming.volume > 0;
  }, before);
  await page.waitForFunction(() => musicStarts[0].ended);
  const report = await expectStarts(page, 2, true);
  assert.equal(report.loop, false);
  const {overlap,outgoing,incoming} = await page.evaluate(before => {
    const [a,b] = musicStarts;
    const overlap = a.end - b.start;
    const midpoint = b.start + overlap / 2;
    const middle = e => e.envelope.find(s => s.at >= midpoint)?.gain;
    return {overlap, outgoing:middle(a) / before, incoming:middle(b) / b.volume};
  }, before);
  assert.ok(overlap > 1.6 && overlap < 2.1, 'expected a 1.8 s overlap, observed '+overlap+' s');
  const power = outgoing ** 2 + incoming ** 2;
  assert.ok(outgoing > .45 && incoming > .45 && Math.abs(power - 1) < .15,
    'equal-power crossfade midpoint, observed power '+power);
  await show(page, 2, [8,6,null,5], [2]);
  await expectStarts(page, 2, true);
  // Skip the countdown before the outgoing voice has had time to fade.
  await settle(page);
  assert.ok(!await page.evaluate(() => musicStarts[1].ended));
  await show(page, 3, [null,null,null,null]);
  await page.waitForFunction(() => musicStarts[1].ended && musicStarts[2]?.elapsed > 1.9);
  const next = await expectStarts(page, 3, true);
  assert.ok(next.loop && next.duration === normal.duration, 'new deal returns to the normal loop');
  assert.ok(await page.evaluate(() => musicStarts[2].volume > 0), 'old fade must not silence the new deal');
  console.log('PASS background entry, equal-power crossfade ('+overlap.toFixed(2)+' s, power '+power.toFixed(2)+') and rapid new deal');
  return {normal:normal.duration, report:report.duration};
}

async function mountain(page, url, durations) {
  const errors = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(e.name));
  await page.addInitScript(observePlayback);
  await page.goto(url.href);
  await page.selectOption('#level','14');
  await page.click('[data-do=solo]');
  await page.waitForSelector('#rack [data-card]');
  assert.equal(await page.evaluate(() => {
    closeFeed();
    window.initialTable = room;
    return activeMountain(room);
  }), 1);
  const opening = await expectStarts(page, 1, true);
  assert.ok(opening.loop && opening.duration === durations.report, 'starting at A loops the endgame music immediately');
  await checkEntry(page);
  await show(page, 1, four);
  await expectStarts(page, 1, true);
  const fade = await checkEnding(page, 1);

  // Each viewer joins at a different point in the same kind of A deal.
  // Include both the team attempting A and the defending team.
  const phases = ['ritual','tribute','return','play'];
  for (const me of [0,1,2,3]) {
    const round = me + 2;
    for (const phase of phases.slice(me)) {
      await page.evaluate(({me,round,phase}) => {
        const team = me < 2 ? 0 : 1;
        room = {...initialTable, solo:false, me, round, phase, turn:(me+1)%4, level_team:team,
          levels:team ? [8,14] : [14,8], mountain:team ? [0,3] : [2,0]};
        if (phase === 'ritual') {
          room.intro = {wash:[], cut:[me], duration_ms:1450, remaining_ms:1450};
          room.hand = [];
          room.turn = null;
          delete room.reports;
        }
        render();
      }, {me,round,phase});
      const track = await expectStarts(page, round, true);
      assert.ok(track.loop && track.duration === durations.report, phase + ' for seat ' + me);
    }
    await page.evaluate(reports => {
      room = {...room, reports, counts:reports, hand:room.hand.slice(0,reports[room.me])};
      render();
    }, four);
    await expectStarts(page, round, true);
    await settle(page);
    await expectStarts(page, round);
  }
  await page.evaluate(() => {
    room = {...initialTable, round:6, level:8, level_team:1, levels:[14,8], mountain:[2,0]};
    render();
  });
  const paused = await expectStarts(page, 6, true);
  assert.ok(paused.loop && paused.duration === durations.normal, 'a suspended A attempt keeps normal music');
  assert.deepEqual(errors, []);
  console.log('PASS live A opening, all four seats, tribute, return, settlement fade ('+fade.toFixed(2)+' s) and paused A');
}

async function exercise(page, url, withReport, withTable) {
  const enabled = withReport || withTable;
  const errors = [], media = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', e => errors.push(e.name));
  page.on('response', res => {
    const name = new URL(res.url()).pathname;
    if (name.startsWith('/media/')) media.push([name, res.status(), res.headers()['content-type']]);
  });
  await page.addInitScript(observePlayback);
  await page.goto(url.href);
  await page.waitForSelector('[data-do=solo]');
  await expectStarts(page, 0);
  assert.equal(await page.isVisible(button), false, 'no live controls in the lobby');
  if (withTable) {
    await page.click('[data-entry=create]');
    await page.fill('#nickname', '青竹');
    await page.selectOption('#friend-seconds', '0');
    await page.click('[data-do=create]');
    await page.waitForSelector('.waiting');
    await page.click('.waiting .seat-map');
    assert.ok(await page.evaluate(() => room.phase === 'lobby' && room.table_music));
    await expectStarts(page, 0);
    await page.click('[data-do=start]');
  } else await page.click('[data-do=solo]');
  await page.waitForSelector('#rack [data-card]');
  await page.click('[data-do=settings]');
  await page.waitForSelector('dialog[open]');
  assert.ok(!await page.isVisible('dialog[open] [data-do=report-music]'));
  await page.keyboard.press('Escape');
  assert.equal(await page.isVisible(button), enabled);
  assert.equal(await page.isVisible(panel), false);
  await page.evaluate(() => {
    // Retain the real deal and client. Isolate rendering from incoming state
    // while stepping through the boundary conditions in a fixed order.
    closeFeed();
    window.initialTable = room;
  });
  assert.equal(await page.evaluate(() => !!room.report_music), withReport);
  assert.equal(await page.evaluate(() => !!room.table_music), withTable);
  if (!enabled) {
    await show(page, 1, four);
    await expectStarts(page, 0);
    assert.deepEqual(media, []);
    assert.deepEqual(errors, []);
    return;
  }
  assert.equal(await page.getAttribute(button, 'aria-expanded'), 'false');
  if (withTable) {
    const durations = await background(page,withReport);
    assert.ok(media.some(([name]) => name === '/media/table.mp3'));
    assert.equal(media.some(([name]) => name === '/media/report.mp3'), withReport);
    assert.ok(media.every(([,code,type]) => code === 200 && type === 'audio/mpeg'));
    assert.deepEqual(errors, []);
    return durations;
  }
  for (const [width,height] of [[844,390],[1366,768]]) {
    await page.setViewportSize({width,height});
    const fits = await page.locator(button).evaluate(button => {
      const icon = button.getBoundingClientRect();
      return icon.left >= 0 && icon.right <= innerWidth && icon.top >= 0 &&
        [...button.parentElement.children].every(el => {
          const other = el.getBoundingClientRect();
          return el === button || !other.width || other.right <= icon.left || other.left >= icon.right;
        });
    });
    assert.ok(fits, 'mute control fits with the live table controls at ' + width);
    await capture(page, 'report-music');
    await checkPanel(page);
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
  const {duration,loop} = await expectStarts(page, 1, true);
  assert.equal(loop, false);
  await checkEntry(page);
  assert.ok(media.length && media.every(([name,code,type]) => name === '/media/report.mp3' && code === 200 && type === 'audio/mpeg'));
  await page.evaluate(() => { for (let i=0; i<4; i++) render(); });
  await show(page, 3, [9,5,1,8]);
  await expectStarts(page, 1, true);
  await show(page, 3, [9,5,null,8], [2]);
  await expectStarts(page, 1, true);
  const fade = await checkEnding(page, 1);

  await show(page, 4, three);
  await show(page, 4, four);
  await expectStarts(page, 2, true);
  await muteAndResume(page, 2);
  await settle(page);
  await expectStarts(page, 2);
  await show(page, 5, three);
  await openVolume(page);
  await page.click(mute);
  await show(page, 5, four);
  assert.equal(await page.getAttribute(mute, 'aria-pressed'), 'true');
  await capture(page, 'report-muted');
  await expectStarts(page, 2);
  await page.click(mute);
  await closeVolume(page);
  await expectStarts(page, 3, true);
  await settle(page);
  await expectStarts(page, 3);
  assert.deepEqual(errors, []);
  console.log('PASS local audio ('+duration.toFixed(2)+' s), report threshold, finish, replay, redraw, settlement fade ('+fade.toFixed(2)+' s), next deal and mute');
}

(async () => {
  assert.ok(binary && (music || table), 'Provide a game binary and a local track');
  const {withServer} = await import('./server.mjs');
  const browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_BIN});
  try {
    const scenarios = [[]];
    if (music) scenarios.push([music]);
    if (table) scenarios.push([undefined,table]);
    if (music && table) scenarios.push([music,table]);
    for (const [reportFile,tableFile] of scenarios) {
      const env = {GUANDANLAB_REPORT_MUSIC:reportFile, GUANDANLAB_TABLE_MUSIC:tableFile};
      await withServer(binary, env, async url => {
        const options = {viewport:{width:1366,height:768}, reducedMotion:'reduce'};
        const page = await browser.newPage(options);
        let durations;
        try { durations = await exercise(page, url, !!reportFile, !!tableFile); } finally { await page.close(); }
        if (reportFile && tableFile) {
          const ace = await browser.newPage(options);
          try { await mountain(ace, url, durations); } finally { await ace.close(); }
        }
      });
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
