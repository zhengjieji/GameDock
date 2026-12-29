use super::*;
use std::time::Instant;

// Independent reference: enumerate all legal pairs of private hands and
// multiply the two prior weights by each visited player's policy in order.
fn check_against_projection(
    viewer: &Viewer,
    row: &Value,
    prefix: &[String],
    path: &[usize],
) -> f64 {
    let mut cards = prefix.to_vec();
    let board = row["board"].as_array().unwrap();
    cards.push(board.last().unwrap().as_str().unwrap().into());
    let projection = viewer.project(&cards).unwrap();
    let mut target = &projection["nodes"][0];
    let mut line = Vec::new();
    for &idx in path {
        line.push((target, idx));
        let edge = &target["actions"][idx];
        let child = edge["child"]
            .as_u64()
            .or_else(|| edge["runouts"][0]["child"].as_u64())
            .unwrap();
        target = &projection["nodes"][child as usize];
    }
    for key in ["actor", "pot", "board", "source_id", "combos"] {
        assert_eq!(row[key], target[key], "{key} on {cards:?}");
    }
    let field = if board.len() == 4 {
        "turn_quality"
    } else {
        "river_quality"
    };
    assert!(row["response"].is_object());
    assert_eq!(row["response"], projection[field][target["id"].to_string()]);
    let actions: Vec<_> = target["actions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|edge| json!({"label":edge["label"],"to":edge["to"]}))
        .collect();
    assert_eq!(row["actions"], Value::Array(actions));
    let available =
        |hand: &crate::cards::Combo| hand.ids.iter().all(|&c| !board.contains(&json!(name(c))));
    let mut mass = 0.;
    for left in &viewer.deck.hands[0] {
        for right in &viewer.deck.hands[1] {
            if !available(left)
                || !available(right)
                || left.ids.iter().any(|c| right.ids.contains(c))
            {
                continue;
            }
            let mut value = left.weight * right.weight;
            for &(node, idx) in &line {
                let hand = if node["actor"] == "oop" { left } else { right };
                let combo = node["combos"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|combo| combo["combo"] == hand.label)
                    .unwrap();
                value *= combo["strategy"][idx].as_f64().unwrap();
            }
            mass += value;
        }
    }
    mass
}

#[test]
fn all_cards_preserve_combo_values_and_condition_on_both_players() {
    let q = json!({"board":["Js","8h","4c"],
      "oop":[{"combo":"AsAh","weight":0.3},{"combo":"QsQd","weight":0.7},"JcJd"],
      "ip":["AsKc","ThTc","KsKc"],"pot":11,"stack":9,"min_bet":2,
      "bets":[50],"iterations":3,"threads":3,"collect_curve":true,"root_only":true,
      "locks":[{"node":0,"combo":"AsAh","strategy":[0.25,0.75]},
               {"node":2,"combo":"QsQd","strategy":[0.7,0.3]}]});
    let v = indexed(&q);
    let bytes = v.seek_bytes(&q).unwrap();
    for (prefix, path) in [
        (vec![], vec![0, 0]),
        (vec![], vec![0, 0, 0]),
        (vec!["7h".to_owned()], vec![0, 0, 1, 1, 1]),
    ] {
        let start = Instant::now();
        let report = sweep_seek(
            &mut Stream::new(&v.file.data),
            &bytes,
            &q,
            Profile::Standard,
            &prefix,
            &path,
        )
        .unwrap();
        let seek = start.elapsed();
        let start = Instant::now();
        let in_memory = v.sweep(&prefix, &path).unwrap();
        let memory = start.elapsed();
        assert_eq!(report.result, in_memory);
        assert_eq!(report.result["path"], json!(path));
        assert_eq!(report.result["export_runout"], json!(prefix));
        assert_eq!(report.result["iterations"], 3);
        assert_eq!(report.result["oop_ev"], v.summary["oop_ev"]);
        assert_eq!(report.result["ip_ev"], v.summary["ip_ev"]);
        assert!(report.result.get("river_quality").is_none());
        assert!(report.result.get("turn_quality").is_none());
        assert!(report.result.get("flop_quality").is_none());
        let nodes = report.result["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 49 - prefix.len());
        assert_eq!(report.spans, 2 + if prefix.is_empty() { 49 } else { 1 });
        assert!(report.read_bytes < v.file.data.len());
        let start = Instant::now();
        let masses: Vec<_> = nodes
            .iter()
            .map(|n| check_against_projection(&v, n, &prefix, &path))
            .collect();
        eprintln!(
            "{path:?}, {} cards, seek {seek:?} ({} spans, {} / {} RRCP bytes), viewer {memory:?}, individual projections + pair oracle {:?}",
            nodes.len(), report.spans, report.read_bytes, v.file.data.len(), start.elapsed(),
        );
        let sum: f64 = masses.iter().sum();
        assert!(sum > 0.);
        let mut seen = std::collections::HashSet::new();
        for (id, (node, reference)) in nodes.iter().zip(masses).enumerate() {
            assert_eq!(node["id"], id);
            assert!(seen.insert(node["board"].as_array().unwrap().last().unwrap()));
            assert!((node["weight"].as_f64().unwrap() - reference / sum).abs() < 1e-13);
        }
        if path.len() == 2 {
            assert!(nodes[0]["combos"]
                .as_array()
                .unwrap()
                .iter()
                .any(|h| h["locked"] == true));
        }
    }
}

#[test]
fn output_budget_is_checked_for_the_requested_decision_only() {
    // Each of 800 holdings survives on 44 of the 46 possible rivers. This
    // fits without responses, but the extra row per hand exceeds 50 MB.
    use crate::tree::{export_limit, output_bytes};
    let mut oop = Vec::new();
    for a in 0..46 {
        for b in a + 1..46 {
            oop.push(format!("{}{}", name(a), name(b)));
        }
    }
    oop.truncate(800);
    let limit = export_limit(Profile::Standard) as u64;
    let profile = 46 * (1080 + 2 * 900) + 44 * oop.len() * (1080 + 2 * 72);
    assert!((profile as u64) < limit);
    assert!(output_bytes(2, 46, 44 * oop.len(), 0) > limit);
    let q = json!({"board":["Ac","Ad","Ah","As"],"oop":oop,"ip":["KhKs"],
                   "pot":11,"stack":9,"bets":[50],"iterations":1,"root_only":true});
    let v = indexed(&q);
    let err = v.sweep(&[], &[0, 0]).unwrap_err();
    assert!(err.starts_with("Node output exceeds budget"));
    let report = v.sweep(&[], &[0, 0, 0]).unwrap();
    assert_eq!(report["exported_nodes"], 46);
}

#[test]
fn tiny_or_unreachable_turn_line_keeps_conditional_response_and_private_path() {
    let run = |p: f64| {
        let q = json!({"board":["Js","8h","4c"],"oop":["AsAh"],"ip":["ThTc"],
            "pot":11,"stack":5,"bets":[50],"iterations":1,"root_only":true,
            "locks":[{"node":0,"combo":"AsAh","strategy":[p,1.-p]},
                     {"node":1,"combo":"ThTc","strategy":[p,1.-p]}]});
        let v = indexed(&q);
        v.sweep(&[], &[0, 0]).unwrap()
    };
    let baseline = run(0.5);
    let rare = run(1e-180);
    let absent = run(0.);
    let nodes = baseline["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 45);
    for (id, node) in nodes.iter().enumerate() {
        let response = &rare["nodes"][id]["response"];
        assert_eq!(response["board"], node["board"]);
        assert_eq!(response["rows"][0][1], 1e-180);
        for key in ["oop_gain", "ip_gain"] {
            let diff = response[key].as_f64().unwrap() - node["response"][key].as_f64().unwrap();
            assert!(diff.abs() < 1e-10);
            assert!(absent["nodes"][id]["response"][key].is_null());
        }
        for j in 2..4 {
            let diff = response["rows"][0][j].as_f64().unwrap()
                - node["response"]["rows"][0][j].as_f64().unwrap();
            assert!(diff.abs() < 1e-10);
        }
        assert_eq!(absent["nodes"][id]["response"]["rows"], json!([null]));
        assert_eq!(absent["nodes"][id]["weight"], 0.);
        assert_eq!(rare["nodes"][id]["weight"], 1. / 45.);
    }
}

#[test]
fn blocked_boards_are_omitted_and_impossible_lines_have_no_weight() {
    for frequency in [0., 1e-180] {
        let q = json!({"board":["Js","8h","4c","7c"],
            "oop":["AsAh"],"ip":["ThTc"],"pot":11,"stack":9,"bets":[50],"iterations":1,
            "locks":[{"node":0,"combo":"AsAh","strategy":[frequency,1.]},
                     {"node":1,"combo":"ThTc","strategy":[frequency,1.]}]});
        let v = indexed(&q);
        let bytes = v.seek_bytes(&q).unwrap();
        let result = sweep_seek(
            &mut Stream::new(&v.file.data),
            &bytes,
            &q,
            Profile::Standard,
            &[],
            &[0, 0],
        )
        .unwrap();
        assert_eq!(result.spans, 46);
        let nodes = result.result["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 44);
        for n in nodes {
            assert!(!["As", "Ah", "Th", "Tc"].contains(&n["board"][4].as_str().unwrap()));
            let hand = &n["combos"][0];
            if frequency == 0. {
                assert_eq!(n["weight"], 0.);
                assert_eq!(hand["reach"], 0.);
                assert!(hand["ev"].is_null());
                assert_eq!(n["response"]["rows"], json!([null]));
                assert!(n["response"]["oop_gain"].is_null());
                assert!(n["response"]["ip_gain"].is_null());
                assert!(hand["action_ev"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(Value::is_null));
            } else {
                assert_eq!(n["weight"], 1. / 44.);
                assert_eq!(hand["reach"], 1.);
                assert!(hand["ev"].is_number());
                assert_eq!(n["response"]["rows"][0][1], frequency);
                assert!(n["response"]["oop_gain"].is_number());
                assert!(n["response"]["ip_gain"].is_number());
            }
        }
    }
}

#[test]
fn board_is_preserved_when_only_compatible_hand_would_never_take_the_line() {
    let q = json!({"board":["Js","8h","4c","7c"],
        "oop":["AsAh","QsQh"],"ip":["ThTc"],"pot":11,"stack":9,"bets":[50],"iterations":1,
        "locks":[{"node":0,"combo":"AsAh","strategy":[1.,0.]},
                 {"node":0,"combo":"QsQh","strategy":[0.,1.]},
                 {"node":1,"combo":"ThTc","strategy":[1.,0.]}]});
    let v = indexed(&q);
    let report = v.sweep(&[], &[0, 0]).unwrap();
    let nodes = report["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 46);
    let mut impossible = 0;
    for n in nodes {
        if n["board"][4] == "As" || n["board"][4] == "Ah" {
            impossible += 1;
            assert_eq!(n["weight"], 0.);
            assert_eq!(n["combos"][0]["combo"], "QsQh");
            assert!(n["combos"][0]["ev"].is_null());
        } else {
            assert_eq!(n["weight"], 1. / 44.);
        }
    }
    assert_eq!(impossible, 2);
}

#[test]
fn invalid_routes_reject_terminals_unknown_indices_and_wrong_streets() {
    let (q, v) = fixture();
    let bytes = v.seek_bytes(&q).unwrap();
    for (prefix, path) in [
        (vec![], vec![]),
        (vec![], vec![0]),
        (vec![], vec![0, 0, usize::MAX]),
        (vec![], vec![1, 0]),
        (vec![], vec![0, 0, 0, 0]),
        (vec!["7h".into()], vec![0, 0]),
        (vec!["7h".into(), "8c".into()], vec![0, 0, 0, 0]),
    ] {
        let err = v.sweep(&prefix, &path).unwrap_err();
        assert!(err.starts_with("Invalid sweep path"), "{err}");
        assert_eq!(
            sweep_seek(
                &mut Stream::new(&v.file.data),
                &bytes,
                &q,
                Profile::Standard,
                &prefix,
                &path
            )
            .err()
            .unwrap(),
            err
        );
    }
    assert!(v.sweep(&["Js".into()], &[0, 0, 0, 0]).is_err());
}

#[test]
fn corrupt_requested_branch_fails_without_reading_unrelated_branches() {
    let (q, v) = fixture();
    let bytes = v.seek_bytes(&q).unwrap();
    let (_, first, _) = v.file.index.records().next().unwrap();
    let mut damaged = v.file.data.to_vec();
    damaged[first.start] ^= 1;
    let run = |path: &[usize]| {
        sweep_seek(
            &mut Stream::new(&damaged),
            &bytes,
            &q,
            Profile::Standard,
            &[],
            path,
        )
    };
    assert!(run(&[0, 0]).is_err());
    assert_eq!(run(&[1, 1]).unwrap().result, v.sweep(&[], &[1, 1]).unwrap());
}
