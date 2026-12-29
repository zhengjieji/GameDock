use arena_core::{hand_rank, Hand, Stakes};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};
use strategy_engine::study;

fn solve(q: &Value) -> Value {
    study("showdown", q).unwrap()
}

fn near(v: &Value, expected: f64) {
    let x = v.as_f64().unwrap();
    assert!((x - expected).abs() <= 1e-12, "{x} vs {expected}");
}

fn river() -> Value {
    json!({"button":0,"board":["As","Ks","Qs","Js","Ts"],"seats":[
        {"paid":20,"cards":["2c","3d"]},{"paid":5,"cards":[]},
        {"paid":10,"cards":["5d","6d"]},{"paid":20,"cards":["9d","8d"]}
    ],"rake_bps":375,"rake_cap":2})
}

#[test]
fn dead_money_is_not_a_boundary_and_odd_chips_restart_after_button_for_each_pot() {
    let mut q = river();
    let r = solve(&q);
    assert_eq!(r["boards"], 1);
    assert_eq!(r["next"], json!([]));
    assert_eq!(r["pot"], 55);
    assert_eq!(r["rake"], 2);
    assert_eq!(r["pots"].as_array().unwrap().len(), 2);
    let main = &r["pots"][0];
    let side = &r["pots"][1];
    assert_eq!(main["gross"], 35);
    assert_eq!(main["rake"], 1);
    assert_eq!(main["eligible"], json!([0, 2, 3]));
    assert_eq!(side["gross"], 20);
    // Rounding 3.75% on this side pot alone would incorrectly give zero.
    assert_eq!(side["rake"], 1);
    assert_eq!(side["eligible"], json!([0, 3]));
    for (i, (payout, net)) in [(20., 0.), (0., -5.), (12., 2.), (21., 1.)]
        .into_iter()
        .enumerate()
    {
        near(&r["seats"][i]["payout"], payout);
        near(&r["seats"][i]["net"], net);
        near(&r["seats"][i]["scoop"], 0.);
        near(&r["seats"][i]["cash"], if i == 1 { 0. } else { 1. });
    }
    near(&main["seats"][2]["share"], 1. / 3.);
    near(&main["seats"][2]["payout"], 12.);
    near(&side["seats"][3]["share"], 0.5);
    near(&side["seats"][3]["payout"], 10.);
    near(&side["seats"][2]["share"], 0.);
    q["button"] = json!(3);
    near(&solve(&q)["seats"][0]["payout"], 22.);
    q["rake_cap"] = json!(1);
    let capped = solve(&q);
    assert_eq!(capped["pots"][1]["rake"], 0);
    near(&capped["seats"][3]["payout"], 21.);
}

#[test]
fn zero_prize_and_single_odd_chip_keep_rank_shares_distinct_from_cash_and_scoop() {
    let mut q = river();
    q["seats"] = json!([{"paid":1,"cards":["2h","3h"]},{"paid":1,"cards":["4h","5h"]}]);
    for (bps, paid) in [(7500, 1.), (10000, 0.)] {
        q["rake_bps"] = json!(bps);
        let r = solve(&q);
        for i in 0..2 {
            near(&r["pots"][0]["seats"][i]["tie"], 1.);
            near(&r["pots"][0]["seats"][i]["share"], 0.5);
            near(&r["seats"][i]["cash"], if i == 1 { paid } else { 0. });
            near(&r["seats"][i]["scoop"], 0.);
        }
    }
    q["board"] = json!(["As", "Ks", "Qs", "Js", "5d"]);
    let none = solve(&q);
    near(&none["pots"][0]["seats"][1]["win"], 1.);
    near(&none["seats"][1]["scoop"], 0.);
    // A dead contribution may match the large stack. A zero net main pot
    // contributes no award to the scoop of the only positive side pot.
    q["seats"][0]["paid"] = json!(10);
    q["seats"]
        .as_array_mut()
        .unwrap()
        .push(json!({"paid":10,"cards":[]}));
    q["rake_cap"] = json!(3);
    let side = solve(&q);
    assert_eq!(side["pots"][1]["eligible"], json!([0]));
    near(&side["seats"][0]["scoop"], 1.);
    near(&side["seats"][0]["payout"], 18.);
}

#[test]
fn live_table_settlements_match_including_returned_bets_folds_and_rake() {
    let mut rng = StdRng::seed_from_u64(497);
    let (mut splits, mut folded, mut sidepots) = (0, 0, 0);
    for n in 2..=9 {
        for game in 0..40 {
            let button = game % n;
            let (rake_bps, rake_cap) = [(0, 0), (475, 7), (10000, 10000), (3210, 200)][game % 4];
            let stakes = Stakes {
                sb: 1,
                bb: 2,
                ante: 1,
                rake_bps,
                rake_cap,
            };
            let stacks = (0..n).map(|_| rng.gen_range(2..=100)).collect();
            let mut hand = Hand::with_stakes_rng(stacks, button, stakes, &mut rng).unwrap();
            while let Some(i) = hand.actor() {
                let d = hand.decision(i).unwrap();
                let action = if i >= 2 && d.call > 0 && rng.gen_bool(0.35) {
                    folded += 1;
                    "fold"
                } else if d.all_in {
                    "all_in"
                } else if d.call > 0 {
                    "call"
                } else {
                    "check"
                };
                hand.act(i, action, 0).unwrap();
            }
            let table = hand.view(0);
            let seats: Vec<_> = table["seats"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| json!({"paid":s["paid"],"cards":s["cards"]}))
                .collect();
            let r = solve(
                &json!({"board":table["board"],"seats":seats,"button":button,
                "rake_bps":rake_bps,"rake_cap":rake_cap}),
            );
            assert_eq!(r["pot"], table["pot"]);
            assert_eq!(r["rake"], table["rake"]);
            sidepots += r["pots"].as_array().unwrap().len() - 1;
            for (i, seat) in seats.iter().enumerate() {
                let amount = table["payouts"][i].as_f64().unwrap();
                near(&r["seats"][i]["payout"], amount);
                near(
                    &r["seats"][i]["net"],
                    amount - seat["paid"].as_f64().unwrap(),
                );
                if r["pots"][0]["seats"][i]["tie"] == 1.0 {
                    splits += 1;
                }
            }
        }
    }
    assert!(folded > 0 && sidepots > 0 && splits > 0);
}

#[test]
fn ordered_reference_agrees_with_every_flop_and_turn_condition() {
    // Independently score all ordered turn/river pairs with the live hand
    // evaluator, then settle fixed main and side pots in clockwise order.
    let mut q = json!({"button":0,"board":["As","2d","9h"],"rake_bps":1000,"rake_cap":2,
        "seats":[{"paid":4,"cards":["Ah","Ac"]},{"paid":7,"cards":["Ks","Kh"]},
        {"paid":7,"cards":["7c","8c"]},{"paid":3,"cards":[]}]});
    let flop = solve(&q);
    let known = [51, 1, 30, 50, 48, 47, 46, 20, 24];
    let rest: Vec<_> = (0..52u8).filter(|c| !known.contains(c)).collect();
    let name = |c: u8| {
        format!(
            "{}{}",
            b"23456789TJQKA"[usize::from(c / 4)] as char,
            b"cdhs"[usize::from(c % 4)] as char
        )
    };
    assert_eq!(flop["boards"], 903);
    assert_eq!(flop["next"].as_array().unwrap().len(), 43);
    let mut total = [0_u64; 4];
    let mut cash = [0_u64; 4];
    let mut scoop = [0_u64; 4];
    for (j, &a) in rest.iter().enumerate() {
        q["board"] = json!(["As", "2d", "9h", name(a)]);
        let turn = solve(&q);
        let next = &flop["next"][j];
        assert_eq!(next["card"], name(a));
        assert_eq!(next["boards"], 42);
        assert_eq!(turn["boards"], 42);
        assert_eq!(turn["next"].as_array().unwrap().len(), 42);
        let mut chips = [0_u64; 4];
        for (k, &b) in rest.iter().filter(|&&c| c != a).enumerate() {
            let rank = [[50, 48], [47, 46], [20, 24]]
                .map(|[x, y]| hand_rank(&[51, 1, 30, a, b, x, y]).unwrap());
            let mut paid = [0_u64; 4];
            for (eligible, net) in [(&[1, 2, 0][..], 14), (&[1, 2][..], 5)] {
                let best = eligible.iter().map(|&i| rank[i]).max().unwrap();
                let winners: Vec<_> = eligible
                    .iter()
                    .copied()
                    .filter(|&i| rank[i] == best)
                    .collect();
                for (at, &i) in winners.iter().enumerate() {
                    paid[i] += (net / winners.len() + usize::from(at < net % winners.len())) as u64;
                }
            }
            let river = &turn["next"][k];
            assert_eq!(river["card"], name(b));
            assert_eq!(river["boards"], 1);
            for i in 0..4 {
                near(&river["payouts"][i], paid[i] as f64);
                total[i] += paid[i];
                chips[i] += paid[i];
                cash[i] += u64::from(paid[i] > 0);
                scoop[i] += u64::from(paid[i] == 19);
            }
        }
        for (i, &v) in chips.iter().enumerate() {
            near(&turn["seats"][i]["payout"], v as f64 / 42.);
            near(&next["payouts"][i], v as f64 / 42.);
        }
    }
    for i in 0..4 {
        near(&flop["seats"][i]["payout"], total[i] as f64 / 1806.);
        near(&flop["seats"][i]["cash"], cash[i] as f64 / 1806.);
        near(&flop["seats"][i]["scoop"], scoop[i] as f64 / 1806.);
    }
}

#[test]
fn legal_maximum_and_large_rake_product_do_not_overflow() {
    let half = (1_u64 << 52) - 1;
    let mut q = river();
    q["seats"] = json!([{"paid":half,"cards":["2d","3d"]},
        {"paid":half,"cards":["4d","5d"]},{"paid":1,"cards":[]}]);
    q["rake_bps"] = json!(10000);
    q["rake_cap"] = json!(1_000_000_000);
    let r = solve(&q);
    assert_eq!(r["pot"], (1_u64 << 53) - 1);
    assert_eq!(r["rake"], 1_000_000_000);
    near(&r["seats"][1]["payout"], (half - 499_999_999) as f64);
    near(&r["seats"][0]["net"], -500_000_000.);
    q["seats"][2]["paid"] = json!(2);
    assert!(study("showdown", &q).is_err());
}

#[test]
fn preflop_suit_symmetry_at_stakes_exceeding_u64_accumulation() {
    let paid = (1_u64 << 52) - 1;
    let r = solve(&json!({"button":0,"board":[],"seats":[
        {"paid":paid,"cards":["As","Ks"]},{"paid":paid,"cards":["Ah","Kh"]}]}));
    assert_eq!(r["boards"], 1_712_304);
    assert_eq!(r["next"], json!([]));
    for i in 0..2 {
        near(&r["seats"][i]["payout"], paid as f64);
        near(&r["seats"][i]["net"], 0.);
        near(&r["pots"][0]["seats"][i]["share"], 0.5);
    }
}

#[test]
fn invalid_spots_are_rejected_before_runout_enumeration() {
    for (key, value) in [
        ("unknown", json!(false)),
        ("button", json!(4)),
        ("button", json!(-1)),
        ("board", json!(["As", "Ks"])),
        ("board", json!(["As", "As", "Ks"])),
        ("board", json!(["As", "Ks", "3d"])),
        ("board", json!(["As", "Kx", "5c"])),
        ("rake_bps", json!(10001)),
        ("rake_cap", json!(0)),
        ("rake_cap", json!(1_000_000_001)),
        ("seats", json!([])),
        ("seats", json!([[10, ["Ad", "Ah"]], [10, ["Kd", "Kh"]]])),
        (
            "seats",
            json!([{"paid":1,"cards":[]},{"paid":1,"cards":[]}]),
        ),
        ("seats", json!(vec![json!({"paid":1,"cards":[]}); 10])),
    ] {
        let mut q = river();
        q[key] = value;
        assert!(study("showdown", &q).is_err(), "{q}");
    }
    for (key, value) in [
        ("folded", json!(false)),
        ("paid", json!(0)),
        ("paid", json!(21)),
        ("paid", json!(1.5)),
        ("paid", json!(-5)),
        ("paid", json!(u64::MAX)),
        ("cards", json!(["2c", "2c"])),
        ("cards", json!(["8d", "3c"])),
        ("cards", json!(["4c"])),
        ("cards", json!(["4c", "2s", "7d"])),
    ] {
        let mut q = river();
        q["seats"][0][key] = value;
        assert!(study("showdown", &q).is_err(), "{q}");
    }
    let mut q = river();
    q["seats"][1]["paid"] = json!(0);
    assert!(study("showdown", &q).is_ok());
    q["seats"][0]["cards"] = json!([]);
    q["seats"][3]["cards"] = json!([]);
    q["seats"][1] = json!({"paid":7,"cards":["2h","3h"]});
    assert!(study("showdown", &q).is_err());
}
