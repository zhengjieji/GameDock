use super::*;

#[test]
fn tiny_joint_reach_preserves_river_conditionals_and_best_response() {
    let run = |p: f64| {
        let mut cfg = json!({
            "board":["Kh","9s","4c","2d"],"export_runout":["6h"],
            "pot":100,"stack":100,"bets":[50],"allow_all_in":false,
            "max_raises":0,"iterations":5,
            "oop":["AdAs",{"combo":"QhQd","weight":0.2},"JsJd","7c7s"],
            "ip":["AsKs",{"combo":"JsJd","weight":2.3},"6h6c"]
        });
        let mut locks = vec![];
        for (node, side) in ["oop", "ip"].iter().enumerate() {
            for hand in cfg[*side].as_array().unwrap() {
                let combo = hand
                    .as_str()
                    .unwrap_or_else(|| hand["combo"].as_str().unwrap());
                locks.push(json!({"node":node,"combo":combo,"strategy":[p,1.-p]}));
            }
        }
        cfg["locks"] = json!(locks);
        solve(&cfg).unwrap()
    };
    let ordinary = run(0.5);
    let rare = run(1e-200);
    let rows = rare["nodes"][2]["combos"].as_array().unwrap();
    // Both players check at the same frequency across hands. 6h blocks 6h6c.
    for (row, mass) in rows.iter().zip([2.3, 0.66, 1., 3.3]) {
        close(num(&row["reach"]), mass / 7.26);
    }
    for id in [2, 3] {
        let audit = &rare["river_quality"][id.to_string()];
        let reference = &ordinary["river_quality"][id.to_string()];
        for key in ["oop_gain", "ip_gain"] {
            close(num(&audit[key]), num(&reference[key]));
        }
        for (i, row) in rare["nodes"][id]["combos"]
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
        {
            let control = &ordinary["nodes"][id]["combos"][i];
            close(num(&row["reach"]), num(&control["reach"]));
            close(num(&row["ev"]), num(&control["ev"]));
            assert!(num(&audit["rows"][i][1]) > 0.);
            for (j, value) in row["action_ev"].as_array().unwrap().iter().enumerate() {
                close(num(value), num(&control["action_ev"][j]));
                close(
                    num(&audit["rows"][i][j + 2]),
                    num(&reference["rows"][i][j + 2]),
                );
            }
        }
    }
    let absent = run(0.0);
    assert!(absent["river_quality"]["2"]["oop_gain"].is_null());
    assert!(absent["nodes"][2]["combos"]
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row["reach"] == 0.0 && row["ev"].is_null()));
}

fn forced() -> Value {
    let mut cfg = polar();
    cfg["oop"] = json!(["AsAd"]);
    cfg["iterations"] = json!(1);
    cfg["locks"] = json!([
        {"node":1,"combo":"KsKh","strategy":[0,1]},
        {"node":3,"combo":"KsKh","strategy":[0.25,0.75]}
    ]);
    cfg
}

#[test]
fn best_continuation_can_reverse_the_one_step_ranking() {
    let mut cfg = forced();
    for root_only in [false, true] {
        cfg["root_only"] = json!(root_only);
        let r = solve(&cfg).unwrap();
        let row = &r["nodes"][0]["combos"][0];
        let audit = &r["river_quality"]["0"];
        assert_eq!(row["action_ev"], json!([100.0, 175.0]));
        close(num(&row["ev"]), 137.5);
        assert_eq!(audit["rows"][0], json!(["AsAd", 1.0, 200.0, 175.0]));
        close(num(&audit["oop_gain"]), 62.5);
        close(num(&audit["ip_gain"]), 0.);
        close(num(&audit["oop_gain"]), num(&r["gap"]));
        assert_eq!(
            r["river_quality"].as_object().unwrap().len(),
            if root_only { 1 } else { 4 }
        );
        if !root_only {
            assert_eq!(r["river_quality"]["2"]["rows"][0][1], 0.5);
            close(num(&r["river_quality"]["2"]["oop_gain"]), 100.);
        }
    }
}

#[test]
fn path_probability_excludes_prior_weight_and_hidden_opponent() {
    let mut cfg = forced();
    cfg["oop"] = json!([{"combo":"AsAd","weight":0.001},"3c4c"]);
    cfg["locks"][1]["strategy"] = json!([1, 0]);
    cfg["locks"]
        .as_array_mut()
        .unwrap()
        .push(json!({"node":0,"combo":"3c4c","strategy":[0,1]}));
    let r = solve(&cfg).unwrap();
    let audit = &r["river_quality"];
    assert_eq!(
        r["nodes"][0]["combos"][0]["action_ev"],
        json!([100.0, 100.0])
    );
    assert_eq!(audit["0"]["rows"][0], json!(["AsAd", 1.0, 200.0, 100.0]));
    close(num(&audit["0"]["oop_gain"]), 100. / 1001.);
    close(num(&audit["2"]["rows"][0][1]), 0.5);
    assert_eq!(audit["2"]["rows"][1], Value::Null);
    close(num(&audit["2"]["oop_gain"]), 100.);
    assert!(num(&r["mean_gap_pct"]) < 0.05);
}

#[test]
fn locked_and_unreachable_nodes_preserve_counterfactual_actions() {
    let mut cfg = forced();
    cfg["locks"].as_array_mut().unwrap().extend([
        json!({"node":0,"combo":"AsAd","strategy":[1,0]}),
        json!({"node":2,"combo":"AsAd","strategy":[1,0]}),
    ]);
    let r = solve(&cfg).unwrap();
    let a = &r["river_quality"];
    assert_eq!(a["0"]["rows"][0], json!(["AsAd", 1.0, 0.0, 175.0]));
    assert_eq!(a["3"]["rows"], json!([null]));
    for id in ["0", "1", "2"] {
        for side in ["ip_gain", "oop_gain"] {
            close(num(&a[id][side]), 0.);
            assert!(a["3"][side].is_null());
        }
    }
}

#[test]
fn sum_of_gains_matches_real_best_response_across_raises_blockers_and_locks() {
    let mut q = json!({"board":["Kd","7h","3c","2d","8h"], "pot":101, "stack":900,
        "bets":[33,75],"raises":[55],"allow_all_in":true,"max_raises":2,
        "oop":["AsAd","3d3h",{"combo":"8s7s","weight":0.005},"3dAc"],
        "ip":["AdKh","7s8s","3d4d","2c2h","9s5s"],"iterations":7});
    for method in ["dcfr", "cfr_plus"] {
        q["algorithm"] = json!(method);
        for locks in [
            json!([]),
            json!([{"node":0,"combo":"AsAd","strategy":[0.1,0.2,0.3,0.4]}]),
        ] {
            q["locks"] = locks;
            let r = solve(&q).unwrap();
            let a = &r["river_quality"];
            close(
                num(&a["0"]["oop_gain"]) + num(&a["0"]["ip_gain"]),
                num(&r["gap"]),
            );
            for n in r["nodes"].as_array().unwrap() {
                let audit = &a[&n["id"].to_string()];
                let mut gain = 0.;
                for (i, row) in n["combos"].as_array().unwrap().iter().enumerate() {
                    let alt = &audit["rows"][i];
                    if row["ev"].is_null() {
                        assert!(alt.is_null());
                        continue;
                    }
                    assert_eq!(row["combo"], alt[0]);
                    let choices = &alt.as_array().unwrap()[2..];
                    let best = if row["locked"] == true {
                        row["strategy"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .zip(choices)
                            .map(|(w, x)| num(w) * num(x))
                            .sum()
                    } else {
                        choices.iter().map(num).fold(f64::NEG_INFINITY, f64::max)
                    };
                    gain += num(&row["reach"]) * (best - num(&row["ev"]));
                }
                if audit["ip_gain"].is_number() {
                    let actor = if n["actor"] == "oop" {
                        "oop_gain"
                    } else {
                        "ip_gain"
                    };
                    close(gain, num(&audit[actor]));
                }
            }
        }
    }
}
