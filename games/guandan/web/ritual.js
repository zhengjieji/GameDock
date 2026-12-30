'use strict';

// A reservation belongs to one seat and the next deal. It has its own
// revision, so choosing a card and pressing a button can happen together.
const dealRituals = (() => {
  const names = { wash: '沐手', cut: '切牌' };
  const pending = new Map();
  const roundOf = (r) => r.round ?? 0;
  function current(change, r) {
    return change && change.auth === auth && r && change.round === roundOf(r);
  }
  function pressed(r, op) {
    const change = pending.get(op);
    return current(change, r) ? change.enabled : !!r.rituals[op];
  }
  const title = (op, active) => (active ? '取消下副' : '下副发牌前') + names[op];
  function buttons(r) {
    if (!r.rituals || r.phase === 'match_end') return '';
    const button = (op) => {
      const active = pressed(r, op);
      return btn(op, names[op], 'ritual-toggle', false,
        'aria-pressed="' + active + '" title="' + title(op, active) + '"');
    };
    return '<div class="ritual-controls" role="group" aria-label="下副发牌前">' +
      (r.rituals.can_wash ? button('wash') : '') + button('cut') + '</div>';
  }
  function reflect() {
    if (!room?.rituals) return;
    for (const button of document.querySelectorAll('.ritual-toggle')) {
      const op = button.dataset.do;
      const active = pressed(room, op);
      button.setAttribute('aria-pressed', active);
      button.title = title(op, active);
    }
  }
  function reconcile(data) {
    if (!room || !data.rituals || data.code !== room.code || roundOf(data) !== roundOf(room)) return;
    if (data.rituals.revision < room.rituals?.revision) data.rituals = room.rituals;
    else room.rituals = data.rituals;
    reflect();
  }
  async function toggle(action) {
    if (!room?.rituals || !auth || room.phase === 'match_end' ||
        (action === 'wash' && !room.rituals.can_wash)) return;
    const previous = pending.get(action);
    if (current(previous, room)) {
      previous.enabled = !previous.enabled;
      reflect();
      return;
    }
    const change = { auth, round: roundOf(room), enabled: !pressed(room, action) };
    pending.set(action, change);
    reflect();
    try {
      // Coalesce quick taps, never allow a late cancellation to carry
      // over into the following deal.
      while (current(change, room)) {
        const enabled = change.enabled;
        const data = await api('ritual', authData({ action, enabled, round: change.round }));
        if (!current(change, room)) break;
        reconcile({ ...data, code: auth.code });
        if (enabled === change.enabled) break;
      }
    } catch (error) {
      if (!current(change, room)) return;
      if (error.status !== 409) sync();
      throw error;
    } finally {
      if (pending.get(action) === change) pending.delete(action);
      reflect();
    }
  }

  // The two palms, the falling water and the surface rings move separately.
  const palms =
    '<svg class="ablution" aria-hidden="true" viewBox="0 0 320 218">' +
      '<defs>' +
        '<linearGradient id="palm" x1=".4" y1=".19" x2=".6" y2="1">' +
          '<stop stop-color="#fff4cf"/><stop offset=".55" stop-color="#f6ca8d"/><stop offset="1" stop-color="#c67f52"/>' +
        '</linearGradient>' +
        '<linearGradient id="water" x2=".2" y2="1">' +
          '<stop stop-color="#e7ffff"/><stop offset=".5" stop-color="#8ce3e8"/><stop offset="1" stop-color="#42afb3"/>' +
        '</linearGradient>' +
        '<g id="palm-side" stroke-linejoin="round" stroke-linecap="round">' +
          '<path fill="url(#palm)" stroke="#ffe3ae" stroke-width="1.6" d="M96 160Q95 149 84 136L63 110Q60 106 59 99L58 63C58 55 66 54 69 62L77 92 72 48C71 40 81 38 84 48L95 87 89 40C88 32 99 30 102 40L113 84 110 53C109 45 119 43 122 53L133 98C141 112 152 116 157 137Q160 150 154 177Z"/>' +
          '<path d="M77 92L80 102M95 87L97 96M113 84L115 93" stroke="#cb854c" stroke-width="2.4" fill="none"/>' +
          '<path d="M153 138Q144 118 122 113L100 99Q90 95 86 102Q83 108 91 116L117 141" fill="url(#palm)" stroke="#d49057" stroke-width="2.5"/>' +
          '<path d="M157 145Q155 132 146 123Q142 119 127 114L100 97C91 91 82 101 91 109L116 132Q126 146 125 156L157 165Z" fill="url(#palm)"/>' +
          '<path d="M92 109C82 100 92 91 101 98L124 113Q147 118 153 134" stroke="#fff0be" stroke-width="2.9" fill="none"/>' +
          '<path d="M85 157L157 175 151 199 76 182Z" fill="#417477" stroke="#ffdda4" stroke-width="2"/>' +
          '<path d="M82 166L154 184" stroke="#fce7ad" stroke-width="2"/>' +
        '</g>' +
      '</defs>' +
      '<g class="hand-pair"><use href="#palm-side"/><use href="#palm-side" transform="translate(320 0) scale(-1 1)"/></g>' +
      '<g fill="none" stroke="#a8f2f3" stroke-width="2.2">' +
        '<ellipse class="water-ring" cx="160" cy="120" rx="108" ry="23"/>' +
        '<ellipse class="water-ring second" cx="160" cy="120" rx="108" ry="23"/>' +
      '</g>' +
      '<g class="water-drop"><path fill="url(#water)" stroke="#ddffff" stroke-width="1.8" d="M160 14C156 25 138 43 138 56a22 22 0 0 0 44 0c0-13-18-31-22-42Z"/>' +
      '<path stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round" d="M146 54q1-6 6-11"/></g>' +
      [-1, 1].map(dir => '<g transform="translate(160 116) scale(' + dir + ' 1)" fill="url(#water)">' +
        '<path class="water-splash" d="M3 0Q19-38 40-45Q57-49 52-35Q50-29 39-28Q18-24 3 0Z"/>' +
        '<circle class="spray" r="5" cx="47" cy="-52"/><circle class="spray late" cx="73" cy="-28" r="3.5"/></g>').join('') +
    '</svg>';

  // Two independent, face-down packets. No card identities are used here.
  const packet = '<i class="packet"><span></span></i>';
  function scene(r) {
    const { wash, cut, names: players } = r.intro;
    const table = { ...r, finish: [], names: r.names.map((name,i) => players?.[i] ?? name) };
    const cue = i => {
      const effect = (kind, op, art) =>
        '<div hidden class="seat-cue ' + kind + '" data-seat="' + i +
        '" role="img" aria-label="' + esc(table.names[i]) + ' ' + names[op] + '">' + art +
        '<span class="cue-caption" aria-hidden="true">' + names[op] + '</span></div>';
      return (wash.includes(i) ? effect('wash-scene', 'wash', palms) : '') +
        (cut.includes(i) ? effect('cut-pack', 'cut',
          '<div class="cut-pile" aria-hidden="true">' + packet + packet + '</div>') : '');
    };
    // Keep the same seats and hand area as the first playable frame.
    return '<section id="deal-intro" aria-label="发牌前">' +
      '<section class="felt" aria-label="牌桌">' + [1, 2, 3].map(offset => {
        const i = (r.me + offset) % 4;
        return seatInfo(i, table, false, cue(i));
      }).join('') + '</section>' +
      '<section class="desk"><div class="decision"></div><div class="awaiting-hand">' +
        cue(r.me) + '</div><div class="dock">' + seatLabel(r.me, table) + '</div></section></section>';
  }
  let transition;
  function play(r) {
    clearTimeout(transition);
    const { duration_ms, remaining_ms } = r.intro;
    const elapsed = Math.max(0, duration_ms - remaining_ms +
      (clockState === r ? performance.now() - clockStart : 0));
    const wash = main.querySelector('.wash-scene');
    const cuts = [...main.querySelectorAll('.cut-pack')];
    const switchAt = wash ? 1550 : 0;
    const start = (el, offset) => {
      el.style.setProperty('--elapsed', -Math.max(0, offset) + 'ms');
      el.hidden = false;
    };
    if (wash && elapsed < switchAt) start(wash, elapsed);
    if (!cuts.length) return;
    const next = () => {
      if (wash) wash.hidden = true;
      const offset = performance.now() - startTime + elapsed - switchAt;
      for (const pack of cuts) start(pack, offset);
    };
    const startTime = performance.now();
    if (elapsed >= switchAt) next();
    else transition = setTimeout(next, switchAt - elapsed);
  }
  return { toggle, buttons, reconcile, scene, play };
})();
