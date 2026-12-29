// GuanDanLab · local card effects and Mandarin callouts
'use strict';
(() => {
  // A small source-filter synthesizer for this game's fixed callouts. The tables
  // are articulatory targets in Hz, not recordings or a third-party voice.
  const hz = 24000;
  const tau = 2 * Math.PI;
  const vowel = {
    a: [775, 1260, 2560, 3490],
    e: [550, 1210, 2380, 3480],
    o: [550, 895, 2420, 3300],
    u: [326, 809, 2250, 3350],
    i: [296, 2270, 3060, 3630],
    y: [300, 1810, 2400, 3560],
    E: [555, 1950, 2640, 3460],
    I: [400, 1970, 2800, 3500],
    R: [455, 1450, 1800, 3150],
    S: [405, 1670, 2540, 3570],
    n: [255, 1600, 2570, 3570],
    g: [268, 1200, 2220, 3350],
    l: [370, 1430, 2940, 3460],
  };
  // Initial, duration (ms), aperiodic noise resonance, bandwidth and amplitude.
  const onset = {
    b: [11, 860, 480, 0.27],
    d: [14, 3490, 960, 0.28],
    g: [17, 1950, 570, 0.27],
    k: [68, 2260, 790, 0.39],
    t: [54, 3690, 1050, 0.45],
    x: [75, 3860, 1460, 0.49],
    s: [90, 5810, 1840, 0.58],
    sh: [86, 2900, 1160, 0.63],
    zh: [67, 2290, 1210, 0.72],
    z: [42, 5430, 1470, 0.5],
    j: [51, 3660, 1290, 0.57],
    q: [91, 3960, 1680, 0.56],
    f: [74, 3230, 2470, 0.24],
    h: [57, 1450, 2220, 0.24],
  };
  // Each symbol is encoded as an initial, a trajectory through the vowel
  // space and a Mandarin tone. n and g are the front and back nasal codas.
  const phonemes = {
    一: 'i1',
    二: 'eR4',
    三: 'san1',
    四: 'sS4',
    五: 'u3',
    六: 'liou4',
    七: 'qi1',
    八: 'ba1',
    九: 'jiou3',
    十: 'shR2',
    勾: 'gou1',
    圈: 'qyEn1',
    凯: 'kaI3',
    尖: 'jiEn1',
    小: 'xiau3',
    大: 'da4',
    王: 'uag2',
    对: 'duEI4',
    个: 'ge5',
    带: 'daI4',
    顺: 'shuen4',
    子: 'zS5',
    连: 'liEn2',
    钢: 'gag1',
    板: 'ban3',
    炸: 'zha4',
    同: 'tog2',
    花: 'hua1',
    张: 'zhag1',
    过: 'guo4',
    接: 'jiE1',
    风: 'feg1',
    进: 'jin4',
    贡: 'gog4',
    还: 'huan2',
    抗: 'kag4',
    剩: 'sheg4',
    两: 'liag3',
    到: 'dao4',
    弹: 'dan4',
  };
  const contours = {
    1: [1.14, 1.22, 1.17],
    2: [0.92, 0.89, 1.37],
    3: [0.96, 0.72, 0.96],
    4: [1.33, 1.11, 0.7],
    5: [0.91, 0.85, 0.81],
  };
  function blend(a, b, t) {
    t = Math.min(1, Math.max(0, t));
    return a + (b - a) * t * t * (3 - 2 * t);
  }
  function normalize(out, peak) {
    let max = 0;
    for (const v of out) max = Math.max(max, Math.abs(v));
    if (max) for (let i = 0; i < out.length; i++) out[i] *= peak / max;
    return out;
  }
  function resonator(width) {
    const r = Math.exp((-Math.PI * width) / hz);
    let a = 0,
      b = 0;
    return (f, x) => {
      const w = (tau * f) / hz;
      const y = x + 2 * r * Math.cos(w) * a - r * r * b;
      b = a;
      a = y;
      return y * Math.sin(w);
    };
  }
  // Vowel targets have different dwell times in monophthongs, glides
  // and nasal endings. Hold the middle vowel before closing the coda.
  function trajectory(length, t) {
    if (length === 1) return 0;
    if (length === 2) return (t - 0.18) / 0.61;
    if (length === 3) return t < 0.29 ? t / 0.29 : 1 + Math.max(0, t - 0.37) / 0.41;
    if (t < 0.19) return t / 0.19;
    if (t < 0.57) return 1 + (t - 0.19) / 0.38;
    return 2 + (t - 0.57) / 0.34;
  }
  function syllable(word, ms, pitch, random) {
    const entry = phonemes[word];
    const contour = contours[entry.at(-1)];
    const lead = /^(zh|sh|[bdgktxszjqfh])/.exec(entry)?.[0] || '';
    const path = entry.slice(lead.length, -1);
    const [attack = 0, freq, bandwidth, power] = onset[lead] || [];
    const duration = Math.round((ms * hz) / 1000);
    const data = new Float32Array(duration);
    const boundary = Math.round((attack * Math.min(1, ms / 200) * hz) / 1000);
    if (lead) {
      const noise = resonator(bandwidth);
      const decay = /^(b|d|g)$/.test(lead) ? 2.3 : /^(zh|j|z)$/.test(lead) ? 1.2 : 0;
      for (let i = 0; i < boundary; i++) {
        const t = i / boundary;
        const hit = decay ? Math.exp(-decay * t) : Math.sin(Math.PI * t) ** 0.68;
        data[i] = noise(freq, random()) * hit * Math.min(1, i / 10, (boundary - 1 - i) / 24);
      }
      normalize(data, power * 0.88);
    }
    const filters = [102, 160, 211, 240].map(resonator);
    const gains = [1, 0.64, 0.3, 0.19];
    const sustain = duration - boundary;
    const onsetTime = path[0] === 'l' ? 0.075 : lead ? 0.09 : 0.14;
    const anchor = [340, { b: 900, g: 1620, d: 1720, t: 1720, s: 1720, z: 1720 }[lead]];
    let phase = 0.94,
      last = 0,
      breath = 0;
    let jitter = 0,
      shimmer = 1;
    for (let i = 0; i < sustain; i++) {
      const t = i / sustain;
      const f0 =
        pitch *
        (t < 0.4
          ? blend(contour[0], contour[1], t * 2.5)
          : blend(contour[1], contour[2], (t - 0.4) / 0.6));
      phase += (f0 * (1 + jitter)) / hz;
      breath = breath * 0.31 + random() * 0.69;
      let pulse =
        breath * (0.017 + 0.024 * t * t + (lead === 'h' ? 0.17 : 0.035) * (1 - Math.min(1, t * 5)));
      if (phase >= 1) {
        phase--;
        jitter = 0.012 * random();
        shimmer = 1 + 0.09 * random();
      }
      // Smoothed glottal closure has less high-frequency buzz than a pulse.
      const closure = (phase * hz) / f0;
      if (closure < 5) pulse += 0.38 * shimmer * (1 - Math.cos((tau * closure) / 5));
      const p = trajectory(path.length, t);
      const k = Math.max(0, Math.min(path.length - 1, Math.floor(p)));
      const a = path[k],
        b = path[Math.min(k + 1, path.length - 1)];
      const u = p - k;
      const damping = blend('gnl'.includes(a) ? 0.22 : 1, 'gnl'.includes(b) ? 0.22 : 1, u);
      let sample = 0;
      for (let j = 0; j < 4; j++) {
        let f = blend(vowel[a][j], vowel[b][j], u);
        if (lead && anchor[j] && t < 0.15) f = blend(anchor[j], f, t / 0.15);
        sample += filters[j](f, pulse) * gains[j] * (j === 0 ? 1 : damping);
      }
      const envelope =
        blend(0, 1, t / onsetTime) *
        blend(1, 0, (t - 0.68) / 0.32) *
        (0.67 + 0.33 * Math.sin(t * Math.PI));
      last = 0.27 * last + 0.73 * sample;
      data[i + boundary] = last * envelope * (0.52 + 0.48 * damping);
    }
    normalize(data.subarray(boundary), 0.86);
    return data;
  }
  function speech(text, fast = false) {
    const parts = [...text].map((word, i) => {
      const last = i === text.length - 1;
      const unit = [0, 293, 221, 192, 166, 141][text.length] || 141;
      const ms =
        (fast ? Math.min(unit, 365 / text.length) : unit) +
        (last ? 42 : 0) -
        (phonemes[word].endsWith('5') ? 23 : 0);
      return syllable(word, ms, 150 - i * 5, () => 2 * Math.random() - 1);
    });
    const gap = Math.round(hz * 0.004);
    const result = new Float32Array(parts.reduce((len, p) => len + p.length + gap, 0));
    let at = 0;
    for (const data of parts) {
      result.set(data, at);
      at += data.length + gap;
    }
    return result;
  }

  // Each sound layers a short burst of filtered friction, flexible card
  // vibration and/or a damped impact on the felt. All samples end at zero.
  const durations = {
    deal: 0.65,
    arrange: 0.32,
    lock: 0.12,
    select: 0.072,
    clear: 0.09,
    pass: 0.13,
    drop: 0.19,
    bomb: 0.38,
    turn: 0.32,
    tick: 0.086,
    urgent: 0.13,
    alert: 0.19,
    won: 0.54,
    lost: 0.44,
  };
  function effect(name) {
    const data = new Float32Array(Math.ceil(hz * durations[name]));
    function layer(delay, duration, sample) {
      const start = Math.floor(delay * hz);
      const count = Math.min(data.length - start, Math.floor(duration * hz));
      for (let i = 0; i < count; i++) data[start + i] += sample(i / hz, i / (count - 1));
    }
    function brush(delay, duration, freq, drift, gain) {
      const filter = resonator(freq * 0.61);
      layer(delay, duration, (t, u) => {
        const noise = filter(freq + u * drift, Math.random() * 2 - 1);
        const pressure = 1 + 0.17 * Math.sin(137 * t) + 0.13 * Math.sin(379 * t);
        return gain * Math.sin(Math.PI * u) ** 1.5 * pressure * noise;
      });
    }
    function tap(delay, duration, freq, gain, bend = 0) {
      layer(delay, duration, (t, u) => {
        const phase = tau * t * (freq + (1 - u) * bend);
        const x = Math.sin(phase) + 0.34 * Math.sin(phase * 1.62) + 0.16 * Math.sin(phase * 2.71);
        return gain * x * Math.exp(-6 * u) * (1 - u);
      });
    }
    function flick(delay, pitch, gain) {
      brush(delay, 0.018, 3510 * pitch, 620, gain * 0.3);
      brush(delay + 0.007, 0.031, 1470 * pitch, -330, gain * 0.3);
      tap(delay + 0.008, 0.045, 629 * pitch, gain, 94);
      tap(delay + 0.011, 0.047, 318 * pitch, gain * 0.58, 61);
    }
    function stack(delay, strength) {
      brush(delay, 0.088, 1470, -360, strength * 0.24);
      flick(delay + 0.02, 0.97, 0.68 * strength);
      flick(delay + 0.029, 0.75, 0.58 * strength);
      tap(delay + 0.026, 0.139, 144, strength, 17);
      tap(delay + 0.031, 0.102, 369, strength * 0.42);
    }
    switch (name) {
      case 'deal':
      case 'arrange': {
        const count = name === 'deal' ? 17 : 6;
        const span = name === 'deal' ? 0.471 : 0.146;
        brush(0, span + 0.065, 2040, -420, 0.068);
        for (let n = 0; n < count; n++) {
          const ratio = n / count;
          flick(
            span * ratio ** 1.26 + Math.random() * 0.013,
            0.76 + Math.random() * 0.51,
            0.28 + 0.27 * Math.sin(Math.PI * ratio)
          );
        }
        stack(span, 0.73);
        break;
      }
      case 'drop':
        stack(0, 1);
        break;
      case 'bomb':
        stack(0, 1.1);
        tap(0.028, 0.33, 91, 1.25, 29);
        brush(0.023, 0.23, 580, -305, 0.13);
        break;
      case 'select':
        flick(0, 1.32, 1);
        break;
      case 'clear':
        flick(0, 0.83, 1);
        break;
      case 'lock':
        flick(0, 0.95, 0.52);
        flick(0.047, 1.23, 0.85);
        break;
      case 'pass':
        brush(0, 0.127, 1620, -550, 0.85);
        break;
      case 'turn':
      case 'alert':
        tap(0, durations[name], name === 'turn' ? 814 : 1161, 0.61, 7);
        tap(0.008, durations[name] - 0.008, name === 'turn' ? 821 : 1166, 0.23, 4);
        break;
      case 'tick':
        tap(0, 0.057, 613, 1, 33);
        break;
      case 'urgent':
        tap(0, 0.072, 872, 1, 51);
        tap(0.064, 0.06, 871, 0.63, 51);
        break;
      case 'won':
        stack(0, 0.67);
        tap(0.103, 0.43, 1132, 0.58);
        break;
      case 'lost':
        stack(0, 0.75);
        brush(0.109, 0.32, 1270, -640, 0.2);
        break;
    }
    return normalize(data, 0.87);
  }

  const rank = [
    '',
    '一',
    '二',
    '三',
    '四',
    '五',
    '六',
    '七',
    '八',
    '九',
    '十',
    '勾',
    '圈',
    '凯',
    '尖',
    '',
    '小王',
    '大王',
  ];
  const actions = { pass: '过', wind: '接风', tribute: '进贡', return: '还贡', resist: '抗贡' };
  function callout(event, room, warning) {
    if (event.action !== 'play') return actions[event.action] || '';
    const p = event.play;
    const value = rank[p.high === 15 ? room.level : p.high];
    const fast = room.pace < 600;
    const runs = { straight: '顺子', flush: '同花顺', tube: '三连对', plate: '钢板' };
    if (runs[p.kind]) return runs[p.kind] + (fast ? '' : '到' + value);
    const regular = {
      single: value,
      pair: '对' + value,
      triple: '三个' + value,
      full: value + '带对',
      kings: '四王炸',
      bomb: fast ? '炸弹' : rank[p.cards.length] + '张' + value + '炸',
    };
    const count = room.counts[event.seat];
    const name = regular[p.kind] || '';
    if (!fast && count > 0 && (warning || count <= 2) && name.length <= 2)
      return name + '剩' + (count === 2 ? '两' : rank[count]) + '张';
    return name;
  }

  const storageKey = 'gd1.audio';
  const prefs = { effects: true, voice: true, online: false, volume: 0.65 };
  function apply(values) {
    if (!values || typeof values !== 'object') return;
    for (const k of ['effects', 'voice', 'online']) {
      if (typeof values[k] === 'boolean') prefs[k] = values[k];
    }
    if (Number.isFinite(values.volume)) prefs.volume = Math.max(0, Math.min(1, values.volume));
  }
  try {
    apply(JSON.parse(localStorage.getItem(storageKey)));
  } catch {}
  const settings = () => ({ ...prefs });
  const Audio = window.AudioContext || window.webkitAudioContext;
  const speechAPI = window.speechSynthesis;
  const voices = { local: null, online: null };
  let ctx = null,
    blocked = false,
    speechFailed = false,
    gesture = false;
  const tracks = new Set();
  const buffers = new Map();
  let speaker = null;
  let turbo = false;
  function notify() {
    window.dispatchEvent(new Event('gd-sound-change'));
  }
  function scanVoices() {
    if (!speechAPI || !window.SpeechSynthesisUtterance) return;
    let list;
    try {
      list = speechAPI.getVoices();
    } catch {
      return;
    }
    const all = list.filter(
      (v) => /^(cmn|zh)([-_]|$)/i.test(v.lang) && !/[-_](yue|hk|mo)([-_]|$)/i.test(v.lang)
    );
    const find = (online) => {
      const available = all.filter((v) => (v.localService !== true) === online);
      return available.find((v) => /[-_](CN|hans)([-_]|$)/i.test(v.lang)) || available[0];
    };
    voices.local = find(false);
    voices.online = find(true);
    notify();
  }
  const systemVoice = () => (prefs.online && voices.online ? voices.online : voices.local);
  function status() {
    const effectsReady = !!Audio && !blocked;
    const native = !speechFailed && systemVoice();
    let note = '';
    if (!effectsReady) note = blocked ? '浏览器未允许音效' : '浏览器不支持音效';
    else if (prefs.voice)
      note = native ? (native.localService ? '系统中文语音' : '在线语音仅朗读公开牌面') : '内置电子报牌';
    if (!native && !effectsReady && prefs.voice) note += '和中文报牌';
    if (turbo && prefs.voice && (effectsReady || native)) note = '极速时暂停报牌';
    return {
      voiceReady: !!native || effectsReady,
      effectsReady,
      onlineAvailable: !!voices.online,
      localAvailable: !!voices.local,
      note,
    };
  }
  function set(values) {
    const last = settings();
    apply(values);
    try {
      localStorage.setItem(storageKey, JSON.stringify(prefs));
    } catch {}
    if (prefs.online !== last.online || prefs.voice !== last.voice) {
      cancelVoice();
      speechFailed = false;
    }
    for (const t of tracks) {
      if (prefs.volume === 0 || (!prefs.effects && !t.voice)) t.fade();
      else t.gain.setTargetAtTime(t.level * prefs.volume, ctx.currentTime, 0.01);
    }
    if (!prefs.volume || (speaker && last.volume !== prefs.volume)) cancelVoice();
    if (gesture && prefs.volume && !ctx) unlock();
    notify();
  }
  function unlock() {
    gesture = true;
    if (!Audio || ctx?.state === 'running' || !prefs.volume || (!prefs.effects && !prefs.voice)) return;
    function denied() {
      if (!blocked) {
        blocked = true;
        notify();
      }
    }
    try {
      if (!ctx || ctx.state === 'closed') {
        ctx = new Audio({ latencyHint: 'interactive' });
        ctx.onstatechange = () => {
          if (ctx.state === 'running' && blocked) {
            blocked = false;
            notify();
          }
        };
      }
      if (ctx.state !== 'running') ctx.resume().catch(denied);
    } catch {
      denied();
    }
  }
  function channel(name, data, level, voice, pan, delay, rate) {
    if (!ctx || blocked || ctx.state === 'closed' || ctx.state === 'interrupted') return;
    if (!buffers.has(name)) {
      const pcm = data();
      const b = ctx.createBuffer(1, pcm.length, hz);
      b.copyToChannel(pcm, 0);
      if (buffers.size >= 100) buffers.delete(buffers.keys().next().value);
      buffers.set(name, b);
    }
    const source = ctx.createBufferSource();
    source.buffer = buffers.get(name);
    source.playbackRate.value = rate;
    const gain = ctx.createGain();
    gain.gain.value = level * prefs.volume;
    const end = pan && ctx.createStereoPanner ? ctx.createStereoPanner() : gain;
    source.connect(gain);
    if (end !== gain) {
      end.pan.value = pan;
      gain.connect(end);
    }
    end.connect(ctx.destination);
    const track = {
      voice,
      gain: gain.gain,
      level,
      fade() {
        if (!tracks.delete(track)) return;
        gain.gain.setTargetAtTime(0, ctx.currentTime, 0.003);
        source.stop(ctx.currentTime + 0.014);
      },
    };
    tracks.add(track);
    source.onended = () => {
      tracks.delete(track);
      source.disconnect();
      gain.disconnect();
      if (end !== gain) end.disconnect();
    };
    source.start(ctx.currentTime + delay);
  }
  const levels = {
    deal: 0.44,
    arrange: 0.36,
    select: 0.24,
    clear: 0.2,
    lock: 0.33,
    drop: 0.45,
    bomb: 0.63,
    turn: 0.27,
    tick: 0.24,
    urgent: 0.32,
    alert: 0.22,
    pass: 0.12,
    won: 0.43,
    lost: 0.33,
  };
  let lastTap = -Infinity;
  function play(name, pan = 0, delay = 0) {
    if (!prefs.effects || !prefs.volume || document.hidden || !levels[name]) return;
    if (name === 'select' || name === 'clear') {
      const now = performance.now();
      if (now - lastTap < 35) return;
      lastTap = now;
    }
    channel(name, () => effect(name), levels[name], false, pan, delay, 1);
  }
  function cancelVoice() {
    if (speaker) {
      clearTimeout(speaker.timer);
      speaker = null;
      speechAPI.cancel();
    }
    for (const t of tracks) if (t.voice) t.fade();
  }
  function stop() {
    cancelVoice();
    for (const t of tracks) t.fade();
  }
  function announce(text, pace = 850, pan = 0) {
    cancelVoice();
    if (!text || !gesture || !prefs.voice || !prefs.volume || document.hidden || pace <= 250) return;
    const fast = pace < 600;
    const builtIn = () =>
      channel((fast ? 'quick:' : '') + text, () => speech(text, fast), 0.69, true, pan * 0.6, 0.01, 1);
    const voice = systemVoice();
    if (!voice || speechFailed) {
      builtIn();
      return;
    }
    // Never send room data, player names or hidden cards to a voice service.
    // Only the fixed public callout vocabulary can reach speechSynthesis.
    const u = new SpeechSynthesisUtterance(text);
    speaker = u;
    u.voice = voice;
    u.lang = voice.lang;
    u.volume = prefs.volume;
    u.rate = fast ? 1.63 : text.length > 3 ? 1.43 : 1.2;
    u.onstart = () => {
      clearTimeout(u.timer);
      u.started = true;
    };
    u.onend = () => {
      clearTimeout(u.timer);
      if (speaker === u) speaker = null;
    };
    const failed = () => {
      if (speaker !== u) return;
      cancelVoice();
      speechFailed = true;
      notify();
      if (!u.started && !document.hidden) builtIn();
    };
    u.onerror = failed;
    // Some engines list a voice but never start it. Avoid reading a stale
    // action after play has moved on, even if no error is surfaced.
    u.timer = setTimeout(failed, Math.min(500, pace * 0.45));
    try {
      speechAPI.speak(u);
    } catch {
      failed();
    }
  }
  function preview() {
    unlock();
    stop();
    play('drop');
    announce('对三');
  }
  let lastTick = 6;
  function tick(seconds) {
    if (Number.isInteger(seconds) && seconds >= 1 && seconds < lastTick) {
      lastTick = seconds;
      play(seconds === 1 ? 'urgent' : 'tick');
    }
  }
  function update(old, room, active = true) {
    if (old && room && room.code === old.code && room.seq <= old.seq) return;
    if (turbo !== room?.pace <= 250) {
      turbo = room?.pace <= 250;
      notify();
    }
    if (!old || !room || room.code !== old.code || !active || room.paused || document.hidden) {
      stop();
      if (!old || !room || room.code !== old.code || room.turn !== old.turn) lastTick = 6;
      return;
    }
    const newDeal = old.round !== room.round && room.phase !== 'lobby';
    const step =
      newDeal ||
      room.turn !== old.turn ||
      room.phase !== old.phase ||
      room.events?.length !== old.events?.length;
    if (!step) {
      if (room.pace <= 250) cancelVoice();
      return;
    }
    lastTick = 6;
    if (newDeal) {
      stop();
      play('deal');
      if (room.events?.[0]?.action === 'resist') announce('抗贡', room.pace);
      return;
    }
    // No replay on page load. Only the newest public action survives a
    // coalesced WebSocket update. Hidden double tribute has no event yet.
    const event = room.events?.length > old.events?.length ? room.events.at(-1) : null;
    if (room.phase.endsWith('_end')) {
      stop();
      if (event) announce(callout(event, room), room.pace);
      play(room.winner === room.me % 2 ? 'won' : 'lost', 0, 0.25);
      return;
    }
    const own = room.turn === room.me;
    if (event) {
      const pan = [0, 0.4, 0, -0.4][(event.seat - room.me + 4) % 4];
      const bomb = ['bomb', 'flush', 'kings'].includes(event.play?.kind);
      const left = room.counts[event.seat];
      play(event.action === 'pass' ? 'pass' : bomb ? 'bomb' : 'drop', pan);
      const warning = event.action === 'play' && left > 0 && left <= 5 && old.counts[event.seat] > 5;
      if (warning) play('alert', pan, 0.1);
      announce(callout(event, room, warning), room.pace, pan);
    }
    if (own) play('turn', 0, 0.18);
  }

  window.gdSound = Object.freeze({ settings, set, preview, status, play, update, tick, stop });
  for (const key of ['pointerdown', 'pointerup', 'keydown', 'click']) {
    document.addEventListener(key, unlock, { capture: true, passive: true });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop();
  });
  window.addEventListener('pagehide', stop);
  speechAPI?.addEventListener?.('voiceschanged', scanVoices);
  scanVoices();
})();
