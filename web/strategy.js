'use strict';

// Preview never writes the stored layout. Only Apply enters the undo stack.
let preview = null;
function mergePins(plan) {
  const ordered = [...plan.groups];
  groups.forEach((g, i) => {
    if (g.locked) ordered.splice(Math.min(i, ordered.length), 0, g);
  });
  return ordered;
}
async function arrange(compare = false) {
  const pinsInOrder = groups.filter((g) => g.locked);
  const locked = pinsInOrder.map((g) => g.cards);
  const declarations = pinsInOrder.map((g) =>
    types[g.kind] && Number.isInteger(g.high) ? [g.kind, g.high] : null
  );
  const pins = new Set(locked.flat());
  const cards = state().hand.filter((c) => !pins.has(c));
  if (!cards.length) return toast('所有牌组都已锁定');
  const ticket = ++generation;
  const played =
    tab === 'review'
      ? replay.played
      : room.events.filter((e) => e.action === 'play').flatMap((e) => e.play.cards);
  const holder = $('rack');
  if (compare) modal('理牌方案', '<div role="status">正在比较…</div>', 'plan-sheet');
  const request = { cards, level: level(), mode, played, locked, declarations, compare };
  let result;
  try {
    result = await api('arrange', request);
  } catch (e) {
    if (ticket !== generation) return;
    if (compare && dialog.classList.contains('plan-sheet')) dialog.close();
    throw e;
  }
  if (ticket !== generation || !$('rack')) return;
  if (!compare) return setLayout(mergePins(result));
  if (!dialog.open || !dialog.classList.contains('plan-sheet') || holder !== $('rack')) return;
  preview = { plans: result.options, ticket, request };
  modal(
    '理牌方案',
    '<div id="strategies" role="group" aria-label="理牌偏好">' +
      Object.entries(modeName)
        .map(([m, name]) => btn('mode', name, '', false, 'data-mode="' + m + '"'))
        .join('') +
      '</div><div id="metrics"></div><div id="returns"></div>' +
      btn('apply-plan', '采用方案', 'primary'),
    'plan-sheet'
  );
  choosePlan(mode);
  refreshPlan();
}
// An opponent can play while the comparison is open. Never apply a layout
// evaluated against a superseded public pool, including out-of-order replies.
async function refreshPlan() {
  const active = preview;
  if (tab !== 'table' || !active || !dialog.open || active.ticket !== generation) return;
  const played = room.events.filter((e) => e.action === 'play').flatMap((e) => e.play.cards);
  if (played.length === active.request.played.length) return;
  const apply = dialog.querySelector('[data-do=apply-plan]');
  if (!apply) return;
  apply.disabled = true;
  const request = (active.request = { ...active.request, played });
  try {
    const data = await api('arrange', request);
    if (preview !== active || active.request !== request || active.ticket !== generation || !dialog.open)
      return;
    active.plans = data.options;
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
  const p = preview.plans.find((o) => o.modes.includes(m));
  if (!p) return;
  const candidate = mergePins(p);
  Object.assign(preview, { m, candidate });
  for (const b of dialog.querySelectorAll('[data-mode]'))
    b.setAttribute('aria-pressed', String(m === b.dataset.mode));
  const metric = (value, name) => '<span><b>' + value + '</b>' + name + '</span>';
  $('metrics').innerHTML =
    metric(p.turns, p.unresolved ? '手可出' : '手') +
    metric(p.low_singles, '小单') +
    metric(p.low_pairs, '小对') +
    metric(p.bombs + p.kings, '炸弹') +
    metric(p.flushes, '同花顺') +
    (p.unresolved
      ? '<span>' + p.unresolved + ' 组自选牌未计入</span>'
      : p.modes.length > 1
        ? '<span>与' +
          p.modes
            .filter((k) => k !== m)
            .map((k) => modeName[k])
            .join('、') +
          '相同</span>'
        : '');
  $('returns').innerHTML = p.recoveries.length
    ? '<strong>同型回手</strong>' +
      p.recoveries
        .map((x) => '<span>' + label(x.lead, level()) + ' → ' + highName(x.reply, level()) + '</span>')
        .join('')
    : '没有合适的同型回手';
  finishMotion?.();
  $('rack').innerHTML = candidate.map(groupMarkup).join('');
  sizes(candidate);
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
  sizes(preview?.candidate || groups);
}

const roles = { run: '抢先走', support: '送对家', develop: '理顺手牌', block: '拦对手' };
const relative = ['自己', '下家', '对家', '上家'];
const differed = (r, i) => !!r.advice?.[i]?.[0] && !equivalent(r.review[i].actual, r.advice[i][0].play);
function differences(r) {
  return r.review.map((_, i) => i).filter((i) => differed(r, i));
}
function openDifference(entry, after = -1) {
  const changes = differences(entry);
  openStep(entry, changes.find((i) => i > after) ?? changes[0] ?? 0);
}
function beforeDecision(d) {
  return d.entry.events.slice(0, d.entry.review[d.index].index);
}
function countsAt(d) {
  const left = [27, 27, 27, 27];
  for (const e of beforeDecision(d)) if (e.action === 'play') left[e.seat] -= e.play.cards.length;
  return left;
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
function stats(plan) {
  if (!plan) return '';
  if (!plan.turns) return '走完';
  return '余 ' + plan.turns + ' 手　' + plan.weak + ' 弱单　' + plan.controls + ' 控';
}
function reviewTop() {
  const d = replay,
    r = d.entry,
    n = r.review.length;
  const diff = differences(r);
  const field = d.revealed && !d.scene;
  const jump = r.review
    .map(
      (s, i) =>
        '<option value="' +
        i +
        '" ' +
        (i === d.index ? 'selected' : '') +
        '>第 ' +
        (i + 1) +
        ' 步 / ' +
        n +
        (d.revealed && diff.includes(i) ? ' · 分歧' : '') +
        '</option>'
    )
    .join('');
  $('live-bar').innerHTML =
    '<div class="reviewbar">' +
    '<div>' +
    btn('review', icon('prev') + '复盘', 'quiet') +
    '<strong>打 ' +
    levels[d.level] +
    '</strong></div>' +
    '<div>' +
    ib('back', 'prev', '上一步', !d.index) +
    '<select id="jump" aria-label="选择决策">' +
    jump +
    '</select>' +
    ib('forward', 'next', '下一步', d.index === n - 1) +
    '</div>' +
    '<div>' +
    (d.revealed && diff.some((i) => i !== d.index) ? btn('difference', '下一处分歧', 'quiet') : '') +
    ib('actions', 'list', '此前出牌') +
    btn('table', room ? '回到牌桌' : '回到大厅', 'quiet') +
    '</div></div>';
  if (!field) return stage(reviewScene(d));
  const best = r.advice?.[d.index]?.[0];
  const actual = d.tried ? d.attempt : d.actual;
  const plan = d.tried ? d.retryPlan : d.assessment?.plan;
  const title = d.tried ? '重练' : d.timeout ? '超时托管' : '你的选择';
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
    const cls = 'resultrow' + (highlight ? ' recommended' : '');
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
    '<section class="compare" aria-label="决策对比">' +
    lead +
    column(
      title + (same ? ' · 与建议一致' : ''),
      actual,
      stats(plan || (same ? best.plan : null)),
      same,
      'chosen'
    ) +
    (!same && best ? column('建议', best.play, stats(best.plan), true, 'best') : '') +
    '</section>'
  );
}
function reviewActions(d) {
  const best = d.entry.advice?.[d.index]?.[0];
  const focus = best?.play || best?.plan?.role === 'support' ? roles[best?.plan?.role] : '';
  const message = best ? (focus ? focus + ' · ' : '') + best.reason : '';
  return (
    '<span class="caption">' +
    esc(message) +
    '</span><div class="inline actions">' +
    btn('scene', d.scene ? '看对比' : '看牌桌', 'quiet') +
    btn('alternatives', '看走法', 'secondary', !best) +
    btn('retry', '重练', 'primary') +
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
  if (choices.length) add('建议', choices[0].play, choices[0].plan, choices[0].reason);
  add(d.timeout ? '超时托管' : '原选择', d.actual, d.assessment?.plan);
  if (d.tried) add('重练', d.attempt, d.retryPlan);
  for (const a of choices.slice(1))
    if (!rows.some((x) => equivalent(x.play, a.play))) add('备选', a.play, a.plan, a.reason);
  modal(
    '第 ' + (d.index + 1) + ' 步',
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
    let plan = d.entry.advice?.[d.index]?.find((a) => equivalent(a.play, play))?.plan;
    if (!plan && equivalent(play, d.actual)) plan = d.assessment?.plan;
    if (!plan) {
      const used = play?.cards || [],
        counts = countsAt(d);
      counts[d.seat] -= used.length;
      plan = await api('remaining', {
        level: d.level,
        seat: d.seat,
        counts,
        cards: d.hand.filter((id) => !used.includes(id)),
        played: [...d.played, ...used],
        exchanges: beforeDecision(d)
          .filter((e) => ['tribute', 'return'].includes(e.action) && e.play && e.to != null)
          .map((e) => [e.action, e.seat, e.to, e.play.cards[0]]),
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
    openStep(replay.entry, replay.index + (e.key === 'ArrowRight' ? 1 : -1));
  }
});
