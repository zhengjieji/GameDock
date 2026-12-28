use super::*;

#[test]
fn turn_response_averages_legal_rivers_after_following_each_river_lock() {
    // On this turn AA beats KK on 42 of 44 rivers. If checked to on
    // the river, KK always checks back. Facing a bet KK always calls.
    // A lock forces AA to check on one winning river, the 3c.
    let mut cfg = json!({
        "board":["Js","8h","4c","2d"],"oop":["AsAd"],"ip":["KsKh"],
        "pot":100,"stack":100,"bets":[100],"iterations":1,
    });
    let template = solve(&cfg).unwrap();
    let nodes = template["nodes"].as_array().unwrap();
    let mut locks = vec![
        json!({"node":0,"combo":"AsAd","strategy":[1,0]}),
        json!({"node":1,"combo":"KsKh","strategy":[1,0]}),
    ];
    let draws = nodes[1]["actions"][0]["runouts"].as_array().unwrap();
    assert_eq!(draws.len(), 44);
    for draw in draws {
        let river = &nodes[draw["child"].as_u64().unwrap() as usize];
        if draw["card"] == "3c" {
            locks.push(json!({"node":draw["child"],"combo":"AsAd","strategy":[1,0]}));
        }
        for (i, strategy) in [[1, 0], [0, 1]].into_iter().enumerate() {
            locks.push(json!({"node":river["actions"][i]["child"],
                "combo":"KsKh","strategy":strategy}));
        }
    }
    cfg["locks"] = json!(locks);
    let full = solve(&cfg).unwrap();
    let audit = &full["turn_quality"]["0"];
    let ev = num(&full["nodes"][0]["combos"][0]["ev"]);
    close(ev, (41. * 150. + 100. - 2. * 50.) / 44.);
    let best = (41. * 200. + 100.) / 44.;
    close(num(&audit["rows"][0][2]), best);
    close(num(&audit["oop_gain"]), best - ev);
    close(num(&audit["ip_gain"]), 0.);
    close(num(&full["gap"]), best - ev);
    assert_eq!(audit["rows"][0][1], 1.);
    // Exercise worker lanes before and after the locally exported card.
    cfg["threads"] = json!(4);
    for projection in [json!([]), json!(["3c"]), json!(["Kc"]), json!(["Ac"])] {
        cfg["export_runout"] = projection;
        let report = solve(&cfg).unwrap();
        assert_eq!(report["turn_quality"]["0"], *audit);
        assert_eq!(report["nodes"][0]["combos"], full["nodes"][0]["combos"]);
    }
    cfg.as_object_mut().unwrap().remove("export_runout");
    cfg["root_only"] = json!(true);
    let root = solve(&cfg).unwrap();
    assert_eq!(root["turn_quality"], json!({"0":audit}));
    assert!(root.get("river_quality").is_none());
}

#[test]
fn weighted_turn_gains_match_the_independent_best_response_pass() {
    let mut cfg = json!({
        "board":["Kd","7h","3c","2d"],"pot":101,"stack":172,
        "bets":[50],"raises":[50],"max_raises":1,
        "oop":["AsAd","3d3h",{"combo":"8s7s","weight":0.005},"3dAc"],
        "ip":["AdKh","7s8s","3d4d","2c2h","9s5s"],"iterations":4,
        "locks":[{"node":0,"combo":"AsAd","strategy":[0.1,0.9]}],
        "export_runout":["3d"],"threads":3,
    });
    for method in ["dcfr", "cfr_plus"] {
        cfg["algorithm"] = json!(method);
        let result = solve(&cfg).unwrap();
        let audit = &result["turn_quality"];
        close(
            num(&audit["0"]["oop_gain"]) + num(&audit["0"]["ip_gain"]),
            num(&result["gap"]),
        );
        let turn_nodes = result["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|node| node["board"].as_array().unwrap().len() == 4);
        assert_eq!(turn_nodes.clone().count(), audit.as_object().unwrap().len());
        for node in turn_nodes {
            let info = &audit[node["id"].to_string()];
            for key in ["board", "source_id", "actor"] {
                assert_eq!(info[key], node[key]);
            }
            let mut gain = 0.;
            for (i, hand) in node["combos"].as_array().unwrap().iter().enumerate() {
                let row = &info["rows"][i];
                if hand["ev"].is_null() {
                    assert!(row.is_null());
                    continue;
                }
                assert_eq!(row[0], hand["combo"]);
                let choices = &row.as_array().unwrap()[2..];
                let best = if hand["locked"] == true {
                    choices
                        .iter()
                        .zip(hand["strategy"].as_array().unwrap())
                        .map(|(ev, weight)| num(ev) * num(weight))
                        .sum()
                } else {
                    choices.iter().map(num).fold(f64::NEG_INFINITY, f64::max)
                };
                gain += num(&hand["reach"]) * (best - num(&hand["ev"]));
            }
            let key = if node["actor"] == "oop" {
                "oop_gain"
            } else {
                "ip_gain"
            };
            if !info[key].is_null() {
                close(gain, num(&info[key]));
            }
        }
    }
}
