use super::*;
use crate::Stakes;
use rand::{rngs::StdRng, RngCore, SeedableRng};

mod sampling;

fn table(stacks: Vec<u64>, button: usize, rng: &mut StdRng) -> Hand {
    let stakes = Stakes {
        sb: 2,
        bb: 5,
        ante: 1,
        rake_bps: 475,
        rake_cap: 7,
    };
    Hand::with_stakes_rng(stacks, button, stakes, rng).unwrap()
}

fn decision(stacks: Vec<u64>, button: usize, rng: &mut StdRng) -> Hand {
    let live = table(stacks, button, rng);
    live.sample_for(live.actor().unwrap(), rng).unwrap()
}

fn checked_to_river(stacks: Vec<u64>, rng: &mut StdRng) -> Hand {
    checked_to(stacks, 5, rng)
}

fn checked_to(stacks: Vec<u64>, street: usize, rng: &mut StdRng) -> Hand {
    // Reference calls must exercise live events and hand_rank, independently
    // of the prepared pots used by both the sampler and simulated hands.
    let mut h = table(stacks, 0, rng);
    while let Some(i) = h.actor() {
        let d = h.decision(i).unwrap();
        if d.board.len() == street {
            break;
        }
        h.act(i, if d.call == 0 { "check" } else { "call" }, 0)
            .unwrap();
    }
    h
}

#[test]
fn short_blind_call_closes_exactly_when_live_action_would_end() {
    let mut rng = StdRng::seed_from_u64(19);
    for size in 40..=64 {
        let stakes = Stakes {
            sb: 10,
            bb: 20,
            ante: 36,
            rake_bps: 0,
            rake_cap: 0,
        };
        let mut h = Hand::with_stakes_rng(vec![size, 120, 40], 0, stakes, &mut rng).unwrap();
        assert_eq!(h.actor(), Some(0));
        let closes = h.call_ends_betting(0);
        h.act(0, "call", 0).unwrap();
        assert_eq!(closes, h.actor().is_none(), "BTN stack {size}");
        assert_eq!(closes, size <= 46);
    }
}

#[test]
fn locked_calls_match_live_runouts_with_side_pots_and_refunds() {
    use rand::Rng;
    let mut rng = StdRng::seed_from_u64(94);
    for street in [3, 4] {
        for stacks in [
            vec![23, 92],
            vec![155, 92],
            vec![70, 92, 31],
            vec![120, 92, 120],
        ] {
            let mut h = checked_to(stacks, street, &mut rng);
            h.act(1, "all_in", 0).unwrap();
            if h.seats.len() == 3 {
                h.closing_call_samples(2, 1, 4, &mut rng, |_, _| panic!("pending caller"))
                    .unwrap();
                h.act(2, "call", 0).unwrap();
                if h.seats[2].active() {
                    h.closing_call_samples(0, 1, 4, &mut rng, |_, _| panic!("future betting"))
                        .unwrap();
                    continue;
                }
            }
            let mut sampled = StdRng::seed_from_u64(542);
            let mut deals = sampled.clone();
            let mut count = 0;
            let stack = h.seats[0].stack;
            h.closing_call_samples(0, 1, 64, &mut sampled, |hole, delta| {
                // Reconstruct the entire proposed deal. The engine below
                // burns and deals streets, refunds, builds and pays pots.
                let mut seen = h.board.clone();
                seen.extend(h.holes[0]);
                let mut take = || loop {
                    let card = deals.gen_range(0..52u8);
                    if !seen.contains(&card) {
                        seen.push(card);
                        break card;
                    }
                };
                let mut live = h.clone();
                for pair in &mut live.holes[1..] {
                    *pair = [take(), take()];
                }
                assert_eq!(live.holes[1], hole);
                let runout: Vec<_> = (street..5).map(|_| take()).collect();
                // Burn cards are integrated out by the sampler. Choose
                // unused cards without consuming a draw from the next deal.
                let burns: Vec<_> = (0..52)
                    .filter(|c| !seen.contains(c))
                    .take(5 - street)
                    .collect();
                live.deck = burns
                    .into_iter()
                    .zip(runout)
                    .flat_map(|(b, r)| [b, r])
                    .rev()
                    .collect();
                live.act(0, "call", 0).unwrap();
                assert_eq!(live.actor(), None);
                assert_eq!(live.seats[0].stack as i64 - stack as i64, delta);
                count += 1;
                true
            })
            .unwrap();
            assert_eq!(count, 64);
            let other = h.sample_for(0, &mut rng).unwrap();
            let observe = |h: &Hand| {
                let mut samples = vec![];
                h.closing_call_samples(0, 1, 32, &mut StdRng::seed_from_u64(7), |pair, gain| {
                    samples.push((pair, gain));
                    true
                })
                .unwrap();
                samples
            };
            assert_eq!(observe(&h), observe(&other));
        }
    }
}

#[test]
fn ordinary_heads_up_call_is_not_a_terminal_price() {
    let mut rng = StdRng::seed_from_u64(902);
    for street in [3, 4] {
        let mut h = checked_to(vec![100, 100], street, &mut rng);
        h.act(1, "raise_to", 12).unwrap();
        let mut before = rng.clone();
        h.closing_call_samples(0, 1, 32, &mut rng, |_, _| panic!("future street"))
            .unwrap();
        assert_eq!(before.next_u64(), rng.next_u64());
        h.act(0, "call", 0).unwrap();
        assert!(h.actor().is_some());
    }
}

#[test]
fn hypothetical_river_calls_match_real_settlement_and_ignore_private_cards() {
    let mut rng = StdRng::seed_from_u64(568);
    for (stack, to) in [(21, 80), (120, 15)] {
        let mut h = checked_to_river(vec![stack, 110], &mut rng);
        h.act(1, "raise_to", to).unwrap();
        let d = h.decision(0).unwrap();
        let before = h.view(0);
        let mut seen = Vec::new();
        h.river_call_samples(0, 1, 64, &mut StdRng::seed_from_u64(55), |hole, gain| {
            // The engine independently rejects card collisions and handles
            // overbet refunds, fees, ties and odd chips on this exact deal.
            let mut actual = h.sample_public(&[d.hole, hole], &mut rng).unwrap();
            actual.act(0, "call", 0).unwrap();
            assert_eq!(actual.actor(), None);
            assert_eq!(actual.payouts, direct(&actual, &actual.board)[..2]);
            assert_eq!(gain, actual.chips_at(0).unwrap() as i64 - d.stack as i64);
            seen.push((hole, gain));
            true
        })
        .unwrap();
        assert_eq!(seen.len(), 64);
        assert!(seen.iter().any(|row| *row != seen[0]));
        let other = h.sample_for(0, &mut rng).unwrap();
        let mut prefix = Vec::new();
        other
            .river_call_samples(0, 1, 64, &mut StdRng::seed_from_u64(55), |hole, gain| {
                prefix.push((hole, gain));
                prefix.len() < 7
            })
            .unwrap();
        assert_eq!(prefix, seen[..7]);
        assert_eq!(h.view(0), before);
    }
}

#[test]
fn river_call_shares_capped_rake_and_odd_chips_with_short_all_ins() {
    let line = [
        (3, "fold"),
        (0, "call"),
        (1, "call"),
        (1, "check"),
        (0, "check"),
        (1, "check"),
        (0, "check"),
        (1, "all_in"),
    ]
    .map(|(seat, action)| crate::StudyAction {
        seat,
        action: action.into(),
        to: 0,
    });
    let h = Hand::from_study(
        vec![42, 100, 6, 100],
        0,
        Stakes {
            sb: 2,
            bb: 5,
            ante: 1,
            rake_bps: 475,
            rake_cap: 3,
        },
        0,
        [1, 2],
        &[32, 36, 40, 44, 48],
        &line,
    )
    .unwrap();
    // Refund 58. The dead ante makes the main pot 19, the side pot
    // pays 72 - 3. Seat 0 is last for odd chips, so earns 6 + 34 - 36.
    let mut count = 0;
    h.river_call_samples(0, 1, 32, &mut StdRng::seed_from_u64(40), |hole, gain| {
        assert_eq!(gain, 4);
        assert_ne!(hole[0], hole[1]);
        assert!(hole.iter().all(|c| ![1, 2, 32, 36, 40, 44, 48].contains(c)));
        count += 1;
        true
    })
    .unwrap();
    assert_eq!(count, 32);
}

#[test]
fn river_call_defers_for_pending_actions_and_rejects_invalid_queries() {
    let mut rng = StdRng::seed_from_u64(8);
    let mut h = checked_to_river(vec![100; 3], &mut rng);
    let never = |_: [u8; 2], _: i64| -> bool { panic!("unexpected sample") };
    assert!(h.river_call_samples(1, 2, 4, &mut rng, never).is_err());
    h.act(1, "raise_to", 17).unwrap();
    let mut untouched = rng.clone();
    h.river_call_samples(2, 1, 16, &mut rng, never).unwrap();
    assert_eq!(rng.next_u64(), untouched.next_u64());
    for (caller, bettor, limit) in [
        (0, 1, 1),
        (2, 2, 1),
        (2, 0, 1),
        (2, 3, 1),
        (2, 1, 0),
        (2, 1, 65),
    ] {
        assert!(h
            .river_call_samples(caller, bettor, limit, &mut rng, never)
            .is_err());
    }
    h.act(2, "fold", 0).unwrap();
    h.act(0, "call", 0).unwrap();
    assert!(h.river_call_samples(0, 1, 1, &mut rng, never).is_err());
    let pre = decision(vec![100; 2], 0, &mut rng);
    assert!(pre.river_call_samples(0, 1, 1, &mut rng, never).is_err());
}

fn close(mut h: Hand, street: usize, fold: Option<usize>) -> Hand {
    let mut jam = false;
    while let Some(seat) = h.actor() {
        let d = h.decision(seat).unwrap();
        let choice = if d.board.len() == street && !jam && d.all_in && d.stack > d.call {
            jam = true;
            "all_in"
        } else if d.call == 0 {
            "check"
        } else if jam && fold == Some(seat) {
            "fold"
        } else {
            "call"
        };
        h.act(seat, choice, 0).unwrap();
    }
    assert_eq!(h.locked_board, street);
    h
}

fn compare_showdown(live: Hand, street: usize, fold: Option<usize>) -> Hand {
    // Only a test can copy the exact deal into a scratch hand. Settle both
    // through act(), keeping the live per-pot event path as the reference.
    let trial = live.scratch(live.holes.clone(), live.deck.clone());
    let live = close(live, street, fold);
    let trial = close(trial, street, fold);
    assert!(trial.events.is_empty() && trial.log.is_empty());
    assert!(!live.events.is_empty());
    assert_eq!(trial.board, live.board);
    assert_eq!(trial.rake, live.rake);
    assert_eq!(trial.payouts, live.payouts);
    for (i, s) in live.seats.iter().enumerate() {
        let t = &trial.seats[i];
        assert_eq!((t.paid, t.stack, t.folded), (s.paid, s.stack, s.folded));
    }
    trial
}

#[test]
fn simulated_first_showdown_matches_live_across_seats_and_streets() {
    let mut rng = StdRng::seed_from_u64(48);
    for n in 2..=9 {
        for button in 0..n {
            for street in [0, 3, 4, 5] {
                let first = match street {
                    0 if n == 2 => button,
                    0 => (button + 3) % n,
                    _ => (button + 1) % n,
                };
                let mut stacks: Vec<u64> = (0..n).map(|i| 14 + 13 * i as u64).collect();
                stacks[first] = 220;
                let fold = (n >= 4).then_some((first + 1) % n);
                let stakes = Stakes {
                    sb: 2,
                    bb: 5,
                    ante: 1,
                    rake_bps: [0, 475, 10_000][button % 3],
                    rake_cap: if button % 3 == 2 { 10_000 } else { 7 },
                };
                let live = Hand::with_stakes_rng(stacks, button, stakes, &mut rng).unwrap();
                let trial = compare_showdown(live, street, fold);
                assert!(trial.seats[first].stack - trial.payouts[first] >= 100);
            }
        }
    }
}

#[test]
fn simulated_first_showdown_returns_excess_and_splits_each_odd_layer() {
    let stakes = Stakes {
        sb: 2,
        bb: 5,
        ante: 1,
        rake_bps: 475,
        rake_cap: 3,
    };
    // Eight hole cards, three burns and a royal flush on the board.
    let mut live = Hand::deal(vec![42, 100, 6, 100], 0, stakes, |deck| {
        for (i, card) in [0, 1, 2, 3, 4, 5, 6, 7, 8, 32, 36, 40, 9, 44, 10, 48]
            .into_iter()
            .enumerate()
        {
            let pos = deck.iter().position(|&c| c == card).unwrap();
            deck.swap(deck.len() - 1 - i, pos);
        }
    })
    .unwrap();
    live.act(3, "fold", 0).unwrap();
    let trial = compare_showdown(live, 5, None);
    // Dead ante makes the main pot 19. Side pot pays 72 - 3 after
    // capped rake. Both odd chips start at seat 1, who gets 58 back.
    assert_eq!(trial.board, [32, 36, 40, 44, 48]);
    assert_eq!(trial.rake, 3);
    assert_eq!(trial.payouts, [40, 42, 6, 0]);
    assert_eq!(trial.seats[1].stack, 42 + 58);
}

// Direct reference following the original level-by-level settlement.
// Each level rescans the seats, recomputes eligibility and sorts ties
// clockwise. Folded money contributes but never creates its own level.
fn direct(h: &Hand, board: &[u8]) -> [u64; 9] {
    let n = h.seats.len();
    let mut live = Vec::new();
    let mut levels = Vec::new();
    for d in 1..=n {
        let i = (h.button + d) % n;
        if !h.seats[i].folded {
            let rank = hand_rank(&[board, &h.holes[i]].concat()).unwrap();
            live.push((i, h.seats[i].paid, rank));
            levels.push(h.seats[i].paid);
        }
    }
    levels.sort_unstable();
    levels.dedup();
    let mut previous = 0;
    let mut rake = 0;
    let mut result = [0; 9];
    for level in levels {
        let gross: u64 = h
            .seats
            .iter()
            .map(|s| s.paid.min(level) - s.paid.min(previous))
            .sum();
        previous = level;
        let total = gross + rake + result.iter().sum::<u64>();
        let fee = ((u128::from(total) * u128::from(h.stakes.rake_bps) / 10_000) as u64)
            .min(h.stakes.rake_cap);
        let net = gross - (fee - rake);
        rake = fee;
        let eligible = live.iter().filter(|x| x.1 >= level);
        let best = eligible.clone().map(|x| x.2).max().unwrap();
        let winners: Vec<_> = eligible.filter(|x| x.2 == best).collect();
        let count = winners.len() as u64;
        for (index, winner) in winners.iter().enumerate() {
            result[winner.0] += net / count + u64::from((index as u64) < net % count);
        }
    }
    assert_eq!(rake, h.rake);
    result
}

fn reference(h: &Hand, count: usize, rng: &mut StdRng) -> [f64; 9] {
    let n = h.seats.len();
    let mut result = [0.; 9];
    let fixed = &h.board[..h.locked_board];
    let mut deck: Vec<_> = (0..52)
        .filter(|c| !fixed.contains(c) && !h.holes.iter().any(|hole| hole.contains(c)))
        .collect();
    for i in 0..count {
        let mut board = h.board.clone();
        if i > 0 && fixed.len() < 5 {
            let (rest, _) = deck.partial_shuffle(rng, 5 - fixed.len());
            board[fixed.len()..].copy_from_slice(rest);
        }
        let paid = direct(h, &board);
        if i == 0 {
            assert_eq!(&paid[..n], h.payouts);
        }
        for i in 0..n {
            result[i] += paid[i] as f64;
        }
    }
    for (i, s) in h.seats.iter().enumerate() {
        result[i] = (s.stack - h.payouts[i]) as f64 + result[i] / count as f64;
    }
    result
}

#[test]
fn shared_runouts_match_each_independent_seat_and_original_settlement() {
    let mut rng = StdRng::seed_from_u64(12);
    for n in 2..=9 {
        for street in [0, 3, 4, 5] {
            let mut stacks: Vec<_> = (0..n).map(|i| 14 + 13 * i as u64).collect();
            let actor = if n == 2 {
                usize::from(street > 0)
            } else if street == 0 {
                3 % n
            } else {
                1
            };
            stacks[actor] = 220;
            let fold = (n >= 4).then_some((actor + 1) % n);
            let h = close(decision(stacks, 0, &mut rng), street, fold);
            let start = h.view(0);
            if let Some(f) = fold {
                assert!(h.seats[f].folded);
            }
            assert!(h.chips_at(actor).unwrap() >= 100);
            for count in [1, 2, 7, 64] {
                let original = StdRng::seed_from_u64(942);
                let mut expected_rng = original.clone();
                let expected = reference(&h, count, &mut expected_rng);
                let mut all_rng = original.clone();
                let means = h.mean_terminal_stacks(count, &mut all_rng).unwrap();
                assert_eq!(means, expected);
                let next = all_rng.next_u64();
                assert_eq!(next, expected_rng.next_u64());
                for (i, &mean) in means[..n].iter().enumerate() {
                    let mut single = original.clone();
                    assert_eq!(mean, h.mean_terminal_stack(i, count, &mut single).unwrap());
                    if h.seats[i].folded {
                        assert_eq!(mean, h.seats[i].stack as f64);
                        assert_eq!(single.next_u64(), original.clone().next_u64());
                    } else {
                        assert_eq!(single.next_u64(), next);
                    }
                }
            }
            assert_eq!(start, h.view(0));
        }
    }
}

#[test]
fn invalid_and_uncontested_outcomes_do_not_consume_randomness() {
    let mut rng = StdRng::seed_from_u64(81);
    let mut live = Hand::with_rng(vec![40; 2], 0, 1, 2, &mut rng).unwrap();
    let mut trial = live.sample_for(0, &mut rng).unwrap();
    let mut before = rng.clone();
    assert!(trial.mean_terminal_stacks(8, &mut rng).is_err());
    live.act(0, "fold", 0).unwrap();
    trial.act(0, "fold", 0).unwrap();
    assert!(live.mean_terminal_stacks(8, &mut rng).is_err());
    for invalid in [0, 65] {
        assert!(trial.mean_terminal_stacks(invalid, &mut rng).is_err());
    }
    assert_eq!(
        trial.mean_terminal_stacks(64, &mut rng).unwrap(),
        [39., 41., 0., 0., 0., 0., 0., 0., 0.]
    );
    assert_eq!(rng.next_u64(), before.next_u64());
}

#[test]
fn prepared_pots_split_each_odd_layer_after_rake_in_button_order() {
    let mut rng = StdRng::seed_from_u64(11);
    for button in 0..3 {
        let live = Hand::with_stakes_rng(
            vec![120, 20, 12],
            button,
            Stakes {
                sb: 1,
                bb: 2,
                ante: 0,
                rake_bps: 500,
                rake_cap: 20,
            },
            &mut rng,
        )
        .unwrap();
        let mut h = live
            .sample_public(&[[0, 1], [2, 3], [4, 5]], &mut rng)
            .unwrap();
        while let Some(i) = h.actor() {
            let d = h.decision(i).unwrap();
            h.act(
                i,
                if d.all_in && d.stack > d.call {
                    "all_in"
                } else {
                    "call"
                },
                0,
            )
            .unwrap();
        }
        assert_eq!(h.rake, 2);
        let board = [32, 36, 40, 44, 48];
        let paid = boards::Pots::new(&h).payouts(&h.holes, &board);
        assert_eq!(paid, direct(&h, &board));
        if button == 0 {
            // Main 36 - 1 = 35 split among three, then 16 - 1 = 15
            // split between seats 1 and 0. Uncalled 100 stays out.
            assert_eq!(&paid[..3], &[18, 20, 12]);
            assert_eq!(h.seats[0].stack - h.payouts[0], 100);
        }
    }
}

#[test]
#[ignore = "local release timing for simultaneous board integration"]
fn timing() {
    for n in [2, 6, 9] {
        let mut rng = StdRng::seed_from_u64(333);
        let h = close(decision(vec![70; n], 0, &mut rng), 0, None);
        let start = std::time::Instant::now();
        let mut checksum = 0.;
        for _ in 0..20_000 {
            checksum += h.mean_terminal_stacks(8, &mut rng).unwrap()[0];
        }
        eprintln!(
            "{n} seats, 20,000 x 8 boards: {:?}, checksum {checksum}",
            start.elapsed()
        );
    }
}
