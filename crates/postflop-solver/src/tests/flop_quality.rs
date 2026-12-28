use super::*;

#[test]
fn flop_response_mixes_all_legal_turn_river_pairs_without_seeing_the_future() {
    // The rainbow flop and matching suits exclude flushes. No straight
    // is possible. AA loses exactly when a king and no ace comes (including
    // both kings). Force both players to check until the river. KK then
    // checks back or calls; AA can choose an action for each public runout.
    let mut cfg = json!({
        "board":["Js","8h","4c"],"oop":["AsAd"],"ip":["KsKd"],
        "pot":100,"stack":100,"bets":[100],"iterations":1,"large_tree":true,
    });
    let template = solve(&cfg).unwrap();
    let mut locks = vec![];
    for node in template["nodes"].as_array().unwrap() {
        let ip = node["actor"] == "ip";
        if ip || node["board"].as_array().unwrap().len() < 5 {
            let strategy = if node["actions"][0]["label"] == "Fold" {
                [0, 1]
            } else {
                [1, 0]
            };
            locks.push(
                json!({"node":node["id"], "combo":if ip {"KsKd"} else {"AsAd"},
                "strategy":strategy}),
            );
        }
    }
    cfg["locks"] = json!(locks);
    cfg["threads"] = json!(4);
    cfg["root_only"] = json!(true);
    let root = solve(&cfg).unwrap();
    let all = 45. * 44.;
    let losses = 2. * 2. * 41. + 2.;
    let wins = all - losses;
    let base = (wins * 150. - losses * 50.) / all;
    let best = wins * 200. / all;
    let audit = &root["flop_quality"]["0"];
    assert_eq!(root["flop_quality"].as_object().unwrap().len(), 1);
    assert!(root.get("turn_quality").is_none());
    assert!(root.get("river_quality").is_none());
    close(num(&root["nodes"][0]["combos"][0]["ev"]), base);
    close(num(&audit["rows"][0][2]), best);
    close(num(&audit["oop_gain"]), best - base);
    close(num(&audit["ip_gain"]), 0.);
    close(num(&root["gap"]), best - base);
    cfg["root_only"] = json!(false);
    for runout in [
        json!([]),
        json!(["Kc"]),
        json!(["Kc", "Ah"]),
        json!(["Kh", "Kc"]),
    ] {
        cfg["export_runout"] = runout;
        let projection = solve(&cfg).unwrap();
        assert_eq!(projection["flop_quality"]["0"], *audit);
        assert_eq!(projection["gap"], root["gap"]);
        assert_eq!(projection["nodes"][0]["combos"], root["nodes"][0]["combos"]);
    }
}

#[test]
fn checkpoint_profile_preserves_independent_gap_and_all_flop_decisions() {
    let mut cfg = json!({
        "board":["Js","8h","4c"],"oop":["AsAd","QsQd",{"combo":"As9d","weight":0.05}],
        "ip":["KsKd","As9d","JcJh","AdKd"],"pot":100,"stack":48,"bets":[50],
        "iterations":6,"threads":4,"collect_curve":true,"export_runout":[],
        "locks":[{"node":0,"combo":"AsAd","strategy":[0.83,0.17]}],
    });
    for algorithm in ["cfr_plus", "dcfr"] {
        cfg["algorithm"] = json!(algorithm);
        let reference = solve(&cfg).unwrap();
        let archive = snapshot(&cfg, 6);
        let restored = leg_with_profile(&archive, &[], Profile::Standard).unwrap();
        // Fresh training uses a separate Pass::Best. The reader obtains
        // the gap by reusing both profile responses, including locked rows.
        assert_eq!(reference, restored);
        assert_eq!(restored["flop_quality"].as_object().unwrap().len(), 4);
        let root = &restored["flop_quality"]["0"];
        close(
            num(&root["oop_gain"]) + num(&root["ip_gain"]),
            num(&restored["gap"]),
        );
        let mut longer = cfg.clone();
        longer["iterations"] = json!(9);
        assert_eq!(
            solve(&longer).unwrap(),
            solve_with_checkpoint(&longer, Some(&archive), |_, _, _| true).unwrap()
        );
    }
}
