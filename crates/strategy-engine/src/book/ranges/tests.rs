use super::*;
use crate::study;
use std::collections::HashMap;

const F: i64 = -1;
const C: i64 = 0;
const X: i64 = -2;
const JAM: i64 = -3;

fn request(players: usize, line: &[i64]) -> Value {
    let history = line
        .iter()
        .map(|&v| match v {
            F => json!({"action":"fold"}),
            C => json!({"action":"call"}),
            X => json!({"action":"check"}),
            JAM => json!({"action":"all_in"}),
            _ => json!({"action":"raise_to","to":v}),
        })
        .collect::<Vec<_>>();
    json!({"players":players,"sb":1,"bb":2,"buy_in":200,"board":["Js","8h","4c"],"history":history})
}

#[test]
fn full_flop_presets_follow_dealt_position_dead_money_and_all_combos() {
    type Preset = (usize, &'static [i64], usize, usize, u64, u64, usize, usize);
    let presets: &[Preset] = &[
        (2, &[5, C], 1, 0, 10, 195, 1151, 1176),
        (6, &[F, F, F, 5, F, C], 5, 3, 11, 195, 1151, 1176),
        (6, &[F, F, F, 5, F, 12, C], 5, 3, 25, 188, 593, 156),
        (9, &[F, F, F, F, 5, F, C, F, F], 4, 6, 13, 195, 209, 168),
        (9, &[F, F, F, F, 5, F, 13, F, F, C], 4, 6, 29, 187, 99, 149),
    ];
    for &(players, line, oop, ip, pot, stack, a, b) in presets {
        let q = request(players, line);
        let r = study("book_ranges", &q).unwrap();
        assert_eq!(r["board"], q["board"]);
        assert_eq!(r["oop_seat"], oop);
        assert_eq!(r["ip_seat"], ip);
        assert_eq!(r["pot"], pot);
        assert_eq!(r["stack"], stack);
        assert_eq!(r["min_bet"], 2);
        assert_eq!(r["projection"]["exact"], true);
        assert_eq!(r["projections"], json!([]));
        assert_eq!(
            r["version"],
            study("book_meta", &json!({})).unwrap()["version"]
        );
        assert_eq!(r["oop"].as_array().unwrap().len(), a);
        assert_eq!(r["ip"].as_array().unwrap().len(), b);
        assert_eq!(r["actors"].as_array().unwrap().len(), line.len());
    }
}

// Independent reference: replay prefixes via the public 169-class lookup
// and match an exact action in every row before enumerating actual cards.
fn reference(q: &Value, projected: &[i64]) {
    let result = derive(q).unwrap();
    let mut prefix = q.clone();
    prefix.as_object_mut().unwrap().remove("board");
    prefix["hero"] = json!("AsKd");
    prefix["table"] = json!(true);
    let mut classes: HashMap<(usize, String), f64> = HashMap::new();
    let mut actors = vec![];
    for (i, action) in request(2, projected)["history"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
    {
        prefix["history"] = json!(&q["history"].as_array().unwrap()[..i]);
        let table = study("book", &prefix).unwrap();
        assert_eq!(
            result["depth_projections"][i]["projection"],
            table["projection"]
        );
        let seat = table["position"].as_u64().unwrap() as usize;
        assert_eq!(result["depth_projections"][i]["seat"], seat);
        assert_eq!(result["depth_projections"][i]["step"], i + 1);
        actors.push(seat);
        let to = action["to"].as_u64().unwrap_or(0);
        for row in table["table"].as_array().unwrap() {
            let p = row["actions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|a| a["action"] == action["action"] && a["to"] == to)
                .unwrap()["frequency"]
                .as_f64()
                .unwrap();
            *classes
                .entry((seat, row["class"].as_str().unwrap().to_owned()))
                .or_insert(1.) *= p;
        }
    }
    assert_eq!(result["actors"], json!(actors));
    let board = q["board"].as_array().unwrap();
    for side in ["oop", "ip"] {
        let pos = result[format!("{side}_seat")].as_u64().unwrap() as usize;
        let mut holdings = HashMap::new();
        for r in result[side].as_array().unwrap() {
            let combo = r["combo"].as_str().unwrap();
            assert!(holdings
                .insert(combo, r["weight"].as_f64().unwrap())
                .is_none());
        }
        for i in 1..52 {
            for j in 0..i {
                let a = card(i);
                let b = card(j);
                let combo = a.clone() + &b;
                let class = format!(
                    "{}{}{}",
                    &a[..1],
                    &b[..1],
                    if i / 4 == j / 4 {
                        ""
                    } else if i % 4 == j % 4 {
                        "s"
                    } else {
                        "o"
                    }
                );
                let expected = if board.iter().any(|c| c == &a || c == &b) {
                    0.
                } else {
                    classes[&(pos, class)]
                };
                let actual = holdings.remove(combo.as_str()).unwrap_or(0.);
                assert_eq!(actual, expected, "{side} {combo}");
            }
        }
        assert!(holdings.is_empty());
    }
}

#[test]
fn all_class_products_match_lookup_and_project_only_probabilities() {
    reference(
        &request(9, &[F, F, F, F, 5, F, 13, F, F, C]),
        &[F, F, F, F, 5, F, 13, F, F, C],
    );
    let q = request(2, &[6, 18, C]);
    let r = derive(&q).unwrap();
    assert_eq!(
        r["projections"],
        json!([{"step":1,"seat":0,"to":6,"projected_to":5},
                                          {"step":2,"seat":1,"to":18,"projected_to":19}])
    );
    assert_eq!(r["pot"], 36);
    assert_eq!(r["stack"], 182);
    reference(&q, &[5, 19, C]);
}

#[test]
fn checks_limpers_nonstandard_antes_and_every_table_size() {
    for n in 2..=9 {
        let mut line = vec![F; n - 2];
        line.extend([C, X]);
        let mut q = request(n, &line);
        q["sb"] = json!(2);
        q["bb"] = json!(5);
        q["ante"] = json!(1);
        q["buy_in"] = json!(303);
        q["board"] = json!(["As", "Ac", "Ah"]);
        if n < 6 {
            let r = derive(&q).unwrap();
            assert_eq!(r["pot"], 10 + n);
            assert_eq!(r["stack"], 297);
            reference(&q, &line);
        } else {
            // These antes project to .25 BB. Every BB class here raises
            // facing the limp. At eight and nine seats BTN also never folds.
            let err = derive(&q).unwrap_err();
            assert!(err.contains("权重为零"), "{err}");
            let mut prefix = q.clone();
            prefix.as_object_mut().unwrap().remove("board");
            prefix["hero"] = json!("AsKd");
            prefix["table"] = json!(true);
            prefix["history"].as_array_mut().unwrap().pop();
            let chart = study("book", &prefix).unwrap();
            for row in chart["table"].as_array().unwrap() {
                assert_eq!(row["actions"][0]["action"], "check");
                assert_eq!(row["actions"][0]["frequency"], 0.);
            }
        }
        if n >= 8 {
            line.truncate(n - 3);
            line.extend([11, F, C]);
        } else {
            line.truncate(n - 2);
            line.extend([11, C]);
        }
        q["history"] = request(n, &line)["history"].take();
        let r = derive(&q).unwrap();
        assert_eq!(r["pot"], 22 + n + if n >= 8 { 2 } else { 0 });
        assert_eq!(r["stack"], 291);
        assert_eq!(r["min_bet"], 5);
        assert_eq!(r["oop_seat"], if n == 2 || n >= 8 { n - 1 } else { n - 2 });
        assert_eq!(r["projection"]["exact"], false);
        reference(&q, &line);
    }
}

#[test]
fn reject_bad_board_incomplete_and_unsupported_lines() {
    for q in [
        request(2, &[5]),
        request(3, &[C, C, X]),
        request(2, &[JAM, C]),
        request(2, &[200, C]),
        request(2, &[F]),
        request(2, &[5, C, X]),
        request(2, &[3, C]),
        request(2, &[X]),
        request(10, &[]),
        request(2, &[5; 129]),
    ] {
        assert!(derive(&q).is_err(), "{q}");
    }
    let mut q = request(2, &[4, C]);
    q["buy_in"] = json!(5);
    assert!(derive(&q).unwrap_err().contains("非全压加注尺寸"));
    let mut q = request(2, &[6, 19, C]);
    q["buy_in"] = json!(20);
    assert!(derive(&q).unwrap_err().contains("权重为零"));
    let mut q = request(2, &[5, C]);
    for board in [
        json!(["As", "As", "7d"]),
        json!(["Ac", "Ts"]),
        json!(["Js", "8h", "4c", "Ad"]),
        json!(["As", "Qx", "Td"]),
        json!(["🂡", "Qs", "4d"]),
    ] {
        q["board"] = board;
        assert!(derive(&q).is_err());
    }
    for (field, value) in [
        ("hero", json!("AsKs")),
        ("rake_bps", json!(10)),
        ("ante", json!(u64::MAX)),
        ("sb", json!(0)),
        ("buy_in", json!(2)),
        ("buy_in", json!(1_000_000_001)),
    ] {
        let mut q = request(2, &[5, C]);
        q[field] = value;
        assert!(derive(&q).is_err());
    }
    let mut q = request(2, &[600_000_000, C]);
    q["buy_in"] = json!(1_000_000_000);
    assert!(derive(&q).unwrap_err().contains("上限"));
}

#[test]
fn uneven_stacks_replay_effective_depth_per_decision() {
    let moves = [F, F, F, 5, F, C];
    let mut q = request(6, &moves);
    let regular = derive(&q).unwrap();
    q.as_object_mut().unwrap().remove("buy_in");
    q["stacks"] = json!(vec![200; 6]);
    assert_eq!(derive(&q).unwrap(), regular);
    // BTN (seat 3) opens. Seat 4 still covers BB until it folds.
    q["stacks"] = json!([260, 200, 100, 80, 300, 210]);
    let result = derive(&q).unwrap();
    let actual: Vec<f64> = result["depth_projections"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["projection"]["actual_depth_bb"].as_f64().unwrap())
        .collect();
    assert_eq!(actual, [130., 100., 50., 40., 105., 40.]);
    assert_eq!(result["stack"], 75);
    assert_eq!(result["pot"], 11);
    assert_eq!(result["oop_seat"], 5);
    assert_eq!(result["ip_seat"], 3);
    reference(&q, &moves);
    q["stacks"] = json!([260, 200, 100, 210, 300, 80]);
    assert_eq!(derive(&q).unwrap()["stack"], 75);
    reference(&q, &moves);
}

#[test]
fn stacks_must_be_unambiguous_and_allow_a_live_heads_up_flop() {
    let mut q = request(2, &[5, C]);
    q["stacks"] = json!([60, 100]);
    assert!(derive(&q).is_err());
    q["buy_in"] = Value::Null;
    assert!(derive(&q).is_err());
    q.as_object_mut().unwrap().remove("buy_in");
    for stacks in [
        json!(null),
        json!([]),
        json!([200]),
        json!([200, 200, 200]),
        json!([1, 50]),
        json!([200, 1_000_000_001]),
        json!([5, 50]),
        json!([50, 5]),
    ] {
        q["stacks"] = stacks;
        assert!(derive(&q).is_err(), "{q}");
    }
}
