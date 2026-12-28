//! Exact river equity against 3–8 mutually disjoint uniform hands.
//! Count unordered sets of pairs. Each k-pair matching has k! equally
//! likely seat assignments, so the multiplier cancels in the ratio.
use super::{index, ranked_hands, N};
use std::{collections::HashMap, sync::OnceLock, time::Instant};

pub(super) struct Fields {
    deck: u64,
    strength: Box<[u16; N]>,
    class: [usize; 52],
    values: Vec<OnceLock<Distribution>>,
}

pub(super) struct Distribution {
    shares: [f64; 9],
    counts: Counts,
}
impl Fields {
    pub(super) fn new(board: &[u8; 5]) -> Self {
        let mut deck = (1u64 << 52) - 1;
        let mut suits = [0; 4];
        for &card in board {
            deck ^= 1u64 << card;
            suits[card as usize % 4] += 1;
        }
        // Only a suit with at least three board cards can make a flush.
        // Cards of a rank in every other suit are interchangeable, including
        // as blockers to any future pair. This cache lives on one board.
        let class = std::array::from_fn(|i| 2 * (i / 4) + usize::from(suits[i % 4] >= 3));
        let ranked = ranked_hands(board);
        let mut strength = Box::new([0; N]);
        for (level, group) in ranked.chunk_by(|a, b| a.0 == b.0).enumerate() {
            for (_, hand) in group {
                strength[hand.index] = level as u16;
            }
        }
        Self {
            deck,
            strength,
            class,
            values: (0..26 * 26).map(|_| OnceLock::new()).collect(),
        }
    }

    pub(super) fn shares(&self, hole: [u8; 2]) -> &[f64; 9] {
        &self
            .try_shares(hole, None)
            .expect("unlimited computation")
            .shares
    }

    pub(super) fn try_shares(
        &self,
        hole: [u8; 2],
        deadline: Option<Instant>,
    ) -> Option<&Distribution> {
        let [a, b] = hole.map(|i| self.class[i as usize]);
        let cell = &self.values[26 * a.min(b) + a.max(b)];
        if let Some(ready) = cell.get() {
            return Some(ready);
        }
        // A sizing pilot may time out earlier than validation. Never cache
        // a partial result or force another worker to wait for this one.
        let (cards, graph) = self.graph(hole);
        let mut memo = Memo {
            deadline,
            ..Default::default()
        };
        let counts = graph.count(cards, &mut memo)?;
        Some(cell.get_or_init(|| Distribution {
            shares: equity(&counts, 45),
            counts,
        }))
    }

    fn graph(&self, hole: [u8; 2]) -> (u64, Graph) {
        let cards = self.deck & !(1u64 << hole[0] | 1u64 << hole[1]);
        let hero = self.strength[index(hole)];
        let mut edges = [[0; 3]; 52];
        for a in bits(cards) {
            for b in bits(cards & !((2u64 << a) - 1)) {
                let other = self.strength[a * 52 + b];
                let outcome = if hero > other {
                    WIN
                } else if hero == other {
                    TIE
                } else {
                    LOSS
                };
                edges[a][outcome] |= 1 << b;
                edges[b][outcome] |= 1 << a;
            }
        }
        let flush = bits(cards)
            .filter(|&i| self.class[i] % 2 == 1)
            .fold(0, |s, i| s | (1 << i));
        (cards, Graph::new(edges, cards, flush))
    }
}

const FACT: [i128; 9] = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const fn choose(n: usize, k: usize) -> i128 {
    if k > n {
        0
    } else {
        FACT[n] / FACT[k] / FACT[n - k]
    }
}

// Complete each k-seat deal to eight seats. Every subset of t tied
// seats has t!(k-t)! possible orders per matching. A common factor of
// 144 cancels exactly for all 0 <= t <= k <= 8, keeping even 2^53 chips
// within signed i128. The last conversion cannot change the EV sign.
const WEIGHT: [i128; 45] = {
    let mut weights = [0; 45];
    let mut tail = 1i128;
    let mut k = 8;
    loop {
        let mut t = 0;
        while t <= k {
            let ways = tail * FACT[t] * FACT[k - t];
            assert!(ways % 144 == 0);
            weights[start(k) + t] = ways / 144;
            t += 1;
        }
        if k == 0 {
            break;
        }
        let n = 47 - 2 * k as i128;
        tail *= n * (n - 1) / 2;
        k -= 1;
    }
    weights
};

fn odd_sets(k: usize, t: usize, before: usize, remainder: usize) -> i128 {
    // A caller receives an odd chip iff fewer than remainder tied rivals
    // precede them clockwise after the button. Rivals are exchangeable.
    (0..remainder)
        .map(|j| choose(before, j) * choose(k - before, t - j))
        .sum()
}

impl Distribution {
    pub(super) fn closing_ev(
        &self,
        hand: &arena_core::Hand,
        seat: usize,
        net: &[u64; 9],
        call: u64,
    ) -> f64 {
        let order = hand.opposing_seats(seat);
        let button = hand.button();
        let mut before = 0;
        let mut ev = (i128::from(net[0]) - i128::from(call)) * WEIGHT[0];
        for (i, &other) in order.iter().take_while(|&&p| p != u8::MAX).enumerate() {
            let other = usize::from(other);
            before += usize::from((other <= button, other) < (seat <= button, seat));
            let k = i + 1;
            if net[k] == 0 {
                continue;
            }
            for t in 0..=k {
                let id = start(k) + t;
                if self.counts[id] == 0 {
                    continue;
                }
                let winners = (t + 1) as u64;
                let per_set = i128::from(net[k] / winners);
                let odd = odd_sets(k, t, before, (net[k] % winners) as usize);
                ev += i128::from(self.counts[id]) * WEIGHT[id] * (per_set * choose(k, t) + odd);
            }
        }
        (ev / WEIGHT[0]) as f64 + (ev % WEIGHT[0]) as f64 / WEIGHT[0] as f64
    }
}

const WIN: usize = 0;
const TIE: usize = 1;
const LOSS: usize = 2;
struct Graph {
    edges: [[u64; 3]; 52],
    flush: u64,
    differs: [u64; 52],
}

fn bits(mut cards: u64) -> impl Iterator<Item = usize> {
    std::iter::from_fn(move || {
        if cards == 0 {
            return None;
        }
        let bit = cards.trailing_zeros() as usize;
        cards &= cards - 1;
        Some(bit)
    })
}

// Row k stores counts for 0..=k tied hands and no superior hands.
// Even the complete graph fits: 45! / (29! 2^8 8!) < 1.32e18.
type Counts = [u64; 45];

#[derive(Default)]
struct Memo {
    index: HashMap<u64, usize>,
    rows: Vec<Counts>,
    deadline: Option<Instant>,
    visited: usize,
}
const fn start(k: usize) -> usize {
    k * (k + 1) / 2
}

impl Graph {
    fn new(edges: [[u64; 3]; 52], cards: u64, flush: u64) -> Self {
        // On a three-flush board against a made hand below a flush,
        // any two cards of that suit beat the hero. Track exceptions to
        // each off-suit card's most common result against that suit.
        let flush = if bits(flush).all(|i| (flush & !(1 << i)) & !edges[i][LOSS] == 0) {
            flush
        } else {
            0
        };
        let mut differs = [0u64; 52];
        if flush != 0 {
            for i in bits(cards & !flush) {
                let common = edges[i]
                    .iter()
                    .max_by_key(|&&e| (e & flush).count_ones())
                    .unwrap();
                for a in bits(flush & !common) {
                    differs[a] |= 1 << i;
                }
            }
        }
        Self {
            edges,
            flush,
            differs,
        }
    }

    // Once the remaining graph contains no exceptions for a suited card,
    // only the number of such cards matters. Other cards retain their IDs.
    fn key(&self, cards: u64) -> u64 {
        let mut keep = cards & !self.flush;
        for i in bits(cards & self.flush) {
            if self.differs[i] & cards != 0 {
                keep |= 1 << i;
            }
        }
        keep | (u64::from((cards ^ keep).count_ones()) << 52)
    }

    // For one card assume all partners have its most common result.
    // Recurse separately only for exceptions to that assumption.
    fn pivot(&self, cards: u64, n: u32) -> (usize, usize) {
        let mut best = (0, 0, 0);
        for a in bits(cards) {
            for (outcome, mask) in self.edges[a].iter().enumerate() {
                let count = (cards & mask).count_ones();
                if count + 1 == n {
                    return (a, outcome);
                }
                if count > best.0 {
                    best = (count, a, outcome);
                }
            }
        }
        (best.1, best.2)
    }

    fn count(&self, cards: u64, memo: &mut Memo) -> Option<Counts> {
        if memo.visited % 32 == 0 && memo.deadline.is_some_and(|end| Instant::now() >= end) {
            return None;
        }
        memo.visited += 1;
        let n = cards.count_ones();
        if n < 2 {
            let mut empty = [0; 45];
            empty[0] = 1;
            return Some(empty);
        }
        let key = self.key(cards);
        if let Some(&i) = memo.index.get(&key) {
            return Some(memo.rows[i]);
        }
        let (a, base) = self.pivot(cards, n);
        let rest = cards ^ (1 << a);
        let mut result = self.count(rest, memo)?;
        let upto = 8.min(n as usize / 2);
        // Either a is unused, or it joins any of the n-1-2(k-1) cards
        // left by an existing matching of size k-1. Descend in k so each
        // source row still represents the graph without a.
        if base != LOSS {
            for k in (1..=upto).rev() {
                let free = u64::from(n) + 1 - 2 * k as u64;
                for t in 0..k {
                    result[start(k) + t + base] += free * result[start(k - 1) + t];
                }
            }
        }
        let mut exceptions = rest & !self.edges[a][base];
        while exceptions != 0 {
            let b = exceptions.trailing_zeros() as usize;
            let bit = 1u64 << b;
            let actual = self.edges[a]
                .iter()
                .position(|&mask| mask & bit != 0)
                .unwrap();
            exceptions ^= bit;
            let mut copies = 1;
            // If swapping b and c preserves all incident results, removing
            // either gives isomorphic subproblems with identical counts.
            for c in bits(exceptions & self.edges[a][actual]) {
                let diff = (self.edges[b][WIN] ^ self.edges[c][WIN])
                    | (self.edges[b][TIE] ^ self.edges[c][TIE]);
                if diff & rest & !(bit | 1 << c) == 0 {
                    copies += 1;
                    exceptions ^= 1 << c;
                }
            }
            let sub = self.count(rest ^ bit, memo)?;
            for k in 1..=upto {
                for t in 0..k {
                    let ways = copies * sub[start(k - 1) + t];
                    if base != LOSS {
                        result[start(k) + t + base] -= ways;
                    }
                    if actual != LOSS {
                        result[start(k) + t + actual] += ways;
                    }
                }
            }
        }
        memo.index.insert(key, memo.rows.len());
        memo.rows.push(result);
        Some(result)
    }
}

fn equity(counts: &Counts, cards: u64) -> [f64; 9] {
    let mut shares = [1.; 9];
    let mut all = 1u64;
    for k in 1..=8 {
        let available = cards + 2 - 2 * k as u64;
        all = all * (available * (available - 1) / 2) / k as u64;
        let chips = (0..=k)
            .map(|t| counts[start(k) + t] as f64 / (t + 1) as f64)
            .sum::<f64>();
        shares[k] = chips / all as f64;
    }
    shares
}

#[cfg(test)]
mod tests;
