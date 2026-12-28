use super::{postflop_prices, Hand, Ranges};
use arena_core::{Stakes, StudyAction};
use rand::{rngs::StdRng, SeedableRng};

fn step(seat: usize, action: &str, to: u64) -> StudyAction {
    StudyAction {
        seat,
        action: action.into(),
        to,
    }
}

fn flop(stacks: Vec<u64>, viewer: usize, line: &[StudyAction]) -> Hand {
    Hand::from_study(
        stacks,
        0,
        Stakes {
            sb: 2,
            bb: 5,
            ..Default::default()
        },
        viewer,
        [48, 49],
        &[0, 5, 10],
        line,
    )
    .unwrap()
}

fn fit(hand: &Hand) -> Ranges {
    let actor = hand.actor().unwrap();
    let snapshot = hand
        .sample_for(actor, &mut StdRng::seed_from_u64(7))
        .unwrap();
    Ranges::fit(&snapshot, actor, crate::book::embedded().unwrap(), None)
        .unwrap()
        .unwrap()
}

fn cdf(fit: &Ranges, seat: usize) -> &[f64] {
    &fit.active
        .iter()
        .find(|d| d.seat == seat)
        .unwrap()
        .cumulative
}

#[test]
fn heads_up_uncallable_excess_does_not_change_the_bettors_range() {
    let position = |to| {
        flop(
            vec![30, 1000],
            0,
            &[
                step(0, "call", 0),
                step(1, "check", 0),
                step(1, "raise_to", to),
            ],
        )
    };
    let covered = position(25);
    let over = position(400);
    assert_eq!(over.observations().unwrap()[2].to, 400);
    assert_eq!(
        postflop_prices(&over.observations().unwrap()[2]),
        (0., 25. / 10.)
    );
    assert_eq!(cdf(&fit(&covered), 1), cdf(&fit(&over), 1));
}

#[test]
fn short_responses_ignore_unreachable_side_pots_but_a_deeper_responder_matters() {
    for action in ["fold", "call"] {
        let position = |deep_stack, to| {
            flop(
                vec![1000, 30, deep_stack],
                2,
                &[
                    step(0, "call", 0),
                    step(1, "call", 0),
                    step(2, "check", 0),
                    step(1, "raise_to", 12),
                    step(2, "call", 0),
                    step(0, "raise_to", to),
                    step(1, action, 0),
                ],
            )
        };
        // Both opponents already bet 12 on this street. Their remaining
        // 13 takes them to 25, not to a total of 13. The pot after calling
        // is 15 + 3*12 = 51 for seat 0 and 15 + 25 + 25 + 12 = 77 for seat 1.
        let covered = position(30, 25);
        let over = position(30, 400);
        let line = over.observations().unwrap();
        assert_eq!(postflop_prices(&line[5]), (12. / 51., 13. / 51.));
        assert_eq!(postflop_prices(&line[6]), (13. / 77., 0.));
        let (actual, expected) = (fit(&over), fit(&covered));
        for seat in [0, 1] {
            assert_eq!(cdf(&actual, seat), cdf(&expected, seat));
        }
        // A deeper third seat can cover the entire 400. That changes the
        // raiser's signal, but never increases what the short seat can win.
        let deep = position(500, 400);
        let line = deep.observations().unwrap();
        assert_eq!(postflop_prices(&line[5]), (12. / 51., 388. / 51.));
        assert_eq!(postflop_prices(&line[6]), (13. / 77., 0.));
        let deep_small = fit(&position(500, 25));
        let deep_over = fit(&deep);
        assert_ne!(cdf(&deep_small, 0), cdf(&deep_over, 0));
        assert_eq!(cdf(&deep_small, 1), cdf(&deep_over, 1));
    }
}
