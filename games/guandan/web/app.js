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
  watch: '<path d="M2 12Q6 5 12 5t10 7q-4 7-10 7T2 12Z"/><circle cx="12" cy="12" r="3"/>',
  solo: '<circle cx="12" cy="8" r="4"/><path d="M4.5 21v-1a7.5 6 0 0 1 15 0v1"/>',
  enter: '<path d="M13 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6M3 12h13m-5-5 5 5-5 5"/>',
  expand: '<path d="M9 4H4v5m11-5h5v5M9 20H4v-5m11 5h5v-5"/>',
  shrink: '<path d="M4 9h5V4m11 5h-5V4M4 15h5v5m11-5h-5v5"/>',
  grip: '<path stroke-width="3" d="M9 5h0m0 7h0m0 7h0m6-14h0m0 7h0m0 7h0"/>',
  redo: '<path d="m15 4 6 6-6 6m6-6H10a7 6 0 0 0 0 12"/>',
  manual:
    '<rect x="9" y="3" width="12" height="16" rx="2"/><path d="M5.5 6 2 7.5l4 14 9-2M15 8v6m-3-3h6"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="3.4"/>',
  volume: '<path d="M11 4 5.5 9H2v6h3.5l5.5 5Z M15 8a6 6 0 0 1 0 8 M18 5a10 10 0 0 1 0 14"/>',
  muted: '<path d="M11 4 5.5 9H2v6h3.5l5.5 5Z M16 9l6 6m0-6-6 6"/>',
  resume: '<path d="M6 4v16l13-8z" fill="currentColor"/>',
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
const hub = window.GameHub;
const storePrefix = hub ? 'gd1.' + hub.id + '.' : 'gd1.';
const get = (key, fallback = null, store = localStorage) => {
  try {
    return JSON.parse(store.getItem(storePrefix + key)) ?? fallback;
  } catch {
    return fallback;
  }
};
const save = (key, value, store = localStorage) => {
  try {
    store.setItem(storePrefix + key, JSON.stringify(value));
  } catch {}
};
const displayName = (fallback = '') => hub?.name || get('name', fallback);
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
// All four pips use the same square coordinate system and optical center.
const suitPath = [
  'M12 1a5.2 5.2 0 0 1 4 8.6A5.35 5.35 0 1 1 13.4 17c.35 2.4 1.44 4.37 3.1 6h-9c1.66-1.63 2.75-3.6 3.1-6A5.35 5.35 0 1 1 8 9.6 5.2 5.2 0 0 1 12 1Z',
  'M12 0 21.5 12 12 24 2.5 12Z',
  'M12 22.4C10 20.22 1 13.24 1 7.5 1 1 8.8-.7 12 5.2 15.2-.7 23 1 23 7.5 23 13.24 14 20.22 12 22.4Z',
  'M12 0.6C8.2 5.2 1.4 9 1.4 14a5.35 5.35 0 0 0 9.4 3.4C10.1 20.4 8.8 22 7.3 23.4h9.4c-1.5-1.4-2.8-3-3.5-6a5.35 5.35 0 0 0 9.4-3.4C22.6 9 15.8 5.2 12 .6Z',
];
const pip = (c) =>
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="' +
  suitPath[suit(c)] +
  '"/></svg>';
function face(c, l, as = '', pick = false, exposed = false) {
  const value = rank(c),
    j = value > 14,
    w = wild(c, l);
  const val = j ? (value === 16 ? '大' : '小') : levels[value];
  const content =
    '<span aria-hidden="true"><b>' +
    val +
    '</b><i>' +
    (j ? '王' : pip(c)) +
    '</i></span>' +
    (j ? GDArt.joker(value === 16) : '<em>' + pip(c) + '</em>') +
    (w
      ? '<small>' +
        (as && wildName(as) !== levels[l]
          ? pick
            ? '→' + wildName(as).replace(/[♣♦♥♠]/, '')
            : '作' + wildName(as)
          : '配') +
        '</small>'
      : '');
  const classes =
    'face' +
    (red(c) ? ' red' : '') +
    (w ? ' wild' : '') +
    (j ? ' joker' : '') +
    (value === 10 ? ' ten' : '');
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
    : '<span class="' + classes + '"' + (exposed ? ' data-shown="' + c + '"' : '') +
      ' role="img" aria-label="' + nameOf(c) + '">' + content + '</span>';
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
  if (seatPreview && dialog.contains(seatPreview.form)) stopSeatPreview();
  dialog.className = cls;
  dialog.innerHTML =
    '<div class="dlg-title"><h2 id="title">' +
    title +
    '</h2>' +
    ib('close', 'x', '关闭') +
    '</div>' +
    html;
  if (!dialog.open) dialog.showModal();
  syncUpdateWindow();
  refreshClock();
}
async function api(path, req = {}) {
  const response = await fetch('/api/' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(req),
    signal: AbortSignal.timeout?.(12000),
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 409 && path !== 'partner-layout') sync();
    throw Object.assign(Error(data.error || '操作失败，请重试'), { status: response.status, code: data.code });
  }
  return data;
}
let tab = 'table',
  resumable = null,
  switchingSeat = null,
  room = null,
  auth = get('seat', null, sessionStorage),
  ws = null,
  watching = null;
let busy = false,
  choices = [],
  selected = [],
  groups = [],
  snapshots = [],
  lastHand = '',
  generation = 0,
  checks = 0;
let coach = [],
  hintIndex = 0,
  replay = null,
  savedRound = '',
  mode = get('mode', 'balanced');
let reviewLibrary = [...get('solo-reviews', []), ...get('friend-reviews', [], sessionStorage)]
  .sort((a, b) => b.at - a.at)
  .slice(0, 12);
function storeReviews() {
  save(
    'solo-reviews',
    reviewLibrary.filter((r) => r.solo)
  );
  save(
    'friend-reviews',
    reviewLibrary.filter((r) => !r.solo),
    sessionStorage
  );
}
let tableLayout;
let reviewPause = null;
let beat, lastMessage, retries = 0;
function storeHandLayout() {
  if (tab === 'table' && room?.hand && lastHand === handKey()) {
    save('layout', { code: room.code, round: room.round, phase: room.phase, lastHand, groups,
      delegated: entrusted(room) }, sessionStorage);
  }
}
function preserve() {
  if (!$('rack') || !state()?.hand || lastHand !== handKey()) return;
  const saved = { groups, snapshots, redoStack, lastHand, code: room?.code, round: room?.round };
  if (tab === 'table') tableLayout = saved;
}
function restore(layout) {
  resetCards();
  if (tab === 'table' && entrusted(room)) return;
  if (!layout || !state()?.hand || layout.lastHand !== handKey()) return;
  if (tab === 'table' && (layout.code !== room.code || layout.round !== room.round)) return;
  ({ groups, snapshots, redoStack, lastHand } = layout);
}
const modeName = { balanced: '均衡', fewest: '手数优先', control: '保留炸弹' };
const state = () => (tab === 'table' ? room : replay);
const level = () => state().level;
const entrusted = (r) => Boolean(r?.autoplay?.[r.me]);
const canDelegate = (r) => !r?.partner_view && ['tribute', 'return', 'play', 'round_end'].includes(r?.phase);
const own = () => room && room.turn === room.me && !entrusted(room);
const exchanging = (r) => r?.phase === 'tribute' || r?.phase === 'return';
const pickingGift = () => tab === 'table' && exchanging(room) && !manual;
const canExchange = () => pickingGift() && own() && !room.paused &&
  selected.length === 1 && room.options.includes(selected[0]);
const isEnd = (r) => r?.phase?.endsWith('_end');
const instant = () =>
  get('motion', true) === false || matchMedia('(prefers-reduced-motion:reduce)').matches;
function authData(x = {}) {
  return { ...auth, seq: room?.seq, ...x };
}
function closeFeed() {
  clearInterval(beat);
  clearTimeout(watching);
  if (ws) {
    ws.onclose = null;
    ws.onmessage = null;
    ws.close();
    ws = null;
    syncUpdateWindow();
  }
}
function interrupted(lost) {
  $('connection').hidden = !lost;
  if (!lost) retries = 0;
  syncUpdateWindow();
}
function listen() {
  closeFeed();
  if (!auth) return;
  const conn = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  ws = conn;
  lastMessage = Date.now();
  beat = setInterval(() => {
    if (Date.now() - lastMessage > 14000) {
      closeFeed();
      interrupted(true);
      listen();
    } else if (conn.readyState === WebSocket.OPEN) conn.send('ping');
  }, 5000);
  conn.onopen = () => {
    if (conn === ws) conn.send(JSON.stringify(auth));
  };
  conn.onmessage = (e) => {
    if (conn !== ws) return;
    lastMessage = Date.now();
    if (e.data !== 'pong') receive(JSON.parse(e.data));
    interrupted(false);
  };
  conn.onclose = (event) => {
    if (conn !== ws || !auth) return;
    if (event.code === 4410) return idleRoom();
    if (event.code === 4411) {
      forget();
      return modal('管理员已关闭房间', afterRoomClosed());
    }
    clearInterval(beat);
    interrupted(true);
    watching = setTimeout(async () => {
      await sync();
      if (conn === ws) listen();
    }, Math.min(8000, 900 * 2 ** retries++));
  };
}
async function sync() {
  const key = auth;
  if (!key) return;
  try {
    const data = await api('state', key);
    if (key === auth) {
      receive(data);
      interrupted(false);
    }
  } catch (e) {
    if (key !== auth) return;
    if (roomExpired(e)) return idleRoom();
    if (/房间不存在|失效|移出房间|重新登录/.test(e.message) || e.status === 401) {
      forget();
      if (hub?.guest) expiredInvite(e.message);
      else toast(e.message);
    } else interrupted(true);
  }
}
function afterRoomClosed() {
  return hub?.guest ? btn('logout', '返回登录', 'primary') :
    btn('close', hub ? '返回掼蛋' : '返回大厅', 'primary');
}
function expiredInvite(message) {
  modal('无法进入房间', '<p>' + esc(message) + '</p>' + afterRoomClosed());
}
function roomExpired(error) {
  // Older servers sent only the localized message.
  return error.code === 'room_idle' || (!error.code && /房间已?闲置/.test(error.message));
}
function idleRoom() {
  forget();
  modal('房间已关闭', '<p>房间已连续 30 分钟没有活动。</p>' + afterRoomClosed());
}
function forget() {
  closeFeed();
  interrupted(false);
  dialog.close();
  resumable = null;
  switchingSeat = null;
  auth = null;
  reviewPause = null;
  room = null;
  save('seat', null, sessionStorage);
  save('layout', null, sessionStorage);
  tab = 'table';
  replay = null;
  tableLayout = null;
  resetCards();
  render();
}
async function enter(route, req) {
  if (busy) return;
  if (hub && room?.solo) {
    switchingSeat = { route, req, token: auth.token };
    const target = req.solo ? '重新开局' : route === 'join' ? '加入房间 ' + req.code : '创建好友房';
    modal('结束当前人机对战？', '<p>' + esc(target) +
      '后，当前对局的进度不会保留。</p><div class="inline end">' +
      btn('close', '取消') + btn('switch-seat', '确认结束', 'danger') + '</div>');
    return;
  }
  busy = true;
  syncUpdateWindow();
  let res;
  try {
    res = await api(route, req);
  } catch (e) {
    if (route === 'join' && /房主已变更|座位已有人/.test(e.message)) {
      if (!joinForm() && !room && tab === 'table') {
        entryMode = 'join';
        render();
        $('code').value = req.code;
      }
      const form = joinForm();
      if (form?.querySelector('#code').value === req.code) {
        resetSeat(form, e.message.includes('房主') ? '房主已变更' : '座位已有人');
        drawMap();
      }
    }
    if (hub && route === 'join' && e.code === 'name_taken') {
      // A table alias resolves a duplicate seat without mutating the account.
      if (!joinForm()) {
        entryMode = 'join';
        render();
      }
      $('code').value = req.code;
      $('seat').value = req.offset ?? '';
      if (!$('nickname')) {
        const rows = $('code').closest('.form-rows');
        rows.insertAdjacentHTML('afterbegin', '<label>本桌昵称<input id="nickname" maxlength="10" autocomplete="off"></label>');
      }
      const alias = $('nickname');
      alias.value = req.name || displayName();
      alias.setAttribute('aria-invalid', 'true');
      alias.focus();
      alias.select();
      drawMap();
    }
    if (hub && !auth && /请先离开当前牌桌|你已经有一间房/.test(e.message)) {
      dialog.close();
      await boot();
    }
    throw e;
  } finally {
    busy = false;
    if (!res) syncUpdateWindow();
  }
  const old = auth;
  stopSeatPreview();
  closeFeed();
  if (old && old.token !== res.token) api('leave', old).catch(() => {});
  auth = { token: res.token, code: res.state.code };
  reviewPause = null;
  save('seat', auth, sessionStorage);
  if (!req.solo) {
    if (route === 'create') save('friend-seconds', req.seconds);
    if (!hub) save('name', req.name);
  }
  clearJoinLink();
  tab = 'table';
  room = null;
  resetCards();
  dialog.close();
  receive(res.state);
  listen();
}
async function solo(l = 2, name = hub ? '' : displayName('我')) {
  await enter('create', {
    name,
    level: l,
    solo: true,
    pace: get('pace', 850),
    seconds: get('seconds', 0),
  });
}
async function command(route, fields = {}) {
  if (busy) return;
  busy = true;
  syncUpdateWindow();
  const key = auth;
  try {
    const data = await api(route, authData(fields));
    delete data.removed_user;
    if (key === auth) receive(data);
  } catch (e) {
    if (!roomExpired(e)) throw e;
    if (key === auth) idleRoom();
  } finally {
    busy = false;
    syncUpdateWindow();
  }
}
function receive(data) {
  if (!auth || auth.code !== data.code || room?.seq > data.seq) return;
  if (tableUpdates.follow(data)) return;
  dealRituals.reconcile(data);
  if (room?.seq === data.seq && room.partner_view &&
      data.partner_view?.revision > (room.partner_view.revision || 0)) {
    room.partner_view = data.partner_view;
    if (tab === 'table') showObservedCards();
    return;
  }
  syncClock(data);
  if (room?.seq === data.seq) {
    // Preview activity must not invalidate a host action or reset the clock selector.
    if (room.phase === 'lobby' && data.selection_seq > (room.selection_seq ?? 0)) {
      room.selecting = data.selecting;
      room.selection_seq = data.selection_seq;
      const map = main.querySelector('.waiting .seat-map');
      if (map) map.innerHTML = waitingMap(room);
      if (dialog.open && $('roster')) refreshSlot('roster', roster(room));
    }
    return;
  }
  const old = room;
  if (
    old?.phase === 'play' &&
    old.turn === old.me &&
    data.round === old.round &&
    data.events?.[old.events.length]?.seat === old.me &&
    tab === 'table' &&
    lastHand === handKey()
  ) {
    const saved = get('decision-layouts', {}, sessionStorage);
    const key = old.code + '-' + old.round;
    const steps = saved.key === key ? saved.steps : {};
    steps[old.events.length] = groups;
    save('decision-layouts', { key, steps }, sessionStorage);
  }
  room = data;
  const delegationChanged = entrusted(old) !== entrusted(room);
  if (delegationChanged) tableLayout = null;
  if (data.lobby_expiring && !old?.lobby_expiring && (tab !== 'table' || dialog.open))
    toast('房间即将关闭，请在房间内点「继续等待」');
  if (dialog.open && dialog.querySelector('#roster')) {
    if (old?.phase === 'lobby' && room.phase !== 'lobby') dialog.close();
    else refreshSlot('roster', roster(room));
  }
  if (data.events?.length > old?.events?.length && old.round === room.round) {
    const timedOut = data.events.slice(old.events.length).filter((e) => e.timeout);
    const late = timedOut.find((e) => e.seat === room.me) || timedOut[0];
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
  const returning = tab !== 'table';
  if (returning) {
    const nextDeal = isEnd(old) && old.round !== data.round;
    if (!isEnd(data) && data.phase !== 'lobby' &&
        (nextDeal || (!data.solo && own() && (old?.turn !== data.me || entrusted(old))))) {
      dialog.close();
      leavePreview();
      tab = 'table';
      reviewPause = null;
      replay = null;
      restore(tableLayout);
      if (!nextDeal) toast('轮到你了');
    } else {
      if (!replay && isEnd(data) && !isEnd(old)) render();
      else nav();
      return;
    }
  }
  if (
    dialog.open &&
    (expiredDialog(old, room) ||
      (delegationChanged && dialog.matches('.declare,.plan-sheet,.flush-picker')) ||
      (dialog.classList.contains('flush-picker') && !eqCards(old.hand, room.hand)) ||
      (dialog.classList.contains('plan-sheet') &&
        (old?.round !== room.round ||
          old?.phase !== room.phase ||
          old?.paused !== room.paused ||
          !eqCards(old.hand, room.hand) ||
          (room.seconds && room.turn === room.me && old.turn !== room.turn))))
  ) {
    leavePreview();
    generation++;
    dialog.close();
  }
  if (old?.round !== room.round || old?.phase === 'lobby' || old?.phase === 'ritual' ||
      (room.partner_view && !old?.partner_view) ||
      (delegationChanged && entrusted(room))) {
    resetCards();
  } else if (delegationChanged) {
    // Reclaim the current hand as shown, without restoring pre-delegation edits.
    tidyInput();
    snapshots = [];
    selected = [];
    choices = [];
    coach = [];
    hintIndex = 0;
    generation++;
    checks++;
  }
  if (gesture && old?.turn === old?.me && room.turn !== room.me) cancelGesture();
  if (
    old?.turn === old?.me &&
    old &&
    (room.phase !== old.phase || room.events?.length !== old.events?.length ||
      (exchanging(old) && room.turn !== old.turn))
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
  const hadLayout =
    !old &&
    get('layout', null, sessionStorage)?.code === room.code &&
    get('layout', null, sessionStorage)?.round === room.round;
  render(returning ? undefined : old);
  refreshPlan();
  // Deal once, before the exchange. A return or the first lead must not
  // overwrite an arrangement made while the other players were choosing.
  const firstHand =
    (room.phase === 'play' || exchanging(room)) &&
    (old?.round !== room.round || old?.phase === 'lobby' || old?.phase === 'ritual') &&
    room.hand.length >= 26 &&
    !room.events.some((e) => e.action === 'play');
  const initial = get('deal-mode', 'rank');
  if (
    firstHand &&
    !entrusted(room) &&
    modeName[initial] &&
    !room.paused &&
    !manual &&
    !dialog.open &&
    !selected.length &&
    !groups.some((g) => g.kind !== 'rank') &&
    !hadLayout
  ) {
    arrange(false, initial, true).catch(fail);
  }
  queuePass();
}
function currentReview() {
  return reviewLibrary.find((e) => e.key === room.code + '-' + room.round) ?? room;
}
function archive(data) {
  const key = data.code + '-' + data.round;
  if (savedRound === key) return;
  savedRound = key;
  const entry = { ...data, key, at: Date.now() };
  delete entry.hand;
  const saved = get('decision-layouts', {}, sessionStorage);
  if (saved.key === key) entry.layouts = saved.steps;
  reviewLibrary = [entry, ...reviewLibrary.filter((e) => e.key !== key)].slice(0, 12);
  storeReviews();
}
const header = document.querySelector('#game > header');
const liveTools = header.querySelector('.head');
const tabs = [...liveTools.querySelectorAll('nav button')];
async function beforeNavigate(destination) {
  if (busy) return false;
  if (!room) return true;
  const live = room.phase !== 'lobby' && room.phase !== 'match_end';
  const guestExit = hub.guest && destination === 'logout';
  if (!live && !guestExit) return true;
  if (room.solo) {
    if (!room.paused) await command('pause', { paused: true, round: room.round });
    return !room || room.paused || isEnd(room);
  }
  const seat = auth;
  const label = {
    home: '返回大厅', account: '打开账号设置', history: '查看战绩',
    codes: '管理邀请码', admin: '打开管理页', logout: '退出登录',
  }[destination] || '离开页面';
  const message = guestExit ? '退出后将释放座位。' :
    '牌局将继续。离线 1 分钟后由 AI 托管，座位保留 5 分钟。';
  modal(label + '？', '<p>' + message + '</p><div class="inline end">' +
    btn('close', '取消') + btn('confirm-navigation', label, guestExit ? 'danger' : 'primary') + '</div>');
  dialog.returnValue = '';
  const confirmed = await new Promise(resolve => {
    dialog.addEventListener('close', function done() {
      if (dialog.open) return;
      dialog.removeEventListener('close', done);
      resolve(dialog.returnValue === 'navigate');
    });
  });
  if (!confirmed || auth !== seat) return false;
  if (guestExit) {
    await api('leave', seat);
    forget();
  }
  return true;
}
function mountDock() {
  const help = liveTools.querySelector('[data-do=help]');
  // At the table the fixed 16:9 canvas owns its scoreboard and live controls.
  // All other screens use the same navigation as the rest of GameDock.
  liveTools.hidden = true;
  header.after(liveTools);
  header.classList.remove('game-header');
  liveTools.querySelector('.brand').remove();
  liveTools.querySelector('nav').append(tabs[1].cloneNode(true));
  help.after(help.cloneNode(true));
  help.classList.remove('ic');
  document.body.classList.add('hosted');
  hub.mountHeader({host:header, nav:tabs, tools:[help], title:'掼蛋', beforeNavigate});
  window.addEventListener('gamedock:profile', drawMap);
}
// The table version vote owns a settlement until the room agrees to switch.
// A platform refresh must never compete with it or with a pending deal.
function syncUpdateWindow() {
  if (!window.GameHub?.setUpdateWindow) return;
  const online = navigator.onLine && $('connection').hidden &&
    (!room || ws?.readyState === WebSocket.OPEN);
  // A rounded display of 2s can mean only 1.01s left. Reserve time for
  // the 100ms clock tick before the final 1.5s of the server countdown.
  const next = nextDealSeconds(room, true);
  const ready = !room || ((room.phase === 'lobby' || isEnd(room)) &&
    !room.update?.version && !room.ready?.some(Boolean) && (next == null || next > 1.6));
  window.GameHub.setUpdateWindow(online && ready && tab === 'table' &&
    !busy && !dialog.open && !tableUpdates.replacing);
}
function nav() {
  syncUpdateWindow();
  if (hub) {
    header.hidden = main.classList.contains('at-table');
    liveTools.hidden = !header.hidden;
  }
  tabs[0].textContent = !room ? (hub ? '牌桌' : '大厅') : room.phase === 'lobby' ? '好友房' : '牌桌';
  document.body.classList.toggle('in-lobby', tab === 'table' && (!room || room.phase === 'lobby'));
  for (const el of tabs) {
    el.classList.toggle('active', el.dataset.do === tab);
    if (el.dataset.do === tab) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  }
  $('friends').hidden = !room || room.phase === 'lobby';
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
  hintIndex = 0;
  choices = [];
  generation++;
  checks++;
}
function handKey() {
  return [tab, level(), ...state().hand].join('-');
}
function validPiles(layout) {
  return Array.isArray(layout) &&
    layout.every((g) => Array.isArray(g?.cards) && g.cards.length > 0 && g.cards.length <= 10);
}
function coversHand(layout, hand) {
  return validPiles(layout) && eqCards(hand, layout.flatMap((g) => g.cards));
}
// The server chooses the actual groups, including wild-card assignments.
// Keep intact piles in place and fill any gaps with the newly formed ones.
function positionedGroups(plan, previous) {
  const available = plan.slice();
  const kept = previous.map(g => {
    const index = available.findIndex(p => p.kind === g.kind && p.high === g.high && eqCards(p.cards, g.cards));
    return index < 0 ? null : available.splice(index, 1)[0];
  });
  return kept.map(g => g ?? available.shift()).filter(Boolean).concat(available);
}
function syncHand(previous) {
  const h = state().hand,
    k = handKey();
  if (k === lastHand) return;
  const saved = tab === 'table' ? get('layout', null, sessionStorage) : null;
  const sameDeal = saved && saved.code === room.code && saved.round === room.round;
  let fromExchange;
  if (tab === 'table' && !entrusted(room) && h.length >= 26 &&
      !room.events.some((e) => e.action === 'play' && e.seat === room.me)) {
    if (exchanging(previous) && previous.round === room.round && coversHand(groups, previous.hand))
      fromExchange = groups;
    else if (sameDeal && exchanging(saved) && !saved.delegated && validPiles(saved.groups))
      fromExchange = saved.groups;
  }
  const wasEditing = manual;
  const redo = redoStack;
  tidyInput();
  const old = groups.flatMap((g) => g.cards);
  if (tab === 'table' && entrusted(room) && coversHand(room.autoplay_groups, h)) {
    // A few plays may have completed during a reconnect. A saved pile
    // contributes only its position if it is still in the current plan.
    const prior = !old.length && sameDeal && saved.delegated && validPiles(saved.groups)
      ? saved.groups
      : groups;
    groups = positionedGroups(room.autoplay_groups, prior);
  } else if (fromExchange) {
    groups = exchangeLayout(fromExchange, h);
    redoStack = redo.map((layout) => exchangeLayout(layout, h));
    manual = wasEditing && exchanging(room);
  } else if (old.length > h.length && h.every((c) => old.includes(c))) {
    groups = groups
      .flatMap((g) => {
        const cards = g.cards.filter((c) => h.includes(c));
        return cards.length === g.cards.length ? [g] : natural(cards, level());
      })
      .filter((g) => g.cards.length);
  } else {
    const layout =
      tab === 'review'
        ? replay.entry.layouts?.[replay.entry.review[replay.index].index]
        : sameDeal && saved.lastHand === k
          ? saved.groups
          : null;
    groups = coversHand(layout, h) ? layout : natural(h, level());
  }
  lastHand = k;
  generation++;
  storeHandLayout();
  checks++;
  snapshots = fromExchange ? snapshots.map((layout) => exchangeLayout(layout, h)) : [];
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
  if (tab === 'table' && room?.partner_view) return;
  reflectSelection(gesture?.preview ?? selected);
  if ($('hand-tools')) refreshSlot('hand-tools', tools());
  if ($('controls')) refreshSlot('controls', controls());
  main.querySelector('.desk')?.classList.toggle('manual', manual);
}
const places = ['头游', '二游', '三游', '末游'];
function seatLabel(i, r) {
  const pos = (i + 4 - r.me) % 4;
  const finish = r.finish.indexOf(i);
  const report = r.reports?.[i];
  const status =
    r.phase === 'ritual' ? '' : finish >= 0 ? places[finish] : pos === 0 ? r.hand.length + ' 张' : report ? '报 ' + report : '';
  return (
    '<div class="seat-meta"><strong>' +
    (disconnected(r, i) ? '<small class="disconnected">离线</small>' :
      (r.partner_view ? pos === 0 : pos === 2) ? '<small>对家</small>' : '') +
    (r.partner_view && pos === 2 ? '我' : esc(r.names[i])) +
    '</strong>' +
    (pos === 0 && r.autoplay?.[i] && !isEnd(r) && finish < 0 ? '<small class="delegated">托管</small>' : '') +
    (status
      ? '<span class="' + (finish >= 0 ? 'place' : pos ? 'report' : 'mine') + '">' + status + '</span>'
      : '') +
    '</div>'
  );
}
function seatInfo(i, r, hero = false, cue = '') {
  const active = !isEnd(r) && i === r.turn;
  const pos = (i + 4 - r.me) % 4,
    n = r.finish.indexOf(i);
  return (
    '<div class="player p' +
    pos +
    (active ? ' turn' : '') +
    (hero ? ' hero' : '') +
    '">' +
    (hero
      ? ''
      : '<div class="backs' +
        (n >= 0 ? ' out-of-play' : '') +
        '" aria-hidden="true"><i></i><i></i>' +
        (r.autoplay?.[i] && n < 0 ? '<b class="auto-seat">AI</b>' : '') + '</div>') +
    (hero ? '' : seatLabel(i, r)) + cue +
    (active
      ? '<div class="timing">' + clockFace(r) + (r.humans[i] && !r.autoplay?.[i] ? '<b id="clock-value"></b>' : '') + '</div>'
      : '') +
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
// The two entries are the owners of cards 53 and 107. Older records only
// identify one player, which is not enough to decide who held the second card.
function resistanceOwners(e) {
  const seats = e?.jokers;
  if (e?.action !== 'resist' || !Array.isArray(seats) || seats.length !== 2) return [];
  return seats.every((s) => Number.isInteger(s) && s >= 0 && s < 4) ? seats : [];
}
function resistanceLabel(e, name, [a, b] = resistanceOwners(e)) {
  if (a === undefined) return name(e.seat);
  return a === b ? name(a) + '亮出两张大王' : name(a) + '、' + name(b) + '各亮一张大王';
}
function resistanceScene(r, e, lead) {
  const name = (seat) => seat === r.me ? '你' : esc(r.names[seat]);
  const owners = resistanceOwners(e);
  if (!owners.length) return '<div class="center">' + name(e.seat) + ' 抗贡 · ' + lead + '</div>';
  const cards = owners.map((seat, i) => {
    const id = i ? 107 : 53;
    return '<div class="resist-card" aria-hidden="true" data-holder="' + seat +
      '" data-joker="' + id + '">' + face(id, r.level) + '</div>';
  });
  // Keep each reveal on its own side of the table as seen by this viewer.
  const firstPos = (owners[0] + 4 - r.me) % 4;
  const swap = owners[0] !== owners[1] && (firstPos === 1 || firstPos === 2);
  if (swap) cards.reverse();
  return '<div class="resistance" role="status">' + cards[0] +
    '<div class="resist-message"><strong>抗贡</strong><span>' +
    resistanceLabel(e, name, swap ? [...owners].reverse() : owners) +
    '</span><span>' + lead + '</span></div>' + cards[1] + '</div>';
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
        (active && r.top && (n >= 3 || r.top.wild_as.length)
          ? '<div class="lead-tag">' +
            label(r.top, r.level) +
            (r.top.wild_as.length ? ' · 配 ' + r.top.wild_as.map(wildName).join(' / ') : '') +
            '</div>'
          : '') +
        '</div>'
      );
    })
    .join('');
  const leading = r.turn === r.me && !r.partner_view;
  const t = leading ? (entrusted(r) ? 'AI 代你' : '你') : esc(r.names[r.turn]);
  const title = r.phase === 'tribute' ? '进贡' : r.phase === 'return' ? '还贡' : !r.top ? '领出' : '';
  const last = r.events.at(-1);
  const lead = leading && !entrusted(r) ? '请你先出' : t + '领出';
  const empty = !hands || !r.top;
  return (
    '<section class="felt" aria-label="牌桌">' +
    [1, 2, 3].map((offset) => seatInfo((r.me + offset) % 4, r)).join('') +
    (empty && r.phase === 'play'
      ? last?.action === 'resist'
        ? resistanceScene(r, last, lead)
        : '<div class="center"><div>' + (last?.action === 'wind' ? '接风 · ' : '') + lead + '</div></div>'
      : '') +
    hands +
    (title && r.phase !== 'play'
      ? '<div class="center exchanging">' + t + ' · ' + title + '</div>'
      : '') +
    '</section>'
  );
}
function teamName(r, team) {
  return team === r.me % 2 ? '我方' : '对方';
}
function levelSide(r) {
  if (r.level_team === null) return '双方';
  // Older recordings did not store the side on lead.
  return r.level_team === 0 || r.level_team === 1 ? teamName(r, r.level_team) : '';
}
function mountainCount(r, team) {
  const count = r.mountain?.[team];
  return [1, 2, 3].includes(count) ? count : 0;
}
// The grade in levels may already have changed at settlement. Only the
// recorded attempt belongs to this deal, including in saved replays.
function activeMountain(r) {
  if (r.level !== 14) return 0;
  if (r.level_team === null) return r.mountain?.[0] === 1 && r.mountain?.[1] === 1 ? 1 : 0;
  return r.level_team === 0 || r.level_team === 1 ? mountainCount(r, r.level_team) : 0;
}
function reviewGrade(r, stacked = false) {
  const attempt = activeMountain(r);
  const grade = levelSide(r) + '打 ' + levels[r.level];
  if (!attempt) return grade;
  const sub = '翻山 ' + attempt + '/3';
  return grade + (stacked ? '<small>' + sub + '</small>' : ' · ' + sub);
}
function mountainResult(r) {
  const attempt = activeMountain(r);
  if (r.phase === 'match_end') return (attempt ? '第 ' + attempt + ' 次' : '') + '翻山成功';
  if (!attempt) return '';
  return levelSide(r) + '第 ' + attempt + ' 次翻山失败' +
    (attempt === 3 && r.levels[r.level_team] === 2 ? '，退回 2' : '');
}
function scoreboard(r) {
  const us = r.me % 2;
  const attempt = activeMountain(r);
  const others = attempt ? (r.level_team === null ? [] : [1 - r.level_team]) : [us, 1 - us];
  const teamScore = (team) => {
    const paused = team !== r.level_team && r.level_team != null && r.levels[team] === 14
      ? mountainCount(r, team) : 0;
    return '<span>' + teamName(r, team) + ' <b>' + levels[r.levels[team]] + '</b>' +
      (paused ? '<small title="轮到' + teamName(r, team) + '打 A 时继续">' +
        (attempt ? '暂停 ' : '翻山暂停 ') + paused + '/3</small>' : '') +
      '</span>';
  };
  return (
    '<div class="score"><span class="level" title="红心 ' +
    levels[r.level] +
    ' 为逢人配">' +
    levelSide(r) + '打 <b>' +
    levels[r.level] +
    '</b>' +
    (attempt ? '<small>翻山 ' + attempt + '/3</small>' : '') +
    '</span>' +
    (others.length ? '<span class="teams">' + others.map(teamScore).join('') + '</span>' : '') +
    '<span class="deal-no">第 ' +
    r.round +
    ' 副</span></div>'
  );
}
function fullscreenButton() {
  if (!document.fullscreenEnabled) return '';
  return document.fullscreenElement
    ? ib('fullscreen', 'shrink', '退出全屏')
    : ib('fullscreen', 'expand', '全屏');
}
async function showTable() {
  try {
    if (document.fullscreenElement) {
      if (matchMedia('(orientation:landscape)').matches) await document.exitFullscreen();
      else await screen.orientation.lock('landscape');
      return;
    }
    await document.documentElement.requestFullscreen();
    if (matchMedia('(pointer:coarse)').matches && screen.orientation?.lock)
      await screen.orientation.lock('landscape');
  } catch {
    if (matchMedia('(orientation:portrait)').matches) toast('请将设备横过来');
    else if (!document.fullscreenElement) toast('此浏览器暂不支持全屏');
  }
}
$('rotate').querySelector('button').hidden = !document.fullscreenEnabled;
document.addEventListener('fullscreenchange', () => {
  const el = $('live-bar').querySelector('[data-do=fullscreen]');
  if (el) el.outerHTML = fullscreenButton();
});
function table() {
  const r = room;
  if (!r) return lobby();
  if (r.phase === 'lobby') return waiting(r);
  const intro = r.phase === 'ritual';
  const h =
    '<div class="bar gamebar">' +
    scoreboard(r) +
    '<div class="inline">' +
    dealRituals.buttons(r) +
    (canDelegate(r)
      ? btn('autoplay', entrusted(r) ? '取消托管' : 'AI 托管', 'auto-toggle', r.paused,
          'aria-pressed="' + entrusted(r) + '"')
      : '') +
    (r.owner === r.me && !isEnd(r) && !intro ? paceSelect('pace', r.pace) : '') +
    (r.solo && !intro && r.phase !== 'match_end'
      ? ib('pause', r.paused ? 'resume' : 'pause', r.paused ? '继续对局' : '暂停对局')
      : '') +
    (intro ? '' : ib('actions', 'list', '出牌记录')) +
    (tableMusic.available(r) ? tableMusic.button() : '') +
    fullscreenButton() +
    ib('settings', 'menu', '牌桌设置') +
    '</div></div>';
  const bar = $('live-bar');
  if (!bar.querySelector('.gamebar')) bar.lastMarkup = null;
  refreshSlot('live-bar', h);
  tableMusic.position();
  if (intro) return dealRituals.scene(r);
  if (isEnd(r)) return settled(r);
  return '';
}
let entryMode = hub?.guest ? 'join' : 'solo';
const speeds = [
  [1300, '慢速'],
  [850, '标准'],
  [440, '快速'],
  [150, '极速'],
];
function paceSelect(id, value) {
  return (
    '<select id="' +
    id +
    '" aria-label="出牌速度">' +
    speeds
      .map(
        ([ms, name]) =>
          '<option value="' + ms + '"' + (ms === value ? ' selected' : '') + '>' + name + '</option>'
      )
      .join('') +
    '</select>'
  );
}
function listingControl(r) {
  if (!hub || hub.guest || (r && r.me !== r.owner)) return '';
  return '<label class="listing-control">在大厅公开<input type="checkbox" role="switch" ' +
    (r ? 'data-list-room' : 'id="list-room"') + (!r || r.listed ? ' checked' : '') + '></label>';
}
function lobbyForm(mode, code = '', name = displayName(), inDialog = false) {
  const join = mode === 'join';
  const soloMode = mode === 'solo';
  const fields = soloMode
    ? '<label>起始级牌' +
      levelSelect(get('start-level', 2)) +
      '</label>' +
      '<label>出牌时限' +
      clockSelect(get('seconds', 0), 'solo-seconds') +
      '</label>' +
      '<label>出牌速度' +
      paceSelect('solo-pace', get('pace', 850)) +
      '</label><label>发牌后理牌' +
      dealMode() +
      '</label>'
    : (hub ? '' : '<label>昵称<input id="nickname" maxlength="10" placeholder="玩家" autocomplete="nickname" value="' +
      esc(name) + '"></label>') +
      (join
        ? '<label>房间号<input id="code" placeholder="6 位房间号" maxlength="6" autocomplete="off" autocapitalize="characters" value="' +
          esc(hub?.room || code) +
          '"' + (hub?.guest ? ' readonly' : '') + '></label>' +
          '<label>座位<select id="seat" aria-label="座位"><option value="">自动入座</option><option value="2">房主对家</option><option value="1">房主下家</option><option value="3">房主上家</option></select></label>'
        : '<label>起始级牌' +
          levelSelect(2) +
          '</label><label>出牌时限' +
          clockSelect(get('friend-seconds', 30), 'friend-seconds') +
          '</label>' + listingControl());
  return (
    (join && inDialog ? '<div class="seat-map" id="setup-table">' + joinMap() + '</div>' : '') +
    '<div class="form-rows">' +
    fields +
    '</div>' +
    btn(mode, soloMode ? '开始对战' : join ? '加入房间' : '创建房间', 'primary launch')
  );
}
function entryTabs(mode, inDialog) {
  if (hub?.guest) return '<h2>加入好友房</h2>';
  const labels = [
    ['solo', 'solo', '人机对战'],
    ['create', 'players', '创建房间'],
    ['join', 'enter', '加入房间'],
  ];
  return (
    '<div class="entry-modes" role="group" aria-label="对战方式">' +
    labels
      .slice(inDialog ? 1 : 0)
      .map(([op, glyph, text]) =>
        btn(
          'entry',
          icon(glyph) + text,
          '',
          false,
          'data-entry="' + op + '" aria-pressed="' + (op === mode) + '"'
        )
      )
      .join('') +
    '</div>'
  );
}
function positionMap(variant, l, name = '') {
  if (variant === 'join') return joinMap();
  const slice = [0, 1, 2, 3]
    .map((i) => {
      return (
        '<div class="chair c' +
        i +
        '">' +
        (i === 0
          ? '<strong>' + (esc(name.trim()) || (variant === 'solo' ? '我' : '房主')) + '</strong>'
          : (variant === 'solo'
              ? '<div class="backs" aria-hidden="true"><i></i><i></i></div>'
              : icon('solo')) +
            '<span>' +
            seatLabels[i] +
            (variant === 'solo' ? ' · Bot ' + i : '') +
            '</span>') +
        '</div>'
      );
    })
    .join('');
  return slice + mapRank(l);
}
function mapRank(l) {
  const heart = (l - 2) * 4 + 2;
  return '<div class="map-level" aria-label="打 ' + levels[l] + '">' + face(heart, l) + '</div>';
}
const seatLabels = ['房主', '下家', '对家', '上家'];
const selectingLabel = (n) => n > 1 ? n + ' 人在选' : n ? '选座中' : '';
function joinMap() {
  return '<div class="chair c0"><span>房主</span><strong></strong></div>' +
    [1, 2, 3].map((i) => btn('pick-seat', '<span>' + seatLabels[i] + '</span><strong></strong>',
      'chair c' + i, false, 'data-position="' + i + '" aria-pressed="false"')).join('') +
    btn('pick-seat', '自动入座', 'map-level', false, 'data-position="" aria-pressed="true"');
}
function joinForm() {
  const select = (dialog.open && dialog.querySelector('#seat')) || main.querySelector('#seat');
  return select?.closest('.entry-form');
}
function resetSeat(form, reason) {
  const select = form.querySelector('#seat');
  let notice = select.querySelector('[hidden]');
  if (!notice) {
    notice = new Option('', '');
    notice.hidden = notice.disabled = true;
    select.add(notice);
  }
  notice.textContent = reason + '，请重选';
  notice.selected = true;
  form.querySelector('.launch').disabled = true;
}
function paintSeats(preview) {
  const { form, state, error } = preview;
  const select = form.querySelector('#seat');
  const map = form.closest('.portal,dialog').querySelector('#setup-table');
  const invalid = select.selectedOptions[0]?.hidden;
  const owner = state?.owner ?? 0;
  const host = map.querySelector('.c0');
  const name = state?.names[owner] || '';
  host.querySelector('strong').textContent = host.title = name;
  host.classList.toggle('occupied', !!name);
  for (const i of [1, 2, 3]) {
    const seat = (owner + i) % 4;
    const chosen = Number(select.value) === i;
    const who = state?.names[seat];
    // Account for an input made while the previous choice is still in flight.
    const n = state ? state.selecting[seat] - Number(state.choice === seat) + Number(chosen) : 0;
    const status = who || selectingLabel(n);
    const button = map.querySelector('.c' + i);
    button.disabled = !!who;
    button.classList.toggle('occupied', !!who);
    button.classList.toggle('selecting', !who && n > 0);
    button.setAttribute('aria-pressed', String(chosen));
    if (button.title !== status) button.querySelector('strong').textContent = button.title = status;
    const option = select.querySelector('[value="' + i + '"]');
    option.disabled = !!who;
    const label = '房主' + seatLabels[i] + (status ? ' · ' + status : '');
    if (option.textContent !== label) option.textContent = label;
  }
  map.querySelector('.map-level').setAttribute('aria-pressed', String(!select.value && !invalid));
  const join = form.querySelector('.launch');
  const full = state?.names?.every(Boolean);
  const stale = error && preview.listing != null;
  join.dataset.do = stale ? 'home' : 'join';
  join.disabled = !stale && !!(invalid || error || full || !navigator.onLine ||
    (preview.valid && preview.offset && !preview.connected));
  join.textContent = stale ? '返回大厅重新选择' : error || (full ? '房间已满' : '加入房间');
}

// Watching a lobby never changes the live game socket, even when the invite
// is opened in a dialog over a solo deal.
let seatPreview = null;
function stopSeatPreview() {
  if (!seatPreview) return;
  const { socket, timer } = seatPreview;
  seatPreview = null;
  clearTimeout(timer);
  if (!socket) return;
  socket.onopen = socket.onclose = socket.onmessage = null;
  socket.close();
}
function connectSeats(p) {
  if (p !== seatPreview || !p.form.isConnected || p.error || p.socket || !navigator.onLine) return;
  clearTimeout(p.timer);
  const socket = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  p.socket = socket;
  socket.onopen = () => socket.send(JSON.stringify({
    action: 'preview', code: p.code, listing: p.listing, offset: p.offset, preview_owner: p.form.previewOwner,
  }));
  socket.onmessage = (event) => {
    if (p !== seatPreview || event.data === 'pong') return;
    const state = JSON.parse(event.data);
    if (state.error) {
      p.error = state.error;
      if (p.listing != null) toast(state.error);
      p.state = null;
      paintSeats(p);
      socket.close();
      return;
    }
    if (state.code !== p.code || state.phase !== 'lobby') return;
    const changed = p.form.previewOwner != null && state.owner !== p.form.previewOwner;
    const taken = p.offset && state.names[(state.owner + p.offset) % 4];
    const revoked = p.confirmed && state.choice == null;
    p.form.previewOwner = state.owner;
    p.state = state;
    p.connected = true;
    p.retries = 0;
    if (changed || taken || revoked) {
      resetSeat(p.form, changed ? '房主已变更' : taken ? '座位已有人' : '选座已变更');
      p.offset = null;
      if (state.choice != null) socket.send(JSON.stringify({ offset: null }));
    }
    p.confirmed = !!p.offset && state.choice === (state.owner + p.offset) % 4;
    paintSeats(p);
  };
  socket.onclose = () => {
    p.socket = null;
    if (p !== seatPreview || p.error) return;
    p.connected = false;
    paintSeats(p);
    p.timer = setTimeout(() => connectSeats(p), Math.min(8000, 700 * 2 ** p.retries++));
  };
}
function watchSeats(form) {
  const code = form.querySelector('#code').value;
  const select = form.querySelector('#seat');
  const valid = /^[A-Z2-9]{6}$/.test(code);
  if (valid && form.previewCode !== code) {
    if (form.previewCode) select.value = '';
    form.previewCode = code;
    form.previewOwner = undefined;
  }
  const offset = Number(select.value) || null;
  if (seatPreview?.form !== form || seatPreview.code !== code) {
    stopSeatPreview();
    seatPreview = { form, code, valid, listing: requestedListing(code), offset, retries: 0 };
    if (valid) connectSeats(seatPreview);
  } else if (offset !== seatPreview.offset) {
    seatPreview.offset = offset;
    seatPreview.confirmed = false;
    if (seatPreview.socket?.readyState === WebSocket.OPEN)
      seatPreview.socket.send(JSON.stringify({ offset, preview_owner: form.previewOwner }));
  }
  paintSeats(seatPreview);
}
function drawMap() {
  const form = joinForm();
  const panel = main.querySelector('#setup-table');
  if (form) {
    if (panel && !panel.querySelector('[data-position]')) panel.innerHTML = joinMap();
    watchSeats(form);
    return;
  }
  stopSeatPreview();
  if (panel) panel.innerHTML = positionMap(entryMode, Number($('level')?.value), $('nickname')?.value || displayName());
}
function lobby() {
  if (resumable) {
    const other = requestedRoom();
    const current = resumable.solo ? '人机对战' : '好友房 ' + esc(resumable.code);
    return '<section class="resume-seat"><h2>' + current + '</h2>' +
      (other ? '<p>加入房间 ' + esc(other) + ' 前，请先离开当前牌桌。</p>' : '') +
      '<div class="inline">' + btn('leave', resumable.solo ? '结束本局' : '离开房间', 'danger') +
      btn('resume-seat', resumable.solo ? '继续本局' : '回到座位', 'primary') + '</div></section>';
  }
  return (
    '<section class="portal" aria-label="掼蛋"><div class="seat-map" id="setup-table">' +
    positionMap(entryMode, entryMode === 'solo' ? get('start-level', 2) : 2, displayName()) +
    '</div><div class="setup">' +
    entryTabs(entryMode, false) +
    '<div class="entry-form">' +
    lobbyForm(entryMode) +
    '</div></div></section>'
  );
}
function switchEntry(b) {
  const mode = b.dataset.entry;
  const pane = b.closest('.portal, dialog');
  if (b.getAttribute('aria-pressed') === 'true') return;
  const prev = pane.querySelector('[aria-pressed=true][data-entry]');
  const fields = pane.querySelector('.entry-form');
  const saved = (pane.drafts ??= {});
  saved[prev.dataset.entry] = Object.fromEntries(
    Array.from(fields.querySelectorAll('select,input'), (el) => [el.id, el.type === 'checkbox' ? el.checked : el.value])
  );
  if (!hub && fields.querySelector('#nickname')) saved.name = fields.querySelector('#nickname').value;
  if (pane !== dialog) entryMode = mode;
  for (const opt of pane.querySelectorAll('[data-entry]'))
    opt.setAttribute('aria-pressed', String(opt === b));
  fields.innerHTML = lobbyForm(mode, saved.join?.code, saved.name, pane === dialog);
  const listing = fields.querySelector('#list-room');
  if (listing) listing.checked = saved.create?.['list-room'] ?? true;
  for (const el of fields.querySelectorAll('select'))
    if (saved[mode]?.[el.id] != null) el.value = saved[mode][el.id];
  drawMap();
  if (mode === 'join') pane.querySelector('#code').focus();
}
function cleanCode(value) {
  return (value.match(/#join=([A-Z2-9]{6})/i)?.[1] || value)
    .replace(/[\s-]/g, '')
    .toUpperCase()
    .slice(0, 6);
}
document.addEventListener('paste', (e) => {
  if (e.target.id !== 'code' || e.target.readOnly || !e.clipboardData) return;
  e.preventDefault();
  e.target.value = cleanCode(e.clipboardData.getData('text'));
  e.target.dispatchEvent(new Event('input', { bubbles: true }));
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'code') {
    e.target.value = cleanCode(e.target.value);
    if (e.target.value !== requestedRoom()) clearJoinLink();
    if (hub) $('nickname')?.closest('label').remove();
  }
  if (e.target.id === 'nickname') e.target.removeAttribute('aria-invalid');
  if (['code', 'seat'].includes(e.target.id) ||
      (e.target.closest('.portal') && ['nickname', 'level'].includes(e.target.id))) drawMap();
});
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.key !== 'Enter' || e.repeat || !e.target.matches('.entry-form input:not([type=checkbox])')) return;
  e.preventDefault();
  e.target.closest('.entry-form').querySelector('.launch')?.click();
});
function disconnected(r, i) {
  return r.humans?.[i] && r.online?.[i] === false;
}
function canInvite(r) {
  return !hub?.guest && r.phase === 'lobby' && r.humans.includes(false);
}
function waitingMap(r) {
  const seat = (offset) => {
    const i = (offset + r.me) % 4;
    const name = r.names[i];
    const selecting = selectingLabel(r.selecting?.[i]);
    return (
      '<div class="chair c' +
      offset +
      (name ? ' occupied' : selecting ? ' selecting' : '') +
      '"><span>' +
      ['我', '下家', '对家', '上家'][offset] +
      (disconnected(r, i) ? ' · 离线' : i === r.owner ? ' · 房主' : '') +
      '</span><strong>' +
      (name ? esc(name) : selecting || '空位') +
      '</strong></div>'
    );
  };
  return [0, 1, 2, 3].map(seat).join('') + mapRank(r.level);
}
function waiting(r) {
  const host = r.owner === r.me;
  return (
    '<section class="portal waiting" aria-label="好友房">' +
    '<div class="seat-map">' +
    waitingMap(r) +
    '</div>' +
    '<div class="entry-form"><div class="form-rows">' +
    '<div class="invite"><strong>' +
    r.code +
    '</strong>' +
    (canInvite(r) ? btn('copy', '复制邀请链接', 'quiet') : '') +
    '</div>' +
    (r.lobby_expiring ? '<div class="idle-warning">房间即将关闭' + btn('extend', '继续等待', 'quiet') + '</div>' : '') +
    '<label>出牌时限' +
    (host ? clockSelect(r.seconds) : '<b>' + (r.seconds ? '倒计时 ' + r.seconds + ' 秒' : '不限时') + '</b>') +
    '</label>' +
    listingControl(r) +
    (r.rituals ? '<div class="before-deal">发牌前' + dealRituals.buttons(r) + '</div>' : '') +
    '<div class="room-line">' +
    btn('friends', host ? '管理房间' : '房间成员', 'quiet') +
    btn('leave', '离开房间', 'quiet danger') +
    '</div></div>' +
    (host ? btn('start', r.humans.includes(false) ? 'AI 补位并开局' : '开始对战', 'primary launch') :
      '<div class="waiting-note">等待房主开局</div>') +
    '</div></section>'
  );
}
function finishPlace(r, seat) {
  const index = r.finish.indexOf(seat);
  return index < 0 ? '双下' : places[index];
}
function arrangedRemainder(r, seat, width) {
  const hand = r.end_hands[seat];
  if (!hand.length) return '';
  const plan = r.end_groups[seat];
  // Each complete play owns a separate strip. Tighten the overlap equally
  // across the whole hand before narrowing the last card of each strip.
  const n = hand.length, piles = plan.length;
  const gap = Math.min(0.75, width / (n * 3.5));
  const usable = width - (piles - 1) * gap;
  const spread = Math.min(2.25, Math.max(Math.min(1.45, usable / n), (usable - piles * 3.5) / Math.max(1, n - piles)));
  const tail = Math.min(3.5, (usable - (n - piles) * spread) / piles);
  const size = Math.min(1.4375, Math.min(spread, tail) * 0.735);
  return '<div class="remaining" style="--strip-gap:' + gap + 'rem;--tail:' + tail +
    'rem;--stride:' + spread + 'rem;--pip-size:' + size + 'rem">' +
    plan.map((p) => {
      let nextWild = 0;
      const assigned = p.wild_as.map(wildName).filter((v) => v !== levels[r.level]);
      const kind = p.kind === 'single' ? '' : types[p.kind];
      const as = assigned.length ? '配' + assigned.join('、') : '';
      const full = as ? kind + ' · ' + as : kind;
      const space = tail + (p.cards.length - 1) * spread;
      const caption = as && space < full.length - 0.5 ? as : full;
      const font = Math.min(1, space / Math.max(1, caption.length));
      const strip = p.cards.map((id) =>
        face(id, r.level, wild(id, r.level) ? p.wild_as[nextWild++] : '', false, true)
      ).join('');
      const title = label(p, r.level) + (assigned.length ? ' · 配' + assigned.join('、') : '');
      return '<div class="end-set" data-kind="' + esc(p.kind) + '" title="' + esc(title) +
        '"><div class="small-cards">' + strip + '</div><small style="font-size:' +
        font + 'rem">' + esc(caption) + '</small></div>';
    }).join('') + '</div>';
}
function endSeat(r, offset) {
  const i = (r.me + offset) % 4;
  const cards = r.end_hands[i];
  const last = r.events.at(-1);
  const winningPlay = !cards.length && last?.seat === i && last.action === 'play' ? last.play : null;
  const info = cards.length ? '余 ' + cards.length + ' 张' : winningPlay ? '最后一手' : '';
  const who = ['你', '下家', '对家', '上家'][offset];
  const label = offset ? esc(r.names[i]) : '你';
  return (
    '<div class="end-seat side-' + offset + '" data-seat="' + i + '" aria-label="' + who + '">' +
    '<div class="end-name">' +
    (offset === 2 ? '<span>对家</span>' : '') +
    '<strong>' + label + '</strong><b>' + finishPlace(r, i) + '</b>' +
    (info ? '<span>' + info + '</span>' : '') +
    (r.ready?.[i] && offset ? '<span class="seat-ready">已准备</span>' : '') +
    '</div>' +
    (cards.length
      ? arrangedRemainder(r, i, offset % 2 ? 36.5 : 71)
      : winningPlay
        ? '<div class="small-cards last-play" style="--n:' + winningPlay.cards.length + '">' +
          faces(winningPlay, r.level) + '</div>'
        : '') +
    '</div>'
  );
}
function matchBoard(r) {
  const us = r.me % 2;
  return (
    '<section class="results" aria-label="全场成绩"><div class="final-card">' +
    '<span>' + mountainResult(r) + ' · 共 ' + r.round + ' 副</span><h1>' + teamName(r, r.winner) + '获胜</h1>' +
    '<div class="final-teams">' +
    [us, 1 - us].map((team) =>
      '<div><strong>' + (team === us ? '我方' : '对方') + '　' + levels[r.levels[team]] + '</strong>' +
      [team, team + 2].sort((a, b) => r.finish.indexOf(a) - r.finish.indexOf(b))
        .map((i) => '<div><span>' + esc(r.names[i]) + '</span><b>' + finishPlace(r, i) + '</b></div>').join('') +
      '</div>').join('') +
    '</div><div class="controlbar">' +
    btn('reveal-end', '查看余牌') + btn('thisReview', '四家回放') +
    btn('finish', hub?.guest ? '离开房间' : hub ? '返回掼蛋' : '返回大厅', 'primary') +
    '</div></div></section>'
  );
}
let viewedFinal = '';
function nextDealButton(r) {
  const timer = nextDealClock(r);
  if (r.solo && r.paused) return btn('pause', '继续' + timer, 'primary');
  const ready = r.ready?.[r.me];
  const label = r.paused ? '已暂停' : ready ? '已准备' : '下一副';
  return btn('next', label + timer, 'primary', ready || r.paused,
    !r.solo && !ready ? 'title="全员准备后可提前发牌"' : '');
}
function settled(r) {
  const final = r.phase === 'match_end';
  if (final && viewedFinal !== r.code + '-' + r.round) return matchBoard(r);
  const result = mountainResult(r);
  return (
    '<section class="round-showdown" aria-label="本副亮牌">' +
    [2, 3, 1, 0].map((pos) => endSeat(r, pos)).join('') +
    '<div class="round-note">' + teamName(r, r.winner) + (r.finish.length === 2 ? '双上' : '胜') +
    (result ? '　·　' + result : '') +
    (final ? '' : '　·　下一副' + teamName(r, r.winner) + '打 <b>' + levels[r.levels[r.winner]] + '</b>') +
    '</div><div class="controlbar">' +
    btn('thisReview', '四家回放') +
    btn('focus-review', '出牌对比', '', !r.review.length) +
    tableUpdates.entry(r) +
    (final ? btn('final', '全场成绩', 'primary') : nextDealButton(r)) +
    '</div></section>'
  );
}
// Change only the camera. The viewer keeps their own token, room actions,
// team, score and replay. No watched card enters their editable layout.
function showObservedCards(previous = []) {
  const rack = $('rack');
  const { hand, layout: order, groups: plan } = room.partner_view;
  let layout;
  if (coversHand(plan, hand)) layout = order ? plan : positionedGroups(plan, previous);
  else if (order) layout = order.map(cards => ({ ...freeGroup(cards), locked: false }));
  else if (previous.length && hand.every(id => previous.some(p => p.cards.includes(id)))) {
    // Keep intact piles in place while the other client commits the new order.
    layout = previous.flatMap(p => {
      const kept = p.cards.filter(id => hand.includes(id));
      return kept.length === p.cards.length ? p : natural(kept, room.level);
    });
  } else layout = natural(hand, room.level);
  rack.observed = layout;
  rack.innerHTML = layout.map((g, i) => pileMarkup(g, i, true)).join('');
  layoutHand();
}
function watchPartner(old, previousField) {
  const { seat, hand } = room.partner_view;
  const view = { ...room, me: seat, hand };
  const previous = $('rack')?.observed || [];
  const watch = '<span class="watching" role="status">' + icon('watch') + '观战中</span>';
  main.innerHTML = stage(view, old) +
    '<section class="desk watching-partner" data-seat="' + seat + '">' +
    '<div class="decision">' + seatInfo(seat, view, true) +
    '<div class="controlbar">' + watch + '</div></div>' +
    '<div id="rack" class="rack" role="group" aria-label="对家手牌"></div>' +
    '<div class="dock">' + seatLabel(seat, view) + '</div></section>' +
    (room.paused ? pauseCover() : '');
  showObservedCards(previous);
  refreshClock();
  if (!room.paused && !instant()) animateTurn(old, old?.partner_view ? previousField : null, seat);
}
function pauseCover() {
  return '<div class="pause-cover"><strong>已暂停</strong>' +
    btn('pause', icon('resume') + '继续对局', 'primary') +
    (canDelegate(room) && entrusted(room) ? btn('autoplay', '取消托管') : '') + '</div>';
}
function render(old) {
  tableMusic.sync();
  if (tableUpdates.follow(room)) return;
  if (seatPreview && !seatPreview.form.closest('dialog')) stopSeatPreview();
  const oldRack = $('rack');
  const previousField = main.querySelector('.felt');
  const keepRack =
    oldRack &&
    old &&
    tab === 'table' &&
    !isEnd(room) &&
    room.phase === old.phase &&
    !room.paused &&
    !old.paused &&
    room.hand &&
    lastHand === handKey();
  if (!keepRack) cancelGesture();
  const studying = tab === 'review' && !!replay;
  main.classList.toggle(
    'at-table',
    studying || (tab === 'table' && !!room && room.phase !== 'lobby')
  );
  document.body.classList.toggle('in-review', studying);
  const playing = main.classList.contains('at-table');
  document.body.classList.toggle('playing', playing);
  if (!playing) $('live-bar').replaceChildren();

  nav();
  main.removeAttribute('aria-busy');
  if (studying && replay.allSeats) {
    main.innerHTML = fourSeatView(replay);
    return;
  }
  if (tab === 'review' && !replay) {
    main.innerHTML = library();
    return;
  }
  let content = tab === 'review' ? reviewTop() : table();
  if (tab === 'table' && room?.phase === 'ritual') {
    main.innerHTML = content;
    dealRituals.play(room);
    return;
  }
  if (tab === 'table' && (!room || room.phase === 'lobby' || isEnd(room))) {
    main.innerHTML = content;
    if (!room && main.querySelector('#seat')) drawMap();
    tableUpdates.present();
    return;
  }
  if (tab === 'table' && room.partner_view) return watchPartner(old, previousField);
  syncHand(old);
  if (tab === 'table') shareLayout();
  if (tab === 'table') content += stage(room, old);
  content +=
    '<section class="desk"><div class="decision">' +
    (tab === 'table' ? seatInfo(room.me, room, true) : '') +
    '<div class="controlbar" id="controls">' +
    controls() +
    '</div></div>' +
    rack() +
    '<div class="dock">' +
    (tab === 'table' ? seatLabel(room.me, room) : reviewDock(replay)) +
    '<div id="hand-tools" class="inline">' +
    tools() +
    '</div></div></section>';

  if (tab === 'table' && room.paused) content += pauseCover();
  if (keepRack) {
    const next = document.createElement('template');
    next.innerHTML = content;
    const desk = main.querySelector('.desk');
    const nextDesk = next.content.querySelector('.desk');
    desk.querySelector('.hero').replaceWith(nextDesk.querySelector('.hero'));
    desk.querySelector('.dock .seat-meta').replaceWith(nextDesk.querySelector('.dock .seat-meta'));
    nextDesk.remove();
    for (const el of [...main.children]) if (el !== desk) el.remove();
    desk.before(next.content);
  } else main.innerHTML = content;
  layoutHand();
  mark();
  if (keepRack && gesture?.preview) reflectSelection(gesture.preview);
  if (tab === 'table') {
    main.querySelector('.desk').inert = !!room.paused || entrusted(room);
    refreshClock();
  }
  if (tab === 'table' && !room.paused && !instant()) animateTurn(old, previousField);
}
function revealResistance(field) {
  for (const el of field.querySelectorAll('.resist-card')) {
    const pos = (Number(el.dataset.holder) + 4 - room.me) % 4;
    const source = pos ? field.querySelector('.p' + pos + ' .backs') :
      $('rack').querySelector('[data-card="' + el.dataset.joker + '"]') || $('rack');
    const a = source.getBoundingClientRect(), b = el.getBoundingClientRect();
    const dx = (a.left + a.right - b.left - b.right) / 2;
    const dy = (a.top + a.bottom - b.top - b.bottom) / 2;
    el.animate([
      { opacity: 0, transform: `translate(${dx}px, ${dy}px) scale(.56) rotateY(70deg)` },
      { opacity: 1, offset: .38 },
      { opacity: 1, transform: 'translate(0, 0) scale(1) rotateY(0deg)' },
    ], { id: 'resist', duration: 340, easing: 'cubic-bezier(.18,.68,.32,1)' });
  }
}
// No input is queued behind motion. Even at the fastest speed a play settles
// before the next AI seat can act.
function animateTurn(old, previousField, bottom = room.me) {
  const field = main.querySelector('.felt');
  if (!old || old.round !== room.round || old.phase === 'ritual') {
    if (room.events.some((e) => e.action === 'play')) return;
    if (room.events[0]?.action === 'resist') {
      if (!old || old.code !== room.code ||
          (old.phase !== 'ritual' && (old.phase !== 'round_end' || old.round + 1 !== room.round))) return;
      revealResistance(field);
    }
    $('rack')
      .querySelectorAll('.group')
      .forEach((g, i) =>
        g.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: 145,
          delay: Math.min(180, i * 12),
          fill: 'backwards',
          id: 'deal',
        })
      );
    return;
  }
  const duration = Math.min(230, room.pace * 0.7);
  const fromSeat = (el, from) => {
    const b = el.getBoundingClientRect();
    return (
      (from.x + from.width / 2 - b.x - b.width / 2) * 0.68 +
      'px ' +
      (from.y + from.height / 2 - b.y - b.height / 2) * 0.68 +
      'px'
    );
  };
  for (const el of field.querySelectorAll('.fresh')) {
    const seat = Number(el.dataset.out);
    const pos = (seat - bottom + 4) % 4;
    const source = pos ? field.querySelector('.p' + pos) : $('rack');
    const pass = el.querySelector('.pass');
    el.animate(
      [
        {
          translate: pass ? '0 .4rem' : fromSeat(el, source.getBoundingClientRect()),
          opacity: 0,
          scale: pass ? 1 : 0.84,
        },
        { translate: '0 0', opacity: el.classList.contains('lead') ? 1 : 0.79, scale: 1 },
      ],
      {
        duration: pass ? duration * 0.6 : duration,
        easing: 'cubic-bezier(.2,.64,.34,1)',
        id: pass ? 'pass' : 'play',
      }
    );
  }
  if (old.top && !room.top && previousField) {
    const center = field.getBoundingClientRect();
    for (const el of previousField.querySelectorAll('.out:has(.face)')) {
      el.querySelector('.lead-tag')?.remove();
      el.classList.remove('fresh');
      el.removeAttribute('data-out');
      el.classList.add('collecting');
      el.setAttribute('aria-hidden', 'true');
      field.append(el);
      const anim = el.animate(
        [{ opacity: 0.65 }, { translate: fromSeat(el, center), scale: 0.7, opacity: 0 }],
        { duration: duration * 0.8, easing: 'ease-in', id: 'collect' }
      );
      anim.onfinish = anim.oncancel = () => el.remove();
    }
    field.querySelector('.center')?.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration,
      delay: duration * 0.5,
      fill: 'backwards',
      id: 'lead',
    });
  }
  for (const i of [1, 2, 3]) {
    const k = (bottom + i) % 4;
    if (
      (room.reports?.[k] && room.reports[k] !== old.reports?.[k]) ||
      (room.finish.includes(k) && !old.finish.includes(k))
    ) {
      field.querySelector('.p' + i + ' .seat-meta span')?.animate(
        [
          { opacity: 0.1, scale: 0.86 },
          { opacity: 1, scale: 1 },
        ],
        { duration: Math.min(room.pace * 0.9, 280), easing: 'ease-out', id: 'report' }
      );
    }
  }
}
// Only a server-confirmed forced pass can be automated. A new state,
// a modal or an active gesture cancels the scheduled action.
let passTimer;
function forcedPass() {
  return (
    tab === 'table' &&
    own() &&
    room.phase === 'play' &&
    room.top &&
    room.can_beat === false &&
    !room.paused
  );
}
function queuePass() {
  clearTimeout(passTimer);
  const current = room;
  const allowed = () =>
    room === current && forcedPass() && get('auto-pass', false) && !dialog.open && !manual;
  if (!allowed()) return;
  passTimer = setTimeout(() => {
    if (!allowed()) return;
    if (gesture || busy) return queuePass();
    play(null).catch(fail);
  }, 620);
}
dialog.addEventListener('close', queuePass);
let resolving = 0;
function selectionLabel(legal, s) {
  if (!selected.length) {
    if (forcedPass()) return get('auto-pass', false) ? '无牌可压 · 自动过牌' : '无牌可压';
    return '';
  }
  if (resolving === checks) return '';
  if (selected.length > 10) return '一次最多出 10 张';
  if (!choices.length) return '所选的牌不能一起出';
  if (legal.length === 1) return label(legal[0], s.level);
  if (legal.length > 1) return '可选 ' + legal.length + ' 种牌型';
  const top = s.top;
  if (top.kind === 'kings') return '没有牌能压过四王炸';
  if (['bomb', 'flush'].includes(top.kind)) return '请出大于' + label(top, s.level) + '的牌';
  if (!choices.some((p) => p.kind === top.kind)) return '请出' + types[top.kind] + '，或出炸弹';
  return '请出大于' + label(top, s.level) + '的牌';
}
function dealMode(id = 'deal-mode') {
  return (
    '<select id="' +
    id +
    '" aria-label="发牌后理牌">' +
    Object.entries({ rank: '按点数', ...modeName })
      .map(
        ([k, name]) =>
          '<option value="' +
          k +
          '" ' +
          (get('deal-mode', 'rank') === k ? 'selected' : '') +
          '>' +
          name +
          '</option>'
      )
      .join('') +
    '</select>'
  );
}
function controls() {
  if (manual) return manualBar();
  const live = tab === 'table',
    s = state();
  if (!live && s.revealed) return reviewActions(s);
  if (live && exchanging(s)) {
    const a = s.phase === 'tribute' ? '进贡' : '还贡';
    return own() ? btn('exchange', a, 'primary', !canExchange()) : '';
  }
  if (live && !own()) return '';
  const legal = choices.filter((p) => beats(p, s.top));
  const hint = coach[hintIndex];
  const suggested = hint && (hint.play ? 'play' : 'pass');
  return (
    '<span class="caption" aria-live="polite">' +
    (hint ? '' : esc(selectionLabel(legal, s))) +
    '</span><div class="inline actions"' +
    (hint ? ' data-hint="' + suggested + '"' : '') +
    '>' +
    (live || s.top ? btn('pass', '过牌', suggested === 'pass' ? 'primary' : 'secondary', !s.top) : '') +
    (live
      ? btn('hint', hint ? (coach.length === 1 ? '收起' : '换一组') : '提示', 'quiet')
      : '') +
    btn('play', legal.length > 1 ? '选牌型' : '出牌', 'primary', !legal.length) +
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
  resolving = cards.length && cards.length <= 10 && !pickingGift() ? ticket : 0;
  choices = [];
  mark();
  if (!resolving) return;
  const data = await api('resolve', { cards, level: level() });
  if (ticket === checks) {
    choices = data;
    resolving = 0;
    mark();
  }
}
function lock(p) {
  const i = groups.findIndex((g) => g.cards.some((c) => p.cards.includes(c)));
  const next = splitAround(p.cards, i, false);
  const j = next.findIndex((g) => eqCards(g.cards, p.cards));
  next[j] = { ...p, locked: true };
  setLayout(next);
}
function declare(arr, fn) {
  arr = arr.filter((p, i) => arr.findIndex((q) => p.kind === q.kind && p.high === q.high) === i);
  if (!arr.length) return;
  if (arr.length === 1) return fn(arr[0]);
  const hint = coach[hintIndex]?.play;
  const preferred = hint || groups.find((g) => g.high && eqCards(g.cards, selected));
  const match = arr.find((p) => p.kind === preferred?.kind && p.high === preferred.high);
  if (match) arr = [match, ...arr.filter((p) => p !== match)];
  modal(
    '选择牌型',
    '<div class="stack">' +
      arr
        .map((p, i) =>
          btn(
            'declare',
            label(p, level()) +
              '<small>' +
              p.wild_as.map(wildName).join(' / ') +
              '</small>' +
              (p === match && !hint ? '<strong>已理牌</strong>' : ''),
            p === match ? 'preferred' : '',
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
function pinFields(pins) {
  return {
    locked: pins.map((g) => g.cards),
    declarations: pins.map((g) => types[g.kind] && Number.isInteger(g.high) ? [g.kind, g.high] : null),
  };
}
function visiblePiles() {
  return {
    layout: groups.filter((g) => !g.locked).map((g) => g.cards),
    ...pinFields(groups.filter((g) => g.locked)),
  };
}
async function play(p) {
  if (tab === 'review') return retryMove(p);
  if (!own() || busy || room.paused) return;
  const fields = p ? { action: 'play', cards: p.cards, kind: p.kind, high: p.high } : { action: 'pass' };
  await command('act', { ...fields, ...visiblePiles() });
}
// Highlight the exact IDs used by the server to compute the remainder.
async function hint() {
  const r = room;
  if (coach.length === 1) return choose([]);
  if (coach.length) hintIndex = (hintIndex + 1) % coach.length;
  else {
    const before = checks,
      layout = generation;
    const next = await api('hint', authData(visiblePiles()));
    if (
      room !== r ||
      tab !== 'table' ||
      before !== checks ||
      layout !== generation ||
      dialog.open ||
      gesture ||
      manual
    )
      return;
    coach = next.map(({ play }) => ({ play }));
    hintIndex = 0;
  }
  const p = coach[hintIndex]?.play;
  await choose(p ? p.cards.slice() : [], true);
}
function library() {
  return (
    '<div class="bar"><h2>复盘记录</h2>' +
    (room?.phase === 'round_end' && !room.solo ? replayReturn() : '') +
    (reviewLibrary.length ? btn('clear-history', '清空', 'quiet') : '') +
    '</div>' +
    (!reviewLibrary.length
      ? '<section class="panel blank"><h2>暂无复盘记录</h2>' +
        btn('table', room ? '返回牌桌' : hub ? '返回掼蛋' : '返回大厅', 'primary') +
        '</section>'
      : '<div class="panel list">' +
        reviewLibrary
          .map(
            (r) =>
              '<button data-do="history" data-id="' +
              esc(r.key) +
              '"><span><strong>第 ' +
              r.round +
              ' 副 · ' +
              reviewGrade(r) +
              '</strong>' +
              '<small>' +
              new Date(r.at).toLocaleString('zh-CN') +
              ' · ' +
              (r.solo ? '人机对战' : '好友房') +
              '</small></span><span>' +
              r.review.length +
              ' 步</span><b>' +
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
  if (!entry?.review?.length) return toast('这副牌没有可对比的出牌');
  if (!entry.review[index]) return;
  tab = 'review';
  replay = { entry, ...entry.review[index], index, revealed, tried: false };
  resetCards();
  render();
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
function roster(r) {
  const host = r.me === r.owner;
  return [0, 1, 2, 3].map((offset) => {
    const i = (r.me + offset) % 4;
    const manage = host && i !== r.me && r.humans[i];
    const status = disconnected(r, i) ? (r.away[i] && r.autoplay[i] ? '离线托管' : '离线') :
      r.autoplay[i] ? '托管' : i === r.owner ? '房主' : '';
    const attr = 'data-seat="' + i + '"';
    return '<div><span>' + ['我', '下家', '对家', '上家'][offset] +
      '</span><strong>' + (esc(r.names[i]) || selectingLabel(r.selecting?.[i]) || '空位') + '</strong><small>' + status + '</small>' +
      (manage && !disconnected(r, i) ? btn('transfer', '转让', 'quiet', false, attr) : '') +
      (manage && ['lobby', 'round_end'].includes(r.phase) ? btn('kick', '移出', 'quiet danger', false, attr) : '') +
      '</div>';
  }).join('');
}
function friends(code = '') {
  const playing = room && !room.solo;
  dialog.drafts = {};
  modal(
    '好友房',
    playing
      ? '<div class="invite"><strong>' +
          room.code +
          '</strong>' +
          (canInvite(room) ? btn('copy', '复制邀请链接') : '') +
          '</div><div id="roster">' + roster(room) + '</div>' +
          btn('leave', '离开房间', 'danger')
      : entryTabs(code ? 'join' : 'create', true) +
          '<div class="entry-form">' +
          lobbyForm(code ? 'join' : 'create', code, displayName(), true) +
          '</div>' +
          (room ? '<small>进入好友房将离开当前牌桌。</small>' : ''),
    'entry-dialog'
  );
  if (!playing) drawMap();
}
function settings() {
  modal(
    '牌桌设置',
    (main.classList.contains('at-table')
      ? '<div class="inline compact-links">' +
        btn('friends', '好友房') +
        btn('review', '复盘') +
        btn('help', '规则') +
        '</div>'
      : '') +
      (room.solo
        ? '<label class="check">出牌时限' + clockSelect(room.seconds) + '</label>'
        : '<div>出牌时限 · ' + (room.seconds ? room.seconds + ' 秒' : '不限时') + '</div>') +
      '<label class="check">发牌后理牌' +
      dealMode('next-mode') +
      '</label>' +
      '<label class="check">无牌可压时自动过牌<input id="auto-pass" type="checkbox" ' +
      (get('auto-pass', false) ? 'checked' : '') +
      '></label>' +
      '<label class="check">滑动选牌时自动匹配牌型<input id="smart-swipe" type="checkbox" ' +
      (get('smart-swipe', true) ? 'checked' : '') +
      '></label>' +
      '<label class="check">牌桌动画<input id="motion" type="checkbox" ' +
      (get('motion', true) ? 'checked' : '') +
      '></label>' +
      (room.solo ? (hub ? '' : '<label>昵称<input id="nickname" maxlength="10" value="' +
      esc(displayName('我')) + '"></label>') +
      '<div class="bar"><label>起始级牌 ' +
      levelSelect(2) +
      '</label>' +
      btn('new', '重新开局', 'primary') +
      '</div>' : '') + '<hr>' +
      (hub ? '<div class="inline">' + (hub.guest ? '' : btn('home', '返回大厅', 'quiet')) +
        btn('profile', hub.guest ? '游客信息' : '账号设置', 'quiet') + '</div>' : '') +
      btn('leave', room.solo ? '结束本局' : '离开房间', 'danger')
  );
  $('next-mode').onchange = () => save('deal-mode', $('next-mode').value);
  $('auto-pass').onchange = () => {
    save('auto-pass', $('auto-pass').checked);
    mark();
  };
  $('smart-swipe').onchange = () => save('smart-swipe', $('smart-swipe').checked);
  $('motion').onchange = () => {
    save('motion', $('motion').checked);
    nav();
  };
}
function rules() {
  modal(
    '规则与操作',
    '<article><h3>组队与升级</h3><p>你和对家是一队。最先出完牌的人是头游。如果头游的对家是二游、三游或末游，这一队分别升 3、2 或 1 级。下一副打这一队的新级牌。</p>' +
      '<h3>翻山</h3><p>每次打本方的 A 算一次翻山。本方拿到头游且对家不是末游，就赢得全场。三次都没成功，本方退回 2。</p>' +
      '<p>两队分别计次。轮到对方时，本方保留已用次数。从 A 开局时，双方都算第一次翻山。</p>' +
      '<h3>十张报牌</h3><p>手牌剩 10 张或更少时，每次出牌都会显示剩余张数。出完牌后显示名次。</p>' +
      '<h3>理牌与选牌</h3><p>点一张牌选中，再点取消。滑动可连续选牌，往回滑可缩小范围。从已选的牌开始滑动可取消选择。点组名选中整组，点空白处或按 Esc 取消全部选择。</p><p>从空白处拖动可框选。按住 Shift 可从牌面开始框选，按住 Alt 可取消框内的选择。跟牌时，若系统自动调整了牌型，可点「保留原选牌」选回刚才划过的所有牌。</p><p>手动理牌时，把牌拖到另一张上方可叠放，拖到两组之间可单独成组。拖动组名可移动整组，点锁图标可解锁。「一键还原」会解锁所有牌组，按点数重新排列。</p><h3>计时与托管</h3><p>如果设置了出牌时限，每次轮到你时重新计时。超时自动过牌，必须出牌时由 AI 代出。开启「AI 托管」后，下一副仍由 AI 代打。点「取消托管」可随时接手。</p><p>每副结束 10 秒后自动发牌。所有玩家都点「下一副」可提前开始。人机对战时复盘会暂停倒计时。好友房会在发牌时自动返回牌桌。</p>' +
      '<h3>复盘</h3><p>「四家回放」可逐步查看四家手牌。「出牌对比」会先显示实际出牌与 AI 建议不同的第一步。点击牌面可在手牌中找到对应的牌。剩余手数按下方的理牌方案计算。</p>' +
      '<h3>牌型</h3><p>单张、对子、三张、三带二、五张顺子、三连对和钢板（两个相邻点数的三张）。级牌仅次于大小王，组成连牌时按原点数计算。红心级牌可代替除大小王以外的牌。</p>' +
      '<h3>炸弹从大到小</h3><p>四王炸 › 六张及以上炸弹 › 同花顺 › 五张炸弹 › 四张炸弹。</p>' +
      '<h3>接风与进贡</h3><p>最后一手牌没人压过，由还没出完牌的对家接风，先出下一轮。下一副按名次进贡和还贡。进贡方持有两张大王时可以抗贡。</p></article>',
    'wide'
  );
}
function movesLog() {
  const r = tab === 'review' ? reviewScene(replay) : room;
  modal(
    '出牌记录',
    '<div class="log">' +
      (r.events
        .map(
          (e) => e.action === 'resist'
            ? '<div><span>' + resistanceLabel(e, (i) => esc(r.names[i])) +
              '</span><b>抗贡' + (e.to == null ? '' : ' · ' + esc(r.names[e.to]) + '领出') + '</b></div>'
            : '<div><span>' +
            esc(r.names[e.seat]) +
            (e.timeout ? ' · 超时' : e.autoplay ? ' · AI 托管' : '') +
            '</span><b>' +
            ({ wind: '接风', tribute: '进贡', return: '还贡' }[e.action] || '') +
            (e.play ? textPlay(e.play, r.level) : e.action === 'pass' ? '过牌' : '') +
            (e.to != null ? ' → ' + esc(r.names[e.to]) : '') +
            (e.report ? ' · 报 ' + e.report : '') +
            '</b></div>'
        )
        .join('') || '还没有人出牌') +
      '</div>'
  );
  dialog.scrollTop = dialog.scrollHeight;
}

function fail(e) {
  if (roomExpired(e) && hub?.guest) return expiredInvite(e.message);
  if (hub?.guest && /房间不存在|失效|移出房间|重新登录|牌局已经开始/.test(e.message)) return expiredInvite(e.message);
  toast(e.message || '请再试一次');
  if (dialog.open) {
    dialog.querySelector('.problem')?.remove();
    const p = document.createElement('p');
    p.className = 'problem';
    p.textContent = e.message;
    dialog.append(p);
  }
}
// Pause only the live solo countdown. A player who explicitly paused the
// table before opening a replay remains paused on return.
async function pauseForReview() {
  if (tab !== 'table' || room?.phase !== 'round_end' || !room.solo || room.paused) return true;
  if (busy) return false;
  const seat = auth, round = room.round;
  await command('pause', { paused: true, round });
  if (auth !== seat || room?.round !== round || !room.paused) return false;
  reviewPause = { seat, round };
  return true;
}
async function run(op, b) {
  switch (op) {
    case 'extract-flush':
    case 'select-flush':
      return suitFlush.click(op, b);
    case 'cut':
    case 'wash':
      return dealRituals.toggle(op);
    case 'open-update':
      return tableUpdates.present(true);
    case 'confirm-update':
      return tableUpdates.vote('confirm');
    case 'defer-update':
      return tableUpdates.vote('later');
    case 'update-cards':
      dialog.close();
      viewedFinal = room.code + '-' + room.round;
      return render();
    case 'retry-build':
      return location.reload();
    case 'fullscreen':
      return showTable();
    case 'autoplay':
      if (canDelegate(room) && (!room.paused || entrusted(room)))
        await command('autoplay', { round: room.round, enabled: !entrusted(room) });
      break;
    case 'pause':
      if (room.solo) {
        await command('pause', { paused: !room.paused, round: room.round });
      }
      break;
    case 'clear':
      clearSelection();
      break;
    case 'unlock':
      setLayout(groups.map((g, i) => (i === +b.dataset.idx ? { ...g, locked: false } : g)));
      break;
    case 'manual':
      manual = !manual;
      if (!manual || (tab === 'table' && exchanging(room))) clearSelection();
      if (!manual) queuePass();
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
      switchingSeat = null;
      leavePreview();
      dialog.close();
      break;
    case 'reconnect':
      return boot();
    case 'confirm-navigation':
      return dialog.close('navigate');
    case 'home':
      return hub.home();
    case 'profile':
      return hub.account();
    case 'back-history':
      return hub.history();
    case 'logout':
      return hub.logout();
    case 'resume-seat':
      clearJoinLink();
      auth = resumable;
      resumable = null;
      save('seat', auth, sessionStorage);
      return boot();
    case 'transfer':
    case 'kick': {
      const seat = Number(b.dataset.seat);
      const kick = op === 'kick';
      const name = esc(room.names[seat]);
      modal(kick ? '移出 ' + name + '？' : '转让房主给 ' + name + '？',
        (kick && hub ? '<p>该玩家将无法再次加入本房间。</p>' : '') +
        '<div class="inline end">' + btn('friends', '取消') +
        btn('confirm-member', kick ? '确认移出' : '确认转让', kick ? 'danger' : 'primary', false,
          'data-action="' + op + '" data-seat="' + seat + '" data-revision="' + room.seq + '"') + '</div>');
      break;
    }
    case 'confirm-member': {
      const seat = Number(b.dataset.seat);
      const seq = Number(b.dataset.revision);
      // A new guest can have the same seat number after a lobby change.
      if (room.seq !== seq && room.phase === 'lobby') {
        friends();
        return toast('房间已更新，请重新选择');
      }
      await command(b.dataset.action, { seat });
      dialog.close();
      toast(b.dataset.action === 'kick' ? '已移出房间' : '房主已变更');
      break;
    }
    case 'table':
      if (hub && location.hash.startsWith('#replay=')) return window.location.replace(location.pathname);
      if (tab !== 'table') {
        if (reviewPause?.seat === auth && room?.phase === 'round_end' &&
            room.round === reviewPause.round && room.paused) {
          if (busy) return;
          await command('pause', { paused: false, round: room.round });
          if (tab === 'table') return;
        }
        reviewPause = null;
        preserve();
        tab = 'table';
        restore(tableLayout);
        render();
      }
      break;
    case 'review':
      if (room?.phase === 'ritual') return;
      if (replay?.entry?.remote) return hub.history();
      if (!await pauseForReview()) return;
      if (tab === 'table' && room && !isEnd(room) && room.phase !== 'lobby') {
        if (room.solo && !room.paused) await command('pause', { paused: true, round: room.round });
        if (!room.solo && own()) return toast('请先完成当前出牌');
      }
      dialog.close();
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
      reviewLibrary = [];
      storeReviews();
      dialog.close();
      render();
      break;
    case 'thisReview':
      if (await pauseForReview()) openReplay(currentReview());
      break;
    case 'reveal-end':
    case 'final':
      viewedFinal = op === 'reveal-end' ? room.code + '-' + room.round : '';
      render();
      break;
    case 'finish':
      if (room?.phase === 'match_end') {
        await api('leave', auth);
        forget();
        if (hub?.guest) return hub.logout();
      }
      break;
    case 'history':
      openReplay(reviewLibrary.find((r) => r.key === b.dataset.id));
      break;
    case 'four-seats':
      return openReplay(replay.entry, replay.entry.review[replay.index].index + 1);
    case 'analyze':
      return analyzeReplay();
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
    case 'pick-seat':
      if (b.disabled || !joinForm()) break;
      joinForm().querySelector('#seat').value = b.dataset.position;
      drawMap();
      break;
    case 'entry':
      switchEntry(b);
      break;
    case 'solo':
      save('start-level', Number($('level').value));
      save('seconds', Number($('solo-seconds').value));
      save('pace', Number($('solo-pace').value));
      save('deal-mode', $('deal-mode').value);
      return solo(Number($('level').value));
    case 'friends':
      friends();
      break;
    case 'help':
      rules();
      break;
    case 'settings':
      settings();
      break;
    case 'report-music':
      tableMusic.toggle(b);
      break;
    case 'music-mute':
      tableMusic.mute();
      break;
    case 'actions':
      movesLog();
      break;
    case 'new':
      if (!hub) save('name', $('nickname').value.trim() || '我');
      await solo(Number($('level').value));
      break;
    case 'create':
    case 'join': {
      const form = b.closest('.entry-form');
      const alias = form.querySelector('#nickname');
      const name = alias?.value.trim() || '';
      if (hub && alias && !name) {
        alias.focus();
        throw Error('请输入本桌昵称');
      }
      const code = hub?.room || cleanCode(form.querySelector('#code')?.value || '');
      const place = form.querySelector('#seat')?.value;
      if (op === 'join' && !/^[A-Z2-9]{6}$/.test(code)) throw Error('请输入 6 位房间号');
      const fields =
        op === 'join'
          ? { code, listing: requestedListing(code), offset: place ? Number(place) : null, preview_owner: form.previewOwner }
          : {
              listed: form.querySelector('#list-room')?.checked,
              level: Number(form.querySelector('#level').value),
              seconds: Number(form.querySelector('#friend-seconds').value),
            };
      await enter(op, { name, ...fields });
      break;
    }
    case 'switch-seat': {
      const change = switchingSeat;
      if (!change || busy || !room?.solo || change.token !== auth?.token) break;
      busy = true;
      try {
        await api('leave', auth);
      } finally {
        busy = false;
      }
      forget();
      await enter(change.route, change.req);
      break;
    }
    case 'copy': {
      if (!canInvite(room)) break;
      const link = hub ? await hub.invite(room.code) : location.origin + '/#join=' + room.code;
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
        (room || resumable)?.solo ? '结束本局？' : '离开房间？',
        '<p>' +
          ((room || resumable)?.solo ? '本局进度将不再保留。' : room?.phase === 'lobby' ?
            (room.humans.filter(Boolean).length === 1 ? '离开后房间将关闭。' : '离开后将释放你的座位。') :
            '离开后不保留座位。对局中将由 AI 接替。') +
          '</p><div class="inline end">' + btn('close', '取消') +
          btn('quit', '确认离开', 'danger') + '</div>'
      );
      break;
    case 'quit': {
      const pending = resumable;
      try {
        await api('leave', auth || pending);
      } catch (e) {
        if (!roomExpired(e) && !/房间不存在|失效|移出房间/.test(e.message)) throw e;
      }
      forget();
      if (hub?.guest) return hub.logout();
      if (pending) return boot();
      break;
    }
    case 'extend':
    case 'start':
      await command(op);
      break;
    case 'next':
      if (room?.phase === 'round_end' && !room.ready[room.me])
        await command('next', { round: room.round });
      break;
    case 'exchange':
      if (canExchange()) await command('act', { action: room.phase, cards: selected });
      break;
    case 'lock':
      if (choices.length) return declare(choices, lock);
      if (selected.length && selected.length <= 10) lock(freeGroup(selected.slice()));
      break;
    case 'undo':
      replaceLayout(true);
      break;
    case 'reset-hand':
      resetHand();
      break;
    case 'arrange':
      return arrange();
    case 'modes':
      return arrange(true);
    case 'mode':
      return choosePlan(b.dataset.mode);
    case 'recovery':
      return showRecovery(b);
    case 'locate-flush':
      return locateFlush(b);
    case 'apply-plan':
      leavePreview(true);
      dialog.close();
      break;
    case 'restore-selection':
      return restoreSelection();
    case 'residual':
      return seeRemainder(b.dataset.part);
    case 'show-cards': {
      if (replay.residual) seeRemainder('');
      const picked =
        b.dataset.pick === 'best'
          ? replay.entry.advice[replay.index][0].play
          : replay.tried
            ? replay.attempt
            : replay.actual;
      if (picked) {
        const ids = picked.cards;
        return choose(eqCards(ids, selected) ? [] : ids.slice());
      }
      break;
    }
    case 'scene':
      replay.scene = !replay.scene;
      render();
      break;
    case 'difference':
      openStep(replay.entry, Number(b.dataset.step));
      break;
    case 'focus-review': {
      if (await pauseForReview()) {
        const entry = currentReview();
        openStep(entry, comparisonStep(differences(entry)));
      }
      break;
    }
    case 'alternatives':
      alternatives();
      break;
    case 'hint':
      return hint();
    case 'pass':
      if (state().top) return play(null);
      break;
    case 'play':
      return declare(
        choices.filter((p) => beats(p, state().top)),
        play
      );
  }
}
function bindTable() {
  // Register input and layout callbacks only once all deferred scripts are ready.
  dialog.addEventListener('close', syncUpdateWindow);
  dialog.addEventListener('close', () => {
    if (dialog.open || !dialog.querySelector('#seat')) return;
    if (seatPreview && dialog.contains(seatPreview.form)) stopSeatPreview();
    dialog.replaceChildren();
  });
  window.addEventListener('pagehide', stopSeatPreview);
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
    else if (e.target.closest('.felt,.desk') && !e.target.closest('#rack')) clearSelection();
  });
  document.addEventListener('change', (e) => {
    if (e.target.matches('[data-list-room]')) {
      const input = e.target;
      input.disabled = true;
      command('listing', { listed: input.checked }).catch(fail).finally(() => {
        if (!input.isConnected) return;
        input.checked = !!room?.listed;
        input.disabled = false;
      });
    }
    if (e.target.id === 'pace') {
      save('pace', Number(e.target.value));
      command('pace', { pace: Number(e.target.value) }).catch(fail);
    }
    if (e.target.id === 'jump') openStep(replay.entry, Number(e.target.value));
  });
  window.addEventListener('resize', () => {
    cancelGesture();
    layoutHand();
  });
  new ResizeObserver(layoutHand).observe($('game'));
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) sync();
  });
  window.addEventListener('offline', () => {
    syncUpdateWindow();
    if (seatPreview?.socket) seatPreview.socket.close();
    if (!auth) return;
    closeFeed();
    interrupted(true);
  });
  window.addEventListener('online', () => {
    if (seatPreview?.valid) connectSeats(seatPreview);
    if (!auth) return syncUpdateWindow();
    sync();
    listen();
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && joinForm()) drawMap();
    if (e.persisted && auth) {
      sync();
      listen();
    }
  });
}
async function platformReplay(id) {
  // Do not replace a live tab's saved seat or write a downloaded replay to storage.
  auth = null;
  try {
    if (!/^[a-zA-Z0-9_-]{1,96}$/.test(id)) throw Error();
    const response = await fetch('/_hub/replay/' + id, {
      cache: 'no-store', signal: AbortSignal.timeout?.(12000),
      headers: { 'X-Page-Session': hub.revision },
    });
    if (!response.ok) throw Error();
    const { replay: entry } = await response.json();
    if (!entry || entry.views || !Number.isInteger(entry.me) || entry.me < 0 || entry.me > 3 ||
        !Array.isArray(entry.review) || !Array.isArray(entry.advice) || entry.review.length !== entry.advice.length ||
        entry.review.some((step) => step.seat !== entry.me) || !replayFrames(entry)) throw Error();
    openReplay({ ...entry, key: id, remote: true });
  } catch {
    main.removeAttribute('aria-busy');
    main.innerHTML = '<div class="blank">暂时无法查看这副牌' + btn('reconnect', '重试') +
      btn(hub.guest ? 'table' : 'back-history', hub.guest ? '返回掼蛋' : '返回战绩', 'quiet') + '</div>';
  }
}
function requestedRoom() {
  return hub?.room || location.hash.match(/^#join=([A-Z2-9]{6})(?:&|$)/i)?.[1]?.toUpperCase();
}
function requestedListing(code) {
  if (hub && !hub.guest && code && code === requestedRoom())
    return new URLSearchParams(location.hash.slice(1)).get('listing') ?? undefined;
}
function clearJoinLink() {
  if (location.hash.startsWith('#join=')) window.history.replaceState(null, '', location.pathname + location.search);
}
async function boot() {
  if (hub && location.hash.startsWith('#replay=')) return platformReplay(location.hash.slice(8));
  const invite = requestedRoom();
  if (hub) {
    let response;
    try {
      response = await fetch('/api/platform/resume', { signal: AbortSignal.timeout?.(10000) });
      if (!response.ok) throw Error();
    } catch {
      main.removeAttribute('aria-busy');
      main.innerHTML = '<div class="blank">暂时无法连接牌桌' + btn('reconnect', '重试') +
        (hub.guest ? btn('profile', '游客信息', 'quiet') : btn('home', '返回大厅', 'quiet')) + '</div>';
      return;
    }
    const seat = await response.json();
    if (seat.active && auth && seat.token !== auth.token) forget();
    if (seat.active && !auth) {
      resumable = { code: seat.code, token: seat.token, solo: seat.solo };
      if (seat.code === invite) {
        auth = resumable;
        resumable = null;
        save('seat', auth, sessionStorage);
      } else return render();
    }
  }
  if (auth) await sync();
  if (tableUpdates.replacing) return;
  if (room) listen();
  else if (auth) {
    main.innerHTML = '<div class="blank">正在重新连接牌桌…' + btn('reconnect', '重试') + '</div>';
    listen();
    return;
  } else {
    if (invite) entryMode = 'join';
    render();
    if (invite) {
      $('code').value = cleanCode(invite);
      drawMap();
    }
    return;
  }
  if (invite && room?.code === invite) {
    clearJoinLink();
  } else if (invite) {
    if (room.solo) friends(invite);
    else toast('请先离开当前好友房');
  }
}
window.addEventListener('DOMContentLoaded', () => {
  if (hub) mountDock();
  nav();
  bindTable();
  boot().catch((e) => {
    if (!auth) forget();
    fail(e);
  });
});

// Music follows the live room. Both tracks share one playback clock so mute,
// pause and visibility changes also freeze an in-progress crossfade.
const tableMusic = (() => {
  const fade = 1.8;
  const reported = n => Number.isInteger(n) && n >= 1 && n <= 10;
  const available = r => r?.table_music || r?.report_music;
  const silent = () => muted || document.hidden || room?.paused;
  const cache = new Map();
  const tails = new Set();
  let context, master, current, cursor, deal, eligible = false;
  let played = get('music-played', null, sessionStorage);
  let muted = get('music-muted', false);

  // Keep the slider outside the live header. A server refresh must not
  // replace the input while the player has a finger on it.
  let panel, slider;
  let level = Number(get('music-volume', 65));
  if (!(level >= 1 && level <= 100)) level = 65;
  const trigger = () => $('live-bar').querySelector('[data-do=report-music]');
  const speaker = () => icon(muted ? 'muted' : 'volume');
  function button() {
    return btn('report-music', speaker(), 'ic', false,
      'aria-controls="music-volume" aria-label="音乐音量" title="音乐音量" aria-expanded="' +
      Boolean(panel && !panel.hidden) + '"');
  }
  function position() {
    if (!panel || panel.hidden) return;
    const anchor = trigger()?.getBoundingClientRect();
    if (!anchor?.width) return dismiss();
    const box = $('game').getBoundingClientRect();
    const w = panel.offsetWidth;
    const left = anchor.left + (anchor.width - w) / 2 - box.left;
    panel.style.left = Math.max(8, Math.min(left, box.width - w - 8)) + 'px';
    panel.style.top = Math.round(anchor.bottom - box.top + 6) + 'px';
  }
  function dismiss() {
    if (!panel || panel.hidden) return;
    panel.hidden = true;
    trigger()?.setAttribute('aria-expanded', 'false');
  }
  function reflect() {
    const value = muted ? 0 : level;
    const b = panel.querySelector('button');
    b.innerHTML = speaker();
    b.setAttribute('aria-pressed', String(muted));
    b.title = muted ? '取消静音' : '静音';
    slider.value = value;
    slider.setAttribute('aria-valuetext', value + '%');
    slider.style.setProperty('--volume', value + '%');
    const opener = trigger();
    if (opener) opener.innerHTML = speaker();
  }
  function change(value) {
    muted = value === 0;
    if (!muted) {
      level = value;
      save('music-volume', level);
    }
    save('music-muted', muted);
    reflect();
    if (master) master.gain.setTargetAtTime(value / 65, context.currentTime, 0.025);
    sync();
  }
  function toggle(b) {
    if (panel && !panel.hidden) return dismiss();
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'music-volume';
      panel.setAttribute('role', 'group');
      panel.setAttribute('aria-label', '音乐音量');
      panel.innerHTML = btn('music-mute', '', 'ic', false, 'aria-label="静音"') +
        '<input type="range" id="music-slider" min="0" max="100" step="1" aria-label="音乐音量">';
      $('game').append(panel);
      slider = $('music-slider');
      slider.oninput = () => change(slider.valueAsNumber);
    }
    panel.hidden = false;
    reflect();
    b.setAttribute('aria-expanded', 'true');
    position();
    slider.focus({ preventScroll: true });
  }
  const outside = e => {
    if (panel && !panel.hidden && !panel.contains(e.target) && !trigger()?.contains(e.target)) dismiss();
  };
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !panel || panel.hidden) return;
    e.preventDefault();
    e.stopPropagation();
    dismiss();
    trigger()?.focus({ preventScroll: true });
  }, true);
  window.addEventListener('resize', position);
  document.addEventListener('fullscreenchange', position);

  // Schedule on the audio clock. Each ramp can be interrupted at its
  // current value, including when a deal ends during a track change.
  function ramp(param, now, duration, from, to) {
    param.cancelScheduledValues(now);
    param.setValueAtTime(from, now);
    for (let i = 1; i <= 32; i++) {
      const t = i / 32;
      const angle = t * t * (3 - 2 * t) * Math.PI / 2;
      const value = from * Math.cos(angle) + to * Math.sin(angle);
      param.linearRampToValueAtTime(i === 32 ? to : value, now + t * duration);
    }
  }
  function positionAt(voice, time) {
    const { source, start, offset } = voice;
    const pos = offset + Math.max(0, time - start);
    if (!source.loop || pos < source.buffer.duration) return pos;
    const loop = source.buffer.duration - source.loopStart;
    return source.loopStart + (pos - source.loopStart) % loop;
  }
  // Pick a quiet 40 ms window close to the end of the fade. A song with
  // no pauses still reaches silence promptly, even during a loud chorus.
  function releaseTime(voice, now) {
    const buffer = voice.source.buffer;
    const pcm = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    const size = Math.round(buffer.sampleRate * 0.04);
    let best = Infinity, duration = 1.2;
    for (let step = 0; step <= 30; step++) {
      const t = 0.92 + step * 0.02;
      const start = Math.floor(positionAt(voice, now + t - 0.02) * buffer.sampleRate);
      if (start + size > buffer.length) continue;
      let power = 0;
      for (const channel of pcm)
        for (let i = start; i < start + size; i += 4) power += channel[i] ** 2;
      if (power < best) {
        best = power;
        duration = t;
      }
    }
    return duration;
  }
  function fadeOut(now, seconds) {
    const voice = current;
    if (!voice) return;
    current = null;
    if (context.state !== 'running' || silent()) seconds = 0;
    if (seconds) ramp(voice.gain.gain, now, seconds, voice.gain.gain.value, 0);
    if (voice.name === 'table') cursor = positionAt(voice, now + seconds);
    tails.add(voice);
    voice.source.stop(now + seconds);
  }
  function stop() {
    if (current) fadeOut(context.currentTime, releaseTime(current, context.currentTime));
  }
  function close() {
    if (!context) return;
    context.onstatechange = null;
    context.close().catch(() => {});
    context = master = null;
    tails.clear();
  }
  function release(immediate = false) {
    stop();
    for (const entry of cache.values()) entry.request.abort();
    cache.clear();
    deal = cursor = null;
    if (immediate || !tails.size || silent() || context?.state !== 'running') close();
  }
  // Start the fade just before the first audible samples, not on file
  // padding. Keep a short lead-in so that the first attack stays intact.
  function leadIn(buffer) {
    const limit = Math.min(buffer.length / 2, 2 * buffer.sampleRate);
    let first = limit;
    for (let c = 0; c < buffer.numberOfChannels; c++) {
      const data = buffer.getChannelData(c);
      for (let i = 0; i < first; i++) {
        if (Math.abs(data[i]) > 0.004) {
          first = i;
          break;
        }
      }
    }
    return first === limit ? 0 : Math.max(0, first / buffer.sampleRate - 0.04);
  }
  function prepare(name) {
    const prior = cache.get(name);
    if (prior && (!prior.retry || Date.now() < prior.retry)) return prior.buffer;
    const entry = { request: new AbortController() };
    cache.set(name, entry);
    const decoder = context;
    fetch('/media/' + name + '.mp3', { mode: 'same-origin', signal: entry.request.signal })
      .then(response => {
        if (!response.ok) throw new Error('Track unavailable');
        return response.arrayBuffer();
      })
      .then(bytes => decoder.decodeAudioData(bytes))
      .then(buffer => {
        if (cache.get(name) !== entry) return;
        entry.start = leadIn(buffer);
        entry.buffer = buffer;
        sync();
      })
      .catch(() => { entry.retry = Date.now() + 30000; });
  }

  function play(name, buffer, mountain) {
    const now = context.currentTime;
    const source = context.createBufferSource();
    const gain = context.createGain();
    const startAt = cache.get(name).start;
    const offset = name === 'table' && cursor != null ? cursor : startAt;
    const voice = { name, source, gain, start: now, offset };
    source.buffer = buffer;
    source.loop = name === 'table' || mountain;
    if (source.loop) source.loopStart = startAt;
    source.connect(gain).connect(master);
    source.onended = () => {
      if (current === voice) current = null;
      tails.delete(voice);
      source.disconnect();
      gain.disconnect();
      if (!deal && !current && !tails.size && context === source.context) close();
    };
    const attack = current ? fade : 1.2;
    fadeOut(now, fade);
    ramp(gain.gain, now, attack, 0, name === 'table' ? 0.2 : 0.4);
    source.start(now, offset);
    current = voice;
    if (!source.loop) {
      played = deal;
      save('music-played', deal, sessionStorage);
    }
  }

  function open() {
    if (!context) {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return;
      try {
        context = new Audio();
        master = context.createGain();
        master.gain.value = level / 65;
        master.connect(context.destination);
      } catch {
        return;
      }
      context.onstatechange = sync;
    }
    if (context.state !== 'running' && (navigator.userActivation?.hasBeenActive || current))
      context.resume().catch(() => {});
    return context;
  }
  function sync() {
    if (!available(room) || tab !== 'table' || room.phase === 'lobby') dismiss();
    if (!available(room) || room.phase === 'match_end') return release();
    if (tab !== 'table' || room.phase === 'lobby') return stop();
    const next = room.code + '/' + room.round;
    if (next !== deal) {
      if (current?.name === 'report') stop();
      eligible = false;
      deal = next;
    }
    const settled = isEnd(room);
    if (settled && current?.name === 'report') stop();
    // Use the same active attempt as the scoreboard. A team waiting at A
    // while the other side plays a lower grade does not trigger this track.
    const mountain = !!room.report_music && activeMountain(room) > 0;
    const reports = room.reports;
    const playing = room.report_music && room.phase === 'play' && !room.finish?.length;
    if (playing && reports?.length === 4 && reports.every(reported)) eligible = true;
    if (silent()) {
      if (context && context.state !== 'suspended') context.suspend().catch(() => {});
      return;
    }
    // A regular intermission leaves the loop playing without rewinding it.
    if (settled && !current) return;
    const finishedTrack = !mountain && played === deal;
    if (finishedTrack && !current) return;
    if (!open() || settled || finishedTrack) return;
    if (!mountain && playing && reports?.filter(reported).length >= 2) prepare('report');
    const name = mountain || eligible ? 'report' : room.table_music ? 'table' : null;
    if (!name || current?.name === name) return;
    // Keep the table loop audible until the second track is actually decoded.
    const buffer = prepare(name);
    if (buffer && context.state === 'running') play(name, buffer, mountain);
  }

  // A real touch or keypress can unlock audio on browsers that block autoplay.
  function unlock() {
    if (tab !== 'table' || !available(room) || room.phase === 'match_end' || silent()) return;
    const ctx = open();
    if (ctx?.state === 'suspended') ctx.resume().catch(() => {});
    if (ctx && room.phase === 'lobby' && room.table_music) prepare('table');
  }
  for (const event of ['click', 'touchend', 'keydown'])
    document.addEventListener(event, unlock, { capture: true, passive: true });
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pagehide', () => release(true));
  return { available, sync, button, toggle, position, mute: () => change(muted ? level : 0) };
})();
