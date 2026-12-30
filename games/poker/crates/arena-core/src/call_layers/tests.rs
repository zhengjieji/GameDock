use super::*;
use crate::{Stakes, StudyAction};
use rand::{rngs::StdRng, SeedableRng};

#[test]
fn redacted_prices_follow_every_action_through_three_side_pots() {
    let mut h = Hand::with_stakes(
        vec![240, 7, 25, 90, 240, 65],
        0,
        Stakes {
            ante: 5,
            sb: 2,
            bb: 4,
            ..stakes(500, 13)
        },
    )
    .unwrap();
    for (seat, action) in [
        (3, "all_in"),
        (4, "call"),
        (5, "fold"),
        (0, "call"),
        (2, "call"),
        (4, "all_in"),
    ] {
        assert_eq!(h.actor(), Some(seat));
        let view = h.policy_view(seat);
        assert_eq!(CallLayers::from_view(&view, seat), h.call_layers(seat));
        assert!(CallLayers::from_view(&view, (seat + 1) % 6).is_none());
        h.act(seat, action, 0).unwrap();
    }
    let p = h.call_layers(0).unwrap();
    // The folded ante belongs to the main pot. Cumulative fees on
    // 40,112,307,607 chips are 2,5,13,13 respectively.
    assert_eq!(p.gross, 607);
    assert_eq!(p.net, [0, 300, 187, 69, 38, 0, 0, 0, 0]);
    assert!(p.has_short_opponents());
    let mut view = h.policy_view(0);
    view["seats"][0]["cards"] = Value::Null;
    view["board"] = Value::Null;
    assert_eq!(CallLayers::from_view(&view, 0), Some(p));
    for (path, value) in [
        ("/seats/1/paid", Value::Null),
        ("/seats/2/stack", 9.into()),
        ("/seats/5/paid", u64::MAX.into()),
        ("/seats/0/state", "folded".into()),
        ("/rake_bps", 10001.into()),
        ("/rake_cap", Value::Null),
        ("/legal/call_add", 151.into()),
    ] {
        let mut invalid = view.clone();
        *invalid.pointer_mut(path).unwrap() = value;
        assert_eq!(CallLayers::from_view(&invalid, 0), None, "{path}");
    }
}

fn stakes(bps: u64, cap: u64) -> Stakes {
    Stakes {
        sb: 1,
        bb: 2,
        rake_bps: bps,
        rake_cap: cap,
        ..Default::default()
    }
}

#[test]
fn layered_call_matches_showdown_with_cumulative_rake_and_different_winners() {
    let history = [
        (0, "raise_to", 10),
        (1, "call", 0),
        (2, "call", 0),
        (2, "check", 0),
        (0, "check", 0),
        (2, "check", 0),
        (0, "check", 0),
        (2, "all_in", 0),
    ]
    .map(|(seat, action, to)| StudyAction {
        seat,
        action: action.into(),
        to,
    });
    for (bps, cap, main, side) in [
        (0, 0, 30, 180),
        (500, 7, 29, 174),
        (375, 100, 29, 174),
        (10_000, 500, 0, 0),
    ] {
        let h = Hand::from_study(
            vec![100, 10, 100],
            0,
            stakes(bps, cap),
            0,
            [44, 45],
            &[0, 9, 22, 26, 33],
            &history,
        )
        .unwrap();
        let pots = h.call_layers(0).unwrap();
        assert_eq!(pots.gross, 210);
        assert_eq!(h.call_odds(0), Some(90. / 210.));
        assert_eq!(pots.net, [0, side, main, 0, 0, 0, 0, 0, 0]);
        assert_eq!(
            pots.equity(2, |k| if k == 1 { 1. } else { 0. }),
            side as f64 / 210.
        );
        let mut game = h
            .sample_public(
                &[[44, 45], [48, 49], [40, 41]],
                &mut StdRng::seed_from_u64(3),
            )
            .unwrap();
        assert_eq!(game.call_layers(0), Some(pots));
        game.act(0, "call", 0).unwrap();
        assert_eq!(game.stacks(), vec![side, main, 0]);
        assert_eq!(game.call_layers(0), None);
    }
}

#[test]
fn folded_money_in_both_pots_counts_without_an_extra_opponent() {
    let mut h = Hand::with_stakes(vec![100, 10, 100, 100], 0, stakes(375, 50)).unwrap();
    h.act(3, "raise_to", 20).unwrap();
    h.act(0, "call", 0).unwrap();
    h.act(1, "call", 0).unwrap();
    h.act(2, "all_in", 0).unwrap();
    h.act(3, "fold", 0).unwrap();
    // The folded 20 adds 10 to the main pot and 10 to the side pot.
    let p = h.call_layers(0).unwrap();
    assert_eq!(p.gross, 230);
    assert_eq!(p.net, [0, 183, 39, 0, 0, 0, 0, 0, 0]);
    assert_eq!(h.call_odds(0), Some(80. / 230.));
    assert_eq!(h.call_layers(1), None);
    assert_eq!(h.call_layers(usize::MAX), None);
}

#[test]
fn pending_blinds_can_contest_only_up_to_their_capacity_without_future_money() {
    let mut h = Hand::with_stakes(vec![70, 20, 200, 100], 0, stakes(500, 10)).unwrap();
    h.act(3, "all_in", 0).unwrap();
    let p = h.call_layers(0).unwrap();
    // SB could reach 20. BB can cover all 70. Their current chips are 1+2.
    assert_eq!(p.gross, 70 + 70 + 1 + 2);
    assert_eq!(p.net, [0, 0, 95, 41, 0, 0, 0, 0, 0]);
    h.act(0, "call", 0).unwrap();
    let p = h.call_layers(1).unwrap();
    assert_eq!(p.gross, 20 + 20 + 20 + 2);
    assert_eq!(p.net, [0, 0, 0, 59, 0, 0, 0, 0, 0]);
    // A single field also pays the fee. Gross odds are 19/62, so
    // a player expecting a third of the prize earns only 59/3.
    assert_eq!(p.equity(3, |n| 0.1 * n as f64), 59. * (0.1 * 3.) / 62.);
}

#[test]
fn duplicate_short_antes_and_a_second_side_pot_at_check() {
    let mut h = Hand::with_stakes(
        vec![100, 3, 3, 8, 100],
        0,
        Stakes {
            ante: 3,
            ..stakes(0, 0)
        },
    )
    .unwrap();
    h.act(3, "all_in", 0).unwrap();
    h.act(4, "raise_to", 17).unwrap();
    h.act(0, "call", 0).unwrap();
    assert_eq!(h.call_odds(4), Some(0.));
    let p = h.call_layers(4).unwrap();
    assert_eq!(CallLayers::from_view(&h.policy_view(4), 4), Some(p));
    assert_eq!(p.gross, 54);
    assert_eq!(p.net, [0, 24, 15, 0, 15, 0, 0, 0, 0]);
    assert_eq!(p.equity(4, |k| 1. / (k + 1) as f64), 20. / 54.);
}

#[test]
fn unmatched_part_of_nominal_big_blind_is_returned_without_rake() {
    let h = Hand::with_stakes(
        vec![100, 5, 2],
        0,
        Stakes {
            bb: 10,
            ..stakes(5000, 100)
        },
    )
    .unwrap();
    let p = h.call_layers(0).unwrap();
    assert_eq!(p.gross, 13);
    assert_eq!(p.net, [5, 1, 3, 0, 0, 0, 0, 0, 0]);
    assert_eq!(
        p.equity(2, |k| {
            assert_ne!(k, 0);
            0.
        }),
        5. / 13.
    );
}
