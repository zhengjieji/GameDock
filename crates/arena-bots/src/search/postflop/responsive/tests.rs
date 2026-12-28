use super::*;
use crate::search::{PostflopRollout, JAM};
use arena_core::{Stakes, StudyAction};
use rand::{rngs::StdRng, SeedableRng};

fn first(board: &[u8], effective: u64) -> Hand {
    let mut line = vec![(0, "raise_to", 10), (1, "call", 0), (2, "call", 0)];
    for _ in 3..board.len() {
        line.extend([(2, "check", 0), (0, "check", 0)]);
    }
    let actions = line
        .into_iter()
        .map(|(seat, action, to)| StudyAction {
            seat,
            action: action.into(),
            to,
        })
        .collect::<Vec<_>>();
    Hand::from_study(
        vec![effective, 10, effective],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            ..Default::default()
        },
        2,
        [50, 51],
        board,
        &actions,
    )
    .unwrap()
}

#[test]
fn replays_the_exact_price_without_using_opponent_cards_or_future_board() {
    let board = [0, 5, 18, 27, 33];
    for n in 3..=5 {
        let mut rng = StdRng::seed_from_u64(177);
        let initial = first(&board[..n], 600);
        let mut samples =
            [[[24, 25], [1, 3], [48, 49]], [[24, 25], [48, 49], [1, 3]]].map(|holes| {
                let mut h = initial.sample_public(&holes, &mut rng).unwrap();
                let d = h.decision(2).unwrap();
                let wager = Wager::new(&h, 2, d, Action("raise_to", 20), 0);
                let wrong = Wager::new(&h, 2, d, Action("raise_to", 21), 0);
                h.act(2, "raise_to", 20).unwrap();
                (h, wager, wrong)
            });
        assert_ne!(samples[0].0.view(2), samples[1].0.view(2));
        assert_eq!(samples[0].0.view(0), samples[1].0.view(0));
        for seed in 0..32 {
            let [x, y] = samples.each_ref().map(|(h, bet, wrong)| {
                let d = h.decision(0).unwrap();
                let layers = h.call_layers(0).unwrap();
                assert_eq!(wrong.posterior(d, layers, seed), None);
                bet.posterior(d, layers, seed).unwrap()
            });
            assert!((0.0..=1.).contains(&x));
            assert_eq!(x, y);
        }
        if n < 5 {
            for (h, _, _) in &mut samples {
                h.act(0, "call", 0).unwrap();
                while let Some(i) = h.actor() {
                    h.act(i, "check", 0).unwrap();
                }
            }
            assert_ne!(samples[0].0.view(0)["board"], samples[1].0.view(0)["board"]);
        }
    }
}

#[test]
fn zero_mask_and_absent_seats_preserve_conditioned_and_control_never_buys_chips() {
    let mut rng = StdRng::seed_from_u64(402);
    let initial = first(&[4, 12, 21], 200);
    for seed in 0..128 {
        let h = initial.sample_for(2, &mut rng).unwrap();
        for seat in [0, 2] {
            let mut branch = h.clone();
            PostflopRollout::passive_control(seed, seat)
                .finish(&mut branch)
                .unwrap();
            assert!(branch.chips_at(seat) >= h.chips_at(seat));
            assert_eq!(branch.stacks().iter().sum::<u64>(), 410);
        }
        let mut reference = h.clone();
        PostflopRollout::conditioned(seed)
            .finish(&mut reference)
            .unwrap();
        for mask in [0, 2, 1 << 8, u16::MAX << 9] {
            let mut branch = h.clone();
            PostflopRollout::responsive(seed, mask)
                .finish(&mut branch)
                .unwrap();
            assert_eq!(reference.stacks(), branch.stacks());
        }
    }
}

#[test]
fn latest_aggressor_contests_the_side_pot_even_with_a_short_all_in() {
    let mut rng = StdRng::seed_from_u64(111);
    let board = [0, 1, 2, 3, 4];
    let mut h = first(&board, 30)
        .sample_public(&[[39, 10], [11, 12], [46, 47]], &mut rng)
        .unwrap();
    let d = h.decision(2).unwrap();
    let wager = Wager::new(&h, 2, d, JAM, 0);
    h.act(2, "all_in", 0).unwrap();
    let d = h.decision(0).unwrap();
    let layers = h.call_layers(0).unwrap();
    assert_eq!((layers.net[1], layers.net[2]), (40, 30));
    for seed in 0..64 {
        for (bettor, minimum, maximum) in
            [([46, 47], 0., 0.), ([5, 6], 40., 70.), ([36, 37], 20., 35.)]
        {
            let blocked = d
                .board
                .iter()
                .chain(&d.hole)
                .chain(&bettor)
                .fold(0_u64, |m, &c| m | (1 << c));
            let v = showdown(
                d,
                &layers,
                bettor,
                Draws {
                    seed,
                    blocked,
                    next: 0,
                },
            );
            assert!(v >= minimum && v <= maximum);
        }
    }
    let mean = (0..512)
        .map(|seed| wager.posterior(d, layers, seed).unwrap())
        .sum::<f64>()
        / 512.;
    // The same exact river in conditioned/tests, scaled down tenfold.
    // Uniform shares imply +6.30 chips, the bettor's policy implies -15.01.
    let gain = 70. * mean - 20.;
    eprintln!("short stack river, weighted gain {gain:.3}");
    assert!((gain + 15.013).abs() < 4.);
}

#[test]
fn same_street_reaction_is_repriced_before_a_raise_and_again_after_a_reraise() {
    let board = [44, 29, 18, 7, 0]; // Kc 9d 6h 3s 2c
    let mut rng = StdRng::seed_from_u64(808);
    let mut h = first(&board, 500)
        .sample_public(&[[25, 26], [12, 13], [48, 49]], &mut rng)
        .unwrap();
    let open = Wager::new(&h, 2, h.decision(2).unwrap(), Action("raise_to", 20), 0);
    h.act(2, "raise_to", 20).unwrap();
    let mut proposed = 0;
    let mut revised = 0;
    let d = h.decision(0).unwrap();
    for seed in 0..256 {
        let mut trial = PostflopRollout::conditioned(seed);
        let proposal = trial.choose(&h, d, 0, 18, 0).unwrap();
        let action = open.respond(
            &h,
            d,
            0,
            word(seed, 1 << 45),
            Draw::new(seed, 18, 0),
            proposal,
        );
        if proposal.0 == "raise_to" {
            proposed += 1;
            revised += usize::from(action != proposal);
        } else {
            assert_eq!(action, proposal);
        }
    }
    eprintln!("first bet: {proposed} proposed reraises, {revised} repriced to passive actions");
    assert!(proposed > 0 && revised > 0);
    // A different decision now: the first bettor faces a raise. Even
    // tentative calls and folds are evaluated on the new information.
    let raised = Wager::new(&h, 0, d, Action("raise_to", 66), 0);
    h.act(0, "raise_to", 66).unwrap();
    let d = h.decision(2).unwrap();
    let seed = 99;
    let policy = || Draw::new(seed, 20, 1);
    let call = raised.respond(&h, d, 2, seed, policy(), super::super::CALL);
    let fold = raised.respond(&h, d, 2, seed, policy(), super::super::FOLD);
    assert_eq!(call, fold);
    assert!(raised
        .posterior(d, h.call_layers(2).unwrap(), seed)
        .is_some());
}
