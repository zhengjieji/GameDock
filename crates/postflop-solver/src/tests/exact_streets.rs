use super::*;

fn flop() -> Value {
    // The two 17-chip lines arrive at the same pot on every board, but have
    // different betting histories. Put descendants before their prerequisites.
    json!({
        "board":["Js","8h","4c"], "oop":["AsKd","AdQh"], "ip":["JdJc","9s9c"],
        "pot":100, "stack":90, "min_bet":2, "iterations":3, "threads":4,
        "algorithm":"dcfr", "collect_curve":true, "export_runout":["Td","3h"],
        "bets":[],
        "street_menus":[{"street":"river","bets":[10],"raises":[],"max_raises":0,"allow_all_in":false}],
        "exact_actions":[
            {"prior":[[0,17,17],[10,10]],"path":[0],"to":[37,63]},
            {"prior":[[17,17],[10,10]],"path":[0],"to":[23]},
            {"prior":[[0,0],[0,0]],"path":[0],"to":[12]},
            {"prior":[[0,17,17]],"path":[],"to":[10]},
            {"prior":[[17,17]],"path":[],"to":[10]},
            {"path":[0],"to":[17]}, {"path":[],"to":[17]}
        ]
    })
}

// Traverse the returned strategy via actual actions, without calculating node
// ids or using the builder's matching code. Only one runout is exported here.
fn follow<'a>(report: &'a Value, steps: &[u64]) -> &'a Value {
    let nodes = &report["nodes"];
    let mut n = &nodes[0];
    for &to in steps {
        let a = n["actions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|a| a["label"] != "Fold" && a["to"] == to)
            .unwrap_or_else(|| panic!("No action to {to} along {steps:?}"));
        let child = a["child"]
            .as_u64()
            .or_else(|| a["runouts"][0]["child"].as_u64());
        n = &nodes[child.unwrap() as usize];
    }
    n
}

fn totals(n: &Value) -> Vec<u64> {
    n["actions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["to"].as_u64().unwrap())
        .collect()
}

#[test]
fn street_qualified_paths_remain_distinct_for_identical_pots_and_boards() {
    let mut q = flop();
    let report = solve(&q).unwrap();
    let ip = follow(&report, &[0, 17, 17, 10, 10, 0]);
    let other = follow(&report, &[17, 17, 10, 10, 0]);
    assert_eq!(ip["board"], other["board"]);
    assert_eq!(ip["pot"], 154);
    assert_eq!(ip["pot"], other["pot"]);
    assert_eq!(totals(ip), [0, 15, 37, 63]);
    assert_eq!(ip["actions"][3]["label"], "All-in 63");
    assert_eq!(totals(other), [0, 15, 23]);
    assert_eq!(totals(follow(&report, &[0, 17, 17, 10, 10])), [0, 15]);
    assert_eq!(totals(follow(&report, &[0, 17, 17, 0, 0, 0])), [0, 13]);
    assert_eq!(totals(follow(&report, &[0, 0, 0, 0, 0])), [0, 10, 12]);
    assert_eq!(totals(follow(&report, &[0, 0])), [0]);
    q["exact_actions"][6]["prior"] = json!([]);
    q["exact_actions"].as_array_mut().unwrap().reverse();
    assert_eq!(report, solve(&q).unwrap());
    q["threads"] = json!(1);
    let mut serial = solve(&q).unwrap();
    serial["threads"] = report["threads"].clone();
    assert_eq!(serial, report);
}

#[test]
fn later_sizes_apply_to_every_live_card_with_exact_blocker_aware_estimates() {
    let mut q = json!({
        "board":["Js","8h","4c","3h"], "oop":["AsKd"], "ip":["JdJc"],
        "pot":100,"stack":90,"min_bet":2,"iterations":2,"bets":[17],"threads":3,
        "exact_actions":[{"prior":[[0,17,17]],"path":[0],"to":[37]}]
    });
    let report = solve(&q).unwrap();
    let ip = follow(&report, &[0, 17]);
    let runouts = ip["actions"][1]["runouts"].as_array().unwrap();
    assert_eq!(runouts.len(), 44);
    for draw in runouts {
        let river = &report["nodes"][draw["child"].as_u64().unwrap() as usize];
        assert_eq!(river["board"][4], draw["card"]);
        assert_eq!(totals(river), [0, 23]);
        let checked = &report["nodes"][river["actions"][0]["child"].as_u64().unwrap() as usize];
        assert_eq!(totals(checked), [0, 23, 37]);
    }
    q["export_runout"] = json!([]);
    let mut root_only = flop();
    root_only.as_object_mut().unwrap().remove("export_runout");
    root_only["root_only"] = json!(true);
    for request in [q, flop(), root_only] {
        let plan = estimate(&request, false).unwrap();
        assert_eq!(plan["fits"], true);
        let cfg = Config::deserialize(&request).unwrap();
        let deck = Deck::new(&cfg).unwrap();
        let mut builder = Builder {
            cfg: &cfg,
            deck: &deck,
            budget: Default::default(),
            progress: &mut |_, _| true,
        };
        builder.build(0, false).unwrap();
        let b = builder.budget;
        assert_eq!(plan["node_count"], b.nodes);
        assert_eq!(plan["strategy_cells"], b.cells);
        assert_eq!(plan["exported_nodes"], b.exported_nodes);
        assert_eq!(plan["tree_bytes"], b.bytes);
        assert_eq!(plan["export_bytes"], b.export);
        assert_eq!(plan["work_per_pass"], b.work);
    }
}

#[test]
fn locked_river_resume_and_index_never_condition_earlier_ev_on_exported_cards() {
    let mut q = flop();
    let trace = [0, 17, 17, 10, 10, 0];
    let id = follow(&solve(&q).unwrap(), &trace)["source_id"].clone();
    q["locks"] = json!([{"node":id,"combo":"JdJc","strategy":[0.0,0.0,1.0,0.0]}]);
    let data = snapshot(&q, 1);
    let mut final_file = None;
    let p = Profile::Standard;
    let (report, viewer) = solve_with_view(&q, Some(&data), p, |_, _, frame| {
        if let Some(f) = frame.filter(|f| f.finished) {
            final_file = Some(f.encode_for_browsing(&q).unwrap());
        }
        true
    })
    .unwrap();
    assert_eq!(report, solve(&q).unwrap());
    let locked = &follow(&report, &trace)["combos"][0];
    assert_eq!(locked["locked"], true);
    assert_eq!(locked["strategy"], json!([0.0, 0.0, 1.0, 0.0]));
    let file = final_file.unwrap();
    let view = viewer.unwrap();
    let (_, imported) = open_with_view(file.clone(), &[], p, |_, _, _| true).unwrap();
    let imported = imported.unwrap();
    let original = q.clone();
    let sidecar = view.seek_bytes(&original).unwrap();
    // Together these cards remove every holding of the first player.
    assert!(view.project(&["As".into(), "Qh".into()]).is_err());
    for line in [
        vec!["Td", "3h"],
        vec!["Td", "4h"],
        vec!["3h", "Td"],
        vec!["As", "9s"],
        vec!["Td", "3h"],
    ] {
        let cards: Vec<_> = line.into_iter().map(String::from).collect();
        q["export_runout"] = json!(cards);
        let read = view.project(&cards).unwrap();
        assert_eq!(read, imported.project(&cards).unwrap());
        let disk = project_seek(
            &mut std::io::Cursor::new(&file),
            &sidecar,
            &original,
            p,
            &cards,
        )
        .unwrap();
        assert_eq!(read, disk.result);
        assert!(disk.read_bytes < file.len());
        assert_eq!(read, leg_with_profile(&file, &cards, p).unwrap());
        assert_eq!(read, solve(&q).unwrap());
        let current = follow(&read, &trace);
        assert_eq!(totals(current), [0, 15, 37, 63]);
        assert_eq!(current["combos"][0]["locked"], current["source_id"] == id);
        assert_eq!(read["nodes"][0]["combos"], report["nodes"][0]["combos"]);
        if cards[0] == "Td" {
            assert_eq!(
                follow(&read, &[0, 17, 17])["combos"],
                follow(&report, &[0, 17, 17])["combos"]
            );
        }
    }
    // Moving a size to another legal, equal-pot line invalidates a resume.
    q["exact_actions"][0]["prior"] = json!([[17, 17], [10, 10]]);
    q["exact_actions"][1]["prior"] = json!([[0, 17, 17], [10, 10]]);
    assert!(solve_with_checkpoint(&q, Some(&data), |_, _, _| true).is_err());
}

#[test]
fn prior_requires_complete_reachable_rounds_and_unique_action_keys() {
    let mut q = json!({"board":["Js","8h","4c"],"oop":["AsKd"],"ip":["JdJc"],"bets":[20],
        "pot":100,"stack":100,"min_bet":2,"iterations":1,"root_only":true});
    for invalid in [
        json!([{"prior":null,"path":[],"to":[5]}]),
        json!([{"prior":[0,0],"path":[],"to":[5]}]),
        json!([{"prior":[[]],"path":[],"to":[5]}]),
        json!([{"prior":[[0]],"path":[],"to":[5]}]),
        json!([{"prior":[[0,20]],"path":[],"to":[5]}]),
        json!([{"prior":[[20,0]],"path":[],"to":[5]}]),
        json!([{"prior":[[0,0,0]],"path":[],"to":[5]}]),
        json!([{"prior":[[20,20,20]],"path":[],"to":[5]}]),
        json!([{"prior":[[20,20,40,40]],"path":[],"to":[5]}]),
        json!([{"prior":[[0,22,22]],"path":[],"to":[5]}]),
        json!([{"prior":[[20,20],[20,20]],"path":[],"to":[5]}]),
        json!([{"prior":[[0,0],[0,0],[0,0]],"path":[],"to":[5]}]),
        json!([{"prior":[[0,0]],"path":[0,0],"to":[5]}]),
        json!([{"prior":[[20,20]],"path":[0,28],"to":[55]}]),
        json!([{"prior":[[20,20],[28,28]],"path":[],"to":[53]}]),
        json!([{"prior":[[20,20]],"path":[],"to":[1]}]),
        json!([{"prior":[[20,20]],"path":[],"to":[12,12]}]),
        json!([{"prior":[],"path":[],"to":[5]},{"path":[],"to":[3]}]),
        json!([{"prior":[[20,20]],"path":[],"to":[5]},{"prior":[[20,20]],"path":[],"to":[3]}]),
        json!([{"path":[],"to":[100]},{"prior":[[100,100]],"path":[],"to":[3]}]),
        json!([{"prior":[[20,20]],"path":[],"to":[80]},{"prior":[[20,20],[80,80]],"path":[],"to":[3]}]),
    ] {
        q["exact_actions"] = invalid.clone();
        assert!(estimate(&q, false).is_err(), "{invalid}");
        assert!(solve(&q).is_err(), "{invalid}");
    }
    q["bets"] = json!([1, 2, 3, 4, 5, 6, 7, 8]);
    q["raises"] = q["bets"].clone();
    q["max_raises"] = json!(8);
    q["exact_actions"] = json!([{"prior":[[0,8,8],[99,99]],"path":[],"to":[4]}]);
    assert!(estimate(&q, false).unwrap_err().contains("exact_actions"));
}

#[test]
fn prior_preserves_last_full_raise_and_stops_at_an_all_in() {
    let mut q = json!({
        "board":["Js","8h","4c","3h"],"oop":["AsKd"],"ip":["JdJc"],
        "pot":100,"stack":100,"bets":[],"iterations":1,"export_runout":["Td"]
    });
    let mut entries = Vec::new();
    for to in 1..=9 {
        entries.push(json!({"path":(0..to).collect::<Vec<_>>(),"to":[to]}));
    }
    let mut round = (0..=9).collect::<Vec<_>>();
    round.push(9);
    entries.push(json!({"prior":[round],"path":[],"to":[91]}));
    q["exact_actions"] = json!(entries);
    let report = solve(&q).unwrap();
    let river = follow(&report, &round);
    assert_eq!(totals(river), [0, 91]);
    assert_eq!(river["actions"][1]["label"], "All-in 91");
    q["exact_actions"][9]["prior"] = json!([[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10]]);
    assert!(estimate(&q, false).is_err());
    assert!(solve(&q).is_err());
    q["board"] = json!(["Js", "8h", "4c"]);
    q["stack"] = json!(72);
    q["bets"] = json!([20]);
    q["export_runout"] = json!(["Td", "3h"]);
    q["exact_actions"] = json!([{"prior":[[20,20]],"path":[28],"to":[52]}]);
    let short = solve(&q).unwrap();
    let response = follow(&short, &[20, 20, 28]);
    assert_eq!(response["actions"][2]["label"], "All-in 52");
    q["exact_actions"][0]["to"] = json!([51]);
    assert!(solve(&q).is_err());
    q["exact_actions"][0]["to"] = json!([52]);
    q["exact_actions"]
        .as_array_mut()
        .unwrap()
        .push(json!({"prior":[[20,20],[28,52,52]],"path":[],"to":[5]}));
    assert!(estimate(&q, false).is_err());
    assert!(solve(&q).is_err());
}
