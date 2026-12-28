use super::*;
use rand::Rng;

fn pending_call(street: usize) -> Hand {
    let mut rng = StdRng::seed_from_u64(521);
    let mut h = checked_to(vec![44, 51, 90, 120, 27], street, &mut rng);
    h.act(1, "check", 0).unwrap();
    h.act(2, "all_in", 0).unwrap();
    h.act(3, "fold", 0).unwrap();
    h.act(4, "call", 0).unwrap();
    h.act(0, "call", 0).unwrap();
    assert_eq!(h.actor(), Some(1));
    h
}

#[test]
fn closing_call_streams_match_independent_deals_and_real_settlement() {
    for street in 3..=5 {
        let hand = pending_call(street);
        let mut known = hand.board.clone();
        known.extend(hand.holes[1]);
        let blocked = known.iter().fold(0u64, |v, c| v | (1 << c));
        let available: Vec<_> = (0..52).filter(|c| !known.contains(c)).collect();
        // A non-uniform proposal. The bettor can hold cards that the
        // original deal assigned to any other seat or left undealt.
        let choose = |rng: &mut StdRng| {
            let i = rng.gen_range(0..available.len() / 2);
            [available[i], available[available.len() - 1 - i]]
        };
        let group = |rng: &mut StdRng| {
            let mut pairs = [[255; 2]; 9];
            let bettor = choose(rng);
            let mut rest = available.iter().copied().filter(|c| !bettor.contains(c));
            pairs[2] = bettor;
            for i in [0, 4] {
                pairs[i] = [rest.next().unwrap(), rest.next().unwrap()];
            }
            pairs
        };
        for (custom, joint) in [(false, false), (true, false), (true, true)] {
            let mut rng = StdRng::seed_from_u64(198);
            let mut expected_rng = rng.clone();
            let mut calls = 0;
            let mut observed = Vec::new();
            let observe = |pair, delta| {
                observed.push((pair, delta));
                true
            };
            if joint {
                hand.closing_call_samples_from(
                    1,
                    2,
                    64,
                    &mut rng,
                    |mask, rng| {
                        assert_eq!(mask, blocked);
                        calls += 1;
                        Some(group(rng))
                    },
                    observe,
                )
                .unwrap();
                assert_eq!(calls, 64);
            } else if custom {
                hand.closing_call_samples_with(
                    1,
                    2,
                    64,
                    &mut rng,
                    |mask, rng| {
                        assert_eq!(mask, blocked);
                        calls += 1;
                        Some(choose(rng))
                    },
                    observe,
                )
                .unwrap();
                assert_eq!(calls, 64);
            } else {
                hand.closing_call_samples(1, 2, 64, &mut rng, observe)
                    .unwrap();
            }
            assert_eq!(observed.len(), 64);
            for (pair, delta) in observed {
                // Reconstruct each draw independently. In the original
                // uniform stream seat 0 must still precede bettor 2.
                let mut trial = hand.clone();
                let mut seen = known.clone();
                if joint {
                    let pairs = group(&mut expected_rng);
                    for seat in [0, 2, 4] {
                        trial.holes[seat] = pairs[seat];
                        seen.extend(pairs[seat]);
                    }
                } else if custom {
                    trial.holes[2] = choose(&mut expected_rng);
                    seen.extend(trial.holes[2]);
                }
                let mut draw = || loop {
                    let card = expected_rng.gen_range(0..52u8);
                    if !seen.contains(&card) {
                        seen.push(card);
                        break card;
                    }
                };
                for seat in [0, 2, 4] {
                    if !joint && (!custom || seat != 2) {
                        trial.holes[seat] = [draw(), draw()];
                    }
                }
                assert_eq!(pair, trial.holes[2]);
                let runout: Vec<_> = (street..5).map(|_| draw()).collect();
                // Fill the marginalized folded seat and burns without
                // changing the reference random stream.
                let mut free = (0..52).filter(|c| !seen.contains(c));
                trial.holes[3] = [free.next().unwrap(), free.next().unwrap()];
                trial.deck = runout
                    .into_iter()
                    .flat_map(|c| [free.next().unwrap(), c])
                    .collect();
                trial.deck.reverse();
                let before = trial.seats[1].stack;
                trial.act(1, "call", 0).unwrap();
                assert_eq!(trial.actor(), None);
                assert_eq!(trial.rake, 7);
                assert_eq!(trial.seats[2].stack - trial.payouts[2], 39);
                assert_eq!(delta, trial.seats[1].stack as i64 - before as i64);
            }
            assert_eq!(expected_rng.next_u64(), rng.next_u64());
        }
    }
}

#[test]
fn closing_call_custom_prefix_ignores_private_cards_and_stops_immediately() {
    let h = pending_call(3);
    let other = h.sample_for(1, &mut StdRng::seed_from_u64(783)).unwrap();
    assert_ne!(h.holes[2], other.holes[2]);
    assert_ne!(h.deck, other.deck);
    // Even a pair colliding with another player's actual cards is legal.
    let fixed = h.holes[0];
    let run = |hand: &Hand, stop: usize| {
        let mut seen = vec![];
        let mut calls = 0;
        let mut rng = StdRng::seed_from_u64(891);
        hand.closing_call_samples_with(
            1,
            2,
            64,
            &mut rng,
            |_, _| {
                calls += 1;
                Some(fixed)
            },
            |cards, gain| {
                assert_eq!(cards, fixed);
                seen.push(gain);
                seen.len() < stop
            },
        )
        .unwrap();
        assert_eq!(calls, stop);
        seen
    };
    let all = run(&h, 64);
    assert_eq!(run(&other, 64), all);
    assert_eq!(run(&other, 7), all[..7]);

    let mut pairs = [[0; 2]; 9];
    for i in [0, 2, 4] {
        pairs[i] = other.holes[i];
    }
    let joint = |hand: &Hand| {
        let mut stream = StdRng::seed_from_u64(32);
        let mut calls = 0;
        let mut gains = vec![];
        hand.closing_call_samples_from(
            1,
            2,
            64,
            &mut stream,
            |_, _| {
                calls += 1;
                Some(pairs)
            },
            |cards, gain| {
                assert_eq!(cards, pairs[2]);
                gains.push(gain);
                gains.len() < 7
            },
        )
        .unwrap();
        assert_eq!(calls, 7);
        (gains, stream.next_u64())
    };
    assert_eq!(joint(&h), joint(&other));
}

#[test]
fn closing_call_custom_rejects_bad_pairs_and_defers_before_sampling() {
    let h = pending_call(4);
    let mut rng = StdRng::seed_from_u64(92);
    let mut untouched = rng.clone();
    let never = |_: [u8; 2], _: i64| -> bool { panic!("unexpected observation") };
    for pair in [
        None,
        Some([52, 1]),
        Some([0, 255]),
        Some([10, 10]),
        Some([h.holes[1][0], h.holes[0][0]]),
        Some([h.holes[0][0], h.board[3]]),
    ] {
        let mut calls = 0;
        assert!(h
            .closing_call_samples_with(
                1,
                2,
                64,
                &mut rng,
                |_, _| {
                    calls += 1;
                    pair
                },
                never
            )
            .is_err());
        assert_eq!(calls, 1);
    }
    let forbidden = |_: u64, _: &mut StdRng| -> Option<[u8; 2]> { panic!("unexpected sampler") };
    for (caller, bettor, n) in [
        (0, 2, 1),
        (1, 1, 1),
        (1, 3, 1),
        (1, 5, 1),
        (1, 2, 0),
        (1, 2, 65),
    ] {
        assert!(h
            .closing_call_samples_with(caller, bettor, n, &mut rng, forbidden, never)
            .is_err());
    }
    let mut setup = StdRng::seed_from_u64(71);
    let mut open = checked_to(vec![70; 3], 3, &mut setup);
    open.act(1, "raise_to", 19).unwrap();
    // Seat 0 is waiting, then the turn can still bring another bet.
    open.closing_call_samples_with(2, 1, 1, &mut rng, forbidden, never)
        .unwrap();
    open.act(2, "fold", 0).unwrap();
    open.closing_call_samples_with(0, 1, 1, &mut rng, forbidden, never)
        .unwrap();
    assert_eq!(rng.next_u64(), untouched.next_u64());
}

#[test]
fn closing_call_joint_validates_each_live_seat_including_prior_all_ins() {
    let h = pending_call(5);
    let mut rng = StdRng::seed_from_u64(71);
    let mut untouched = rng.clone();
    let mut valid = [[255; 2]; 9];
    for i in [0, 2, 4] {
        valid[i] = h.holes[i];
    }
    let never = |_: [u8; 2], _: i64| -> bool { panic!("unexpected observation") };
    assert!(h
        .closing_call_samples_from(1, 2, 3, &mut rng, |_, _| None, never)
        .is_err());
    for bad in [
        [0, 0],
        [1, 52],
        [255, 0],
        valid[0],
        valid[2],
        h.holes[1],
        [h.board[2], h.board[0]],
    ] {
        let mut proposed = valid;
        proposed[4] = bad;
        assert!(h
            .closing_call_samples_from(1, 2, 3, &mut rng, |_, _| Some(proposed), never)
            .is_err());
    }
    // One valid assignment followed by failure. Never keep sampling
    // through a conflict or spend any random numbers completing a river.
    let mut attempts = 0;
    let mut observations = 0;
    let result = h.closing_call_samples_from(
        1,
        2,
        4,
        &mut rng,
        |_, _| {
            attempts += 1;
            (attempts == 1).then_some(valid)
        },
        |cards, _| {
            assert_eq!(cards, valid[2]);
            observations += 1;
            true
        },
    );
    assert!(result.is_err());
    assert_eq!((attempts, observations), (2, 1));
    assert_eq!(rng.next_u64(), untouched.next_u64());
}
