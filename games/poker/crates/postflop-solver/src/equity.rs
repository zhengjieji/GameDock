//! Exact heads-up showdown equity on a public flop, turn or river.
//! Range weights are the player's own action likelihoods. Joint card
//! removal is applied here once, before conditioning on future cards.
use crate::{cards::name, Entry};
use arena_core::{ShowdownBoard, ShowdownRank};
use serde::Deserialize;
use serde_json::{json, Value};

mod input;
use input::{Hand, Ranges};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub board: Vec<String>,
    pub oop: Vec<Entry>,
    pub ip: Vec<Entry>,
}

const PRECISION: &str = "Range weights or resulting probabilities exceed f64 precision";

#[derive(Default, Clone, Copy)]
struct Sum {
    value: f64,
    error: f64,
}
impl Sum {
    fn add(&mut self, x: f64) {
        let y = x - self.error;
        let next = self.value + y;
        self.error = (next - self.value) - y;
        self.value = next;
    }
}

type Ranked = (ShowdownRank, u16);

struct Pool {
    mass: Sum,
    cards: [Sum; 52],
    common: u64,
}

impl Pool {
    fn new() -> Self {
        Self {
            mass: Sum::default(),
            cards: [Sum::default(); 52],
            common: u64::MAX,
        }
    }
    fn add(&mut self, hand: &Hand, w: f64) {
        if w != 0. {
            self.mass.add(w);
            self.common &= hand.mask;
            for c in hand.cards {
                self.cards[usize::from(c)].add(w);
            }
        }
    }

    fn legal(
        &self,
        hand: &Hand,
        duplicate: f64,
        rows: &[Ranked],
        hands: &[Hand],
        seat: usize,
    ) -> f64 {
        if self.common & hand.mask != 0 {
            return 0.;
        }
        let [a, b] = hand.cards.map(usize::from);
        // An identical two-card holding was counted in both card buckets.
        // It can occur only in the slice tied with this hand.
        let total = self.mass.value;
        let rest = (total - self.cards[a].value) - (self.cards[b].value - duplicate);
        if rest > total * 0.01 {
            return rest;
        }
        // Nearly complete card removal can lose the remaining mass, even
        // with compensated sums. Accumulate the positive terms directly.
        let mut exact = Sum::default();
        for &(_, id) in rows {
            let opp = &hands[id as usize];
            if opp.mask & hand.mask == 0 {
                exact.add(opp.weight[seat]);
            }
        }
        exact.value
    }
}

#[derive(Default, Clone, Copy)]
struct ResultMass {
    win: [Sum; 2],
    tie: Sum,
}
impl ResultMass {
    fn add(&mut self, other: &Self) {
        for p in 0..2 {
            self.win[p].add(other.win[p].value);
        }
        self.tie.add(other.tie.value);
    }
    fn total(&self) -> f64 {
        self.win[0].value + self.win[1].value + self.tie.value
    }
    fn equity(&self, seat: usize) -> Result<f64, String> {
        probability(self.win[seat].value + 0.5 * self.tie.value, self.total())
    }
}

#[derive(Default, Clone, Copy)]
struct Against {
    win: Sum,
    tie: Sum,
}

struct Sweep<'a> {
    hands: &'a [Hand],
    rows: Vec<Ranked>,
    combos: Vec<[Against; 2]>,
    next: [ResultMass; 52],
    overall: ResultMass,
}

impl<'a> Sweep<'a> {
    fn new(hands: &'a [Hand]) -> Self {
        Self {
            hands,
            rows: Vec::with_capacity(hands.len()),
            combos: vec![[Against::default(); 2]; hands.len()],
            next: [ResultMass::default(); 52],
            overall: ResultMass::default(),
        }
    }

    fn showdown(&mut self, board: [u8; 5], known: usize) {
        let extras = &board[known..];
        let mask = extras.iter().fold(0u64, |s, c| s | 1u64 << c);
        let table = ShowdownBoard::new(board).expect("validated runout");
        self.rows.clear();
        for (i, h) in self.hands.iter().enumerate() {
            if mask & h.mask == 0 && h.weight != [0.; 2] {
                let rank = table.rank(h.cards).expect("legal public and hole cards");
                self.rows.push((rank, i as u16));
            }
        }
        self.rows.sort_unstable_by_key(|r| r.0);
        let mut worse = [Pool::new(), Pool::new()];
        let mut settled = ResultMass::default();
        let mut offset = 0;
        for group in self.rows.chunk_by(|a, b| a.0 == b.0) {
            let mut same = [Pool::new(), Pool::new()];
            for &(_, id) in group {
                let h = &self.hands[id as usize];
                for (seat, pool) in same.iter_mut().enumerate() {
                    pool.add(h, h.weight[seat]);
                }
            }
            for &(_, id) in group {
                let h = &self.hands[id as usize];
                for seat in 0..2 {
                    if h.weight[seat] == 0. {
                        continue;
                    }
                    let opp = 1 - seat;
                    let win = worse[opp].legal(h, 0., &self.rows[..offset], self.hands, opp);
                    let tie = same[opp].legal(h, h.weight[opp], group, self.hands, opp);
                    let stats = &mut self.combos[id as usize][seat];
                    stats.win.add(win);
                    stats.tie.add(tie);
                    settled.win[seat].add(h.weight[seat] * win);
                    if seat == 0 {
                        settled.tie.add(h.weight[seat] * tie);
                    }
                }
            }
            for &(_, id) in group {
                let h = &self.hands[id as usize];
                for (seat, pool) in worse.iter_mut().enumerate() {
                    pool.add(h, h.weight[seat]);
                }
            }
            offset += group.len();
        }
        self.overall.add(&settled);
        // On a flop, either member of an unordered runout can be the turn.
        for &card in extras {
            self.next[card as usize].add(&settled);
        }
    }

    fn side(&self, seat: usize, ranges: &Ranges, runouts: usize) -> Result<Value, String> {
        let mut combos = Vec::with_capacity(ranges.labels[seat].len());
        for (label, i) in &ranges.labels[seat] {
            let h = &self.hands[*i];
            let compatible = h.compatible[seat].value;
            if compatible == 0. {
                combos.push(json!({"combo":label,"reach":0.,"win":null,"tie":null,"equity":null}));
                continue;
            }
            let reach = probability(h.weight[seat] * compatible, ranges.mass)?;
            let against = self.combos[*i][seat];
            let denominator = compatible * runouts as f64;
            let win = probability(against.win.value, denominator)?;
            let tie = probability(against.tie.value, denominator)?;
            let equity = probability(against.win.value + 0.5 * against.tie.value, denominator)?;
            combos.push(json!({"combo":label,"reach":reach,"win":win,"tie":tie,"equity":equity}));
        }
        let total = self.overall.total();
        Ok(json!({
            "win":probability(self.overall.win[seat].value,total)?,
            "tie":probability(self.overall.tie.value,total)?,
            "equity":self.overall.equity(seat)?,"combos":combos,
        }))
    }
}

fn probability(part: f64, total: f64) -> Result<f64, String> {
    let p = part / total;
    if !p.is_finite() || !(0.0..=1. + 1e-10).contains(&p) || (part > 0. && p == 0.) {
        return Err(PRECISION.into());
    }
    Ok(p.min(1.))
}

/// Enumerate unordered runouts once. The conditional equity of a hand
/// excludes its own prior, whereas reach includes both players' weights.
pub fn analyze(q: Request) -> Result<Value, String> {
    let known = q.board.len();
    let (mut board, deck, ranges) = input::prepare(&q)?;
    let mut sweep = Sweep::new(&ranges.hands);
    let runouts = match known {
        3 => {
            for (i, &a) in deck.iter().enumerate() {
                board[3] = a;
                for &b in &deck[i + 1..] {
                    board[4] = b;
                    sweep.showdown(board, known);
                }
            }
            990
        }
        4 => {
            for card in deck {
                board[4] = card;
                sweep.showdown(board, known);
            }
            44
        }
        _ => {
            sweep.showdown(board, known);
            1
        }
    };
    let expected = ranges.mass * runouts as f64;
    if (sweep.overall.total() / expected - 1.).abs() > 1e-10 {
        return Err(PRECISION.into());
    }
    let mut next = Vec::new();
    let normalizer = sweep.overall.total() * (5 - known) as f64;
    for (id, stats) in sweep.next.iter().enumerate() {
        if stats.total() > 0. {
            next.push(
                json!({"card":name(id as u8),"probability":probability(stats.total(),normalizer)?,
                             "oop":stats.equity(0)?,"ip":stats.equity(1)?}),
            );
        }
    }
    Ok(
        json!({"board":q.board,"pairs":ranges.pairs,"runouts":runouts,
              "oop":sweep.side(0,&ranges,runouts)?,"ip":sweep.side(1,&ranges,runouts)?,"next":next}),
    )
}

#[cfg(test)]
mod tests;
