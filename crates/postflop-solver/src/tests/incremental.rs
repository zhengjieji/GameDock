use super::*;
use bytes::Bytes;
use std::io::Cursor;
use Profile::{HighMemory, Standard, Workstation};

fn range(board: &[&str]) -> Vec<String> {
    let cards: Vec<_> = (0..52)
        .map(cards::name)
        .filter(|card| !board.contains(&card.as_str()))
        .collect();
    let mut hands = Vec::new();
    for (i, a) in cards.iter().enumerate() {
        for b in &cards[..i] {
            hands.push(format!("{a}{b}"));
        }
    }
    hands
}

#[test]
fn wide_flop_estimate_accounts_for_completed_work_without_waiving_limits() {
    // The public geometry of the wide 2c 5d 8s exercise. No training or
    // multi-GiB allocations are needed to check the exact pass budget.
    let board = ["2c", "5d", "8s"];
    let hands = range(&board);
    let mut q = json!({"board":board, "oop":hands[..1148], "ip":hands,
        "pot":11, "stack":195, "min_bet":2, "bets":[50], "large_tree":true,
        "iterations":200, "export_runout":["Ac","Kd"]});
    let fresh = estimate_with_profile(&q, Workstation).unwrap();
    assert_eq!(fresh["max_iterations"], 118);
    assert_eq!(fresh["reasons"], json!(["work"]));
    assert_eq!(
        fresh,
        estimate_resume_with_profile(&q, 0, Workstation).unwrap()
    );
    assert_eq!(estimate_with_profile(&q, HighMemory).unwrap()["fits"], true);
    let view = estimate_resume_with_profile(&q, 200, Workstation).unwrap();
    assert_eq!(view["fits"], true);
    assert_eq!(view["max_iterations"], 318);
    assert_eq!(view["work_per_pass"], fresh["work_per_pass"]);
    assert_eq!(
        estimate_resume_with_profile(&q, 200, Standard).unwrap()["reasons"],
        json!(["workstation"])
    );
    q["iterations"] = json!(318);
    assert_eq!(
        estimate_resume_with_profile(&q, 200, Workstation).unwrap()["fits"],
        true
    );
    q["iterations"] = json!(319);
    assert_eq!(
        estimate_resume_with_profile(&q, 200, Workstation).unwrap()["reasons"],
        json!(["work"])
    );
    q["iterations"] = json!(20_000);
    assert_eq!(
        estimate_resume_with_profile(&q, 19_999, Workstation).unwrap()["max_iterations"],
        20_000
    );
    assert!(estimate_resume_with_profile(&q, usize::MAX, Workstation).is_err());
    q.as_object_mut().unwrap().remove("export_runout");
    assert_eq!(
        estimate_resume_with_profile(&q, 20_000, Workstation).unwrap()["reasons"],
        json!(["export_bytes"])
    );
    q["export_runout"] = json!([]);
    q["street_menus"] =
        json!([{"street":"flop","bets":[33,75],"raises":[],"max_raises":0,"allow_all_in":false}]);
    let large = estimate_resume_with_profile(&q, 20_000, Workstation).unwrap();
    assert!(large["reasons"]
        .as_array()
        .unwrap()
        .contains(&json!("tree_bytes")));
}

#[test]
fn credit_is_derived_from_a_valid_checkpoint_and_only_for_the_actual_steps() {
    let mut q = json!({"board":["As","Kd","2h","7s"], "oop":["AhAc","3c4c","9c8s"],
        "ip":["KsKh","QdQh","7h7c"], "pot":100, "stack":300, "min_bet":2,
        "bets":[33,75,100],"raises":[70],"max_raises":1, "iterations":20_000,"export_runout":[]});
    let cap = estimate_with_profile(&q, Standard).unwrap()["max_iterations"]
        .as_u64()
        .unwrap() as usize;
    assert!((5..19_997).contains(&cap));
    q["iterations"] = json!(cap);
    let file = snapshot(&q, 2);
    q["iterations"] = json!(cap + 2);
    assert!(solve(&q).unwrap_err().contains("Work limit"));
    let mut first = None;
    let cancelled = solve_with_profile(&q, Some(&file), Standard, |n, total, frame| {
        if frame.is_some() {
            first = Some((n, total));
            return false;
        }
        true
    });
    assert_eq!(cancelled.unwrap_err(), "Cancelled");
    assert_eq!(first, Some((3, cap + 2)));
    let mut corrupt = file.clone();
    *corrupt.last_mut().unwrap() ^= 1;
    assert!(
        solve_with_profile(&q, Some(&corrupt), Standard, |_, _, _| panic!(
            "bad checksum"
        ))
        .is_err()
    );
    q["iterations"] = json!(cap + 3);
    assert!(
        solve_with_profile(&q, Some(&file), Standard, |_, _, _| true)
            .unwrap_err()
            .contains("Work limit")
    );
    q["completed"] = json!(cap);
    assert!(estimate_with_profile(&q, Standard).is_err());
    assert!(solve_with_profile(&q, None, Standard, |_, _, _| true).is_err());
}

fn compare_views(input: &Value, file: Bytes, viewer: Viewer, profile: Profile) {
    let sidecar = viewer.seek_bytes(input).unwrap();
    let line = ["4d".to_owned()];
    let direct = leg_with_profile(&file, &line, profile).unwrap();
    let (opened, reindexed) = open_with_view(file.clone(), &[], profile, |n, total, frame| {
        assert_eq!(n, total);
        assert!(frame.is_none());
        true
    })
    .unwrap();
    assert_eq!(opened, viewer.project(&[]).unwrap());
    assert_eq!(direct, reindexed.unwrap().project(&line).unwrap());
    let from_disk = project_seek(&mut Cursor::new(&file), &sidecar, input, profile, &line).unwrap();
    assert_eq!(from_disk.result, direct);
    assert!(from_disk.read_bytes < file.len());
}

#[test]
fn tightening_a_reached_goal_preserves_history_and_reproducibility() {
    for curve in [false, true] {
        let mut q = polar();
        q["iterations"] = json!(100);
        q["target_gap"] = json!(1000);
        q["collect_curve"] = json!(curve);
        let original = snapshot(&q, 25);
        let restored = leg_from_checkpoint(&original, &[]).unwrap();
        assert_eq!(restored["stop_reason"], "target");
        assert!(checkpoint::inspect(&original).unwrap().goal_met);
        let gap = num(&restored["gap"]);
        assert!(gap > 0.0 && gap < 1000.0);
        for invalid in [
            json!(-1),
            json!(1001),
            json!(1000),
            json!(gap),
            json!(gap + 1.),
            Value::Null,
        ] {
            let mut changed = q.clone();
            changed["target_gap"] = invalid;
            assert!(solve_with_checkpoint(&changed, Some(&original), |_, _, f| {
                assert!(f.is_none(), "must reject before training");
                true
            })
            .is_err());
        }
        let mut removed = q.clone();
        removed.as_object_mut().unwrap().remove("target_gap");
        assert!(solve_with_checkpoint(&removed, Some(&original), |_, _, _| true).is_err());
        q["target_gap"] = json!(0.0);
        q["iterations"] = json!(53);
        let mut file = None;
        let resumed = solve_with_checkpoint(&q, Some(&original), |n, _, frame| {
            if let Some(frame) = frame {
                assert!(n > 25);
                if frame.finished {
                    file = Some(frame.encode().unwrap());
                }
            }
            true
        })
        .unwrap();
        assert_eq!(resumed, solve(&q).unwrap());
        assert_eq!(resumed["iterations"], 53);
        if curve {
            assert_eq!(resumed["curve"][0], restored["curve"][0]);
            assert_eq!(resumed["curve"][1]["iterations"], 50);
        }
        let file = file.unwrap();
        let info = checkpoint::inspect(&file).unwrap();
        assert!(!info.goal_met);
        assert_eq!(info.input, q);
        assert_eq!(info.request, q);
        q["iterations"] = json!(75);
        let chained = solve_with_checkpoint(&q, Some(&file), |_, _, _| true).unwrap();
        assert_eq!(chained, solve(&q).unwrap());
    }
}

#[test]
fn successive_exact_goal_hits_match_the_uninterrupted_policy_and_ev() {
    for algorithm in ["cfr_plus", "dcfr"] {
        let mut q = polar();
        q["algorithm"] = json!(algorithm);
        q["export_runout"] = json!([]);
        q["iterations"] = json!(250);
        q["target_gap"] = json!(0.);
        q["collect_curve"] = json!(true);
        // Use record lows, not an assumption that gap falls at each sample.
        let reference = solve(&q).unwrap();
        let mut records = Vec::new();
        for sample in reference["curve"].as_array().unwrap() {
            let gap = num(&sample["gap"]);
            if records.last().is_none_or(|&(_, best)| gap < best) {
                records.push((sample["iterations"].as_u64().unwrap(), gap));
            }
        }
        assert!(records.len() >= 3);
        for curve in [false, true] {
            let mut saved: Option<Vec<u8>> = None;
            q["collect_curve"] = json!(curve);
            for &(iteration, gap) in records.iter().take(3) {
                // An equality test on a round-tripped f64 exercises the exact
                // stopping boundary as well as the older no-curve format.
                q["target_gap"] = json!(gap);
                let mut next = None;
                let result = solve_with_checkpoint(&q, saved.as_deref(), |_, _, frame| {
                    if let Some(frame) = frame.filter(|f| f.finished) {
                        next = Some(frame.encode().unwrap());
                    }
                    true
                })
                .unwrap();
                assert_eq!(result["iterations"], iteration);
                assert_eq!(result["stop_reason"], "target");
                assert_eq!(result, solve(&q).unwrap());
                let file = next.unwrap();
                assert!(checkpoint::inspect(&file).unwrap().goal_met);
                assert_eq!(leg_from_checkpoint(&file, &[]).unwrap(), result);
                saved = Some(file);
            }
        }
    }
}

#[test]
fn tightening_cannot_add_a_schedule_or_change_the_tree() {
    let mut q = turn_input();
    let no_goal = snapshot(&q, 3);
    q["target_gap"] = json!(0.001);
    assert!(solve_with_checkpoint(&q, Some(&no_goal), |_, _, _| true).is_err());
    q["target_gap"] = json!(10.);
    let ongoing = snapshot(&q, 3);
    assert!(!checkpoint::inspect(&ongoing).unwrap().goal_met);
    q["target_gap"] = json!(11.);
    assert!(solve_with_checkpoint(&q, Some(&ongoing), |_, _, _| true).is_err());
    q["target_gap"] = json!(0.);
    assert_eq!(
        solve_with_checkpoint(&q, Some(&ongoing), |_, _, _| true).unwrap(),
        solve(&q).unwrap()
    );
    q["pot"] = json!(99);
    assert!(solve_with_checkpoint(&q, Some(&ongoing), |_, _, _| true).is_err());
}

#[test]
fn rechecking_a_target_costs_one_pass_only_when_the_sample_is_missing() {
    let mut q = json!({"board":["As","Kd","2h","7s"],"oop":["AhAc","3c4c","9c8s"],
        "ip":["KsKh","QdQh","7h7c"],"pot":100,"stack":300,"min_bet":2,
        "bets":[33,75,100],"raises":[70],"max_raises":1,"iterations":25,"export_runout":[]});
    let cap = estimate_with_profile(&q, Standard).unwrap()["max_iterations"]
        .as_u64()
        .unwrap() as usize;
    assert!((25..19_975).contains(&cap));
    for curve in [false, true] {
        q["iterations"] = json!(25);
        q["target_gap"] = json!(1000.);
        q["collect_curve"] = json!(curve);
        let file = snapshot(&q, 25);
        assert!(checkpoint::inspect(&file).unwrap().goal_met);
        q["target_gap"] = json!(0.);
        let limit = 25 + cap - usize::from(!curve);
        for (total, expected) in [(limit, "Cancelled"), (limit + 1, "Work limit")] {
            q["iterations"] = json!(total);
            let err = solve_with_profile(&q, Some(&file), Standard, |n, _, _| n == 25).unwrap_err();
            assert!(err.contains(expected), "{curve} {total}: {err}");
        }
    }
}

#[test]
fn high_memory_archive_and_sidecar_are_portable_within_workstation_resources() {
    let mut q = turn_input();
    q["large_tree"] = json!(true);
    q["export_runout"] = json!([]);
    q["iterations"] = json!(4);
    let mut file = None;
    let (_, viewer) = solve_with_view(&q, None, HighMemory, |_, _, frame| {
        if let Some(f) = frame.filter(|f| f.finished) {
            file = Some(f.encode_for_browsing(&q).unwrap());
        }
        true
    })
    .unwrap();
    let file = file.unwrap();
    let viewer = viewer.unwrap();
    assert!(project_seek(
        &mut Cursor::new(&file),
        &viewer.seek_bytes(&q).unwrap(),
        &q,
        Standard,
        &["4d".into()]
    )
    .is_err());
    compare_views(&q, file.clone(), viewer, Workstation);
    q["iterations"] = json!(5);
    let resumed = solve_with_profile(&q, Some(&file), Workstation, |_, _, _| true).unwrap();
    assert_eq!(
        resumed,
        solve_with_profile(&q, None, HighMemory, |_, _, _| true).unwrap()
    );
}

// Cross an actual production budget with real accumulators. Keep debug
// runs quick; the release test executes one full standard job plus one step.
#[test]
#[cfg_attr(debug_assertions, ignore = "full standard budget, run in release mode")]
fn cumulative_checkpoint_past_one_job_limit_reopens_and_resumes() {
    let board = ["As", "Kd", "2h", "7s"];
    let hands = range(&board);
    let mut q = json!({"board":board,"oop":hands[..512],"ip":hands[512..1024],
        "pot":100,"stack":200,"bets":[50],"algorithm":"dcfr","threads":4,
        "iterations":1,"collect_curve":true,"export_runout":[]});
    let cap = estimate_with_profile(&q, Standard).unwrap()["max_iterations"]
        .as_u64()
        .unwrap() as usize;
    assert!((1..19_998).contains(&cap));
    q["iterations"] = json!(cap);
    let initial = snapshot(&q, cap);
    q["iterations"] = json!(cap + 1);
    assert!(solve_with_profile(&q, None, Standard, |_, _, _| true)
        .unwrap_err()
        .contains("Work limit"));
    let mut file = None;
    let (_, viewer) = solve_with_view(&q, Some(&initial), Standard, |n, total, frame| {
        assert_eq!(total, cap + 1);
        if let Some(f) = frame {
            assert_eq!(n, cap + 1);
            file = Some(f.encode_for_browsing(&q).unwrap());
        }
        true
    })
    .unwrap();
    let file = file.unwrap();
    assert_eq!(checkpoint::inspect(&file).unwrap().iterations, cap + 1);
    assert_eq!(checkpoint::open_metadata(&file, Standard).unwrap().input, q);
    compare_views(&q, file.clone(), viewer.unwrap(), Standard);
    q["iterations"] = json!(cap + 2);
    let resumed = solve_with_profile(&q, Some(&file), Standard, |_, _, _| true).unwrap();
    assert_eq!(resumed["iterations"], cap + 2);
}
