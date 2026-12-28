//! One-step inference for the last simulated bet. Fresh counterfactual
//! deals condition only on the caller's cards and board. Simulate the
//! bettor's policy separately, without sharing either seat's actual draws.
use super::{word, Action, Draw, Probe, BLUFF_BPS, CALL, FOLD, PROBES, UNIT, VALUE_BPS};
use arena_core::{CallLayers, Decision, Hand, ShowdownBoard, ShowdownRank};
use rand::{rngs::StdRng, seq::SliceRandom, Rng, SeedableRng};

mod evidence;
mod history;
#[cfg(test)]
mod tests;

const DEALS: usize = 32;
const FIELDS: usize = 36;
const BOTH_BPS: i64 = VALUE_BPS + BLUFF_BPS - VALUE_BPS * BLUFF_BPS / 10_000;
const _: () = assert!(VALUE_BPS * BLUFF_BPS % 10_000 == 0);

// Independent fields of opponents for the bettor's 12 equity probes.
// Unlike the counterfactual deals these see only the public board. A
// candidate rejects any field containing either of its cards. The first
// twelve valid fields in a cyclic scan are therefore distributed exactly
// like twelve disjoint-within-probe deals from the bettor's point of view.
// Sharing fields across candidates saves ranking the same cards repeatedly.
#[derive(Clone, Copy, Default)]
struct Field {
    used: u64,
    ranks: [ShowdownRank; 8],
}

struct Fields([Field; FIELDS]);
impl Fields {
    fn new(board: &[u8], opponents: usize, seed: u64) -> Self {
        let mut rng = StdRng::seed_from_u64(seed);
        let mut pool = [0; 47];
        let showdown = ShowdownBoard::new(board.try_into().unwrap()).unwrap();
        for (i, c) in (0..52).filter(|c| !board.contains(c)).enumerate() {
            pool[i] = c;
        }
        let mut fields = Self([Field::default(); FIELDS]);
        for f in &mut fields.0 {
            let (holes, _) = pool.partial_shuffle(&mut rng, 2 * opponents);
            for (pair, rank) in holes.chunks_exact(2).zip(&mut f.ranks) {
                f.used |= (1 << pair[0]) | (1 << pair[1]);
                *rank = showdown.rank([pair[0], pair[1]]).unwrap();
            }
        }
        fields
    }

    fn equity(
        &self,
        d: Decision<'_>,
        layers: CallLayers,
        index: usize,
        seed: u64,
        slot: usize,
    ) -> f64 {
        let mask = (1_u64 << d.hole[0]) | (1_u64 << d.hole[1]);
        let own = ShowdownBoard::new(d.board.try_into().unwrap())
            .unwrap()
            .rank(d.hole)
            .unwrap();
        let mut shares = [0_u16; 8];
        let mut kept = 0;
        let (start, end) = self.0.split_at(index * 11 % FIELDS);
        for f in end.iter().chain(start) {
            if f.used & mask != 0 {
                continue;
            }
            let mut ties = 1;
            for (share, other) in shares.iter_mut().zip(&f.ranks[..d.opponents]) {
                if own < *other {
                    break;
                }
                ties += u16::from(own == *other);
                *share += UNIT / ties;
            }
            kept += 1;
            if kept == PROBES {
                return layers.equity(d.opponents, |k| {
                    shares[k - 1] as f64 / f64::from(UNIT * PROBES as u16)
                });
            }
        }
        // Large fields can exhaust the pool. Never accept collisions or
        // use fewer than 12 probes in the bettor's policy.
        let mut probe = Probe::default();
        layers.equity(d.opponents, |opponents| {
            probe.equity(seed, slot, Decision { opponents, ..d })
        })
    }
}

pub(super) struct Wager {
    seat: usize,
    order: [u8; 8],
    visit: u8,
    street: usize,
    action: Action,
    layers: CallLayers,
    layered: bool,
    // Never retain this actor's cards. The board is supplied by the caller.
    public: Decision<'static>,
}

impl Wager {
    pub(super) fn new(
        hand: &Hand,
        seat: usize,
        d: Decision<'_>,
        action: Action,
        visit: u8,
    ) -> Self {
        Self {
            seat,
            order: hand.opposing_seats(seat),
            visit,
            street: d.board.len(),
            action,
            layers: hand.call_layers(seat).expect("current bettor"),
            layered: false,
            public: Decision {
                hole: [0; 2],
                board: &[],
                ..d
            },
        }
    }

    pub(super) fn with_layer_fairness(mut self, seats: u16) -> Self {
        self.layered = seats & (1 << self.seat) != 0;
        self
    }

    pub(super) fn faces_raise(&self) -> bool {
        self.public.call > 0
    }

    /// Marginal likelihood of the exact action under the fixed policy.
    /// The bettor sees only the hypothetical holding and cards already up.
    /// In particular, the caller's sampled future board is never supplied.
    pub(super) fn evidence(&self, board: &[u8], hole: [u8; 2], seed: u64) -> i64 {
        self.fast_evidence(board, hole, seed)
    }

    // The observed amount and all-in classification must both match. For
    // a given probe and threshold draw, average the two independent coins
    // analytically. Either event, or both, can trigger the very same wager.
    fn likelihood(
        &self,
        board: &[u8],
        hole: [u8; 2],
        seed: u64,
        fields: &Fields,
        index: usize,
    ) -> i64 {
        let d = Decision {
            hole,
            board,
            ..self.public
        };
        let slot = 18 + self.seat;
        let equity = fields.equity(d, self.layers, index, seed, slot);
        self.weight(d, slot, seed, equity)
    }

    fn weight(&self, d: Decision<'_>, slot: usize, seed: u64, equity: f64) -> i64 {
        let noise = Draw::new(seed, slot, self.visit).noise;
        let matches = |value, bluff| {
            Draw {
                noise,
                value,
                bluff,
                layered: self.layered,
            }
            .action(d, &self.layers, equity)
                == self.action
        };
        match (matches(true, false), matches(false, true)) {
            (true, true) => BOTH_BPS,
            (true, false) => VALUE_BPS,
            (false, true) => BLUFF_BPS,
            _ => 0,
        }
    }

    /// Compare net chips with folding now. A non-closing call has
    /// no terminal price, and no supported samples means no new evidence.
    pub(super) fn price(
        &self,
        hand: &Hand,
        d: Decision<'_>,
        caller: usize,
        seed: u64,
    ) -> Result<Option<Action>, String> {
        self.vote::<true>(hand, d, caller, seed)
    }

    fn vote<const PRUNE: bool>(
        &self,
        hand: &Hand,
        d: Decision<'_>,
        caller: usize,
        seed: u64,
    ) -> Result<Option<Action>, String> {
        let mut rng = StdRng::seed_from_u64(seed);
        let mut fields = None;
        let mut left = DEALS;
        // Integer basis points keep an exact tie at zero. At most nine
        // stacks of 1e9 chips times 10_000 and 32 trials fit in i64.
        let mut payoff = 0;
        let mut mass = 0;
        let ceiling = (hand.call_layers(caller).unwrap().gross - d.call) as i64;
        let probe_seed = rng.gen();
        hand.closing_call_samples(caller, self.seat, DEALS, &mut rng, |hole, delta| {
            let index = DEALS - left;
            let seed = word(probe_seed, index as u64);
            let likelihood = if d.board.len() == 5 {
                let fields = fields
                    .get_or_insert_with(|| Fields::new(d.board, self.public.opponents, probe_seed));
                self.likelihood(d.board, hole, seed, fields, index)
            } else {
                // Reconstruct the bettor's decision using independent
                // probes on the original street, never the sampled runout.
                self.evidence(d.board, hole, seed)
            };
            mass += likelihood;
            payoff += delta * likelihood;
            left -= 1;
            // Stop only when even the worst possible remaining deals
            // cannot change the sign. This gives the fixed-budget result.
            let bound = left as i64 * BOTH_BPS;
            !PRUNE || (payoff >= -bound * ceiling && payoff <= bound * d.call as i64)
        })?;
        Ok((mass > 0).then_some(if payoff >= 0 { CALL } else { FOLD }))
    }
}
