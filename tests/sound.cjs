// Exercise the shipped sound engine against Chromium's real audio graph, even
// when CI has neither Mandarin voices nor a physical speaker.
'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_BIN || undefined,
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('http://sound.test/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<button>Start</button>',
      })
    );
    await page.goto('http://sound.test/');
    await page.evaluate(() => {
      // Expose one opt-in online voice. It must receive no text by default.
      window.calls = [];
      window.started = [];
      const fake = new EventTarget();
      fake.getVoices = () => [{ lang: 'zh-CN', name: 'Remote', localService: false }];
      fake.speak = (u) => {
        calls.push(u.text);
        u.onstart();
        u.onend();
      };
      fake.cancel = () => {};
      Object.defineProperty(window, 'speechSynthesis', { value: fake });
      Object.defineProperty(window, 'SpeechSynthesisUtterance', {
        value: class {
          constructor(text) {
            this.text = text;
          }
        },
      });
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        let peak = 0;
        const samples = this.buffer.getChannelData(0);
        for (const n of samples) peak = Math.max(peak, Math.abs(n));
        started.push({
          peak,
          duration: this.buffer.duration,
          first: samples[0],
          last: samples.at(-1),
          state: this.context.state,
        });
        return start.apply(this, args);
      };
    });
    await page.addScriptTag({ path: path.resolve(__dirname, '../web/sound.js') });
    await page.click('button');
    const result = await page.evaluate(() => {
      const sound = gdSound;
      const readiness = sound.status();
      const initial = {
        phase: 'play',
        code: 'G',
        me: 0,
        turn: 2,
        seq: 1,
        events: [],
        pace: 850,
        round: 1,
        level: 8,
        counts: [27, 27, 27, 27],
        names: ['never', 'read', 'players', 'names'],
      };
      let state = initial;
      function delta(doIt) {
        const n = started.length;
        doIt();
        return started.length - n;
      }
      function send(event, attr = {}) {
        const next = {
          ...state,
          seq: state.seq + 1,
          events: event ? [...state.events, event] : state.events,
          ...attr,
        };
        const count = delta(() => sound.update(state, next));
        state = next;
        return count;
      }
      function action(kind, high = 3, num = 5) {
        return { seat: 2, action: 'play', play: { kind, high, cards: Array(num).fill(1) } };
      }
      const first = delta(() => sound.update(null, initial));
      const repeated = delta(() => sound.update(initial, initial));
      const preview = delta(() => sound.preview());
      const actions = [
        ...Array.from({ length: 16 }, (_, i) => action('single', i + 2, 1)),
        action('pair', 16, 2),
        action('triple'),
        action('full'),
        action('straight'),
        action('tube'),
        action('plate'),
        action('flush'),
        action('kings'),
        action('bomb', 15, 10),
        ...['pass', 'wind', 'resist', 'tribute', 'return'].map((action) => ({ seat: 2, action })),
      ];
      const counts = actions.map((a) => send(a));
      const fast = send(action('bomb', 14), { pace: 440 });
      const fastClip = started.at(-1);
      const reduced = send(action('pair'), { pace: 150 });
      const reducedTime = delta(() => [7, 5, 5, 4, 4, 3, 3, 2, 2, 1, 1, 0].forEach((s) => sound.tick(s)));
      const metadata = send(null, { pace: 1300 });
      const callsBefore = calls.slice();
      sound.set({ online: true });
      send(action('pair', 15, 2));
      send(action('single', 16, 1));
      send(action('bomb', 3, 5));
      send(action('flush', 11));
      send(action('tube', 13));
      send(action('single', 17, 1), { counts: [27, 27, 1, 27] });
      send({ seat: 2, action: 'pass' });
      const web = calls.slice();
      speechSynthesis.speak = (u) => u.onerror();
      const failure = send(action('single'));
      const fallback = sound.status().note;
      sound.set({ voice: false });
      const quiet = send(action('straight'));
      sound.set({ effects: false, voice: true, online: false });
      const voiceOnly = send(action('pair'));
      const paused = send(action('single'), { paused: true });
      sound.set({ volume: 0 });
      const muted = delta(() => sound.preview());
      sound.set({ effects: true, voice: true, volume: 0.2 });
      const effects = delta(() =>
        ['deal', 'arrange', 'lock', 'select', 'turn', 'alert', 'won', 'lost'].forEach((n) =>
          sound.play(n)
        )
      );
      sound.stop();
      return {
        readiness,
        first,
        repeated,
        preview,
        counts,
        fast,
        fastClip,
        reduced,
        reducedTime,
        metadata,
        failure,
        fallback,
        callsBefore,
        web,
        quiet,
        voiceOnly,
        paused,
        muted,
        effects,
        started,
      };
    });
    assert.ok(
      result.readiness.voiceReady && result.readiness.effectsReady && result.readiness.onlineAvailable
    );
    assert.equal(result.first, 0);
    assert.equal(result.repeated, 0);
    assert.equal(result.preview, 2);
    assert.ok(result.counts.every((n) => n === 2));
    assert.equal(result.fast, 2);
    assert.ok(result.fastClip.duration < 0.44);
    assert.equal(result.reduced, 1);
    assert.equal(result.reducedTime, 5);
    assert.equal(result.metadata, 0);
    assert.deepEqual(result.callsBefore, []);
    assert.deepEqual(result.web, [
      '对八',
      '小王',
      '五张三炸',
      '同花顺到勾',
      '三连对到凯',
      '大王剩一张',
      '过',
    ]);
    assert.equal(result.failure, 2);
    assert.match(result.fallback, /内置/);
    assert.equal(result.quiet, 1);
    assert.equal(result.voiceOnly, 1);
    assert.equal(result.paused, 0);
    assert.equal(result.muted, 0);
    assert.equal(result.effects, 8);
    for (const clip of result.started) {
      assert.ok(
        clip.peak > 0.1 && clip.peak < 1 && Math.abs(clip.first) < 0.005 && Math.abs(clip.last) < 0.005,
        JSON.stringify(clip)
      );
      assert.ok(clip.duration > 0.03 && clip.duration < 1);
    }
    assert.ok(result.started.some((t) => t.state === 'running'));
    await page.reload();
    await page.addScriptTag({ path: path.resolve(__dirname, '../web/sound.js') });
    assert.deepEqual(await page.evaluate(() => gdSound.settings()), {
      effects: true,
      voice: true,
      volume: 0.2,
      online: false,
    });
    assert.deepEqual(errors, []);
    console.log('PASS offline Mandarin, card effects, timer, privacy, mute and settings');
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
