use super::*;
use crate::search::{coordinated, posterior};
use arena_core::hand_rank;
use arena_core::{Stakes, StudyAction};
use rand::{rngs::StdRng, SeedableRng};

fn responsive(seed: u64) -> PostflopRollout {
    PostflopRollout::responsive(seed, u16::MAX)
}

fn root(n: usize, rng: &mut StdRng) -> Hand {
    let h = Hand::with_rng(vec![200; n], n.saturating_sub(3), 2, 5, rng).unwrap();
    h.sample_for(0, rng).unwrap()
}

fn flop(h: &Hand, to: u64, fold_small: bool) -> Hand {
    let mut h = h.clone();
    h.act(0, if to == 0 { "call" } else { "raise_to" }, to)
        .unwrap();
    while let Some(i) = h.actor() {
        let d = h.decision(i).unwrap();
        if !d.board.is_empty() {
            break;
        }
        h.act(
            i,
            if i == 1 && fold_small {
                "fold"
            } else if d.call > 0 {
                "call"
            } else {
                "check"
            },
            0,
        )
        .unwrap();
    }
    h
}

#[test]
#[ignore = "local four-worker release throughput"]
fn timing() {
    for (policy, build) in [
        (
            "uniform",
            PostflopRollout::new as fn(u64) -> PostflopRollout,
        ),
        ("conditioned", PostflopRollout::conditioned),
        ("responsive", responsive),
    ] {
        for (n, count) in [(3, 12_500), (9, 2_000)] {
            let start = std::time::Instant::now();
            let checksum = std::thread::scope(|s| {
                let jobs: Vec<_> = (0..4)
                    .map(|worker| {
                        s.spawn(move || {
                            let mut rng = StdRng::seed_from_u64(worker);
                            let h = root(n, &mut rng);
                            let mut sum = 0;
                            for i in 0..count {
                                let dealt = h.sample_for(0, &mut rng).unwrap();
                                let mut rollout = build(i * 4 + worker);
                                for to in [0, 13, 36] {
                                    let mut hand = flop(&dealt, to, false);
                                    rollout.finish(&mut hand).unwrap();
                                    sum += hand.chips_at(0).unwrap();
                                }
                            }
                            sum
                        })
                    })
                    .collect();
                jobs.into_iter().map(|job| job.join().unwrap()).sum::<u64>()
            });
            eprintln!(
                "{policy}, {n} seats, {} lines in {:?}, checksum={checksum}",
                count * 12,
                start.elapsed()
            );
            assert_ne!(checksum, 0);
        }
    }
}

#[test]
fn finish_is_invariant_to_line_order_and_reusing_the_instance_across_deals() {
    for build in [
        PostflopRollout::new as fn(u64) -> PostflopRollout,
        PostflopRollout::conditioned,
        responsive,
    ] {
        let mut rng = StdRng::seed_from_u64(15);
        let mut reused = build(441);
        for _ in 0..24 {
            let mut h = root(3, &mut rng);
            let before = h.view(0);
            assert!(reused.finish(&mut h).is_err());
            assert_eq!(h.view(0), before);
            let branches = [flop(&h, 0, false), flop(&h, 20, true), flop(&h, 41, false)];
            let expected = branches.clone().map(|mut trial| {
                build(441).finish(&mut trial).unwrap();
                assert!(trial.actor().is_none());
                assert_eq!(trial.stacks().iter().sum::<u64>(), 600);
                trial.view(usize::MAX)
            });
            for i in [1, 2, 0, 2, 1, 0] {
                let mut trial = branches[i].clone();
                reused.finish(&mut trial).unwrap();
                reused.finish(&mut trial).unwrap();
                assert_eq!(trial.view(usize::MAX), expected[i]);
            }
        }
    }
}

#[test]
fn every_opponent_count_is_a_stable_prefix_even_after_card_changes() {
    let mut rng = StdRng::seed_from_u64(12);
    let branch = flop(&root(9, &mut rng), 0, false);
    let snapshot = branch.decision(branch.actor().unwrap()).unwrap();
    let mut probe = Probe::default();
    for board in [
        &[7, 9, 11][..],
        &[7, 9, 14],
        &[6, 7, 12, 13],
        &[33, 41, 49, 50, 51],
    ] {
        for hole in [[0, 1], [4, 5], [42, 46]] {
            for opponents in [1, 4, 2, 8, 1, 7, 3, 6, 5] {
                let d = Decision {
                    hole,
                    board,
                    opponents,
                    ..snapshot
                };
                assert_eq!(probe.equity(24, 2, d), Probe::default().equity(24, 2, d));
            }
        }
    }
}

#[test]
fn future_runout_and_hidden_holdings_do_not_enter_a_flop_decision() {
    let mut rng = StdRng::seed_from_u64(801);
    let h = flop(&root(3, &mut rng), 0, false);
    let actor = h.actor().unwrap();
    let a = h.sample_for(actor, &mut rng).unwrap();
    let b = h.sample_for(actor, &mut rng).unwrap();
    assert_eq!(a.view(actor), b.view(actor));
    assert_ne!(a.view(0), b.view(0));
    let runout = |mut trial: Hand| {
        while let Some(i) = trial.actor() {
            trial.act(i, "check", 0).unwrap();
        }
        trial.view(actor)["board"].clone()
    };
    assert_ne!(runout(a.clone()), runout(b.clone()));
    for seed in 0..64 {
        let mut first = PostflopRollout::conditioned(seed);
        let mut second = PostflopRollout::conditioned(seed);
        let x = first
            .choose(&a, a.decision(actor).unwrap(), actor, actor, 0)
            .unwrap();
        let y = second
            .choose(&b, b.decision(actor).unwrap(), actor, actor, 0)
            .unwrap();
        assert_eq!(x, y);
        assert_eq!(first.cache[actor].shares, second.cache[actor].shares);
    }
}

#[test]
fn river_probes_agree_with_exact_heads_up_equity_and_multiway_tie_shares() {
    let public = river([7, 9, 12, 13, 40], 18);
    let d = public.decision(0).unwrap();
    let mut cards = [0; 7];
    cards[..5].copy_from_slice(d.board);
    cards[5..].copy_from_slice(&d.hole);
    let own = hand_rank(&cards).unwrap();
    let mut points = 0.;
    let mut count = 0;
    for a in 0..52 {
        for b in 0..a {
            if d.hole.contains(&a) || d.hole.contains(&b) {
                continue;
            }
            cards[5..].copy_from_slice(&[a, b]);
            if let Some(other) = hand_rank(&cards) {
                points += match own.cmp(&other) {
                    std::cmp::Ordering::Greater => 1.,
                    std::cmp::Ordering::Equal => 0.5,
                    std::cmp::Ordering::Less => 0.,
                };
                count += 1;
            }
        }
    }
    assert_eq!(count, 990);
    let sampled = (0..4096)
        .map(|seed| Probe::default().equity(seed, 18, d))
        .sum::<f64>()
        / 4096.;
    assert!((sampled - points / count as f64).abs() < 0.012);
    let mut probe = Probe::default();
    for opponents in (1..=8).rev() {
        let tie = Decision {
            opponents,
            board: &[32, 36, 40, 44, 48],
            ..d
        };
        assert_eq!(probe.equity(1, 18, tie), 1. / (opponents + 1) as f64);
    }
}

#[test]
fn policy_thresholds_match_conditioned_continuations_for_identical_draws() {
    let h = Hand::new(vec![200; 3], 0, 2, 5).unwrap();
    let ranges = posterior::Ranges::fit(&h, 0, crate::book::embedded().unwrap(), None)
        .unwrap()
        .unwrap();
    let initial = h.decision(0).unwrap();
    for i in 0..1000 {
        let draw = Draw::new(i, 0, 1);
        let call = [0, 1, 20, 36, 80][i as usize % 5];
        let d = Decision {
            board: &[8, 9, 22],
            call,
            stack: 80,
            pot: 98,
            opponents: (i % 8 + 1) as usize,
            full_raise: if call < 36 {
                Some((call + 5, 80))
            } else {
                None
            },
            ..initial
        };
        let equity = (i % 97) as f64 / 96.;
        let mut layers = h.call_layers(0).unwrap();
        layers.gross = 68 + call;
        let odds = call as f64 / layers.gross as f64;
        let paired = coordinated::Draw {
            noise: draw.noise,
            value: draw.value,
            bluff: draw.bluff,
            equity: Some(equity),
        };
        assert_eq!(
            draw.action(d, &layers, equity),
            ranges.continuation(
                d,
                posterior::Randomness::Paired(paired),
                1,
                &crate::layers::Price {
                    odds: Some(odds),
                    split: None,
                    scale: 1.,
                }
            )
        );
    }
}

fn river(board: [u8; 5], to: u64) -> Hand {
    priced_river(board, to, 0)
}

fn priced_river(board: [u8; 5], to: u64, rake_bps: u64) -> Hand {
    let mut prefix: Vec<_> = [0, 1, 1, 0, 1, 0]
        .into_iter()
        .enumerate()
        .map(|(i, seat)| StudyAction {
            seat,
            action: if i == 0 { "call" } else { "check" }.into(),
            to: 0,
        })
        .collect();
    if to > 0 {
        prefix.push(StudyAction {
            seat: 1,
            action: "raise_to".into(),
            to,
        });
    }
    Hand::from_study(
        vec![20, 120],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            rake_bps,
            rake_cap: 40,
            ..Default::default()
        },
        usize::from(to == 0),
        [0, 1],
        &board,
        &prefix,
    )
    .unwrap()
}

#[test]
fn capped_calls_ignore_excess_and_the_policy_never_bluffs_into_a_locked_board() {
    let mut rng = StdRng::seed_from_u64(123);
    let mut rollout = PostflopRollout::new(15);
    for board in [[7, 9, 12, 13, 40], [32, 36, 40, 44, 48]] {
        let a = river(board, 18)
            .sample_public(&[[0, 1], [2, 3]], &mut rng)
            .unwrap();
        let b = river(board, 80)
            .sample_public(&[[0, 1], [45, 49]], &mut rng)
            .unwrap();
        assert_eq!(a.call_odds(0), Some(18. / 40.));
        assert_eq!(a.call_odds(0), b.call_odds(0));
        for i in 0..64 {
            let x = rollout
                .choose(&a, a.decision(0).unwrap(), 0, 18, i)
                .unwrap();
            let y = rollout
                .choose(&b, b.decision(0).unwrap(), 0, 18, i)
                .unwrap();
            assert_eq!(x, y);
            if board[0] == 32 {
                assert_eq!(x, CALL);
            }
        }
    }
    let h = river([32, 36, 40, 44, 48], 0);
    for i in 0..64 {
        assert_eq!(
            rollout
                .choose(&h, h.decision(1).unwrap(), 1, 19, i)
                .unwrap(),
            CHECK
        );
    }
}

#[test]
fn guaranteed_chop_can_still_cost_more_than_folding_after_rake() {
    let mut rng = StdRng::seed_from_u64(11);
    let mut rollout = PostflopRollout::new(1);
    for (bps, expected, stack) in [(500, CALL, 19), (1500, FOLD, 18)] {
        let mut h = priced_river([32, 36, 40, 44, 48], 80, bps)
            .sample_for(0, &mut rng)
            .unwrap();
        assert_eq!(
            rollout
                .choose(&h, h.decision(0).unwrap(), 0, 18, 0)
                .unwrap(),
            expected
        );
        rollout.finish(&mut h).unwrap();
        assert_eq!(h.chips_at(0), Some(stack));
    }
}

#[test]
fn a_short_all_in_only_contests_the_main_pot_on_a_quads_board() {
    let line = [
        (0, "raise_to", 10),
        (1, "call", 0),
        (2, "call", 0),
        (2, "check", 0),
        (0, "check", 0),
        (2, "check", 0),
        (0, "check", 0),
        (2, "all_in", 0),
    ]
    .map(|(seat, action, to)| StudyAction {
        seat,
        action: action.into(),
        to,
    });
    let hand = Hand::from_study(
        vec![100, 10, 100],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            ..Default::default()
        },
        0,
        [39, 10], // Js 4h
        &[0, 1, 2, 3, 4],
        &line,
    )
    .unwrap();
    let d = hand.decision(0).unwrap();
    // Of the 45 unknown cards, 12 beat our jack and 3 tie it. With
    // two opponents, 164430 ordered deals win outright, 75690 split
    // two ways and 5400 split three ways, out of C(45,2)*C(43,2).
    let side = (435. + 93. / 2.) / 990.;
    let main = (164430. + 75690. / 2. + 5400. / 3.) / (990. * 903.);
    let gain = 180. * side + 30. * main - 90.;
    assert!(gain > 4.39 && gain < 4.40);
    let mut total = 0.;
    let mut calls = 0;
    let mut all_players_calls = 0;
    for seed in 0..4096 {
        let mut rollout = PostflopRollout::new(seed);
        let chosen = rollout.choose(&hand, d, 0, 18, 0).unwrap();
        let mut probe = Probe::default();
        let both = probe.equity(seed, 18, d);
        let one = probe.equity(seed, 18, Decision { opponents: 1, ..d });
        let chips = 30. * both + 180. * one;
        assert_eq!(chosen, if chips + 1e-8 >= 90. { CALL } else { FOLD });
        total += chips - 90.;
        calls += usize::from(chosen == CALL);
        all_players_calls += usize::from(210. * both >= 90.);
    }
    eprintln!(
        "4096 probe sets, layered calls {calls}, single-field calls {all_players_calls}, estimated gain {:.4}, exact {gain:.4}",
        total / 4096.
    );
    assert!((total / 4096. - gain).abs() < 1.6);
    assert!(calls > 1600 && all_players_calls < 300);
}

#[test]
fn tiny_all_in_changes_only_the_main_pot_benchmark_for_actor_and_observer() {
    // The small blind is already all in for 1. Two deeper players have
    // contributed 100 each, and only those two can contest the 198 side pot.
    let line = [(0, "raise_to", 100), (2, "call", 0)].map(|(seat, action, to)| StudyAction {
        seat,
        action: action.into(),
        to,
    });
    let h = Hand::from_study(
        vec![1000, 1, 1000],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            ..Default::default()
        },
        2,
        [39, 10],
        &[0, 5, 18],
        &line,
    )
    .unwrap();
    let d = h.decision(2).unwrap();
    let layers = h.call_layers(2).unwrap();
    assert_eq!(layers.net, [0, 198, 3, 0, 0, 0, 0, 0, 0]);
    assert_eq!(layers.fair_share(2), (198. / 2. + 3. / 3.) / 201.);
    let bet = Action("raise_to", 134);
    let draw = Draw {
        noise: 0.,
        value: true,
        bluff: false,
        layered: false,
    };
    let adjusted = Draw {
        layered: true,
        ..draw
    };
    // Win seven of twelve probes heads-up. Even winning all seven
    // three-way main pots leaves the share below 100/201 + 0.17.
    for main_wins in [0., 7.] {
        let equity = (198. * 7. + 3. * main_wins) / (12. * 201.);
        assert_eq!(draw.action(d, &layers, equity), bet);
        assert_eq!(adjusted.action(d, &layers, equity), CHECK);
    }

    // Replay actual actor probes as the observer's hypothetical hand.
    // Only the original bettor's seat bit may change their likelihood.
    let wager = |mask| conditioned::Wager::new(&h, 2, d, bet, 0).with_layer_fairness(mask);
    let mut changed = 0;
    for seed in 0..256 {
        let choose = |mask| {
            responsive(seed)
                .with_layer_fairness(mask)
                .choose(&h, d, 2, 2, 0)
                .unwrap()
        };
        let weight = |mask| wager(mask).evidence(d.board, d.hole, seed);
        let old = choose(0);
        let new = choose(1 << 2);
        assert_eq!(choose(1 << 0), old);
        assert_eq!(weight(1 << 0), weight(0));
        if new != old {
            changed += 1;
            assert_eq!((old, new), (bet, CHECK));
            // Original value-or-bluff probability vs the bluff coin alone.
            assert_eq!((weight(0), weight(1 << 2)), (6944, 450));
        }
    }
    assert!(changed > 0);
}

#[test]
fn call_threshold_uses_net_layer_weights_but_keeps_the_gross_price() {
    // 20 dead chips and 10 all in. The 40 main and 190 side are charged
    // cumulative rake of 1 and 8 chips. The caller can win 39 + 183.
    let mut h = Hand::with_stakes(
        vec![100, 10, 100, 100],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            rake_bps: 375,
            rake_cap: 50,
            ..Default::default()
        },
    )
    .unwrap();
    h.act(3, "raise_to", 20).unwrap();
    h.act(0, "call", 0).unwrap();
    h.act(1, "call", 0).unwrap();
    h.act(2, "all_in", 0).unwrap();
    h.act(3, "fold", 0).unwrap();
    let d = h.decision(0).unwrap();
    let layers = h.call_layers(0).unwrap();
    assert_eq!(layers.net, [0, 183, 39, 0, 0, 0, 0, 0, 0]);
    let fair = (183. / 2. + 39. / 3.) / 222.;
    assert_eq!(layers.fair_share(d.opponents), fair);
    let old = PostflopRollout::new(0).draw(0, 0, 0);
    let new = PostflopRollout::new(0).with_layer_fairness(1).draw(0, 0, 0);
    assert_eq!(old.levels(d, &layers).0, 80. / 230.);
    assert_eq!(new.levels(d, &layers).0, fair);
    assert_eq!(old.action(d, &layers, 0.41), CALL);
    assert_eq!(new.action(d, &layers, 0.41), FOLD);
}

#[test]
fn single_field_probes_price_net_winnings_against_gross_odds() {
    let mut rng = StdRng::seed_from_u64(10);
    for (n, bps) in [(2, 0), (3, 500), (6, 1000), (9, 0)] {
        let mut h = Hand::with_stakes_rng(
            vec![100; n],
            n - 1,
            Stakes {
                sb: 1,
                bb: 2,
                rake_bps: bps,
                rake_cap: 10,
                ..Default::default()
            },
            &mut rng,
        )
        .unwrap();
        while let Some(i) = h.actor() {
            let d = h.decision(i).unwrap();
            if !d.board.is_empty() {
                break;
            }
            h.act(i, if d.call > 0 { "call" } else { "check" }, 0)
                .unwrap();
        }
        for price in [0, 20, 80] {
            let mut branch = h.clone();
            if price > 0 {
                branch
                    .act(branch.actor().unwrap(), "raise_to", price)
                    .unwrap();
            }
            let i = branch.actor().unwrap();
            let d = branch.decision(i).unwrap();
            let layers = branch.call_layers(i).unwrap();
            assert_eq!(
                branch.call_odds(i),
                Some(d.call as f64 / layers.gross as f64)
            );
            assert_eq!(layers.fair_share(d.opponents), 1. / n as f64);
            let net = layers.gross - (layers.gross * bps / 10000).min(10);
            for seed in 0..64 {
                let share = Probe::default().equity(seed, i, d);
                let expected = if net == layers.gross {
                    share
                } else {
                    share * net as f64 / layers.gross as f64
                };
                let expected_action = Draw::new(seed, i, 0).action(d, &layers, expected);
                let next = PostflopRollout::new(seed)
                    .choose(&branch, d, i, i, 0)
                    .unwrap();
                assert_eq!(expected_action, next);
                assert_eq!(
                    PostflopRollout::new(seed)
                        .with_layer_fairness(u16::MAX)
                        .choose(&branch, d, i, i, 0)
                        .unwrap(),
                    expected_action
                );
            }
        }
    }
}

#[test]
fn locked_board_prices_following_short_call_with_two_odd_layers() {
    let mut line: Vec<_> = [0, 1, 2, 1, 2, 0, 1, 2, 0]
        .into_iter()
        .enumerate()
        .map(|(i, seat)| StudyAction {
            seat,
            action: if i < 2 { "call" } else { "check" }.into(),
            to: 0,
        })
        .collect();
    line.push(StudyAction {
        seat: 1,
        action: "raise_to".into(),
        to: 80,
    });
    let mut rng = StdRng::seed_from_u64(3);
    for (bps, expected, stacks) in [
        (500, CALL, vec![11, 120, 19]),
        (1500, FOLD, vec![11, 120, 18]),
    ] {
        let public = Hand::from_study(
            vec![12, 120, 20],
            0,
            Stakes {
                sb: 1,
                bb: 2,
                ante: 0,
                rake_bps: bps,
                rake_cap: 40,
            },
            2,
            [0, 1],
            &[32, 36, 40, 44, 48],
            &line,
        )
        .unwrap();
        let mut trial = public.sample_for(2, &mut rng).unwrap();
        let mut rollout = PostflopRollout::new(42);
        assert_eq!(
            rollout
                .choose(&trial, trial.decision(2).unwrap(), 2, 20, 0)
                .unwrap(),
            expected
        );
        rollout.finish(&mut trial).unwrap();
        assert_eq!(trial.stacks(), stacks);
    }
}
