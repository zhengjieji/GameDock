//! Treat the public, full-file reader as the oracle. Compare the entire report,
//! including every reach, action EV, source node id, strategy and curve sample.
use bytes::Bytes;
use postflop_solver::{
    leg_with_profile, open_with_view, solve_with_profile, solve_with_view, Profile, Viewer,
};
use serde_json::{json, Value};

fn input() -> Value {
    json!({
        "board":["Js","8h","4c","3h"], "pot":10, "stack":8, "bets":[50],
        "oop":["AsKd",{"combo":"AdQh","weight":0.3},"9s9c"],
        "ip":["JdJc","QdQc",{"combo":"AhKh","weight":0.13}],
        "threads":4, "iterations":3, "collect_curve":true
    })
}

fn cards(line: &[&str]) -> Vec<String> {
    line.iter().map(|c| c.to_string()).collect()
}

fn solve(cfg: &Value, resume: Option<&[u8]>, profile: Profile) -> (Value, Bytes, Option<Viewer>) {
    let mut file = None;
    let (report, view) = solve_with_view(cfg, resume, profile, |_, _, frame| {
        if let Some(frame) = frame.filter(|f| f.finished) {
            file = Some(frame.encode_for_browsing(cfg).unwrap());
        }
        true
    })
    .unwrap();
    (report, file.unwrap(), view)
}

fn compare(view: &Viewer, data: &Bytes, profile: Profile, line: &[&str]) -> Value {
    assert!(view.matches(data));
    let path = cards(line);
    let expected = leg_with_profile(data, &path, profile).unwrap();
    let result = view.project(&path).unwrap();
    assert_eq!(result, expected, "different report for {line:?}");
    result
}

fn reject(view: &Viewer, data: &Bytes, profile: Profile, line: &[&str]) {
    let path = cards(line);
    assert_eq!(
        view.project(&path).unwrap_err(),
        leg_with_profile(data, &path, profile).unwrap_err(),
        "different error for {line:?}"
    );
}

#[test]
fn flop_switches_turns_and_rivers_without_revealing_future_cards() {
    let mut cfg = input();
    cfg["board"] = json!(["Js", "8h", "4c"]);
    cfg["algorithm"] = json!("dcfr");
    cfg["export_runout"] = json!(["Tc", "2c"]);
    let p = Profile::Standard;
    let (original, file, view) = solve(&cfg, None, p);
    let view = view.unwrap();
    assert!(view.matches(&file.clone()));
    assert!(!view.matches(&Bytes::copy_from_slice(&file)));
    assert_eq!(compare(&view, &file, p, &["Tc", "2c"]), original);
    let flop = compare(&view, &file, p, &[]);
    let turn = compare(&view, &file, p, &["2c"]);
    let river = compare(&view, &file, p, &["2c", "Tc"]);
    assert_ne!(original["nodes"], river["nodes"]);
    assert!(flop.get("river_quality").is_none());
    assert!(flop.get("turn_quality").is_none());
    assert!(turn.get("river_quality").is_none());
    let by_source = |report: &Value, field: &str| {
        report[field]
            .as_object()
            .unwrap()
            .values()
            .map(|item| (item["source_id"].as_u64().unwrap(), item.clone()))
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    assert!(!by_source(&turn, "turn_quality").is_empty());
    assert_eq!(
        by_source(&turn, "turn_quality"),
        by_source(&river, "turn_quality")
    );
    let expected = by_source(&flop, "flop_quality");
    assert_eq!(expected.len(), flop["nodes"].as_array().unwrap().len());
    for report in [&original, &turn, &river] {
        assert_eq!(by_source(report, "flop_quality"), expected);
    }
    for report in [&original, &river] {
        let audit = report["river_quality"].as_object().unwrap();
        let rivers = report["nodes"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|node| node["board"].as_array().unwrap().len() == 5)
            .collect::<Vec<_>>();
        assert_eq!(audit.len(), rivers.len());
        assert!(!rivers.is_empty());
        for node in rivers {
            let row = &audit[&node["id"].to_string()];
            assert_eq!(row["source_id"], node["source_id"]);
            assert_eq!(row["board"], node["board"]);
        }
    }
    for report in [&original, &flop, &turn, &river] {
        assert_eq!(report["nodes"][0]["combos"], flop["nodes"][0]["combos"]);
        assert_eq!(report["oop_ev"], flop["oop_ev"]);
        assert_eq!(report["ip_ev"], flop["ip_ev"]);
    }
    for bad in [&["2c", "2c"][..], &["Js"], &["2c", "Tc", "3h"], &["bad"]] {
        reject(&view, &file, p, bad);
    }
    compare(&view, &file, p, &["As", "3h"]);
    compare(&view, &file, p, &["2c", "3h"]);
    assert_eq!(compare(&view, &file, p, &["2c", "Tc"]), river);
}

#[test]
fn early_stop_root_only_reopens_exact_bets_and_locked_river() {
    let mut cfg = input();
    cfg["large_tree"] = json!(true);
    cfg["exact_actions"] = json!([
        {"path":[],"to":[3]}, {"path":[3],"to":[7]}, {"path":[0],"to":[4]}
    ]);
    cfg["export_runout"] = json!(["2c"]);
    let p = Profile::Workstation;
    let pilot = solve_with_profile(&cfg, None, p, |_, _, _| true).unwrap();
    let river = pilot["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|node| node["board"].as_array().unwrap().len() == 5 && node["actor"] == "oop")
        .unwrap();
    cfg.as_object_mut().unwrap().remove("export_runout");
    cfg["locks"] = json!([
        {"node":0,"combo":"AsKd","strategy":[0.5,0.25,0.25]},
        {"node":river["source_id"],"combo":"AsKd","strategy":[0.2,0.8]}
    ]);
    cfg["root_only"] = json!(true);
    cfg["iterations"] = json!(60);
    cfg["target_gap"] = json!(100);
    let (original, file, view) = solve(&cfg, None, p);
    assert_eq!(original["iterations"], 25);
    assert_eq!(original["stop_reason"], "target");
    assert_eq!(original["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(original["turn_quality"].as_object().unwrap().len(), 1);
    let view = view.unwrap();
    let opened = compare(&view, &file, p, &["2c"]);
    assert_eq!(opened["root_only"], false);
    assert_eq!(opened["turn_quality"]["0"], original["turn_quality"]["0"]);
    assert_eq!(opened["lock_count"], 2);
    assert_eq!(opened["curve"], original["curve"]);
    let locked = &opened["nodes"][river["id"].as_u64().unwrap() as usize]["combos"][0];
    assert_eq!(locked["locked"], true);
    assert_eq!(locked["strategy"], json!([0.2, 0.8]));
    compare(&view, &file, p, &[]);
    compare(&view, &file, p, &["As"]);
    assert!(open_with_view(file.clone(), &[], Profile::Standard, |_, _, _| true).is_err());
    let (other, imported) =
        open_with_view(file.clone(), &cards(&["2c"]), p, |_, _, _| true).unwrap();
    assert_eq!(opened, other);
    compare(&imported.unwrap(), &file, p, &["Ks"]);
}

#[test]
fn unindexed_pause_can_be_opened_and_resumed_with_blocked_runouts() {
    // Each hand has exactly one compatible opponent. After dealing As, both
    // ranges are non-empty but only the mutually blocked Kc hands survive.
    let mut cfg = input();
    cfg["oop"] = json!(["AsKd", "KcQh"]);
    cfg["ip"] = json!(["AsTd", "KcJd"]);
    cfg["iterations"] = json!(5);
    let p = Profile::Standard;
    let mut archived = None;
    let interrupted = solve_with_profile(&cfg, None, p, |n, _, frame| {
        if let Some(frame) = frame.filter(|_| n == 2) {
            assert!(!frame.finished);
            archived = Some(Bytes::from(frame.encode().unwrap()));
            return false;
        }
        true
    });
    assert_eq!(interrupted.unwrap_err(), "Cancelled");
    let file = archived.unwrap();
    let (opened, view) = open_with_view(file.clone(), &[], p, |_, _, _| true).unwrap();
    let view = view.unwrap();
    assert_eq!(opened["iterations"], 2);
    assert_eq!(opened["curve"][0]["iterations"], 2);
    assert_eq!(compare(&view, &file, p, &[]), opened);
    reject(&view, &file, p, &["As"]);
    reject(&view, &file, p, &["Kc"]);
    compare(&view, &file, p, &["Kd"]);
    let (resumed, next, latest) = solve(&cfg, Some(&file), p);
    assert_eq!(resumed["iterations"], 5);
    assert!(!view.matches(&next));
    compare(&latest.unwrap(), &next, p, &["Jd"]);
    compare(&view, &file, p, &["Jd"]);
    let mut bad = file.to_vec();
    let middle = bad.len() / 2;
    bad[middle] ^= 1;
    assert!(open_with_view(Bytes::from(bad), &[], p, |_, _, _| true).is_err());
}

#[test]
fn river_only_keeps_portable_export_without_an_unused_index() {
    let mut cfg = input();
    cfg["board"] = json!(["Js", "8h", "4c", "3h", "2c"]);
    cfg["export_runout"] = json!([]);
    let p = Profile::Standard;
    let (report, file, view) = solve(&cfg, None, p);
    assert!(view.is_none());
    let (opened, imported) = open_with_view(file.clone(), &[], p, |_, _, _| true).unwrap();
    assert!(imported.is_none());
    assert_eq!(opened, report);
    assert_eq!(opened, leg_with_profile(&file, &[], p).unwrap());
}
