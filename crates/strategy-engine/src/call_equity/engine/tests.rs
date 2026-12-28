use super::*;
use crate::call_equity::{cards, layers, parse_range};

fn compare(q: &Input) {
    let prize = Prize::new(q);
    let evaluate = |fast| {
        let mut solver = Evaluator {
            q,
            prize: &prize,
            acc: Accumulator::default(),
        };
        if fast {
            solver.integrate_last();
        } else {
            solver.enumerate(&mut [[0; 2]; 9], 0, 1., q.blocked);
        }
        solver.acc.report(q, &prize, false).unwrap()
    };
    let (direct, grouped) = (evaluate(false), evaluate(true));
    let near = |x: &Value, y: &Value| {
        assert!(
            (x.as_f64().unwrap() - y.as_f64().unwrap()).abs() < 1e-10,
            "{x} != {y}"
        );
    };
    for key in ["boards", "contestable", "verdict"] {
        assert_eq!(direct[key], grouped[key]);
    }
    for key in ["call_ev", "payout", "received_share"] {
        near(&direct[key], &grouped[key]);
    }
    for i in 0..q.pots.len() {
        for key in ["win", "tie", "payout", "share"] {
            near(&direct["pots"][i][key], &grouped["pots"][i][key]);
        }
    }
}

#[test]
fn weighted_side_pots_with_dead_cards_and_splits_match_every_elimination_order() {
    let all = ["Kd", "8s", "8h", "2d", "Qc"].map(String::from);
    for street in 3..=5 {
        let (hole, board, blocked) = cards(&["Ac".into(), "Kh".into()], &all[..street]).unwrap();
        let mut q = Input {
            hole,
            board,
            blocked,
            viewer: 1,
            button: 2,
            n: 4,
            cost: 17,
            pots: layers(&[(24, true), (41, true), (11, false), (41, true)], 310, 4),
            rows: [
                (0, false, "AK:0.333333 88:0.4 KsQh:0.000001"),
                (2, true, "AsKs AdQh:0.000001 2d2c:0.17 AhJd:0.99"),
                (3, false, "KcAd:0.2 KcAs:0.8 8c8d:0.000001 AcQd QhJs:0.6"),
            ]
            .map(|(i, f, s)| Range::new(i, f, parse_range(s, blocked).unwrap()))
            .into(),
        };
        for k in 0..3 {
            q.button = k;
            q.rows.rotate_left(1);
            compare(&q);
        }
    }
}

#[test]
fn blocker_subtraction_keeps_equal_millionths_even_after_removing_full_weight_pairs() {
    // Two blockers also hit one common pair, so it must be added back exactly once.
    let board = ShowdownBoard::new([0, 1, 2, 3, 4]).unwrap();
    let hero = board.rank([5, 6]).unwrap();
    let mut row = vec![([7, 8], 1.)];
    for c in 9..52 {
        row.push(([7, c], 1.));
        row.push(([8, c], 1.));
    }
    row.extend([([10, 11], 1e-6), ([12, 13], 1e-6)]);
    let mut last = Last::new(1);
    last.build(board, hero, &Range::new(1, false, row), 31);
    let m = last.remaining((1 << 7) | (1 << 8)).0;
    assert_eq!(m.iter().map(|g| g.count).sum::<i32>(), 2);
    assert_eq!(m.iter().map(|g| g.weight).sum::<i128>(), 2 * units(1e-6));
}

#[test]
fn uniform_completions_do_not_change_conditional_weights_or_expose_dead_cards() {
    // The rare hand competes for the same ace as the next player. Even
    // when the other seats are uniform the whole weighted tuple matters.
    let (hole, board, blocked) = cards(
        &["Ac".into(), "Kd".into()],
        &["Kh", "8s", "3c", "6d", "2h"].map(String::from),
    )
    .unwrap();
    let mut q = Input {
        hole,
        board,
        blocked,
        viewer: 0,
        button: 2,
        n: 4,
        cost: 50,
        pots: layers(&[(100, true), (100, true), (30, false), (60, true)], 300, 6),
        rows: [
            (1, false, "AsAd:0.15 QdJh:0.8"),
            (2, true, "AsJc:0.8 ThTs:0.2"),
            (3, false, "*"),
        ]
        .map(|(i, f, s)| Range::new(i, f, parse_range(s, blocked).unwrap()))
        .into(),
    };
    let run = |q: &Input, sample| {
        let prize = Prize::new(q);
        let mut ev = Evaluator {
            q,
            prize: &prize,
            acc: Accumulator::default(),
        };
        if sample {
            ev.sample(32768, 81).unwrap();
        } else {
            ev.enumerate(&mut [[0; 2]; 9], 0, 1., q.blocked);
        }
        ev.acc.report(q, &prize, sample).unwrap()
    };
    let check = |q: &Input| {
        let exact = run(q, false);
        let estimate = run(q, true);
        let error =
            (exact["call_ev"].as_f64().unwrap() - estimate["call_ev"].as_f64().unwrap()).abs();
        assert!(error < 5.0 * estimate["se"].as_f64().unwrap());
    };
    check(&q);
    // A full row with unequal weights cannot be sampled as free cards.
    let mut row = parse_range("*", blocked).unwrap();
    for (i, (_, w)) in row.iter_mut().enumerate() {
        if i > 4 {
            *w = 1e-6;
        }
    }
    q.rows[2] = Range::new(3, false, row);
    check(&q);
}
