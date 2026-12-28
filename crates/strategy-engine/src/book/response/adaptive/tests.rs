use super::*;
use arena_core::{Stakes, StudyAction};

#[test]
fn history_key_does_not_merge_different_prices() {
    for i in 0..LIMIT {
        let key = Line::root(i);
        assert!(key.push(0, Play::Fold).path > Line::root(LIMIT - 1).path);
        assert_ne!(key.push(2, Play::Jam).path, key.push(1, Play::Call).path);
    }
}

#[test]
fn compact_prefixes_are_injective_and_parent_reach_selects_the_right_option() {
    let mut seen = std::collections::HashSet::new();
    let mut paths = vec![Line::root(31)];
    for _ in 0..7 {
        let mut next = Vec::new();
        for line in paths {
            for i in 0..4 {
                let child = line.push(i, Play::Call);
                assert!(seen.insert(child.path));
                next.push(child);
            }
        }
        paths = next;
    }
    let mut policy = Policy::new(2);
    let line = Line::root(1).push(0, Play::Fold).push(1, Play::Call);
    let bits = (128 - line.path.leading_zeros()) as u8;
    for (k, p) in [0.15, 0.20, 0.30, 0.35].into_iter().enumerate() {
        let parent = (line.path, k as u8);
        policy.cells.insert(
            parent,
            Cell {
                n: 4,
                prior: [0.15, 0.20, 0.30, 0.35],
                ..Default::default()
            },
        );
        let key = (line.push(k, Play::Call).push(1, Play::Call).path, k as u8);
        policy.cells.insert(
            key,
            Cell {
                n: 2,
                prior: [0.5, 0.5, 0., 0.],
                parent_bits: bits,
                ..Default::default()
            },
        );
        policy.collect(key, 2.);
        assert_eq!(policy.cells[&key].sum, [p, p, 0., 0.]);
    }
}

#[test]
fn own_reach_includes_the_opening_even_on_a_late_first_observation() {
    let mut policy = Policy::new(2);
    let key = (Line::root(1).push(2, Play::Raise(42)).path, 7);
    policy.cells.insert(
        key,
        Cell {
            prior: [0.1, 0.9, 0., 0.],
            parent_bits: 1,
            n: 2,
            ..Default::default()
        },
    );
    policy.root[7].average[1] = 0.9;
    policy.collect(key, 1.);
    policy.cells.get_mut(&key).unwrap().prior = [0.9, 0.1, 0., 0.];
    policy.root[7].average[1] += 0.1;
    policy.collect(key, 2.);
    let mass = policy.cells[&key].sum;
    // 0.5*(.9*.9+.1*.1)=.41, while independent marginal averages give .25.
    assert!((mass[1] / 2. - 0.41).abs() < 1e-12);
    assert!((mass[0] + mass[1] - 1.).abs() < 1e-12);
}

#[test]
fn limp_reraise_and_direct_open_share_a_four_bet_boundary() {
    let stakes = Stakes {
        sb: 5,
        bb: 10,
        ante: 1,
        ..Default::default()
    };
    for (open, isolate, next, fourth) in [
        (Play::Call, 42, 122, Some(322)),
        (Play::Raise(28), 87, 234, None),
    ] {
        for model in [Rules::V22, Rules::CURRENT] {
            let mut h =
                Hand::with_stakes_rng(vec![1201; 8], 0, stakes, &mut StdRng::seed_from_u64(11))
                    .unwrap();
            let actor = h.actor().unwrap();
            open.apply(&mut h, actor).unwrap();
            let mut line = model.root(1, open);
            for play in std::iter::once(Play::Raise(isolate))
                .chain(std::iter::repeat_n(Play::Fold, 6))
                .chain(std::iter::once(Play::Raise(next)))
            {
                let seat = h.actor().unwrap();
                let (moves, n) = line.menu(h.decision(seat).unwrap());
                let i = moves[..n].iter().position(|&m| m == play).unwrap();
                play.apply(&mut h, seat).unwrap();
                line = line.push(i, play);
            }
            let seat = h.actor().unwrap();
            let d = h.decision(seat).unwrap();
            assert!(d.full_raise.is_some());
            let (moves, n) = line.menu(d);
            let raise = moves[..n].iter().find_map(|m| {
                if let Play::Raise(to) = m {
                    Some(*to)
                } else {
                    None
                }
            });
            assert_eq!(raise, if model.aligned { fourth } else { None });
            if let Some(to) = raise {
                Play::Raise(to).apply(&mut h, seat).unwrap();
                let (responses, n) = line
                    .push(2, Play::Raise(to))
                    .menu(h.decision(actor).unwrap());
                assert_eq!(&responses[..n], &[Play::Fold, Play::Call, Play::Jam]);
            }
        }
    }
}

pub(super) fn three(hole: [u8; 2]) -> Hand {
    Hand::from_study(
        vec![101, 70, 403],
        0,
        Stakes {
            sb: 2,
            bb: 5,
            ante: 1,
            rake_bps: 450,
            rake_cap: 8,
        },
        1,
        hole,
        &[],
        &[StudyAction {
            seat: 0,
            action: "raise_to".into(),
            to: 15,
        }],
    )
    .unwrap()
}

pub(super) fn menu() -> Vec<Value> {
    vec![
        json!({"action":"fold","to":0}),
        json!({"action":"call","to":0}),
        json!({"action":"raise_to","to":29}),
        json!({"action":"all_in","to":0}),
    ]
}

#[test]
fn training_uses_only_public_prefix_but_evaluation_conditions_on_actual_combo() {
    let h1 = three([51, 50]);
    let h2 = three([2, 23]);
    let m = menu();
    let a = Game::new(&h1, 1, &m).unwrap();
    let b = Game::new(&h2, 1, &m).unwrap();
    let p = a.train(913, 1024).unwrap();
    let q = b.train(913, 1024).unwrap();
    let r = a.evaluate(&p, 913, 1024, &m).unwrap();
    let other = b.evaluate(&q, 913, 1024, &m).unwrap();
    assert_eq!(r["table"], other["table"]);
    assert_eq!(r, a.evaluate(&q, 913, 1024, &m).unwrap());
    assert_ne!(r["actions"][3]["ev"], other["actions"][3]["ev"]);
    assert_eq!(r["actions"][0]["ev"], 0.0);
    assert_eq!(r["actions"][0]["se"], 0.0);
    assert_eq!(r["train_samples"], 1024 * LANES);
    assert_eq!(r["actions"][2]["to"], 29);
    assert_eq!(p.cells.len(), q.cells.len());
    assert_eq!(p.cells, q.cells);
    for row in &p.root {
        assert!((row.average.iter().sum::<f64>() - 1.).abs() < 1e-10);
        assert!(row.average.iter().all(|v| *v >= 0.));
    }
    assert_ne!(
        r["table"],
        a.evaluate(&a.train(914, 1024).unwrap(), 913, 128, &m)
            .unwrap()["table"]
    );
}

#[test]
fn losing_moves_retain_negative_regret_between_deals() {
    let mut r = Root::new(2);
    r.accumulate(&[0.5, 0.5], &[100., 0.], 1.);
    r.accumulate(&[1., 0.], &[100., 125.], 1.);
    let before = r.strategy();
    assert!(before[0] > before[1] && before[1] > 0.);
    assert_eq!(r.regret, vec![50., -25.]);
    r.accumulate(&[1., 0.], &[100., 150.], 1.);
    let after = r.strategy();
    assert!(after[0] > after[1] && after[1] > before[1]);
    let mut scaled = Root::new(2);
    scaled.accumulate(&[0.5, 0.5], &[12000., 2000.], 1.);
    scaled.accumulate(&[1., 0.], &[12000., 14500.], 1.);
    scaled.accumulate(&[1., 0.], &[12000., 17000.], 1.);
    assert!((scaled.strategy()[1] - after[1]).abs() < 1e-14);
}

#[test]
fn asymmetric_stakes_and_invalid_menus() {
    let h = three([4, 5]);
    let m = menu();
    assert!(Game::new(&h, 1, &m[0..1]).is_err());
    assert!(Game::new(&h, 1, &vec![m[1].clone(); LIMIT + 1]).is_err());
    assert!(Game::new(&h, 1, &[m[1].clone(), m[1].clone()]).is_err());
    assert!(Game::new(&h, 0, &m).is_err());
    assert!(adaptive_preflop(&h, 1, 0, 1, &m).is_err());
    assert!(adaptive_preflop(&h, 1, 0, 10001, &m).is_err());
    let mut short = h
        .sample_public(&[[0, 1], [4, 5], [7, 8]], &mut StdRng::seed_from_u64(82))
        .unwrap();
    Play::Jam.apply(&mut short, 1).unwrap();
    let d = short.decision(2).unwrap();
    let (moves, n) = Line::root(3).menu(d);
    assert_eq!(moves[0], Play::Fold);
    assert_eq!(moves[1], Play::Call);
    assert_eq!(moves[n - 1], Play::Jam);
    for &m in &moves[..n] {
        m.apply(&mut short.clone(), 2).unwrap();
    }
}

#[test]
fn replay_range_validates_the_entire_request_before_fitting() {
    let hand = three([51, 50]);
    let choices = menu();
    let bad_seed = 1 << 53;
    for (seed, training_seed, samples, per_class) in [
        (bad_seed, 1, 32, 256),
        (1, bad_seed, 32, 256),
        (1, 2, 1, 1024),
        (1, 2, 10_001, 4096),
        (1, 2, 32, 0),
        (1, 2, 32, 512),
        (1, 2, 32, 4097),
    ] {
        assert!(adaptive_preflop_with_range(
            &hand,
            1,
            seed,
            training_seed,
            samples,
            &choices,
            per_class,
        )
        .is_err());
    }
    for invalid in [
        choices[1].clone(),
        json!({"action":"call","to":5}),
        json!({"action":"check","to":0}),
        json!({"action":"raise_to","to":24}), // minimum is 25
        json!({"action":"raise_to","to":69}), // cap is the existing jam
        json!({"action":"raise_to","to":70}),
    ] {
        let mut options = choices.clone();
        options[2] = invalid;
        assert!(adaptive_preflop_with_range(&hand, 1, 9, 7, 16, &options, 256,).is_err());
    }
}

#[test]
fn replay_range_keeps_single_hand_results_and_redeals_every_class() {
    let facing_jam = |hole| {
        Hand::from_study(
            vec![600, 25],
            0,
            Stakes {
                sb: 1,
                bb: 2,
                ..Default::default()
            },
            1,
            hole,
            &[],
            &[StudyAction {
                seat: 0,
                action: "all_in".into(),
                to: 0,
            }],
        )
        .unwrap()
    };
    let aces = [50, 51];
    let seven_deuce = [0, 21];
    let h = facing_jam(aces);
    let m = menu();
    // Use the opposite order to the game's canonical Play ordering.
    let choices = [m[1].clone(), m[0].clone()];
    let without_elapsed = |mut v: Value| {
        v.as_object_mut().unwrap().remove("elapsed_ms");
        v
    };
    let (report, matrix) =
        adaptive_preflop_with_range(&h, 1, 123, 456, 128, &choices, 256).unwrap();
    let ordinary = adaptive_preflop_with_training_seed(&h, 1, 123, 456, 128, &choices).unwrap();
    assert_eq!(without_elapsed(report.clone()), without_elapsed(ordinary));
    assert_eq!(report["actions"][0]["action"], "call");
    assert_eq!(report["actions"][1]["action"], "fold");
    assert_eq!(matrix["samples_per_class"], 256);
    assert_eq!(matrix["seed"], 123);
    assert_eq!(matrix["training_seed"], 456);
    assert_eq!(matrix["train_samples"], report["train_samples"]);
    let rows = matrix["table"].as_array().unwrap();
    assert_eq!(rows.len(), 169);
    for (i, row) in rows.iter().enumerate() {
        let fitted = &report["table"][i];
        assert_eq!(row["class"], fitted["class"]);
        assert_eq!(row["frequencies"], fitted["frequencies"]);
        assert_eq!(row["ev"][1], 0.);
        assert_eq!(row["se"][1], 0.);
        assert_eq!(row["difference_se"][1][0], row["se"][0]);
    }
    assert!(rows[class(aces)]["ev"][0].as_f64().unwrap() > 0.);
    assert!(rows[class(seven_deuce)]["ev"][0].as_f64().unwrap() < 0.);
    let inspect = range_evaluation(&facing_jam(seven_deuce), 1, 123, 456, 256, &choices).unwrap();
    assert_eq!(without_elapsed(matrix), without_elapsed(inspect));
}

#[test]
fn short_bb_and_overbet_exclude_uncalled_amount() {
    let h = Hand::from_study(
        vec![600, 25],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            ..Default::default()
        },
        1,
        [50, 51],
        &[],
        &[StudyAction {
            seat: 0,
            action: "all_in".into(),
            to: 0,
        }],
    )
    .unwrap();
    let m = menu();
    let g = Game::new(&h, 1, &m[..2]).unwrap();
    let p = g.train(212, 512).unwrap();
    let r = g.evaluate(&p, 212, 1000, &m[..2]).unwrap();
    let e = r["actions"][1]["ev"].as_f64().unwrap();
    assert!((0.0..=27.).contains(&e));
    // The independent HU matrix enumerates every legal board and both
    // players' suits. Conditional on this exact public prior, all 575
    // unmatched chips cancel. We need only 23 more to contest 50.
    let equity = crate::hu_jam::response_equity(g.ranges.prior(0)).unwrap();
    let expected = 50. * equity[class([50, 51])] - 23.;
    assert!((e - expected).abs() < 4. * r["actions"][1]["se"].as_f64().unwrap());
    assert_eq!(r["actions"][1]["all_fold_frequency"], 0.0);
    let loo = r["actions"][1]["difference_loo"][0].as_array().unwrap();
    for (value, outcome) in loo.iter().zip([27., -23.]) {
        assert!((1000. * e - 999. * value.as_f64().unwrap() - outcome).abs() < 1e-8);
    }
}

#[test]
fn lazy_reach_integration_matches_an_explicit_time_average() {
    let mut policy = Policy::new(2);
    let a = Line::root(2);
    let b = a.push(1, Play::Call).push(2, Play::Raise(21));
    let first = (a.path, 7);
    let later = (b.path, 7);
    let cell = |parent_bits| Cell {
        prior: [0.5, 0.5, 0., 0.],
        n: 2,
        parent_bits,
        ..Default::default()
    };
    policy.cells.insert(first, cell(0));
    policy.collect(first, 1.);
    policy.cells.get_mut(&first).unwrap().prior = [0., 1., 0., 0.];
    // First observation of a response at t=3. Its initial strategy also
    // covered the first two batches, with own call mass 0.5 + 2.0.
    policy.cells.insert(later, cell(6));
    policy.collect(later, 3.);
    policy.cells.get_mut(&later).unwrap().prior = [1., 0., 0., 0.];
    policy.collect(first, 6.);
    policy.cells.get_mut(&first).unwrap().prior = [1., 0., 0., 0.];
    policy.collect(later, 10.);
    policy.collect(later, 10.);
    assert_eq!(policy.cells[&first].sum, [4.5, 5.5, 0., 0.]);
    assert_eq!(policy.cells[&later].sum, [4.25, 1.25, 0., 0.]);
}

#[test]
fn independent_holdout_keeps_all_169_rows_and_permutation_moves_both_matrix_axes() {
    let h = three([51, 50]);
    let mut menu = menu();
    menu.push(json!({"action":"raise_to","to":36}));
    let g = Game::new(&h, 1, &menu).unwrap();
    let policy = g.train(838, 1024).unwrap();
    let first = g.evaluate(&policy, 123, 512, &menu).unwrap();
    let other = g.evaluate(&policy, 456, 512, &menu).unwrap();
    assert_eq!(first["table"], other["table"]);
    assert_ne!(first["actions"][2]["ev"], other["actions"][2]["ev"]);
    let order = [4usize, 1, 3, 0, 2];
    let permuted = order.map(|i| menu[i].clone());
    let g2 = Game::new(&h, 1, &permuted).unwrap();
    let new = g2.evaluate(&policy, 123, 512, &permuted).unwrap();
    for (i, &k) in order.iter().enumerate() {
        let (a, b) = (&new["actions"][i], &first["actions"][k]);
        for f in [
            "action",
            "to",
            "frequency",
            "ev",
            "se",
            "all_fold_frequency",
            "breakdown",
        ] {
            assert_eq!(a[f], b[f]);
        }
        for (j, &l) in order.iter().enumerate() {
            for f in ["difference_se", "difference_loo", "switch_to"] {
                assert_eq!(a[f][j], b[f][l]);
            }
        }
        for row in 0..CLASSES {
            assert_eq!(
                first["table"][row]["frequencies"][k],
                new["table"][row]["frequencies"][i]
            );
        }
    }
}

#[test]
fn one_lucky_shove_cannot_displace_the_whole_range() {
    let single = |units: f64, hands: f64| {
        Cell {
            n: 4,
            prior: [0.6, 0.3, 0.1, 0.],
            regret: [-units * hands, -0.5 * units * hands, 0., 4. * units * hands],
            spread: (5. * units).powi(2) * hands,
            ..Default::default()
        }
        .strategy()
    };
    let first = single(10., 1.);
    assert!(first[3] > 0. && first[3] < 0.1);
    for (p, q) in first.iter().zip(single(10_000., 1.)) {
        assert!((p - q).abs() < 1e-12);
    }
    assert!(single(10., 100.)[3] > 0.99);
}
#[test]
fn cold_decisions_match_public_chart_and_only_compress_legal_amounts() {
    let h = three([50, 51]);
    let options = menu();
    let game = Game::new(&h, 1, &options).unwrap();
    for (j, &root) in game.options.iter().enumerate() {
        let mut hand = h
            .sample_public(&[[4, 5], [50, 51], [8, 10]], &mut StdRng::seed_from_u64(18))
            .unwrap();
        root.apply(&mut hand, 1).unwrap();
        let i = hand.actor().unwrap();
        let line = Line::root(j);
        let (moves, n) = line.menu(hand.decision(i).unwrap());
        let raises = 1 + usize::from(matches!(root, Play::Raise(_) | Play::Jam));
        for k in 0..CLASSES {
            let old = game.book.priced_response_prior(&hand, raises, k).unwrap();
            let p = game.prior(Rules::CURRENT, &hand, line, k, &moves[..n], false);
            assert!((p.iter().sum::<f64>() - 1.).abs() < 1e-10);
            assert!((old[0] - p[0]).abs() < 1e-10);
            if moves[n - 1] == Play::Jam {
                assert!((old[3] - p[n - 1]).abs() < 1e-10);
            }
            assert_eq!(p[n..], vec![0.; 4 - n]);
        }
    }
}

#[test]
fn exact_jam_is_conditioned_on_all_opening_choices_and_real_odd_chips() {
    let hand = Hand::from_study(
        vec![504, 91],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            ante: 1,
            rake_bps: 500,
            rake_cap: 1,
        },
        0,
        [50, 51],
        &[],
        &[],
    )
    .unwrap();
    let m = menu();
    let other = Game::new(&hand, 0, &m).unwrap();
    let mut plan = shove::Shove::build(&other).unwrap().unwrap();
    assert_eq!(plan.slot, 3);
    let mut root = Policy::new(m.len());
    // Facing 504 vs 91 including antes, the settled called pot is 181.
    // With uniform ranges, both players take half before odd chips.
    plan.step(&root.root, 1.);
    let mut weighted = 0.;
    for a in 0..52 {
        for b in 0..a {
            weighted += plan.end[class([b, a])] / 1326.;
        }
    }
    // Uncalled returns 504 + 3, called returns less than 413 + 90.5
    // because seat 0 loses the odd chip on ties.
    let implied_call = 2. * weighted - 507.;
    assert!((503.0..503.5).contains(&implied_call));
    // Only AA shoves. The posterior and the action frequencies must
    // reflect that public strategy, even with all regular sizes still in.
    let mut narrow = shove::Shove::build(&other).unwrap().unwrap();
    for (i, r) in root.root.iter_mut().enumerate() {
        r.regret[if i == 0 { 3 } else { 2 }] = 10.;
    }
    narrow.step(&root.root, 1.);
    narrow.step(&root.root, 3.);
    plan.step(&root.root, 3.);
    let mut a = HashMap::new();
    let mut b = HashMap::new();
    narrow.finish(&mut a);
    plan.finish(&mut b);
    let path = Line::root(3).path;
    assert_eq!(a[&(path, 14)][1], 0.125); // KK folds to AA only.
    assert_eq!(b[&(path, 14)][1], 0.875);
    // Folded cards are still blockers at a larger table.
    let three = three([50, 51]);
    let g = Game::new(&three, 1, &m).unwrap();
    assert!(shove::Shove::build(&g).unwrap().is_none());
}

#[test]
#[ignore = "release only: independent best response benchmark against every HU board"]
fn push_fold_best_responses() {
    for depth in [5, 10, 20, 50, 100] {
        let h = Hand::from_study(
            vec![depth * 2; 2],
            0,
            Stakes {
                sb: 1,
                bb: 2,
                ..Default::default()
            },
            0,
            [51, 50],
            &[],
            &[],
        )
        .unwrap();
        let m = menu();
        let options = [m[0].clone(), m[3].clone()];
        let g = Game::new(&h, 0, &options).unwrap();
        for seed in [103, 211, 307] {
            let fit = g.train(seed, STEPS).unwrap();
            let shove = std::array::from_fn(|i| fit.root[i].average[1]);
            let call = std::array::from_fn(|i| fit.cells[&(Line::root(1).path, i as u8)][1]);
            let [sb, bb] = crate::hu_jam::push_fold_gains(shove, call, depth as f64);
            assert!(sb.is_finite() && bb.is_finite() && sb >= 0. && bb >= 0.);
            println!(
                "REFERENCE depth={depth} seed={seed} sb={sb:.8} bb={bb:.8} gap={:.8}",
                (sb + bb) * 0.5
            );
        }
    }
}

#[test]
fn root_prior_splits_regular_raises_and_does_not_lock_the_strategy() {
    let hand = three([50, 51]);
    let mut choices = menu();
    choices.push(json!({"action":"raise_to","to":36}));
    let game = Game::new(&hand, 1, &choices).unwrap();
    let mut policy = Policy::new(choices.len());
    game.initialize_openings(&mut policy.root).unwrap();
    for (k, r) in policy.root.iter_mut().enumerate() {
        let [fold, passive, raise, jam] = game.book.response_prior(&hand, 1, k).unwrap();
        let start = r.strategy();
        for (mass, q) in start
            .iter()
            .zip([fold, passive, raise / 2., raise / 2., jam])
        {
            assert!((*mass - (q + 0.01) / 1.05).abs() < 1e-12);
        }
        let rare = start
            .iter()
            .enumerate()
            .min_by(|(_, a), (_, b)| a.total_cmp(b))
            .unwrap()
            .0;
        let mut pay = [1.; 5];
        pay[rare] = 2.;
        for _ in 0..128 {
            r.accumulate(&r.strategy(), &pay, 1.);
        }
        assert!(r.strategy()[rare] > 0.99);
    }
    // No chart conditioning of the binary game used for independent
    // heads-up exploitability checks.
    let binary = Game::new(&hand, 1, &choices[..2]).unwrap();
    let mut root = Policy::new(2);
    binary.initialize_openings(&mut root.root).unwrap();
    assert!(root.root.iter().all(|r| r.strategy() == [0.5, 0.5]));
}

#[test]
fn switch_groups_recover_both_marginals_and_reverse_exactly() {
    let h = three([51, 50]);
    let m = menu();
    let game = Game::new(&h, 1, &m).unwrap();
    let policy = game.train(733, 768).unwrap();
    let result = game.evaluate(&policy, 83, 777, &m).unwrap();
    let actions = result["actions"].as_array().unwrap();
    let mut crossed = false;
    for (i, a) in actions.iter().enumerate() {
        for (j, b) in actions.iter().enumerate() {
            let mut counts = [0; 4];
            let mut gains = [0.; 4];
            let mut keys = [false; 16];
            let mut delta = 0.;
            for flow in a["switch_to"][j].as_array().unwrap() {
                let src = flow[0].as_u64().unwrap() as usize;
                let dst = flow[1].as_u64().unwrap() as usize;
                let n = flow[2].as_u64().unwrap();
                let old = flow[3].as_f64().unwrap();
                let new = flow[4].as_f64().unwrap();
                assert!(n > 0 && !keys[src * 4 + dst]);
                keys[src * 4 + dst] = true;
                counts[src] += n;
                gains[src] += old;
                delta += new - old;
                if i == j {
                    assert_eq!((src, old), (dst, new));
                } else if src != dst {
                    crossed = true;
                }
                assert!(b["switch_to"][i]
                    .as_array()
                    .unwrap()
                    .contains(&json!([dst, src, n, new, old])));
            }
            for k in 0..4 {
                let stop = &a["breakdown"]["outcomes"][k];
                assert_eq!(stop["count"], counts[k]);
                assert_eq!(stop["contribution"], gains[k] / 777.);
            }
            assert!(
                (delta / 777. - (b["ev"].as_f64().unwrap() - a["ev"].as_f64().unwrap())).abs()
                    < 1e-10
            );
        }
    }
    assert!(crossed);
}
