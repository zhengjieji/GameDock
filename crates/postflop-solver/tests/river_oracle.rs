//! A one-bet game small enough to price every action and pure response by
//! hand. The reference does not use the deck, evaluator or solver traversal.
use postflop_solver::solve;
use serde_json::{json, Value};

const OOP: [(&str, f64); 4] = [("AsAd", 2.), ("KdQd", 3.), ("6d6c", 0.7), ("QsTh", 4.)];
const IP: [(&str, f64); 5] = [
    ("AhAc", 1.1),
    ("KdKh", 0.6),
    ("6d6c", 3.),
    ("KsQc", 2.),
    ("AsJc", 0.3),
];

// On 2c 5d 8s Jh Kc the OOP hands are AA, a pair of kings, 66 and
// king high. The IP hands are AA, three kings, 66, a pair of kings and
// a pair of jacks. A negative entry marks a shared card.
const EQUITY: [[f64; 5]; 4] = [
    [0.5, 0., 1., 1., -1.],
    [0., -1., 1., 0.5, 1.],
    [0., 0., -1., 0., 0.],
    [0., 0., 0., 0., 0.],
];

fn close(value: &Value, expected: f64) {
    let actual = value.as_f64().unwrap();
    assert!((actual - expected).abs() < 1e-8, "{actual} != {expected}");
}

#[derive(Clone, Copy, Default)]
struct IpResponse {
    checked: f64,
    facing: f64,
    check_back: f64,
    bet: f64,
    call: f64,
}

fn price(algorithm: &str, iterations: usize) -> f64 {
    let range = |hands: &[(&str, f64)]| {
        hands
            .iter()
            .map(|(combo, weight)| json!({"combo":combo,"weight":weight}))
            .collect::<Vec<_>>()
    };
    let result = solve(&json!({
        "board":["2c","5d","8s","Jh","Kc"],"pot":100,"stack":100,"bets":[100],
        "oop":range(&OOP),"ip":range(&IP),"algorithm":algorithm,"iterations":iterations
    }))
    .unwrap();
    let nodes = result["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 4);
    let rows = |node: usize| nodes[node]["combos"].as_array().unwrap();
    let frequency = |node, hand: usize| {
        let p = &rows(node)[hand]["strategy"];
        let second = p[1].as_f64().unwrap();
        assert!((0.0..=1.0).contains(&second));
        close(&p[0], 1. - second);
        second
    };
    let check_row = |node, hand: usize, ev: [f64; 2], best_first: f64| {
        let row = &rows(node)[hand];
        let quality = &result["river_quality"][node.to_string()]["rows"][hand];
        assert_eq!(quality[0], row["combo"]);
        let p = frequency(node, hand);
        for (i, expected) in ev.iter().enumerate() {
            close(&row["action_ev"][i], *expected);
        }
        // The only action with another decision by the same player is
        // the initial check. OOP can then choose whether to call a bet.
        close(&quality[2], best_first);
        close(&quality[3], ev[1]);
        close(&row["ev"], (1. - p) * ev[0] + p * ev[1]);
    };
    let mut mass = 0.;
    let mut oop_value = 0.;
    let (mut best_oop, mut best_ip) = (0., 0.);
    // IP has two separate information sets per hand, depending on whether
    // OOP checked or bet. Each is optimized after summing over unknown hands.
    let mut ip = [IpResponse::default(); IP.len()];
    for (i, &(_, weight)) in OOP.iter().enumerate() {
        let bet = frequency(0, i);
        let call = frequency(2, i);
        let (mut total, mut facing) = (0., 0.);
        let (mut check_fold, mut check_call, mut open_bet) = (0., 0., 0.);
        for (j, &(_, other)) in IP.iter().enumerate() {
            let equity = EQUITY[i][j];
            if equity < 0. {
                continue;
            }
            let stab = frequency(1, j);
            let defend = frequency(3, j);
            let free = 100. * equity;
            let paid = 300. * equity - 100.;
            total += other;
            facing += other * stab;
            check_fold += other * (1. - stab) * free;
            check_call += other * stab * paid;
            open_bet += other * ((1. - defend) * 100. + defend * paid);
            ip[j].checked += weight * (1. - bet);
            ip[j].facing += weight * bet;
            ip[j].check_back += weight * (1. - bet) * (100. - free);
            ip[j].bet += weight * (1. - bet) * (100. - call * paid);
            ip[j].call += weight * bet * (100. - paid);
        }
        let check = check_fold + call * check_call;
        let best_check = check_fold + check_call.max(0.);
        check_row(0, i, [check / total, open_bet / total], best_check / total);
        check_row(2, i, [0., check_call / facing], 0.);
        mass += weight * total;
        oop_value += weight * ((1. - bet) * check + bet * open_bet);
        best_oop += weight * open_bet.max(best_check);
    }
    for (j, response) in ip.iter().enumerate() {
        let check = response.check_back / response.checked;
        check_row(1, j, [check, response.bet / response.checked], check);
        check_row(3, j, [0., response.call / response.facing], 0.);
        best_ip += IP[j].1 * (response.check_back.max(response.bet) + response.call.max(0.));
    }
    close(&result["oop_ev"], oop_value / mass);
    close(&result["ip_ev"], 100. - oop_value / mass);
    let quality = &result["river_quality"]["0"];
    close(&quality["oop_gain"], (best_oop - oop_value) / mass);
    close(&quality["ip_gain"], (best_ip + oop_value) / mass - 100.);
    let gap = (best_oop + best_ip) / mass - 100.;
    close(&result["gap"], gap);
    gap
}

#[test]
fn independent_action_prices_and_exploitability_at_early_and_late_iterations() {
    for algorithm in ["cfr_plus", "dcfr"] {
        let first = price(algorithm, 1);
        let last = price(algorithm, 2000);
        eprintln!("{algorithm} first gap {first}, final gap {last}");
        assert!(last < first / 100. && last < 0.05);
    }
}
