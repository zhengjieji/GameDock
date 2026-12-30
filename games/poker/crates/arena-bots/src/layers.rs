//! Price a postflop decision against the players who can reach each layer.
//! Uniform hands are exchangeable. Treat the sampled hands as deepest first,
//! so a side pot against k opponents uses the first k of the same deal.
use arena_core::{CallLayers, Decision, Hand};
use rand::Rng;
use serde_json::Value;

#[derive(Debug, PartialEq)]
pub(crate) struct Price {
    pub odds: Option<f64>,
    pub split: Option<CallLayers>,
    // Single-field payouts can reuse the raw equity probes. Split pots
    // instead use the exact net amount from each layer, once.
    pub scale: f64,
}

impl Price {
    fn postflop(layers: CallLayers, call: u64, opponents: usize) -> Self {
        let split = layers.has_short_opponents().then_some(layers);
        Self {
            odds: (call > 0).then(|| call as f64 / layers.gross as f64),
            split,
            scale: if split.is_some() {
                1.
            } else {
                layers.equity(opponents, |_| 1.)
            },
        }
    }

    pub fn hand(h: &Hand, seat: usize, d: Decision<'_>, integrated: bool) -> Self {
        if !d.board.is_empty() {
            let layers = h.call_layers(seat).expect("acting seat");
            return Self::postflop(layers, d.call, d.opponents);
        }
        // Only integrated policies use a preflop exposure adjustment.
        let odds = if d.call > 0 && integrated {
            h.call_odds(seat)
        } else {
            None
        };
        Self {
            odds,
            split: None,
            scale: 1.,
        }
    }

    pub fn view(v: &Value, seat: usize, opponents: usize) -> Self {
        let call = v["legal"]["call_add"].as_u64().unwrap_or(0);
        if v["street"] != "preflop" {
            if let Some(layers) = CallLayers::from_view(v, seat) {
                return Self::postflop(layers, call, opponents);
            }
        }
        let odds = (call > 0).then(|| {
            let pot = v["pot"].as_u64().unwrap_or(0).saturating_add(call);
            super::public_call_odds(v, seat, call, pot)
        });
        Self {
            odds,
            split: None,
            scale: 1.,
        }
    }

    pub fn fair(&self, opponents: usize) -> f64 {
        self.split
            .as_ref()
            .map_or_else(|| 1. / (opponents + 1) as f64, |p| p.fair_share(opponents))
    }

    pub fn equity(&self, opponents: usize, mut share: impl FnMut(usize) -> f64) -> f64 {
        match self.split.as_ref() {
            Some(p) => p.equity(opponents, share),
            None => self.scale * share(opponents),
        }
    }

    pub fn estimate(
        &self,
        hole: [u8; 2],
        board: &[u8],
        opponents: usize,
        samples: usize,
        rng: &mut impl Rng,
    ) -> Option<f64> {
        if let Some(pots) = self.split.as_ref() {
            let shares = super::shares::<true>(hole, board, opponents, samples, rng)?;
            Some(pots.equity(opponents, |k| shares[k]))
        } else {
            super::estimate(hole, board, opponents, samples, rng).map(|share| self.scale * share)
        }
    }
}

#[cfg(test)]
pub(crate) mod tests;
