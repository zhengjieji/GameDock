//! An independent action-likelihood model for this deal only. Enumerate
//! every legal combination once per decision. Sample all seats jointly,
//! rejecting the *whole* assignment on collision so seat order cannot bias
//! the resulting product of range weights.
use super::{raise, Action, Price, CALL, CHECK, FOLD};
use crate::book::{class, Book};
use arena_core::{hand_rank, Decision, Hand, Observation};
use rand::seq::SliceRandom;
use rand::{rngs::StdRng, Rng};
use std::sync::OnceLock;
use std::time::Instant;

mod marginal;
mod matching;
pub(super) use marginal::Marginals;

const N: usize = 52 * 52;
fn index([a, b]: [u8; 2]) -> usize {
    usize::from(a.min(b)) * 52 + usize::from(a.max(b))
}

#[derive(Clone, Copy)]
struct Candidate {
    cards: [u8; 2],
    mask: u64,
    hand: usize,
    index: usize,
}

fn hands(board: &[u8], hero: &[u8]) -> Vec<Candidate> {
    let mut out = Vec::with_capacity(1326);
    for a in 0..52 {
        if board.contains(&a) || hero.contains(&a) {
            continue;
        }
        for b in a + 1..52 {
            if board.contains(&b) || hero.contains(&b) {
                continue;
            }
            let cards = [a, b];
            out.push(Candidate {
                cards,
                mask: (1 << a) | (1 << b),
                hand: class(cards),
                index: index(cards),
            });
        }
    }
    out
}

fn ranked_hands(board: &[u8]) -> Vec<([u8; 6], Candidate)> {
    let pool = hands(board, &[]);
    let mut cards = [0; 7];
    cards[..board.len()].copy_from_slice(board);
    let rank = |h: &Candidate| {
        let mut c = cards;
        c[board.len()..board.len() + 2].copy_from_slice(&h.cards);
        hand_rank(&c[..board.len() + 2]).unwrap()
    };
    let mut ranked: Vec<_> = pool.into_iter().map(|h| (rank(&h), h)).collect();
    ranked.sort_unstable_by_key(|r| r.0);
    ranked
}

// Exact current made-hand percentile versus one uniform, nonoverlapping
// holding. Rank all pairs together, then subtract both blocked card totals.
// Includes ties at 1/2. No future street or viewer cards enter this table.
fn made(board: &[u8], mut tie_mass: Option<&mut [f64; N]>) -> Box<[f64; N]> {
    let ranked = ranked_hands(board);
    let mut table = Box::new([0.; N]);
    let mut used = [0usize; 52];
    let mut offset = 0;
    let n = 52 - board.len() - 2;
    let denom = (n * (n - 1) / 2) as f64;
    for tied in ranked.chunk_by(|a, b| a.0 == b.0) {
        let mut equal = [0usize; 52];
        for (_, h) in tied {
            for id in h.cards {
                equal[id as usize] += 1;
            }
        }
        for (_, h) in tied {
            let [a, b] = h.cards.map(usize::from);
            let wins = offset - used[a] - used[b];
            // The candidate itself was removed twice.
            let ties = tied.len() + 1 - equal[a] - equal[b];
            table[h.index] = (wins as f64 + 0.5 * ties as f64) / denom;
            if let Some(ref mut p) = tie_mass {
                p[h.index] = ties as f64 / denom;
            }
        }
        for (_, h) in tied {
            for id in h.cards {
                used[id as usize] += 1;
            }
        }
        offset += tied.len();
    }
    table
}

pub(super) struct River {
    board: [u8; 5],
    share: Box<[f64; N]>,
    ties: Box<[f64; N]>,
    joint: OnceLock<Box<[f64; N]>>,
    fields: OnceLock<matching::Fields>,
}

impl River {
    pub(super) fn closing_action(
        &self,
        hand: &Hand,
        seat: usize,
        d: Decision<'_>,
        price: &Price,
    ) -> Option<(Action, f64)> {
        let layers = price.split.as_ref()?;
        if d.board.len() != 5
            || d.opponents < 3
            || d.call == 0
            || (d.all_in && d.stack > d.call)
            || !hand.call_ends_betting(seat)
        {
            return None;
        }
        let dist = self
            .fields
            .get_or_init(|| matching::Fields::new(&self.board))
            .try_shares(d.hole, None)?;
        let ev = dist.closing_ev(hand, seat, &layers.net, d.call);
        Some((if ev >= 0. { CALL } else { FOLD }, ev))
    }

    pub(super) fn prepare_fields(&self, hole: [u8; 2], deadline: Instant) -> bool {
        self.fields
            .get_or_init(|| matching::Fields::new(&self.board))
            .try_shares(hole, Some(deadline))
            .is_some()
    }

    pub(super) fn new(board: &[u8]) -> Self {
        debug_assert_eq!(board.len(), 5);
        let mut ties = Box::new([0.; N]);
        let share = made(board, Some(&mut ties));
        Self {
            board: board.try_into().unwrap(),
            share,
            ties,
            joint: OnceLock::new(),
            fields: OnceLock::new(),
        }
    }

    // Build at most once per public board, shared across review workers.
    // For split pots use uniform, mutually disjoint hands at every depth.
    // Preserve the original independent-hand convention for unsplit pots.
    pub(super) fn layered_equity(&self, hole: [u8; 2], opponents: usize) -> f64 {
        match opponents {
            0 => 1.,
            1 => self.equity(hole, 1),
            2 => self.joint.get_or_init(|| disjoint_two(&self.board))[index(hole)],
            _ => self
                .fields
                .get_or_init(|| matching::Fields::new(&self.board))
                .shares(hole)[opponents],
        }
    }

    pub(super) fn equity(&self, hole: [u8; 2], opponents: usize) -> f64 {
        let id = index(hole);
        if opponents == 1 {
            return self.share[id];
        }
        // Exact vs one uniform holding. For multiple independent draws we
        // integrate the reciprocal share of the pot over every tie count:
        // sum_{k=0..n} C(n,k)*W^(n-k)*T^k/(1+k). This still ignores card
        // collisions *between* other seats in their policy's equity estimate.
        let ties = self.ties[id];
        let win = self.share[id] - 0.5 * ties;
        if ties == 0. {
            return win.powi(opponents as i32);
        }
        let n = (opponents + 1) as i32;
        ((win + ties).powi(n) - win.powi(n)) / (ties * f64::from(n))
    }
}

// Each card indexes a bitset of partners making a worse or tied pair.
// Count ordered pairs of disjoint holdings rather than dealing two hands
// independently. The explicit denominator is C(45,2) * C(43,2).
fn disjoint_two(board: &[u8; 5]) -> Box<[f64; N]> {
    let ranked = ranked_hands(board);
    let mut result = Box::new([0.; N]);
    let mut lower = [0u64; 52];
    for group in ranked.chunk_by(|a, b| a.0 == b.0) {
        let mut equal = [0u64; 52];
        for (_, hand) in group {
            let [a, b] = hand.cards.map(usize::from);
            equal[a] |= 1 << b;
            equal[b] |= 1 << a;
        }
        for (_, hero) in group {
            let (mut wins, mut ties, mut overlaps) = (0, 0, 0);
            for i in 0..52 {
                if hero.mask & (1 << i) != 0 {
                    continue;
                }
                let w = (lower[i] & !hero.mask).count_ones();
                let t = (equal[i] & !hero.mask).count_ones();
                wins += w;
                ties += t;
                overlaps += 3 * w * (w + t) + t * t;
            }
            let (w, t) = (wins / 2, ties / 2);
            // In thirds of a pot, WW pays 3, WT + TW together pay 3,
            // and TT pays 1. Each identical pair was removed at both
            // its cards, so restore one copy for WW and TT.
            let units = 3 * w * (w + t + 1) + t * (t + 1) - overlaps;
            result[hero.index] = f64::from(units) / (3. * 990. * 903.);
        }
        for (seen, ties) in lower.iter_mut().zip(equal) {
            *seen |= ties;
        }
    }
    result
}

// An unmade draw sometimes continues despite a weak percentile. Count
// one-card straight/flush completions involving at least one private card.
fn draw(board: &[u8], hole: [u8; 2]) -> f64 {
    if board.len() == 5 {
        return 0.;
    }
    let mut suits = [0; 4];
    let mut ranks = 0u16;
    let mask = |c: u8| {
        if c / 4 == 12 {
            1 | 1 << 13
        } else {
            1 << (c / 4 + 1)
        }
    };
    for &c in board {
        suits[(c % 4) as usize] += 1;
        ranks |= mask(c);
    }
    let visible = ranks;
    for c in hole {
        suits[(c % 4) as usize] += 1;
        ranks |= mask(c);
    }
    let flush = hole.iter().any(|&c| suits[(c % 4) as usize] == 4);
    let mut missing = 0u16;
    for start in 0..10 {
        let sequence = 31u16 << start;
        let out = sequence & !ranks;
        if out == 0 {
            missing = 0;
            break;
        }
        if out.count_ones() == 1 && sequence & ranks & !visible != 0 {
            missing |= out;
        }
    }
    // Ace has two rank bits but represents one set of four outs.
    let unique = (missing & 0x1fff) | ((missing >> 13) & 1);
    let outs = unique.count_ones().min(2);
    let flush_outs = if flush { 9 - outs } else { 0 };
    let once = (4 * outs + flush_outs) as f64 / (50 - board.len()) as f64;
    if board.len() == 3 {
        once * (2. - once)
    } else {
        once
    }
}
fn sigmoid(x: f64) -> f64 {
    1. / (1. + (-x).exp())
}

// Derive both prices from the public state immediately before the action.
// A short caller cannot win the higher side pot. A raiser can put chips at
// risk up to the deepest remaining opponent, even if a shorter seat acts next.
fn postflop_prices(o: &Observation) -> (f64, f64) {
    let pot = o.contestable_after_call() as f64;
    let price = o.seats[o.seat].bet + o.call;
    let increment = if o.to > price {
        let cover = o
            .seats
            .iter()
            .enumerate()
            .filter(|(i, s)| *i != o.seat && !s.folded && s.stack > 0)
            .map(|(_, s)| s.bet + s.stack)
            .max()
            .unwrap_or(0);
        o.to.min(cover).saturating_sub(price)
    } else {
        0
    };
    (o.call as f64 / pot, increment as f64 / pot)
}

fn postflop_likelihood(
    o: &Observation,
    percentile: f64,
    draw: f64,
    opponents: usize,
    (odds, size): (f64, f64),
) -> f64 {
    let risk = o.call as f64 / o.seats[o.seat].stack as f64;
    let fair = 1. / (1. + opponents as f64);
    let strength = percentile.powi(opponents as i32);
    let equity = strength + (1. - strength) * draw;
    let pay = sigmoid(14. * (equity - (odds + 0.105 + 0.09 * risk).min(fair.max(odds))));
    let cutoff = (fair + 0.12).max(0.39) + if o.call > 0 { 0.1 } else { 0. };
    let pressure = (0.12 * size.ln_1p()).min(0.27);
    let fire = if o.can_jam {
        let bluff = 0.035 + 0.16 * draw;
        bluff + (0.80 - bluff) * sigmoid(15. * (equity - (cutoff + pressure).min(0.93)))
    } else {
        0.
    };
    let chance = match o.action {
        "check" => 1. - fire,
        "fold" => (1. - pay) * (1. - fire),
        "call" => pay * (1. - fire),
        _ => fire,
    };
    0.02 + 0.98 * chance
}

struct Distribution {
    seat: usize,
    cumulative: Vec<f64>,
}
pub(super) struct Ranges {
    book: &'static Book<'static>,
    seats: usize,
    pool: Vec<Candidate>,
    active: Vec<Distribution>,
}

type WeightedRange = Vec<([u8; 2], f64)>;

/// Return per-seat V2 factors before joint card removal. Only the viewer's
/// hand and visible board block cards here. Folded players retain their
/// likelihoods, since their unknown cards still change the joint distribution.
/// The viewer and opponents yet to act have empty rows. For the latter,
/// assign uniform weight to all remaining pairs.
pub fn review_ranges(hand: &Hand, viewer: usize) -> Result<Vec<WeightedRange>, String> {
    hand.decision(viewer).ok_or("当前不是你的行动轮次")?;
    let fit = Ranges::fit(hand, viewer, crate::book::embedded()?, None)?
        .ok_or("缺少完整的公开行动，无法推算手牌范围")?;
    let mut out = vec![Vec::new(); fit.seats];
    for row in fit.active {
        // Use the same CDF as the paired simulation. Recomputing likelihoods
        // here would risk drifting from its tempering and support floor.
        let mut previous = 0.;
        out[row.seat] = fit
            .pool
            .iter()
            .zip(row.cumulative)
            .map(|(pair, total)| {
                let weight = total - previous;
                previous = total;
                (pair.cards, weight)
            })
            .collect();
    }
    Ok(out)
}

pub(super) enum Randomness<'a> {
    Sequential(&'a mut StdRng),
    Paired(super::coordinated::Draw),
}

pub(super) enum Capture<'a> {
    Alternate(&'a mut StdRng, &'a mut Option<Hand>),
    Record(&'a mut [[u8; 2]; 9]),
}

impl Ranges {
    pub(super) fn fit(
        hand: &Hand,
        viewer: usize,
        book: &'static Book<'static>,
        deadline: Option<Instant>,
    ) -> Result<Option<Self>, String> {
        let Some(line) = hand.observations() else {
            return Ok(None);
        };
        let d = hand.decision(viewer).ok_or("Missing public decision")?;
        let seats = hand.stacks().len();
        let pool = hands(d.board, &d.hole);
        let mut log_mass: Vec<Option<Vec<f64>>> = vec![None; seats];
        let mut current = 0;
        let mut quantiles = None;
        for o in line.iter().filter(|o| o.seat != viewer) {
            // Never condition on an arbitrary prefix of a long line.
            if deadline.is_some_and(|end| Instant::now() >= end) {
                return Ok(None);
            }
            let row = log_mass[o.seat].get_or_insert_with(|| vec![0.; pool.len()]);
            if o.board_len == 0 {
                let terms = book.preflop_likelihoods(o).map(f64::ln);
                for (weight, h) in row.iter_mut().zip(&pool) {
                    *weight += terms[h.hand];
                }
            } else {
                let board = &d.board[..o.board_len];
                if o.board_len != current {
                    quantiles = Some(made(board, None));
                    current = o.board_len;
                }
                let strength = quantiles.as_ref().unwrap();
                let opponents = o.seats.iter().filter(|s| !s.folded).count() - 1;
                let prices = postflop_prices(o);
                for (weight, h) in row.iter_mut().zip(&pool) {
                    *weight += postflop_likelihood(
                        o,
                        strength[h.index],
                        draw(board, h.cards),
                        opponents,
                        prices,
                    )
                    .ln();
                }
            }
        }
        let mut active = Vec::new();
        for (seat, r) in log_mass.into_iter().enumerate() {
            let Some(mut row) = r else { continue };
            let maximum = row.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            let mut sum = 0.;
            for m in &mut row {
                // Temper repeated evidence and keep a small floor to avoid
                // overconfidence when a line differs sharply from the chart.
                sum += (((*m - maximum) * 0.93).exp()).max(0.002);
                *m = sum;
            }
            active.push(Distribution {
                seat,
                cumulative: row,
            });
        }
        // Try the most concentrated seats first. Rejection still restarts
        // the whole draw, so the order only affects cost.
        active.sort_by(|a, b| {
            a.cumulative
                .last()
                .unwrap()
                .total_cmp(b.cumulative.last().unwrap())
        });
        Ok(Some(Self {
            book,
            seats,
            pool,
            active,
        }))
    }

    pub(super) fn sample(
        &self,
        root: &Hand,
        viewer: usize,
        dealer: &mut StdRng,
        ranges: &mut StdRng,
        deadline: Instant,
        capture: Option<Capture<'_>>,
    ) -> Result<Option<Hand>, String> {
        let mut chosen = [None; 9];
        'trial: loop {
            if Instant::now() >= deadline {
                return Ok(None);
            }
            let mut used = 0;
            for seat in &self.active {
                let threshold = ranges.gen::<f64>() * seat.cumulative.last().unwrap();
                let i = seat
                    .cumulative
                    .partition_point(|&mass| mass <= threshold)
                    .min(self.pool.len() - 1);
                let pair = self.pool[i];
                if used & pair.mask != 0 {
                    continue 'trial;
                }
                used |= pair.mask;
                chosen[seat.seat] = Some(pair.cards);
            }
            if let Some(Capture::Alternate(other, hand)) = capture {
                // Explicitly fill unobserved seats once. Both independent
                // runouts must see the same assigned cards, even folded ones.
                let d = root.decision(viewer).ok_or("Missing public decision")?;
                let mut deck: Vec<u8> = (0..52)
                    .filter(|&c| {
                        used & (1u64 << c) == 0 && !d.hole.contains(&c) && !d.board.contains(&c)
                    })
                    .collect();
                let missing = self.seats - 1 - self.active.len();
                let (draw, _) = deck.partial_shuffle(other, 2 * missing);
                let mut pairs = draw.chunks_exact(2);
                for (index, cards) in chosen.iter_mut().enumerate().take(self.seats) {
                    if index != viewer && cards.is_none() {
                        let pair = pairs.next().unwrap();
                        *cards = Some([pair[0], pair[1]]);
                    }
                }
                *hand = Some(root.sample_hypotheses(viewer, &chosen[..self.seats], other)?);
            } else if let Some(Capture::Record(dst)) = capture {
                return root
                    .sample_hypotheses_observed(viewer, &chosen[..self.seats], dealer, |cards| {
                        dst[..self.seats].copy_from_slice(cards);
                    })
                    .map(Some);
            }
            return root
                .sample_hypotheses(viewer, &chosen[..self.seats], dealer)
                .map(Some);
        }
    }

    // Future actors know only their own cards and public prices.
    pub(super) fn continuation(
        &self,
        d: Decision<'_>,
        stream: Randomness<'_>,
        step: usize,
        field: &Price,
    ) -> Action {
        self.respond(d, stream, step, field, None)
    }

    pub(super) fn respond(
        &self,
        d: Decision<'_>,
        mut stream: Randomness<'_>,
        step: usize,
        field: &Price,
        rule: Option<&mut super::thresholds::Rule>,
    ) -> Action {
        let passive = if d.call > 0 { CALL } else { CHECK };
        if step >= 72 {
            return passive;
        }
        let pot = d.pot + d.call;
        let price = d.bet + d.call;
        let odds = field.odds.unwrap_or(d.call as f64 / pot as f64);
        let risk = d.call as f64 / d.stack as f64;
        let noise = match &mut stream {
            Randomness::Sequential(rng) => rng.gen_range(-0.045..0.045),
            Randomness::Paired(draw) => draw.noise,
        };
        let (strength, pay, fire) = if d.board.is_empty() {
            let pct = self.book.strength(d.hole);
            let score = crate::preflop_score(d.hole);
            let strength = 0.15 * pct + 0.85 * score;
            let pressure = (0.08 * (price.max(d.bb) as f64 / d.bb as f64).ln()).min(0.30);
            // A button cannot realize an informational advantage on later
            // streets after committing the whole stack. Interpolate with
            // actual stack exposure and the contestable call price.
            let exposure = if field.odds.is_some() { risk } else { 0. };
            let position = if d.on_button {
                0.06 * (1. - exposure)
            } else {
                0.
            };
            let base = 0.523 + 0.03 * d.opponents.min(4) as f64 + pressure - position + noise;
            let cut = base + exposure * (odds - 0.35) * 0.22;
            // Prior commitments are sunk. A small incremental call into
            // a large pot should widen the continuing range even when no
            // player is at risk of elimination. Never change the value
            // raise threshold or count earlier chips as still at risk.
            let threshold = if matches!(stream, Randomness::Paired(_)) && d.call > 0 {
                base + (odds - 0.35) * 0.22
            } else {
                cut
            }
            .min(0.968);
            let value = if price <= d.bb {
                cut + 0.08
            } else {
                cut + 0.16
            };
            (strength, threshold, value)
        } else {
            let equity = match &mut stream {
                Randomness::Sequential(rng) => field
                    .estimate(d.hole, d.board, d.opponents, 12, rng)
                    .unwrap(),
                Randomness::Paired(draw) => draw.equity.expect("postflop equity probe"),
            };
            let fair = field.fair(d.opponents);
            let pay = (odds + 0.095 + 0.075 * risk + noise).min(fair.max(odds));
            let fire = (fair + 0.17).max(0.41) + if d.call > 0 { 0.09 } else { 0. };
            (equity, pay, fire.max(pay + 0.135))
        };
        // Only the fold boundary varies. Keep V2's original value-raise
        // threshold (including its dependence on the unmodified pay).
        if d.call > 0
            && match rule {
                Some(rule) => rule.folds(strength, pay, odds),
                None => strength + 1e-10 < pay,
            }
        {
            return FOLD;
        }
        if !d.all_in || d.stack <= d.call {
            return passive;
        }
        let value = strength >= fire;
        let bluff = d.call == 0 && !d.board.is_empty() && d.opponents <= 2;
        let aggressive = match stream {
            Randomness::Sequential(rng) => {
                (value && rng.gen_bool(0.68)) || (bluff && rng.gen_bool(0.045))
            }
            Randomness::Paired(draw) => (value && draw.value) || (bluff && draw.bluff),
        };
        if aggressive {
            return raise(d, price + (pot * 2 / 3).max(d.bb));
        }
        passive
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::SeedableRng;

    #[test]
    fn made_strength_agrees_with_direct_disjoint_enumeration() {
        for board in [&[5, 11, 14][..], &[0, 16, 20, 24], &[32, 36, 40, 44, 48]] {
            let actual = made(board, None);
            for hero in [[1, 2], [50, 51], [4, 13], [49, 17]] {
                let rank = |pair: [u8; 2]| hand_rank(&[board, &pair].concat()).unwrap();
                let r = rank(hero);
                let opp = hands(board, &hero);
                let mut n = 0;
                for h in &opp {
                    let other = rank(h.cards);
                    n += usize::from(r >= other) + usize::from(r > other);
                }
                let expected = n as f64 / (2 * opp.len()) as f64;
                assert_eq!(actual[index(hero)], expected);
                if board.len() == 5 {
                    assert_eq!(expected, 0.5)
                }
            }
        }
    }

    #[test]
    fn split_river_two_rivals_never_share_a_card() {
        for board in [[46, 27, 4, 17, 2], [0, 1, 2, 3, 48], [32, 36, 40, 44, 48]] {
            let table = River::new(&board);
            for hero in [[5, 6], [14, 28], [45, 51]] {
                let rank = |pair: [u8; 2]| hand_rank(&[board.as_slice(), &pair].concat()).unwrap();
                let goal = rank(hero);
                let rivals: Vec<_> = hands(&board, &hero)
                    .into_iter()
                    .map(|h| (h.mask, rank(h.cards)))
                    .collect();
                let mut units = 0;
                for &(a, first) in &rivals {
                    if first > goal {
                        continue;
                    }
                    for &(b, second) in &rivals {
                        if a & b == 0 && second <= goal {
                            units +=
                                6 / (1 + usize::from(first == goal) + usize::from(second == goal));
                        }
                    }
                }
                assert_eq!(
                    table.layered_equity(hero, 2),
                    units as f64 / (6. * 990. * 903.)
                );
            }
        }
    }

    #[test]
    fn river_fraction_includes_all_tie_counts_and_private_blockers() {
        for board in [[1, 14, 18, 46, 50], [0, 1, 2, 3, 48], [32, 36, 40, 44, 48]] {
            let table = River::new(&board);
            for pair in [[4, 9], [25, 26], [49, 51]] {
                let rank = |p: [u8; 2]| hand_rank(&[board.as_slice(), &p].concat()).unwrap();
                let target = rank(pair);
                let opponents = hands(&board, &pair);
                assert_eq!(opponents.len(), 990);
                let mut win = 0;
                let mut tie = 0;
                for h in &opponents {
                    let other = rank(h.cards);
                    win += usize::from(target > other);
                    tie += usize::from(target == other);
                }
                let mut mass = [0.; 9];
                mass[0] = 1.;
                for n in 1..=8 {
                    for k in (0..=n).rev() {
                        let mut amount = mass[k] * win as f64;
                        if k > 0 {
                            amount += mass[k - 1] * tie as f64;
                        }
                        mass[k] = amount / 990.;
                    }
                    let expected = mass
                        .iter()
                        .enumerate()
                        .map(|(k, p)| p / ((k + 1) as f64))
                        .sum::<f64>();
                    let actual = table.equity(pair, n);
                    assert!((expected - actual).abs() < 1e-12);
                    if board[0] == 32 || board[0] == 0 {
                        assert!((actual - 1. / (n + 1) as f64).abs() < 1e-12);
                    }
                }
            }
        }
    }

    #[test]
    fn draws_count_private_outs_and_respect_street() {
        assert_eq!(draw(&[0, 5, 11, 13], [42, 33]), 0.);
        assert_eq!(draw(&[0, 5, 10, 38], [15, 33]), 8. / 46.);
        assert_eq!(draw(&[0, 5, 10, 38], [48, 33]), 4. / 46.);
        assert_eq!(draw(&[0, 4, 8, 38], [12, 33]), 15. / 46.);
        assert_eq!(draw(&[0, 4, 8, 38, 41], [12, 33]), 0.);
    }

    #[test]
    fn review_ranges_exclude_the_viewer_and_do_not_assign_unobserved_seats() {
        let mut rng = StdRng::seed_from_u64(13);
        let mut h = Hand::with_rng(vec![200; 4], 0, 1, 2, &mut rng).unwrap();
        assert!(review_ranges(&h, 3).unwrap().iter().all(Vec::is_empty));
        h.act(3, "fold", 0).unwrap();
        h.act(0, "raise_to", 7).unwrap();
        assert!(review_ranges(&h, 3).is_err());
        let rows = review_ranges(&h, 1).unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0].len(), 1225);
        assert!(rows[1].is_empty() && rows[2].is_empty());
        assert_eq!(rows[3].len(), 1225);
        assert_ne!(rows[0], rows[3]);
    }

    #[test]
    fn review_ranges_match_joint_sampler_on_replay_and_ignore_hidden_cards() {
        use arena_core::{Stakes, StudyAction};
        let mut rng = StdRng::seed_from_u64(441);
        let mut h = Hand::with_rng(vec![200; 4], 0, 1, 2, &mut rng).unwrap();
        let mut history = Vec::new();
        for (seat, action, to) in [
            (3, "fold", 0),
            (0, "raise_to", 7),
            (1, "call", 0),
            (2, "call", 0),
            (1, "check", 0),
            (2, "all_in", 0),
        ] {
            h.act(seat, action, to).unwrap();
            history.push(StudyAction {
                seat,
                action: action.into(),
                to,
            });
        }
        let d = h.decision(0).unwrap();
        let replay = Hand::from_study(
            vec![200; 4],
            0,
            Stakes {
                sb: 1,
                bb: 2,
                ..Default::default()
            },
            0,
            d.hole,
            d.board,
            &history,
        )
        .unwrap();
        let exported = review_ranges(&replay, 0).unwrap();
        assert_eq!(exported, review_ranges(&h, 0).unwrap());
        assert!(exported[0].is_empty());
        let sampled = h.sample_for(0, &mut rng).unwrap();
        assert_eq!(exported, review_ranges(&sampled, 0).unwrap());
        let actual = Ranges::fit(&sampled, 0, crate::book::embedded().unwrap(), None)
            .unwrap()
            .unwrap();
        assert_eq!(actual.active.len(), 3);
        for row in actual.active {
            let entries = &exported[row.seat];
            assert_eq!(entries.len(), 1081);
            let mut reconstructed = 0.;
            for ((cards, weight), total) in entries.iter().zip(row.cumulative) {
                assert!(cards[0] < cards[1]);
                assert!(cards
                    .iter()
                    .all(|x| !d.hole.contains(x) && !d.board.contains(x)));
                assert!(*weight > 0. && weight.is_finite());
                reconstructed += weight;
                assert!((reconstructed - total).abs() < 1e-12);
            }
        }
    }

    #[test]
    fn sampled_ranges_reject_whole_tuple_on_collisions_and_include_folded_seats() {
        let mut rng = StdRng::seed_from_u64(81);
        let mut h = Hand::with_rng(vec![200; 9], 0, 1, 2, &mut rng).unwrap();
        for i in [3, 4, 5, 6, 7, 8, 0, 1] {
            match i {
                3 => h.act(i, "raise_to", 6),
                4 => h.act(i, "raise_to", 15),
                6 => h.act(i, "fold", 0),
                _ => h.act(i, "call", 0),
            }
            .unwrap();
        }
        let root = h.sample_for(2, &mut rng).unwrap();
        let book = crate::book::embedded().unwrap();
        assert!(Ranges::fit(&root, 2, book, Some(Instant::now()))
            .unwrap()
            .is_none());
        let model = Ranges::fit(&root, 2, book, None).unwrap().unwrap();
        assert_eq!(model.active.len(), 8);
        assert!(model.active.iter().any(|r| r.seat == 6));
        let mut dealer = StdRng::seed_from_u64(87);
        let cutoff = Instant::now() + std::time::Duration::from_secs(2);
        for _ in 0..128 {
            let trial = model
                .sample(&root, 2, &mut dealer, &mut rng, cutoff, None)
                .unwrap()
                .unwrap();
            assert_eq!(trial.decision(2).unwrap().hole, h.decision(2).unwrap().hole);
        }
        assert!(model
            .sample(&root, 2, &mut dealer, &mut rng, Instant::now(), None)
            .unwrap()
            .is_none());
    }
}

#[cfg(test)]
mod audit;
#[cfg(test)]
mod prices;
