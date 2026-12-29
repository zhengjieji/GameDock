use super::*;
use rand::{rngs::StdRng, SeedableRng};
use serde_json::json;

fn view() -> Value {
    json!({
        "actor":0, "button":4, "street":"preflop", "pot":3, "board":[],
        "seats":[
            {"cards":["As","Ad"],"state":"active","bet":0,"stack":200},
            {"cards":[],"state":"active"},{"cards":[],"state":"active"},
            {"cards":[],"state":"active"},{"cards":[],"state":"active"}
        ],
        "legal":{"check":false,"call_add":2,"min_raise_to":4,"max_raise_to":200,"all_in":true}
    })
}

#[test]
fn styles_and_minimum_raise_are_distinct() {
    let mut v = view();
    let mut rng = StdRng::seed_from_u64(1);
    v["seats"][0]["cards"] = json!(["Qh", "9s"]);
    for _ in 0..64 {
        assert_eq!(choose_with_rng(&v, "tight", 2, &mut rng).0, "fold");
        assert_ne!(choose_with_rng(&v, "loose", 2, &mut rng).0, "fold");
    }
    v["seats"][0]["cards"] = json!(["Ah", "Ac"]);
    v["legal"]["min_raise_to"] = json!(8);
    let mut raises = 0;
    for _ in 0..64 {
        match choose_with_rng(&v, "steady", 2, &mut rng) {
            (a, 8) if a == "raise_to" => raises += 1,
            (a, 0) if a == "call" => {}
            a => panic!("illegal response {a:?}"),
        }
    }
    assert!(raises > 0);
}

#[test]
fn checks_without_a_bet_and_respects_closed_action() {
    let mut v = view();
    let mut rng = StdRng::seed_from_u64(2);
    v["legal"] = json!({"check":true,"call_add":0,"all_in":false});
    for _ in 0..64 {
        assert_eq!(
            choose_with_rng(&v, "loose", 2, &mut rng),
            ("check".into(), 0)
        );
    }
    v["legal"] = json!({"check":false,"call_add":2,"all_in":false});
    for _ in 0..64 {
        assert_eq!(
            choose_with_rng(&v, "loose", 2, &mut rng),
            ("call".into(), 0)
        );
    }
}

#[test]
fn short_all_in_and_stack_capped_call() {
    let mut v = view();
    let mut rng = StdRng::seed_from_u64(3);
    v["legal"] = json!({"check":false,"call_add":2,"all_in":true});
    v["seats"][0]["stack"] = json!(3);
    let mut saw_short_raise = false;
    for _ in 0..64 {
        let (a, to) = choose_with_rng(&v, "loose", 2, &mut rng);
        assert!(a == "all_in" || a == "call");
        assert_eq!(to, 0);
        saw_short_raise |= a == "all_in";
    }
    assert!(saw_short_raise);
    v["seats"][0]["stack"] = json!(2);
    assert_eq!(
        choose_with_rng(&v, "loose", 2, &mut rng),
        ("call".into(), 0)
    );
}

#[test]
fn all_in_seats_contest_a_tie_and_folded_seats_do_not() {
    let mut v = view();
    v["board"] = json!(["Th", "Jh", "Qh", "Kh", "Ah"]);
    v["street"] = json!("river");
    v["seats"][1]["state"] = json!("all_in");
    v["seats"][3]["state"] = json!("folded");
    v["seats"][4]["state"] = json!("folded");
    let mut rng = StdRng::seed_from_u64(4);
    let (eq, opponents, _) = assess(&v, 0, &mut rng).unwrap();
    assert_eq!(opponents, 2);
    assert!((eq - 1.0 / 3.0).abs() < 1e-10);
    v["board"] = json!(["Ts", "Js", "Qs", "Ks", "Ah"]);
    assert_eq!(assess(&v, 0, &mut rng).unwrap().0, 1.0);
}

fn royal_river(wager: u64, small_blind_reply: Option<&str>) -> arena_core::Hand {
    use arena_core::{Hand, Stakes, StudyAction};

    let mut line = vec![(0, "raise_to", 5), (1, "call", 0), (2, "call", 0)];
    for _ in 0..2 {
        line.extend([(1, "check", 0), (2, "check", 0), (0, "check", 0)]);
    }
    line.extend([(1, "check", 0), (2, "check", 0), (0, "raise_to", wager)]);
    if let Some(reply) = small_blind_reply {
        line.push((1, reply, 0));
    }
    let history: Vec<_> = line
        .into_iter()
        .map(|(seat, action, to)| StudyAction {
            seat,
            action: action.into(),
            to,
        })
        .collect();
    Hand::from_study(
        vec![500, 30, 30],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            ..Default::default()
        },
        if small_blind_reply.is_some() { 2 } else { 1 },
        [0, 5],
        &[35, 39, 43, 47, 51], // Ts Js Qs Ks As
        &history,
    )
    .unwrap()
}

#[test]
fn postflop_policies_price_the_same_call_into_a_full_bet_and_an_overbet() {
    // Three players paid 5 each. The next caller can add only 25. Do not
    // assume the remaining player has called until that actually happens.
    for (reply, available, expected) in [
        (None, 65, "call"),
        (Some("fold"), 65, "call"),
        (Some("call"), 90, "call"),
    ] {
        for wager in [25, 400] {
            let h = royal_river(wager, reply);
            let actor = h.actor().unwrap();
            let v = h.policy_view(actor);
            let call = v["legal"]["call_add"].as_u64().unwrap();
            assert_eq!(call, 25);
            let odds = public_call_odds(&v, actor, call, v["pot"].as_u64().unwrap() + call);
            assert_eq!(odds, 25. / available as f64);
            assert_eq!(Some(odds), h.call_odds(actor));
            for kind in ["steady", "tight", "loose", "book", "hybrid"] {
                let decision = choose_with_rng(&v, kind, 2, &mut StdRng::seed_from_u64(71));
                assert_eq!(decision, (expected.into(), 0), "{kind} {reply:?} {wager}");
            }
            // A missing book input would silently fall back to steady.
            assert_eq!(
                book::choose(&v, &mut StdRng::seed_from_u64(71)),
                Some((expected.into(), 0))
            );
        }
    }
}

#[test]
fn public_call_price_caps_each_deeper_seat_but_keeps_dead_blinds_and_antes() {
    let mut h = arena_core::Hand::with_stakes(
        vec![100, 100, 12, 50],
        0,
        arena_core::Stakes {
            sb: 1,
            bb: 2,
            ante: 1,
            ..Default::default()
        },
    )
    .unwrap();
    h.act(3, "fold", 0).unwrap();
    h.act(0, "raise_to", 40).unwrap();
    for (reply, available) in [("fold", 12 + 2 + 12 + 1), ("call", 12 + 12 + 12 + 1)] {
        let mut branch = h.clone();
        branch.act(1, reply, 0).unwrap();
        let v = branch.policy_view(2);
        assert_eq!(v["legal"]["call_add"], 9);
        let after_call = v["pot"].as_u64().unwrap() + 9;
        let odds = public_call_odds(&v, 2, 9, after_call);
        assert_eq!(odds, 9. / available as f64);
        assert_eq!(Some(odds), branch.call_odds(2));
    }
}

#[test]
fn incomplete_legacy_payments_keep_the_original_price() {
    let v = royal_river(400, None).policy_view(1);
    assert_eq!(v["pot"], 415);
    for missing in [0usize, 1, 2] {
        let mut old = v.clone();
        old["seats"][missing]
            .as_object_mut()
            .unwrap()
            .remove("paid");
        assert_eq!(public_call_odds(&old, 1, 25, 440), 25. / 440.);
        for kind in ["steady", "book"] {
            assert_eq!(
                choose_with_rng(&old, kind, 2, &mut StdRng::seed_from_u64(71)),
                ("call".into(), 0)
            );
        }
    }
}

#[test]
fn hidden_cards_cannot_change_assessment() {
    let mut v = view();
    v["board"] = json!(["Th", "Jc", "Qh"]);
    v["street"] = json!("flop");
    let before = assess(&v, 0, &mut StdRng::seed_from_u64(5)).unwrap();
    v["seats"][1]["cards"] = json!(["9h", "Kh"]);
    assert_eq!(
        assess(&v, 0, &mut StdRng::seed_from_u64(5)).unwrap(),
        before
    );
}

#[test]
fn hybrid_requires_no_information_beyond_the_current_seat_view() {
    let mut dealer = StdRng::seed_from_u64(0x9528);
    for n in 2usize..=9 {
        let mut hand =
            arena_core::Hand::with_rng(vec![100; n], n.saturating_sub(3), 1, 2, &mut dealer)
                .unwrap();
        let mut streets = [false; 4];
        while let Some(i) = hand.actor() {
            let view = hand.view(i);
            let street = view["board"].as_array().unwrap().len().saturating_sub(2);
            streets[street] = true;
            assert_eq!(view["seats"][i]["cards"].as_array().unwrap().len(), 2);
            assert!(view.get("deck").is_none() && view.get("holes").is_none());
            // Test-only contaminated copy. These fields must have no effect
            // on a decision, even if another caller supplies extra metadata.
            let mut extra = view.clone();
            extra["deck"] = json!(["Ks", "9s", "3d", "4d", "Th"]);
            extra["opponent_profiles"] = json!({"hands":4000,"style":"tight"});
            for j in 0..n {
                if j == i {
                    continue;
                }
                assert_eq!(view["seats"][j]["cards"], json!([]));
                extra["seats"][j]["cards"] = hand.view(j)["seats"][j]["cards"].clone();
            }
            let policy = if n >= 7 && street == 0 {
                "steady"
            } else {
                "book"
            };
            for seed in 20..23 {
                let mut random = StdRng::seed_from_u64(seed);
                let mut leaked = random.clone();
                let mut control = random.clone();
                let choice = choose_with_rng(&view, "hybrid", 2, &mut random);
                assert_eq!(choice, choose_with_rng(&extra, "hybrid", 2, &mut leaked));
                assert_eq!(choice, choose_with_rng(&view, policy, 2, &mut control));
                let next = random.gen::<u64>();
                assert_eq!(next, leaked.gen::<u64>());
                assert_eq!(next, control.gen::<u64>());
                let mut branch = hand.clone();
                branch.act(i, &choice.0, choice.1).unwrap();
            }
            assert_eq!(view, hand.view(i));
            let a = if view["legal"]["check"] == true {
                "check"
            } else if n >= 7 && i < n - 3 {
                "fold"
            } else {
                "call"
            };
            hand.act(i, a, 0).unwrap();
        }
        assert!(streets.into_iter().all(|b| b));
    }
}

#[test]
fn hands_finish_with_only_legal_actions() {
    let mut rng = StdRng::seed_from_u64(6);
    for seats in 2..=9 {
        let stacks: Vec<u64> = (1..=seats as u64).map(|n| 13 * n).collect();
        let total: u64 = stacks.iter().sum();
        let mut hand = arena_core::Hand::new(stacks, 0, 2, 5).unwrap();
        for _ in 0..256 {
            let Some(actor) = hand.actor() else { break };
            let kind = ["tight", "steady", "loose"][actor % 3];
            let (a, to) = choose_with_rng(&hand.view(actor), kind, 5, &mut rng);
            hand.act(actor, &a, to).unwrap();
        }
        assert!(hand.actor().is_none());
        assert_eq!(total, hand.stacks().iter().sum::<u64>());
    }
}

fn verify_search(h: &arena_core::Hand, seed: u64, n: usize) -> Value {
    let p = h.actor().unwrap();
    let before = h.view(p);
    let report = search(h, p, seed, 2000, n).unwrap();
    assert_eq!(report["samples"], n);
    assert_eq!(report["stop_reason"], "samples");
    let actions = report["actions"].as_array().unwrap();
    let selected = report["selected"].as_u64().unwrap() as usize;
    assert_eq!(actions[selected]["action"], report["action"]);
    assert_eq!(actions[selected]["to"], report["to"]);
    let mut total = 0.0;
    for a in actions {
        assert_eq!(a["visits"], n);
        assert!(a["ev"].as_f64().unwrap().is_finite());
        let f = a["frequency"].as_f64().unwrap();
        assert!((0.0..=1.0).contains(&f));
        total += f;
        let mut branch = h.sample_for(p, &mut StdRng::seed_from_u64(17)).unwrap();
        branch
            .act(p, a["action"].as_str().unwrap(), a["to"].as_u64().unwrap())
            .unwrap();
        if a["action"] == "fold" {
            assert_eq!(a["ev"], 0.0);
        }
    }
    assert!((total - 1.0).abs() < 1e-9);
    assert_eq!(h.view(p), before);
    report
}

#[test]
fn fixed_seed_search_across_table_sizes() {
    for n in [2, 3, 6, 9] {
        let mut rng = StdRng::seed_from_u64(302 + n);
        let mut h = arena_core::Hand::with_rng(vec![40; n as usize], 0, 1, 2, &mut rng).unwrap();
        for street in ["preflop", "flop", "turn", "river"] {
            let p = h.actor().unwrap();
            let report = verify_search(&h, 71, 12);
            assert_eq!(report["fallback"], false);
            assert!(report["actions"].as_array().unwrap().len() >= 2);
            let shadow = h.sample_for(p, &mut rng).unwrap();
            let other = search(&shadow, p, 71, 2000, 12).unwrap();
            assert_eq!(other["actions"], report["actions"]);
            assert_eq!(other["selected"], report["selected"]);
            while let Some(i) = h.actor() {
                let v = h.view(i);
                if v["street"] != street {
                    break;
                }
                h.act(
                    i,
                    if v["legal"]["check"] == true {
                        "check"
                    } else {
                        "call"
                    },
                    0,
                )
                .unwrap();
            }
        }
        assert_eq!(h.stacks().iter().sum::<u64>(), 40 * n);
    }
}

#[test]
fn search_handles_short_all_in_side_pots_and_rake() {
    let mut rng = StdRng::seed_from_u64(42);
    let mut h = arena_core::Hand::with_stakes_rng(
        vec![20, 60, 100],
        0,
        arena_core::Stakes {
            sb: 1,
            bb: 2,
            ante: 1,
            rake_bps: 500,
            rake_cap: 4,
        },
        &mut rng,
    )
    .unwrap();
    h.act(0, "all_in", 0).unwrap();
    verify_search(&h, 7, 10);
    h.act(1, "all_in", 0).unwrap();
    let report = verify_search(&h, 7, 32);
    let rows = report["actions"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1]["action"], "call");
    // Already paid 3. Call costs 57. Winning both pots pays 140 - 4.
    assert!((-57.0..=79.0).contains(&rows[1]["ev"].as_f64().unwrap()));
    let mut h = arena_core::Hand::with_rng(vec![3, 40, 40], 0, 1, 2, &mut rng).unwrap();
    let report = verify_search(&h, 5, 8);
    assert_eq!(report["actions"][2]["action"], "all_in");
    h.act(0, "all_in", 0).unwrap();
    h.act(1, "all_in", 0).unwrap();
    let report = verify_search(&h, 3, 8);
    assert_eq!(report["actions"].as_array().unwrap().len(), 2);
}

#[test]
fn exact_wager_uses_the_same_deals_and_never_changes_the_table() {
    let mut dealer = StdRng::seed_from_u64(8);
    let hand = arena_core::Hand::with_rng(vec![400; 3], 0, 2, 5, &mut dealer).unwrap();
    let actor = hand.actor().unwrap();
    let before = hand.view(actor);
    for book in [false, true] {
        let compare = |h, to| search_with_options(h, actor, 195, 2000, 24, book, to).unwrap();
        let regular = compare(&hand, None);
        let exact = compare(&hand, Some(73));
        assert_eq!(exact["samples"], 24);
        assert_eq!(exact["baseline"], regular["baseline"]);
        assert_eq!(exact["book_action"], regular["book_action"]);
        let actions = exact["actions"].as_array().unwrap();
        assert_eq!(
            actions.len(),
            regular["actions"].as_array().unwrap().len() + 1
        );
        for (i, row) in regular["actions"].as_array().unwrap().iter().enumerate() {
            for field in ["action", "to", "visits", "ev", "se", "paired_se"] {
                assert_eq!(actions[i][field], row[field]);
            }
        }
        let wager = actions.last().unwrap();
        assert_eq!(wager["action"], "raise_to");
        assert_eq!(wager["to"], 73);
        assert_eq!(wager["visits"], 24);
        for field in ["ev", "se", "paired_se"] {
            assert!(wager[field].as_f64().unwrap().is_finite());
        }
        let shadow = hand.sample_for(actor, &mut dealer).unwrap();
        assert_eq!(compare(&shadow, Some(73))["actions"], exact["actions"]);
        // A minimum raise and a full-stack raise already exist in the menu.
        for target in [10, 400] {
            assert_eq!(compare(&hand, Some(target))["actions"], regular["actions"]);
        }
    }
    assert_eq!(hand.view(actor), before);
}

#[test]
fn exact_wager_rejects_illegal_sizes_and_separates_short_jams_from_calls() {
    let mut dealer = StdRng::seed_from_u64(9);
    let mut h = arena_core::Hand::with_rng(vec![7, 80, 80], 0, 2, 5, &mut dealer).unwrap();
    let compare = |h: &arena_core::Hand, to| {
        search_with_options(h, h.actor().unwrap(), 65, 2000, 8, false, Some(to))
    };
    for target in [0, 5, 6, 8, u64::MAX] {
        assert!(compare(&h, target).is_err());
    }
    let short = compare(&h, 7).unwrap();
    assert_eq!(short["actions"].as_array().unwrap().len(), 3);
    assert_eq!(short["actions"][2]["action"], "all_in");
    assert_eq!(short["actions"][2]["to"], 0);
    h.act(0, "all_in", 0).unwrap();
    h.act(1, "all_in", 0).unwrap();
    assert!(compare(&h, 80).is_err()); // all-in to call, no raise possible
    let mut h = arena_core::Hand::with_rng(vec![90, 65, 100], 0, 5, 10, &mut dealer).unwrap();
    h.act(0, "raise_to", 40).unwrap();
    h.act(1, "all_in", 0).unwrap();
    h.act(2, "call", 0).unwrap();
    assert!(compare(&h, 90).is_err()); // short all-in did not reopen betting
}

#[test]
fn seat_limits_and_baseline_fallback() {
    let mut rng = StdRng::seed_from_u64(42);
    let mut h = arena_core::Hand::with_rng(vec![100; 2], 0, 1, 2, &mut rng).unwrap();
    for (p, ms, n) in [
        (1, 100, 10),
        (0, 0, 1),
        (0, 2001, 1),
        (0, 1, 0),
        (0, 1, 10001),
    ] {
        assert!(search(&h, p, 42, ms, n).is_err());
    }
    let out = verify_search(&h, 42, 1);
    assert_eq!(out["fallback"], true);
    assert_eq!(out["baseline"], out["selected"]);
    assert_eq!(out["actions"][0]["se"], Value::Null);
    let fast = search(&h, 0, 42, 1, 10000).unwrap();
    assert!(fast["samples"].as_u64().unwrap() <= 10000);
    let (action, to) = choose_search(&h, 0, 42).unwrap();
    h.act(0, &action, to).unwrap();
    assert!(search(&h, 0, 42, 100, 10).is_err());
}

#[test]
fn paired_uncertainty_is_symmetric_includes_covariance_and_has_a_minimum_sample_size() {
    let mut h =
        arena_core::Hand::with_rng(vec![200; 4], 0, 1, 2, &mut StdRng::seed_from_u64(142)).unwrap();
    h.act(3, "raise_to", 8).unwrap();
    h.act(0, "call", 0).unwrap();
    for f in [
        search_conditioned,
        search_conditioned_v2,
        search_with_options,
    ] {
        let one = f(&h, 1, 10, 2000, 1, false, None).unwrap();
        assert_eq!(one["samples"], 1);
        assert!(one["actions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a.get("difference_se").is_none()));
        let many = f(&h, 1, 10, 2000, 32, false, None).unwrap();
        assert_eq!(many["samples"], 32);
        let rows = many["actions"].as_array().unwrap();
        let base = many["baseline"].as_u64().unwrap() as usize;
        assert_eq!(rows[0]["action"], "fold");
        assert_eq!(rows[0]["se"], 0.);
        let mut differs = false;
        for (i, a) in rows.iter().enumerate() {
            let vec = a["difference_se"].as_array().unwrap();
            assert_eq!(vec.len(), rows.len());
            assert_eq!(a["paired_se"], vec[base]);
            assert_eq!(vec[i], 0.);
            assert_eq!(vec[0], a["se"]);
            for (j, b) in rows.iter().enumerate() {
                assert_eq!(vec[j], b["difference_se"][i]);
                let marginal = a["se"].as_f64().unwrap().hypot(b["se"].as_f64().unwrap());
                if i != j && (marginal - vec[j].as_f64().unwrap()).abs() > 1e-5 {
                    differs = true;
                }
            }
        }
        assert!(differs);
    }
}

#[test]
fn conditioned_search_is_independent_of_other_cards_and_exact_additional_size() {
    let mut rng = StdRng::seed_from_u64(301);
    let mut h = arena_core::Hand::with_rng(vec![200; 3], 0, 1, 2, &mut rng).unwrap();
    h.act(0, "raise_to", 7).unwrap();
    h.act(1, "call", 0).unwrap();
    h.act(2, "call", 0).unwrap();
    h.act(1, "check", 0).unwrap();
    h.act(2, "raise_to", 12).unwrap();
    let rerolled = h.sample_for(0, &mut rng).unwrap();
    let run = |hand, to| search_conditioned(hand, 0, 105, 2000, 24, true, to).unwrap();
    let a = run(&h, None);
    let b = run(&rerolled, None);
    assert_eq!(a["range_model"], "conditioned_v1");
    assert_eq!(a["samples"], 24);
    assert_eq!(a["actions"], b["actions"]);
    let c = run(&rerolled, Some(73));
    let ar = a["actions"].as_array().unwrap();
    let cr = c["actions"].as_array().unwrap();
    assert_eq!(cr.len(), ar.len() + 1);
    assert_eq!(cr.last().unwrap()["to"], 73);
    for (x, y) in ar.iter().zip(cr) {
        for k in ["action", "to", "ev", "se", "paired_se"] {
            assert_eq!(x[k], y[k]);
        }
        assert_eq!(
            x["difference_se"].as_array().unwrap(),
            &y["difference_se"].as_array().unwrap()[..ar.len()]
        );
    }
    let missing = h.sample_with(0, &mut rng, |_, _, _, _| true).unwrap();
    assert_eq!(run(&missing, None)["range_model"], "legacy_v1");
}

#[test]
fn integrated_rollout_preserves_pairing_and_uses_no_actual_opposing_hands() {
    let mut rng = StdRng::seed_from_u64(888);
    let mut h =
        arena_core::Hand::with_rng(vec![244, 99, 70, 215, 283, 121], 0, 3, 7, &mut rng).unwrap();
    h.act(3, "raise_to", 23).unwrap();
    h.act(4, "call", 0).unwrap();
    h.act(5, "fold", 0).unwrap();
    let snapshot = h.sample_for(0, &mut rng).unwrap();
    let run = |hand, to| search_conditioned_v2(hand, 0, 874, 2000, 32, false, to).unwrap();
    let a = run(&h, None);
    let b = run(&snapshot, None);
    assert_eq!(a["actions"], b["actions"]);
    assert_eq!(a["range_model"], "conditioned_v2");
    assert_eq!(a["samples"], 32);
    let c = run(&snapshot, Some(73));
    let ar = a["actions"].as_array().unwrap();
    let cr = c["actions"].as_array().unwrap();
    assert_eq!(ar.len() + 1, cr.len());
    for (one, two) in ar.iter().zip(cr) {
        for k in ["action", "to", "ev", "se", "paired_se"] {
            assert_eq!(one[k], two[k])
        }
        assert_eq!(
            one["difference_se"].as_array().unwrap(),
            &two["difference_se"].as_array().unwrap()[..ar.len()]
        );
    }
    assert!(search_conditioned_v2(&h, 0, 12, 2000, 12, false, Some(33)).is_err());
    let missing = h.sample_with(0, &mut rng, |_, _, _, _| true).unwrap();
    let fallback = run(&missing, None);
    let legacy = search_with_options(&missing, 0, 874, 2000, 32, false, None).unwrap();
    assert_eq!(fallback["range_model"], "legacy_v1");
    assert_eq!(fallback["actions"], legacy["actions"]);
}
