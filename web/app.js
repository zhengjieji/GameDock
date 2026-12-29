'use strict';
const $ = (id) => document.getElementById(id);
const main = $('main'),
  dialog = $('dialog');
const esc = (x) =>
  String(x ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
const ico = {
  box: '<path d="M8 3H4a1 1 0 0 0-1 1v4m0 8v4a1 1 0 0 0 1 1h4m8 0h4a1 1 0 0 0 1-1v-4m0-8V4a1 1 0 0 0-1-1h-4"/><rect x="8" y="8" width="8" height="8" rx="1.5" stroke-dasharray="2 3"/>',
  grip: '<path stroke-width="3" d="M9 5h0m0 7h0m0 7h0m6-14h0m0 7h0m0 7h0"/>',
  redo: '<path d="m15 4 6 6-6 6m6-6H10a7 6 0 0 0 0 12"/>',
  manual:
    '<rect x="9" y="3" width="12" height="16" rx="2"/><path d="M5.5 6 2 7.5l4 14 9-2M15 8v6m-3-3h6"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="3.4"/>',
  resume: '<path d="M6 4v16l13-8z" fill="currentColor"/>',
  sound: '<path d="M4 9h3l5-5v16l-5-5H4z M16 8a6 6 0 0 1 0 8 M19 4a11 11 0 0 1 0 16"/>',
  mute: '<path d="M4 9h3l5-5v16l-5-5H4z m12 0 6 6m0-6-6 6"/>',
  time: '<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>',
  players:
    '<circle cx="9" cy="7" r="3.8"/><path d="M2 21v-2a7 6 0 0 1 14 0v2 M16 4a4 4 0 0 1 0 7 M18 14q4 1 4 6"/>',
  layers: '<path d="M2 8 12 3 22 8 12 13Z M2 12l10 5 10-5 M2 16l10 5 10-5"/>',
  hint: '<path d="M9 17c0-3-4-4-4-9a7 7 0 0 1 14 0c0 5-4 6-4 9Z M10 21h4"/>',
  undo: '<path d="M9 4 3 10l6 6 M3 10h11a7 6 0 0 1 0 12"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3 M12 14v3"/>',
  x: '<path d="m6 6 12 12 M6 18 18 6"/>',
  next: '<path d="m9 5 7 7-7 7"/>',
  prev: '<path d="M15 5 8 12l7 7"/>',
  menu: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  down: '<path d="m5 9 7 7 7-7"/>',
  restart: '<path d="M3 12a9 9 0 1 1 3 7M3 4v8h8"/>',
  list: '<path d="M8 5h13M8 12h13M8 19h13M3 5h.1M3 12h.1M3 19h.1"/>',
};
const icon = (name) =>
  '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" aria-hidden="true">' +
  ico[name] +
  '</svg>';
const btn = (op, text, cls = '', disabled = false, attr = '') =>
  '<button data-do="' +
  op +
  '" class="' +
  cls +
  '" ' +
  (disabled ? 'disabled ' : '') +
  attr +
  '>' +
  text +
  '</button>';
const ib = (op, name, label, disabled = false) =>
  btn(op, icon(name), 'ic', disabled, 'aria-label="' + label + '" title="' + label + '"');
const get = (key, fallback = null, store = localStorage) => {
  try {
    return JSON.parse(store.getItem('gd1.' + key)) ?? fallback;
  } catch {
    return fallback;
  }
};
const save = (key, value, store = localStorage) => {
  try {
    store.setItem('gd1.' + key, JSON.stringify(value));
  } catch {}
};
const levels = ['', '', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '小王', '大王'];
const types = {
  single: '单张',
  pair: '对子',
  triple: '三张',
  full: '三带二',
  straight: '顺子',
  tube: '三连对',
  plate: '钢板',
  bomb: '炸弹',
  flush: '同花顺',
  kings: '四王炸',
};
const rank = (c) => (c % 54 < 52 ? 2 + Math.floor((c % 54) / 4) : 15 + (c % 54) - 52);
const suit = (c) => (c % 54) % 4;
const red = (c) => rank(c) === 16 || (rank(c) < 15 && [1, 2].includes(suit(c)));
const sign = (c) => (rank(c) >= 15 ? '' : '♣♦♥♠'[suit(c)]);
const nameOf = (c) => levels[rank(c)] + sign(c);
const wild = (c, l) => rank(c) === l && suit(c) === 2;
const weight = (c, l) => (rank(c) > 14 ? rank(c) + 1 : rank(c) === l ? 15 : rank(c));
const wildName = (t) =>
  (t || '').replace('T', '10').replace(/[CDHS]/, (s) => '♣♦♥♠'['CDHS'.indexOf(s)]);
const highName = (p, l) =>
  p.high === 15 ? levels[l] : p.high === 16 ? '小王' : p.high === 17 ? '大王' : levels[p.high] || '';
const label = (p, l) =>
  !p
    ? '过牌'
    : p.kind === 'kings'
      ? '四王炸'
      : p.kind === 'bomb'
        ? p.cards.length + ' 张 ' + highName(p, l) + ' 炸'
        : ['tube', 'plate', 'straight', 'flush'].includes(p.kind)
          ? types[p.kind] + ' · 到 ' + highName(p, l)
          : types[p.kind] + ' ' + highName(p, l);
const textPlay = (p, l) =>
  p ? p.cards.map(nameOf).join(' ') + (p.wild_as?.length ? ' · ' + label(p, l) : '') : '过牌';
function beats(p, t) {
  const power = (x) =>
    x.kind === 'kings' ? 99 : x.kind === 'flush' ? 11 : x.kind === 'bomb' ? x.cards.length * 2 : 0;
  if (!t) return true;
  return power(p) !== power(t) ? power(p) > power(t) : p.kind === t.kind && p.high > t.high;
}
function face(c, l, as = '', pick = false) {
  const j = rank(c) > 14;
  const w = wild(c, l);
  const val = j ? (rank(c) === 16 ? '大' : '小') : levels[rank(c)];
  const content =
    '<span>' +
    val +
    '<i>' +
    (j ? '王' : sign(c)) +
    '</i></span>' +
    (j ? GDArt.joker(rank(c) === 16) : '<em>' + sign(c) + '</em>') +
    (w ? '<small>' + (as && wildName(as) !== levels[l] ? '作' + wildName(as) : '配') + '</small>' : '');
  const classes = 'face' + (red(c) ? ' red' : '') + (w ? ' wild' : '') + (j ? ' joker' : '');
  return pick
    ? '<button class="' +
        classes +
        '" data-card="' +
        c +
        '" aria-label="' +
        nameOf(c) +
        (w ? ' 逢人配' : '') +
        '" aria-pressed="false">' +
        content +
        '</button>'
    : '<span class="' + classes + '">' + content + '</span>';
}
function faces(p, l, pick = false) {
  if (!p) return '<span class="pass">过</span>';
  let i = 0;
  return p.cards.map((c) => face(c, l, wild(c, l) ? p.wild_as?.[i++] : '', pick)).join('');
}
const eqCards = (a, b) => a.length === b.length && a.every((c) => b.includes(c));
const equivalent = (p, q) =>
  p === q ||
  !!(
    p &&
    q &&
    p.kind === q.kind &&
    p.high === q.high &&
    p.cards
      .map((c) => c % 54)
      .sort()
      .join() ===
      q.cards
        .map((c) => c % 54)
        .sort()
        .join()
  );
function natural(cards, l) {
  const map = new Map();
  for (const c of [...cards].sort((a, b) => weight(b, l) - weight(a, l) || suit(b) - suit(a) || a - b)) {
    const key = rank(c);
    if (!map.has(key)) map.set(key, { cards: [], kind: 'rank' });
    map.get(key).cards.push(c);
  }
  return [...map.values()];
}
let toastTimer;
function toast(text) {
  clearTimeout(toastTimer);
  $('toast').textContent = text;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => ($('toast').hidden = true), 2600);
}
function modal(title, html, cls = '') {
  dialog.className = cls;
  dialog.innerHTML =
    '<div class="dlg-title"><h2 id="title">' +
    title +
    '</h2>' +
    ib('close', 'x', '关闭') +
    '</div>' +
    html;
  if (!dialog.open) dialog.showModal();
}
async function api(path, req = {}) {
  const response = await fetch('/api/' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req),
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 409) sync();
    throw Error(data.error || '操作失败，请重试');
  }
  return data;
}
let tab = 'table',
  room = null,
  auth = get('seat', null, sessionStorage),
  ws = null,
  watching = null;
let busy = false,
  options = [],
  choices = [],
  selected = [],
  groups = [],
  snapshots = [],
  lastHand = '',
  generation = 0,
  checks = 0;
let coach = [],
  hintIndex = 0,
  train = null,
  replay = null,
  savedRound = '',
  mode = get('mode', 'balanced');
let history = [...get('solo-reviews', []), ...get('friend-reviews', [], sessionStorage)]
  .sort((a, b) => b.at - a.at)
  .slice(0, 12);
function storeReviews() {
  save(
    'solo-reviews',
    history.filter((r) => r.solo)
  );
  save(
    'friend-reviews',
    history.filter((r) => !r.solo),
    sessionStorage
  );
}
let tableLayout, studyLayout;
function storeHandLayout() {
  if (tab === 'table' && room?.hand && lastHand === handKey()) {
    save('layout', { code: room.code, round: room.round, lastHand, groups }, sessionStorage);
  }
}
function preserve() {
  if (!$('rack') || !state()?.hand || lastHand !== handKey()) return;
  const saved = { groups, snapshots, redoStack, lastHand, code: room?.code, round: room?.round };
  if (tab === 'table') tableLayout = saved;
  if (tab === 'train') studyLayout = saved;
}
function restore(layout) {
  resetCards();
  if (!layout || !state()?.hand || layout.lastHand !== handKey()) return;
  if (tab === 'table' && (layout.code !== room.code || layout.round !== room.round)) return;
  ({ groups, snapshots, redoStack, lastHand } = layout);
}
const modeName = { balanced: '综合', fewest: '少手', control: '保炸' };
const state = () => (tab === 'table' ? room : tab === 'train' ? train : replay);
const level = () => state().level;
const own = () => room && room.turn === room.me;
const isEnd = (r) => r?.phase?.endsWith('_end');
const instant = () =>
  get('motion', true) === false || matchMedia('(prefers-reduced-motion:reduce)').matches;
function authData(x = {}) {
  return { ...auth, seq: room?.seq, ...x };
}
function closeFeed() {
  clearTimeout(watching);
  if (ws) {
    ws.onclose = null;
    ws.onmessage = null;
    ws.close();
    ws = null;
  }
}
function listen() {
  closeFeed();
  if (!auth) return;
  const conn = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  ws = conn;
  conn.onopen = () => {
    if (conn === ws) conn.send(JSON.stringify(auth));
  };
  conn.onmessage = (e) => {
    if (conn === ws) receive(JSON.parse(e.data));
  };
  conn.onclose = () => {
    if (conn === ws && auth)
      watching = setTimeout(async () => {
        await sync();
        if (conn === ws) listen();
      }, 1500);
  };
}
async function sync() {
  const key = auth;
  if (!key) return;
  try {
    const data = await api('state', key);
    if (key === auth) receive(data);
  } catch (e) {
    if (key !== auth) return;
    if (/房间不存在|失效/.test(e.message)) {
      forget();
      toast(e.message);
    }
  }
}
function forget() {
  closeFeed();
  auth = null;
  room = null;
  save('seat', null, sessionStorage);
  save('layout', null, sessionStorage);
  tab = 'table';
  resetCards();
  render();
}
async function enter(route, req) {
  const res = await api(route, req);
  const old = auth;
  closeFeed();
  gdSound.stop();
  if (old) api('leave', old).catch(() => {});
  auth = { token: res.token, code: res.state.code };
  save('seat', auth, sessionStorage);
  tab = 'table';
  room = null;
  resetCards();
  dialog.close();
  receive(res.state);
  if (res.state.phase === 'play') gdSound.play('deal');
  listen();
}
async function solo(l = 2) {
  await enter('create', {
    name: get('name', '我'),
    level: l,
    solo: true,
    pace: get('pace', 850),
    seconds: get('seconds', 0),
  });
}
async function command(route, fields = {}) {
  if (busy) return;
  busy = true;
  const key = auth;
  try {
    const data = await api(route, authData(fields));
    if (key === auth) receive(data);
  } finally {
    busy = false;
  }
}
function receive(data) {
  if (!auth || auth.code !== data.code || room?.seq > data.seq) return;
  syncClock(data);
  if (room?.seq === data.seq) return;
  const old = room;
  room = data;
  gdSound.update(old, data, tab === 'table');
  if (data.events?.length > old?.events?.length && old.round === room.round) {
    const late = data.events.slice(old.events.length).find((e) => e.timeout);
    if (late)
      toast(
        (late.seat === room.me ? '你' : room.names[late.seat]) +
          '超时，已自动' +
          (late.action === 'pass'
            ? '过牌'
            : late.action === 'tribute'
              ? '进贡'
              : late.action === 'return'
                ? '还贡'
                : '出牌')
      );
  }
  if (isEnd(data)) archive(data);
  if (tab !== 'table') {
    nav();
    return;
  }
  if (old?.round !== room.round || old?.phase === 'lobby') resetCards();
  if (gesture && old?.turn === old?.me && room.turn !== room.me) cancelGesture();
  if (
    old?.turn === old?.me &&
    old &&
    (room.phase !== old.phase || room.events?.length !== old.events?.length)
  ) {
    selected = [];
    choices = [];
    checks++;
  }
  if (
    old?.events?.length !== room.events?.length ||
    old?.round !== room.round ||
    old?.turn !== room.turn
  ) {
    coach = [];
    hintIndex = 0;
    if (dialog.classList.contains('declare')) dialog.close();
  }
  render(old);
}
function archive(data) {
  const key = data.code + '-' + data.round;
  if (savedRound === key) return;
  savedRound = key;
  const entry = { ...data, key, at: Date.now() };
  delete entry.hand;
  history = [entry, ...history.filter((e) => e.key !== key)].slice(0, 12);
  storeReviews();
}
function nav() {
  for (const el of document.querySelectorAll('nav button'))
    el.classList.toggle('active', el.dataset.do === tab);
  $('friends').innerHTML = icon('players') + (room && !room.solo ? room.code : '好友房');
  document.body.classList.toggle('still', instant());
}
function resetCards() {
  tidyInput();
  groups = [];
  snapshots = [];
  selected = [];
  lastHand = '';
  coach = [];
  choices = [];
  options = [];
  generation++;
  checks++;
}
function handKey() {
  return [tab, level(), ...state().hand].join('-');
}
function syncHand() {
  const h = state().hand,
    k = handKey();
  if (k === lastHand) return;
  tidyInput();
  const old = groups.flatMap((g) => g.cards);
  if (old.length > h.length && h.every((c) => old.includes(c))) {
    groups = groups
      .flatMap((g) => {
        const cards = g.cards.filter((c) => h.includes(c));
        return cards.length === g.cards.length ? [g] : natural(cards, level());
      })
      .filter((g) => g.cards.length);
  } else {
    const saved = tab === 'table' ? get('layout', null, sessionStorage) : null;
    if (
      saved &&
      saved.code === room.code &&
      saved.round === room.round &&
      saved.lastHand === k &&
      Array.isArray(saved.groups) &&
      saved.groups.every((g) => Array.isArray(g?.cards) && g.cards.length > 0 && g.cards.length <= 10) &&
      eqCards(
        h,
        saved.groups.flatMap((g) => g.cards)
      )
    )
      groups = saved.groups;
    else groups = natural(h, level());
  }
  lastHand = k;
  generation++;
  storeHandLayout();
  checks++;
  snapshots = [];
  choices = [];
  selected = [];
  coach = [];
  hintIndex = 0;
}
function remember() {
  redoStack = [];
  snapshots.push(structuredClone(groups));
  if (snapshots.length > 40) snapshots.shift();
}
// Keep a pressed button alive while the server resolves the current selection.
function refreshSlot(id, html) {
  const slot = $(id);
  if (!slot || slot.lastMarkup === html) return;
  slot.innerHTML = html;
  slot.lastMarkup = html;
}
function mark() {
  reflectSelection(gesture?.preview ?? selected);
  if ($('hand-tools')) refreshSlot('hand-tools', tools());
  if ($('controls')) refreshSlot('controls', controls());
  main.querySelector('.desk')?.classList.toggle('manual', manual);
  fitTable();
}
const avatar = (i) => GDArt.avatar(i);
function seatInfo(i, r, hero = false) {
  const active = !isEnd(r) && i === r.turn;
  const pos = (i + 4 - r.me) % 4;
  const n = r.finish.indexOf(i);
  const title = n >= 0 ? ['头游', '二游', '三游', '末游'][n] : r.counts[i] + ' 张';
  const name = i === r.me ? (r.names[i] === '我' ? '我' : esc(r.names[i])) : esc(r.names[i]);
  return (
    '<div class="player p' +
    pos +
    (active ? ' turn' : '') +
    (hero ? ' hero' : '') +
    '">' +
    '<div class="portrait">' +
    avatar(i) +
    (active ? clockFace(r) : '') +
    '</div>' +
    '<div class="seat-meta"><strong>' +
    (pos === 2 ? '<small>对家</small>' : '') +
    name +
    '</strong><span class="' +
    (r.counts[i] <= 5 ? 'low' : '') +
    '">' +
    title +
    '</span></div>' +
    (active && r.humans[i] ? '<b id="clock-value"></b>' : '') +
    '</div>'
  );
}
function past(r) {
  const out = [];
  for (let n = r.events.length - 1; n >= (r.trick || 0); n--) {
    const e = r.events[n];
    if (e.action === 'wind') break;
    if (out.some((x) => x.seat === e.seat)) break;
    if (r.phase === 'play' && !['play', 'pass'].includes(e.action)) break;
    out.push({ ...e, index: n });
  }
  if (r.phase === 'play' && !r.top) return [];
  return out;
}
function stage(r, old) {
  const hands = past(r)
    .map((e) => {
      const pos = (e.seat + 4 - r.me) % 4,
        n = e.play?.cards.length || 0;
      const fresh = old && old.round === r.round && e.index >= old.events.length;
      const active = e.seat === r.leader && e.action === 'play';
      return (
        '<div data-out="' +
        e.seat +
        '" class="out o' +
        pos +
        (fresh ? ' fresh' : '') +
        (active ? ' lead' : '') +
        '" style="--n:' +
        n +
        '">' +
        faces(e.play, r.level) +
        '</div>'
      );
    })
    .join('');
  const t = own() ? '你' : esc(r.names[r.turn]);
  const title = r.phase === 'tribute' ? '进贡' : r.phase === 'return' ? '还贡' : !r.top ? '领出' : '';
  const last = r.events.at(-1);
  const lead = last?.action === 'wind' ? '接风' : last?.action === 'resist' ? '抗贡' : '';
  const empty = !hands || !r.top;
  return (
    '<section class="felt" aria-label="牌桌"><div class="rail"></div>' +
    [1, 2, 3].map((offset) => seatInfo((r.me + offset) % 4, r)).join('') +
    (empty && r.phase === 'play'
      ? '<div class="center"><div>' +
        (lead ? lead + ' · ' : '') +
        (own() ? '请你先出' : t + '领出') +
        '</div></div>'
      : '') +
    hands +
    (title && r.phase !== 'play'
      ? '<div class="center exchanging">' + t + ' · ' + title + '</div>'
      : '') +
    (r.top
      ? '<div class="lead-tag">' +
        label(r.top, r.level) +
        (r.top.wild_as.length ? ' · 配 ' + r.top.wild_as.map(wildName).join(' / ') : '') +
        '</div>'
      : '') +
    (r.phase === 'play' && last && last.action === 'pass' && !r.top
      ? '<span class="lastwin">上一圈已收</span>'
      : '') +
    '</section>'
  );
}
const number = (n) => String(n).padStart(2, '0');
function scoreboard(r) {
  const us = r.me % 2;
  return (
    '<div class="score"><span>第 ' +
    r.round +
    ' 副</span><span class="divider"></span>' +
    '<span>我方 <b>' +
    levels[r.levels[us]] +
    '</b></span><span>对方 <b>' +
    levels[r.levels[1 - us]] +
    '</b></span>' +
    '<span class="wildname">♥ ' +
    levels[r.level] +
    ' 配</span></div>'
  );
}
function table() {
  const r = room;
  if (!r)
    return (
      '<section class="blank"><h1>掼蛋</h1><div class="inline">' +
      btn('solo', '单人开局', 'primary') +
      btn('friends', '好友房') +
      '</div></section>'
    );
  if (r.phase === 'lobby') return waiting(r);
  let h =
    '<div class="bar">' +
    scoreboard(r) +
    '<div class="inline">' +
    (r.owner === r.me
      ? '<select id="pace" aria-label="出牌速度">' +
        [
          [1300, '慢速'],
          [850, '标准'],
          [440, '快速'],
          [150, '极速'],
        ]
          .map(
            ([n, s]) =>
              '<option value="' + n + '" ' + (n === r.pace ? 'selected' : '') + '>' + s + '</option>'
          )
          .join('') +
        '</select>'
      : '') +
    (r.solo && !isEnd(r)
      ? ib('pause', r.paused ? 'resume' : 'pause', r.paused ? '继续对局' : '暂停对局')
      : '') +
    ib('audio', soundEnabled() ? 'sound' : 'mute', '声音设置') +
    ib('actions', 'list', '出牌记录') +
    ib('settings', 'menu', '牌桌设置') +
    '</div></div>';
  if (isEnd(r)) return h + settled(r);
  return h;
}
function waiting(r) {
  const host = r.owner === r.me;
  return (
    '<section class="panel lobby"><div class="bar"><h2>好友房 · 打 ' +
    levels[r.level] +
    '</h2>' +
    btn('leave', '离开', 'quiet') +
    '</div>' +
    '<div class="invite"><strong>' +
    r.code +
    '</strong>' +
    btn('copy', '复制邀请链接') +
    '</div>' +
    '<div class="seats">' +
    [0, 2, 1, 3]
      .map(
        (i, n) =>
          '<div class="seat">' +
          avatar(i) +
          '<b>' +
          esc(r.names[i] || '空位') +
          '</b><small>' +
          (i === r.owner ? '房主 · ' : '') +
          (i === r.me ? '我 · ' : '') +
          (n < 2 ? '甲队' : '乙队') +
          '</small></div>'
      )
      .join('') +
    '</div>' +
    (host
      ? '<label class="check">出牌时限' + clockSelect(r.seconds) + '</label>'
      : '<span>出牌时限 · ' + (r.seconds ? r.seconds + ' 秒' : '不限时') + '</span>') +
    (host
      ? btn('start', '开始对战' + (r.humans.includes(false) ? ' · AI 补位' : ''), 'primary big')
      : '<p>等待房主开局</p>') +
    '</section>'
  );
}
function settled(r) {
  const won = r.me % 2 === r.winner;
  const done = r.phase === 'match_end';
  const order = (i) =>
    r.finish.includes(i) ? ['头游', '二游', '三游', '末游'][r.finish.indexOf(i)] : '双下';
  return (
    '<section class="panel lobby results"><div class="eyebrow">' +
    (done ? '过 A · 比赛结束' : '第 ' + r.round + ' 副 · 结算') +
    '</div><h1>' +
    (won ? '我方' : '对方') +
    (done ? '获胜' : '胜出 · 下副打 ' + levels[r.levels[r.winner]]) +
    '</h1>' +
    '<div class="seats">' +
    [...r.finish, ...[0, 1, 2, 3].filter((i) => !r.finish.includes(i))]
      .map(
        (i) =>
          '<div class="seat' +
          (i % 2 === r.me % 2 ? ' us' : '') +
          '">' +
          avatar(i) +
          '<b>' +
          esc(r.names[i]) +
          '</b><small>' +
          order(i) +
          '</small></div>'
      )
      .join('') +
    '</div>' +
    '<div class="inline middle">' +
    btn('thisReview', '本副复盘', '', !r.review.length) +
    (done
      ? btn('leave', '离开牌桌', 'primary')
      : r.owner !== r.me
        ? '<span>等待房主</span>'
        : btn('next', '下一副', 'primary')) +
    '</div></section>'
  );
}
function render(old) {
  const oldRack = $('rack');
  const keepRack =
    oldRack &&
    old &&
    tab === 'table' &&
    !isEnd(room) &&
    room.phase === old.phase &&
    !room.paused &&
    !old.paused &&
    room.hand &&
    lastHand === handKey() &&
    !options.length &&
    !room.options?.length;
  if (!keepRack) cancelGesture();
  main.classList.toggle('at-table', tab === 'table');
  nav();
  main.removeAttribute('aria-busy');
  if (tab === 'review' && !replay) {
    main.innerHTML = library();
    return;
  }
  let content = tab === 'train' ? training() : tab === 'review' ? reviewTop() : table();
  if (tab === 'table' && (!room || room.phase === 'lobby' || isEnd(room))) {
    main.innerHTML = content;
    return;
  }
  syncHand();
  options = tab === 'table' && own() ? room.options : [];
  if (tab === 'table') content += stage(room, old);
  content +=
    '<section class="desk"><div class="desk-top">' +
    (tab === 'table' ? seatInfo(room.me, room, true) : '<b>' + state().hand.length + ' 张</b>') +
    '<div id="hand-tools" class="inline">' +
    tools() +
    '</div></div>' +
    rack() +
    '<div class="controlbar" id="controls">' +
    controls() +
    '</div></section>';
  if (tab === 'review' && replay.revealed) content += answerPanel();
  if (tab === 'table' && room.paused)
    content +=
      '<div class="pause-cover"><strong>已暂停</strong>' +
      btn('pause', icon('resume') + '继续对局', 'primary') +
      '</div>';
  if (keepRack) {
    const next = document.createElement('template');
    next.innerHTML = content;
    const desk = main.querySelector('.desk');
    const nextDesk = next.content.querySelector('.desk');
    desk.querySelector('.hero').replaceWith(nextDesk.querySelector('.hero'));
    nextDesk.remove();
    for (const el of [...main.children]) if (el !== desk) el.remove();
    desk.before(next.content);
  } else main.innerHTML = content;
  sizes();
  mark();
  if (keepRack && gesture?.preview) reflectSelection(gesture.preview);
  if (tab === 'table') {
    main.querySelector('.desk').inert = !!room.paused;
    refreshClock();
  }
  if (old && tab === 'table' && old.round === room.round && !instant()) {
    const el = main.querySelector('.fresh');
    if (el) {
      const i = el.dataset.out,
        a = main.querySelector('.p' + ((Number(i) + 4 - room.me) % 4));
      const box = el.getBoundingClientRect(),
        from = a.getBoundingClientRect();
      el.animate(
        [
          {
            translate:
              (from.x + from.width / 2 - box.x - box.width / 2) * 0.65 +
              'px ' +
              (from.y + from.height / 2 - box.y - box.height / 2) * 0.65 +
              'px',
            opacity: 0.15,
          },
          { translate: '0 0', opacity: 1 },
        ],
        { duration: Math.min(240, room.pace * 0.8), easing: 'ease-out' }
      );
    }
  }
  if (tab === 'table' && (!old || old.round !== room.round) && !instant()) {
    document.querySelectorAll('.group').forEach((g, i) =>
      g.animate(
        [
          { opacity: 0.15, transform: 'translate(0,-12px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 195, delay: Math.min(240, i * 16), fill: 'backwards' }
      )
    );
  }
}
function controls() {
  if (manual) return manualBar();
  if (tab === 'train') return trainingBottom();
  const live = tab === 'table',
    s = state();
  if (!live && s.revealed)
    return (
      '<div class="inline middle">' +
      btn('retry', '重练这一步') +
      btn('forward', s.index === s.entry.review.length - 1 ? '完成' : '下一步', 'primary') +
      '</div>'
    );
  if (live && s.phase !== 'play') {
    const a = s.phase === 'tribute' ? '进贡' : '还贡';
    return (
      '<span class="minor">' +
      (own() ? '请选择高亮的牌' : '等待' + esc(s.names[s.turn]) + a) +
      '</span>' +
      btn('exchange', a, 'primary', !own() || !s.options.includes(selected[0]))
    );
  }
  const able = !live || own();
  const legal = choices.filter((p) => beats(p, s.top));
  const hint = coach[hintIndex];
  const status = hint
    ? '建议' + label(hint.play, s.level) + ' · ' + hint.reason
    : !able
      ? '等待' + esc(s.names[s.turn]) + '出牌'
      : !selected.length
        ? boxMode
          ? '拖动框选手牌'
          : s.top
            ? '轮到你了'
            : live
              ? ''
              : '请领出'
        : legal.length === 1
          ? label(legal[0], s.level)
          : legal.length
            ? '选择牌型'
            : choices.length
              ? '不能压过上手'
              : '已选 ' + selected.length + ' 张';
  return (
    '<span class="caption' +
    (hint ? ' coach' : '') +
    '" aria-live="polite">' +
    esc(status) +
    '</span><div class="inline actions">' +
    (live && s.solo ? btn('hint', icon('hint') + (hint ? '换一个' : '提示'), 'quiet', !able) : '') +
    btn('pass', '过牌', 'secondary', !able || !s.top) +
    btn('play', legal.length > 1 ? '选牌型' : '出牌', 'primary', !able || !legal.length) +
    '</div>'
  );
}

async function choose(cards, keepCoach = false) {
  const ticket = ++checks;
  if (!keepCoach) {
    coach = [];
    hintIndex = 0;
  }
  selected = cards;
  choices = [];
  mark();
  if (!cards.length || cards.length > 10 || options.length) return;
  const data = await api('resolve', { cards, level: level() });
  if (ticket === checks) {
    choices = data;
    mark();
  }
}
function order(groups, l) {
  return groups.sort(
    (a, b) =>
      b.cards.length - a.cards.length || b.high - a.high || weight(b.cards[0], l) - weight(a.cards[0], l)
  );
}
function classify() {
  const locked = groups.filter((g) => g.locked);
  const rest = state().hand.filter((c) => !locked.some((g) => g.cards.includes(c)));
  return { locked, rest };
}
async function arrange() {
  const { locked, rest } = classify();
  if (!rest.length) return toast('所有牌组都已锁定');
  const ticket = ++generation;
  const result = await api('arrange', { level: level(), cards: rest, mode });
  if (ticket !== generation || !$('rack')) return;
  if (locked.some((g) => g.kind === 'manual')) result.exact = false;
  remember();
  const sorted = order(result.groups, level());
  const pinned = groups.map((g, i) => ({ g, i })).filter((x) => x.g.locked);
  for (let j = 0; j < pinned.length; j++) {
    const { g, i } = pinned[j];
    sorted.splice(Math.min(i, sorted.length), 0, g);
  }
  groups = sorted;
  gdSound.play('arrange');
  if (tab === 'train')
    train.compared = { previous: snapshots.at(-1), exact: result.exact, mode, locked: locked.length };
  paintRack();
  await choose([]);
  if (tab === 'table' && main.querySelector('.caption'))
    main.querySelector('.caption').textContent =
      modeName[mode] +
      ' · ' +
      groups.length +
      ' 组' +
      (result.exact ? ' · 已证最少' + (locked.length ? '（保留锁组）' : '') : '');
}
function lock(p) {
  boxMode = false;
  const i = groups.findIndex((g) => g.cards.some((c) => p.cards.includes(c)));
  const next = splitAround(p.cards, i, false);
  const j = next.findIndex((g) => eqCards(g.cards, p.cards));
  next[j] = { ...p, locked: true };
  setLayout(next, [], 'lock');
}
function declare(arr, fn) {
  arr = arr.filter((p, i) => arr.findIndex((q) => p.kind === q.kind && p.high === q.high) === i);
  if (!arr.length) return;
  if (arr.length === 1) return fn(arr[0]);
  modal(
    '选择牌型',
    '<div class="stack">' +
      arr
        .map((p, i) =>
          btn(
            'declare',
            label(p, level()) + '<small>' + p.wild_as.map(wildName).join(' / ') + '</small>',
            '',
            false,
            'data-idx="' + i + '"'
          )
        )
        .join('') +
      '</div>',
    'declare'
  );
  dialog.querySelectorAll('[data-idx]').forEach(
    (el) =>
      (el.onclick = () => {
        dialog.close();
        Promise.resolve(fn(arr[el.dataset.idx])).catch(fail);
      })
  );
}
async function play(p) {
  if (tab === 'review') {
    replay.revealed = true;
    replay.attempt = p;
    replay.tried = true;
    render();
    return;
  }
  if (!own() || busy || room.paused) return;
  await command(
    'act',
    p ? { action: 'play', cards: p.cards, kind: p.kind, high: p.high } : { action: 'pass' }
  );
}
async function hint() {
  const r = room;
  if (coach.length) hintIndex = (hintIndex + 1) % coach.length;
  else {
    const next = await api('hint', authData());
    if (room !== r || tab !== 'table') return;
    coach = next;
    hintIndex = 0;
  }
  const p = coach[hintIndex]?.play;
  await choose(p ? p.cards : [], true);
}
function training() {
  return (
    '<div class="bar"><h2>理牌练习</h2><div class="inline">' +
    btn('sample', '配牌例题', 'quiet') +
    btn('edit', '选牌') +
    btn('again', icon('restart') + '换一手', 'tint') +
    '</div></div>' +
    '<div class="exercise"><div class="eyebrow">打 ' +
    levels[train.level] +
    ' · ♥' +
    levels[train.level] +
    ' 逢人配</div><h2>' +
    (train.sample ? '同花顺和炸弹，怎么留？' : '试试能分成几手') +
    '</h2><div id="objective">锁定想保留的组合，再比较不同理牌方案。</div></div>'
  );
}
function stats(list) {
  let n = 0,
    bombs = 0,
    single = 0;
  for (const g of list) {
    const size = g.cards.length;
    if (
      ['bomb', 'flush', 'kings'].includes(g.kind) ||
      (g.kind === 'rank' && size >= 4 && g.cards.every((c) => rank(c) === rank(g.cards[0])))
    )
      bombs++;
    if (size === 1) single++;
    n++;
  }
  return n + ' 组 · ' + bombs + ' 炸 · ' + single + ' 单张';
}
function trainingBottom() {
  const info = train.compared;
  const message = info
    ? info.exact
      ? (info.locked ? '保留已锁牌组，最少 ' : '最少 ') + groups.length + ' 手'
      : modeName[info.mode] + '方案'
    : '已锁 ' + groups.filter((g) => g.locked).length + ' 组';
  return (
    '<div class="caption"><b>' +
    message +
    '</b><span>' +
    stats(groups) +
    '</span></div><div class="inline">' +
    (info ? btn('compare', '对比原方案') : '') +
    btn('again', '下一题', 'primary') +
    '</div>'
  );
}
function editCards() {
  let ids = train.hand.slice();
  modal(
    '选择手牌',
    '<div class="bar"><label>打 ' +
      levelSelect(train.level) +
      '</label><div class="inline"><span id="cardcount"></span>' +
      btn('clear-all', '清空', 'quiet') +
      '</div></div><div id="picker"></div><div class="inline end">' +
      btn('use-hand', '使用手牌', 'primary') +
      '</div>',
    'wide'
  );
  function fill() {
    $('cardcount').textContent = ids.length + ' / 27 张';
    $('picker').innerHTML =
      [3, 2, 0, 1]
        .map((s) => '<div>' + Array.from({ length: 13 }, (_, i) => pick(i * 4 + s)).join('') + '</div>')
        .join('') +
      '<div>' +
      pick(52) +
      pick(53) +
      '</div>';
    dialog.querySelector('[data-do="use-hand"]').disabled = !ids.length;
  }
  function pick(c) {
    const n = ids.filter((x) => x % 54 === c).length;
    return (
      '<button data-pick="' +
      c +
      '" class="' +
      (red(c) ? 'red' : '') +
      '" aria-pressed="' +
      !!n +
      '">' +
      nameOf(c) +
      (n === 2 ? '<small>×2</small>' : '') +
      '</button>'
    );
  }
  fill();
  $('picker').onclick = (e) => {
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    const id = Number(b.dataset.pick);
    if (
      (ids.includes(id) && ids.includes(id + 54)) ||
      (ids.length === 27 && ids.some((c) => c % 54 === id))
    )
      ids = ids.filter((c) => c % 54 !== id);
    else if (ids.length < 27) ids.push(ids.includes(id) ? id + 54 : id);
    else return toast('最多 27 张，点已选牌可以取消');
    fill();
  };
  dialog.querySelector('[data-do="clear-all"]').onclick = () => {
    ids = [];
    fill();
  };
  dialog.querySelector('[data-do="use-hand"]').onclick = () => {
    trainingHand(ids, Number($('level').value));
    dialog.close();
  };
}
function trainingHand(hand, l, sample = false) {
  train = { level: l, hand, sample };
  tab = 'train';
  resetCards();
  render();
}
function library() {
  return (
    '<div class="bar"><h2>我的复盘</h2>' +
    (history.length ? btn('clear-history', '清空', 'quiet') : '') +
    '</div>' +
    (!history.length
      ? '<section class="panel blank"><h2>还没有打完的牌局</h2>' +
        btn('table', '回到牌桌', 'primary') +
        '</section>'
      : '<div class="panel list">' +
        history
          .map(
            (r, i) =>
              '<button data-do="history" data-id="' +
              i +
              '"><span><strong>第 ' +
              r.round +
              ' 副 · 打 ' +
              levels[r.level] +
              '</strong>' +
              '<small>' +
              new Date(r.at).toLocaleString('zh-CN') +
              ' · ' +
              (r.solo ? '单人' : '好友房') +
              '</small></span><span>' +
              r.review.length +
              ' 次决策</span><b>' +
              (r.winner === r.me % 2 ? '胜' : '负') +
              '</b>' +
              icon('next') +
              '</button>'
          )
          .join('') +
        '</div><p class="minor">最近 12 副 · 好友房复盘仅保留在当前标签页</p>')
  );
}
function openStep(entry, index, revealed = true) {
  if (!entry?.review?.length) return toast('这一副没有出牌决策');
  if (!entry.review[index]) return;
  tab = 'review';
  replay = { entry, ...entry.review[index], index, revealed, tried: false };
  resetCards();
  render();
}
function reviewTop() {
  const d = replay,
    r = d.entry;
  const opposite = (d.leader - d.seat + 4) % 4;
  const who = ['你', '下家', '对家', '上家'][opposite];
  return (
    '<div class="bar">' +
    btn('review', icon('prev') + '全部复盘', 'quiet') +
    '<div class="inline">' +
    ib('back', 'prev', '上一步', !d.index) +
    '<select aria-label="选择决策" id="jump">' +
    r.review
      .map(
        (x, i) =>
          '<option value="' +
          i +
          '" ' +
          (i === d.index ? 'selected' : '') +
          '>第 ' +
          (i + 1) +
          ' 步 / ' +
          r.review.length +
          '</option>'
      )
      .join('') +
    '</select>' +
    ib('forward', 'next', '下一步', d.index === r.review.length - 1) +
    '</div></div>' +
    '<section class="exercise compact"><div class="eyebrow">打 ' +
    levels[r.level] +
    ' · ' +
    (d.top ? who + '出牌' : '你领出') +
    '</div>' +
    (d.top ? '<div class="small-cards">' + faces(d.top, r.level) + '</div>' : '') +
    '<div class="remaining">' +
    [3, 2, 1]
      .map((i) => ['', '下家', '对家', '上家'][i] + ' ' + d.counts[(d.seat + i) % 4] + ' 张')
      .join('　') +
    '</div></section>'
  );
}
function answerPanel() {
  const d = replay,
    a = d.entry.advice?.[d.index];
  const actual = d.tried ? d.attempt : d.actual;
  const title = a && equivalent(actual, a[0].play) ? '与建议一致' : '行动对比';
  return (
    '<section class="panel compare"><div class="bar"><h2>' +
    title +
    '</h2><small>规则策略</small></div>' +
    '<div class="resultrow"><span>' +
    (d.timeout ? '超时托管' : '原选择') +
    '</span><b>' +
    textPlay(d.actual, d.level) +
    '</b></div>' +
    (d.tried
      ? '<div class="resultrow"><span>重练</span><b>' + textPlay(d.attempt, d.level) + '</b></div>'
      : '') +
    (a
      ? a
          .map(
            (x, i) =>
              '<div class="resultrow"><span>' +
              (i ? '备选' : '建议') +
              '</span><b>' +
              textPlay(x.play, d.level) +
              '</b><small>' +
              esc(x.reason) +
              '</small></div>'
          )
          .join('')
      : '<p>暂时没有策略点评</p>') +
    '</section>'
  );
}
function levelSelect(val) {
  return (
    '<select id="level" aria-label="起始级牌">' +
    levels
      .slice(2, 15)
      .map(
        (l, i) =>
          '<option value="' + (i + 2) + '" ' + (i + 2 === val ? 'selected' : '') + '>' + l + '</option>'
      )
      .join('') +
    '</select>'
  );
}
function friends(code = '') {
  const playing = room && !room.solo;
  modal(
    '好友房',
    playing
      ? '<div class="invite"><strong>' +
          room.code +
          '</strong>' +
          btn('copy', '复制邀请链接') +
          '</div>' +
          btn('leave', '离开房间', 'danger')
      : '<label>昵称<input id="nickname" maxlength="10" value="' +
          esc(get('name', '玩家')) +
          '"></label>' +
          '<div class="bar"><label>起始级牌 ' +
          levelSelect(2) +
          '</label><label>限时 ' +
          clockSelect(30, 'friend-seconds') +
          '</label></div><div class="inline end">' +
          btn('create', '创建房间', 'primary') +
          '</div><hr>' +
          '<label>房间号<input id="code" placeholder="6 位房间号" maxlength="6" autocomplete="off" value="' +
          esc(code) +
          '"></label>' +
          '<div class="bar"><select id="seat" aria-label="座位"><option value="">自动入座</option><option value="2">房主对家</option><option value="1">房主下家</option><option value="3">房主上家</option></select>' +
          btn('join', '加入房间') +
          '</div><small>建房或加入会离开当前牌桌。</small>'
  );
}
function settings() {
  modal(
    '牌桌设置',
    (room.solo
      ? '<label class="check">出牌时限' + clockSelect(room.seconds) + '</label>'
      : '<div>出牌时限 · ' + (room.seconds ? room.seconds + ' 秒' : '不限时') + '</div>') +
      '<label class="check">牌桌动画<input id="motion" type="checkbox" ' +
      (get('motion', true) ? 'checked' : '') +
      '></label>' +
      '<label>昵称<input id="nickname" maxlength="10" value="' +
      esc(get('name', '我')) +
      '"></label>' +
      '<div class="bar"><label>起始级牌 ' +
      levelSelect(2) +
      '</label>' +
      btn('new', room.solo ? '重新开局' : '离桌并开单人局', 'primary') +
      '</div><hr>' +
      btn('leave', '离开牌桌', 'danger')
  );
  $('motion').onchange = () => {
    save('motion', $('motion').checked);
    nav();
  };
}
function rules() {
  modal(
    '规则与操作',
    '<article><h3>四人，两队</h3><p>与对家合作，先出完的一方本副获胜。对家第二、第三或最后走，分别升 3、2、1 级。打 A 时拿头游且对家不是末游就过 A。</p>' +
      '<h3>理牌与选牌</h3><p>点牌切换，沿牌面滑动可连续选牌，从已选牌开始拖动可取消。往回拖可收回。点组名选择整组，点空白或按 Esc 清空。</p><p>从空白处拖动可框选，也可按住 Shift 或打开框选按钮。按住 Alt 框选可取消。</p><p>手动理牌时，拖到另一张牌上叠放，拖到两组之间插入。拖动组名移动整组。点锁解锁，出牌随时能拆组。</p><h3>计时</h3><p>头像旁显示已用时间，限时局显示剩余秒数。超时会自动过牌，必须出牌时由系统代出。单人局可暂停。</p>' +
      '<h3>牌型</h3><p>单张、对子、三张、三带二、五张顺子、三连对、两组三张相连的钢板。级牌仅次于王，连牌按原点数。红心级牌可配非王牌。</p>' +
      '<h3>炸弹从大到小</h3><p>四王炸 › 六张及以上炸弹 › 同花顺 › 五张炸弹 › 四张炸弹。</p>' +
      '<h3>接风与进贡</h3><p>出完的最后一手无人压，由对家领出。下一副按名次进贡和还贡，两张大王可抗贡。可选牌会高亮。</p></article>',
    'wide'
  );
}
function movesLog() {
  modal(
    '出牌记录',
    '<div class="log">' +
      (room.events
        .map(
          (e) =>
            '<div><span>' +
            esc(room.names[e.seat]) +
            (e.timeout ? ' · 超时' : '') +
            '</span><b>' +
            ({ wind: '接风', tribute: '进贡', return: '还贡', resist: '抗贡' }[e.action] || '') +
            (e.play ? textPlay(e.play, room.level) : e.action === 'pass' ? '过牌' : '') +
            (e.to != null ? ' → ' + esc(room.names[e.to]) : '') +
            '</b></div>'
        )
        .join('') || '本副还没有人出牌') +
      '</div>'
  );
  dialog.scrollTop = dialog.scrollHeight;
}

function fail(e) {
  toast(e.message || '请再试一次');
  if (dialog.open) {
    dialog.querySelector('.problem')?.remove();
    const p = document.createElement('p');
    p.className = 'problem';
    p.textContent = e.message;
    dialog.append(p);
  }
}
async function run(op, b) {
  if (['train', 'review', 'leave'].includes(op)) gdSound.stop();
  switch (op) {
    case 'audio':
      return soundPanel();
    case 'listen':
      return gdSound.preview();
    case 'pause':
      if (room.solo) {
        if (!room.paused) gdSound.stop();
        await command('pause', { paused: !room.paused });
      }
      break;
    case 'box':
      boxMode = !boxMode;
      mark();
      break;
    case 'clear':
      clearSelection();
      break;
    case 'unlock':
      setLayout(
        groups.map((g, i) => (i === +b.dataset.idx ? { ...g, locked: false } : g)),
        [],
        'clear'
      );
      break;
    case 'manual':
      manual = !manual;
      boxMode = false;
      if (!manual) clearSelection();
      paintRack();
      break;
    case 'left':
      moveSelection(-1);
      break;
    case 'right':
      moveSelection(1);
      break;
    case 'split':
      ungroup(selected);
      break;
    case 'redo':
      replaceLayout(false);
      break;
    case 'close':
      dialog.close();
      break;
    case 'reconnect':
      return boot();
    case 'table':
      if (tab !== 'table') {
        preserve();
        tab = 'table';
        restore(tableLayout);
        render();
      }
      break;
    case 'train':
      if (tab === 'train') break;
      preserve();
      if (train) {
        tab = 'train';
        restore(studyLayout);
        render();
        break;
      }
      trainingHand(await api('deal'), room?.level || 2);
      break;
    case 'again':
      trainingHand(await api('deal'), train?.level || room?.level || 2);
      break;
    case 'edit':
      editCards();
      break;
    case 'sample':
      trainingHand([15, 19, 23, 27, 31, 20, 21, 22, 40, 41, 43, 2], 2, true);
      break;
    case 'compare': {
      const prev = train.compared.previous;
      const sample = (gs) =>
        '<div class="compare-groups">' +
        gs
          .map(
            (g) =>
              '<span>' +
              g.cards
                .map((c) => '<i class="' + (red(c) ? 'red' : '') + '">' + nameOf(c) + '</i>')
                .join('') +
              (g.wild_as?.length ? ' 配' + g.wild_as.map(wildName).join('·') : '') +
              '</span>'
          )
          .join('') +
        '</div>';
      modal(
        '理牌对比',
        '<h3>原方案 · ' +
          stats(prev) +
          '</h3>' +
          sample(prev) +
          '<hr><h3>现在 · ' +
          stats(groups) +
          '</h3>' +
          sample(groups),
        'wide'
      );
      break;
    }
    case 'review':
      preserve();
      tab = 'review';
      replay = null;
      resetCards();
      render();
      break;
    case 'clear-history':
      modal(
        '清空复盘记录？',
        '<p>删除此浏览器保存的全部牌局复盘。</p>' + btn('erase', '清空记录', 'danger')
      );
      break;
    case 'erase':
      history = [];
      storeReviews();
      dialog.close();
      render();
      break;
    case 'thisReview':
      openStep(
        history.find((e) => e.key === room.code + '-' + room.round),
        0
      );
      break;
    case 'history':
      openStep(history[b.dataset.id], 0);
      break;
    case 'back':
      openStep(replay.entry, replay.index - 1);
      break;
    case 'forward':
      if (replay.index + 1 === replay.entry.review.length) return run('review');
      openStep(replay.entry, replay.index + 1);
      break;
    case 'retry':
      openStep(replay.entry, replay.index, false);
      break;
    case 'solo':
      await solo();
      break;
    case 'friends':
      friends();
      break;
    case 'help':
      rules();
      break;
    case 'settings':
      settings();
      break;
    case 'actions':
      movesLog();
      break;
    case 'new':
      save('name', $('nickname').value.trim() || '我');
      await solo(Number($('level').value));
      break;
    case 'create':
    case 'join': {
      const name = $('nickname').value.trim() || '玩家';
      save('name', name);
      const code = $('code').value.trim().toUpperCase();
      if (op === 'join' && !/^[A-Z2-9]{6}$/.test(code)) throw Error('请输入六位房间号');
      await enter(op, {
        level: Number($('level').value),
        seconds: Number($('friend-seconds').value),
        name,
        code,
        offset: $('seat').value ? Number($('seat').value) : null,
      });
      window.history.replaceState(null, '', location.pathname);
      break;
    }
    case 'copy': {
      const link = location.origin + '/#join=' + room.code;
      try {
        await navigator.clipboard.writeText(link);
        toast('邀请链接已复制');
      } catch {
        modal('邀请好友', '<input aria-label="邀请链接" id="link" readonly value="' + esc(link) + '">');
        $('link').select();
      }
      break;
    }
    case 'leave':
      modal(
        '离开牌桌？',
        '<p>' +
          (room.solo ? '本局进度将不再保留。' : '对局中离开将由 AI 接替你的座位。') +
          '</p>' +
          btn('quit', '确认离开', 'danger')
      );
      break;
    case 'quit':
      await api('leave', auth);
      dialog.close();
      forget();
      break;
    case 'start':
    case 'next':
      await command(op);
      break;
    case 'exchange':
      await command('act', { action: room.phase, cards: selected });
      break;
    case 'lock':
      if (choices.length) return declare(choices, lock);
      if (selected.length && selected.length <= 10) lock(freeGroup(selected.slice()));
      break;
    case 'undo':
      replaceLayout(true);
      break;
    case 'sort':
      setLayout(natural(state().hand, level()));
      break;
    case 'arrange':
      return arrange();
    case 'modes':
      modal(
        '理牌策略',
        '<div class="stack">' +
          Object.entries(modeName)
            .map(([m, name]) =>
              btn(
                'mode',
                name +
                  '<small>' +
                  {
                    balanced: '兼顾手数和牌力',
                    fewest: '优先减少出牌手数',
                    control: '优先保留炸弹和同花顺',
                  }[m] +
                  '</small>',
                m === mode ? 'tint' : '',
                false,
                'data-mode="' + m + '"'
              )
            )
            .join('') +
          '</div>'
      );
      break;
    case 'mode':
      mode = b.dataset.mode;
      save('mode', mode);
      dialog.close();
      return arrange();
    case 'hint':
      return hint();
    case 'pass':
      return play(null);
    case 'play':
      return declare(
        choices.filter((p) => beats(p, state().top)),
        play
      );
  }
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-do]');
  if (b) {
    run(b.dataset.do, b).catch(fail);
    return;
  }
  const label = e.target.closest('[data-group-btn]');
  if (label) {
    if (!manual || e.detail === 0) selectGroup(+label.dataset.groupBtn);
    return;
  }
  const c = e.target.closest('[data-card]');
  if (c && e.detail === 0) toggleCard(+c.dataset.card);
  else if (e.target.closest('.felt') || e.target.classList.contains('desk')) clearSelection();
});
document.addEventListener('change', (e) => {
  if (e.target.id === 'pace') {
    save('pace', Number(e.target.value));
    command('pace', { pace: Number(e.target.value) }).catch(fail);
  }
  if (e.target.id === 'jump') openStep(replay.entry, Number(e.target.value));
});
window.addEventListener('resize', () => sizes());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) sync();
});
async function boot() {
  const invite = location.hash.match(/^#join=([A-Z2-9]{6})$/i)?.[1];
  if (auth) await sync();
  if (room) listen();
  else if (auth) {
    main.innerHTML = '<div class="blank">正在恢复座位…' + btn('reconnect', '重试') + '</div>';
    listen();
    return;
  } else if (!invite) await solo();
  else render();
  if (invite && room?.code !== invite) friends(invite);
}
window.addEventListener('DOMContentLoaded', () =>
  boot().catch((e) => {
    if (!auth) forget();
    fail(e);
  })
);
