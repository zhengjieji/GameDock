//! Reconstruct the most recent wager in the bettor's own information
//! set. The response integrates over freshly dealt complete hypotheses.
//! In particular, the candidate bettor never sees the caller's real cards.
use super::super::{
    field::{known, Beliefs, Cut, Runouts, Stream},
    word, Action, Decision, Draw, Hand, PreflopField, CALL, FOLD, PROBES, UNIT,
};
use super::{Wager, BOTH_BPS, DEALS};
use rand::{rngs::StdRng, Rng, SeedableRng};

#[cfg(test)]
mod tests;

struct WagerWeights {
    threshold: f64,
    below: i64,
    reached: i64,
}

impl WagerWeights {
    fn at(&self, equity: f64) -> i64 {
        if equity >= self.threshold {
            self.reached
        } else {
            self.below
        }
    }
}

impl Wager {
    // In Draw::levels, when odds >= fair, the pay cap binds for every
    // noise draw (0.095 - 0.045 > 0). Otherwise pay <= fair and
    // pay + 0.135 < fair + 0.17. Thus the value cutoff never varies.
    // Only an aggressive action has exactly these two likelihoods:
    // a free bluff is independent of equity, and value always clears pay.
    // Keep using weight() for the precise size and all-in classification.
    fn wager_weights(&self, slot: usize) -> Option<WagerWeights> {
        if !matches!(self.action.0, "raise_to" | "all_in") {
            return None;
        }
        let draw = Draw {
            layered: self.layered,
            ..Draw::new(0, slot, self.visit)
        };
        let (_, threshold) = draw.levels(self.public, &self.layers);
        (threshold > 0. && threshold <= 1.).then(|| WagerWeights {
            threshold,
            below: self.weight(self.public, slot, 0, 0.),
            reached: self.weight(self.public, slot, 0, 1.),
        })
    }

    fn history_weights<'a>(
        &'a self,
        board: &'a [u8],
        beliefs: Beliefs<'a>,
    ) -> impl Fn([u8; 2], u64) -> Result<i64, String> + 'a {
        let slot = (self.street - 3) * 9 + self.seat;
        let enabled = beliefs.enabled(self.seat);
        let weights = if enabled {
            self.wager_weights(slot)
        } else {
            None
        };
        move |hole, seed| {
            if board.len() != self.street {
                return Ok(0);
            }
            if !enabled {
                return Ok(self.evidence(board, hole, seed));
            }
            let d = Decision {
                board,
                hole,
                ..self.public
            };
            let threshold = match &weights {
                Some(w) => w.threshold,
                None => {
                    Draw {
                        layered: self.layered,
                        ..Draw::new(seed, slot, self.visit)
                    }
                    .levels(d, &self.layers)
                    .1
                }
            };
            // Even if both weights are zero, preserve the original deals
            // and any sampling error from an impossible joint assignment.
            let equity = beliefs.equity(
                d,
                &self.layers,
                &self.order,
                seed,
                slot,
                Some(Cut::value(threshold)),
            )?;
            Ok(match &weights {
                Some(w) => w.at(equity),
                None => self.weight(d, slot, seed, equity),
            })
        }
    }

    pub(in crate::search::postflop) fn price_with_ranges(
        &self,
        hand: &Hand,
        d: Decision<'_>,
        caller: usize,
        seed: u64,
        field: &PreflopField,
        mask: u16,
    ) -> Result<Option<Action>, String> {
        let beliefs = Beliefs { field, mask };
        if !beliefs.enabled(caller) || field.uniform() {
            return self.price(hand, d, caller, seed);
        }
        let mut rng = StdRng::seed_from_u64(seed);
        let mut left = DEALS;
        let mut payoff = 0i64;
        let mut mass = 0i64;
        let ceiling = (hand.call_layers(caller).unwrap().gross - d.call) as i64;
        let probe_seed = rng.gen();
        let mut failed = None;
        let weight_for = self.history_weights(d.board, beliefs);
        let observe = |hole, delta| {
            let index = DEALS - left;
            let weight = match weight_for(hole, word(probe_seed, index as u64)) {
                Ok(w) => w,
                Err(e) => {
                    failed = Some(e);
                    return false;
                }
            };
            mass += weight;
            payoff += delta * weight;
            left -= 1;
            let bound = left as i64 * BOTH_BPS;
            payoff >= -bound * ceiling && payoff <= bound * d.call as i64
        };
        if d.opponents == 1 {
            hand.closing_call_samples_with(
                caller,
                self.seat,
                DEALS,
                &mut rng,
                |blocked, rng| field.one(self.seat, blocked, rng),
                observe,
            )?;
        } else {
            let order = hand.opposing_seats(caller);
            hand.closing_call_samples_from(
                caller,
                self.seat,
                DEALS,
                &mut rng,
                |blocked, rng| field.deal(&order[..d.opponents], blocked, rng).map(|v| v.0),
                observe,
            )?;
        }
        if let Some(e) = failed {
            return Err(e);
        }
        Ok((mass > 0).then_some(if payoff >= 0 { CALL } else { FOLD }))
    }

    pub(in crate::search::postflop) fn respond_with_ranges(
        &self,
        hand: &Hand,
        d: Decision<'_>,
        seed: u64,
        policy: Draw,
        proposal: Action,
        beliefs: Beliefs<'_>,
    ) -> Result<Action, String> {
        if !self.faces_raise() && !matches!(proposal.0, "raise_to" | "all_in") {
            return Ok(proposal);
        }
        let seat = hand.actor().ok_or("Expected a postflop decision")?;
        let layers = hand.call_layers(seat).unwrap();
        let order = hand.opposing_seats(seat);
        let opponents = &order[..d.opponents];
        let blocked = known(d);
        let mut mass = 0i64;
        let mut sum = 0.;
        let boards = if d.board.len() == 5 { 1 } else { 2 };
        let runouts = Runouts::new(d);
        let weight_for = self.history_weights(d.board, beliefs);
        for trial in 0..PROBES as u64 {
            let mut rng = Stream(word(seed, trial * 4));
            let (hands, used) = beliefs
                .field
                .deal(opponents, blocked, &mut rng)
                .ok_or("No disjoint response proposal")?;
            let weight = weight_for(hands[self.seat], word(seed, trial * 4 + 1))?;
            if weight == 0 {
                continue;
            }
            mass += weight;
            let mut points = [0; 8];
            for board in 0..boards {
                let mut board_rng = Stream(word(seed, trial * 4 + 2 + board));
                runouts.shares(opponents, &hands, used, &mut board_rng, &mut points);
            }
            let mut chips = layers.net[0] as f64;
            for (i, &amount) in layers.net.iter().enumerate().skip(1).take(d.opponents) {
                if amount != 0 {
                    chips += amount as f64 * f64::from(points[i - 1])
                        / (boards as f64 * f64::from(UNIT));
                }
            }
            sum += weight as f64 * chips;
        }
        let equity = if mass > 0 && layers.gross > 0 {
            sum / (mass as f64 * layers.gross as f64)
        } else {
            // As with the original rare-wager control, do not reuse
            // the high probe that proposed this raise.
            let slot = (d.board.len() - 3) * 9 + seat;
            beliefs.equity(d, &layers, &order, word(seed, 1 << 32), slot, None)?
        };
        Ok(policy.action(d, &layers, equity))
    }
}
