//! Reuse equity probes only within a single sampled deal. Branches cannot
//! influence each other's continuation draws through call order. A player may
//! act more than once on the same street; each such visit gets fresh draws.
use super::{
    posterior::{Ranges, River},
    Action, Price, FOLD,
};
use arena_core::{Decision, Hand};
use rand::{rngs::StdRng, Rng, SeedableRng};
use std::time::Instant;

pub(super) struct Trial<'a> {
    river: Option<&'a River>,
    salt: u64,
    runout: u64,
    cached: Vec<(u64, [f64; 9])>,
    actions: Vec<(u64, Draw)>,
}

#[derive(Clone, Copy)]
pub(super) struct Draw {
    pub noise: f64,
    pub value: bool,
    pub bluff: bool,
    pub equity: Option<f64>,
}

impl<'a> Trial<'a> {
    pub(super) fn new(mut rng: StdRng, runout: u64, river: Option<&'a River>) -> Self {
        Self {
            river,
            salt: rng.gen(),
            runout,
            cached: Vec::with_capacity(24),
            actions: Vec::with_capacity(32),
        }
    }

    pub(super) fn evaluate(
        &mut self,
        ranges: &Ranges,
        viewer: usize,
        action: Action,
        sampled: &Hand,
        second: Option<&Hand>,
        deadline: Instant,
    ) -> Result<Option<f64>, String> {
        if action == FOLD {
            return Ok(Some(0.));
        }
        let d = sampled.decision(viewer).unwrap();
        let mut total = 0.;
        let mut count = 0;
        for (replica, root) in std::iter::once(sampled).chain(second).enumerate() {
            let mut branch = root.clone();
            branch.act(viewer, action.0, action.1)?;
            let mut step = 0;
            let mut visits = [[0u8; 9]; 6];
            let mut future = false;
            let terminal = loop {
                if Instant::now() >= deadline {
                    return Ok(None);
                }
                let Some(p) = branch.actor() else {
                    let mut boards = StdRng::seed_from_u64(self.runout ^ ((replica as u64) << 44));
                    break branch.mean_terminal_stack(viewer, 8, &mut boards)?;
                };
                let actor = branch.decision(p).unwrap();
                let price = Price::hand(&branch, p, actor, true);
                // Exact joint equity can take longer on a cold three-flush
                // board. If time runs out, drop the entire paired trial.
                if step < 72
                    && actor.opponents >= 3
                    && price.split.is_some()
                    && self
                        .river
                        .is_some_and(|r| !r.prepare_fields(actor.hole, deadline))
                {
                    return Ok(None);
                }
                let len = actor.board.len();
                let visit = &mut visits[len][p];
                future |= len > d.board.len();
                // Before a new card appears, the second trajectory must use
                // exactly the first trajectory's continuation policy draws.
                let key = (u64::from(*visit) << 12)
                    | (p as u64) << 8
                    | (len as u64) << 4
                    | if future { (replica as u64) << 32 } else { 0 };
                let closing = self
                    .river
                    .filter(|_| step < 72)
                    .and_then(|r| r.closing_action(&branch, p, actor, &price));
                let next = if let Some((answer, _)) = closing {
                    answer
                } else {
                    let next = self.act(ranges, actor, key, step, &price);
                    super::protect_split(next, &branch, p, actor)
                };
                if p == viewer && next == FOLD {
                    // A folded player cannot subsequently win any pot.
                    // A legal fold faces a wager at least matching her bets.
                    break actor.stack as f64;
                }
                branch.act(p, next.0, next.1)?;
                *visit += 1;
                step += 1;
            };
            count += 1;
            total += terminal;
            // If nobody chose an action on a later street, either nobody
            // contested the pot or the eight-runout integral already applies.
            if !future {
                break;
            }
        }
        Ok(Some(total / count as f64 - d.stack as f64))
    }

    fn act(
        &mut self,
        ranges: &Ranges,
        d: Decision<'_>,
        key: u64,
        step: usize,
        price: &Price,
    ) -> Action {
        // The seat's own cards and runout are identical across candidates.
        // Equity depends on opponents remaining, but the player's random
        // thresholds should line up even if a different subset folded.
        let mut draw = match self.actions.iter().find(|&&(id, _)| id == key) {
            Some(&(_, choice)) => choice,
            None => {
                let mut policy = StdRng::seed_from_u64(self.salt ^ key);
                let choice = Draw {
                    noise: policy.gen_range(-0.045..0.045),
                    value: policy.gen_bool(0.68),
                    bluff: policy.gen_bool(0.045),
                    equity: None,
                };
                self.actions.push((key, choice));
                choice
            }
        };
        if !d.board.is_empty() && step < 72 {
            draw.equity = Some(self.equity(d, key, price));
        }
        ranges.continuation(d, super::posterior::Randomness::Paired(draw), step, price)
    }

    fn equity(&mut self, d: Decision<'_>, key: u64, price: &Price) -> f64 {
        if let Some(river) = self.river {
            match price.split.as_ref() {
                Some(pots) => pots.equity(d.opponents, |k| river.layered_equity(d.hole, k)),
                None => price.equity(d.opponents, |k| river.equity(d.hole, k)),
            }
        } else {
            // Different sizes can leave exactly the same opponents, yet put
            // very different fractions of the pot into a side pot. Cache only
            // the raw showdown shares and apply this branch's own weights.
            let id = key | d.opponents as u64;
            let shares = match self.cached.iter().find(|&&(k, _)| k == id) {
                Some((_, value)) => value,
                None => {
                    let mut rng = StdRng::seed_from_u64(self.salt ^ id);
                    let value =
                        crate::shares::<true>(d.hole, d.board, d.opponents, 10, &mut rng).unwrap();
                    self.cached.push((id, value));
                    &self.cached.last().unwrap().1
                }
            };
            price.equity(d.opponents, |k| shares[k])
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::layers::tests::{river, BOARD, HOLE};
    use crate::{search_conditioned_v3, search_with_options};
    use std::time::Duration;

    #[test]
    fn same_live_seats_at_different_sizes_reuse_probes_but_not_side_pot_weights() {
        let a = river(BOARD, HOLE, 20);
        let b = river(BOARD, HOLE, 160);
        let table = River::new(&BOARD);
        for lookup in [None, Some(&table)] {
            let mut trial = Trial::new(StdRng::seed_from_u64(123), 0, lookup);
            let mut changed = false;
            for key in [256, 512, 768, 1024] {
                let equity = |t: &mut Trial, h: &Hand| {
                    let d = h.decision(2).unwrap();
                    t.equity(d, key, &Price::hand(h, 2, d, true))
                };
                let small = equity(&mut trial, &a);
                let large = equity(&mut trial, &b);
                assert_eq!(small, equity(&mut trial, &a));
                let share = |k| match lookup {
                    Some(r) => r.layered_equity(HOLE, k),
                    None => trial.cached.last().unwrap().1[k],
                };
                assert_eq!(small, (60. * share(2) + 80. * share(1)) / 140.);
                assert_eq!(large, (60. * share(2) + 360. * share(1)) / 420.);
                changed |= large > small;
            }
            assert!(changed);
            assert_eq!(trial.cached.len(), if lookup.is_some() { 0 } else { 4 });
        }
    }

    #[test]
    fn replicas_share_every_private_card_and_redraw_future_boards() {
        let mut rng = StdRng::seed_from_u64(99113);
        let mut h = Hand::with_rng(vec![230; 6], 0, 2, 5, &mut rng).unwrap();
        h.act(3, "raise_to", 15).unwrap();
        h.act(4, "call", 0).unwrap();
        let source = h.sample_for(5, &mut rng).unwrap();
        let ranges = Ranges::fit(&source, 5, crate::book::embedded().unwrap(), None)
            .unwrap()
            .unwrap();
        let mut posterior = StdRng::seed_from_u64(55711);
        let mut twin = StdRng::seed_from_u64(580011);
        let mut other = None;
        let cutoff = Instant::now() + Duration::from_secs(3);
        let mut first = ranges
            .sample(
                &source,
                5,
                &mut rng,
                &mut posterior,
                cutoff,
                Some(crate::search::posterior::Capture::Alternate(
                    &mut twin, &mut other,
                )),
            )
            .unwrap()
            .unwrap();
        let mut second = other.unwrap();
        for i in [5, 0, 1, 2] {
            first.act(i, "call", 0).unwrap();
            second.act(i, "call", 0).unwrap();
        }
        assert_ne!(
            first.decision(1).unwrap().board,
            second.decision(1).unwrap().board
        );
        for i in [1, 2, 3, 4, 5, 0] {
            let a = first.decision(i).unwrap();
            let b = second.decision(i).unwrap();
            assert_eq!(a.hole, b.hole);
            assert!(a
                .hole
                .iter()
                .all(|c| !a.board.contains(c) && !b.board.contains(c)));
            first.act(i, "check", 0).unwrap();
            second.act(i, "check", 0).unwrap();
        }
    }

    #[test]
    fn hero_can_see_only_public_state_and_sizes_share_complete_trials() {
        let mut rng = StdRng::seed_from_u64(208);
        let mut h = Hand::with_rng(vec![212, 300, 80, 95, 600, 310], 0, 2, 5, &mut rng).unwrap();
        h.act(3, "raise_to", 16).unwrap();
        h.act(4, "fold", 0).unwrap();
        h.act(5, "call", 0).unwrap();
        let snapshot = h.sample_for(0, &mut rng).unwrap();
        let compare =
            |hand: &Hand, to| search_conditioned_v3(hand, 0, 10191, 2000, 32, false, to).unwrap();
        let standard = compare(&h, None);
        assert_eq!(standard["range_model"], "conditioned_v3");
        assert_eq!(standard["samples"], 32);
        let result = compare(&h, Some(93));
        let rows = result["actions"].as_array().unwrap();
        assert_eq!(rows[0]["ev"], 0.);
        assert_eq!(rows[0]["se"], 0.);
        assert_eq!(rows.last().unwrap()["to"], 93);
        assert_eq!(result["actions"], compare(&snapshot, Some(93))["actions"]);
        let normal = standard["actions"].as_array().unwrap();
        assert_eq!(normal.len() + 1, rows.len());
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row["visits"], 32);
            if let Some(expected) = normal.get(i) {
                for field in ["action", "to", "ev", "se", "paired_se"] {
                    assert_eq!(row[field], expected[field]);
                }
            }
            assert_eq!(row["difference_se"][0], row["se"]);
            assert_eq!(row["difference_se"][i], 0.);
            for (j, other) in rows.iter().enumerate() {
                assert_eq!(row["difference_se"][j], other["difference_se"][i]);
            }
        }
        let missing = h.sample_with(0, &mut rng, |_, _, _, _| true).unwrap();
        let fallback = compare(&missing, None);
        assert_eq!(fallback["range_model"], "legacy_v1");
        assert_eq!(
            fallback["actions"],
            search_with_options(&missing, 0, 10191, 2000, 32, false, None).unwrap()["actions"]
        );
    }
}
