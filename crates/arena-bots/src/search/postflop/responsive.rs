//! Same-street inference before committing to a raise or defending against
//! one. This is a fixed opponent model, not a best-response solver. The
//! latest wager is the only evidence. Multiplying likelihoods for repeated
//! actions would count the bettor's cached equity tests multiple times.
use super::{conditioned::Wager, word, Action, Draw, Probe, PROBES};
use arena_core::{CallLayers, Decision, Hand, ShowdownBoard};

#[cfg(test)]
mod tests;

/// Counter-based independent proposals, never the simulated hand's deck.
/// Each trial uses a separate stream for the bettor's policy evaluation.
struct Draws {
    seed: u64,
    blocked: u64,
    next: u64,
}
impl Draws {
    fn take(&mut self) -> u8 {
        loop {
            let c = (word(self.seed, self.next) & 63) as u8;
            self.next += 1;
            if c < 52 && self.blocked & (1 << c) == 0 {
                self.blocked |= 1 << c;
                return c;
            }
        }
    }
}

/// The last bettor has matched at least the caller's capped total, so it
/// competes in every contested layer. Other live holdings are exchangeable
/// under the uniform prior. A smaller field removes a suffix of those
/// holdings, never the bettor. The engine supplies all layer amounts net
/// of cumulative rake. Fractional shares here approximate odd chips; actual
/// play and closing river decisions retain the engine's exact settlement.
fn showdown(d: Decision<'_>, layers: &CallLayers, bettor: [u8; 2], mut deck: Draws) -> f64 {
    let mut cards = [0; 5];
    cards[..d.board.len()].copy_from_slice(d.board);
    for c in &mut cards[d.board.len()..5] {
        *c = deck.take();
    }
    let board = ShowdownBoard::new(cards).unwrap();
    let own = board.rank(d.hole).unwrap();
    let mut chips = layers.net[0] as f64;
    let mut ties = 1;
    for k in 1..=d.opponents {
        let hole = if k == 1 {
            bettor
        } else {
            [deck.take(), deck.take()]
        };
        let rank = board.rank(hole).unwrap();
        if own < rank {
            break;
        }
        ties += i32::from(own == rank);
        chips += layers.net[k] as f64 / f64::from(ties);
    }
    chips
}

impl Wager {
    /// A candidate is a hand the bettor could hold from this actor's
    /// perspective. Its likelihood is evaluated without the actor's cards
    /// or the runout used to price it. These proposals are fresh even if the
    /// uniform probes that prompted a raise were unusually favorable.
    fn posterior(&self, d: Decision<'_>, layers: CallLayers, seed: u64) -> Option<f64> {
        let blocked = d
            .board
            .iter()
            .chain(&d.hole)
            .fold(0_u64, |m, &c| m | (1 << c));
        let mut mass = 0;
        let mut sum = 0.;
        let runouts = if d.board.len() == 5 && d.opponents == 1 {
            1
        } else {
            2
        };
        for i in 0..PROBES as u64 {
            let start = i * 4;
            let mut deck = Draws {
                seed: word(seed, start),
                blocked,
                next: 0,
            };
            let bettor = [deck.take(), deck.take()];
            let weight = self.evidence(d.board, bettor, word(seed, start + 1));
            if weight == 0 {
                continue;
            }
            mass += weight;
            for j in 0..runouts {
                let fresh = Draws {
                    seed: word(seed, start + 2 + j),
                    blocked: deck.blocked,
                    next: 0,
                };
                sum += weight as f64 * showdown(d, &layers, bettor, fresh);
            }
        }
        (mass > 0).then(|| sum / (mass as f64 * runouts as f64 * layers.gross as f64))
    }

    pub(super) fn respond(
        &self,
        hand: &Hand,
        d: Decision<'_>,
        seat: usize,
        seed: u64,
        policy: Draw,
        proposal: Action,
    ) -> Action {
        // Reserve the extra samples for a proposed raise, or when the
        // observed aggressor already faced a bet. The old one-step closing
        // call integration still runs after this decision on the river.
        if !self.faces_raise() && !matches!(proposal.0, "raise_to" | "all_in") {
            return proposal;
        }
        let layers = hand.call_layers(seat).expect("current caller");
        let equity = self.posterior(d, layers, seed).unwrap_or_else(|| {
            // Rare raises may have no matching proposal. Fall back to
            // an independent uniform probe, never the potentially high
            // cached estimate that triggered this very same raise.
            let mut probe = Probe::default();
            let slot = (d.board.len() - 3) * 9 + seat;
            let fresh = word(seed, 1 << 32);
            layers.equity(d.opponents, |opponents| {
                probe.equity(fresh, slot, Decision { opponents, ..d })
            })
        });
        policy.action(d, &layers, equity)
    }
}
