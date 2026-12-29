'use strict';
// A hand is a partition of physical card IDs. The display never changes their identity.
let manual = false,
  boxMode = false,
  gesture = null,
  redoStack = [];
function tidyInput() {
  cancelGesture();
  manual = false;
  boxMode = false;
  redoStack = [];
}
function groupMarkup(g, i) {
  const wilds = (g.wild_as || []).map(wildName).filter((v) => v !== levels[level()]);
  const label =
    g.kind === 'rank'
      ? { 1: '单张', 2: '对子', 3: '三张' }[g.cards.length] || '炸弹'
      : types[g.kind] || '自组';
  const title = wilds.length ? '配' + wilds.join('·') : label;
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
    '" aria-label="整组选取 · ' +
    title +
    '">' +
    (manual ? icon('grip') : '') +
    title +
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
  return (
    '<div id="rack" class="rack" role="group" aria-label="手牌">' +
    groups.map(groupMarkup).join('') +
    '</div>'
  );
}
function sizes() {
  const a = $('rack');
  if (!a || !a.clientWidth) return;
  const width = a.clientWidth,
    small = width < 660;
  const gap = width >= 980 ? 8 : width > 500 ? 6 : 4;
  const slots = small ? (width < 355 ? 7 : width < 450 ? 8 : 10) : 15;
  const w = Math.min(small ? 56 : 77, Math.floor((width + gap) / slots) - gap);
  const step = Math.min(30, Math.max(20, Math.round(w * 0.411)));
  const h = Math.round(w * 1.37);
  const foot = small ? (innerHeight <= 790 ? 23 : 26) : 30;
  const base = small ? 2 * (h + foot) + step * (innerHeight < 720 ? 5 : 7) + 6 : h + foot + step * 5;
  const props = { cw: w, oh: h, step, gap, foot, base };
  for (const [name, value] of Object.entries(props)) a.style.setProperty('--' + name, value + 'px');
  // Balance row heights without resizing a card when the partition changes.
  const n = groups.length,
    cols = Math.max(slots, Math.floor((width + gap) / (w + gap)));
  const rows = Math.max(1, Math.ceil(n / cols));
  const cuts = [0];
  for (let row = 1; row < rows; row++) {
    const first = cuts.at(-1);
    const remaining = rows - row;
    let best = Infinity,
      cut = 0;
    for (
      let i = Math.max(first + 1, n - remaining * cols);
      i <= Math.min(first + cols, n - remaining);
      i++
    ) {
      const tallest = (left, right) =>
        Math.max(0, ...groups.slice(left, right).map((g) => g.cards.length));
      const score =
        4 * (tallest(first, i) + tallest(i, n)) + Math.abs(i - first - (n - first) / (remaining + 1));
      if (score < best) {
        best = score;
        cut = i;
      }
    }
    cuts.push(cut);
  }
  cuts.push(n);
  const children = Array.from(a.children);
  let height = 0;
  // CSS grid uses half-column units so both odd and even rows sit on the same axis.
  a.style.gridTemplateColumns = 'repeat(' + 2 * cols + ', ' + (w + gap) / 2 + 'px)';
  for (let row = 0; row < rows; row++) {
    const first = cuts[row],
      count = cuts[row + 1] - first;
    let tallest = 1;
    for (let i = first; i < first + count; i++) {
      children[i].style.gridColumn = 1 + cols - count + (i - first) * 2 + ' / span 2';
      children[i].style.gridRow = String(row + 1);
      tallest = Math.max(tallest, groups[i].cards.length);
    }
    height += h + foot + step * (tallest - 1);
  }
  a.style.setProperty('--need', height + 6 * (rows - 1) + 'px');
  fitTable();
}
function fitTable() {
  const felt = main.querySelector('.felt'),
    desk = main.querySelector('.desk');
  if (!felt || !desk) return;
  const mobile = innerWidth <= 760;
  const compact = mobile && innerHeight <= 790;
  const available =
    innerHeight -
    felt.getBoundingClientRect().top -
    scrollY -
    desk.offsetHeight -
    (compact ? 11 : mobile ? 18 : 28);
  const floor = mobile ? (compact ? 168 : 188) : 210;
  felt.style.height = Math.max(floor, Math.min(innerHeight * 0.48, 510, available)) + 'px';
}
function paintRack() {
  const a = $('rack');
  if (!a) return;
  storeHandLayout();
  const previous = Array.from(a.querySelectorAll('.pile'), (pile) =>
    Array.from(pile.querySelectorAll('[data-card]'), (c) => c.dataset.card).join(',')
  );
  a.outerHTML = rack();
  sizes();
  mark();
  if (instant()) return;
  // During editing the next drag can start on the same frame as a drop.
  // Only animate the highlight. Cards in different piles never cross hit targets.
  const piles = $('rack').querySelectorAll('.pile');
  piles.forEach((pile, i) => {
    if (previous[i] === groups[i].cards.join(',')) return;
    if (manual) {
      pile.animate([{ filter: 'brightness(.93) saturate(1.35)' }, { filter: 'none' }], {
        duration: 130,
        easing: 'ease-out',
      });
    } else {
      pile.animate(
        [
          { translate: '0 4px', opacity: 0.66 },
          { translate: '0 0', opacity: 1 },
        ],
        {
          duration: 145,
          delay: Math.min(72, i * 6),
          fill: 'backwards',
          easing: 'cubic-bezier(.2,.75,.25,1)',
        }
      );
    }
  });
}
function setLayout(next, keep = [], sound = 'arrange') {
  if (next.some((g) => g.cards.length > 10)) return toast('每组最多 10 张');
  if (
    !next.every((g) => g.cards.length) ||
    !eqCards(
      state().hand,
      next.flatMap((g) => g.cards)
    )
  )
    throw Error('手牌发生变化，请重新选择');
  if (JSON.stringify(next) === JSON.stringify(groups)) {
    if (!keep.length) clearSelection();
    return;
  }
  remember();
  groups = next;
  generation++;
  if (tab === 'train') train.compared = null;
  gdSound.play(sound);
  paintRack();
  choose(keep).catch(fail);
}
function replaceLayout(back) {
  const source = back ? snapshots : redoStack;
  if (!source.length) return;
  (back ? redoStack : snapshots).push(structuredClone(groups));
  generation++;
  groups = source.pop();
  if (tab === 'train') train.compared = null;
  paintRack();
  choose([]).catch(fail);
  gdSound.play('arrange');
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
    else if (rest.length) next.push(freeGroup(rest));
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
  setLayout(next, [], 'lock');
}
function reflectSelection(ids) {
  const a = $('rack');
  if (!a) return;
  for (const el of a.querySelectorAll('[data-card]')) {
    const c = Number(el.dataset.card);
    el.setAttribute('aria-pressed', String(ids.includes(c)));
    el.classList.toggle('eligible', options.includes(c));
    el.classList.toggle('dim', !!options.length && !options.includes(c));
  }
  a.classList.toggle('editing', manual);
  a.classList.toggle('boxing', boxMode);
  for (const g of a.querySelectorAll('[data-group]')) {
    const cards = groups[+g.dataset.group].cards;
    g.classList.toggle(
      'picked',
      cards.every((c) => ids.includes(c))
    );
  }
}
function clearSelection() {
  cancelGesture();
  boxMode = false;
  if (selected.length) gdSound.play('clear');
  choose([]).catch(fail);
}
function selectCards(ids) {
  if (eqCards(selected, ids)) return;
  gdSound.play(ids.length > selected.length ? 'select' : 'clear');
  choose(ids).catch(fail);
}
function selectGroup(i) {
  if (options.length) return;
  const ids = groups[i].cards;
  const remove = ids.every((c) => selected.includes(c));
  selectCards(remove ? selected.filter((c) => !ids.includes(c)) : [...new Set([...selected, ...ids])]);
}
function toggleCard(c) {
  if (options.length && !options.includes(c)) return;
  selectCards(
    selected.includes(c) ? selected.filter((x) => x !== c) : options.length ? [c] : [...selected, c]
  );
}
// Hit-test only the visible part of each card. Freeze the geometry until release.
function hitMap(a) {
  return Array.from(a.querySelectorAll('.group'), (g) => {
    const cards = Array.from(g.querySelectorAll('[data-card]'));
    const bounds = cards.map((el) => el.getBoundingClientRect());
    return {
      g,
      b: g.getBoundingClientRect(),
      group: +g.dataset.group,
      items: cards.map((el, i) => {
        const { left, top, right, bottom } = bounds[i];
        return { id: +el.dataset.card, el, left, top, right, bottom: bounds[i + 1]?.top ?? bottom };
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
    const card = d.items.find((it) => inside(it, cx, cy));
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
    .filter((it) => it.left < r && it.right > l && it.top < b && it.bottom > t)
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
  if (options.length) return;
  const ids = d.box ? area(d, x, y) : trace(d, x, y);
  d.preview = d.remove ? d.initial.filter((c) => !ids.includes(c)) : [...new Set([...d.initial, ...ids])];
  if (!d.box && !inside(d.bounds, x, y, 14)) d.preview = d.initial;
  reflectSelection(d.preview);
  d.x = x;
  d.y = y;
}
// Swipes on the rack are card gestures. Do not start browser inertia or
// synthesize a second click when the finger leaves the last card.
main.addEventListener(
  'touchstart',
  (e) => {
    if (
      e.cancelable &&
      e.target.closest('#rack') &&
      !e.target.closest('[data-do]') &&
      (manual || !e.target.closest('[data-group-btn]'))
    )
      e.preventDefault();
  },
  { passive: false }
);
document.addEventListener('pointerdown', (e) => {
  const a = e.target.closest('#rack');
  if (
    !a ||
    dialog.open ||
    e.button !== 0 ||
    (tab === 'table' && room.paused) ||
    e.target.closest('[data-do]')
  )
    return;
  if (gesture || !e.isPrimary) {
    cancelGesture();
    return;
  }
  const card = e.target.closest('[data-card]'),
    label = e.target.closest('[data-group-btn]');
  if (label && !manual) return;
  const id = card ? +card.dataset.card : null;
  if (options.length && id !== null && !options.includes(id)) return;
  const x = e.clientX,
    y = e.clientY,
    map = hitMap(a);
  const box = boxMode || e.shiftKey || (!card && !label);
  const edit = manual && !box && (card || label);
  const moving = label ? groups[+label.dataset.groupBtn].cards : selected.includes(id) ? selected : [id];
  gesture = {
    a,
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
  if (!box && !edit && !options.length) {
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
    else if (!options.length) selectCards(d.preview);
    return;
  }
  if (d.card !== null) toggleCard(d.card);
  else if (d.group !== null) selectGroup(d.group);
  else clearSelection();
});
for (const event of ['pointercancel', 'lostpointercapture', 'blur', 'resize', 'scroll']) {
  window.addEventListener(event, (e) => {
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
  if (e.key === 'Escape') {
    if (gesture) cancelGesture();
    else if (selected.length || boxMode) clearSelection();
    else if (manual) run('manual').catch(fail);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && $('rack')) {
    e.preventDefault();
    replaceLayout(!e.shiftKey);
    return;
  }
  if (e.metaKey || e.ctrlKey || e.repeat || e.target.closest('button')) return;
  if (e.key === 'Enter' && !manual) document.querySelector('[data-do="play"]:enabled')?.click();
});
function tools() {
  if (tab === 'table' && room.phase !== 'play')
    return '<span class="minor">' + (room.phase === 'tribute' ? '进贡' : '还贡') + '</span>';
  const any = selected.length > 0;
  const undo = ib('undo', 'undo', '撤销理牌', !snapshots.length);
  const frame = btn(
    'box',
    icon('box'),
    'ic',
    false,
    'title="框选" aria-label="框选" aria-pressed="' + boxMode + '"'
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
  if (manual)
    return (
      clear +
      frame +
      undo +
      ib('redo', 'redo', '重做理牌', !redoStack.length) +
      btn('manual', '完成', 'tint mini')
    );
  return (
    (any ? clear + lock : '') +
    frame +
    btn('manual', icon('manual') + '手动理牌', 'mini', false, 'aria-label="手动理牌" title="手动理牌"') +
    undo +
    '<div class="split">' +
    btn('arrange', icon('layers') + '一键理牌', 'tint') +
    ib('modes', 'down', '理牌策略') +
    '</div>'
  );
}
function manualBar() {
  const any = !!selected.length;
  return (
    '<span class="caption">' +
    (any ? '已选 ' + selected.length + ' 张' : '拖牌叠放成组，拖到组间调序') +
    '</span><div class="inline edit-actions">' +
    ib('left', 'prev', '向左移', !any) +
    ib('right', 'next', '向右移', !any) +
    btn('split', '拆开', 'mini', !any) +
    btn('sort', '重置', 'mini') +
    btn('lock', '组牌', 'tint mini', !any || selected.length > 10) +
    '</div>'
  );
}
