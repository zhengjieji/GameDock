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
}

impl Price {
    pub fn hand(h: &Hand, seat: usize, d: Decision<'_>, integrated: bool) -> Self {
        if !d.board.is_empty() && d.opponents > 1 {
            let layers = h.call_layers(seat).expect("acting seat");
            return Self {
                odds: (d.call > 0).then(|| d.call as f64 / layers.gross as f64),
                split: layers.has_short_opponents().then_some(layers),
            };
        }
        // Only integrated policies use a preflop exposure adjustment.
        let odds = if d.call > 0 && (integrated || !d.board.is_empty()) {
            h.call_odds(seat)
        } else {
            None
        };
        Self { odds, split: None }
    }

    pub fn view(v: &Value, seat: usize, opponents: usize) -> Self {
        let layers = if opponents > 1 && v["street"] != "preflop" {
            CallLayers::from_view(v, seat)
        } else {
            None
        };
        let call = v["legal"]["call_add"].as_u64().unwrap_or(0);
        let odds = (call > 0).then(|| {
            if let Some(pots) = layers {
                call as f64 / pots.gross as f64
            } else {
                let pot = v["pot"].as_u64().unwrap_or(0).saturating_add(call);
                super::public_call_odds(v, seat, call, pot)
            }
        });
        Self {
            odds,
            split: layers.filter(CallLayers::has_short_opponents),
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
            None => share(opponents),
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
            super::estimate(hole, board, opponents, samples, rng)
        }
    }
}

#[cfg(test)]
pub(crate) mod tests;
