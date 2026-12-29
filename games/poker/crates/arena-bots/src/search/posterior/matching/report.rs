//! Paired old/new continuation decisions for tests/river_matching.py.
use super::{hands, River, BOARDS};
use crate::search::{
    coordinated::Draw,
    posterior::{Randomness, Ranges},
    Price, CALL, FOLD,
};
use arena_core::{Decision, Hand, Stakes, StudyAction};
use serde_json::json;

fn facing_bet(k: usize, board: [u8; 5]) -> Hand {
    let mut stacks = vec![80; k + 1];
    stacks[0] = 20;
    let mut line = Vec::new();
    let mut push = |seat, action: &str, to| {
        line.push(StudyAction {
            seat,
            action: action.into(),
            to,
        })
    };
    for seat in (3..=k).chain([0, 1]) {
        push(seat, "call", 0);
    }
    push(2, "check", 0);
    for _ in 0..2 {
        for seat in 1..=k {
            push(seat, "check", 0);
        }
    }
    push(1, "all_in", 0);
    for seat in 2..k {
        push(seat, "call", 0);
    }
    let hole = hands(&board, &[])[0].cards;
    Hand::from_study(
        stacks,
        0,
        Stakes {
            sb: 10,
            bb: 20,
            ..Default::default()
        },
        k,
        hole,
        &board,
        &line,
    )
    .unwrap()
}

#[test]
#[ignore = "paired V3 split-pot continuations across all legal river holes"]
fn report_split_river_fields() {
    for board in BOARDS {
        let river = River::new(&board);
        let all = hands(&board, &[]);
        for k in 3..=8 {
            let h = facing_bet(k, board);
            let base = h.decision(k).unwrap();
            let price = Price::hand(&h, k, base, true);
            let layers = price.split.unwrap();
            assert_eq!((base.opponents, base.call, base.stack), (k, 60, 60));
            assert_eq!(layers.net[k], 20 * (k as u64 + 1));
            assert_eq!(layers.net[k - 1], 60 * k as u64);
            let model = Ranges::fit(&h, k, crate::book::embedded().unwrap(), None)
                .unwrap()
                .unwrap();
            let mut rows = vec![];
            for hand in &all {
                let hole = hand.cards;
                let d = Decision { hole, ..base };
                let evaluate = |old: bool| {
                    let share = |n| {
                        if old && n >= 3 {
                            river.equity(hole, n)
                        } else {
                            river.layered_equity(hole, n)
                        }
                    };
                    let equity = price.equity(k, share);
                    // The last player has only call/fold. For these prices
                    // even the smallest noise leaves pay capped at fair.
                    let choose = |noise| {
                        let draw = Draw {
                            noise,
                            value: false,
                            bluff: false,
                            equity: Some(equity),
                        };
                        model.continuation(d, Randomness::Paired(draw), 0, &price)
                    };
                    let action = choose(-0.045);
                    assert!(matches!(action, CALL | FOLD));
                    assert_eq!(action, choose(0.045));
                    (
                        share(k),
                        equity * layers.gross as f64 - base.call as f64,
                        action == CALL,
                    )
                };
                let old = evaluate(true);
                let counted = evaluate(false);
                let (action, chips) = river.closing_action(&h, k, d, &price).unwrap();
                rows.push((hole, old, counted, chips, action == CALL));
            }
            println!(
                "RIVER_MATCH {}",
                json!({"board":board,"opponents":k,"rows":rows})
            );
        }
    }
}
