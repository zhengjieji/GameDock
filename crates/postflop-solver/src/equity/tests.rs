use super::*;
use arena_core::hand_rank;
use std::time::Instant;

fn solve(q: Value) -> Value {
    analyze(serde_json::from_value(q).unwrap()).unwrap()
}

fn near(actual: &Value, expected: f64) {
    let value = actual.as_f64().unwrap();
    assert!(
        (value - expected).abs() <= 3e-12 * expected.abs(),
        "{value:e} vs {expected:e}"
    );
}

type Holding = ([u8; 2], f64);
fn label([a, b]: [u8; 2]) -> String {
    name(a) + &name(b)
}
fn weighted(items: &[Holding]) -> Vec<Entry> {
    items
        .iter()
        .map(|&(cards, weight)| Entry::Weighted {
            combo: label(cards),
            weight,
        })
        .collect()
}

// Independent small-range oracle. Iterate ordered turns and rivers inside
// each joint hand; compare seven-card ranks directly without rank sweeps.
fn compare(board: &[u8], left: &[Holding], right: &[Holding]) {
    let actual = analyze(Request {
        board: board.iter().copied().map(name).collect(),
        oop: weighted(left),
        ip: weighted(right),
    })
    .unwrap();
    let mut total = [0.; 3];
    let mut next = [[0.; 3]; 52];
    let mut hands = [vec![[0.; 3]; left.len()], vec![[0.; 3]; right.len()]];
    let mut pairs = 0;
    for (i, &(a, aw)) in left.iter().enumerate() {
        for (j, &(b, bw)) in right.iter().enumerate() {
            if b.iter().any(|c| a.contains(c)) {
                continue;
            }
            pairs += 1;
            let deck: Vec<u8> = (0..52)
                .filter(|c| !board.contains(c) && !a.contains(c) && !b.contains(c))
                .collect();
            let mut observe = |extra: &[u8]| {
                let rank = |h: &[u8]| hand_rank(&[board, extra, h].concat()).unwrap();
                let (l, r) = (rank(&a), rank(&b));
                let k = if l > r {
                    0
                } else if r > l {
                    1
                } else {
                    2
                };
                let mass = aw * bw;
                total[k] += mass;
                hands[0][i][k] += mass;
                hands[1][j][k] += mass;
                if let Some(&card) = extra.first() {
                    next[card as usize][k] += mass;
                }
            };
            match board.len() {
                5 => observe(&[]),
                4 => {
                    for &river in &deck {
                        observe(&[river]);
                    }
                }
                _ => {
                    for &turn in &deck {
                        for &river in &deck {
                            if turn != river {
                                observe(&[turn, river]);
                            }
                        }
                    }
                }
            }
        }
    }
    let sum = |row: &[f64; 3]| row.iter().sum::<f64>();
    let equity = |row: &[f64; 3], seat: usize| (row[seat] + row[2] * 0.5) / sum(row);
    assert_eq!(actual["pairs"], pairs);
    assert_eq!(actual["runouts"], [990, 44, 1][board.len() - 3]);
    for (p, key) in ["oop", "ip"].into_iter().enumerate() {
        let side = &actual[key];
        near(&side["win"], total[p] / sum(&total));
        near(&side["tie"], total[2] / sum(&total));
        near(&side["equity"], equity(&total, p));
        let combos = side["combos"].as_array().unwrap();
        assert_eq!(combos.len(), hands[p].len());
        for (i, (row, amount)) in combos.iter().zip(&hands[p]).enumerate() {
            assert_eq!(row["combo"], label([left, right][p][i].0));
            near(&row["reach"], sum(amount) / sum(&total));
            if sum(amount) == 0. {
                for k in ["win", "tie", "equity"] {
                    assert!(row[k].is_null());
                }
            } else {
                near(&row["win"], amount[p] / sum(amount));
                near(&row["tie"], amount[2] / sum(amount));
                near(&row["equity"], equity(amount, p));
            }
        }
    }
    let mut rows = actual["next"].as_array().unwrap().iter();
    for (card, amount) in next.iter().enumerate() {
        if sum(amount) == 0. {
            continue;
        }
        let row = rows.next().unwrap();
        assert_eq!(row["card"], name(card as u8));
        near(&row["probability"], sum(amount) / sum(&total));
        near(&row["oop"], equity(amount, 0));
        near(&row["ip"], equity(amount, 1));
    }
    assert!(rows.next().is_none());
}

#[test]
fn ordered_oracle_covers_both_sweeps_ties_shared_combos_and_jitter() {
    let board = [46, 31, 8, 1, 3];
    for n in 3..=5 {
        for jitter in [0., 1e-13, 0.1] {
            let left = [
                ([51, 49], 0.75 + jitter),
                ([26, 27], 0.01),
                ([40, 41], 1.),
                ([23, 38], 1e-16),
                ([10, 50], 0.6),
            ];
            let right = [
                ([49, 51], 1.25),
                ([51, 44], 0.75),
                ([41, 40], 0.8 + jitter),
                ([36, 37], 1e-18),
                ([10, 23], 0.04),
            ];
            compare(&board[..n], &left, &right);
        }
    }
    compare(
        &[32, 36, 40, 44, 48],
        &[([50, 42], 0.1), ([3, 4], 1.)],
        &[([42, 50], 0.5), ([50, 1], 0.2)],
    );
}

#[test]
fn turn_conditionals_match_filtered_ranges_and_both_marginals_conserve_equity() {
    let left = [
        ([51, 49], 1.),
        ([26, 27], 0.25),
        ([40, 41], 0.9),
        ([23, 38], 1e-50),
    ];
    let right = [
        ([49, 51], 0.5),
        ([51, 44], 0.75),
        ([41, 40], 0.1),
        ([36, 37], 1e-72),
    ];
    let request = |turn: Option<u8>| {
        let legal = |items: &[Holding]| {
            weighted(
                &items
                    .iter()
                    .copied()
                    .filter(|(h, _)| turn.is_none_or(|card| !h.contains(&card)))
                    .collect::<Vec<_>>(),
            )
        };
        analyze(Request {
            board: [46, 31, 8].into_iter().chain(turn).map(name).collect(),
            oop: legal(&left),
            ip: legal(&right),
        })
        .unwrap()
    };
    let root = request(None);
    let mut mass = 0.;
    let mut recovered = [0.; 2];
    for row in root["next"].as_array().unwrap() {
        let card = (0..52).find(|&i| row["card"] == name(i)).unwrap();
        let fixed = request(Some(card));
        let p = row["probability"].as_f64().unwrap();
        mass += p;
        for (i, key) in ["oop", "ip"].into_iter().enumerate() {
            let conditional = fixed[key]["equity"].as_f64().unwrap();
            near(&row[key], conditional);
            recovered[i] += p * conditional;
        }
    }
    assert!((mass - 1.).abs() < 1e-13);
    for (i, key) in ["oop", "ip"].into_iter().enumerate() {
        let hands = root[key]["combos"].as_array().unwrap();
        let reach = |v: &Value| v["reach"].as_f64().unwrap();
        assert!((hands.iter().map(reach).sum::<f64>() - 1.).abs() < 1e-13);
        for field in ["win", "tie", "equity"] {
            let total = hands
                .iter()
                .map(|h| reach(h) * h[field].as_f64().unwrap())
                .sum::<f64>();
            near(&root[key][field], total);
        }
        near(&root[key]["equity"], recovered[i]);
    }
    assert!((recovered.iter().sum::<f64>() - 1.).abs() < 1e-13);
}

#[test]
fn all_board_legal_ranges_fit_and_unfiltered_preflop_library_is_invalid() {
    let board = [46, 31, 8, 1, 3];
    let all: Vec<[u8; 2]> = (0..52)
        .flat_map(|a| (a + 1..52).map(move |b| [a, b]))
        .collect();
    assert_eq!(all.len(), 1326);
    for (n, maximum, pairs) in [
        (3, 1176, 1_271_256),
        (4, 1128, 1_167_480),
        (5, 1081, 1_070_190),
    ] {
        let cards = &board[..n];
        let public: Vec<_> = cards.iter().copied().map(name).collect();
        let entries = |unfiltered: bool| {
            all.iter()
                .filter(|hand| unfiltered || hand.iter().all(|c| !cards.contains(c)))
                .map(|&h| json!({"combo":label(h),"weight":1.2345678901234567e-200}))
                .collect::<Vec<_>>()
        };
        for entire_deck in [false, true] {
            let items = entries(entire_deck);
            let body = serde_json::to_vec(&json!({"board":public,"oop":items,"ip":items})).unwrap();
            assert!(body.len() <= 256 * 1024);
            println!(
                "board={n} combos_per_side={} json_bytes={}",
                items.len(),
                body.len()
            );
            let request: Request = serde_json::from_slice(&body).unwrap();
            if entire_deck {
                assert!(analyze(request).is_err());
                continue;
            }
            let response = analyze(request).unwrap();
            assert_eq!(response["pairs"], pairs);
            for side in ["oop", "ip"] {
                let rows = response[side]["combos"].as_array().unwrap();
                assert_eq!(rows.len(), maximum);
                near(&response[side]["equity"], 0.5);
                for row in rows {
                    near(&row["reach"], 1. / maximum as f64);
                }
            }
            let next = response["next"].as_array().unwrap();
            assert_eq!(next.len(), if n == 5 { 0 } else { 52 - n });
            for row in next {
                near(&row["probability"], 1. / (52 - n) as f64);
                near(&row["oop"], 0.5);
                near(&row["ip"], 0.5);
            }
        }
    }
}

#[test]
fn blocked_dominant_terms_survive_binary_scaling_or_report_output_underflow() {
    let request = |weight| Request {
        board: ["Kh", "9s", "4c", "2d"].map(str::to_owned).to_vec(),
        oop: vec![
            Entry::Bare("AsAd".into()),
            Entry::Weighted {
                combo: "QhQd".into(),
                weight,
            },
        ],
        ip: vec![
            Entry::Bare("AsKs".into()),
            Entry::Weighted {
                combo: "JsJd".into(),
                weight,
            },
        ],
    };
    for w in [1e-12, 1e-80, 1e-150, 1e-220, 1e-300, 1e-310, 1e-320] {
        let data = analyze(request(w)).unwrap();
        let ace = data["next"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["card"] == "As")
            .unwrap();
        let expected = w / (44. * (2. + w));
        let p = ace["probability"].as_f64().unwrap();
        assert!(
            p > 0. && (p - expected).abs() <= f64::from_bits(1).max(expected * 2e-14),
            "{p:e} vs {expected:e}"
        );
    }
    // The input weights themselves remain individually representable.
    // The conditional probability of As rounds to zero in the JSON schema.
    assert_eq!(analyze(request(f64::from_bits(1))).unwrap_err(), PRECISION);
}

#[test]
fn tiny_exclusive_cross_product_remains_visible_after_deep_actions() {
    let data = solve(json!({"board":["Kh","9s","4c","2d"],
        "oop":["AsAd",{"combo":"QhQd","weight":1e-200}],
        "ip":["AsKs",{"combo":"JsJd","weight":1e-200}]}));
    assert_eq!(data["pairs"], 3);
    for side in ["oop", "ip"] {
        for i in 0..2 {
            near(&data[side]["combos"][i]["reach"], 0.5);
        }
    }
    let ace = data["next"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["card"] == "As")
        .unwrap();
    near(&ace["probability"], 1e-200 / 88.);
    near(&ace["oop"], 1.);
    near(&ace["ip"], 0.);
}

#[test]
fn support_and_probabilities_survive_range_rescaling() {
    let base = |a: f64, b: f64| {
        solve(json!({"board":["Kh","9s","4c","2d"],
        "oop":[{"combo":"AsAd","weight":a},{"combo":"QhQd","weight":0.25*a}],
        "ip":[{"combo":"AsKs","weight":b},{"combo":"JsJd","weight":0.5*b}]}))
    };
    let expected = base(1., 1.);
    fn equal(x: &Value, y: &Value) {
        match y {
            Value::Object(map) => {
                for (key, v) in map {
                    equal(&x[key], v);
                }
            }
            Value::Array(rows) => {
                assert_eq!(x.as_array().unwrap().len(), rows.len());
                for (i, v) in rows.iter().enumerate() {
                    equal(&x[i], v);
                }
            }
            Value::Number(v) => near(x, v.as_f64().unwrap()),
            _ => assert_eq!(x, y),
        }
    }
    for a in [1e-200, 1., 1e200, f64::MAX, f64::from_bits(4)] {
        for b in [1e-200, 1., 1e200] {
            equal(&base(a, b), &expected);
        }
    }
}

#[test]
fn unreachable_labels_are_retained_and_all_never_dealt_cards_are_absent() {
    let data = solve(json!({"board":["Kh","9s","4c","2d"],
                           "oop":["AsAd","QdQh"],"ip":["AsKs","AsAc"]}));
    assert_eq!(data["pairs"], 2);
    assert_eq!(
        data["oop"]["combos"][0],
        json!({"combo":"AsAd","reach":0.,"win":null,"tie":null,"equity":null})
    );
    assert_eq!(data["oop"]["combos"][1]["combo"], "QdQh");
    near(&data["oop"]["combos"][1]["reach"], 1.);
    let next = data["next"].as_array().unwrap();
    assert_eq!(next.len(), 45);
    assert!(!next
        .iter()
        .any(|r| r["card"] == "As" || r["card"] == "Qd" || r["card"] == "Qh"));
}

#[test]
fn reject_impossible_or_ambiguous_input_and_unrepresentable_mass() {
    let q = json!({"board":["Kh","9s","4c"],"oop":["AsAd"],"ip":["AcKd"]});
    for (key, value) in [
        ("board", json!(["Ah", "3d"])),
        ("board", json!(["Ah", "3d", "Ah"])),
        ("board", json!(["Ah", "3d", "4d", "3c", "9h", "8h"])),
        ("oop", json!(["AcAc"])),
        ("ip", json!(["Ad3h"])),
        ("oop", json!(["Kh2s"])),
        ("oop", json!(["AsAh", "AhAs"])),
        ("ip", json!([])),
        ("oop", json!(["坏s"])),
        ("stacks", json!([10, 20])),
        ("ip", json!([{"combo":"2d3s"}])),
        ("ip", json!([{"combo":"2d3s","weight":1,"extra":1}])),
        ("oop", json!([{"combo":"Js7h","weight":-1}])),
        ("ip", json!([{"combo":"Js7h","weight":0}])),
        (
            "ip",
            json!([{"combo":"AcAh","weight":1e200},{"combo":"JsJh","weight":1e-200}]),
        ),
    ] {
        let mut bad = q.clone();
        bad[key] = value;
        if let Ok(request) = serde_json::from_value(bad.clone()) {
            assert!(analyze(request).is_err(), "{bad}");
        }
    }
    let mut bad: Request = serde_json::from_value(q).unwrap();
    bad.oop = vec![Entry::Weighted {
        combo: "AsAd".into(),
        weight: f64::NAN,
    }];
    assert!(analyze(bad).is_err());
}

#[test]
#[ignore = "release timing for full flop ranges, including JSON results"]
fn full_flop_equity_timing() {
    for mode in ["uniform", "jitter", "heavy_blocker"] {
        let board = [46, 31, 8];
        let deck: Vec<u8> = (0..52).filter(|c| !board.contains(c)).collect();
        let make = |p: usize| {
            let mut out = vec![];
            for a in 0..49 {
                for b in a + 1..49 {
                    let weight = match mode {
                        "uniform" => 1.,
                        "jitter" => 0.01 + ((out.len() * 173 + p * 37) % 1021) as f64 / 1021.,
                        _ => {
                            if out.len() == p {
                                1.
                            } else {
                                1e-200
                            }
                        }
                    };
                    out.push(Entry::Weighted {
                        combo: label([deck[a], deck[b]]),
                        weight,
                    });
                }
            }
            out
        };
        let mut times = vec![];
        for _ in 0..3 {
            let q = Request {
                board: board.map(name).to_vec(),
                oop: make(0),
                ip: make(1),
            };
            let start = Instant::now();
            let result = analyze(q).unwrap();
            times.push(start.elapsed().as_micros());
            assert_eq!(result["pairs"], 1176 * 1081);
            assert_eq!(result["runouts"], 990);
            assert_eq!(result["next"].as_array().unwrap().len(), 49);
            for key in ["oop", "ip"] {
                let total = result[key]["combos"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|r| r["reach"].as_f64().unwrap())
                    .sum::<f64>();
                assert!((total - 1.).abs() < 1e-11);
                if mode == "uniform" {
                    near(&result[key]["equity"], 0.5);
                }
            }
        }
        times.sort_unstable();
        println!(
            "{mode} board=Kh9s4c pairs={} runouts=990 median_us={} all={times:?}",
            1176 * 1081,
            times[1]
        );
    }
}
