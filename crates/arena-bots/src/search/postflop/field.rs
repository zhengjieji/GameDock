//! Public preflop evidence carried into simulated postflop decisions.
//! Distributions are over individual combinations, constant within each
//! preflop class. There are no private cards or undealt boards in a field.
use super::{
    minimum_value_points, share, word, Action, CallLayers, Decision, Draw, Hand, HoleProposal,
    ShowdownBoard, ShowdownRank, PROBES, TOTAL, UNIT,
};
use rand::RngCore;
use std::sync::Arc;

#[cfg(test)]
mod tests;

pub struct PreflopField {
    seats: Vec<Arc<HoleProposal>>,
    uniform: bool,
}

impl PreflopField {
    pub fn new(weights: &[[f64; 169]]) -> Result<Self, String> {
        let seats = weights
            .iter()
            .map(|w| HoleProposal::new(w).map(Arc::new))
            .collect::<Result<_, _>>()?;
        Self::from_shared(seats)
    }
    /// Reuse a distribution across paths with the same public evidence.
    pub fn from_shared(seats: Vec<Arc<HoleProposal>>) -> Result<Self, String> {
        if !(2..=9).contains(&seats.len()) {
            return Err("Expected preflop ranges for 2 to 9 seats".into());
        }
        let uniform = seats.iter().all(|p| p.is_uniform());
        Ok(Self { seats, uniform })
    }
    pub(super) fn uniform(&self) -> bool {
        self.uniform
    }
    pub(super) fn matches(&self, h: &Hand) -> bool {
        h.chips_at(self.seats.len() - 1).is_some() && h.chips_at(self.seats.len()).is_none()
    }
    pub(super) fn one(
        &self,
        seat: usize,
        blocked: u64,
        rng: &mut impl rand::Rng,
    ) -> Option<[u8; 2]> {
        self.seats.get(seat)?.sample(blocked, rng)
    }

    /// Each opponent's proposal excludes the actor and the board only.
    /// Reject the entire tuple on a collision. Drawing later weighted hands
    /// conditional on earlier ones would bias the first seat's marginal.
    /// The order maps a k-player pot layer to a prefix of actual seat IDs.
    pub(super) fn deal(
        &self,
        order: &[u8],
        blocked: u64,
        rng: &mut impl rand::Rng,
    ) -> Option<([[u8; 2]; 9], u64)> {
        let mut hands = [[0; 2]; 9];
        'retry: for _ in 0..16384 {
            let mut used = blocked;
            for &seat in order {
                let i = seat as usize;
                let hole = self.one(i, blocked, rng)?;
                let bits = (1u64 << hole[0]) | (1u64 << hole[1]);
                if used & bits != 0 {
                    continue 'retry;
                }
                used |= bits;
                hands[i] = hole;
            }
            return Some((hands, used));
        }
        // Never silently substitute a different distribution.
        None
    }
}

#[derive(Clone, Copy)]
pub(super) struct Beliefs<'a> {
    pub field: &'a PreflopField,
    pub mask: u16,
}

pub(super) fn known(d: Decision<'_>) -> u64 {
    d.board
        .iter()
        .chain(&d.hole)
        .fold(0u64, |mask, &c| mask | (1 << c))
}

// Local counter stream for independent hypothetical hands. Never used to
// deal a live game. A probe's rejection count cannot affect the next probe.
pub(super) struct Stream(pub u64);
impl RngCore for Stream {
    fn next_u32(&mut self) -> u32 {
        (self.next_u64() >> 32) as u32
    }
    fn next_u64(&mut self) -> u64 {
        let out = word(self.0, 0);
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        out
    }
    fn fill_bytes(&mut self, dst: &mut [u8]) {
        for chunk in dst.chunks_mut(8) {
            chunk.copy_from_slice(&self.next_u64().to_le_bytes()[..chunk.len()]);
        }
    }
    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), rand::Error> {
        self.fill_bytes(dst);
        Ok(())
    }
}

// This object belongs to one holding and one street, never to a cached
// public path. River probes consume no board randomness and share a rank.
pub(super) struct Runouts<'a> {
    board: &'a [u8],
    hole: [u8; 2],
    river: Option<(ShowdownBoard, ShowdownRank)>,
}
impl<'a> Runouts<'a> {
    pub fn new(d: Decision<'a>) -> Self {
        let river = (d.board.len() == 5).then(|| {
            let board = ShowdownBoard::new(d.board.try_into().unwrap()).unwrap();
            (board, board.rank(d.hole).unwrap())
        });
        Self {
            board: d.board,
            hole: d.hole,
            river,
        }
    }

    fn complete(&self, mut used: u64, rng: &mut Stream) -> (ShowdownBoard, ShowdownRank) {
        let mut cards = [0; 5];
        cards[..self.board.len()].copy_from_slice(self.board);
        for out in &mut cards[self.board.len()..] {
            loop {
                let c = (rng.next_u64() & 63) as u8;
                if c < 52 && used & (1u64 << c) == 0 {
                    used |= 1u64 << c;
                    *out = c;
                    break;
                }
            }
        }
        let board = ShowdownBoard::new(cards).unwrap();
        (board, board.rank(self.hole).unwrap())
    }

    pub fn shares(
        &self,
        order: &[u8],
        hands: &[[u8; 2]; 9],
        used: u64,
        rng: &mut Stream,
        scores: &mut [u16],
    ) {
        let (board, hero) = self.river.unwrap_or_else(|| self.complete(used, rng));
        let mut ties = 1;
        for (score, &seat) in scores.iter_mut().zip(order) {
            let other = board.rank(hands[seat as usize]).unwrap();
            if other > hero {
                break;
            }
            ties += u16::from(hero == other);
            *score += UNIT / ties;
        }
    }
}

// A fixed policy moves monotonically from fold to call to a single
// wager as equity increases. A free bluff is independent of equity.
// The value-only variant reconstructs evidence for an observed wager.
#[derive(Clone, Copy)]
pub(super) struct Cut {
    pay: Option<f64>,
    value: Option<f64>,
}
impl Cut {
    pub fn value(threshold: f64) -> Self {
        Self {
            pay: None,
            value: Some(threshold),
        }
    }
    fn action(d: Decision<'_>, layers: &CallLayers, policy: &Draw) -> Self {
        let (pay, value) = policy.levels(d, layers);
        let bluff = policy.bluff && d.call == 0 && d.opponents <= 2;
        Self {
            pay: (d.call > 0).then_some(pay),
            value: (policy.value && d.all_in && d.stack > d.call && !bluff).then_some(value),
        }
    }
    fn decided(self, low: f64, high: f64) -> bool {
        !self
            .pay
            .is_some_and(|t| low + 1e-10 < t && high + 1e-10 >= t)
            && !self.value.is_some_and(|t| low < t && high >= t)
    }

    // Only the unsplit, unraked pot and a single value threshold reduce to
    // raw integer points. A short opponent necessarily leaves a positive
    // part of gross outside the layer contested by all opponents.
    fn points(self, layers: &CallLayers, opponents: usize) -> Option<u16> {
        let t = self.value?;
        (self.pay.is_none()
            && t > 0.
            && t <= 1.
            && opponents != 0
            && layers.gross != 0
            && layers.net[opponents] == layers.gross)
            .then(|| minimum_value_points(t))
    }
}

// A probe can raise the lower bound or lower the upper bound by at most
// UNIT points. An exact upper-bound tie still needs another probe.
#[inline]
fn next_check(low: u16, done: usize, threshold: u16) -> usize {
    let high = low + (PROBES - done) as u16 * UNIT;
    if low >= threshold || high < threshold {
        return done;
    }
    let gap = (threshold - low).min(high - threshold + 1);
    done + usize::from(gap.div_ceil(UNIT))
}

impl Beliefs<'_> {
    pub fn enabled(&self, seat: usize) -> bool {
        self.mask & (1 << seat) != 0
    }
    pub fn choose(
        &self,
        h: &Hand,
        d: Decision<'_>,
        seed: u64,
        slot: usize,
        policy: Draw,
    ) -> Result<Action, String> {
        let seat = slot % 9;
        let layers = h.call_layers(seat).expect("current player");
        let cut = Cut::action(d, &layers, &policy);
        if cut.pay.is_none() && cut.value.is_none() {
            return Ok(policy.action(d, &layers, 0.));
        }
        let order = h.opposing_seats(seat);
        let equity = self.equity(d, &layers, &order, seed, slot, Some(cut))?;
        Ok(policy.action(d, &layers, equity))
    }

    pub fn equity(
        &self,
        d: Decision<'_>,
        layers: &CallLayers,
        order: &[u8; 8],
        seed: u64,
        slot: usize,
        cut: Option<Cut>,
    ) -> Result<f64, String> {
        self.probe(d, layers, order, seed, slot, cut)
            .map(|(v, _)| v)
    }

    fn probe(
        &self,
        d: Decision<'_>,
        layers: &CallLayers,
        order: &[u8; 8],
        seed: u64,
        slot: usize,
        cut: Option<Cut>,
    ) -> Result<(f64, usize), String> {
        let blocked = known(d);
        let mut points = [0; 8];
        let opponents = &order[..d.opponents];
        let boards = Runouts::new(d);
        let cutoff = cut.and_then(|c| c.points(layers, d.opponents));
        let mut check = cutoff.map_or(1, |k| next_check(0, 0, k));
        for trial in 0..PROBES {
            let mut rng = Stream(word(seed, (1 << 16) + (slot * PROBES + trial) as u64));
            let Some((hands, used)) = self.field.deal(opponents, blocked, &mut rng) else {
                return Err("No disjoint range sample for this postflop field".into());
            };
            boards.shares(opponents, &hands, used, &mut rng, &mut points);
            let done = trial + 1;
            if done < check {
                continue;
            }
            if let Some(k) = cutoff {
                let low = points[d.opponents - 1];
                check = next_check(low, done, k);
                if check == done {
                    return Ok((share(low), done));
                }
                continue;
            }
            // Every yet unseen probe can contribute between zero and
            // UNIT to each layer. Check both ends using exactly the same
            // arithmetic as the final comparison, including ties and rake.
            if let Some(cut) = cut {
                let left = (PROBES - 1 - trial) as u16 * UNIT;
                let bound = |extra| {
                    layers.equity(d.opponents, |k| {
                        f64::from(points[k - 1] + extra) / f64::from(TOTAL)
                    })
                };
                let low = bound(0u16);
                if left == 0 || cut.decided(low, bound(left)) {
                    return Ok((low, done));
                }
            }
        }
        Ok((layers.equity(d.opponents, |k| share(points[k - 1])), PROBES))
    }
}
