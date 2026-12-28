use super::*;
use crate::search::{raise, JAM};
use arena_core::Stakes;
use rand::seq::SliceRandom;

fn compare(hand: &Hand, rng: &mut StdRng) {
    let actor = hand.actor().unwrap();
    let d = hand.decision(actor).unwrap();
    let slot = (d.board.len() - 3) * 9 + actor;
    let n = hand.stacks().len();
    let weights: Vec<[f64; 169]> = (0..n)
        .map(|seat| std::array::from_fn(|k| (1 + (seat * 3 + k * 5) % 17) as f64))
        .collect();
    let field = PreflopField::new(&weights).unwrap();
    let beliefs = Beliefs {
        field: &field,
        mask: u16::MAX,
    };
    let target = raise(d, d.bet + d.call + ((d.pot + d.call) * 2 / 3).max(d.bb));
    let mut pool = (0..52).filter(|c| !d.board.contains(c)).collect::<Vec<_>>();
    for layered in [false, true] {
        for action in [target, Action("raise_to", target.1 + 1)] {
            let visit = rng.gen();
            let mut w = Wager::new(hand, actor, d, action, visit);
            w.layered = layered;
            let cached = w.wager_weights(slot).unwrap();
            let observed = w.history_weights(d.board, beliefs);
            let t = cached.threshold;
            for noise in [-0.045, 0., 0.045] {
                let draw = Draw {
                    value: true,
                    bluff: false,
                    noise,
                    layered,
                };
                assert_eq!(draw.levels(d, &w.layers).1.to_bits(), t.to_bits());
            }
            for _ in 0..8 {
                let (cards, _) = pool.partial_shuffle(rng, 2);
                let hole = [cards[0], cards[1]];
                let assumed = Decision { hole, ..d };
                let seed = rng.gen();
                let draw = Draw {
                    layered,
                    ..Draw::new(seed, slot, visit)
                };
                let (pay, threshold) = draw.levels(assumed, &w.layers);
                assert_eq!(threshold.to_bits(), t.to_bits());
                for equity in [
                    0.,
                    pay,
                    f64::from_bits(t.to_bits() - 1),
                    t,
                    f64::from_bits(t.to_bits() + 1),
                    1.,
                ] {
                    assert_eq!(cached.at(equity), w.weight(assumed, slot, seed, equity));
                }
                // The reference retains the original per-hypothesis coin
                // draws and evaluates all 12 probes without any cutoff.
                let full = beliefs
                    .equity(assumed, &w.layers, &w.order, seed, slot, None)
                    .unwrap();
                let expected = w.weight(assumed, slot, seed, full);
                assert_eq!(observed(hole, seed).unwrap(), expected);
                if target != action {
                    assert_eq!(expected, 0);
                }
            }
            let other_street = w.history_weights(&d.board[..d.board.len() - 1], beliefs);
            assert_eq!(other_street(d.hole, 4).unwrap(), 0);
            let disabled = w.history_weights(d.board, Beliefs { mask: 0, ..beliefs });
            assert_eq!(disabled(d.hole, 5).unwrap(), w.evidence(d.board, d.hole, 5));
        }
    }
    let passive = Wager::new(hand, actor, d, CALL, 0);
    assert!(passive.wager_weights(slot).is_none());
}

#[test]
fn each_candidate_weight_matches_complete_policy_probes() {
    let mut rng = StdRng::seed_from_u64(487_250);
    for n in [2usize, 3, 9] {
        for stacks in [vec![13; n], vec![1_210; n]] {
            let mut hand = Hand::with_rng(stacks, n.saturating_sub(3), 5, 10, &mut rng).unwrap();
            for street in 3..=5 {
                loop {
                    let i = hand.actor().unwrap();
                    let d = hand.decision(i).unwrap();
                    if d.board.len() == street {
                        break;
                    }
                    hand.act(i, if d.call > 0 { "call" } else { "check" }, 0)
                        .unwrap();
                }
                compare(&hand, &mut rng);
                let i = hand.actor().unwrap();
                if hand.chips_at(i).unwrap() > 300 {
                    let mut facing = hand.clone();
                    let amount = if street == 4 { 299 } else { 18 };
                    facing.act(i, "raise_to", amount).unwrap();
                    compare(&facing, &mut rng);
                }
            }
        }
    }
    // Two short stacks close before the flop. A third player can still
    // bet into a raked side pot. The other deep stack can then reraise.
    let stakes = Stakes {
        sb: 1,
        bb: 2,
        ante: 1,
        rake_bps: 500,
        rake_cap: 8,
    };
    let mut h = Hand::with_stakes_rng(vec![11, 31, 501, 501], 1, stakes, &mut rng).unwrap();
    for (i, name, to) in [
        (0, "all_in", 0),
        (1, "all_in", 0),
        (2, "raise_to", 80),
        (3, "call", 0),
    ] {
        h.act(i, name, to).unwrap();
    }
    compare(&h, &mut rng);
    h.act(2, "raise_to", 90).unwrap();
    compare(&h, &mut rng);
}

#[test]
fn zero_likelihood_still_checks_for_an_impossible_proposal() {
    let mut h = Hand::with_rng(vec![100; 2], 0, 5, 10, &mut StdRng::seed_from_u64(31)).unwrap();
    h.act(0, "call", 0).unwrap();
    h.act(1, "check", 0).unwrap();
    let d = h.decision(1).unwrap();
    // Exactly three aces are visible, so the only positive class is blocked.
    let mut aa = [0.; 169];
    aa[0] = 1.;
    let field = PreflopField::new(&[aa, [1.; 169]]).unwrap();
    let beliefs = Beliefs {
        field: &field,
        mask: 3,
    };
    let w = Wager::new(&h, 1, d, JAM, 0);
    let weights = w.wager_weights(1).unwrap();
    assert_eq!((weights.below, weights.reached), (0, 0));
    let price = w.history_weights(&[48, 49, 50], beliefs);
    assert!(price([2, 3], 82).is_err());
}
