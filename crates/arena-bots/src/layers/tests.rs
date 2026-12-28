use super::*;
use crate::{choose_with_rng, estimate, shares};
use arena_core::{hand_rank, Stakes, StudyAction};
use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

pub(crate) const BOARD: [u8; 5] = [46, 27, 4, 17, 2]; // Kh 8s 3c 6d 2h
pub(crate) const HOLE: [u8; 2] = [48, 6]; // Ac 3h

pub(crate) fn river(board: [u8; 5], hole: [u8; 2], wager: u64) -> Hand {
    // The button is all in on the first street. Both blinds then put in
    // another 20 on the flop and check the turn. The big blind faces a bet.
    let line = [
        (0, "call", 0),
        (1, "call", 0),
        (2, "check", 0),
        (1, "raise_to", 20),
        (2, "call", 0),
        (1, "check", 0),
        (2, "check", 0),
        (1, "raise_to", wager),
    ]
    .map(|(seat, action, to)| StudyAction {
        seat,
        action: action.into(),
        to,
    });
    Hand::from_study(
        vec![20, 200, 200],
        0,
        Stakes {
            sb: 10,
            bb: 20,
            ..Default::default()
        },
        2,
        hole,
        &board,
        &line,
    )
    .unwrap()
}

#[test]
fn every_prefix_matches_independent_rank_comparisons_and_single_field_rng() {
    for (board, hole) in [
        (BOARD, HOLE),
        ([32, 36, 40, 44, 48], [0, 1]),
        ([0, 1, 2, 3, 49], [4, 5]),
    ] {
        for len in 3..=5 {
            let visible = &board[..len];
            for opponents in 1..=8 {
                let mut rng = StdRng::seed_from_u64(100 + opponents as u64);
                let mut plain = rng.clone();
                let mut full = rng.clone();
                let fields = shares::<true>(hole, visible, opponents, 64, &mut rng).unwrap();
                let old = estimate(hole, visible, opponents, 64, &mut plain).unwrap();
                assert_eq!(rng, plain);
                assert_eq!(fields[opponents].to_bits(), old.to_bits());
                let mut deck: Vec<u8> = (0..52)
                    .filter(|c| !hole.contains(c) && !visible.contains(c))
                    .collect();
                let mut expected = [0.; 9];
                for _ in 0..64 {
                    let (sample, _) = deck.partial_shuffle(&mut full, 5 - len + 2 * opponents);
                    let (runout, pairs) = sample.split_at(5 - len);
                    let rank =
                        |cards: &[u8]| hand_rank(&[visible, runout, cards].concat()).unwrap();
                    let hero = rank(&hole);
                    let mut ranks = vec![hero];
                    for (j, pair) in pairs.chunks_exact(2).enumerate() {
                        ranks.push(rank(pair));
                        if ranks.iter().max() == Some(&hero) {
                            expected[j + 1] +=
                                1. / ranks.iter().filter(|&&r| r == hero).count() as f64;
                        }
                    }
                }
                assert_eq!(full, rng);
                assert_eq!(expected.map(|x| x / 64.), fields);
            }
        }
    }
}

#[test]
fn public_bot_prices_the_side_pot_without_reading_an_opponents_cards() {
    let hand = river(BOARD, HOLE, 160);
    let mut view = hand.policy_view(2);
    let price = Price::hand(&hand, 2, hand.decision(2).unwrap(), true);
    assert_eq!(price, Price::view(&view, 2, 2));
    assert_eq!(price.split.unwrap().net, [0, 360, 60, 0, 0, 0, 0, 0, 0]);
    assert_eq!(price.fair(2), 200. / 420.);
    let mut legacy = view.clone();
    legacy["rake_bps"] = Value::Null;
    assert_eq!(Price::view(&legacy, 2, 2).split, None);
    let calls = |v: &Value| {
        (0..128)
            .filter(|&seed| {
                choose_with_rng(v, "steady", 20, &mut StdRng::seed_from_u64(seed)).0 == "call"
            })
            .count()
    };
    assert!(calls(&view) > calls(&legacy) + 50);
    let original = view.clone();
    view["seats"][1]["cards"] = serde_json::json!(["As", "Ah"]);
    for kind in ["steady", "tight", "loose", "book", "hybrid"] {
        for seed in 0..8 {
            let choose = |v| choose_with_rng(v, kind, 20, &mut StdRng::seed_from_u64(seed));
            assert_eq!(choose(&view), choose(&original));
        }
    }
}
