use super::*;

mod exact_streets;
mod incremental;
mod rake;
mod showdown;

// Exercise the full, unindexed reference path even without an external file.
// Print timing and tree counts, never the hands, file path or cards.
#[test]
fn measure_full_checkpoint_view() {
    let fixture = std::env::var_os("POKERLAB_PROFILE_VIEW");
    let small = fixture.is_none().then(|| snapshot(&turn_input(), 7));
    use std::time::Instant;
    let mut marks = json!({});
    let mut previous = Instant::now();
    let mut lap = |stage: &str| {
        marks[stage] = json!(previous.elapsed().as_secs_f64());
        previous = Instant::now();
    };
    let data = small.unwrap_or_else(|| std::fs::read(fixture.unwrap()).unwrap());
    lap("disk");
    let saved = checkpoint::Saved::decode(&data, Profile::HighMemory).unwrap();
    let mut input = saved.input().clone();
    input["iterations"] = json!(saved.completed());
    input["root_only"] = json!(false);
    input["export_runout"] = serde_json::from_str(
        &std::env::var("POKERLAB_PROFILE_CARDS").unwrap_or_else(|_| "[]".into()),
    )
    .unwrap();
    let mut cfg = Config::deserialize(&input).unwrap();
    cfg.high_memory = true;
    cfg.validate().unwrap();
    lap("checksum");
    let deck = Deck::new(&cfg).unwrap();
    lap("deck");
    let mut builder = Builder {
        cfg: &cfg,
        deck: &deck,
        budget: Default::default(),
        progress: &mut |_, _| true,
    };
    let mut root = builder.build(saved.completed(), false).unwrap();
    let budget = builder.budget;
    locks::apply(&cfg.locks, &deck, &mut root).unwrap();
    lap("tree");
    saved.restore(&mut root, &cfg).unwrap();
    lap("restore");
    let size = std::thread::scope(|scope| {
        let pool = Workers::new(scope, &deck, budget.depth, cfg.threads).unwrap();
        let mut runner = Runner::new(&deck, budget.depth, &pool);
        let gap = runner.gap(&mut root);
        assert!(gap.is_finite() && gap >= 0.0);
        lap("best_response");
        runner.projected = budget.projected;
        runner.output = vec![Value::Null; budget.exported_nodes];
        let a = runner.run(&mut root, 0, Pass::Profile);
        let b = runner.run(&mut root, 1, Pass::Profile);
        assert!((a + b).abs() <= 1e-7 * cfg.pot as f64);
        assert!(runner.output.iter().all(Value::is_object));
        lap("profile");
        let size = serde_json::to_vec(&runner.output).unwrap().len();
        lap("json");
        size
    });
    println!(
        "View trace {}",
        json!({"seconds":marks,"bytes":size,"cells":budget.cells,"nodes":budget.nodes,"exported":budget.exported_nodes})
    );
}

fn polar() -> Value {
    json!({"board":["Ac","Ah","Kc","Kd","2d"],"oop":["AsAd","3c4c"],"ip":["KsKh"],
           "pot":100,"stack":100,"bets":[100],"iterations":2000})
}
mod flop_quality;
mod river_quality;
mod turn_quality;
fn num(x: &Value) -> f64 {
    x.as_f64().unwrap()
}
fn close(a: f64, b: f64) {
    assert!((a - b).abs() < 1e-7, "{a} != {b}");
}

#[test]
fn polar_value_and_mixed_actions() {
    let result = solve(&polar()).unwrap();
    assert!((num(&result["oop_ev"]) - 75.0).abs() < 0.1);
    assert!(num(&result["gap"]) < 0.2);
    close(num(&result["oop_ev"]) + num(&result["ip_ev"]), 100.0);
    let nodes = result["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 4);
    for (id, node) in nodes.iter().enumerate() {
        assert_eq!(id, node["id"].as_u64().unwrap() as usize);
        for row in node["combos"].as_array().unwrap() {
            let probabilities = row["strategy"].as_array().unwrap();
            close(probabilities.iter().map(num).sum(), 1.0);
            let values = row["action_ev"].as_array().unwrap();
            if num(&row["reach"]) > 0.0 {
                close(
                    probabilities
                        .iter()
                        .zip(values)
                        .map(|(p, v)| num(p) * num(v))
                        .sum(),
                    num(&row["ev"]),
                );
            }
        }
    }
    let bluff = &nodes[0]["combos"][1];
    assert!((num(&bluff["strategy"][1]) - 0.5).abs() < 0.02);
}

#[test]
fn weighted_joint_normalization_and_identical_combo_removal() {
    let mut cfg = polar();
    cfg["oop"] = json!([{"combo":"AsAd","weight":2},"3c4c"]);
    cfg["ip"] = json!([{"combo":"AdAs","weight":3},"KsKh"]);
    cfg["bets"] = json!([]);
    cfg["target_gap"] = json!(0.0);
    let result = solve(&cfg).unwrap();
    // Three compatible pairs with weights 2, 3, 1. Only the first wins for OOP.
    assert_eq!(result["pairs"], 3);
    close(num(&result["oop_ev"]), 100.0 / 3.0);
    close(num(&result["nodes"][0]["combos"][0]["reach"]), 1.0 / 3.0);
    close(num(&result["nodes"][1]["combos"][0]["reach"]), 0.5);
    close(num(&result["gap"]), 0.0);
    assert_eq!(result["iterations"], 25);
}

#[test]
fn rare_unblocked_pairs_preserve_chip_values() {
    let cfg = json!({
        "board":["2c","3d","4s","9d","Th"],
        "oop":["AsAh",{"combo":"QcQd","weight":2e-12}],
        "ip":["AsKd",{"combo":"8s8d","weight":5e-12}],
        "pot":100,"stack":100,"bets":[],"iterations":1
    });
    // The two common holdings clash. OOP wins every remaining pairing.
    let result = solve(&cfg).unwrap();
    assert_eq!(result["pairs"], 3);
    close(num(&result["oop_ev"]), 100.0);
    close(num(&result["ip_ev"]), 0.0);
    close(num(&result["gap"]), 0.0);
    for (seat, expected_reach, expected_ev) in [(0usize, 5.0 / 7.0, 100.0), (1, 2.0 / 7.0, 0.0)] {
        let combos = result["nodes"][seat]["combos"].as_array().unwrap();
        close(num(&combos[0]["reach"]), expected_reach);
        for row in combos {
            close(num(&row["ev"]), expected_ev);
        }
    }
}

#[test]
fn curve_records_checkpoints_without_changing_solution() {
    let mut cfg = polar();
    cfg["iterations"] = json!(212);
    let reference = solve(&cfg).unwrap();
    assert!(reference.get("curve").is_none());
    cfg["collect_curve"] = json!(true);
    let mut output = solve(&cfg).unwrap();
    let curve = output.as_object_mut().unwrap().remove("curve").unwrap();
    assert_eq!(reference, output);
    let points = curve.as_array().unwrap();
    let steps: Vec<_> = points
        .iter()
        .map(|p| p["iterations"].as_u64().unwrap())
        .collect();
    assert_eq!(steps, [25, 50, 100, 200, 212]);
    assert_eq!(points.last().unwrap()["gap"], output["gap"]);
    assert_eq!(
        points.last().unwrap()["mean_gap_pct"],
        output["mean_gap_pct"]
    );

    cfg["target_gap"] = json!(500);
    cfg["root_only"] = json!(true);
    let stopped = solve(&cfg).unwrap();
    assert_eq!(stopped["curve"].as_array().unwrap().len(), 1);
    assert_eq!(stopped["curve"][0]["iterations"], 25);
    assert_eq!(stopped["curve"][0]["gap"], stopped["gap"]);

    cfg["iterations"] = json!(7);
    let short = solve(&cfg).unwrap();
    assert_eq!(short["curve"][0]["iterations"], 7);
}

#[test]
fn enumerate_two_streets_and_all_in_runouts() {
    let mut cfg = json!({"board":["Ac","Ah","2s"],"oop":["AsAd"],"ip":["3c4c"],
                       "pot":990,"stack":990,"bets":[],"iterations":1,"root_only":true});
    // Only the unordered {2c,5c} runout completes a straight flush against quad aces.
    let result = solve(&cfg).unwrap();
    close(num(&result["oop_ev"]), 989.0);
    assert_eq!(result["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(result["node_count"], 2 * (1 + 45 + 45 * 44));
    let deck = Deck::new(&Config::deserialize(&cfg).unwrap()).unwrap();
    let mut score = [0.0];
    deck.showdown(0, 0, &[1.0], 990.0, &mut score);
    close(score[0], 988.0);
    cfg["board"] = json!(["Ac", "Ah", "2s", "2c"]);
    cfg["pot"] = json!(44);
    cfg["root_only"] = json!(false);
    let out = solve(&cfg).unwrap();
    close(num(&out["oop_ev"]), 43.0);
    let draws = out["nodes"][1]["actions"][0]["runouts"].as_array().unwrap();
    assert_eq!(draws.len(), 44);
    let river = draws.iter().find(|d| d["card"] == "5c").unwrap()["child"]
        .as_u64()
        .unwrap();
    close(num(&out["nodes"][river as usize]["combos"][0]["ev"]), 0.0);
}

#[test]
fn raises_use_pot_after_call_and_reset_per_street() {
    let mut cfg = polar();
    cfg["stack"] = json!(1000);
    cfg["bets"] = json!([50, 100, 50]);
    cfg["raises"] = json!([100]);
    cfg["max_raises"] = json!(2);
    cfg["iterations"] = json!(3);
    let out = solve(&cfg).unwrap();
    let nodes = out["nodes"].as_array().unwrap();
    let child =
        |node: usize, idx: usize| nodes[node]["actions"][idx]["child"].as_u64().unwrap() as usize;
    assert_eq!(nodes[0]["actions"].as_array().unwrap().len(), 3);
    let after_bet = child(0, 1);
    assert_eq!(nodes[after_bet]["actions"][2]["to"], 250);
    let after_raise = child(after_bet, 2);
    assert_eq!(nodes[after_raise]["actions"][2]["to"], 850);
    assert_eq!(
        nodes[child(after_raise, 2)]["actions"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    close(num(&out["oop_ev"]) + num(&out["ip_ev"]), 100.0);
}

#[test]
fn dcfr_reaches_polar_solution_and_differs_from_default() {
    let mut cfg = polar();
    let reference = solve(&cfg).unwrap();
    assert_eq!(reference["algorithm"], "cfr_plus");
    assert_eq!(reference["lock_count"], 0);
    cfg["algorithm"] = json!("dcfr");
    let solved = solve(&cfg).unwrap();
    assert_eq!(solved["algorithm"], "dcfr");
    assert_ne!(reference["nodes"], solved["nodes"]);
    assert!((num(&solved["oop_ev"]) - 75.0).abs() < 0.1);
    assert!(num(&solved["gap"]) < 0.2);
    assert!((num(&solved["nodes"][0]["combos"][1]["strategy"][1]) - 0.5).abs() < 0.02);
}

#[test]
fn dcfr_uses_discounted_signed_regrets_and_quadratic_average() {
    let Pass::Train {
        weight,
        positive,
        negative,
    } = Pass::training(4, Algorithm::Dcfr)
    else {
        panic!("missing training pass");
    };
    close(weight, 16.0);
    close(positive, 8.0 / 9.0);
    close(negative, 0.5);

    // At t=1 the winning holding checks half the time. Against a locked
    // check-back/call policy it always bets from t=2 onward.
    let mut cfg = polar();
    cfg["iterations"] = json!(2);
    cfg["threads"] = json!(4);
    cfg["locks"] = json!([
        {"node":1,"combo":"KsKh","strategy":[1,0]},
        {"node":3,"combo":"KsKh","strategy":[0,1]}
    ]);
    for (alg, expected) in [("cfr_plus", 0.5 / 3.0), ("dcfr", 0.5 / 5.0)] {
        cfg["algorithm"] = json!(alg);
        let out = solve(&cfg).unwrap();
        assert_eq!(out["threads"], 1);
        close(num(&out["nodes"][0]["combos"][0]["strategy"][0]), expected);
    }
}

#[test]
fn locked_mixture_constrains_training_profile_and_best_response() {
    // IP checks behind or always calls. AA makes 100 by checking and 200
    // by betting; 43 makes 0 and -100. The deliberately suboptimal mixes
    // have values 125 and -40. Every decision on the path is constrained.
    let mut cfg = polar();
    cfg["iterations"] = json!(55);
    cfg["collect_curve"] = json!(true);
    cfg["locks"] = json!([
        {"node":0,"combo":"AdAs","strategy":[0.75,0.25]},
        {"node":0,"combo":"3c4c","strategy":[0.6,0.4]},
        {"node":1,"combo":"KsKh","strategy":[1,0]},
        {"node":3,"combo":"KsKh","strategy":[0,1]}
    ]);
    for alg in ["cfr_plus", "dcfr"] {
        cfg["algorithm"] = json!(alg);
        let out = solve(&cfg).unwrap();
        assert_eq!(out["lock_count"], 4);
        let root = &out["nodes"][0]["combos"];
        assert_eq!(root[0]["locked"], true);
        assert_eq!(root[0]["strategy"], json!([0.75, 0.25]));
        assert_eq!(out["nodes"][2]["combos"][0]["locked"], false);
        close(num(&root[0]["action_ev"][0]), 100.0);
        close(num(&root[0]["action_ev"][1]), 200.0);
        close(num(&root[0]["ev"]), 125.0);
        close(num(&root[1]["ev"]), -40.0);
        close(num(&out["oop_ev"]), 42.5);
        close(num(&out["ip_ev"]), 57.5);
        close(num(&out["gap"]), 0.0);
        for point in out["curve"].as_array().unwrap() {
            close(num(&point["gap"]), 0.0);
        }
    }
}

#[test]
fn opponents_learn_to_respond_to_locks() {
    // Only quads bet. The opponent must learn to fold to that line.
    let mut cfg = polar();
    cfg["iterations"] = json!(100);
    cfg["locks"] = json!([
        {"node":0,"combo":"AsAd","strategy":[0,1]},
        {"node":0,"combo":"3c4c","strategy":[1,0]}
    ]);
    let result = solve(&cfg).unwrap();
    let response = &result["nodes"][3]["combos"][0];
    assert_eq!(response["locked"], false);
    assert!(num(&response["strategy"][0]) > 0.99);
    close(num(&response["action_ev"][1]), -100.0);
    cfg["root_only"] = json!(true);
    let compact = solve(&cfg).unwrap();
    assert_eq!(compact["nodes"][0]["combos"], result["nodes"][0]["combos"]);
    assert_eq!(compact["gap"], result["gap"]);
}

#[test]
fn invalid_options_and_locks_are_not_ignored() {
    for (key, bad) in [
        ("algorithm", json!("random")),
        ("threads", json!(0)),
        ("threads", json!(9)),
        ("locks", json!([{"node":8,"combo":"AsAd","strategy":[0,1]}])),
        ("locks", json!([{"node":0,"combo":"KsKh","strategy":[0,1]}])),
        (
            "locks",
            json!([{"node":0,"combo":"AsAd","strategy":[0.1,0.8]}]),
        ),
        (
            "locks",
            json!([{"node":0,"combo":"AsAd","strategy":[-0.5,1.5]}]),
        ),
        ("locks", json!([{"node":0,"combo":"AsAd","strategy":[1]}])),
        (
            "locks",
            json!([{"node":0,"combo":"AsAd","strategy":[0,1],"ignored":1}]),
        ),
        (
            "locks",
            json!([{"node":0,"combo":"AsAd","strategy":[0,1]},{"node":0,"combo":"AdAs","strategy":[1,0]}]),
        ),
    ] {
        let mut cfg = polar();
        cfg[key] = bad;
        assert!(solve(&cfg).is_err(), "{cfg}");
    }
}

fn turn_input() -> Value {
    json!({"board":["As","Kd","2h","7s"],"oop":["AhAc","3c4c"],"ip":["KsKh","QdQh"],
        "pot":100,"stack":100,"bets":[50],"raises":[100],"max_raises":1,"iterations":7,
        "algorithm":"dcfr","locks":[{"node":0,"combo":"AhAc","strategy":[0.3,0.7]}]})
}

fn snapshot(cfg: &Value, at: usize) -> Vec<u8> {
    let mut data = vec![];
    let result = solve_with_checkpoint(cfg, None, |n, _, frame| {
        if n == at {
            data = frame.unwrap().encode().unwrap();
            return false;
        }
        true
    });
    assert_eq!(result.unwrap_err(), "Cancelled");
    data
}

#[test]
fn checkpoint_exact_continuation_after_cancel_with_locks_and_curve() {
    let mut cfg = turn_input();
    cfg["threads"] = json!(3);
    cfg["collect_curve"] = json!(true);
    cfg["iterations"] = json!(103);
    let seed = solve(&turn_input()).unwrap();
    let draws = seed["nodes"][1]["actions"][0]["runouts"]
        .as_array()
        .unwrap();
    let id = draws.iter().find(|r| r["card"] == "Ah").unwrap()["child"].clone();
    cfg["locks"].as_array_mut().unwrap().push(json!({
        "node":id,"combo":"3c4c","strategy":[0.25,0.75]
    }));
    for alg in ["cfr_plus", "dcfr"] {
        cfg["algorithm"] = json!(alg);
        let reference = solve(&cfg).unwrap();
        let bytes = snapshot(&cfg, 38);
        let info = checkpoint::inspect(&bytes).unwrap();
        assert_eq!(info.iterations, 38);
        assert_eq!(info.input, cfg);
        assert_eq!(info.request, cfg);
        let mut steps = Vec::new();
        let resumed = solve_with_checkpoint(&info.input, Some(&bytes), |n, _, frame| {
            if frame.is_some() {
                steps.push(n);
            }
            true
        })
        .unwrap();
        assert_eq!(steps, (39..=103).collect::<Vec<_>>());
        assert_eq!(resumed["curve"], reference["curve"]);
        assert_eq!(resumed, reference);
        let cancelled = solve_with_checkpoint(&cfg, Some(&bytes), |n, _, _| n < 41);
        assert_eq!(cancelled.unwrap_err(), "Cancelled");
    }
}

#[test]
fn checkpoint_chain_across_unscheduled_final_evaluations() {
    let mut cfg = polar();
    cfg["collect_curve"] = json!(true);
    cfg["target_gap"] = json!(0.0);
    cfg["oop"] = json!([{"combo":"AsAd","weight":0.4123456789012345},"3c4c"]);
    let mut saved = None;
    for n in [7, 25, 47, 92, 153] {
        cfg["iterations"] = json!(n);
        let mut next = None;
        let continued = solve_with_checkpoint(&cfg, saved.as_deref(), |_, _, frame| {
            if let Some(frame) = frame.filter(|f| f.finished) {
                next = Some(frame.encode().unwrap());
            }
            true
        })
        .unwrap();
        assert_eq!(continued, solve(&cfg).unwrap());
        saved = next;
    }
    cfg["target_gap"] = json!(500);
    let reached = snapshot(&cfg, 25);
    assert!(checkpoint::inspect(&reached).unwrap().goal_met);
    assert!(solve_with_checkpoint(&cfg, Some(&reached), |_, _, _| true).is_err());
}

#[test]
fn checkpoint_backend_is_inherited_or_overridden_without_changing_the_tree() {
    // Auto uses CPU on this river; this also exercises switching on CI
    // without requiring either a driver or a GPU.
    let mut cfg = polar();
    cfg["collect_curve"] = json!(true);
    cfg["iterations"] = json!(17);
    cfg["export_runout"] = json!([]);
    let mut data = snapshot(&cfg, 17);
    let reference = solve(&cfg).unwrap();
    assert_eq!(
        leg_from_checkpoint(&data, &[]).unwrap()["nodes"],
        reference["nodes"]
    );
    for (n, backend, expected) in [
        (26, Some("auto"), "auto"),
        (31, None, "auto"),
        (37, Some("cpu"), "cpu"),
        (53, None, "cpu"),
    ] {
        let mut next = cfg.clone();
        next["iterations"] = json!(n);
        if let Some(selector) = backend {
            next["backend"] = json!(selector);
        }
        let start = checkpoint::inspect(&data).unwrap().iterations;
        let mut file = None;
        let mut steps = vec![];
        let resumed = solve_with_checkpoint(&next, Some(&data), |step, _, frame| {
            if let Some(frame) = frame {
                steps.push(step);
                if frame.finished {
                    file = Some(frame.encode().unwrap());
                }
            }
            true
        })
        .unwrap();
        assert_eq!(steps, (start + 1..=n).collect::<Vec<_>>());
        next["backend"] = json!(expected);
        assert_eq!(resumed, solve(&next).unwrap());
        data = file.unwrap();
        let info = checkpoint::inspect(&data).unwrap();
        assert_eq!(info.input, next);
        assert_eq!(info.request, next);
    }
    cfg["iterations"] = json!(54);
    for backend in [
        json!(null),
        json!(false),
        json!(""),
        json!("CPU"),
        json!("cpu "),
        json!({"cuda":null}),
    ] {
        cfg["backend"] = backend;
        assert!(solve_with_checkpoint(&cfg, Some(&data), |_, _, _| true).is_err());
    }
    cfg["backend"] = json!("auto");
    for (key, different) in [
        ("algorithm", json!("dcfr")),
        ("threads", json!(1)),
        ("locks", json!([])),
        ("target_gap", json!(1.0)),
        ("bets", json!([50])),
        ("root_only", json!(false)),
        ("large_tree", json!(true)),
    ] {
        let mut bad = cfg.clone();
        bad[key] = different;
        assert!(solve_with_checkpoint(&bad, Some(&data), |_, _, _| true).is_err());
    }
}

#[test]
fn checkpoint_rejects_corruption_typed_mismatches_and_stale_limits() {
    let cfg = polar();
    let bytes = snapshot(&cfg, 13);
    for at in [0, 8, 12, bytes.len() / 2, bytes.len() - 1] {
        let mut bad = bytes.clone();
        bad[at] ^= 1;
        assert!(checkpoint::inspect(&bad).is_err());
        assert!(solve_with_checkpoint(&cfg, Some(&bad), |_, _, _| true).is_err());
        assert!(checkpoint::inspect(&bytes[..at]).is_err());
    }
    for (field, value) in [
        ("algorithm", json!("dcfr")),
        ("iterations", json!(13)),
        ("iterations", json!(12)),
        ("pot", json!(101)),
        ("stack", json!(200)),
        ("oop", json!(["3c4c", "AsAd"])),
        ("locks", json!([{"node":0,"combo":"AsAd","strategy":[1,0]}])),
    ] {
        let mut different = cfg.clone();
        different[field] = value;
        assert!(solve_with_checkpoint(&different, Some(&bytes), |_, _, _| true).is_err());
    }
}

#[test]
fn checkpoint_sparse_flop_is_compressed_and_reproduces_full_solution() {
    let cfg = json!({"board":["As","Kd","2h"],"oop":["AhAc","3c4c"],"ip":["KsKh"],
        "pot":100,"stack":50,"bets":[50],"iterations":6,"root_only":true});
    let bytes = snapshot(&cfg, 3);
    let resumed = solve_with_checkpoint(&cfg, Some(&bytes), |_, _, _| true).unwrap();
    let full = solve(&cfg).unwrap();
    let nodes = full["node_count"].as_u64().unwrap() as usize;
    // Two decisions by each side per public board, two actions per row,
    // three private holdings. Compare against the two persistent f64s per cell.
    let raw = nodes * 3 * 2 * 8;
    assert!(bytes.len() < raw);
    assert_eq!(full, resumed);
}

#[test]
#[ignore = "requires an NVIDIA driver and compatible GPU"]
fn checkpoint_cuda_hardware_continuation() {
    for algorithm in ["cfr_plus", "dcfr"] {
        let mut cfg = turn_input();
        cfg["backend"] = json!("cuda");
        cfg["algorithm"] = json!(algorithm);
        cfg["iterations"] = json!(52);
        cfg["collect_curve"] = json!(true);
        let bytes = snapshot(&cfg, 33);
        let mut continued = solve_with_checkpoint(&cfg, Some(&bytes), |_, _, _| true).unwrap();
        let mut uninterrupted = solve(&cfg).unwrap();
        assert_eq!(continued["backend"], "cuda");
        assert_eq!(continued["gpu"]["iterations"], 19);
        assert_eq!(uninterrupted["gpu"]["iterations"], 52);
        eprintln!(
            "{} on {}: checkpoint {} bytes",
            algorithm,
            continued["gpu"]["device"],
            bytes.len()
        );
        // Device setup timings and readback counters describe this process.
        continued["gpu"] = Value::Null;
        uninterrupted["gpu"] = Value::Null;
        assert_eq!(continued, uninterrupted);
    }
}

#[test]
#[ignore = "requires an NVIDIA driver and compatible GPU"]
fn checkpoint_cuda_hardware_round_trip() {
    fn compare(actual: &Value, expected: &Value) {
        match (actual, expected) {
            (Value::Object(a), Value::Object(b)) => {
                assert_eq!(a.len(), b.len());
                for (k, v) in a {
                    compare(v, &b[k]);
                }
            }
            (Value::Array(a), Value::Array(b)) => {
                assert_eq!(a.len(), b.len());
                for (x, y) in a.iter().zip(b) {
                    compare(x, y);
                }
            }
            (a, b) if a.is_f64() && b.is_f64() => close(num(a), num(b)),
            _ => assert_eq!(actual, expected),
        }
    }

    for algorithm in ["cfr_plus", "dcfr"] {
        let mut cfg = turn_input();
        cfg["algorithm"] = json!(algorithm);
        cfg["collect_curve"] = json!(true);
        cfg["export_runout"] = json!(["Ts"]);
        cfg["iterations"] = json!(17);
        let mut archive = snapshot(&cfg, 17);
        for (start, end, backend) in [(17, 33, "cuda"), (33, 52, "cpu")] {
            cfg["iterations"] = json!(end);
            cfg["backend"] = json!(backend);
            let mut file = None;
            let mut continued = solve_with_checkpoint(&cfg, Some(&archive), |_, _, frame| {
                if let Some(frame) = frame.filter(|f| f.finished) {
                    file = Some(frame.encode().unwrap());
                }
                true
            })
            .unwrap();
            assert_eq!(continued["backend"], backend);
            if backend == "cuda" {
                assert_eq!(continued["gpu"]["iterations"], end - start);
            }
            archive = file.unwrap();
            assert_eq!(checkpoint::inspect(&archive).unwrap().input, cfg);
            // Compare every exported action, EV and curve point, allowing
            // small floating-point differences between CPU and CUDA.
            let mut cpu = cfg.clone();
            cpu["backend"] = json!("cpu");
            continued["backend"] = json!("cpu");
            continued["gpu"] = Value::Null;
            compare(&continued, &solve(&cpu).unwrap());
        }
    }
}

#[test]
fn checkpoint_metadata_preserves_precise_weights() {
    let mut cfg = polar();
    for i in 1..=64 {
        let weight = (i as f64 + 0.1) / 123.4;
        cfg["oop"] = json!([{"combo":"AsAd","weight":weight},"3c4c"]);
        let file = snapshot(&cfg, 2);
        assert_eq!(checkpoint::inspect(&file).unwrap().input, cfg);
    }
}

#[test]
fn deterministic_parallel_draws_with_deep_locks_and_cancellation() {
    let mut cfg = turn_input();
    let first = solve(&cfg).unwrap();
    let draws = first["nodes"][1]["actions"][0]["runouts"]
        .as_array()
        .unwrap();
    let draw = draws.iter().find(|r| r["card"] == "Ah").unwrap();
    let child = draw["child"].clone();
    let locks = cfg["locks"].as_array_mut().unwrap();
    locks.push(json!({"node":child,"combo":"AhAc","strategy":[0.7,0.3]}));
    assert!(solve(&cfg).unwrap_err().contains("blocked"));
    cfg["locks"][1]["combo"] = json!("3c4c");
    let serial = solve(&cfg).unwrap();
    assert_eq!(
        serial["nodes"][child.as_u64().unwrap() as usize]["combos"][0]["locked"],
        true
    );
    for n in [2, 4, 8] {
        cfg["threads"] = json!(n);
        let mut parallel = solve(&cfg).unwrap();
        assert_eq!(parallel["threads"], n);
        parallel["threads"] = json!(1);
        assert_eq!(serial, parallel);
    }
    assert_eq!(solve_with(&cfg, |n, _| n < 3).unwrap_err(), "Cancelled");
}

#[test]
fn parallel_flop_reduces_draws_in_the_same_order() {
    let mut cfg = json!({"board":["As","Kd","2h"],"oop":["AhAc","3c4c"],"ip":["KsKh"],
        "pot":100,"stack":50,"bets":[50],"iterations":5});
    // Exercise the full tree, including every flop, turn and river diagnostic.
    // Its estimated in-memory output now exceeds the standard 50 MB budget.
    let plan = estimate(&cfg, false).unwrap();
    assert_eq!(plan["exported_nodes"], 8808);
    // 47 turns with four decisions and 274 unblocked rows across them.
    // The flop adds four decisions with six rows.
    assert_eq!(plan["export_bytes"], 60_609_690 + 192 * 1800 + 280 * 216);
    assert_eq!(plan["reasons"], json!(["export_bytes"]));
    assert!(solve(&cfg).unwrap_err().contains("output exceeds"));
    cfg["large_tree"] = json!(true);
    let reference = solve(&cfg).unwrap();
    cfg["threads"] = json!(3);
    let mut parallel = solve(&cfg).unwrap();
    parallel["threads"] = json!(1);
    assert_eq!(parallel, reference);

    // A standard user can select a board without changing the solve.
    cfg["large_tree"] = json!(false);
    cfg["export_runout"] = json!(["Ts", "Jd"]);
    let view = solve(&cfg).unwrap();
    assert_eq!(view["gap"], reference["gap"]);
    assert_eq!(view["node_count"], reference["node_count"]);
    for node in view["nodes"].as_array().unwrap() {
        let original = node["source_id"].as_u64().unwrap() as usize;
        assert_eq!(node["combos"], reference["nodes"][original]["combos"]);
        let field = match node["board"].as_array().unwrap().len() {
            3 => "flop_quality",
            4 => "turn_quality",
            5 => "river_quality",
            _ => continue,
        };
        let quality = &view[field][node["id"].to_string()];
        assert!(quality.is_object());
        assert_eq!(quality, &reference[field][original.to_string()]);
    }
}

#[test]
#[ignore = "manual serial vs. parallel timing; depends on available CPU cores"]
fn compare_workers() {
    let mut cfg = json!({"board":["As","Kd","2h"],"oop":["AhAc","3c4c","QhQs","9dTd","6h6c","7d8d"],
         "ip":["KsKh","QcQd","8c9c","6c6s","JcJs","Th9h"],
         "pot":100,"stack":50,"bets":[50],"iterations":120,"root_only":true});
    let mut serial = None;
    for n in [1, 2, 4] {
        cfg["threads"] = json!(n);
        let start = std::time::Instant::now();
        let mut output = solve(&cfg).unwrap();
        println!(
            "{n} thread(s): {:?}, {} nodes, gap {}",
            start.elapsed(),
            output["node_count"],
            output["gap"]
        );
        output["threads"] = json!(1);
        if let Some(reference) = &serial {
            assert_eq!(&output, reference);
        } else {
            serial = Some(output);
        }
    }
}

#[test]
fn reject_invalid_inputs_cancel_and_enforce_budgets() {
    for (key, bad) in [
        ("board", json!(["Ac", "Ac", "3d"])),
        ("oop", json!(["AcQc"])),
        ("ip", json!(["KhKs", "KsKh"])),
        ("iterations", json!(0)),
        ("ip", json!(["Ad3c"])),
        ("oop", json!([{"combo":"AsAd","weight":0}])),
    ] {
        let mut cfg = polar();
        cfg[key] = bad;
        assert!(solve(&cfg).is_err());
    }
    assert_eq!(solve_with(&polar(), |i, _| i < 7).unwrap_err(), "Cancelled");
    let mut expensive = polar();
    expensive["board"] = json!(["Ac", "Ah", "Kc"]);
    expensive["iterations"] = json!(20_000);
    assert!(solve(&expensive).unwrap_err().contains("Work limit"));
}
#[test]
fn rank_cache_keeps_distinct_turn_river_paths() {
    use std::{collections::HashMap, sync::Arc};
    let input = json!({
        "board":["As","Ks","2h"], "oop":["AhAc","3s4s","QcQh","Td9d"],
        "ip":["KhKc","QdQs","JsTs","8c8h"], "pot":100, "stack":100, "bets":[50], "iterations":2
    });
    let deck = Deck::new(&Config::deserialize(&input).unwrap()).unwrap();
    assert_eq!(deck.boards.len(), 2402);
    assert_eq!(deck.representatives.len(), 1226);
    let mut seen: HashMap<Vec<u8>, usize> = HashMap::new();
    for (index, b) in deck.boards.iter().enumerate() {
        let mut key = b.cards.clone();
        key.sort_unstable();
        let first = *seen.entry(key).or_insert(index);
        assert_eq!(first, deck.representatives[b.score_id]);
        let prev = &deck.boards[first];
        assert!(Arc::ptr_eq(&b.order, &prev.order));
        if first != index {
            assert_eq!(b.cards.len(), 5);
            assert_eq!(b.cards[3], prev.cards[4]);
            assert_eq!(b.cards[4], prev.cards[3]);
        }
    }
    assert_eq!(seen.len(), deck.representatives.len());
}

#[test]
fn projected_profiles_match_full_tree_and_keep_lock_ids() {
    let mut cfg = turn_input();
    cfg["threads"] = json!(2);
    let full = solve(&cfg).unwrap();
    cfg["export_runout"] = json!(["9h"]);
    let leg = solve(&cfg).unwrap();
    for key in ["gap", "oop_ev", "ip_ev", "node_count", "iterations"] {
        assert_eq!(leg[key], full[key]);
    }
    let rows = leg["nodes"].as_array().unwrap();
    assert_eq!(leg["exported_nodes"], rows.len());
    let mut check = full["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["board"].as_array().unwrap().len() == 4 || n["board"][4] == "9h");
    let original = |id: &Value| rows[id.as_u64().unwrap() as usize]["source_id"].clone();
    for (i, n) in rows.iter().enumerate() {
        let source = check.next().unwrap();
        assert_eq!(n["source_id"], source["id"]);
        assert_eq!(n["id"], i);
        for key in ["pot", "actor", "board", "combos"] {
            assert_eq!(n[key], source[key]);
        }
        for (a, b) in n["actions"]
            .as_array()
            .unwrap()
            .iter()
            .zip(source["actions"].as_array().unwrap())
        {
            assert_eq!(a["label"], b["label"]);
            if a["child"].is_null() {
                assert!(b["child"].is_null());
            } else {
                assert_eq!(original(&a["child"]), b["child"]);
            }
            if !b["runouts"].as_array().unwrap().is_empty() {
                let draw = b["runouts"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|d| d["card"] == "9h")
                    .unwrap();
                assert_eq!(a["runouts"].as_array().unwrap().len(), 1);
                assert_eq!(original(&a["runouts"][0]["child"]), draw["child"]);
            }
        }
    }
    assert!(check.next().is_none());
    let target = rows
        .iter()
        .find(|n| {
            n["source_id"] != n["id"]
                && n["actor"] == "oop"
                && n["actions"].as_array().unwrap().len() == 2
        })
        .unwrap();
    cfg["locks"] = json!([{"node":target["source_id"], "combo":"AhAc","strategy":[1.0,0.0]}]);
    let locked = solve(&cfg).unwrap();
    assert_eq!(
        locked["nodes"][target["id"].as_u64().unwrap() as usize]["combos"][0]["locked"],
        true
    );
}

#[test]
fn profile_new_runout_from_checkpoint_without_training() {
    let mut cfg = json!({"board":["As","Kd","2h"],"oop":["AhAc","3c4c"],"ip":["KsKh","QdQh"],
        "pot":100,"stack":50,"bets":[50],"iterations":3,"root_only":true,"collect_curve":true});
    let data = snapshot(&cfg, 3);
    cfg["root_only"] = json!(false);
    for runout in [
        vec![],
        vec!["9h".to_string()],
        vec!["4d".to_string(), "5d".to_string()],
    ] {
        cfg["export_runout"] = json!(runout);
        let from_checkpoint = leg_from_checkpoint(&data, &runout).unwrap();
        assert_eq!(from_checkpoint, solve(&cfg).unwrap());
        assert_eq!(from_checkpoint["iterations"], 3);
        let checks = &from_checkpoint["nodes"][1]["actions"][0];
        assert_eq!(
            checks["needs_card"].as_bool().unwrap_or(false),
            runout.is_empty()
        );
        assert_eq!(
            checks["runouts"].as_array().unwrap().len(),
            usize::from(!runout.is_empty())
        );
        let allin_call =
            &from_checkpoint["nodes"].as_array().unwrap().last().unwrap()["actions"][1];
        assert!(allin_call.get("needs_card").is_none());
        assert_eq!(from_checkpoint["curve"].as_array().unwrap().len(), 1);
        assert!(from_checkpoint["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["board"].as_array().unwrap().len() == 3 + runout.len()));
    }
    assert!(leg_from_checkpoint(&data[..data.len() - 1], &[]).is_err());
    assert!(leg_from_checkpoint(&data, &["As".to_string()]).is_err());
}

#[test]
fn projection_rejects_invalid_or_impossible_cards() {
    let mut cfg = json!({"board":["As","Kd","2h"],"oop":["AhAc"],"ip":["KsKh"],
        "pot":100,"stack":50,"bets":[50],"iterations":1});
    for path in [
        json!(null),
        json!(["5"]),
        json!(["Ac"]),
        json!(["As"]),
        json!(["7h", "7h"]),
        json!(["7h", "5d", "2s"]),
    ] {
        cfg["export_runout"] = path;
        assert!(solve(&cfg).is_err());
    }
    cfg["export_runout"] = json!([]);
    cfg["root_only"] = json!(true);
    assert!(solve(&cfg).unwrap_err().contains("root_only"));
}
#[test]
fn only_a_scheduled_target_check_prevents_continuation() {
    let mut cfg = turn_input();
    cfg["target_gap"] = json!(1_000_000);
    let data = snapshot(&cfg, 7);
    assert!(!checkpoint::inspect(&data).unwrap().goal_met);
    assert_eq!(solve(&cfg).unwrap()["stop_reason"], "iterations");
    assert_eq!(
        leg_from_checkpoint(&data, &[]).unwrap()["stop_reason"],
        "iterations"
    );
    cfg["iterations"] = json!(28);
    let result = solve_with_checkpoint(&cfg, Some(&data), |_, _, _| true).unwrap();
    assert_eq!(result, solve(&cfg).unwrap());
    assert_eq!(result["iterations"], 25);
    assert_eq!(result["stop_reason"], "target");
}

#[test]
fn compact_tree_allocates_only_two_persistent_scalars_per_action() {
    let mut cfg = turn_input();
    cfg["export_runout"] = json!([]);
    let report = solve(&cfg).unwrap();
    assert_eq!(std::mem::size_of::<tree::Cell>(), 16);
    assert_eq!(
        report["accumulator_bytes"].as_u64().unwrap(),
        report["strategy_cells"].as_u64().unwrap() * 16
    );
    assert_eq!(snapshot(&cfg, 3)[4], 2);
}

#[test]
fn mixed_streets_preserve_overrides_and_exact_checkpoint() {
    let mut cfg = turn_input();
    cfg["export_runout"] = json!(["Jc"]);
    cfg["street_menus"] =
        json!([{"street":"river","bets":[25,75],"raises":[],"max_raises":0,"allow_all_in":true}]);
    let expected = solve(&cfg).unwrap();
    let nodes = expected["nodes"].as_array().unwrap();
    assert_eq!(nodes[0]["actions"].as_array().unwrap().len(), 2);
    // The first three decisions along a check-check path are the turn's
    // two actors, then OOP on the selected river.
    let first = &nodes[2];
    assert_eq!(first["board"][4], "Jc");
    assert_eq!(
        first["actions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["to"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [0, 25, 75, 100]
    );
    let id = first["actions"][1]["child"].as_u64().unwrap() as usize;
    assert_eq!(nodes[id]["actions"].as_array().unwrap().len(), 2);
    let data = snapshot(&cfg, 4);
    let after = solve_with_checkpoint(&cfg, Some(&data), |_, _, _| true).unwrap();
    assert_eq!(expected, after);
    cfg["street_menus"][0]["bets"] = json!([33]);
    assert!(solve_with_checkpoint(&cfg, Some(&data), |_, _, _| true).is_err());
}
#[test]
fn invalid_or_early_street_menu_rejected() {
    let mut cfg = turn_input();
    let menu =
        json!({"street":"turn","bets":[50],"raises":[100],"max_raises":1,"allow_all_in":false});
    let baseline = solve(&cfg).unwrap();
    cfg["street_menus"] = json!([menu]);
    assert_eq!(baseline, solve(&cfg).unwrap());
    cfg["street_menus"] = json!([menu, menu]);
    assert!(solve(&cfg).is_err());
    for (field, v) in [
        ("street", json!("flop")),
        ("street", json!("unknown")),
        ("raises", json!([0])),
        ("bets", json!([10001])),
        ("max_raises", json!(10)),
        ("allow_all_in", json!(1)),
    ] {
        cfg["street_menus"] = json!([menu]);
        cfg["street_menus"][0][field] = v;
        assert!(solve(&cfg).is_err());
    }
}
#[test]
fn compact_archive_cannot_authorize_a_large_tree() {
    let mut cfg = turn_input();
    cfg["large_tree"] = json!(true);
    let file = snapshot(&cfg, 2);
    assert!(checkpoint::inspect(&file).is_err());
    assert!(leg_from_checkpoint(&file, &[]).is_err());
    assert_eq!(leg_with_limits(&file, &[], true).unwrap()["iterations"], 2);
    assert_eq!(
        checkpoint::inspect_with_limits(&file, true)
            .unwrap()
            .iterations,
        2
    );
}

#[test]
#[ignore = "requires CUDA; multiple ranks and near-empty blocker ranges"]
fn river_scan_matches_pairwise_device_and_cpu() {
    let mut hands = vec![];
    for a in 0..52 {
        for b in 0..a {
            let (a, b) = (cards::name(a), cards::name(b));
            if [&a, &b].iter().all(|c| {
                !["As", "Kd", "2h", "7s", "4d", "Ks", "Qs", "Js", "Ts"].contains(&c.as_str())
            }) {
                hands.push(a + &b);
            }
        }
    }
    let weighted: Vec<_> = hands
        .iter()
        .take(367)
        .enumerate()
        .map(|(i, c)| json!({"combo":c,"weight": if i%19==0{0.0000001}else{1.}}))
        .collect();
    for board in [
        json!(["As", "Kd", "2h", "7s", "4d"]),
        json!(["As", "Ks", "Qs", "Js", "Ts"]),
        json!(["As", "Kd", "2h", "7s"]),
    ] {
        let mut cfg = json!({"board":board,"oop":weighted,"ip":hands[53..284],"pot":53,"stack":86,"iterations":12,
            "bets":[50],"max_raises":0,"root_only":true,"algorithm":"dcfr",
            "street_menus":[{"street":"river","bets":[25,60],"raises":[70],"max_raises":1,"allow_all_in":true}]});
        let host = solve(&cfg).unwrap();
        cfg["backend"] = json!("cuda");
        let direct = solve(&cfg).unwrap();
        cfg["large_tree"] = json!(true);
        let scan = solve(&cfg).unwrap();
        assert_eq!(scan["gpu"]["river_scan"], true);
        for reference in [host, direct] {
            for key in ["oop_ev", "ip_ev", "gap"] {
                close(num(&reference[key]), num(&scan[key]));
            }
            for (i, row) in reference["nodes"][0]["combos"]
                .as_array()
                .unwrap()
                .iter()
                .enumerate()
            {
                for field in ["action_ev", "strategy"] {
                    for (k, a) in row[field].as_array().unwrap().iter().enumerate() {
                        close(num(a), num(&scan["nodes"][0]["combos"][i][field][k]));
                    }
                }
            }
        }
    }
}

#[test]
#[ignore = "requires CUDA; serial rank slices at boundary widths"]
fn ordered_gpu_matches_turn_and_river() {
    let mut hands = vec![];
    for a in 0..52 {
        for b in 0..a {
            let (a, b) = (cards::name(a), cards::name(b));
            if [&a, &b].iter().all(|c| {
                !["As", "Kd", "2h", "7s", "4d", "Ks", "Qs", "Js", "Ts"].contains(&c.as_str())
            }) {
                let c = a + &b;
                let weight = if hands.len() % 13 == 0 { 1e-9 } else { 0.63 };
                hands.push(json!({"combo":c,"weight":weight}));
            }
        }
    }
    for (board, l, r) in [
        (json!(["As", "Kd", "2h", "7s", "4d"]), 8, 32),
        (json!(["As", "Ks", "Qs", "Js", "Ts"]), 256, 131),
        (json!(["As", "Kd", "2h", "7s"]), 127, 210),
        (json!(["As", "Kd", "2h", "7s"]), 8, 351),
        (json!(["As", "Kd", "2h", "7s"]), 517, 223),
    ] {
        let mut q = json!({"board":board,"oop":hands[..l],"ip":hands[3..3+r],
            "pot":35,"stack":105,"iterations":25,"algorithm":"dcfr","large_tree":true,
            "bets":[33,67],"raises":[70],"max_raises":1,
            "street_menus":[{"street":"river","bets":[25,50],"raises":[],"max_raises":0,"allow_all_in":true}]});
        if q["board"].as_array().unwrap().len() == 4 {
            q["export_runout"] = json!(["4d"]);
        }
        let host = solve(&q).unwrap();
        q["backend"] = json!("cuda");
        let gpu = solve(&q).unwrap();
        assert_eq!(gpu["gpu"]["ordered_terminal"], true);
        for k in ["oop_ev", "ip_ev", "gap"] {
            close(num(&host[k]), num(&gpu[k]));
        }
        for field in ["nodes", "flop_quality", "turn_quality", "river_quality"] {
            assert!(
                host[field] == gpu[field],
                "ordered GPU differs at width {l}/{r}, field {field}"
            );
        }
    }
}

fn exact_tree() -> Value {
    json!({"board":["As","Kd","2h","7s"], "oop":["AhAc","3c4c"], "ip":["KsKh","QdQh"],
        "stack":610,"pot":258,"min_bet":10,"iterations":7,"threads":2,
        "algorithm":"dcfr","bets":[50],"max_raises":0,"raises":[],"export_runout":["Jc"],
        "exact_actions":[{"path":[0,97,211],"to":[325,610]},
                         {"path":[0,97],"to":[211]},{"path":[0],"to":[97,129]}]})
}
#[test]
fn exact_actions_are_local_survive_lock_checkpoint_and_short_all_in() {
    let mut q = exact_tree();
    let sol = solve(&q).unwrap();
    let nodes = &sol["nodes"];
    let targets = |node: &Value| {
        node["actions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["to"].as_u64().unwrap())
            .collect::<Vec<_>>()
    };
    let child =
        |node: &Value, a: usize| &nodes[node["actions"][a]["child"].as_u64().unwrap() as usize];
    assert_eq!(targets(&nodes[0]), [0, 129]);
    let checked = child(&nodes[0], 0);
    assert_eq!(targets(checked), [0, 97, 129]);
    let facing = child(checked, 1);
    assert_eq!(targets(facing), [0, 97, 211]);
    assert_eq!(targets(child(&nodes[0], 1)), [0, 129]);
    let reraised = child(facing, 2);
    assert_eq!(targets(reraised), [0, 211, 325, 610]);
    assert_eq!(reraised["actions"][1]["label"], "Call 114");
    assert_eq!(reraised["pot"], 566);
    assert_eq!(targets(child(reraised, 3)), [0, 610]);
    let next = &nodes[reraised["actions"][1]["runouts"][0]["child"]
        .as_u64()
        .unwrap() as usize];
    assert_eq!(targets(next), [0, 340]);
    q["locks"] =
        json!([{"node":reraised["source_id"],"combo":"KsKh","strategy":[0.0,0.2,0.3,0.5]}]);
    let data = snapshot(&q, 4);
    assert_eq!(
        solve_with_checkpoint(&q, Some(&data), |_, _, _| true).unwrap(),
        solve(&q).unwrap()
    );
    q["exact_actions"][0]["to"] = json!([326]);
    assert!(solve_with_checkpoint(&q, Some(&data), |_, _, _| true).is_err());
    let mut short = exact_tree();
    short["stack"] = json!(265);
    short["exact_actions"][0]["to"] = json!([265]);
    assert!(solve(&short).is_ok());
    short["exact_actions"][0]["to"] = json!([264]);
    assert!(solve(&short).is_err());
}
#[test]
fn exact_menu_rejects_missing_paths_and_illegal_targets() {
    let mut cfg = exact_tree();
    for invalid in [
        json!([{"path":[],"to":[]}]),
        json!([{"path":[0,0],"to":[30]}]),
        json!([{"path":[],"to":[9]}]),
        json!([{"path":[],"to":[611]}]),
        json!([{"path":[0],"to":[55,55]}]),
        json!([{"path":[0],"to":[55]},{"path":[0],"to":[41]}]),
        json!([{"path":[97],"to":[205]}]),
        json!([{"path":[129],"to":[257]}]),
        json!([{"path":[129,0],"to":[285]}]),
        json!([{"path":[129,129],"to":[290]}]),
        json!([{"path":[129],"to":[129]}]),
        json!([{"path":[610],"to":[610]}]),
        json!([{"path":[0,1,2,3,4,5,6,7,8,9],"to":[50]}]),
        json!([{"path":[],"to":[12,13,14,15,16,17,18,19,20]}]),
        json!(vec![json!({"path":[],"to":[100]}); 33]),
    ] {
        cfg["exact_actions"] = invalid.clone();
        assert!(estimate(&cfg, false).is_err(), "{invalid}");
        assert!(solve(&cfg).is_err(), "{invalid}");
    }
    cfg["bets"] = json!([10, 20, 30, 40, 50, 60, 70, 80]);
    cfg["exact_actions"] = json!([{"path":[],"to":[22,33,44]}]);
    assert!(solve(&cfg).is_err());
}

#[test]
fn grouped_estimate_equals_full_builder_including_blockers() {
    let mut narrow = json!({"board":["As","Kd","2h"],"oop":["AhAc"],"ip":["KhKs"],"pot":100,
        "stack":50,"min_bet":1,"bets":[50],"iterations":3});
    let mut custom = exact_tree();
    custom["street_menus"] =
        json!([{"street":"river","bets":[22,48],"raises":[],"max_raises":0,"allow_all_in":true}]);
    let mut partial = narrow.clone();
    partial["stack"] = json!(190);
    partial["export_runout"] = json!(["Ts", "6h"]);
    partial["oop"] = json!(["AhAc", "Ac3s", "5dQs"]);
    partial["ip"] = json!(["KhKs", "Ks5s", "5dQs"]);
    narrow["root_only"] = json!(true);
    for q in [narrow, partial, custom, polar(), turn_input(), exact_tree()] {
        let report = estimate(&q, false).unwrap();
        assert_eq!(report["fits"], true, "{q} {report}");
        let cfg = Config::deserialize(&q).unwrap();
        let deck = Deck::new(&cfg).unwrap();
        let mut builder = Builder {
            cfg: &cfg,
            deck: &deck,
            budget: Default::default(),
            progress: &mut |_, _| true,
        };
        builder.build(0, false).unwrap();
        let b = &builder.budget;
        assert_eq!(report["node_count"], b.nodes);
        assert_eq!(report["exported_nodes"], b.exported_nodes);
        assert_eq!(report["tree_bytes"], b.bytes);
        assert_eq!(report["strategy_cells"], b.cells);
        assert_eq!(report["export_bytes"], b.export);
        assert_eq!(report["work_per_pass"], b.work);
    }
}

#[test]
fn higher_limits_require_operator_and_job_consent() {
    use Profile::{HighMemory, Standard, Workstation};
    let mut q = turn_input();
    let baseline = estimate_with_profile(&q, Standard).unwrap();
    assert_eq!(baseline, estimate_with_profile(&q, HighMemory).unwrap());
    q["high_memory"] = json!(true);
    assert!(estimate_with_profile(&q, Standard).is_err());
    q.as_object_mut().unwrap().remove("high_memory");
    q["large_tree"] = json!(true);
    assert_eq!(
        estimate_with_profile(&q, Standard).unwrap()["reasons"],
        json!(["workstation"])
    );
    assert!(solve_with_profile(&q, None, Standard, |_, _, _| true).is_err());
    let old = estimate_with_profile(&q, Workstation).unwrap();
    let high = estimate_with_profile(&q, HighMemory).unwrap();
    assert_eq!(old["limits"]["tree_bytes"], 3_300_000_000u64);
    assert_eq!(high["limits"]["tree_bytes"], 10_000_000_000u64);
    assert_eq!(high["limits"]["work"], 360_000_000_000u64);
    assert_eq!(old["strategy_cells"], high["strategy_cells"]);
    assert_eq!(checkpoint::max_bytes_for(HighMemory), 10usize << 30);
    // Same game and same data in both profiles. Storage permissions do not
    // form part of the mathematical input, and cannot be raised by a file.
    q["iterations"] = json!(2);
    let mut bytes = Vec::new();
    let short = solve_with_profile(&q, None, HighMemory, |_, _, frame| {
        if let Some(f) = frame.filter(|f| f.finished) {
            bytes = f.encode().unwrap();
        }
        true
    })
    .unwrap();
    assert_eq!(short, solve(&q).unwrap());
    assert!(checkpoint::inspect_with_profile(&bytes, Standard).is_err());
    assert!(leg_with_profile(&bytes, &[], Standard).is_err());
    for profile in [Workstation, HighMemory] {
        let info = checkpoint::inspect_with_profile(&bytes, profile).unwrap();
        assert_eq!(info.input, q);
        assert_eq!(
            leg_with_profile(&bytes, &[], profile).unwrap()["gap"],
            short["gap"]
        );
    }
    q["iterations"] = json!(4);
    let direct = solve(&q).unwrap();
    for profile in [Workstation, HighMemory] {
        let resumed = solve_with_profile(&q, Some(&bytes), profile, |_, _, _| true).unwrap();
        assert_eq!(direct, resumed);
    }
}

#[test]
fn estimate_detects_huge_menus_and_iteration_boundary() {
    let mut q = json!({"board":["As","Kd","2h"],"oop":["AhAc","3c4c"],"ip":["KhKs","QdQh"],"pot":100,
        "stack":250,"min_bet":2,"bets":[50],"iterations":20000,"export_runout":[]});
    let r = estimate(&q, false).unwrap();
    assert_eq!(r["reasons"], json!(["work"]));
    q["iterations"] = r["max_iterations"].clone();
    assert_eq!(estimate(&q, false).unwrap()["fits"], true);
    q["iterations"] = json!(r["max_iterations"].as_u64().unwrap() + 1);
    assert!(solve(&q).unwrap_err().contains("Work limit"));
    q["large_tree"] = json!(true);
    q["iterations"] = json!(1);
    assert_eq!(
        estimate(&q, false).unwrap()["reasons"],
        json!(["workstation"])
    );
    q["bets"] = json!([10, 15, 25, 30, 40, 50, 75, 100]);
    q["raises"] = q["bets"].clone();
    q["max_raises"] = json!(8);
    q["stack"] = json!(10_000_000);
    let report = estimate(&q, true).unwrap();
    assert_eq!(report["complete"], false);
    assert_eq!(report["fits"], false);
    assert_eq!(report["max_iterations"], 0);
}
#[test]
#[ignore = "requires CUDA with a non-menu raise chain"]
fn exact_gpu_matches_cpu_at_each_replay_action() {
    let mut q = exact_tree();
    let cpu = solve(&q).unwrap();
    q["backend"] = json!("cuda");
    let gpu = solve(&q).unwrap();
    for (host, device) in cpu["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .zip(gpu["nodes"].as_array().unwrap())
    {
        assert_eq!(host["actions"], device["actions"]);
        for (a, b) in host["combos"]
            .as_array()
            .unwrap()
            .iter()
            .zip(device["combos"].as_array().unwrap())
        {
            for field in ["strategy", "action_ev"] {
                for (i, x) in a[field].as_array().unwrap().iter().enumerate() {
                    close(num(x), num(&b[field][i]));
                }
            }
        }
    }
    assert_eq!(cpu["node_count"], gpu["node_count"]);
}
