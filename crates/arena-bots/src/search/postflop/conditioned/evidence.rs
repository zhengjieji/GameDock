//! Exact early termination for a single hypothetical bettor. The shared
//! equity cache must still contain complete observations for all prefixes.
use super::super::{minimum_value_points as minimum, share};
use super::{Decision, Draw, Probe, Wager, PROBES, UNIT};

impl Wager {
    pub(super) fn fast_evidence(&self, board: &[u8], hole: [u8; 2], seed: u64) -> i64 {
        if board.len() != self.street {
            return 0;
        }
        let d = Decision {
            hole,
            board,
            ..self.public
        };
        let slot = (board.len() - 3) * 9 + self.seat;
        // Only use a raw point threshold when the full field contests
        // the whole gross amount. In particular, never reorder floating
        // calculations for side pots. The river has its own rank reuse.
        if board.len() == 5
            || d.opponents == 0
            || self.layers.gross == 0
            || self.layers.net[d.opponents] != self.layers.gross
            || !matches!(self.action.0, "raise_to" | "all_in")
        {
            let mut probe = Probe::default();
            let equity = self.layers.equity(d.opponents, |opponents| {
                probe.equity(seed, slot, Decision { opponents, ..d })
            });
            return self.weight(d, slot, seed, equity);
        }

        let draw = Draw {
            layered: self.layered,
            ..Draw::new(seed, slot, self.visit)
        };
        let (_, threshold) = draw.levels(d, &self.layers);
        let cutoff = minimum(threshold);
        let blocked = board
            .iter()
            .chain(&hole)
            .fold(0_u64, |mask, &c| mask | (1 << c));
        let mut shares = [0_u16; 8];
        let scores = &mut shares[..d.opponents];
        let mut done = 0;
        loop {
            let low = scores[d.opponents - 1];
            let high = low + (PROBES - done) as u16 * UNIT;
            // For an aggressive action there are exactly two regions:
            // the bluff coin is independent of equity and available only
            // when checking is free; the value threshold already exceeds
            // the fold threshold. The original policy still checks sizing,
            // all-in classification and both coins at the lower endpoint.
            if low >= cutoff || high < cutoff {
                return self.weight(d, slot, seed, share(low));
            }
            // A trial can raise low or lower high by at most UNIT. Jump
            // straight to the earliest trial that could decide the sign.
            let gap = (cutoff - low).min(high - cutoff + 1);
            let end = done + usize::from(gap.div_ceil(UNIT));
            for trial in done..end {
                Probe::sample(seed, slot, d, trial, blocked, scores);
            }
            done = end;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{word, Action, BLUFF_BPS, BOTH_BPS, VALUE_BPS};
    use super::*;
    use crate::search::postflop::TOTAL;
    use crate::search::{raise, JAM};
    use arena_core::{hand_rank, Hand, Stakes, StudyAction};
    use rand::{rngs::StdRng, seq::SliceRandom, Rng, SeedableRng};

    #[test]
    fn cutoff_keeps_every_tie_and_adjacent_float() {
        assert_eq!(minimum(0.), 0);
        for points in 1..=TOTAL {
            let x = share(points);
            assert_eq!(minimum(f64::from_bits(x.to_bits() - 1)), points);
            assert_eq!(minimum(x), points);
            assert_eq!(minimum(f64::from_bits(x.to_bits() + 1)), points + 1);
        }
    }

    // Frozen pre-optimization probe and betting rule. Do not call
    // Probe::sample, Draw::levels, Wager::weight or the new cutoff here.
    fn old(w: &Wager, board: &[u8], hole: [u8; 2], seed: u64) -> i64 {
        if board.len() != w.street {
            return 0;
        }
        let d = Decision {
            board,
            hole,
            ..w.public
        };
        let slot = (board.len() - 3) * 9 + w.seat;
        let blocked = board.iter().chain(&hole).fold(0u64, |m, &c| m | (1 << c));
        let mut totals = [0u16; 8];
        for trial in 0..12 {
            let base = word(seed, (1 << 16) + (slot * 12 + trial) as u64);
            let mut used = blocked;
            let mut counter = 0;
            let mut take = || loop {
                let c = (word(base, counter) & 63) as u8;
                counter += 1;
                if c < 52 && used & (1 << c) == 0 {
                    used |= 1 << c;
                    break c;
                }
            };
            let mut cards = [0; 7];
            cards[..board.len()].copy_from_slice(board);
            for c in &mut cards[board.len()..5] {
                *c = take();
            }
            cards[5..].copy_from_slice(&hole);
            let rank = hand_rank(&cards).unwrap();
            let mut ties = 1;
            for score in &mut totals[..d.opponents] {
                cards[5] = take();
                cards[6] = take();
                let other = hand_rank(&cards).unwrap();
                if rank < other {
                    break;
                }
                ties += u16::from(rank == other);
                *score += 2520 / ties;
            }
        }
        let equity = w
            .layers
            .equity(d.opponents, |k| f64::from(totals[k - 1]) / 30240.);
        let odds = d.call as f64 / w.layers.gross as f64;
        let noise = Draw::new(seed, slot, w.visit).noise;
        let fair = 1. / (d.opponents + 1) as f64;
        let risk = d.call as f64 / d.stack as f64;
        let pay = (odds + 0.095 + 0.075 * risk + noise).min(fair.max(odds));
        let value = (fair + 0.17).max(0.41) + if d.call > 0 { 0.09 } else { 0. };
        let action = raise(d, d.bet + d.call + ((d.pot + d.call) * 2 / 3).max(d.bb));
        if !d.all_in
            || d.stack <= d.call
            || action != w.action
            || d.call > 0 && equity + 1e-10 < pay
        {
            return 0;
        }
        match (
            equity >= value.max(pay + 0.135),
            d.call == 0 && d.opponents <= 2,
        ) {
            (true, true) => BOTH_BPS,
            (true, false) => VALUE_BPS,
            (false, true) => BLUFF_BPS,
            _ => 0,
        }
    }

    fn compare(h: &Hand, rng: &mut StdRng) -> Action {
        let actor = h.actor().unwrap();
        let d = h.decision(actor).unwrap();
        let action = raise(d, d.bet + d.call + ((d.pot + d.call) * 2 / 3).max(d.bb));
        let mut pool = (0..52).filter(|c| !d.board.contains(c)).collect::<Vec<_>>();
        for visit in [0, 1, 5, 71] {
            let wager = Wager::new(h, actor, d, action, visit);
            let mismatch = Wager::new(h, actor, d, Action("raise_to", action.1 + 1), visit);
            for _ in 0..8 {
                let (draw, _) = pool.partial_shuffle(rng, 2);
                let hole = [draw[0], draw[1]];
                let seed = rng.gen();
                assert_eq!(wager.fast_evidence(d.board,hole,seed),old(&wager,d.board,hole,seed),
                    "board={:?} seat={actor} opponents={} action={action:?} visit={visit} seed={seed}",d.board,d.opponents);
                assert_eq!(mismatch.fast_evidence(d.board, hole, seed), 0);
                assert_eq!(
                    wager.fast_evidence(&d.board[..d.board.len() - 1], hole, seed),
                    0
                );
            }
        }
        action
    }

    #[test]
    fn held_out_openings_raises_and_short_jams_match_full_probes() {
        let mut rng = StdRng::seed_from_u64(0xb37e_2401);
        for n in 2..=9 {
            for street in 3..=5 {
                for stack in [4, 2000] {
                    let mut h = Hand::with_rng(vec![stack; n], n - 1, 1, 2, &mut rng).unwrap();
                    loop {
                        let i = h.actor().unwrap();
                        let d = h.decision(i).unwrap();
                        if d.board.len() == street {
                            break;
                        }
                        h.act(i, if d.call > 0 { "call" } else { "check" }, 0)
                            .unwrap();
                    }
                    let bet = compare(&h, &mut rng);
                    if stack == 4 {
                        assert_eq!(bet, JAM);
                        continue;
                    }
                    let seat = h.actor().unwrap();
                    h.act(seat, bet.0, bet.1).unwrap();
                    compare(&h, &mut rng);
                }
            }
        }
    }

    #[test]
    fn split_and_raked_fields_preserve_the_original_reduction_order() {
        let mut rng = StdRng::seed_from_u64(0x2411_5a17);
        for rake_bps in [0, 500] {
            for street in 3..=5 {
                let board = &[0, 1, 2, 3, 5][..street];
                let mut actions = vec![(0, "raise_to", 10), (1, "call", 0), (2, "call", 0)];
                for _ in 3..street {
                    actions.extend([(2, "check", 0), (0, "check", 0)]);
                }
                actions.push((2, "raise_to", 20));
                let history = actions
                    .into_iter()
                    .map(|(seat, action, to)| StudyAction {
                        seat,
                        action: action.into(),
                        to,
                    })
                    .collect::<Vec<_>>();
                let h = Hand::from_study(
                    vec![200, 10, 200],
                    0,
                    Stakes {
                        sb: 1,
                        bb: 2,
                        rake_bps,
                        rake_cap: 2,
                        ..Default::default()
                    },
                    0,
                    [50, 51],
                    board,
                    &history,
                )
                .unwrap();
                let layers = h.call_layers(0).unwrap();
                assert!(layers.net[1] > 0 && layers.net[2] > 0);
                compare(&h, &mut rng);
            }
        }
    }
}
