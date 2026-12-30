//! Product of the independent seat weights conditioned on disjoint cards.
//! Enumerate small products; for wide fields on late streets, integrate
//! one opponent analytically instead of scanning a third nested card pair.
use super::Row;
use crate::showdown::Pot;
use arena_core::{ShowdownBoard, ShowdownRank};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};
use std::cmp::Ordering;

const LIMIT: u64 = 4_000_000;
const DECK: u64 = (1 << 52) - 1;

// Each input factor is a binary64 number in [10^-6,1] (the V2 floor is
// 0.002). Its least significant bit is at least 2^-72. Keep all 53 bits
// when subtracting blocked combinations, including after near-total removal.
// Even 1326 full-weight entries require only 83 bits.
const SCALE: f64 = (1u128 << 72) as f64;
fn units(mass: f64) -> i128 {
    debug_assert!((1e-6..=1.000000001).contains(&mass));
    (mass * SCALE) as i128
}

#[derive(Clone, Copy)]
struct Entry {
    cards: [u8; 2],
    mask: u64,
    weight: f64,
    cdf: f64,
}
pub(super) struct Range {
    seat: usize,
    folded: bool,
    entries: Vec<Entry>,
}
impl Range {
    pub(super) fn new(seat: usize, folded: bool, mut combos: Row) -> Self {
        combos.sort_unstable_by_key(|r| r.0);
        let total: i128 = combos.iter().map(|r| units(r.1)).sum();
        let mut cumulative = 0;
        let mut entries = combos
            .into_iter()
            .map(|(cards, mass)| {
                cumulative += units(mass);
                Entry {
                    cards,
                    mask: (1 << cards[0]) | (1 << cards[1]),
                    weight: mass,
                    cdf: cumulative as f64 / total as f64,
                }
            })
            .collect::<Vec<_>>();
        entries.last_mut().unwrap().cdf = 1.;
        Self {
            seat,
            folded,
            entries,
        }
    }
    fn draw(&self, rng: &mut StdRng) -> Entry {
        let p = rng.gen::<f64>();
        self.entries[self.entries.partition_point(|e| e.cdf <= p)]
    }
}
pub(super) struct Input {
    pub hole: [u8; 2],
    pub board: Vec<u8>,
    pub blocked: u64,
    pub viewer: usize,
    pub button: usize,
    pub n: usize,
    pub cost: u64,
    pub rows: Vec<Range>,
    pub pots: Vec<Pot>,
}

struct Layer {
    opponents: u16,
    active: bool,
    amount: u64,
}
struct Prize {
    layers: Vec<Layer>,
    earlier: u16,
    cost: u64,
    contestable: u64,
}
impl Prize {
    fn new(q: &Input) -> Self {
        let offset = |i: usize| (q.n + i - q.button - 1) % q.n;
        let earlier = (0..q.n)
            .filter(|&i| offset(i) < offset(q.viewer))
            .fold(0, |mask, i| mask | (1 << i));
        let layers = q
            .pots
            .iter()
            .map(|p| Layer {
                opponents: p.eligible.iter().fold(0, |m, &i| m | 1 << i),
                amount: p.gross - p.rake,
                active: p.eligible.contains(&q.viewer),
            })
            .collect::<Vec<_>>();
        let contestable = layers.iter().filter(|p| p.active).map(|p| p.amount).sum();
        Prize {
            layers,
            earlier,
            cost: q.cost,
            contestable,
        }
    }
}
#[derive(Clone, Copy, Default)]
struct Outcome {
    // No need to rank two opponents against one another for a caller's EV.
    ahead: u16,
    tied: u16,
}
impl Outcome {
    fn add(mut self, i: usize, rank: Ordering) -> Self {
        match rank {
            Ordering::Greater => self.ahead |= 1 << i,
            Ordering::Equal => self.tied |= 1 << i,
            _ => {}
        }
        self
    }
}

#[derive(Clone, Copy, Default)]
struct Sum {
    sum: f64,
    error: f64,
}
impl Sum {
    fn add(&mut self, x: f64) {
        let v = x - self.error;
        let next = self.sum + v;
        self.error = (next - self.sum) - v;
        self.sum = next;
    }
}
#[derive(Clone, Copy, Default)]
struct Stats {
    win: Sum,
    tie: Sum,
    share: Sum,
    payout: Sum,
}
#[derive(Default)]
struct Accumulator {
    mass: Sum,
    ev: Sum,
    pots: [Stats; 9],
    count: u64,
    mean: f64,
    m2: f64,
}
impl Accumulator {
    fn record<const SAMPLE: bool>(&mut self, plan: &Prize, o: Outcome, mass: f64, count: u64) {
        self.mass.add(mass);
        self.count += count;
        let mut chips = 0u64;
        for (p, s) in plan.layers.iter().zip(&mut self.pots) {
            if !p.active || o.ahead & p.opponents != 0 {
                continue;
            }
            let ties = o.tied & p.opponents;
            let winners = 1 + u64::from(ties.count_ones());
            let ahead = u64::from((ties & plan.earlier).count_ones());
            let paid = p.amount / winners + u64::from(ahead < p.amount % winners);
            if ties == 0 {
                s.win.add(mass)
            } else {
                s.tie.add(mass)
            }
            s.share.add(mass / winners as f64);
            s.payout.add(mass * paid as f64);
            chips += paid;
        }
        let gain = chips as f64 - plan.cost as f64;
        self.ev.add(gain * mass);
        if SAMPLE {
            let delta = gain - self.mean;
            self.mean += delta / self.count as f64;
            self.m2 += delta * (gain - self.mean);
        }
    }
    fn report(&self, q: &Input, plan: &Prize, sampled: bool) -> Result<Value, String> {
        if self.mass.sum <= 0. || !self.mass.sum.is_finite() {
            return Err("按当前范围无法为每位玩家分配互不冲突的底牌，请检查重复牌和阻断牌".into());
        }
        let norm = |v: Sum| v.sum / self.mass.sum;
        let prob = |v: Sum| norm(v).clamp(0., 1.);
        let pots = q
            .pots
            .iter()
            .zip(self.pots)
            .map(|(p, s)| {
                json!({"gross":p.gross,"rake":p.rake,"eligible":p.eligible,"payout":norm(s.payout),
            "win":prob(s.win),"tie":prob(s.tie),"share":prob(s.share)})
            })
            .collect::<Vec<_>>();
        let chips = plan.contestable as f64;
        let count = self.count as f64;
        let (se, margin) = if sampled {
            // The random payoff is bounded by a deterministic interval of
            // length contestable. Fixed N, no stopping based on the EV.
            (
                (self.m2.max(0.) / (count - 1.) / count).sqrt(),
                chips * (40f64.ln() / (2. * count)).sqrt(),
            )
        } else {
            (0., 0.)
        };
        let ev = norm(self.ev);
        let payout = (ev + q.cost as f64).clamp(0., chips);
        let verdict = if sampled && ev.abs() <= margin {
            "uncertain"
        } else if ev.abs() <= 1e-12 * chips.max(1.) {
            "tie"
        } else if ev > 0. {
            "call"
        } else {
            "fold"
        };
        Ok(
            json!({"method":if sampled{"sampled"}else{"exact"},"viewer":q.viewer,"boards":self.count,
            "samples":if sampled{self.count}else{0},"call_add":q.cost,"pot":q.pots.iter().map(|p|p.gross).sum::<u64>(),
            "rake":q.pots.iter().map(|p|p.rake).sum::<u64>(),"contestable":plan.contestable,
            "payout":payout,"required_share":(chips>0.).then(||q.cost as f64/chips),
            "received_share":(chips>0.).then(||payout/chips),"call_ev":ev,"fold_ev":0,
            "se":se,"margin95":margin,"verdict":verdict,"pots":pots}),
        )
    }
}
fn combinations(n: u64, k: u64) -> u64 {
    (0..k).fold(1, |v, i| v * (n - i) / (i + 1))
}

fn enumerate_boards(
    mut deck: u64,
    board: &mut [u8; 5],
    pos: usize,
    apply: &mut impl FnMut([u8; 5]),
) {
    if pos == 5 {
        apply(*board);
        return;
    }
    while deck.count_ones() as usize >= 5 - pos {
        board[pos] = deck.trailing_zeros() as u8;
        deck &= deck - 1;
        enumerate_boards(deck, board, pos + 1, apply);
    }
}
fn showdown(q: &Input, holes: &[[u8; 2]; 9], cards: [u8; 5]) -> Outcome {
    let board = ShowdownBoard::new(cards).unwrap();
    let hero = board.rank(q.hole).unwrap();
    let mut outcome = Outcome::default();
    for r in &q.rows {
        if !r.folded {
            outcome = outcome.add(r.seat, board.rank(holes[r.seat]).unwrap().cmp(&hero));
        }
    }
    outcome
}

struct Evaluator<'a> {
    q: &'a Input,
    prize: &'a Prize,
    acc: Accumulator,
}
impl Evaluator<'_> {
    fn enumerate(&mut self, holes: &mut [[u8; 2]; 9], pos: usize, weight: f64, blocked: u64) {
        let q = self.q;
        if let Some(r) = q.rows.get(pos) {
            for e in &r.entries {
                if e.mask & blocked == 0 {
                    holes[r.seat] = e.cards;
                    self.enumerate(holes, pos + 1, weight * e.weight, blocked | e.mask);
                }
            }
        } else {
            let mut board = [0; 5];
            board[..q.board.len()].copy_from_slice(&q.board);
            enumerate_boards(DECK & !blocked, &mut board, q.board.len(), &mut |b| {
                self.acc
                    .record::<false>(self.prize, showdown(q, holes, b), weight, 1);
            });
        }
    }
    fn sample(&mut self, samples: usize, seed: u64) -> Result<(), String> {
        let mut rng = StdRng::seed_from_u64(seed);
        let q = self.q;
        let mut holes = [[0; 2]; 9];
        let mut board = [0; 5];
        board[..q.board.len()].copy_from_slice(&q.board);
        // The parser removes known cards and rejects duplicates. A row with
        // equal weights on *every* possible pair has a constant number of
        // completions for every legal assignment to the other seats. Delay
        // exactly these rows until the weighted tuple has been accepted.
        let all_pairs = combinations((DECK & !q.blocked).count_ones() as u64, 2);
        let (free, weighted): (Vec<_>, Vec<_>) = q.rows.iter().partition(|r| {
            r.entries.len() as u64 == all_pairs
                && r.entries.iter().all(|e| e.weight == r.entries[0].weight)
        });
        // Reject the entire weighted tuple on a collision. Keeping just
        // its first seat would bias the distribution towards blocking hands.
        'deal: for _ in 0..samples * 64 {
            let mut used = q.blocked;
            for r in &weighted {
                let e = r.draw(&mut rng);
                if used & e.mask != 0 {
                    continue 'deal;
                }
                used |= e.mask;
                holes[r.seat] = e.cards;
            }
            let mut draw = || loop {
                let i = rng.gen_range(0u8..52);
                if used & (1 << i) == 0 {
                    used |= 1 << i;
                    break i;
                }
            };
            for r in &free {
                holes[r.seat] = [draw(), draw()];
            }
            for c in &mut board[q.board.len()..] {
                *c = draw();
            }
            self.acc
                .record::<true>(self.prize, showdown(q, &holes, board), 1., 1);
            if self.acc.count == samples as u64 {
                return Ok(());
            }
        }
        Err("各家范围重叠过多，无法抽取足够的样本。请检查是否有多位玩家只能拿到同一张牌".into())
    }
}

// Conditional last range at a fixed board. A hand can hit a set of blocked
// cards either once or twice. Subtract its mass once per blocker and add
// back the mass of each pair contained in the set. Do this independently
// for wins, ties and losses, preserving every odd-chip outcome.
#[derive(Clone, Copy, Default)]
struct Mass {
    weight: i128,
    count: i32,
}
impl Mass {
    fn add(&mut self, w: i128) {
        self.count += 1;
        self.weight += w;
    }
}
#[derive(Clone, Copy, Default)]
struct Group([Mass; 3]);
struct Last {
    sum: Group,
    by_card: [Group; 52],
    pairs: Vec<Option<(usize, i128)>>,
    seat: usize,
}
fn relation(b: ShowdownBoard, hero: ShowdownRank, folded: bool, cards: [u8; 2]) -> Ordering {
    if folded {
        Ordering::Less
    } else {
        b.rank(cards).unwrap().cmp(&hero)
    }
}
fn pair_index([a, b]: [u8; 2]) -> usize {
    usize::from(a.min(b)) * 52 + usize::from(a.max(b))
}
const ORDERS: [Ordering; 3] = [Ordering::Less, Ordering::Equal, Ordering::Greater];
impl Last {
    fn new(seat: usize) -> Self {
        Self {
            sum: Group::default(),
            by_card: [Group::default(); 52],
            pairs: vec![None; 52 * 52],
            seat,
        }
    }
    fn build(&mut self, board: ShowdownBoard, hero: ShowdownRank, r: &Range, blocked: u64) {
        self.by_card.fill(Group::default());
        self.sum = Group::default();
        self.pairs.fill(None);
        for e in &r.entries {
            if blocked & e.mask != 0 {
                continue;
            }
            let v = match relation(board, hero, r.folded, e.cards) {
                Ordering::Less => 0,
                Ordering::Equal => 1,
                Ordering::Greater => 2,
            };
            let w = units(e.weight);
            self.sum.0[v].add(w);
            for &card in &e.cards {
                self.by_card[card as usize].0[v].add(w);
            }
            self.pairs[pair_index(e.cards)] = Some((v, w));
        }
    }
    fn remaining(&self, mut blocked: u64) -> Group {
        let mut answer = self.sum;
        while blocked != 0 {
            let first = blocked.trailing_zeros() as usize;
            blocked &= blocked - 1;
            for (left, total) in answer.0.iter_mut().zip(self.by_card[first].0) {
                left.count -= total.count;
                left.weight -= total.weight;
            }
            let mut rest = blocked;
            while rest != 0 {
                let other = rest.trailing_zeros() as usize;
                rest &= rest - 1;
                if let Some((i, w)) = self.pairs[first * 52 + other] {
                    answer.0[i].add(w);
                }
            }
        }
        answer
    }
}
struct Fixed<'a> {
    cards: ShowdownBoard,
    hero: ShowdownRank,
    board_mask: u64,
    last: &'a Last,
}
impl Evaluator<'_> {
    fn prefix(&mut self, b: &Fixed<'_>, pos: usize, blocked: u64, weight: f64, o: Outcome) {
        if pos + 1 == self.q.rows.len() {
            for (v, m) in ORDERS.into_iter().zip(b.last.remaining(blocked).0) {
                if m.count > 0 {
                    self.acc.record::<false>(
                        self.prize,
                        o.add(b.last.seat, v),
                        weight * (m.weight as f64 / SCALE),
                        m.count as u64,
                    );
                }
            }
            return;
        }
        let r = &self.q.rows[pos];
        for e in &r.entries {
            if (b.board_mask | blocked) & e.mask == 0 {
                let v = relation(b.cards, b.hero, r.folded, e.cards);
                self.prefix(
                    b,
                    pos + 1,
                    blocked | e.mask,
                    weight * e.weight,
                    o.add(r.seat, v),
                );
            }
        }
    }
    fn integrate_last(&mut self) {
        let q = self.q;
        let last = q.rows.last().unwrap();
        let mut cards = [0; 5];
        cards[..q.board.len()].copy_from_slice(&q.board);
        let mut conditional = Last::new(last.seat);
        enumerate_boards(DECK & !q.blocked, &mut cards, q.board.len(), &mut |board| {
            let board_mask = board.iter().fold(0u64, |m, c| m | (1 << c));
            let cards = ShowdownBoard::new(board).unwrap();
            let hero = cards.rank(q.hole).unwrap();
            conditional.build(cards, hero, last, board_mask);
            let state = Fixed {
                cards,
                hero,
                board_mask,
                last: &conditional,
            };
            self.prefix(&state, 0, 0, 1., Outcome::default());
        });
    }
}

pub(super) fn compute(mut q: Input, samples: usize, seed: u64) -> Result<Value, String> {
    q.rows.sort_by_key(|r| r.entries.len());
    let prize = Prize::new(&q);
    let mut ev = Evaluator {
        q: &q,
        prize: &prize,
        acc: Accumulator::default(),
    };
    let deck = 50 - q.board.len() as u64;
    let missing = 5 - q.board.len() as u64;
    let mut product = 1u64;
    let mut prefix = 0u64;
    for r in &q.rows {
        prefix = prefix.saturating_add(product);
        product = product.saturating_mul(r.entries.len() as u64);
    }
    let direct = product.saturating_mul(combinations(deck - 2 * q.rows.len() as u64, missing));
    let last = q.rows.last().unwrap().entries.len() as u64;
    let integrated = combinations(deck, missing).saturating_mul(prefix.saturating_add(last));
    // The work estimate depends on support sizes alone, not on winners,
    // sample noise, machine speed or the time a worker happened to get.
    // Even a small enough Cartesian product can cost far more than
    // grouping. Allow for clearing the blocker table on each new board.
    let cheaper = integrated
        .saturating_add(combinations(deck, missing) * 52 * 52)
        .saturating_mul(3)
        < direct;
    let sampled = if integrated <= LIMIT && q.board.len() >= 3 && (direct > LIMIT || cheaper) {
        ev.integrate_last();
        false
    } else if direct <= LIMIT {
        ev.enumerate(&mut [[0; 2]; 9], 0, 1., q.blocked);
        false
    } else {
        ev.sample(samples, seed)?;
        true
    };
    ev.acc.report(&q, &prize, sampled)
}

#[cfg(test)]
mod tests;
