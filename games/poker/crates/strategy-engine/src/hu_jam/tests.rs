use super::*;

#[test]
fn exact_chances_and_card_removal() {
    let m = Matrix::from_counts(COUNTS).unwrap();
    let mut total = 0.;
    for i in 0..N {
        let p = combos(i) as f64 / 1326.;
        assert!((m.prob[i].iter().sum::<f64>() - p).abs() < 1e-14);
        assert_eq!(m.equity[i][i], 0.5);
        for j in 0..N {
            assert_eq!(m.prob[i][j], m.prob[j][i]);
            assert!((m.equity[i][j] + m.equity[j][i] - 1.).abs() < 1e-14);
            total += m.prob[i][j];
        }
    }
    assert!((total - 1.).abs() < 1e-11);
    let count = |i: usize, j: usize| (m.prob[i][j] * 1326. * 1225.).round() as i32;
    assert_eq!(
        (count(0, 0), count(0, 14), count(13, 13), count(1, 13)),
        (6, 36, 84, 24)
    );
    assert_eq!(label(class(51, 47)), "AKs");
    assert_eq!(label(class(44, 51)), "AKo");
    assert!(m.equity[0][14] > 0.8 && m.equity[0][14] < 0.85);
    let mut invalid = COUNTS.to_vec();
    invalid[551] ^= 64;
    assert!(Matrix::from_counts(&invalid).is_err());
    assert!(Matrix::from_counts(&COUNTS[1..]).is_err());
}

#[test]
fn uniform_first_profile_and_asymmetric_stacks() {
    let out = solve(&json!({"sb":2,"bb":5,"ante":1,"stacks":[64,51],"iterations":1,"hero":"KdAs"}))
        .unwrap();
    assert_eq!(out["class"], "AKo");
    assert_eq!(out["effective_stack"], 51);
    let m = Matrix::from_counts(COUNTS).unwrap();
    for i in 0..N {
        let equity =
            (0..N).map(|j| m.equity[i][j] * m.prob[i][j]).sum::<f64>() * 1326. / combos(i) as f64;
        for (name, ev) in [
            ("shove", 4.5 + 0.5 * (102. * equity - 48.)),
            ("call", 102. * equity - 45.),
        ] {
            let r = &out[name][i];
            assert_eq!(r["frequency"], 0.5);
            assert!((r["ev"].as_f64().unwrap() - ev).abs() < 1e-10);
            assert!((r["opponent_frequency"].as_f64().unwrap() - 0.5).abs() < 1e-12);
            assert!((r["showdown_equity"].as_f64().unwrap() - equity).abs() < 1e-11);
        }
    }
}

#[test]
fn scale_and_roles_with_antes() {
    let run = |sb, bb, ante, stacks: [u64; 2]| {
        solve(&json!({"sb":sb,"bb":bb,"ante":ante,"stacks":stacks})).unwrap()
    };
    let a = run(2, 5, 1, [50, 50]);
    let b = run(2, 5, 1, [50, 360]);
    let c = run(4, 10, 2, [120, 100]);
    for field in [
        "shove",
        "call",
        "ev_bb",
        "exploitability_bb",
        "nash_conv_bb",
    ] {
        assert_eq!(a[field], b[field]);
    }
    assert_eq!(a["ev_bb"], c["ev_bb"]);
    for name in ["shove", "call"] {
        for (i, row) in a[name].as_array().unwrap().iter().enumerate() {
            assert_eq!(row["frequency"], c[name][i]["frequency"]);
            assert_eq!(
                row["ev"].as_f64().unwrap() * 2.,
                c[name][i]["ev"].as_f64().unwrap()
            );
        }
    }
}

#[test]
fn report_measured_gaps() {
    for (sb, bb, ante, stack) in [
        (1, 2, 0, 3),
        (1, 2, 0, 10),
        (1, 2, 0, 20),
        (2, 5, 1, 125),
        (5, 10, 0, 1000),
        (1, 2, 0, 400),
    ] {
        let q = json!({"sb":sb,"bb":bb,"ante":ante,"buy_in":stack});
        let out = solve(&q).unwrap();
        let gap = out["nash_conv_bb"].as_f64().unwrap();
        eprintln!(
            "{q} jam {} call {} value {} gap {gap}",
            out["shove_frequency"], out["call_frequency"], out["ev_bb"][0]
        );
        assert!((0.0..0.005).contains(&gap));
        assert!(out["shove"][0]["frequency"].as_f64().unwrap() > 0.999);
        assert!(out["call"][0]["frequency"].as_f64().unwrap() > 0.999);
        assert!(out["shove_frequency"].as_f64().is_some());
    }
}

#[test]
fn refinement_accepts_only_a_lower_full_matrix_best_response_gap() {
    let mut improved = 0;
    for depth in [3, 5, 7, 10, 12, 16, 20, 30, 40, 60, 100, 200, 400, 800] {
        let mut q = json!({"sb":1,"bb":2,"buy_in":depth});
        let baseline = solve(&q).unwrap();
        q["refine"] = json!(true);
        let mut result = solve(&q).unwrap();
        let refined = result.as_object_mut().unwrap().remove("refined").unwrap();
        if refined == false {
            assert_eq!(result, baseline);
            continue;
        }
        let gap = result["nash_conv_bb"].as_f64().unwrap();
        assert!(gap < baseline["nash_conv_bb"].as_f64().unwrap());
        let frequency =
            |key: &str| std::array::from_fn(|i| result[key][i]["frequency"].as_f64().unwrap());
        let gains = push_fold_gains(frequency("shove"), frequency("call"), depth as f64 / 2.);
        assert!(gains.iter().all(|&v| v.abs() < 1e-11));
        assert!(gap < 1e-11);
        eprintln!(
            "depth {depth} raw {} refined {gap}",
            baseline["nash_conv_bb"]
        );
        improved += 1;
    }
    assert!(improved >= 6);
}

#[test]
fn refuses_invalid_spots() {
    let q = json!({"sb":1,"bb":2,"buy_in":20});
    for patch in [
        json!({"hero":null}),
        json!({"refine":null}),
        json!({"hero":"AdAd"}),
        json!({"hero":"xx"}),
        json!({"sb":3}),
        json!({"bb":0}),
        json!({"ante":u64::MAX}),
        json!({"stacks":[30,40]}),
        json!({"buy_in":null}),
        json!({"buy_in":2}),
        json!({"rake_bps":500}),
        json!({"iterations":0}),
        json!({"iterations":10001}),
    ] {
        let mut bad = q.clone();
        bad.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(solve(&bad).is_err(), "{bad}");
    }
}

#[test]
fn weighted_game_matches_blind_only_game_and_respects_ranges() {
    let matrix = matrix().unwrap();
    let terms = |eq: f64| (3., 40. * (1. - eq) - 18., 40. * eq - 22.);
    let ones = [1.; N];
    let [shove, call] = weighted(&ones, &ones, terms, 1500).unwrap();
    let (x, y) = strategies(matrix, 1., 2., 20., 1500);
    for (a, b) in shove.into_iter().chain(call).zip(x.into_iter().chain(y)) {
        assert!((a - b).abs() < 1e-5, "{a} vs {b}");
    }
    let mut only_aces = [0.; N];
    only_aces[0] = 1.;
    let [against_aces, _] = weighted(&ones, &only_aces, terms, 1500).unwrap();
    assert!(shove[14] > 0.99);
    assert!(against_aces[14] < 0.01);
}
