use super::{Config, Entry};
use arena_core::hand_rank;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};

const RANKS: &[u8] = b"23456789TJQKA";
const SUITS: &[u8] = b"cdhs";

pub fn name(id: u8) -> String {
    format!(
        "{}{}",
        RANKS[(id / 4) as usize] as char,
        SUITS[(id % 4) as usize] as char
    )
}

fn card(raw: &[u8]) -> Result<u8, String> {
    let [r, s] = raw else {
        return Err("Expected a card such as As".into());
    };
    let r = RANKS.iter().position(|v| v == r).ok_or("Invalid rank")?;
    let s = SUITS.iter().position(|v| v == s).ok_or("Invalid suit")?;
    Ok((r * 4 + s) as u8)
}

pub struct Combo {
    pub label: String,
    pub ids: [u8; 2],
    mask: u64,
    pub weight: f64,
    same: Option<usize>,
}

fn hands(entries: &[Entry], board: u64) -> Result<Vec<Combo>, String> {
    let mut out = vec![];
    let mut used = HashSet::new();
    for item in entries {
        let (label, weight) = match item {
            Entry::Bare(label) => (label, 1.0),
            Entry::Weighted { combo, weight } => (combo, *weight),
        };
        if label.len() != 4 || !weight.is_finite() || weight <= 0.0 {
            return Err("Expected a combo such as AsKd and positive weight".into());
        }
        let (a, b) = label.as_bytes().split_at(2);
        let ids = [card(a)?, card(b)?];
        let mask = (1u64 << ids[0]) | (1u64 << ids[1]);
        if mask.count_ones() != 2 || mask & board != 0 || !used.insert(mask) {
            return Err(format!("Duplicate or board-blocked combo {label}"));
        }
        out.push(Combo {
            label: label.clone(),
            ids,
            mask,
            weight,
            same: None,
        });
    }
    Ok(out)
}

fn normalize(range: &mut [Combo]) -> Result<(), String> {
    let mut total: f64 = range.iter().map(|h| h.weight).sum();
    let mut scale = 1.;
    if !total.is_finite() {
        // Only ratios matter. Two valid finite weights can overflow their sum.
        scale = range.iter().map(|h| h.weight).fold(0.0, f64::max);
        total = range.iter().map(|h| h.weight / scale).sum();
    }
    for h in range.iter_mut().filter(|h| h.weight > 0.) {
        h.weight = (h.weight / scale) / total;
        if h.weight < 1e-12 {
            return Err("Weights too skewed for stable normalization".into());
        }
    }
    Ok(())
}

// Each board has at most 2 x 1,326 private hands. Replace the six-byte
// evaluator key with its ordinal within this board and the two opposing
// sweep boundaries, keeping the rank cache at eight bytes per holding.
#[derive(Clone, Copy, Default)]
pub(super) struct Row {
    pub index: u16,
    pub rank: u16,
    pub lower: u16,
    pub upper: u16,
}

fn order_river(rows: &mut [Vec<Row>; 2], ranked: &mut [([u8; 6], u16, u8)]) {
    // Secondary sort by index preserves the accumulation order within ties.
    ranked.sort_unstable();
    let mut start = 0;
    for group in ranked.chunk_by(|a, b| a.0 == b.0) {
        let lower = [rows[0].len() as u16, rows[1].len() as u16];
        let mut upper = lower;
        for &(_, _, seat) in group {
            upper[seat as usize] += 1;
        }
        for &(_, index, seat) in group {
            let seat = seat as usize;
            rows[seat].push(Row {
                index,
                rank: start,
                lower: lower[1 - seat],
                upper: upper[1 - seat],
            });
        }
        start += group.len() as u16;
    }
    debug_assert!(rows
        .iter()
        .all(|list| list.is_sorted_by_key(|row| row.rank)));
}

pub struct Board {
    pub cards: Vec<u8>,
    pub order: Arc<[Vec<Row>; 2]>,
    pub score_id: usize,
    pub next: Vec<(u8, usize)>,
    pub show_cost: usize,
    runouts: Option<Box<Runouts>>,
}
// An all-in on the flop or turn fixes the betting line. Store only the
// signed *counts*, never range weights or EVs, across passes and workers.
type Runouts = OnceLock<Box<[i16]>>;
pub struct Deck {
    pub half: f64,
    pub rake_bps: u64,
    rake_cap: u64,
    pub hands: [Vec<Combo>; 2],
    pub boards: Vec<Board>,
    // Representative board for each distinct set of public cards.
    pub representatives: Vec<usize>,
    pub pairs: usize,
    pub mass: f64,
}

// Inclusion-exclusion: a duplicate holding appears in both card buckets.
struct Pool {
    mass: f64,
    cards: [f64; 52],
    common: u64,
}
impl Pool {
    fn new() -> Self {
        Self {
            mass: 0.0,
            cards: [0.0; 52],
            common: u64::MAX,
        }
    }
    fn add(&mut self, h: &Combo, w: f64) {
        if w == 0.0 {
            return;
        }
        self.common &= h.mask;
        self.mass += w;
        for c in h.ids {
            self.cards[c as usize] += w;
        }
    }
    fn compatible(&self, h: &Combo, duplicate: f64) -> f64 {
        let [a, b] = h.ids;
        self.mass - self.cards[a as usize] - self.cards[b as usize] + duplicate
    }

    fn weight(
        &self,
        h: &Combo,
        duplicate: f64,
        rows: &[Row],
        hands: &[Combo],
        reach: &[f64],
    ) -> f64 {
        let v = self.compatible(h, duplicate);
        if v > self.mass * 1e-6 {
            v
        } else if self.common & h.mask != 0 {
            // Includes an empty pool or a blocker shared by every live combo.
            0.0
        } else {
            // Near-complete blocking can erase the remaining weight in the
            // subtractions above. Sum only legal opponents in this rank slice.
            rows.iter()
                .filter(|row| h.mask & hands[row.index as usize].mask == 0)
                .map(|row| reach[row.index as usize])
                .sum()
        }
    }
}

impl Deck {
    // The two terminal stakes include half the starting pot apiece.
    // An unmatched bet has already been returned by the tree builder.
    pub fn fee(&self, stake: f64) -> f64 {
        if self.rake_bps == 0 {
            return 0.;
        }
        let gross = (2. * stake) as u64;
        (gross * self.rake_bps / 10_000).min(self.rake_cap) as f64
    }

    pub fn find_hand(&self, board: usize, actor: usize, label: &str) -> Option<usize> {
        if label.len() != 4 {
            return None;
        }
        let (a, b) = label.as_bytes().split_at(2);
        let mask = (1u64 << card(a).ok()?) | (1u64 << card(b).ok()?);
        let rows = &self.boards[board].order;
        if !rows[1 - actor]
            .iter()
            .any(|row| self.hands[1 - actor][row.index as usize].mask & mask == 0)
        {
            return None;
        }
        rows[actor]
            .iter()
            .map(|row| row.index as usize)
            .find(|&i| self.hands[actor][i].mask == mask)
    }

    pub fn new(cfg: &Config) -> Result<Self, String> {
        Self::prepare::<true>(cfg)
    }

    pub(super) fn for_estimate(cfg: &Config) -> Result<Self, String> {
        Self::prepare::<false>(cfg)
    }

    fn prepare<const RANK: bool>(cfg: &Config) -> Result<Self, String> {
        let board = cfg
            .board
            .iter()
            .map(|s| card(s.as_bytes()))
            .collect::<Result<Vec<_>, _>>()?;
        let mask = board.iter().fold(0u64, |acc, c| acc | (1u64 << c));
        if mask.count_ones() as usize != board.len() {
            return Err("Duplicate board card".into());
        }
        let mut ranges = [hands(&cfg.oop, mask)?, hands(&cfg.ip, mask)?];
        let mut pairs = 0;
        let mut seen = vec![false; ranges[1].len()];
        let [left, right] = &mut ranges;
        for (i, a) in left.iter_mut().enumerate() {
            let before = pairs;
            for (j, b) in right.iter_mut().enumerate() {
                if a.mask == b.mask {
                    a.same = Some(j);
                    b.same = Some(i);
                }
                if a.mask & b.mask == 0 {
                    pairs += 1;
                    seen[j] = true;
                }
            }
            // A range against a known holding commonly contains some
            // impossible hands. Retain their indices for exports and saved
            // strategies, but exclude their weights before normalization.
            if before == pairs {
                a.weight = 0.;
            }
        }
        if pairs == 0 {
            return Err("No compatible opponent combinations".into());
        }
        for (b, possible) in right.iter_mut().zip(seen) {
            if !possible {
                b.weight = 0.;
            }
        }
        normalize(left)?;
        normalize(right)?;
        let mut mass = 0.0;
        for a in left.iter() {
            for b in right.iter() {
                if a.mask & b.mask == 0 {
                    mass += a.weight * b.weight;
                }
            }
        }
        let max_boards = match board.len() {
            3 => 2402,
            4 => 49,
            _ => 1,
        };
        // A-then-B and B-then-A have different betting paths
        // but identical blocker sets and final ranks.
        let max_scores = if board.len() == 3 {
            1 + 49 + 49 * 48 / 2
        } else {
            max_boards
        };
        if max_scores * (left.len() + right.len()) * std::mem::size_of::<Row>() > 24_000_000 {
            return Err("Board cache exceeds budget. Reduce ranges or start later.".into());
        }
        let mut deck = Self {
            half: cfg.pot as f64 * 0.5,
            rake_bps: cfg.rake_bps,
            rake_cap: cfg.rake_cap,
            hands: ranges,
            boards: Vec::with_capacity(max_boards),
            representatives: Vec::with_capacity(max_scores),
            mass,
            pairs,
        };
        deck.expand::<RANK>(&board, mask, &mut HashMap::with_capacity(max_scores));
        Ok(deck)
    }

    // Rank once per public board and holding, shared by every betting line.
    fn expand<const RANK: bool>(
        &mut self,
        cards: &[u8],
        mask: u64,
        rivers: &mut HashMap<u64, usize>,
    ) -> Option<usize> {
        if let Some(&prior) = rivers.get(&mask) {
            let cached = &self.boards[prior];
            let id = self.boards.len();
            self.boards.push(Board {
                cards: cards.to_vec(),
                order: Arc::clone(&cached.order),
                score_id: cached.score_id,
                next: vec![],
                show_cost: cached.show_cost,
                runouts: None,
            });
            return Some(id);
        }
        let mut pools = [Pool::new(), Pool::new()];
        for (s, hands) in self.hands.iter().enumerate() {
            for h in hands {
                if h.mask & mask == 0 {
                    pools[s].add(h, 1.0);
                }
            }
        }
        let mut seven = [0; 7];
        seven[..cards.len()].copy_from_slice(cards);
        let mut order: [Vec<Row>; 2] =
            std::array::from_fn(|s| Vec::with_capacity(self.hands[s].len()));
        let river = RANK && cards.len() == 5;
        let mut ranked = if river {
            Vec::with_capacity(self.hands[0].len() + self.hands[1].len())
        } else {
            Vec::new()
        };
        for (s, list) in order.iter_mut().enumerate() {
            let mut viable = false;
            for (i, h) in self.hands[s].iter().enumerate() {
                if h.mask & mask != 0 {
                    continue;
                }
                viable |= pools[1 - s].compatible(h, usize::from(h.same.is_some()) as f64) > 0.0;
                if river {
                    seven[5..].copy_from_slice(&h.ids);
                    let rank = hand_rank(&seven).expect("validated seven distinct cards");
                    ranked.push((rank, i as u16, s as u8));
                } else {
                    list.push(Row {
                        index: i as u16,
                        ..Row::default()
                    });
                }
            }
            if !viable {
                return None;
            }
        }
        if river {
            order_river(&mut order, &mut ranked);
        } else {
            // Before the river all board-compatible rows have the same rank.
            for seat in 0..2 {
                let count = order[1 - seat].len() as u16;
                for row in &mut order[seat] {
                    row.upper = count;
                }
            }
        }
        let id = self.boards.len();
        let show_cost = order[0].len() + order[1].len();
        let score_id = self.representatives.len();
        self.representatives.push(id);
        if cards.len() == 5 {
            rivers.insert(mask, id);
        }
        // At most 1 flop and 49 turns, for < 800 KiB in addition to ranks.
        // Larger products use the linear sweeps. Estimates still charge the
        // full sweep cost, including the first visit and uncached CUDA path.
        let cache = RANK && cards.len() < 5 && self.hands[0].len() * self.hands[1].len() <= 8192;
        self.boards.push(Board {
            cards: cards.to_vec(),
            order: Arc::new(order),
            score_id,
            next: vec![],
            show_cost,
            runouts: cache.then(Box::default),
        });
        if cards.len() < 5 {
            let mut run = cards.to_vec();
            for c in 0..52u8 {
                if mask & (1 << c) != 0 {
                    continue;
                }
                run.push(c);
                if let Some(child) = self.expand::<RANK>(&run, mask | (1 << c), rivers) {
                    let cost = self.boards[child].show_cost;
                    self.boards[id].show_cost += cost;
                    self.boards[id].next.push((c, child));
                }
                run.pop();
            }
        }
        Some(id)
    }

    pub fn compatible(&self, board: usize, seat: usize, opp: &[f64], out: &mut [f64]) {
        let rows = &self.boards[board].order;
        let mut pool = Pool::new();
        for row in &rows[1 - seat] {
            let i = row.index as usize;
            pool.add(&self.hands[1 - seat][i], opp[i]);
        }
        out.fill(0.0);
        for row in &rows[seat] {
            let i = row.index as usize;
            let h = &self.hands[seat][i];
            out[i] = pool.weight(
                h,
                h.same.map_or(0.0, |j| opp[j]),
                &rows[1 - seat],
                &self.hands[1 - seat],
                opp,
            );
        }
    }

    fn count_runouts(&self, board: &Board) -> Box<[i16]> {
        let [left, right] = &self.hands;
        let mut counts = vec![0i16; left.len() * right.len()];
        for &(_, child) in &board.next {
            let next = &self.boards[child];
            if let Some(cache) = &next.runouts {
                // A legal pair has exactly 45 x 44 ordered flop runouts.
                let turn = cache.get_or_init(|| self.count_runouts(next));
                for (total, &n) in counts.iter_mut().zip(turn.iter()) {
                    *total += n;
                }
                continue;
            }
            debug_assert_eq!(next.cards.len(), 5);
            let [a, b] = next.order.as_ref();
            for hero in a {
                let i = hero.index as usize;
                let row = &mut counts[i * right.len()..(i + 1) * right.len()];
                for (others, sign) in [
                    (&b[..hero.lower as usize], 1),
                    (&b[hero.upper as usize..], -1),
                ] {
                    for villain in others {
                        let j = villain.index as usize;
                        if left[i].mask & right[j].mask == 0 {
                            row[j] += sign;
                        }
                    }
                }
            }
        }
        counts.into_boxed_slice()
    }

    // Signed win-loss mass in one sweep each way. Strict comparisons exclude
    // ties and hence identical opponent combos, whose correction is zero here.
    pub fn showdown(&self, id: usize, seat: usize, opp: &[f64], unit: f64, out: &mut [f64]) {
        let board = &self.boards[id];
        if let Some(cache) = &board.runouts {
            let counts = cache.get_or_init(|| self.count_runouts(board));
            let factor = unit
                / if board.cards.len() == 3 {
                    45. * 44.
                } else {
                    44.
                };
            let rows = counts.chunks_exact(self.hands[1].len());
            if seat == 0 {
                for (v, row) in out.iter_mut().zip(rows) {
                    let mass: f64 = row.iter().zip(opp).map(|(&n, &w)| f64::from(n) * w).sum();
                    *v += factor * mass;
                }
            } else {
                for (row, &w) in rows.zip(opp) {
                    let scale = factor * w;
                    for (v, &n) in out.iter_mut().zip(row) {
                        *v -= scale * f64::from(n);
                    }
                }
            }
            return;
        }
        if !board.next.is_empty() {
            let factor = unit / (48 - board.cards.len()) as f64;
            for &(_, child) in &board.next {
                self.showdown(child, seat, opp, factor, out);
            }
            return;
        }
        let mine = &board.order[seat];
        let theirs = &board.order[1 - seat];
        let our_hands = &self.hands[seat];
        let their_hands = &self.hands[1 - seat];
        let mut wins = Pool::new();
        let mut j = 0;
        for row in mine {
            let i = row.index as usize;
            while j < row.lower as usize {
                let k = theirs[j].index as usize;
                wins.add(&their_hands[k], opp[k]);
                j += 1;
            }
            out[i] += unit * wins.weight(&our_hands[i], 0.0, &theirs[..j], their_hands, opp);
        }
        let mut losses = Pool::new();
        let mut j = theirs.len();
        for row in mine.iter().rev() {
            let i = row.index as usize;
            while j > row.upper as usize {
                j -= 1;
                let k = theirs[j].index as usize;
                losses.add(&their_hands[k], opp[k]);
            }
            out[i] -= unit * losses.weight(&our_hands[i], 0.0, &theirs[j..], their_hands, opp);
        }
    }
}
