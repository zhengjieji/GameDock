//! Public interface regressions for retrospective, paired action comparisons.
use arena_bots::{review_actions, search_conditioned_v2};
use arena_core::Hand;
use rand::{rngs::StdRng, SeedableRng};
use serde_json::{json, Value};

fn rows(report: &Value) -> &[Value] {
    report["actions"].as_array().unwrap()
}
fn review(h: &Hand, n: usize, totals: &[u64]) -> Value {
    let r = review_actions(h, h.actor().unwrap(), 711021, 2000, n, totals).unwrap();
    assert_eq!(r["samples"], n);
    assert_eq!(r["range_model"], "conditioned_v2");
    assert_eq!(r["requested_range_model"], "conditioned_v2");
    assert_eq!(r["stop_reason"], "samples");
    assert_eq!(r["review_ready"], n >= 8);
    assert_eq!(r["fallback"], n < 8);
    assert_eq!(
        r["review_status"],
        if n >= 8 {
            "ready"
        } else {
            "insufficient_samples"
        }
    );
    for k in ["selected", "action", "to", "ev"] {
        assert!(r[k].is_null());
    }
    for a in rows(&r) {
        assert!(a["frequency"].is_null());
        assert_eq!(a["visits"], n);
        assert!(a["ev"].is_number());
        for k in ["difference_se", "difference_loo"] {
            if n < 2 {
                assert!(a.get(k).is_none());
            } else {
                assert_eq!(a[k].as_array().unwrap().len(), rows(&r).len());
            }
        }
    }
    r
}
fn raised() -> Hand {
    let mut rng = StdRng::seed_from_u64(1829213);
    let mut h = Hand::with_rng(vec![244, 99, 70, 215, 283, 121], 0, 3, 7, &mut rng).unwrap();
    h.act(3, "raise_to", 23).unwrap();
    h.act(4, "call", 0).unwrap();
    h.act(5, "fold", 0).unwrap();
    h
}
fn index(rows: &[Value], key: &Value) -> usize {
    rows.iter()
        .position(|v| v["action"] == key["action"] && v["to"] == key["to"])
        .unwrap()
}
fn unchanged(before: &Value, after: &Value) {
    let a = rows(before);
    let b = rows(after);
    for row in a {
        let replacement = &b[index(b, row)];
        for key in ["action", "to", "visits", "ev", "se", "paired_se"] {
            assert_eq!(row[key], replacement[key]);
        }
        for (j, other) in a.iter().enumerate() {
            let k = index(b, other);
            assert_eq!(row["difference_se"][j], replacement["difference_se"][k]);
            if row.get("difference_loo").is_some() {
                assert_eq!(row["difference_loo"][j], replacement["difference_loo"][k]);
            }
        }
    }
}

#[test]
fn first_actor_uses_uniform_v2_and_preserves_the_existing_stream() {
    let mut rng = StdRng::seed_from_u64(2186);
    let h = Hand::with_rng(vec![200; 6], 0, 1, 2, &mut rng).unwrap();
    assert!(h.observations().unwrap().is_empty());
    let prior = search_conditioned_v2(&h, 3, 711021, 2000, 32, false, Some(11)).unwrap();
    assert!(prior.get("review_status").is_none());
    assert!(rows(&prior)[0].get("difference_loo").is_none());
    assert!(rows(&prior)[0]["frequency"].is_number());
    let one = review(&h, 32, &[11]);
    assert_eq!(one["range_basis"], "uniform");
    assert_eq!(one["baseline"], prior["baseline"]);
    unchanged(&prior, &one);
    let many = review(&h, 32, &[11, 13, 15, 17, 19, 23, 29, 31]);
    unchanged(&one, &many);
    assert_eq!(rows(&many).len(), rows(&one).len() + 7);
    for amount in [11, 13, 15, 17, 19, 23, 29, 31] {
        assert_eq!(rows(&many).iter().filter(|v| v["to"] == amount).count(), 1);
    }
    let repeat = review(&h, 32, &[31, 11, 15, 11, 31, 200, 200, 4]);
    assert_eq!(rows(&repeat).len(), rows(&one).len() + 2);
    unchanged(&repeat, &many);
}

#[test]
fn hidden_cards_and_order_of_custom_amounts_do_not_change_paired_observations() {
    let h = raised();
    let before = h.view(0);
    let prior = review(&h, 24, &[73, 84, 95]);
    assert_eq!(h.view(0), before);
    assert_eq!(prior["range_basis"], "public_actions");
    let mut rng = StdRng::seed_from_u64(98123);
    let redrawn = h.sample_for(0, &mut rng).unwrap();
    assert_eq!(
        prior["actions"],
        review(&redrawn, 24, &[73, 84, 95])["actions"]
    );
    unchanged(&prior, &review(&redrawn, 24, &[95, 84, 73, 102, 122]));
    unchanged(&review(&h, 24, &[]), &prior);
}

#[test]
fn exact_short_all_in_and_raise_reopening() {
    let mut rng = StdRng::seed_from_u64(1781);
    let mut h = Hand::with_rng(vec![7, 80, 80], 0, 2, 5, &mut rng).unwrap();
    let choices = review(&h, 8, &[7, 7]);
    assert_eq!(rows(&choices).len(), 3);
    assert_eq!(rows(&choices)[2]["action"], "all_in");
    assert_eq!(rows(&choices)[2]["to"], 0);
    for wrong in [0, 5, 6, 8, u64::MAX] {
        assert!(review_actions(&h, 0, 9, 100, 8, &[7, wrong]).is_err());
    }
    h.act(0, "all_in", 0).unwrap();
    h.act(1, "all_in", 0).unwrap();
    assert!(review_actions(&h, 2, 9, 100, 8, &[80]).is_err());
    let calls = review(&h, 8, &[]);
    assert_eq!(rows(&calls).len(), 2);
    assert_eq!(rows(&calls)[1]["action"], "call");
    let mut h = Hand::with_rng(vec![90, 65, 100], 0, 5, 10, &mut rng).unwrap();
    h.act(0, "raise_to", 40).unwrap();
    h.act(1, "all_in", 0).unwrap();
    h.act(2, "call", 0).unwrap();
    assert!(review_actions(&h, 0, 9, 100, 8, &[90]).is_err());
    let no_raise = review(&h, 8, &[]);
    assert_eq!(rows(&no_raise)[0]["action"], "fold");
    assert_eq!(rows(&no_raise)[0]["ev"], 0.); // 40 paid chips are sunk.
}

#[test]
fn exact_opening_bets_and_unfinished_line() {
    let mut rng = StdRng::seed_from_u64(74291);
    let mut h = Hand::with_rng(vec![200; 3], 0, 1, 2, &mut rng).unwrap();
    h.act(0, "raise_to", 7).unwrap();
    h.act(1, "call", 0).unwrap();
    h.act(2, "call", 0).unwrap();
    let bet = review(&h, 16, &[17, 19, 193, 193]);
    assert_eq!(rows(&bet)[0]["action"], "check");
    assert_eq!(
        rows(&bet)
            .iter()
            .filter(|a| a["action"] == "all_in")
            .count(),
        1
    );
    for amount in [17, 19] {
        assert!(rows(&bet)
            .iter()
            .any(|a| a["action"] == "raise_to" && a["to"] == amount));
    }
    assert!(review_actions(&h, 1, 8, 2000, 16, &[17, 194]).is_err());
    let missing = h.sample_with(1, &mut rng, |_, _, _, _| true).unwrap();
    let r = review_actions(&missing, 1, 8, 2000, 16, &[17, 19]).unwrap();
    assert_eq!(r["review_status"], "range_unavailable");
    assert_eq!(r["range_model"], "unavailable");
    assert_eq!(r["range_basis"], "unavailable");
    assert_eq!(r["stop_reason"], "missing_history");
    assert_eq!(r["samples"], 0);
    assert_eq!(r["fallback"], true);
    assert_eq!(r["review_ready"], false);
    assert!(rows(&r)
        .iter()
        .all(|x| x["visits"] == 0 && x["ev"].is_null() && x["se"].is_null()));
}

#[test]
fn bad_budgets_inputs_and_incomplete_batches() {
    let h = raised();
    for (who, ms, n) in [
        (5, 300, 16),
        (0, 0, 1),
        (0, 2001, 8),
        (0, 100, 0),
        (0, 100, 10001),
    ] {
        assert!(review_actions(&h, who, 6, ms, n, &[]).is_err());
    }
    assert!(review_actions(&h, 0, 6, 100, 10, &[73; 9]).is_err());
    for wrong in [0, 23, 38, 245, u64::MAX] {
        assert!(review_actions(&h, 0, 6, 100, 10, &[73, wrong, 91]).is_err());
    }
    let one = review(&h, 1, &[73]);
    assert!(rows(&one)[0]["paired_se"].is_null());
    review(&h, 7, &[73]);
    let totals = [41, 43, 57, 73, 88, 91, 106, 110];
    let timed = review_actions(&h, 0, 711021, 1, 10_000, &totals).unwrap();
    let n = timed["samples"].as_u64().unwrap() as usize;
    assert_eq!(timed["review_ready"], n >= 8);
    assert!(rows(&timed).iter().all(|a| a["visits"] == n));
    if n > 0 {
        assert_eq!(timed["actions"], review(&h, n, &totals)["actions"]);
    } else {
        assert_eq!(timed["stop_reason"], "deadline");
        assert!(rows(&timed).iter().all(|a| a["ev"].is_null()));
    }
}

#[test]
fn public_replay_matches_live_rollout_after_ante_and_flop_bet() {
    let stacks = vec![111, 150, 81, 123];
    let stakes = arena_core::Stakes {
        sb: 2,
        bb: 5,
        ante: 1,
        rake_bps: 500,
        rake_cap: 6,
    };
    let mut live =
        Hand::with_stakes_rng(stacks.clone(), 2, stakes, &mut StdRng::seed_from_u64(14)).unwrap();
    let line = [
        (1, "raise_to", 15),
        (2, "fold", 0),
        (3, "call", 0),
        (0, "call", 0),
        (3, "check", 0),
        (0, "raise_to", 11),
    ]
    .map(|(seat, action, to)| arena_core::StudyAction {
        seat,
        action: action.into(),
        to,
    });
    for a in &line {
        live.act(a.seat, &a.action, a.to).unwrap();
    }
    let d = live.decision(1).unwrap();
    let restored = Hand::from_study(stacks, 2, stakes, 1, d.hole, d.board, &line).unwrap();
    let actions = [23, 37, 41];
    assert_eq!(
        review(&live, 24, &actions)["actions"],
        review(&restored, 24, &actions)["actions"]
    );
}

#[test]
fn side_pot_tie_is_measured_from_current_stack_on_a_public_replay() {
    // Every remaining holding plays the board. A call at 40 chips leaves
    // 25 behind and returns 24 from the main + 21 from the side pot.
    let line = [
        (0, "call", 0),
        (1, "call", 0),
        (2, "check", 0),
        (1, "check", 0),
        (2, "check", 0),
        (0, "check", 0),
        (1, "check", 0),
        (2, "check", 0),
        (0, "check", 0),
        (1, "raise_to", 19),
        (2, "raise_to", 40),
    ]
    .map(|(seat, action, to)| arena_core::StudyAction {
        seat,
        action: action.into(),
        to,
    });
    let stakes = arena_core::Stakes {
        sb: 2,
        bb: 5,
        ante: 0,
        rake_bps: 0,
        rake_cap: 0,
    };
    let h = Hand::from_study(
        vec![70, 24, 100],
        0,
        stakes,
        0,
        [0, 5],
        &[32, 36, 40, 44, 48],
        &line,
    )
    .unwrap();
    assert_eq!(h.decision(0).unwrap().stack, 65);
    let r = review(&h, 16, &[61, 63, 65]);
    let a = rows(&r);
    assert_eq!(a[0]["action"], "fold");
    assert_eq!(a[0]["ev"], 0.);
    assert_eq!(a[1]["action"], "call");
    assert_eq!(a[1]["ev"], 5.);
    assert_eq!(a[1]["difference_se"][0], 0.);
    assert_eq!(a[1]["difference_loo"][0], json!([5., 5.]));
}

#[test]
fn every_paired_error_and_deletion_interval_matches_brute_force() {
    let h = raised();
    let n = 12;
    let reports = (1..=n)
        .map(|k| review(&h, k, &[73, 80]))
        .collect::<Vec<_>>();
    let last = rows(&reports[n - 1]);
    let base = reports[n - 1]["baseline"].as_u64().unwrap() as usize;
    let close = |x: f64, y: f64| assert!((x - y).abs() < 1e-8, "{x} vs {y}");
    for (i, row) in last.iter().enumerate() {
        assert_eq!(row["paired_se"], row["difference_se"][base]);
        assert_eq!(row["difference_loo"][i], json!([0., 0.]));
        for (j, other) in last.iter().enumerate() {
            // Reconstruct each paired payoff from the successive prefix
            // means. Recompute every deletion directly, independently of
            // the streaming min/max and variance accumulators.
            let mut previous = 0.;
            let draws = reports
                .iter()
                .enumerate()
                .map(|(k, report)| {
                    let ev = |a: usize| rows(report)[a]["ev"].as_f64().unwrap();
                    let total = (k + 1) as f64 * (ev(i) - ev(j));
                    let result = total - previous;
                    previous = total;
                    result
                })
                .collect::<Vec<_>>();
            let avg = draws.iter().sum::<f64>() / n as f64;
            let se = (draws.iter().map(|v| (v - avg).powi(2)).sum::<f64>() / ((n - 1) * n) as f64)
                .sqrt();
            let mut deleted = (0..n)
                .map(|skip| {
                    draws
                        .iter()
                        .enumerate()
                        .filter_map(|(k, d)| (k != skip).then_some(*d))
                        .sum::<f64>()
                        / (n - 1) as f64
                })
                .collect::<Vec<_>>();
            deleted.sort_by(f64::total_cmp);
            assert_eq!(row["difference_se"][j], other["difference_se"][i]);
            close(row["difference_se"][j].as_f64().unwrap(), se);
            for k in 0..2 {
                let v = row["difference_loo"][j][k].as_f64().unwrap();
                close(v, -other["difference_loo"][i][1 - k].as_f64().unwrap());
                close(v, deleted[k * (n - 1)]);
            }
        }
    }
}
