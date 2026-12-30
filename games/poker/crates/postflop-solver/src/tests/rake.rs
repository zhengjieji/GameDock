use super::*;

#[test]
fn unpaid_wagers_are_refunded_before_rake_and_gap_is_unilateral() {
    let mut q = polar();
    q["oop"] = json!(["AsAd"]);
    q["iterations"] = json!(1);
    q["rake_bps"] = json!(1000);
    q["rake_cap"] = json!(18);
    q["locks"] = json!([
        {"node":1,"combo":"KsKh","strategy":[0,1]},
        {"node":3,"combo":"KsKh","strategy":[0.25,0.75]}
    ]);
    let r = solve(&q).unwrap();
    // OOP always wins at showdown. A pot-sized shove returns 90 on a
    // fold and 182 on a call. OOP's initial policy is uniform, even
    // when facing a shove after checking.
    let ev = &r["nodes"][0]["combos"][0]["action_ev"];
    close(num(&ev[0]), 91.);
    close(num(&ev[1]), 159.);
    close(num(&r["oop_ev"]), 125.);
    close(num(&r["ip_ev"]), -40.);
    close(num(&r["expected_rake"]), 15.);
    close(num(&r["gap"]), 57.);
    close(num(&r["river_quality"]["0"]["oop_gain"]), 57.);
}

#[test]
fn board_chop_and_all_in_runouts_charge_once() {
    let mut q = json!({
      "board":["As","Ks","Qs","Js","Ts"],"pot":101,"stack":100,
      "bets":[],"oop":["2h3h"],"ip":["4c5c"],"iterations":1,
      "rake_bps":500,"rake_cap":7
    });
    let r = solve(&q).unwrap();
    close(num(&r["oop_ev"]), 48.);
    close(num(&r["ip_ev"]), 48.);
    close(num(&r["expected_rake"]), 5.);
    close(num(&r["gap"]), 0.);
    q["board"] = json!(["2s", "2c", "2d"]);
    q["bets"] = json!([100]);
    q["root_only"] = json!(true);
    q["threads"] = json!(4);
    q["locks"] = json!([{"node":0,"combo":"2h3h","strategy":[0,1]}]);
    // The IP call node is the last in the flop tree. Every board
    // preserves quads against two distinct unpaired hole cards.
    q["ip"] = json!(["4c8h"]);
    let last = solve(&q).unwrap()["node_count"].as_u64().unwrap() - 1;
    q["locks"]
        .as_array_mut()
        .unwrap()
        .push(json!({"node":last,"combo":"4c8h","strategy":[0,1]}));
    let r = solve(&q).unwrap();
    close(num(&r["oop_ev"]), 194.);
    close(num(&r["ip_ev"]), -100.);
    close(num(&r["expected_rake"]), 7.);
    close(num(&r["gap"]), 0.);
}

#[test]
fn resumes_and_recomputes_gain_for_each_raked_profile() {
    let mut q = turn_input();
    q["rake_bps"] = json!(550);
    q["rake_cap"] = json!(12);
    q["iterations"] = json!(52);
    q["threads"] = json!(3);
    q["backend"] = json!("auto");
    q["collect_curve"] = json!(true);
    for algorithm in ["dcfr", "cfr_plus"] {
        q["algorithm"] = json!(algorithm);
        let r = solve(&q).unwrap();
        assert_eq!(r["backend"], "cpu");
        let audit = &r["turn_quality"]["0"];
        close(
            num(&r["gap"]),
            num(&audit["oop_gain"]) + num(&audit["ip_gain"]),
        );
        assert!(num(&r["expected_rake"]) > 0.);
        let bytes = snapshot(&q, 27);
        let restore =
            |request: &Value| solve_with_checkpoint(request, Some(&bytes), |_, _, _| true);
        assert_eq!(restore(&q).unwrap(), r);
        let mut changed = q.clone();
        changed["rake_cap"] = json!(13);
        assert!(restore(&changed).is_err());
    }
}

#[test]
fn invalid_fees_and_unsupported_devices_fail_before_training() {
    for (rate, cap, backend) in [
        (10001, 1, "cpu"),
        (500, 0, "cpu"),
        (1, 1_000_000_001, "cpu"),
        (500, 5, "cuda"),
    ] {
        let mut q = polar();
        q["rake_bps"] = json!(rate);
        q["rake_cap"] = json!(cap);
        q["backend"] = json!(backend);
        assert!(estimate(&q, false).is_err());
        assert!(solve(&q).is_err());
    }
}
