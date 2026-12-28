//! Fixed postflop policy for comparing preflop lines on the same sampled
//! deal. The policy uses the conditioned search's thresholds and sizings.
//! Equity probes come from the supplied public preflop distributions,
//! or from a uniform deck for the unconditional control.
use super::{raise, Action, CALL, CHECK, FOLD};
use arena_core::{CallLayers, Decision, Hand, ShowdownBoard, ShowdownRank};
use rand::{rngs::StdRng, SeedableRng};

#[cfg(test)]
mod calibration;
mod conditioned;
mod field;
#[cfg(test)]
mod history_audit;
mod proposal;
mod responsive;
use field::Beliefs;
pub use field::PreflopField;
pub use proposal::HoleProposal;
#[cfg(test)]
mod tests;

const PROBES: usize = 12;
// LCM(1..=9) keeps all tie shares exact. 12 * 2520 fits in u16.
const UNIT: u16 = 2520;
const TOTAL: u16 = UNIT * PROBES as u16;
const SLOTS: usize = 3 * 9;

#[inline]
fn share(points: u16) -> f64 {
    f64::from(points) / f64::from(TOTAL)
}

// Smallest integer score for which the *original division* reaches the
// threshold. Using ceil(threshold * TOTAL) alone can lose a boundary tie.
// The rounded product lies within one point of the exact value here.
#[inline]
fn minimum_value_points(threshold: f64) -> u16 {
    let floor = (threshold * f64::from(TOTAL)) as u16;
    floor + u16::from(share(floor) < threshold)
}

#[derive(Clone, Copy, Default)]
struct Probe {
    cards: [u8; 7],
    opponents: usize,
    shares: [u16; 8],
}

/// Deterministic rollout for simulated flop, turn and river decisions.
///
/// Instantiate once per sampled deal. Pass clones of that deal after
/// resolving each candidate preflop line to [Self::finish], in any order.
/// The seed must be independent of private and future cards. A different
/// deal invalidates cached probes as needed, but reusing the seed across
/// deals would also reuse policy randomness.
pub struct PostflopRollout {
    seed: u64,
    cache: [Probe; SLOTS],
    condition_river: bool,
    responsive: u16,
    closing: u16,
    layer_fairness: u16,
    control: Option<usize>,
}

impl PostflopRollout {
    pub fn new(seed: u64) -> Self {
        Self {
            seed,
            cache: [Probe::default(); SLOTS],
            condition_river: false,
            responsive: 0,
            closing: 0,
            layer_fairness: 0,
            control: None,
        }
    }

    /// As in [Self::new], but on the river price closing calls against
    /// the last simulated aggressor's betting range. A raise still follows
    /// the original policy. Earlier actions are not used as evidence, and
    /// a bet made before entering [Self::finish] has no known policy.
    pub fn conditioned(seed: u64) -> Self {
        Self {
            condition_river: true,
            ..Self::new(seed)
        }
    }

    /// Experimental same-street response to a simulated bet or raise.
    /// Bit i enables seat i in the original hand. Other seats behave as
    /// [Self::conditioned]. An empty mask reproduces that policy exactly.
    /// Only the latest aggression is evidence, under the original bettor
    /// model even when other seats also use the experimental response.
    pub fn responsive(seed: u64, seats: u16) -> Self {
        Self {
            responsive: seats & 0x1ff,
            ..Self::conditioned(seed)
        }
    }

    /// For selected seats, price calls that end betting before the river.
    /// The last simulated wager is evidence. A call with remaining action
    /// still uses the normal continuation policy.
    pub fn with_closing(mut self, seats: u16) -> Self {
        self.closing = seats & 0x1ff;
        self
    }

    /// For selected seats, use each pot layer's field size in the equal-share
    /// benchmark for calling and value betting. The same rule follows that
    /// bettor when another player reconstructs their wager likelihood.
    pub fn with_layer_fairness(mut self, seats: u16) -> Self {
        self.layer_fairness = seats & 0x1ff;
        self
    }

    fn draw(&self, seat: usize, slot: usize, visit: u8) -> Draw {
        Draw {
            layered: self.layer_fairness & (1 << seat) != 0,
            ..Draw::new(self.seed, slot, visit)
        }
    }

    /// Counterfactual reference: one postflop seat checks when free and
    /// otherwise folds. All other seats use [Self::conditioned]. Preflop
    /// actions and any already-committed chips remain unchanged.
    pub fn passive_control(seed: u64, seat: usize) -> Self {
        Self {
            control: Some(seat),
            ..Self::conditioned(seed)
        }
    }

    /// Play to settlement using the engine for legal actions, runouts,
    /// side pots, returns and rake. An already settled branch is a no-op.
    /// A pending preflop action is rejected without changing the hand.
    pub fn finish(&mut self, hand: &mut Hand) -> Result<(), String> {
        self.finish_inner(hand, None)
    }

    /// As finish, with one preflop distribution per original seat. An
    /// enabled seat uses the other players' distributions for decisions.
    /// Disable individual seats only for paired policy comparisons.
    pub fn finish_with_ranges(
        &mut self,
        hand: &mut Hand,
        field: &PreflopField,
        mask: u16,
    ) -> Result<(), String> {
        if !field.matches(hand) {
            return Err("Preflop range count does not match the table".into());
        }
        let input = (mask != 0 && !field.uniform()).then_some(Beliefs { field, mask });
        self.finish_inner(hand, input)
    }

    fn finish_inner(&mut self, hand: &mut Hand, field: Option<Beliefs<'_>>) -> Result<(), String> {
        let mut visits = [0u8; SLOTS];
        let mut step = 0;
        // Local to this path. A paired candidate must never reuse evidence
        // from a different public line, even with the same cards and seat.
        let mut wager: Option<conditioned::Wager> = None;
        while let Some(seat) = hand.actor() {
            let d = hand.decision(seat).ok_or("Missing simulated decision")?;
            if d.board.is_empty() {
                return Err("Resolve all preflop actions before the postflop rollout".into());
            }
            let slot = (d.board.len() - 3) * 9 + seat;
            let action = if self.control == Some(seat) {
                if d.call == 0 {
                    CHECK
                } else {
                    FOLD
                }
            } else if step >= 72 {
                passive(d)
            } else {
                let visit = visits[slot];
                visits[slot] += 1;
                let action = self.decide(
                    hand,
                    d,
                    slot,
                    visit,
                    wager.as_ref(),
                    field.filter(|r| r.enabled(seat)),
                )?;
                if matches!(action.0, "raise_to" | "all_in")
                    && ((self.condition_river && (d.board.len() == 5 || self.responsive != 0))
                        || self.closing != 0)
                {
                    wager = Some(
                        conditioned::Wager::new(hand, seat, d, action, visit)
                            .with_layer_fairness(self.layer_fairness),
                    );
                }
                action
            };
            hand.act(seat, action.0, action.1)?;
            step += 1;
        }
        Ok(())
    }

    fn decide(
        &mut self,
        hand: &Hand,
        d: Decision<'_>,
        slot: usize,
        visit: u8,
        wager: Option<&conditioned::Wager>,
        field: Option<Beliefs<'_>>,
    ) -> Result<Action, String> {
        let seat = slot % 9;
        let choose = |this: &mut Self| match field {
            Some(r) if !crate::chop::locked(d.board) => {
                r.choose(hand, d, this.seed, slot, this.draw(seat, slot, visit))
            }
            _ => this.choose(hand, d, seat, slot, visit),
        };
        let Some(last) = wager.filter(|_| d.call > 0) else {
            return choose(self);
        };
        let can_raise = d.all_in && d.stack > d.call;
        let price = if d.board.len() == 5 {
            self.condition_river
        } else {
            !can_raise && self.closing & (1 << seat) != 0
        };
        let counter = (slot as u64) * 256 + u64::from(visit);
        let price_seed = word(self.seed, (1 << 32) + counter);
        // With no legal raise the terminal price always takes precedence.
        // A missing price (pending action or zero evidence) still requires
        // the usual decision. The probe stream is indexed, not consumed.
        let sample_price = || match field {
            Some(r) => last.price_with_ranges(hand, d, seat, price_seed, r.field, r.mask),
            None => last.price(hand, d, seat, price_seed),
        };
        if price && !can_raise {
            if let Some(action) = sample_price()? {
                return Ok(action);
            }
        }
        // In a weighted response to a raise the second model always
        // replaces the proposal, without using its equity or cache.
        let recompute = field.is_some()
            && self.responsive & (1 << seat) != 0
            && last.faces_raise()
            && !crate::chop::locked(d.board);
        let mut action = if recompute { passive(d) } else { choose(self)? };
        if self.responsive & (1 << seat) != 0 {
            let seed = word(self.seed, (1 << 40) + counter);
            let draw = self.draw(seat, slot, visit);
            action = match field {
                Some(r) => last.respond_with_ranges(hand, d, seed, draw, action, r)?,
                None => last.respond(hand, d, seat, seed, draw, action),
            };
        }
        if price && can_raise && !matches!(action.0, "raise_to" | "all_in") {
            if let Some(decision) = sample_price()? {
                return Ok(decision);
            }
        }
        Ok(action)
    }

    fn choose(
        &mut self,
        hand: &Hand,
        d: Decision<'_>,
        seat: usize,
        slot: usize,
        visit: u8,
    ) -> Result<Action, String> {
        if crate::chop::locked(d.board) {
            if d.call == 0 {
                return Ok(CHECK);
            }
            // An existing wager is possible when entering mid-river.
            // Every legal holding plays the same board. Redraw all
            // unknowns before using the engine to price the split,
            // including capped rake, short calls, and odd chips.
            let mut branch = hand.sample_for(seat, &mut StdRng::seed_from_u64(0))?;
            branch.act(seat, "call", 0)?;
            settle_split(&mut branch)?;
            return Ok(if branch.chips_at(seat).unwrap() >= d.stack {
                CALL
            } else {
                FOLD
            });
        }
        // Gross pot is used for sizing. Only the eligible part enters the
        // call price. A short all-in can contest the main pot while deeper
        // players compare their hands separately in one or more side pots.
        let layers = hand.call_layers(seat).expect("current actor");
        let policy = self.draw(seat, slot, visit);
        let equity = layers.equity(d.opponents, |opponents| {
            self.cache[slot].equity(self.seed, slot, Decision { opponents, ..d })
        });
        Ok(policy.action(d, &layers, equity))
    }
}

// Backward induction on a board nobody can improve. This policy never
// raises here. Each later seat moves at most once and calls weak ties.
fn settle_split(hand: &mut Hand) -> Result<(), String> {
    while let Some(seat) = hand.actor() {
        let d = hand.decision(seat).unwrap();
        if d.call == 0 {
            hand.act(seat, "check", 0)?;
            continue;
        }
        let mut called = hand.clone();
        called.act(seat, "call", 0)?;
        settle_split(&mut called)?;
        if called.chips_at(seat).unwrap() >= d.stack {
            *hand = called;
            return Ok(());
        }
        hand.act(seat, "fold", 0)?;
    }
    Ok(())
}

fn passive(d: Decision<'_>) -> Action {
    if d.call == 0 {
        CHECK
    } else {
        CALL
    }
}

struct Draw {
    noise: f64,
    value: bool,
    bluff: bool,
    layered: bool,
}

const VALUE_BPS: i64 = 6800;
const BLUFF_BPS: i64 = 450;

impl Draw {
    fn new(seed: u64, slot: usize, visit: u8) -> Self {
        let key = ((slot as u64) << 8 | u64::from(visit)) * 3;
        let unit = |k| (word(seed, k) >> 11) as f64 * (1. / (1u64 << 53) as f64);
        Self {
            noise: 0.09 * unit(key) - 0.045,
            value: unit(key + 1) < VALUE_BPS as f64 / 10_000.,
            bluff: unit(key + 2) < BLUFF_BPS as f64 / 10_000.,
            layered: false,
        }
    }

    // Mirror Ranges::continuation for a postflop decision. Keep the
    // existing search's random stream unchanged.
    fn levels(&self, d: Decision<'_>, layers: &CallLayers) -> (f64, f64) {
        let odds = if d.call == 0 {
            0.
        } else {
            d.call as f64 / layers.gross as f64
        };
        let risk = d.call as f64 / d.stack as f64;
        let fair = if self.layered {
            layers.fair_share(d.opponents)
        } else {
            1. / (d.opponents + 1) as f64
        };
        let pay = (odds + 0.095 + 0.075 * risk + self.noise).min(fair.max(odds));
        let value = (fair + 0.17).max(0.41) + if d.call > 0 { 0.09 } else { 0. };
        (pay, value.max(pay + 0.135))
    }

    fn action(&self, d: Decision<'_>, layers: &CallLayers, equity: f64) -> Action {
        let (pay, threshold) = self.levels(d, layers);
        if d.call > 0 && equity + 1e-10 < pay {
            return FOLD;
        }
        let bet = self.value && equity >= threshold;
        let bluff = self.bluff && d.call == 0 && d.opponents <= 2;
        if d.all_in && d.stack > d.call && (bet || bluff) {
            return raise(d, d.bet + d.call + ((d.pot + d.call) * 2 / 3).max(d.bb));
        }
        passive(d)
    }
}

// SplitMix64 counter output. No mutable global stream: the policy uses
// counters below 2^16, and every equity probe has its own starting seed.
fn word(seed: u64, counter: u64) -> u64 {
    let mut z = seed.wrapping_add(counter.wrapping_add(1).wrapping_mul(0x9e37_79b9_7f4a_7c15));
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

impl Probe {
    fn equity(&mut self, seed: u64, slot: usize, d: Decision<'_>) -> f64 {
        let mut cards = [0; 7];
        cards[..d.board.len()].copy_from_slice(d.board);
        cards[5..].copy_from_slice(&d.hole);
        if self.cards != cards || self.opponents < d.opponents {
            self.cards = cards;
            self.opponents = d.opponents;
            self.shares.fill(0);
            let blocked = d
                .board
                .iter()
                .chain(&d.hole)
                .fold(0u64, |m, &c| m | (1 << c));
            let shares = &mut self.shares[..d.opponents];
            if d.board.len() == 5 {
                let board = ShowdownBoard::new(d.board.try_into().unwrap()).unwrap();
                let hero = board.rank(d.hole).unwrap();
                for trial in 0..PROBES {
                    let mut take = Self::stream(seed, slot, trial, blocked);
                    Self::award(board, hero, &mut take, shares);
                }
            } else {
                for trial in 0..PROBES {
                    Self::sample(seed, slot, d, trial, blocked, shares);
                }
            }
        }
        self.shares[d.opponents - 1] as f64 / (UNIT as usize * PROBES) as f64
    }

    #[inline]
    fn stream(seed: u64, slot: usize, trial: usize, mut used: u64) -> impl FnMut() -> u8 {
        let base = word(seed, (1 << 16) + (slot * PROBES + trial) as u64);
        let mut counter = 0;
        move || loop {
            let c = (word(base, counter) & 63) as u8;
            counter += 1;
            if c < 52 && used & (1 << c) == 0 {
                used |= 1 << c;
                break c;
            }
        }
    }

    #[inline]
    fn sample(
        seed: u64,
        slot: usize,
        d: Decision<'_>,
        trial: usize,
        blocked: u64,
        shares: &mut [u16],
    ) {
        let mut take = Self::stream(seed, slot, trial, blocked);
        let mut cards = [0; 5];
        cards[..d.board.len()].copy_from_slice(d.board);
        for c in &mut cards[d.board.len()..] {
            *c = take();
        }
        let board = ShowdownBoard::new(cards).unwrap();
        Self::award(board, board.rank(d.hole).unwrap(), &mut take, shares);
    }

    // Independent trials preserve all shorter prefixes, regardless of
    // which opponent count first populated the cache.
    #[inline]
    fn award(
        board: ShowdownBoard,
        hero: ShowdownRank,
        take: &mut impl FnMut() -> u8,
        shares: &mut [u16],
    ) {
        let mut ties = 1;
        for share in shares {
            match hero.cmp(&board.rank([take(), take()]).unwrap()) {
                std::cmp::Ordering::Less => break,
                std::cmp::Ordering::Equal => ties += 1,
                std::cmp::Ordering::Greater => {}
            }
            *share += UNIT / ties;
        }
    }
}
