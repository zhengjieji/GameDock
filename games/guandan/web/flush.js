'use strict';

// One window per high card and suit, matching straight_flushes in the
// arranger. Choose physical copies from loose cards before touching a set.
const suitFlush = (() => {
  const suits = ['梅花', '方块', '红桃', '黑桃'];
  const runs = Array.from({ length: 10 }, (_, i) => {
    const high = 14 - i;
    return [high === 5 ? 14 : high - 4, high - 3, high - 2, high - 1, high];
  });
  const disrupts = o => o.bombs || o.flushes || o.weakened;
  const compare = (a, b) => a.flushes - b.flushes || a.bombs - b.bombs ||
    a.crossed - b.crossed ||
    a.play.wild_as.length - b.play.wild_as.length ||
    a.weakened - b.weakened ||
    a.splits - b.splits || a.loose - b.loose || b.play.high - a.play.high;
  let cache;
  function choices() {
    const l = level();
    if (cache?.layout === groups && cache.level === l) return cache.options;
    const copies = Array.from({ length: 52 }, () => []);
    const wilds = [];
    const pile = new Map();
    for (const group of groups) {
      if (group.locked) continue;
      for (const id of group.cards) {
        if (rank(id) > 14) continue;
        pile.set(id, group);
        if (wild(id, l)) wilds.push(id);
        else copies[id % 54].push(id);
      }
    }
    wilds.sort((a, b) => a - b);
    const bomb = (g) => g.kind === 'bomb' || (g.kind === 'rank' && g.cards.length >= 4);
    // There are at most two copies of any face. Compare whole choices so
    // two copies from one group don't unnecessarily split a second group.
    function candidate(s, ranks) {
      const slots = ranks.map(n => copies[(n - 2) * 4 + s]);
      const needed = slots.filter(a => !a.length).length;
      if (needed > wilds.length) return null;
      const cards = [], substitutes = [];
      let best;
      function search(i) {
        if (i === ranks.length) {
          const touched = new Set(cards.map(id => pile.get(id)));
          let splits = 0, bombs = 0, loose = 0, flushes = 0, weakened = 0, crossed = 0;
          for (const g of touched) {
            const left = g.cards.filter(id => !cards.includes(id)).length;
            if (g.kind === 'flush') {
              // Do not offer to extract a run already on the rack. Other
              // windows may reuse its cards, with explicit confirmation.
              if (g.high === ranks[4] && g.cards.some(c => !wild(c, l) && c % 54 % 4 === s)) return;
              flushes++;
            }
            if (!left) continue;
            if (bomb(g)) {
              if (left < 4) bombs++;
              else {
                weakened++;
                if (g.cards.length >= 6 && left < 6) crossed++;
              }
            }
            splits++;
            loose += left;
          }
          const play = { kind: 'flush', high: ranks[4], cards: [...cards], wild_as: [...substitutes] };
          const option = { play, splits, bombs, loose, ranks, flushes, weakened, crossed };
          if (!best || compare(option, best) < 0) best = option;
          return;
        }
        for (const id of slots[i]) {
          cards.push(id);
          search(i + 1);
          cards.pop();
        }
        // Consider a wild when all natural copies belong to a power play.
        if (!slots[i].every(id => bomb(pile.get(id)) || pile.get(id).kind === 'flush')) return;
        for (const id of wilds) {
          if (cards.includes(id)) continue;
          cards.push(id);
          substitutes.push('23456789TJQKA'[ranks[i] - 2] + 'CDHS'[s]);
          search(i + 1);
          substitutes.pop();
          cards.pop();
        }
      }
      search(0);
      return best;
    }
    const options = suits.map((_, s) =>
      runs.map(ranks => candidate(s, ranks)).filter(Boolean).sort(compare));
    cache = { layout: groups, level: l, options };
    return options;
  }
  function buttons() {
    const options = choices();
    return '<div class="suit-flush" role="group" aria-label="提取同花顺">' +
      [3, 2, 0, 1].map(s => {
        const name = '提取' + suits[s] + '同花顺';
        const list = options[s];
        const pick = list.length > 1 || (list.length && disrupts(list[0]));
        return btn('extract-flush', pip(s), red(s) ? 'red' : '', !list.length,
          'data-suit="' + s + '" aria-label="' + name + '" title="' + name + '"' +
          (pick ? ' aria-haspopup="dialog"' : ''));
      }).join('') + '</div>';
  }
  function extract(play) {
    const used = new Set(play.cards);
    const fixed = g => g.locked || (g.kind === 'flush' && g.cards.every(id => !used.has(id)));
    const rest = groups.flatMap(g => {
      if (fixed(g)) return [];
      if (!g.cards.some(id => used.has(id))) return [g];
      return natural(g.cards.filter(id => !used.has(id)), level());
    });
    rest.unshift({ ...play, locked: true });
    groups.forEach((g, i) => {
      if (fixed(g)) rest.splice(i, 0, g);
    });
    setLayout(rest);
  }
  function option({play, bombs, ranks, flushes, weakened}, s) {
    const run = ranks.map((n, i) =>
      '<span' + (wild(play.cards[i], level()) ? ' class="uses-wild"' : '') + '>' +
      levels[n] + pip(s) + '</span>').join('');
    const details = [];
    if (play.wild_as.length) details.push('配 ' + play.wild_as.map(v => wildName(v.slice(0, -1))).join('、'));
    if (flushes) details.push('拆同花顺');
    if (bombs) details.push('拆炸弹');
    else if (weakened) details.push('炸弹变小');
    return btn('select-flush', '<span class="flush-run">' + run + '</span>' +
      '<small>' + details.join(' · ') + '</small>', red(s) ? 'red' : '', false,
      'data-suit="' + s + '" data-high="' + play.high + '"');
  }
  function click(op, b) {
    if (tab !== 'table' || !room || entrusted(room) || room.paused ||
        (!exchanging(room) && room.phase !== 'play')) return;
    const s = Number(b.dataset.suit);
    const options = choices()[s];
    if (op === 'select-flush') {
      const active = dialog.open && dialog.classList.contains('flush-picker') &&
        Number(dialog.dataset.layout) === generation;
      dialog.close();
      if (!active) return toast('手牌已变化，请重新选择');
      const picked = options.find(o => o.play.high === Number(b.dataset.high));
      if (picked) extract(picked.play);
    } else if (options.length === 1 && !disrupts(options[0])) {
      extract(options[0].play);
    } else if (options.length) {
      modal('提取' + suits[s] + '同花顺',
        '<div class="flush-options">' + options.map(o => option(o, s)).join('') + '</div>',
        'flush-picker');
      dialog.dataset.layout = generation;
    }
  }
  return { buttons, click };
})();
