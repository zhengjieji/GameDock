//! Public contract for the paired opponent-call review.
use arena_bots::{explain_actions, review_actions, review_responses, review_sizing};
use arena_core::{Hand, Stakes, StudyAction};
use rand::{rngs::StdRng, SeedableRng};
use serde_json::Value;

fn heads_up() -> Hand {
    let mut hand =
        Hand::with_rng(vec![180, 130], 0, 2, 5, &mut StdRng::seed_from_u64(7310)).unwrap();
    hand.act(0, "call", 0).unwrap();
    hand.act(1, "check", 0).unwrap();
    hand
}

fn check(mut observed: Value, mut original: Value, n: usize) -> Value {
    let response = observed
        .as_object_mut()
        .unwrap()
        .remove("response_check")
        .unwrap();
    for row in [&mut original, &mut observed] {
        row.as_object_mut().unwrap().remove("elapsed_ms");
    }
    assert_eq!(original, observed);
    assert_eq!(original["samples"], n);
    assert_eq!(response["samples"], n);
    assert_eq!(response["seed"], original["seed"]);
    assert_eq!(response["method"], "paired_call_thresholds");
    assert_eq!(response["profiles"].as_array().unwrap().len(), 3);
    let actions = original["actions"].as_array().unwrap();
    for (p, rule) in ["base", "price", "guarded"].iter().enumerate() {
        let profile = &response["profiles"][p];
        assert_eq!(profile["rule"], *rule);
        let rows = profile["actions"].as_array().unwrap();
        assert_eq!(rows.len(), actions.len());
        for (i, row) in rows.iter().enumerate() {
            let before = &actions[i];
            for field in ["action", "to"] {
                assert_eq!(row[field], before[field]);
            }
            assert_eq!(
                row["shift"],
                row["ev"].as_f64().unwrap() - before["ev"].as_f64().unwrap()
            );
            assert!(row["shift_se"].as_f64().unwrap() >= 0.);
            let replies = &row["replies"];
            let total: u64 = ["none", "check", "fold", "call", "raise"]
                .iter()
                .map(|k| replies[*k].as_u64().unwrap())
                .sum();
            assert_eq!(total, n as u64);
            if p == 0 {
                for field in ["ev", "se", "difference_se", "difference_loo"] {
                    assert_eq!(row[field], before[field]);
                }
                assert_eq!(row["shift_se"], 0.);
                if let Some(explanation) = original.get("explanation") {
                    for branch in explanation["responses"][i]["branches"].as_array().unwrap() {
                        assert_eq!(
                            replies[branch["response"].as_str().unwrap()],
                            branch["count"]
                        );
                    }
                }
            }
            for (j, other) in rows.iter().enumerate() {
                assert_eq!(row["difference_se"][j], other["difference_se"][i]);
                for k in 0..2 {
                    assert_eq!(
                        row["difference_loo"][j][k],
                        -other["difference_loo"][i][1 - k].as_f64().unwrap()
                    );
                }
            }
        }
    }
    response
}

#[test]
fn all_streets_preserve_v2_exact_sizes_and_ignore_hidden_cards() {
    let mut h = heads_up();
    for street in 3..=5 {
        let actor = h.actor().unwrap();
        assert_eq!(h.decision(actor).unwrap().board.len(), street);
        let before = h.view(actor);
        let amounts = [17, 17, 23];
        let run = |hand, explain| {
            review_responses(hand, actor, 6097, 2000, 12, &amounts, explain, false).unwrap()
        };
        let base = review_actions(&h, actor, 6097, 2000, 12, &amounts).unwrap();
        let response = check(run(&h, false), base, 12);
        let hidden = h
            .sample_for(actor, &mut StdRng::seed_from_u64(920))
            .unwrap();
        let detail = explain_actions(&h, actor, 6097, 2000, 12, &amounts).unwrap();
        assert_eq!(response, check(run(&hidden, true), detail, 12));
        for profile in response["profiles"].as_array().unwrap() {
            for amount in [17, 23] {
                assert_eq!(
                    profile["actions"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter(|r| r["to"] == amount)
                        .count(),
                    1
                );
            }
        }
        assert_eq!(before, h.view(actor));
        h.act(actor, "check", 0).unwrap();
        h.act(1 - actor, "check", 0).unwrap();
    }
}

#[test]
fn pilot_is_original_v2_and_never_enters_response_counts() {
    let mut h = heads_up();
    for actor in [1, 0, 1, 0] {
        h.act(actor, "check", 0).unwrap();
    }
    let initial = review_sizing(&h, 1, 921, 2000, 128, &[9], false).unwrap();
    assert!(!initial["sizing"]["rounds"].as_array().unwrap().is_empty());
    let observed = review_responses(&h, 1, 921, 2000, 128, &[9], false, true).unwrap();
    check(observed, initial, 128);
}

#[test]
fn capped_call_protects_a_split_and_refunds_the_excess() {
    let history = [0, 1, 1, 0, 1, 0, 1]
        .into_iter()
        .enumerate()
        .map(|(i, seat)| StudyAction {
            seat,
            action: if i == 0 { "call" } else { "check" }.into(),
            to: 0,
        })
        .collect::<Vec<_>>();
    let hand = Hand::from_study(
        vec![1000, 30],
        0,
        Stakes {
            sb: 2,
            bb: 5,
            rake_bps: 500,
            rake_cap: 3,
            ante: 0,
        },
        0,
        [0, 1],
        &[51, 47, 43, 39, 35],
        &history,
    )
    .unwrap();
    let report = review_responses(&hand, 0, 519, 2000, 12, &[25, 400], false, false).unwrap();
    for profile in report["response_check"]["profiles"].as_array().unwrap() {
        let actions = profile["actions"].as_array().unwrap();
        for total in [25, 400, 995] {
            let row = actions
                .iter()
                .find(|row| {
                    if total == 995 {
                        row["action"] == "all_in"
                    } else {
                        row["to"] == total
                    }
                })
                .unwrap();
            // Pot of 60, less 3 rake, split 28+29 with the odd chip left
            // of the button. Only 25 new chips can be matched.
            assert_eq!(row["ev"], 3.);
            assert_eq!(row["replies"]["call"], 12);
            assert_eq!(row["shift_se"], 0.);
        }
    }
}

#[test]
fn invalid_amounts_preflop_and_insufficient_samples_are_not_presented_as_checks() {
    let h = Hand::with_rng(vec![180, 130], 0, 2, 5, &mut StdRng::seed_from_u64(10)).unwrap();
    assert!(review_responses(&h, 0, 1, 2000, 8, &[], false, false).is_err());
    let h = heads_up();
    for bad in [&[4][..], &[7, 126][..], &[11; 9][..]] {
        assert!(review_responses(&h, 1, 1, 2000, 8, bad, true, false).is_err());
    }
    let report = review_responses(&h, 1, 1, 2000, 7, &[7], true, false).unwrap();
    assert_eq!(report["samples"], 7);
    assert_eq!(report["review_ready"], false);
    assert!(report.get("response_check").is_none());
    assert!(report.get("explanation").is_none());
}
