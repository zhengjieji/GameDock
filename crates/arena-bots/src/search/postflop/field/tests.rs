use super::super::{conditioned::Wager, PostflopRollout, CALL, FOLD};
use super::*;
use crate::book::class;
use arena_core::{Stakes, StudyAction};
use rand::{rngs::StdRng, SeedableRng};

const BOARD: [u8; 5] = [0, 13, 22, 31, 36]; // 2c 5d 7h 9s Jc
const AA: [u8; 2] = [48, 49];
const KK: [u8; 2] = [44, 45];
const QQ: [u8; 2] = [40, 41];
const TT: [u8; 2] = [32, 33];
const EIGHTS: [u8; 2] = [24, 25];

fn only(pair: [u8; 2]) -> [f64; 169] {
    let mut w = [0.; 169];
    w[class(pair)] = 1.;
    w
}

fn action(seat: usize, name: &str, to: u64) -> StudyAction {
    StudyAction {
        seat,
        action: name.to_owned(),
        to,
    }
}

fn bits(cards: &[u8]) -> u64 {
    cards.iter().fold(0, |m, &c| m | (1 << c))
}

#[test]
fn disjoint_product_counts_are_independent_of_the_draw_order() {
    // Only one combination remains of each pair. Seat 2 has AA:KK = 3:1,
    // seat 0 AA:QQ = 5:2. A sequential draw conditioning on earlier
    // hands gives P(seat 2 has AA) = 3/4 instead of (3*2)/(6+5+2).
    let blocked = bits(&[50, 51, 46, 47, 42, 43, 27]);
    let mut right = only(KK);
    right[class(AA)] = 3.;
    let mut left = only(AA);
    left[class(AA)] = 5.;
    left[class(QQ)] = 2.;
    let field = PreflopField::new(&[left, [1.; 169], right]).unwrap();
    let mut rng = StdRng::seed_from_u64(909);
    const N: usize = 26_000;
    for order in [[0, 2], [2, 0]] {
        let mut counts = [0; 3];
        for _ in 0..N {
            let (hands, used) = field.deal(&order, blocked, &mut rng).unwrap();
            let index = match (hands[2], hands[0]) {
                (AA, QQ) => 0,
                (KK, AA) => 1,
                (KK, QQ) => 2,
                _ => panic!("overlap or unknown hand"),
            };
            counts[index] += 1;
            assert_eq!(used, blocked | bits(&hands[2]) | bits(&hands[0]));
        }
        for (count, weight) in counts.into_iter().zip([6., 5., 2.]) {
            let p = weight / 13.;
            let expected = N as f64 * p;
            assert!((count as f64 - expected).abs() < 6. * (expected * (1. - p)).sqrt());
        }
    }
    let aces = Arc::new(HoleProposal::new(&only(AA)).unwrap());
    let impossible = PreflopField::from_shared(vec![aces; 3]).unwrap();
    assert!(impossible.one(2, blocked, &mut rng).is_some());
    assert!(impossible.deal(&[2, 0], blocked, &mut rng).is_none());
    assert!(impossible.one(3, 0, &mut rng).is_none());
}

// The learner on the button holds QQ. Start on the big blind's turn so
// Wager is built from the same pre-bet information as an actual rollout.
fn wager(street: usize, opponent: [u8; 2], seed: u64) -> (Hand, Wager) {
    let mut history = vec![action(0, "call", 0), action(1, "check", 0)];
    for _ in 3..street {
        history.extend([action(1, "check", 0), action(0, "check", 0)]);
    }
    let h = Hand::from_study(
        vec![4, 4],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            ..Default::default()
        },
        1,
        opponent,
        &BOARD[..street],
        &history,
    )
    .unwrap();
    let mut h = h
        .sample_public(&[QQ, opponent], &mut StdRng::seed_from_u64(seed))
        .unwrap();
    let d = h.decision(1).unwrap();
    assert_eq!(d.hole, opponent);
    assert_eq!((d.pot, d.stack), (4, 2));
    let bet = Wager::new(&h, 1, d, Action("all_in", 0), 0);
    h.act(1, "all_in", 0).unwrap();
    (h, bet)
}

fn decision(h: &Hand, bet: &Wager, field: &PreflopField, seed: u64) -> (Action, Option<Action>) {
    let d = h.decision(0).unwrap();
    let slot = (d.board.len() - 3) * 9;
    let beliefs = Beliefs { field, mask: 3 };
    let action = beliefs
        .choose(h, d, seed, slot, Draw::new(seed, slot, 0))
        .unwrap();
    let price = bet
        .price_with_ranges(h, d, 0, seed, field, beliefs.mask)
        .unwrap();
    (action, price)
}

#[test]
fn priors_change_both_the_initial_decision_and_the_closing_price() {
    let (h, bet) = wager(5, AA, 111);
    let strong = PreflopField::new(&[only(QQ), only(AA)]).unwrap();
    let weak = PreflopField::new(&[only(QQ), only(TT)]).unwrap();
    let d = h.decision(0).unwrap();
    assert_eq!(known(d), bits(&QQ) | bits(&BOARD));
    for seed in 0..12 {
        // The actual bettor has aces in BOTH comparisons.
        assert_eq!(decision(&h, &bet, &strong, seed), (FOLD, Some(FOLD)));
        assert_eq!(decision(&h, &bet, &weak, seed), (CALL, Some(CALL)));
        let uniform = PreflopField::new(&[[1.; 169], [7.; 169]]).unwrap();
        let old = bet.price(&h, d, 0, seed).unwrap();
        for (field, mask) in [(&strong, 0), (&weak, 2), (&uniform, 3)] {
            assert_eq!(
                bet.price_with_ranges(&h, d, 0, seed, field, mask).unwrap(),
                old
            );
        }
    }
}

#[test]
fn visible_information_determines_the_action_not_hidden_cards_or_the_future() {
    let mut mixed = only(AA);
    mixed[class(TT)] = 2.;
    let field = PreflopField::new(&[[1.; 169], mixed]).unwrap();
    let runout = |h: &Hand| {
        let mut copy = h.clone();
        copy.act(0, "call", 0).unwrap();
        copy.policy_view(0)["board"].clone()
    };
    for street in 3..=5 {
        let (a, x) = wager(street, AA, 31);
        let (b, y) = wager(street, TT, 71);
        let (c, z) = wager(street, AA, 109);
        assert_eq!(a.policy_view(0), b.policy_view(0));
        assert_eq!(a.policy_view(0), c.policy_view(0));
        if street < 5 {
            assert_ne!(runout(&a), runout(&c));
        }
        for seed in 0..24 {
            let expected = decision(&a, &x, &field, seed);
            assert_eq!(decision(&b, &y, &field, seed), expected);
            assert_eq!(decision(&c, &z, &field, seed), expected);
        }
    }
}

// Replay all original per-probe bounds. Use the independent seven-card
// evaluator, including on the river. A stale hero rank or a changed draw
// sequence must not hide behind an unchanged final action.
fn reference_bounds(
    field: &PreflopField,
    d: Decision<'_>,
    layers: &CallLayers,
    order: &[u8; 8],
    seed: u64,
    slot: usize,
) -> [(f64, f64); PROBES] {
    let mut points = [0u16; 8];
    let opponents = &order[..d.opponents];
    std::array::from_fn(|trial| {
        let mut rng = Stream(word(seed, (1 << 16) + (slot * 12 + trial) as u64));
        let (holes, mut used) = field.deal(opponents, known(d), &mut rng).unwrap();
        let mut cards = [0; 7];
        cards[..d.board.len()].copy_from_slice(d.board);
        for card in &mut cards[d.board.len()..5] {
            loop {
                let c = (rng.next_u64() & 63) as u8;
                if c < 52 && used & (1u64 << c) == 0 {
                    used |= 1u64 << c;
                    *card = c;
                    break;
                }
            }
        }
        cards[5..].copy_from_slice(&d.hole);
        let hero = arena_core::hand_rank(&cards).unwrap();
        let mut tied = 1;
        for (score, &seat) in points.iter_mut().zip(opponents) {
            cards[5..].copy_from_slice(&holes[seat as usize]);
            let other = arena_core::hand_rank(&cards).unwrap();
            if other > hero {
                break;
            }
            tied += u16::from(other == hero);
            *score += 2520 / tied;
        }
        let value =
            |extra: u16| layers.equity(d.opponents, |k| f64::from(points[k - 1] + extra) / 30240.);
        (value(0), value((11 - trial) as u16 * 2520))
    })
}

// Check the exact first stopping probe and lower bound at each threshold,
// not just the action obtained with or without early termination.
fn compare_cuts(hand: &Hand) -> bool {
    let actor = hand.actor().unwrap();
    let d = hand.decision(actor).unwrap();
    let order = hand.opposing_seats(actor);
    let layers = hand.call_layers(actor).unwrap();
    let slot = (d.board.len() - 3) * 9 + actor;
    let weights: Vec<[f64; 169]> = (0..hand.stacks().len())
        .map(|i| std::array::from_fn(|k| (1 + (k * 7 + i * 11) % 19) as f64))
        .collect();
    let field = PreflopField::new(&weights).unwrap();
    let beliefs = Beliefs {
        field: &field,
        mask: u16::MAX,
    };
    let mut saw_shortcut = false;
    for seed in 0..16 {
        let reference = reference_bounds(&field, d, &layers, &order, seed, slot);
        let equity = |cut: Option<Cut>| {
            let (actual, trials) = beliefs.probe(d, &layers, &order, seed, slot, cut).unwrap();
            let first = reference
                .iter()
                .position(|&(low, high)| cut.is_some_and(|c| c.decided(low, high)))
                .unwrap_or(PROBES - 1);
            assert_eq!(trials, first + 1);
            assert_eq!(actual.to_bits(), reference[first].0.to_bits());
            actual
        };
        let full = equity(None);
        for layered in [false, true] {
            let draw = |value, bluff| Draw {
                value,
                bluff,
                layered,
                ..Draw::new(seed, slot, 1)
            };
            for (value, bluff) in [(true, false), (false, true), (true, true), (false, false)] {
                let policy = draw(value, bluff);
                let expected = policy.action(d, &layers, full);
                assert_eq!(
                    beliefs.choose(hand, d, seed, slot, policy).unwrap(),
                    expected
                );
            }
            // Evidence averages the independent value/bluff coins, caring
            // only whether each outcome reproduces the wager and its size.
            let (_, threshold) = draw(true, false).levels(d, &layers);
            let bound = equity(Some(Cut::value(threshold)));
            assert_eq!(bound >= threshold, full >= threshold);
            saw_shortcut |= bound < full;
            for policy in [draw(true, false), draw(false, true)] {
                let wager = |share| {
                    let action = policy.action(d, &layers, share);
                    matches!(action.0, "raise_to" | "all_in").then_some(action)
                };
                assert_eq!(wager(bound), wager(full));
            }
        }
        // Catch an inclusive/exclusive comparison error when the *last*
        // probe meets the upper bound. Calling has a tolerance, betting
        // has none. A single representable step must change each verdict.
        let next = |x: f64| f64::from_bits(x.to_bits() + 1);
        let previous = |x: f64| f64::from_bits(x.to_bits().saturating_sub(1));
        for (threshold, reaches) in [(previous(full), true), (full, true), (next(full), false)] {
            let low = equity(Some(Cut::value(threshold)));
            assert_eq!(low >= threshold, reaches);
        }
        let pay = full + 1e-10;
        for (threshold, reaches) in [(pay, true), (next(pay), false)] {
            let low = equity(Some(Cut {
                pay: Some(threshold),
                value: None,
            }));
            assert_eq!(low + 1e-10 >= threshold, reaches);
        }
    }
    saw_shortcut
}

#[test]
fn value_probe_jump_never_skips_a_decidable_boundary() {
    for t in 1..=TOTAL {
        for done in 0..=PROBES {
            let max = done as u16 * UNIT;
            let left = TOTAL - max;
            for low in [
                0,
                max,
                t.min(max),
                (t - 1).min(max),
                t.saturating_sub(left),
                (t - 1).saturating_sub(left),
            ] {
                let check = next_check(low, done, t);
                assert!((done..=PROBES).contains(&check));
                let decided = |lo, hi| share(lo) >= share(t) || share(hi) < share(t);
                let can_stop = |extra| {
                    let change = (extra as u16) * UNIT;
                    decided(low + change, low + left) || decided(low, low + left - change)
                };
                assert!(can_stop(check - done));
                if check > done {
                    assert!(!can_stop(check - done - 1));
                }
            }
        }
    }
}

#[test]
fn cut_and_full_probes_agree_on_actions_and_wager_likelihoods() {
    let mut rng = StdRng::seed_from_u64(903_712);
    for n in [2usize, 3, 9] {
        let mut hand = Hand::with_rng(vec![400; n], n.saturating_sub(3), 5, 10, &mut rng).unwrap();
        let mut shortcut = false;
        for street in 3..=5 {
            loop {
                let i = hand.actor().unwrap();
                let d = hand.decision(i).unwrap();
                if d.board.len() == street {
                    assert_eq!(d.opponents, n - 1);
                    break;
                }
                hand.act(i, if d.call == 0 { "check" } else { "call" }, 0)
                    .unwrap();
            }
            shortcut |= compare_cuts(&hand);
            let mut faced = hand.clone();
            faced.act(faced.actor().unwrap(), "raise_to", 19).unwrap();
            shortcut |= compare_cuts(&faced);
        }
        assert!(shortcut, "{n} seats must exercise an actual early exit");
    }
}

#[test]
fn deepest_first_layers_exclude_the_folded_big_stack_and_include_dead_money() {
    let mut history = vec![
        action(0, "all_in", 0),
        action(1, "all_in", 0),
        action(2, "fold", 0),
        action(3, "raise_to", 80),
        action(4, "call", 0),
    ];
    for _ in 0..2 {
        history.extend([action(3, "check", 0), action(4, "check", 0)]);
    }
    history.push(action(3, "all_in", 0));
    let hand = Hand::from_study(
        vec![11, 31, 501, 171, 201],
        2,
        Stakes {
            sb: 1,
            bb: 2,
            ante: 1,
            rake_bps: 500,
            rake_cap: 8,
        },
        4,
        QQ,
        &BOARD,
        &history,
    )
    .unwrap();
    let order = hand.opposing_seats(4);
    assert_eq!(order, [3, 1, 0, 255, 255, 255, 255, 255]);
    let layers = hand.call_layers(4).unwrap();
    // Includes seat 2's dead ante. Gross pots 45, 60, 280, with rake
    // increments 2, 3 and 3. Only seat 3 can win the deepest side pot.
    assert_eq!(layers.gross, 385);
    assert_eq!(layers.net, [0, 277, 57, 43, 0, 0, 0, 0, 0]);
    assert!(compare_cuts(&hand));
    for (holes, chips) in [
        ([AA, KK, EIGHTS, TT, QQ], 277),
        ([AA, EIGHTS, KK, TT, QQ], 334),
        ([EIGHTS, TT, KK, AA, QQ], 0),
        ([TT, EIGHTS, AA, [8, 9], QQ], 377),
    ] {
        let mut h = hand
            .sample_public(&holes, &mut StdRng::seed_from_u64(30))
            .unwrap();
        let field = PreflopField::new(&holes.map(only)).unwrap();
        let beliefs = Beliefs {
            field: &field,
            mask: 1 << 4,
        };
        let d = h.decision(4).unwrap();
        assert_eq!(d.opponents, 3);
        let equity = beliefs.equity(d, &layers, &order, 17, 22, None).unwrap();
        assert_eq!(equity, chips as f64 / 385.);
        let left = d.stack - d.call;
        h.act(4, "call", 0).unwrap();
        assert_eq!(h.chips_at(4), Some(left + chips));
    }
}

#[test]
fn closing_price_depends_on_which_opponent_owns_the_side_pot() {
    // A short SB has called all-in preflop. The BB can win the 32-chip
    // side pot, the SB only the 12-chip main pot. Calling now costs 12.
    let h = Hand::from_study(
        vec![20, 4, 20],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            ..Default::default()
        },
        2,
        TT,
        &BOARD,
        &[
            action(0, "raise_to", 8),
            action(1, "call", 0),
            action(2, "call", 0),
            action(2, "check", 0),
            action(0, "check", 0),
            action(2, "check", 0),
            action(0, "check", 0),
        ],
    )
    .unwrap();
    let mut h = h
        .sample_public(&[QQ, AA, TT], &mut StdRng::seed_from_u64(32))
        .unwrap();
    let wager =
        Wager::new(&h, 2, h.decision(2).unwrap(), Action("all_in", 0), 0).with_layer_fairness(7);
    h.act(2, "all_in", 0).unwrap();
    let d = h.decision(0).unwrap();
    assert_eq!(d.call, 12);
    assert_eq!(&h.call_layers(0).unwrap().net[..3], &[0, 32, 12]);
    assert_eq!(&h.opposing_seats(0)[..2], &[2, 1]);
    for (ranges, expected) in [([QQ, AA, TT], CALL), ([QQ, TT, AA], FOLD)] {
        let field = PreflopField::new(&ranges.map(only)).unwrap();
        for seed in 0..8 {
            assert_eq!(
                wager.price_with_ranges(&h, d, 0, seed, &field, 7).unwrap(),
                Some(expected)
            );
        }
    }
}

#[test]
fn disabled_or_uniform_ranges_preserve_the_original_rollout() {
    assert!(PreflopField::new(&[[1.; 169]; 1]).is_err());
    assert!(PreflopField::new(&[[1.; 169]; 10]).is_err());
    assert!(PreflopField::new(&[[1.; 169], [0.; 169]]).is_err());
    let mut rng = StdRng::seed_from_u64(241);
    for n in [2, 3, 9] {
        let uniform: Vec<_> = (1..=n).map(|i| [i as f64; 169]).collect();
        let plain = PreflopField::new(&uniform).unwrap();
        let mixed = PreflopField::new(&vec![only(AA); n]).unwrap();
        let other = PreflopField::new(&[[1.; 169]; 4]).unwrap();
        assert!(plain.uniform());
        assert!(!mixed.uniform());
        for seed in 0..12 {
            let mut root =
                Hand::with_rng(vec![70; n], n.saturating_sub(3), 1, 2, &mut rng).unwrap();
            while let Some(i) = root.actor() {
                let d = root.decision(i).unwrap();
                if !d.board.is_empty() {
                    break;
                }
                root.act(i, if d.call == 0 { "check" } else { "call" }, 0)
                    .unwrap();
            }
            let actor = root.actor().unwrap();
            let before = root.view(actor);
            let model = || {
                PostflopRollout::responsive(seed, u16::MAX)
                    .with_closing(u16::MAX)
                    .with_layer_fairness(u16::MAX)
            };
            assert!(model()
                .finish_with_ranges(&mut root, &other, u16::MAX)
                .is_err());
            assert_eq!(root.view(actor), before);
            let mut expected = root.clone();
            model().finish(&mut expected).unwrap();
            for (field, mask) in [(&plain, u16::MAX), (&mixed, 0)] {
                let mut result = root.clone();
                model()
                    .finish_with_ranges(&mut result, field, mask)
                    .unwrap();
                // Check the complete street and payment timeline, not just
                // the final vector of stacks.
                assert_eq!(result.view(actor), expected.view(actor));
                assert!(result.actor().is_none());
            }
        }
    }
}
