'use strict';

// Preview never writes the stored layout. Only Apply enters the undo stack.
let preview = null;
// Rebuild the public information at this decision. In a replay, never use
// subsequent events or the opponents' final hands to plan a move.
function publicCards(events, seat) {
  const counts = [27, 27, 27, 27];
  const played = [];
  const exchanges = [];
  let jokers;
  for (const e of events) {
    if (e.action === 'play') {
      played.push(...e.play.cards);
      counts[e.seat] -= e.play.cards.length;
    } else if ((e.action === 'tribute' || e.action === 'return') && e.play && e.to != null) {
      exchanges.push([e.action, e.seat, e.to, e.play.cards[0]]);
    } else if (e.action === 'resist') jokers = e.jokers;
  }
  return { played, counts, seat, exchanges, jokers };
}
function arrangementContext() {
  // Before exchanges settle a player can have 26 or 28 cards. Defer
  // seat-specific bounds until all four hands are back at 27.
  if (tab === 'review') return publicCards(beforeDecision(replay), replay.seat);
  if (room.phase !== 'play') return { played: [] };
  return publicCards(room.events, room.me);
}
function mergePins(plan, flush) {
  const ordered = [...plan.groups];
  if (flush) ordered.unshift({ ...flush, locked: true });
  groups.forEach((g, i) => {
    if (g.locked) ordered.splice(Math.min(i, ordered.length), 0, g);
  });
  return ordered;
}
async function arrange(compare = false, preference = mode, initial = false) {
  if (tab === 'table' && (entrusted(room) || room.paused)) return;
  const before = checks;
  const pinsInOrder = groups.filter((g) => g.locked);
  const { locked, declarations } = pinFields(pinsInOrder);
  const pins = new Set(locked.flat());
  const cards = state().hand.filter((c) => !pins.has(c));
  if (!cards.length) return toast('所有牌组都已锁定');
  const ticket = ++generation;
  const exchange = tab === 'table' && exchanging(room) ? room : null;
  const current = () => ticket === generation && (!exchange ||
    (tab === 'table' && room?.code === exchange.code && room.round === exchange.round &&
      room.phase === exchange.phase && !entrusted(room) && !room.paused));
  const holder = $('rack');
  if (compare) modal('理牌方案', '<div role="status">正在理牌…</div>', 'plan-sheet');
  const request = { cards, level: level(), mode: preference, ...arrangementContext(), locked, declarations, compare };
  let result;
  try {
    result = await api('arrange', request);
  } catch (e) {
    if (!current()) return;
    if (compare && dialog.classList.contains('plan-sheet')) dialog.close();
    throw e;
  }
  if (!current() || !$('rack')) return;
  if (!compare) {
    if (before !== checks || gesture || dialog.open || (initial && manual)) return;
    if (initial) {
      mode = preference;
      save('mode', mode);
    }
    return setLayout(mergePins(result));
  }
  if (!dialog.open || !dialog.classList.contains('plan-sheet') || holder !== $('rack')) return;
  preview = {
    plans: result.options,
    ticket,
    request,
    base: request,
    flushes: result.straight_flushes || [],
  };
  modal(
    '理牌方案',
    '<div id="strategies" role="group" aria-label="理牌偏好">' +
      '<div id="metrics"><span>理牌方式</span><span>手数</span><span>单张</span><span title="不大于 10 的单张">小单张</span><span title="不大于 10 的对子">小对子</span><span>炸弹</span><span>同花顺</span><span title="先出小牌，再用同牌型的大牌接回">可接回</span></div>' +
      Object.keys(modeName)
        .map((m) => btn('mode', '', '', false, 'data-mode="' + m + '"'))
        .join('') +
      '</div><div class="plan-foot"><div id="returns"></div>' +
      btn('apply-plan', '采用方案', 'primary') +
      '</div>',
    'plan-sheet'
  );
  if (cards.length > 5 && preview.flushes.length) {
    const select = document.createElement('select');
    select.id = 'flush-choice';
    select.setAttribute('aria-label', '指定同花顺');
    select.add(new Option('自动选择同花顺', ''));
    preview.flushes.forEach((p, i) => select.add(new Option('保留 ' + flushName(p), String(i))));
    select.onchange = () => refreshPlan(select.value);
    $('title').after(select);
  }
  choosePlan(mode);
  refreshPlan();
}
function flushName(p) {
  const card = p.cards.find((c) => !wild(c, level()));
  const low = p.high === 5 ? 'A' : levels[p.high - 4];
  return (
    sign(card) +
    ' ' +
    low +
    '–' +
    levels[p.high] +
    (p.wild_as.length ? ' · 配' + p.wild_as.map(wildName).join(' / ') : '')
  );
}
// An opponent can play while the comparison is open. Never apply a layout
// evaluated against a superseded public pool, including out-of-order replies.
async function refreshPlan(flushKey) {
  const active = preview;
  if (!active || !dialog.open || active.ticket !== generation) return;
  const { base } = active;
  const context = arrangementContext();
  if (flushKey === undefined && context.played.length === active.request.played.length) return;
  if (flushKey !== undefined) active.flushKey = flushKey;
  const pinned = active.flushes[active.flushKey];
  const apply = dialog.querySelector('[data-do=apply-plan]');
  if (!apply) return;
  apply.disabled = true;
  const request = (active.request = { ...base, ...context });
  if (pinned) {
    request.cards = base.cards.filter((id) => !pinned.cards.includes(id));
    request.locked = [...base.locked, pinned.cards];
    request.declarations = [...base.declarations, ['flush', pinned.high]];
  }
  try {
    const data = await api('arrange', request);
    if (preview !== active || active.request !== request || active.ticket !== generation || !dialog.open)
      return;
    active.plans = data.options;
    active.pinned = pinned;
    choosePlan(active.m);
    apply.disabled = false;
  } catch (e) {
    if (preview === active && active.request === request) {
      leavePreview();
      dialog.close();
      toast(e.message);
    }
  }
}
function choosePlan(m) {
  if (!preview || preview.ticket !== generation) return;
  const byMode = (key) => preview.plans.find((o) => o.modes.includes(key));
  const plan = byMode(m);
  if (!plan) return;
  const candidate = mergePins(plan, preview.pinned);
  Object.assign(preview, { m, candidate, plan });
  for (const b of dialog.querySelectorAll('[data-mode]')) {
    const key = b.dataset.mode,
      p = byMode(key);
    const data = [
      modeName[key],
      p.turns,
      p.singles,
      p.low_singles,
      p.low_pairs,
      p.bombs + p.kings,
      p.flushes,
      p.recoveries.length,
    ];
    b.setAttribute('aria-pressed', String(m === key));
    b.setAttribute(
      'aria-label',
      Array.from($('metrics').children, (c, i) => (i ? c.textContent + ' ' + data[i] : data[i])).join(
        '，'
      )
    );
    b.innerHTML = data.map((v) => '<span>' + v + '</span>').join('');
  }
  const links = plan.recoveries.map(({ lead, reply }, i) =>
    btn(
      'recovery',
      types[lead.kind] + ' ' + highName(lead, level()) + ' → ' + highName(reply, level()),
      '',
      false,
      'aria-pressed="false" data-return="' + i + '"'
    )
  );
  if (plan.secure?.length)
    links.unshift(
      btn(
        'recovery',
        plan.secure.length + ' 手对手压不住',
        '',
        false,
        'aria-pressed="false" data-return="safe"'
      )
    );
  $('returns').innerHTML =
    (plan.unresolved ? '<span>' + plan.unresolved + ' 组手牌未组成牌型，不计入手数</span>' : '') +
    (links.length ? links.join('') : '没有同牌型的大牌可接回');
  finishMotion?.();
  $('rack').innerHTML = candidate.map(groupMarkup).join('');
  sizes(candidate);
}
function showRecovery(button) {
  if (!preview || preview.ticket !== generation) return;
  const key = button.dataset.return;
  const on = button.getAttribute('aria-pressed') !== 'true';
  for (const b of $('returns').querySelectorAll('button'))
    b.setAttribute('aria-pressed', String(on && b === button));
  const { plan, candidate } = preview;
  const pair = plan.recoveries[key];
  for (const el of $('rack').querySelectorAll('.group')) {
    const cards = candidate[Number(el.dataset.group)].cards;
    const same = (p) => !!p && eqCards(p.cards, cards);
    el.classList.toggle('plan-open', on && same(pair?.lead));
    el.classList.toggle(
      'plan-reply',
      on && (key === 'safe' ? plan.secure.some(same) : same(pair?.reply))
    );
  }
}
function leavePreview(apply = false) {
  const x = preview;
  preview = null;
  if (!x || generation !== x.ticket || !$('rack')) return;
  $('rack').innerHTML = groups.map(groupMarkup).join('');
  sizes();
  mark();
  if (apply) {
    mode = x.m;
    save('mode', mode);
    setLayout(x.candidate);
    mark();
  }
}
dialog.addEventListener('cancel', () => leavePreview());
dialog.addEventListener('close', () => {
  if (!dialog.open) leavePreview();
});
function layoutHand() {
  sizes(preview?.candidate || residualLayout() || groups);
}

const relative = ['自己', '下家', '对家', '上家'];
const differed = (r, i) => !!r.advice?.[i]?.[0] && !equivalent(r.review[i].actual, r.advice[i][0].play);
function differences(r) {
  return r.review.map((_, i) => i).filter((i) => differed(r, i));
}
function comparisonStep(changes, after = -1) {
  return changes.find((i) => i > after) ?? changes[0] ?? 0;
}
// Frame zero is the deal. Frame n is the position after event n - 1.
// Keep the physical card IDs, including both copies of the same face.
function replayFrames(entry) {
  if (!isEnd(entry) || entry.end_hands?.length !== 4 || !Array.isArray(entry.events)) return null;
  const frames = [];
  let hands = entry.end_hands;
  for (let i = entry.events.length; i >= 0; i--) {
    frames[i] = hands;
    if (!i) break;
    const { seat, to, play, action } = entry.events[i - 1];
    if (['wind', 'resist', 'pass'].includes(action)) continue;
    if (!play?.cards?.length || !Array.isArray(hands[seat])) return null;
    hands = [...hands];
    if (action === 'tribute' || action === 'return') {
      if (!hands[to]?.includes(play.cards[0]) || play.cards.length !== 1) return null;
      hands[to] = hands[to].filter((c) => c !== play.cards[0]);
    } else if (action !== 'play') return null;
    hands[seat] = [...hands[seat], ...play.cards];
  }
  const deal = hands.flat();
  if (
    !hands.every((h) => h.length === 27) ||
    new Set(deal).size !== 108 ||
    !deal.every((c) => Number.isInteger(c) && c >= 0 && c < 108)
  )
    return null;
  return frames;
}
function openReplay(entry, at = 0) {
  if (!isEnd(entry)) return;
  const frames = replayFrames(entry);
  if (!frames) return openStep({ ...entry, end_hands: null }, 0);
  tab = 'review';
  replay = { entry, frames, at, allSeats: true, level: entry.level };
  resetCards();
  render();
}
function analyzeReplay() {
  const { entry, at } = replay;
  const next = entry.review.findIndex((s) => s.index >= at - 1);
  openStep(entry, next < 0 ? entry.review.length - 1 : next);
}
const positionAt = (r, seat) => relative[(seat - r.me + 4) % 4];
function shownHand(cards, level, arriving, revealed) {
  // Use the same widths for every seat, even when only one player has 28 after tribute.
  return natural(cards, level)
    .flatMap((pile) => pile.cards)
    .map(
      (id) =>
        '<span data-shown="' +
        id +
        '"' +
        (id === arriving ? ' class="received"' : revealed?.includes(id) ? ' class="revealed-joker"' : '') +
        '>' +
        face(id, level) +
        '</span>'
    )
    .join('');
}
function seatFrame(d, seat) {
  const { entry: r, frames, at } = d;
  const cards = frames[at][seat];
  const e = r.events[at - 1];
  const revealed = resistanceOwners(e).flatMap((holder, i) => holder === seat ? [i ? 107 : 53] : []);
  const active = revealed.length || (e && (e.action === 'wind' ? e.to : e.seat) === seat);
  const end = at === r.events.length;
  const place = r.finish.indexOf(seat);
  const result = end || !cards.length ? (place >= 0 ? places[place] : '双下') : '';
  return (
    '<div class="replay-seat' +
    (active ? ' just-acted' : '') +
    '" data-seat="' +
    seat +
    '">' +
    '<div class="replay-name"><div><strong>' +
    positionAt(r, seat) +
    '</strong>' +
    (cards.length ? '<span>' + cards.length + ' 张</span>' : '') +
    '</div><small>' +
    esc(r.names[seat]) +
    '</small></div>' +
    '<div class="shown-hand">' +
    (end && r.end_groups
      ? arrangedRemainder(r, seat, 60)
      : shownHand(cards, r.level, e?.to === seat ? e.play?.cards[0] : null, revealed)) +
    '</div>' +
    (result ? '<strong class="replay-place">' + result + '</strong>' : '') +
    '</div>'
  );
}
function replayMove(d) {
  const { entry: r, at } = d;
  const e = r.events[at - 1];
  if (!e) return '<strong>起手牌</strong>';
  const who = (i) => '<strong>' + positionAt(r, i) + '</strong>';
  const cards = (play) =>
    '<span class="small-cards" style="--n:' +
    play.cards.length +
    '">' +
    faces(play, r.level) +
    '</span>';
  const actor = who(e.seat) + (e.autoplay ? ' AI 托管' : e.timeout ? ' 超时托管' : '');
  if (e.action === 'wind') return who(e.to) + ' 接风';
  if (e.action === 'resist')
    return '抗贡<span>' + resistanceLabel(e, who) + '</span>' +
      (e.to == null ? '' : '<i></i>' + who(e.to) + ' 领出');
  if (e.action === 'tribute' || e.action === 'return')
    return actor + (e.action === 'tribute' ? ' 进贡给 ' : ' 还贡给 ') + who(e.to) + cards(e.play);
  if (e.action === 'pass') {
    const top = r.events.slice(0, at - 1).findLast((p) => p.action === 'play');
    return actor + ' 过牌' + (top ? '<i></i>' + who(top.seat) + cards(top.play) : '');
  }
  return (
    actor + cards(e.play) + label(e.play, r.level) + (e.report ? '<i></i>报 ' + e.report + ' 张' : '')
  );
}
function reviewModes(d) {
  if ((!d.revealed && !d.allSeats) || !d.entry.end_hands) return '';
  return (
    '<div class="review-mode" role="group" aria-label="复盘方式">' +
    (d.allSeats ? '<strong>四家回放</strong>' : btn('four-seats', '四家回放', 'quiet')) +
    (d.allSeats
      ? btn('analyze', '出牌对比', 'quiet', !d.entry.review.length)
      : '<strong>出牌对比</strong>') +
    '</div>'
  );
}
function replayBack(entry) {
  return entry.remote ? btn('back-history', icon('prev') + '战绩', 'quiet') : btn('review', icon('prev') + '复盘', 'quiet');
}
function replayReturn() {
  const label = room ? '返回牌桌' : hub ? '返回掼蛋' : '返回大厅';
  return btn('table', label + (room?.solo ? '' : nextDealClock(room)), 'quiet');
}
function replayLevel(r) {
  return '<strong class="replay-level">' + reviewGrade(r, true) + '</strong>';
}
function fourSeatView(d) {
  const r = d.entry;
  const n = r.events.length;
  $('live-bar').innerHTML =
    '<div class="reviewbar"><div>' +
    replayBack(r) +
    reviewModes(d) +
    replayLevel(r) + '</div>' +
    '<div>第 ' +
    r.round +
    ' 副</div><div>' +
    replayReturn() +
    '</div></div>';
  const step = (key, title, content, disabled) =>
    '<button data-frame="' +
    key +
    '" aria-label="' +
    title +
    '"' +
    (disabled ? ' disabled' : '') +
    '>' +
    content +
    '</button>';
  return (
    '<section class="four-hands" aria-label="四家手牌">' +
    [1, 2, 3, 0].map((p) => seatFrame(d, (r.me + p) % 4)).join('') +
    '</section><div class="replay-move" role="status">' +
    replayMove(d) +
    '</div>' +
    '<div class="replay-strip">' +
    step('first', '开局', '开局', !d.at) +
    step('prev', '上一步', icon('prev'), !d.at) +
    '<input type="range" id="replay-at" aria-label="复盘进度" min="0" max="' +
    n +
    '" value="' +
    d.at +
    '"><output for="replay-at">' +
    d.at +
    ' / ' +
    n +
    '</output>' +
    step('next', '下一步', icon('next'), d.at === n) +
    step('last', '终局', '终局', d.at === n) +
    '</div>'
  );
}
function seekReplay(at) {
  const d = replay;
  const n = d.entry.events.length;
  if (at === d.at || at < 0 || at > n) return;
  const previous = d.frames[d.at];
  d.at = at;
  const e = d.entry.events[at - 1];
  for (const row of main.querySelectorAll('.replay-seat')) {
    const seat = Number(row.dataset.seat);
    if (
      previous[seat] !== d.frames[at][seat] ||
      row.classList.contains('just-acted') ||
      row.querySelector('.received, .replay-place') ||
      at === n ||
      resistanceOwners(e).includes(seat) ||
      e?.seat === seat ||
      e?.to === seat
    )
      row.outerHTML = seatFrame(d, seat);
  }
  main.querySelector('.replay-move').innerHTML = replayMove(d);
  main.querySelector('.replay-strip output').value = at + ' / ' + n;
  $('replay-at').value = at;
  for (const b of main.querySelectorAll('[data-frame]'))
    b.disabled = ['prev', 'first'].includes(b.dataset.frame) ? at === 0 : at === n;
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-frame]');
  if (!b || tab !== 'review' || !replay?.allSeats) return;
  const { at, entry } = replay;
  seekReplay({ first: 0, prev: at - 1, next: at + 1, last: entry.events.length }[b.dataset.frame]);
});
document.addEventListener('input', (e) => {
  if (e.target.id === 'replay-at') seekReplay(Number(e.target.value));
});
function beforeDecision(d) {
  return d.entry.events.slice(0, d.entry.review[d.index].index);
}
function countsAt(d) {
  return publicCards(beforeDecision(d), d.seat).counts;
}
function reviewScene(d) {
  const left = countsAt(d);
  return {
    ...d.entry,
    phase: 'play',
    paused: false,
    turn: d.seat,
    hand: d.hand,
    top: d.top,
    leader: d.leader,
    trick: d.trick || 0,
    events: beforeDecision(d),
    reports: d.reports,
    finish: d.entry.finish.filter((i) => !left[i]),
  };
}
// Each row owns a disjoint continuation. Keep it separate from the
// editable rack so returning to the original decision restores exact IDs.
function remainderChoices(d) {
  const best = d.entry.advice?.[d.index]?.[0];
  const actual = d.tried ? d.attempt : d.actual;
  const chosen = d.tried ? d.retryPlan : d.assessment;
  const rows = [{ key: 'chosen', line: chosen, label: d.tried ? '重新出牌后' : '实际出牌后' }];
  if (best && !equivalent(actual, best.play)) rows.push({ key: 'best', line: best, label: '按建议出牌后' });
  return rows.filter((r) => Array.isArray(r.line?.groups));
}
function residualLayout() {
  if (tab !== 'review' || !replay?.revealed || !replay.residual) return null;
  return remainderChoices(replay).find((r) => r.key === replay.residual)?.line.groups ?? null;
}
function residualFlush() {
  return remainderChoices(replay).find((r) => r.key === replay.residual)?.line.available_flush;
}
function locateFlush(b) {
  const p = residualFlush();
  if (!p) return;
  const on = b.getAttribute('aria-pressed') !== 'true';
  b.setAttribute('aria-pressed', String(on));
  for (const c of $('rack').querySelectorAll('[data-card]')) {
    c.classList.toggle('reserved', on && p.cards.includes(Number(c.dataset.card)));
  }
}
function reviewDock(d) {
  const parts = d.revealed ? remainderChoices(d) : [];
  if (!parts.length)
    return (
      '<div class="seat-meta"><strong>第 ' +
      d.entry.round +
      ' 副</strong><span class="mine">' +
      d.hand.length +
      ' 张</span></div>'
    );
  return (
    '<div class="rack-switch" role="group" aria-label="复盘手牌">' +
    [{ key: '', label: '出牌前' }, ...parts]
      .map((r) =>
        btn(
          'residual',
          r.label,
          '',
          false,
          'data-part="' + r.key + '" aria-pressed="' + ((d.residual || '') === r.key) + '"'
        )
      )
      .join('') +
    '</div>'
  );
}
function seeRemainder(key) {
  if (tab !== 'review' || !replay?.revealed) return;
  const savedRedo = redoStack;
  tidyInput();
  redoStack = savedRedo;
  checks++;
  generation++;
  selected = [];
  choices = [];
  replay.residual = key;
  render();
}
function stats(plan) {
  if (!plan) return '';
  if (!plan.turns) return '已出完';
  return '剩 ' + plan.turns + ' 手　难出的单张 ' + plan.weak + '　炸弹 ' + plan.bombs;
}
function reviewTop() {
  const d = replay,
    r = d.entry,
    n = r.review.length;
  const diff = differences(r);
  const next = comparisonStep(diff, d.index);
  const field = d.revealed && !d.scene;
  const jump = r.review
    .map(
      (s, i) =>
        '<option value="' +
        i +
        '" ' +
        (i === d.index ? 'selected' : '') +
        '>' +
        (i + 1) +
        ' / ' + n +
        (d.revealed && diff.includes(i) ? ' · 与 AI 不同' : '') +
        '</option>'
    )
    .join('');
  $('live-bar').innerHTML =
    '<div class="reviewbar">' +
    '<div>' +
    replayBack(r) +
    reviewModes(d) +
    replayLevel(r) +
    '</div>' +
    '<div>' +
    ib('back', 'prev', '上一步', !d.index) +
    '<select id="jump" aria-label="选择出牌步骤">' +
    jump +
    '</select>' +
    ib('forward', 'next', '下一步', d.index === n - 1) +
    '</div>' +
    '<div>' +
    (d.revealed && diff.length && next !== d.index
      ? btn('difference', '对比第 ' + (next + 1) + ' 步', 'quiet', false,
        'data-step="' + next + '" title="跳到下一次与 AI 建议不同的出牌"')
      : '') +
    ib('actions', 'list', '出牌记录') +
    replayReturn() +
    '</div></div>';
  if (!field) return stage(reviewScene(d));
  const best = r.advice?.[d.index]?.[0];
  const actual = d.tried ? d.attempt : d.actual;
  const plan = d.tried ? d.retryPlan : d.assessment?.plan;
  const title = d.tried ? '重新出牌' : d.autoplay ? 'AI 托管' : d.timeout ? '超时托管' : '实际出牌';
  const same = best && equivalent(best.play, actual);
  const column = (name, p, summary, highlight = false, pick = '') => {
    const inner =
      '<strong>' +
      name +
      (p?.wild_as.length ? ' · ' + label(p, d.level) : '') +
      '</strong><div class="small-cards" style="--n:' +
      (p?.cards.length || 0) +
      '">' +
      faces(p, d.level) +
      '</div><span>' +
      summary +
      '</span>';
    const cls =
      'resultrow' +
      (highlight ? ' recommended' : '') +
      (pick && pick === d.residual ? ' examining' : '');
    if (pick && p)
      return btn(
        'show-cards',
        inner,
        cls,
        false,
        'data-pick="' + pick + '" aria-label="' + name + ' · ' + textPlay(p, d.level) + '"'
      );
    return '<div class="' + cls + '">' + inner + '</div>';
  };
  const lead = d.top
    ? column(relative[(d.leader - d.seat + 4) % 4] + '出牌', d.top, label(d.top, d.level))
    : '<div class="resultrow lead-off"><strong>本轮</strong><b>你先出</b></div>';
  return (
    '<section class="compare" aria-label="出牌对比">' +
    lead +
    column(
      title + (same ? ' · 与 AI 建议一致' : ''),
      actual,
      stats(plan || (same ? best.plan : null)),
      same,
      'chosen'
    ) +
    (!same && best ? column('AI 建议', best.play, stats(best.plan), true, 'best') : '') +
    '</section>'
  );
}
function reviewActions(d) {
  const best = d.entry.advice?.[d.index]?.[0];
  const message = best?.reason || '';
  return (
    '<span class="caption">' +
    esc(message) +
    '</span><div class="inline actions">' +
    btn('scene', d.scene ? '出牌对比' : '查看牌桌', 'quiet') +
    btn('alternatives', '出牌方案', 'secondary', !best) +
    btn('retry', '重新出牌', 'primary') +
    '</div>'
  );
}
function alternatives() {
  const d = replay;
  const rows = [];
  function add(title, play, plan, reason) {
    const same = rows.find((x) => equivalent(x.play, play));
    if (same) {
      same.title += ' · ' + title;
      return;
    }
    rows.push({ title, play, plan, reason });
  }
  const choices = d.entry.advice?.[d.index] || [];
  if (choices.length) add('AI 建议', choices[0].play, choices[0].plan, choices[0].reason);
  add(d.autoplay ? 'AI 托管' : d.timeout ? '超时托管' : '实际出牌', d.actual, d.assessment?.plan);
  if (d.tried) add('重新出牌', d.attempt, d.retryPlan);
  for (const a of choices.slice(1))
    if (!rows.some((x) => equivalent(x.play, a.play))) add('其他出法', a.play, a.plan, a.reason);
  modal(
    '第 ' + (d.index + 1) + ' 步的出牌方案',
    '<div class="variation-list">' +
      rows
        .map(
          ({ title, play, plan, reason }) =>
            '<section><div><strong>' +
            title +
            '</strong><span>' +
            stats(plan) +
            '</span></div><b>' +
            textPlay(play, d.level) +
            (play && play.cards.length > 2 && !play.wild_as.length ? ' · ' + label(play, d.level) : '') +
            '</b>' +
            (reason ? '<small>' + esc(reason) + '</small>' : '') +
            '</section>'
        )
        .join('') +
      '</div>',
    'wide'
  );
}
async function retryMove(play) {
  const d = replay;
  if (d.revealed || d.sending) return;
  d.sending = true;
  try {
    const exactPlay = (p) => equivalent(p, play) && (!p || eqCards(p.cards, play.cards));
    const line =
      d.entry.advice?.[d.index]?.find((a) => exactPlay(a.play)) ||
      (exactPlay(d.actual) ? d.assessment : null);
    let plan = line?.groups
      ? { ...line.plan, groups: line.groups, exact: line.exact, available_flush: line.available_flush }
      : null;
    if (!plan) {
      const used = play?.cards || [],
        context = publicCards(beforeDecision(d), d.seat),
        kept = pinFields((d.pins || []).filter((g) => g.cards.every((id) => !used.includes(id)))),
        pins = new Set(kept.locked.flat());
      context.counts[d.seat] -= used.length;
      plan = await api('remaining', {
        level: d.level,
        ...context,
        cards: d.hand.filter((id) => !used.includes(id) && !pins.has(id)),
        ...kept,
        played: [...context.played, ...used],
      });
    }
    if (d !== replay || tab !== 'review') return;
    Object.assign(d, { revealed: true, tried: true, attempt: play, retryPlan: plan });
    selected = [];
    choices = [];
    checks++;
    render();
  } finally {
    d.sending = false;
  }
}
document.addEventListener('keydown', (e) => {
  if (
    tab !== 'review' ||
    !replay ||
    dialog.open ||
    gesture ||
    e.altKey ||
    e.metaKey ||
    e.ctrlKey ||
    e.target.closest('input,select,textarea')
  )
    return;
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    const offset = e.key === 'ArrowRight' ? 1 : -1;
    if (replay.allSeats) seekReplay(replay.at + offset);
    else openStep(replay.entry, replay.index + offset);
  }
});
