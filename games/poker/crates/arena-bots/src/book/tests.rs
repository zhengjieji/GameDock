use super::*;
use arena_core::{Hand, Stakes};
use rand::{rngs::StdRng, SeedableRng};

fn compare_response_chart(live: &Hand, sampled: &Hand, raises: usize, contexts: &mut [bool; 10]) {
    let book = embedded().unwrap();
    let i = live.actor().unwrap();
    let view = live.policy_view(i);
    let chart = book.lookup(&view, true).unwrap();
    let decoded = book.response_chart(sampled, raises).unwrap();
    assert!(decoded.prior(CLASSES).is_none());
    let actual = Spot::from_view(&view).unwrap();
    contexts[actual.context] = true;
    let snapshot = sampled
        .with_public_preflop(|d| (d.seat, d.pot, d.call, d.full_raise, d.can_jam))
        .unwrap();
    assert_eq!(
        snapshot,
        (
            i,
            actual.pot,
            actual.call,
            live.decision(i).unwrap().full_raise,
            actual.can_jam
        )
    );
    for (k, row) in chart["table"].as_array().unwrap().iter().enumerate() {
        assert_eq!(row["class"], label(k));
        let mut grouped = [0.; 4];
        for item in row["actions"].as_array().unwrap() {
            let index = match item["action"].as_str().unwrap() {
                "fold" => 0,
                "check" | "call" => 1,
                "raise_to" => 2,
                "all_in" => 3,
                _ => unreachable!(),
            };
            grouped[index] += item["frequency"].as_f64().unwrap();
        }
        assert_eq!(grouped.iter().sum::<f64>(), 1.);
        assert_eq!(decoded.prior(k), Some(grouped));
        assert_eq!(book.response_prior(live, raises, k), Some(grouped));
        assert_eq!(book.response_prior(sampled, raises, k), Some(grouped));
        if actual.call == 0 {
            assert_eq!(grouped[0], 0.);
        }
        if actual.min >= actual.max {
            assert_eq!(grouped[2], 0.);
        }
        if !actual.can_jam {
            assert_eq!(grouped[3], 0.);
        }
    }
    assert!(book.response_prior(live, raises, CLASSES).is_none());
}

#[test]
fn public_response_prior_matches_every_chart_context_without_using_the_deal() {
    let mut rng = StdRng::seed_from_u64(964);
    let mut contexts = [false; 10];
    let mut check = |stacks: Vec<u64>, stakes: Stakes, moves: &[(&str, u64)]| {
        let n = stacks.len();
        let mut live =
            Hand::with_stakes_rng(stacks, n.saturating_sub(3), stakes, &mut rng).unwrap();
        let holes: Vec<_> = (0..n as u8).map(|i| [2 * i, 2 * i + 1]).collect();
        let mut scratch = live.sample_public(&holes, &mut rng).unwrap();
        let mut raises = 0;
        for &(action, to) in moves {
            compare_response_chart(&live, &scratch, raises, &mut contexts);
            let i = live.actor().unwrap();
            let d = live.decision(i).unwrap();
            if action == "raise_to" || action == "all_in" && d.stack > d.call {
                raises += 1;
            }
            live.act(i, action, to).unwrap();
            scratch.act(i, action, to).unwrap();
        }
        let book = embedded().unwrap();
        assert!(book.response_prior(&live, raises, 0).is_none());
        assert!(book.response_prior(&scratch, raises, 0).is_none());
    };
    for n in 2..=9 {
        let mut moves = vec![("call", 0); n - 1];
        moves.push(("check", 0));
        check(
            vec![203; n],
            Stakes {
                sb: 3,
                bb: 7,
                ante: 1,
                ..Default::default()
            },
            &moves,
        );
    }
    let stakes = Stakes {
        sb: 1,
        bb: 2,
        ..Default::default()
    };
    check(
        vec![120; 6],
        stakes,
        &[
            ("raise_to", 5),
            ("call", 0),
            ("raise_to", 9),
            ("raise_to", 13),
            ("all_in", 0),
            ("call", 0),
            ("fold", 0),
            ("fold", 0),
            ("fold", 0),
            ("fold", 0),
        ],
    );
    // Seat 1's short jam does not reopen betting to the original raiser.
    check(
        vec![100, 8, 100, 100],
        stakes,
        &[
            ("raise_to", 7),
            ("all_in", 0),
            ("call", 0),
            ("fold", 0),
            ("call", 0),
        ],
    );
    check(vec![4, 20], stakes, &[("all_in", 0), ("call", 0)]);
    assert_eq!(contexts, [true; 10]);
}

#[test]
fn model_load_integrity_and_version_cache() {
    let a = embedded().unwrap();
    assert!(std::ptr::eq(a, embedded().unwrap()));
    assert_eq!(a.metadata()["coverage"]["rows"], 8_923_200);
    assert_eq!(a.metadata()["bytes"], BYTES.len());
    assert!(a.unique_blocks < BLOCKS);
    assert!(Book::load(&BYTES[..25]).is_err());
    let mut damaged = BYTES.to_vec();
    damaged[7] ^= 1;
    assert!(Book::load(&damaged).is_err());
    damaged[7] ^= 1;
    damaged[HEADER + CLASSES] = 255;
    assert!(Book::load(&damaged).is_err());
    // Even a repaired checksum must not admit an invalid probability vector.
    let sum = checksum(&damaged[HEADER..]);
    damaged[20..HEADER].copy_from_slice(&sum.to_le_bytes());
    assert!(Book::load(&damaged).is_err());
}

#[test]
fn all_suit_permutations_and_grid_indices() {
    let mut hands = [0; CLASSES];
    for a in 0..52 {
        for b in 0..a {
            assert_eq!(class([a, b]), class([b, a]));
            hands[class([a, b])] += 1;
        }
    }
    for (i, copies) in hands.iter().enumerate() {
        let s = label(i);
        assert_eq!(
            *copies,
            if s.ends_with('s') {
                4
            } else if s.ends_with('o') {
                12
            } else {
                6
            }
        );
    }
    let model = embedded().unwrap();
    let mut blocks = 0;
    for n in 2..=9 {
        for pos in 0..n {
            for d in 0..DEPTHS.len() {
                for r in 0..RATIOS.len() {
                    for a in 0..ANTES.len() {
                        for c in 0..CONTEXTS.len() {
                            assert_eq!(index(n, pos, d, r, a, c), blocks);
                            let sample = model.mix(blocks, blocks % CLASSES);
                            assert_eq!(sample.iter().sum::<u8>(), UNITS);
                            blocks += 1;
                        }
                    }
                }
            }
        }
    }
    assert_eq!(blocks, BLOCKS);
}

#[test]
fn every_projected_action_survives_the_live_engine() {
    let mut dealer = StdRng::seed_from_u64(7);
    let mut policy = StdRng::seed_from_u64(44);
    for n in 2..=9 {
        for button in 0..n {
            let stacks: Vec<u64> = (0..n)
                .map(|i| if i == 0 { 7 } else { 100 + 7 * i as u64 })
                .collect();
            let chips = stacks.iter().sum::<u64>();
            let mut hand = Hand::with_stakes_rng(
                stacks,
                button,
                Stakes {
                    sb: 2,
                    bb: 5,
                    ante: 1,
                    ..Default::default()
                },
                &mut dealer,
            )
            .unwrap();
            let mut moves = 0;
            while let Some(i) = hand.actor() {
                let v = hand.view(i);
                if v["street"] == "preflop" {
                    let report = embedded().unwrap().lookup(&v, false).unwrap();
                    let acts = report["actions"].as_array().unwrap();
                    assert_eq!(
                        acts.iter()
                            .map(|a| a["frequency"].as_f64().unwrap())
                            .sum::<f64>(),
                        1.
                    );
                    for a in acts {
                        let mut copy = hand.sample_for(i, &mut dealer).unwrap();
                        copy.act(i, a["action"].as_str().unwrap(), a["to"].as_u64().unwrap())
                            .unwrap();
                    }
                }
                let (a, t) = choose(&v, &mut policy).unwrap();
                hand.act(i, &a, t).unwrap();
                moves += 1;
                assert!(moves < 200);
            }
            assert_eq!(hand.stacks().iter().sum::<u64>(), chips);
        }
    }
}

#[test]
fn short_raises_in_a_sampled_room_hand() {
    let mut rng = StdRng::seed_from_u64(32);
    let mut hand = Hand::with_rng(vec![100; 6], 3, 1, 2, &mut rng).unwrap();
    for i in 0..3 {
        hand.act(i, "raise_to", 4 + 2 * i as u64).unwrap();
        let sampled = hand.sample_for(i + 1, &mut rng).unwrap();
        let context = |h: &Hand| Spot::from_view(&h.view(i + 1)).unwrap().context;
        assert_eq!(context(&hand), context(&sampled));
        assert_eq!(context(&hand), [3, 6, 7][i]);
    }
}

#[test]
fn search_with_chart_is_actor_only_and_keeps_the_baseline() {
    let mut rng = StdRng::seed_from_u64(32);
    let hand = Hand::with_rng(vec![100; 6], 3, 1, 2, &mut rng).unwrap();
    let actor = hand.actor().unwrap();
    assert_eq!(actor, 0);
    let view = hand.view(actor);
    let mut other = hand.sample_for(actor, &mut rng).unwrap();
    let here = crate::search_with_book(&hand, actor, 9, 2000, 10).unwrap();
    let there = crate::search_with_book(&other, actor, 9, 2000, 10).unwrap();
    assert_eq!(here["actions"], there["actions"]);
    assert_eq!(here["book_version"], embedded().unwrap().version());
    assert!(here["book_action"].is_number());
    assert!(crate::search_with_book(&hand, 1, 9, 2000, 10).is_err());
    assert_eq!(hand.view(actor), view);
    other
        .act(
            actor,
            here["action"].as_str().unwrap(),
            here["to"].as_u64().unwrap(),
        )
        .unwrap();
}
