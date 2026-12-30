'use strict';
// A hand is a partition of physical card IDs. The display never changes their identity.
let manual = false,
  gesture = null,
  swipe = null,
  selectionUndo = null,
  finishMotion = null,
  redoStack = [];
function tidyInput() {
  cancelGesture();
  finishMotion?.();
  swipe = selectionUndo = null;
  manual = false;
  redoStack = [];
}
// Publish committed groups only once a partner has gone out. Never send a
// preview, a selection, drag coordinates or the player's next intended move.
const shareLayout = (() => {
  let sent = '', queued = null, seat = null, sending = false;
  function allowed() {
    if (!auth || tab !== 'table' || room?.phase !== 'play' || !room.hand.length || entrusted(room))
      return false;
    const partner = (room.me + 2) % 4;
    return room.finish.includes(partner) && room.humans[partner] && room.online?.[partner];
  }
  async function flush() {
    if (sending) return;
    sending = true;
    try {
      while (queued && allowed() && seat === auth) {
        const payload = queued;
        queued = null;
        try {
          await api('partner-layout', payload);
        } catch {
          // Winning a trick or leaving the table can retire this hand in flight.
          // A later live snapshot will publish the current layout if needed.
          if (!queued) sent = '';
        }
      }
    } finally {
      sending = false;
    }
  }
  return () => {
    if (!allowed() || !coversHand(groups, room.hand)) {
      sent = '';
      queued = null;
      return;
    }
    const { locked: layout, declarations } = pinFields(groups);
    const signature = JSON.stringify([room.round, layout, declarations]);
    if (seat === auth && sent === signature) return;
    sent = signature;
    seat = auth;
    queued = authData({ round: room.round, layout, declarations });
    flush();
  };
})();
function groupMarkup(g, i) {
  return pileMarkup(g, i, false);
}
function pileMarkup(g, i, observing) {
  const wilds = (g.wild_as || []).map(wildName).filter((v) => v !== levels[level()]);
  const label =
    g.kind === 'rank'
      ? { 1: '单张', 2: '对子', 3: '三张' }[g.cards.length] || '炸弹'
      : types[g.kind] || '自选';
  const title = wilds.length ? label + ' · 配' + wilds.join('·') : label;
  if (observing) {
    let w = 0;
    const cards = g.cards.map(c =>
      face(c, level(), wild(c, level()) ? g.wild_as?.[w++] : '', false, true)).join('');
    return '<div class="group"><div class="pile">' + cards +
      '</div><div class="group-foot"><span class="group-label">' +
      (g.cards.length === 1 ? '' : label) + '</span></div></div>';
  }
  return (
    '<div class="group' +
    (g.locked ? ' fixed' : '') +
    '" data-group="' +
    i +
    '"><div class="pile">' +
    faces(g, level(), true) +
    '</div><div class="group-foot">' +
    '<button class="group-label" data-group-btn="' +
    i +
    '" aria-label="选择整组 · ' +
    title +
    '">' +
    (manual ? icon('grip') : '') +
    (g.cards.length === 1 ? '' : label) +
    '</button>' +
    (g.locked
      ? btn(
          'unlock',
          icon('lock'),
          'unlock',
          false,
          'data-idx="' + i + '" title="解锁本组" aria-label="解锁本组"'
        )
      : '') +
    '</div></div>'
  );
}
function rack() {
  const rest = residualLayout();
  if (rest)
    return (
      '<div id="rack" class="rack residue" role="group" aria-label="余牌" inert>' +
      (rest.length ? rest.map(groupMarkup).join('') : '<span class="no-cards">已出完</span>') +
      '</div>'
    );
  return (
    '<div id="rack" class="rack" role="group" aria-label="手牌">' +
    groups.map(groupMarkup).join('') +
    '</div>'
  );
}
// Fifteen ranks fit side by side. Splitting more piles changes the
// horizontal advance only. The indices stay inside the exposed strips.
function sizes(layout = groups) {
  const a = $('rack');
  if (!a) return;
  if (a.observed) layout = a.observed;
  // The table is 80 rem wide, with a 1.625 rem inset on each side.
  // Keep the rack in the same coordinates even before resize callbacks fire.
  const live = tab === 'table';
  const w = live ? 70 : 78;
  const h = live ? 94 : 104;
  const advance = Math.min(w + 4, (1228 - w) / Math.max(1, layout.length - 1));
  const depth = Math.max(1, ...layout.map((g) => g.cards.length + Number(!!g.locked)));
  // Reserve four full steps for normal play. Up to eight rows share the
  // same button baseline. Extra-deep piles still expose a full rank per row.
  const rise = live ? Math.max(128, 19 * (depth - 1)) : 210;
  const foot = live ? 30 : 36;
  const step = Math.min(live ? 32 : 36, rise / Math.max(1, depth - 1));
  for (const [name, value] of Object.entries({
    cw: w,
    oh: h,
    step,
    foot,
    need: h + foot + rise + 1,
    gap: advance - w,
    exposed: Math.min(advance, w),
  }))
    a.style.setProperty('--' + name, value / 16 + 'rem');
  a.classList.toggle('overlap', advance < w);
}
// Animate only the card faces. The actual buttons have their final geometry
// from the first frame, including when a second drag starts during a move.
function moveFaces(before) {
  const piles = Array.from($('rack').querySelectorAll('.pile'), (pile) => {
    const cards = Array.from(pile.querySelectorAll('[data-card]'), (button) => {
      const from = before.get(button.dataset.card);
      const to = button.getBoundingClientRect();
      return { button, dx: from ? from.x - to.x : 0, dy: from ? from.y - to.y : 0 };
    });
    return { pile, cards };
  });
  const layers = [],
    animations = [];
  const duration = Math.min(manual ? 145 : 210, (room?.pace ?? 850) * 0.8);
  for (const { pile, cards } of piles) {
    if (!cards.some(({ dx, dy }) => dx || dy)) continue;
    const layer = document.createElement('div');
    layer.className = 'moving-faces';
    layer.inert = true;
    layer.setAttribute('aria-hidden', 'true');
    Object.assign(layer.style, {
      position: 'absolute',
      inset: '0',
      display: 'flex',
      flexDirection: 'column',
      pointerEvents: 'none',
    });
    pile.prepend(layer);
    layers.push({ layer, cards });
    for (const { button, dx, dy } of cards) {
      const face = button.cloneNode(true);
      face.removeAttribute('data-card');
      layer.append(face);
      button.style.opacity = '0';
      if (dx || dy) {
        animations.push(
          face.animate([{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'none' }], {
            duration,
            easing: 'cubic-bezier(.22,.75,.25,1)',
          })
        );
      }
    }
  }
  if (!layers.length) return;
  const finish = () => {
    if (finishMotion !== finish) return;
    finishMotion = null;
    for (const { layer, cards } of layers) {
      layer.remove();
      for (const { button } of cards) button.style.removeProperty('opacity');
    }
  };
  finishMotion = finish;
  Promise.allSettled(animations.map((a) => a.finished)).then(finish);
}
function paintRack() {
  const a = $('rack');
  if (!a) return;
  finishMotion?.();
  swipe = selectionUndo = null;
  storeHandLayout();
  shareLayout();
  const before = new Map();
  if (!instant())
    for (const c of a.querySelectorAll('[data-card]'))
      before.set(c.dataset.card, c.getBoundingClientRect());
  a.outerHTML = rack();
  sizes();
  mark();
  if (before.size) moveFaces(before);
}
function setLayout(next, keep = []) {
  if (next.some((g) => g.cards.length > 10)) return toast('每组最多 10 张');
  if (
    !next.every((g) => g.cards.length) ||
    !eqCards(
      state().hand,
      next.flatMap((g) => g.cards)
    )
  )
    throw Error('手牌已变化，请重新选牌');
  if (JSON.stringify(next) === JSON.stringify(groups)) {
    if (!keep.length) clearSelection();
    return;
  }
  remember();
  groups = next;
  generation++;
  paintRack();
  choose(keep).catch(fail);
}
function replaceLayout(back) {
  const source = back ? snapshots : redoStack;
  if (!source.length) return;
  (back ? redoStack : snapshots).push(structuredClone(groups));
  generation++;
  groups = source.pop();
  paintRack();
  choose([]).catch(fail);
}
function inDealOrder(layout = groups, hand = state().hand) {
  const initial = natural(hand, level());
  return (
    layout.length === initial.length &&
    layout.every(
      (g, i) =>
        g.kind === 'rank' &&
        !g.locked &&
        !g.wild_as?.length &&
        g.cards.length === initial[i].cards.length &&
        g.cards.every((id, j) => id === initial[i].cards[j])
    )
  );
}
// Replay the physical transfer on the current layout and every undo/redo
// snapshot. A removed card must never come back through an undo.
function exchangeLayout(layout, hand) {
  const before = layout.flatMap((g) => g.cards);
  if (inDealOrder(layout, before) || new Set(before).size !== before.length)
    return natural(hand, level());
  const incoming = hand.filter((id) => !before.includes(id));
  const next = [];
  for (const g of layout) {
    const cards = g.cards.filter((id) => hand.includes(id));
    if (cards.length === g.cards.length) next.push(g);
    // A shorter group has no valid declaration or wild-card assignment yet.
    else if (cards.length) next.push({ ...freeGroup(cards), locked: !!g.locked });
  }
  for (const id of incoming) {
    const i = next.findIndex((g) => !g.locked && g.kind === 'rank' && rank(g.cards[0]) === rank(id));
    if (i < 0) next.push({ cards: [id], kind: 'rank' });
    else next[i] = { ...next[i], cards: [...next[i].cards, id] };
  }
  return next;
}
function resetHand() {
  if (inDealOrder()) return;
  const editing = manual;
  cancelGesture();
  manual = false;
  // Only the remaining physical cards belong to this deal's undo history.
  setLayout(natural(state().hand, level()));
  if (editing) queuePass();
}
function ungroup(ids) {
  if (!ids.length) return;
  setLayout(
    groups.flatMap((g) => {
      const taken = g.cards.filter((c) => ids.includes(c));
      if (!taken.length) return [g];
      const rest = g.cards.filter((c) => !ids.includes(c));
      return [...natural(rest, level()), ...taken.map((c) => ({ kind: 'rank', cards: [c] }))];
    })
  );
}
function freeGroup(cards) {
  return {
    cards,
    kind: cards.every((c) => rank(c) === rank(cards[0])) ? 'rank' : 'manual',
    locked: true,
  };
}
function splitAround(ids, to, merge, at) {
  const ordered = groups.flatMap((g) => g.cards).filter((c) => ids.includes(c));
  const next = [],
    original = groups.find((g) => eqCards(g.cards, ordered));
  const append = () => next.push(original || freeGroup(ordered));
  for (const [i, g] of groups.entries()) {
    if (i === to && !merge) append();
    const rest = g.cards.filter((c) => !ids.includes(c));
    if (i === to && merge) {
      const index = g.cards.slice(0, at).filter((c) => !ids.includes(c)).length;
      rest.splice(index, 0, ...ordered);
      next.push(freeGroup(rest));
    } else if (rest.length === g.cards.length) next.push(g);
    else if (rest.length) next.push({ ...freeGroup(rest), locked: !!g.locked });
  }
  if (to === groups.length) append();
  return next;
}
function moveSelection(step) {
  if (!selected.length) return;
  const at = groups
    .map((g, i) => (g.cards.some((c) => selected.includes(c)) ? i : -1))
    .filter((i) => i >= 0);
  const index = step < 0 ? Math.max(0, at[0] - 1) : Math.min(groups.length, at.at(-1) + 2);
  setLayout(splitAround(selected, index, false), selected);
}
function commitDrop(ids, target) {
  if (!target) return;
  if (target.merge && groups[target.to].cards.every((c) => ids.includes(c))) return;
  const next = splitAround(ids, target.to, target.merge, target.at);
  setLayout(next);
}
function reflectSelection(ids) {
  const a = $('rack');
  // A plan preview has its own piles. A late resolve or a live room update
  // must not apply the current hand's selection to those different columns.
  if (!a || preview?.candidate || a.classList.contains('residue')) return;
  const options = pickingGift() && own() ? room.options : [];
  for (const el of a.querySelectorAll('[data-card]')) {
    const c = Number(el.dataset.card);
    el.setAttribute('aria-pressed', String(ids.includes(c)));
    el.classList.toggle('eligible', options.includes(c));
    el.classList.toggle('dim', !!options.length && !options.includes(c));
  }
  a.classList.toggle('editing', manual);
  for (const g of a.querySelectorAll('[data-group]')) {
    const cards = groups[+g.dataset.group].cards;
    g.classList.toggle(
      'picked',
      cards.every((c) => ids.includes(c))
    );
  }
}
function clearSelection() {
  if (tab === 'table' && room?.partner_view) return;
  cancelGesture();
  choose([]).catch(fail);
}
function selectCards(ids) {
  if (eqCards(selected, ids)) return;
  choose(ids).catch(fail);
}
function canRestoreSelection() {
  return selectionUndo?.cards === selected && selectionUndo.room === room && !manual;
}
function restoreSelection() {
  if (!canRestoreSelection()) return;
  const { original } = selectionUndo;
  selectionUndo = null;
  return choose(original);
}
// Rank only replies made from the cards the player actually swept over.
// Never split a lock. Prefer intact bombs, natural cards and complete groups.
function swipeReply(replies, cards, top) {
  if (!replies.length) return;
  const sameRank = new Map();
  for (const c of state().hand) {
    const r = rank(c);
    sameRank.set(r, (sameRank.get(r) || 0) + 1);
  }
  const split = (g, ids) =>
    g.cards.some((c) => ids.includes(c)) && !g.cards.every((c) => ids.includes(c));
  const locked = groups.filter((g) => g.locked);
  const piles = groups.filter((g) => !g.locked && g.cards.length > 1);
  const reserve = new Set(
    groups.filter((g) => ['bomb', 'flush', 'kings'].includes(g.kind)).flatMap((g) => g.cards)
  );
  const kings = (sameRank.get(15) || 0) + (sameRank.get(16) || 0);
  for (const c of cards) {
    if (sameRank.get(rank(c)) >= 4 || (kings === 4 && rank(c) >= 15)) reserve.add(c);
  }
  return replies
    .filter((p) => p.kind === top.kind && beats(p, top) && p.cards.every((c) => cards.includes(c)))
    .filter((p) => !locked.some((g) => split(g, p.cards)))
    .map((p) => ({
      cards: p.cards,
      reserved: p.cards.filter((c) => reserve.has(c)).length,
      wilds: p.cards.filter((c) => wild(c, level())).length,
      splits: piles.filter((g) => split(g, p.cards)).length,
      high: p.high,
    }))
    .sort(
      (a, b) => a.reserved - b.reserved || a.wilds - b.wilds || a.splits - b.splits || a.high - b.high
    )[0]?.cards;
}
async function commitSwipe(d) {
  const original = d.preview;
  const top = room?.top;
  if (
    d.box ||
    d.remove ||
    d.initial.length ||
    manual ||
    tab !== 'table' ||
    d.startRoom !== room ||
    !own() ||
    room.phase !== 'play' ||
    !top ||
    original.length <= top.cards.length ||
    ['bomb', 'flush', 'kings'].includes(top.kind) ||
    !get('smart-swipe', true)
  )
    return selectCards(original);

  // A later input, new deal or time-out owns the selection even when the
  // optional request finishes after it. A valid full swipe always wins.
  const request = (swipe = {});
  const current = () =>
    swipe === request &&
    room === d.startRoom &&
    selected === original &&
    d.a.isConnected &&
    !dialog.open &&
    !manual;
  await choose(original);
  if (!current() || choices.some((p) => beats(p, top))) return;
  const replies = await api('pick', {
    cards: original,
    level: level(),
    kind: top.kind,
    high: top.high,
  }).catch(() => []);
  if (!current()) return;
  const cards = swipeReply(replies, original, top);
  if (!cards) return;
  selectionUndo = { cards, original, room };
  await choose(cards);
}
function selectGroup(i) {
  if (pickingGift()) return;
  const ids = groups[i].cards;
  const remove = ids.every((c) => selected.includes(c));
  selectCards(remove ? selected.filter((c) => !ids.includes(c)) : [...new Set([...selected, ...ids])]);
}
function toggleCard(c) {
  if (pickingGift() && (!own() || !room.options.includes(c))) return;
  selectCards(
    selected.includes(c) ? selected.filter((x) => x !== c) : pickingGift() ? [c] : [...selected, c]
  );
}
// Hit-test only the visible part of each card. Freeze the geometry until release.
function visiblePile(g) {
  const b = g.getBoundingClientRect(),
    next = g.nextElementSibling;
  if (!next) return b;
  const right = Math.min(b.right, next.getBoundingClientRect().left);
  return new DOMRect(b.x, b.y, right - b.left, b.height);
}
function hitMap(a) {
  return Array.from(a.querySelectorAll('.group'), (g) => {
    const cards = Array.from(g.querySelectorAll('[data-card]'));
    const bounds = cards.map((el) => el.getBoundingClientRect());
    const pile = visiblePile(g);
    const nextTop = g.nextElementSibling?.querySelector('.pile').getBoundingClientRect().top ?? Infinity;
    return {
      g,
      b: pile,
      group: +g.dataset.group,
      items: cards.map((el, i) => {
        const { left, top, right, bottom } = bounds[i];
        // The next pile covers only the lower right corner when it is shorter.
        const end = bounds[i + 1]?.top ?? bottom;
        return {
          id: +el.dataset.card,
          el,
          left,
          top,
          right,
          bottom: end,
          exposedRight: pile.right,
          nextTop,
        };
      }),
    };
  });
}
const inside = (r, x, y, pad = 0) =>
  x >= r.left - pad && x < r.right + pad && y >= r.top - pad && y < r.bottom + pad;
function clearTarget(d) {
  for (const { g } of d.map) g.classList.remove('merge', 'before', 'after');
  d.marker?.remove();
  d.marker = null;
}
function cancelGesture() {
  const d = gesture;
  if (!d) return;
  gesture = null;
  d.a.classList.remove('dragging');
  d.frame?.remove();
  d.ghost?.remove();
  clearTarget(d);
  for (const element of d.a.querySelectorAll('.moving')) element.classList.remove('moving');
  if (d.a.hasPointerCapture(d.id)) d.a.releasePointerCapture(d.id);
  reflectSelection(selected);
}
function indicator(cls) {
  const el = document.createElement('div');
  el.className = cls;
  el.setAttribute('aria-hidden', 'true');
  document.body.append(el);
  return el;
}
function dropPreview(d, x, y) {
  clearTarget(d);
  d.target = null;
  if (!d.ghost) {
    d.ghost = indicator('drag-ghost');
    d.ghost.innerHTML =
      faces({ cards: d.moving.slice(0, 4) }, level()) +
      (d.moving.length > 4 ? '<b>+' + (d.moving.length - 4) + '</b>' : '');
    for (const it of d.items) if (d.moving.includes(it.id)) it.el.classList.add('moving');
  }
  d.ghost.style.transform = 'translate(' + (x + 10) + 'px,' + (y - 28) + 'px)';
  if (!inside(d.bounds, x, y, 10)) return;
  let dist = Infinity,
    nearest = null;
  for (const col of d.map) {
    const b = col.b;
    const delta = Math.hypot(Math.max(b.left - x, x - b.right, 0), Math.max(b.top - y, y - b.bottom, 0));
    if (delta < dist) {
      dist = delta;
      nearest = col;
    }
  }
  const { g, b, group, items } = nearest;
  const mid = b.left + b.width / 2;
  if (Math.abs(x - mid) < b.width * 0.33 && y >= b.top - 8 && y < b.bottom) {
    const at = items.filter((it) => y > (it.top + it.bottom) / 2).length;
    d.target = { to: group, merge: true, at };
    g.classList.add('merge');
    d.marker = indicator('drop-line');
    Object.assign(d.marker.style, {
      left: b.left + 'px',
      width: b.width + 'px',
      top: (items[at]?.top ?? items.at(-1).bottom) + 'px',
    });
  } else {
    const after = x > mid;
    g.classList.add(after ? 'after' : 'before');
    d.target = { to: group + Number(after), merge: false };
  }
}
function trace(d, x, y) {
  // Interpolate fast swipes, including jumps across multiple exposed strips.
  const steps = Math.max(1, Math.ceil(Math.hypot(x - d.x, y - d.y) / 5));
  for (let i = 1; i <= steps; i++) {
    const cx = d.x + ((x - d.x) * i) / steps,
      cy = d.y + ((y - d.y) * i) / steps;
    const card = d.items.find((it) => inside(it, cx, cy) && (cx < it.exposedRight || cy < it.nextTop));
    if (!card || d.path.at(-1) === card.id) continue;
    const at = d.path.indexOf(card.id);
    if (at >= 0) d.path.length = at + 1;
    else d.path.push(card.id);
  }
  return d.path;
}
function area(d, x, y) {
  const l = Math.min(d.startX, x),
    r = Math.max(d.startX, x),
    t = Math.min(d.startY, y),
    b = Math.max(d.startY, y);
  if (!d.frame) d.frame = indicator('selection-frame');
  Object.assign(d.frame.style, {
    left: l + 'px',
    top: t + 'px',
    width: r - l + 'px',
    height: b - t + 'px',
  });
  return d.items
    .filter(
      (it) =>
        it.left < r &&
        it.right > l &&
        it.top < b &&
        it.bottom > t &&
        (l < it.exposedRight || Math.max(t, it.top) < it.nextTop)
    )
    .map((it) => it.id);
}
function track(e) {
  const d = gesture;
  if (!d || d.id !== e.pointerId) return;
  const x = e.clientX,
    y = e.clientY;
  if (!d.active && Math.hypot(x - d.startX, y - d.startY) < (d.touch ? 7 : 4)) return;
  d.active = true;
  d.a.classList.add('dragging');
  if (d.edit) {
    dropPreview(d, x, y);
    return;
  }
  if (pickingGift()) return;
  const ids = d.box ? area(d, x, y) : trace(d, x, y);
  d.preview = d.remove ? d.initial.filter((c) => !ids.includes(c)) : [...new Set([...d.initial, ...ids])];
  if (!d.box && !inside(d.bounds, x, y, 14)) d.preview = d.initial;
  reflectSelection(d.preview);
  d.x = x;
  d.y = y;
}
// Touch browsers may retarget a gap to a nearby button. Use the actual
// contact point so a rectangle can begin just above an exposed card.
function rackTarget(event) {
  const point = event.changedTouches?.[0] || (event.pointerType === 'touch' && event);
  if (!point) return event.target;
  return document.elementFromPoint(point.clientX, point.clientY) || event.target;
}
// Swipes on the rack are card gestures. Do not start browser inertia or
// synthesize a second click when the finger leaves the last card.
main.addEventListener(
  'touchstart',
  (e) => {
    const target = rackTarget(e);
    if (
      e.cancelable &&
      target.closest('#rack') &&
      !target.closest('[data-do]') &&
      (manual || !target.closest('[data-group-btn]'))
    )
      e.preventDefault();
  },
  { passive: false }
);
document.addEventListener('pointerdown', (e) => {
  swipe = null;
  finishMotion?.();
  const target = rackTarget(e);
  const a = target.closest('#rack');
  if (
    !a ||
    dialog.open ||
    e.button !== 0 ||
    (tab === 'table' && (room.paused || room.partner_view || entrusted(room))) ||
    target.closest('[data-do]')
  )
    return;
  if (gesture || !e.isPrimary) {
    cancelGesture();
    return;
  }
  const card = target.closest('[data-card]'),
    label = target.closest('[data-group-btn]');
  if (label && !manual) return;
  const id = card ? +card.dataset.card : null;
  if (pickingGift() && (!own() || (id !== null && !room.options.includes(id)))) return;
  const x = e.clientX,
    y = e.clientY,
    map = hitMap(a);
  const box = e.shiftKey || (!card && !label);
  const edit = manual && !box && (card || label);
  const moving = label ? groups[+label.dataset.groupBtn].cards : selected.includes(id) ? selected : [id];
  gesture = {
    a,
    startRoom: room,
    map,
    items: map.flatMap((g) => g.items),
    bounds: a.getBoundingClientRect(),
    id: e.pointerId,
    card: id,
    group: label ? +label.dataset.groupBtn : null,
    touch: e.pointerType === 'touch',
    edit,
    moving,
    startX: x,
    x,
    startY: y,
    y,
    initial: selected.slice(),
    path: card ? [id] : [],
    box,
    remove: e.altKey || selected.includes(id),
  };
  a.setPointerCapture(e.pointerId);
  if (!box && !edit && !pickingGift()) {
    reflectSelection(gesture.remove ? selected.filter((c) => c !== id) : [...selected, id]);
  }
});
window.addEventListener('pointermove', track);
window.addEventListener('pointerup', (e) => {
  const d = gesture;
  if (!d || d.id !== e.pointerId) return;
  track(e);
  cancelGesture();
  if (d.active) {
    if (d.edit) commitDrop(d.moving, d.target);
    else if (!pickingGift()) commitSwipe(d).catch(fail);
    return;
  }
  if (d.card !== null) toggleCard(d.card);
  else if (d.group !== null) selectGroup(d.group);
  else clearSelection();
});
for (const event of ['pointercancel', 'lostpointercapture', 'blur', 'resize', 'scroll']) {
  window.addEventListener(event, (e) => {
    if (event === 'blur' || event === 'resize') {
      swipe = null;
      finishMotion?.();
    }
    if (gesture && (e.pointerId === undefined || e.pointerId === gesture.id)) cancelGesture();
  });
}
document.addEventListener('contextmenu', (e) => {
  if (e.target.closest('.desk,.felt') && $('rack')) {
    e.preventDefault();
    if (gesture) cancelGesture();
    else clearSelection();
  }
});
document.addEventListener('keydown', (e) => {
  if (dialog.open || e.altKey || e.target.closest('input,select,textarea')) return;
  if (tab === 'table' && (room?.paused || room?.partner_view || entrusted(room))) return;
  swipe = null;
  finishMotion?.();
  if (e.key === 'Escape') {
    if (residualLayout()) return seeRemainder('');
    if (gesture) cancelGesture();
    else if (manual && !selected.length) run('manual').catch(fail);
    else clearSelection();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && $('rack') && !residualLayout()) {
    e.preventDefault();
    if (!e.shiftKey && canRestoreSelection()) restoreSelection().catch(fail);
    else replaceLayout(!e.shiftKey);
    return;
  }
  if (e.metaKey || e.ctrlKey || e.repeat || e.target.closest('button')) return;
  if (e.key === 'Enter' && !manual) document.querySelector('[data-do="play"]:enabled')?.click();
});
function tools() {
  if (tab === 'table' && (entrusted(room) || room?.partner_view)) return '';
  const rest = residualLayout();
  const flush = rest && residualFlush();
  if (rest)
    return (
      (flush
        ? btn('locate-flush', '同花顺 ' + flushName(flush), 'mini', false, 'aria-pressed="false"')
        : '') +
      '<span class="rest-count">' +
      rest.flatMap((g) => g.cards).length +
      ' 张 · ' +
      rest.length +
      ' 手</span>'
    );
  if (tab === 'table' && room.phase !== 'play' && !exchanging(room)) return '';
  const any = selected.length > 0;
  const undo = ib('undo', 'undo', '撤销理牌', !snapshots.length);
  const reset = btn(
    'reset-hand',
    '一键还原',
    'mini',
    inDealOrder(),
    'title="解除锁定，按点数重排剩余手牌"'
  );
  const clear = btn(
    'clear',
    icon('x') + '取消',
    'quiet mini',
    !any,
    'title="取消选择 (Esc)" aria-label="取消选择"'
  );
  const lock = btn(
    'lock',
    icon('lock') + '组牌',
    'mini',
    !any || selected.length > 10,
    'title="锁定所选手牌"'
  );
  return (
    (canRestoreSelection()
      ? btn('restore-selection', '保留原选牌', 'quiet mini', false, 'title="选中刚才滑过的所有牌"')
      : '') +
    (any || manual ? clear + (pickingGift() ? '' : lock) : '') +
    (tab === 'table' ? suitFlush.buttons() : '') +
    undo +
    ib('redo', 'redo', '重做理牌', !redoStack.length) +
    reset +
    btn(
      'manual',
      icon('manual') + '<span>' + (manual ? '完成理牌' : '手动理牌') + '</span>',
      'mini',
      false,
      'aria-pressed="' + manual + '"'
    ) +
    '<div class="split">' +
    btn('arrange', '一键理牌', 'tint') +
    ib('modes', 'down', '理牌策略') +
    '</div>'
  );
}
function manualBar() {
  const any = !!selected.length;
  return (
    '<span class="caption">' +
    (any ? '已选 ' + selected.length + ' 张' : '') +
    '</span><div class="inline edit-actions">' +
    ib('left', 'prev', '向左移', !any) +
    ib('right', 'next', '向右移', !any) +
    btn('split', '拆开', 'mini', !any) +
    '</div>'
  );
}
