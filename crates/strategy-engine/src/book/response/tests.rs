use super::*;
use arena_core::{Stakes, StudyAction};

fn spot(stacks: Vec<u64>, actor: usize, hole: [u8; 2], prefix: &[(usize, &str, u64)]) -> Hand {
    let history: Vec<_> = prefix
        .iter()
        .map(|&(seat, action, to)| StudyAction {
            seat,
            action: action.into(),
            to,
        })
        .collect();
    let stakes = Stakes {
        sb: 2,
        bb: 5,
        ante: 1,
        rake_bps: 475,
        rake_cap: 6,
    };
    Hand::from_study(stacks, 0, stakes, actor, hole, &[], &history).unwrap()
}

fn public(hand: &Hand) -> (Game, Ranges) {
    let actor = hand.actor().unwrap();
    (
        Game::new(
            &hand.policy_view(usize::MAX),
            actor,
            hand.decision(actor).unwrap().call == 0,
        )
        .unwrap(),
        Ranges::new(hand.stacks().len(), &hand.observations().unwrap()).unwrap(),
    )
}

fn oracle(hand: &Hand) {
    let (game, ranges) = public(hand);
    let actor = game.hero;
    let mut rng = StdRng::seed_from_u64(654);
    let mut budget = 20_000;
    let holes = ranges
        .sample(
            actor,
            hand.decision(actor).unwrap().hole,
            &mut rng,
            &mut budget,
        )
        .unwrap();
    let used = holes[..game.seats]
        .iter()
        .flatten()
        .fold(0u64, |v, &c| v | (1 << c));
    let mut fixed = holes.map(Some);
    fixed[actor] = None;
    let trial = hand
        .sample_hypotheses(actor, &fixed[..game.seats], &mut rng)
        .unwrap();
    let before = trial.stacks();
    for (k, pot) in game.jam.iter().chain(&game.check).enumerate() {
        let mut run = trial.clone();
        if k < game.jam.len() {
            run.act(actor, "all_in", 0).unwrap();
            for (j, r) in game.responses.iter().enumerate() {
                run.act(r.seat, if k & (1 << j) == 0 { "fold" } else { "call" }, 0)
                    .unwrap();
            }
        }
        check_down(&mut run).unwrap();
        let public = run.policy_view(usize::MAX);
        let mut draw = board(used, &mut rng);
        for (i, card) in public["board"].as_array().unwrap().iter().enumerate() {
            let text = card.as_str().unwrap().as_bytes();
            let rank = b"23456789TJQKA".iter().position(|&c| c == text[0]).unwrap();
            let suit = b"cdhs".iter().position(|&c| c == text[1]).unwrap();
            draw[i] = (4 * rank + suit) as u8;
        }
        let strength = game.rank(&holes, draw);
        for (i, &end) in run.stacks().iter().enumerate() {
            assert_eq!(
                pot.gain(i, &strength),
                end as f64 - before[i] as f64,
                "subset {k} seat {i}"
            );
        }
    }
}

#[test]
fn all_caller_subsets_match_engine_including_dead_money_and_rake() {
    oracle(&spot(
        vec![100, 25, 80, 15, 40],
        0,
        [48, 49],
        &[(3, "all_in", 0), (4, "fold", 0)],
    ));
    oracle(&spot(vec![100, 25, 80, 1, 40], 4, [0, 14], &[]));
    oracle(&spot(
        vec![100, 25, 80, 1, 40],
        2,
        [0, 14],
        &[(4, "call", 0), (0, "call", 0), (1, "call", 0)],
    ));
    oracle(&spot(
        vec![100, 25, 80, 20, 40, 17, 32, 47, 11],
        3,
        [10, 32],
        &[],
    ));
    oracle(&spot(vec![7, 52, 19], 0, [10, 32], &[]));
}

#[test]
#[ignore = "local release timing for the fixed training budget"]
fn timing() {
    let cases = [
        spot(vec![500; 2], 0, [0, 21], &[]),
        spot(vec![100; 9], 3, [50, 51], &[]),
        spot(
            vec![200; 9],
            2,
            [7, 22],
            &[
                (3, "fold", 0),
                (4, "fold", 0),
                (5, "fold", 0),
                (6, "fold", 0),
                (7, "fold", 0),
                (8, "fold", 0),
                (0, "raise_to", 15),
                (1, "call", 0),
            ],
        ),
        spot(
            vec![200; 9],
            2,
            [45, 50],
            &[
                (3, "call", 0),
                (4, "call", 0),
                (5, "call", 0),
                (6, "call", 0),
                (7, "call", 0),
                (8, "call", 0),
                (0, "call", 0),
                (1, "call", 0),
            ],
        ),
    ];
    for h in cases {
        let t = std::time::Instant::now();
        let out = study(&h, h.actor().unwrap(), 42, 10_000).unwrap();
        eprintln!(
            "{:?} jam {:.4} fold {:.4} calls {:?}",
            t.elapsed(),
            out["hero_frequency"].as_f64().unwrap(),
            out["all_fold_frequency"].as_f64().unwrap(),
            out["responses"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r["call_frequency"].as_f64().unwrap())
                .collect::<Vec<_>>()
        );
    }
}

#[test]
fn fixed_seed_and_legal_baseline() {
    let h = spot(vec![50; 2], 1, [50, 51], &[(0, "call", 0)]);
    let out = run(&h, 1, 11, 256, 4000).unwrap();
    assert_eq!(out, run(&h, 1, 11, 256, 4000).unwrap());
    assert!(out.get("fold_ev").is_none());
    assert!(out["check_ev"].as_f64().unwrap() > 0.);
    assert_eq!(out["to"], 49);
    assert_eq!(out["responses"][0]["call_add"], 44);
    assert_eq!(out["uncontested_frequency"], out["all_fold_frequency"]);
    assert_eq!(
        out["responses"][0]["call_frequency"],
        out["showdown_frequency"]
    );
    assert!(run(&h, 0, 1, 100, 1).is_err());
    assert!(run(&h, 1, 1, 1, 1).is_err());
    let tiny = spot(vec![5, 60], 0, [13, 24], &[]);
    assert!(run(&tiny, 0, 1, 100, 1).is_err());
}

#[test]
fn royal_board_splits_odd_chips_clockwise_after_cumulative_rake() {
    let h = spot(vec![20; 4], 0, [49, 50], &[(3, "fold", 0)]);
    let (g, _) = public(&h);
    let mut holes = [[0; 2]; MAX];
    holes[..4].copy_from_slice(&[[49, 50], [0, 1], [2, 3], [4, 5]]);
    let ranks = g.rank(&holes, [32, 36, 40, 44, 48]);
    // Three live contributions of 20, one dead ante, 2 rake. Pay 19
    // to everyone plus one chip each to seats 1 and 2 left of button 0.
    assert!(!g.jam[3].even());
    for (seat, expected) in [19. - 19., 20. - 17., 20. - 14., 0.]
        .into_iter()
        .enumerate()
    {
        assert_eq!(g.jam[3].gain(seat, &ranks), expected);
    }
    // A win before seeing the flop returns all uncalled money, rake-free.
    assert_eq!(g.jam[0].gain(0, &ranks), h.decision(0).unwrap().pot as f64);
}

#[test]
fn prior_all_in_always_reaches_showdown_and_short_jams_allow_capped_calls() {
    let h = spot(
        vec![100, 25, 80, 15, 40],
        0,
        [48, 49],
        &[(3, "all_in", 0), (4, "fold", 0)],
    );
    let out = run(&h, 0, 34, 512, 5000).unwrap();
    assert_eq!(out["fold_ev"], 0.);
    assert!(out.get("check_ev").is_none());
    assert_eq!(out["responses"].as_array().unwrap().len(), 2);
    for (j, add) in [22, 74].into_iter().enumerate() {
        let row = &out["responses"][j];
        assert_eq!(row["seat"], j + 1);
        assert_eq!(row["call_add"], add);
        let p = row["call_frequency"].as_f64().unwrap();
        let se = row["call_se"].as_f64().unwrap();
        assert!((se - (p * (1. - p) / 511.).sqrt()).abs() < 1e-12);
    }
    assert!(out["all_fold_frequency"].as_f64().unwrap() > 0.);
    assert_eq!(out["uncontested_frequency"], 0.);
    assert_eq!(out["showdown_frequency"], 1.);
    let h = spot(vec![7, 52, 19], 0, [10, 32], &[]);
    let out = run(&h, 0, 31, 100, 1000).unwrap();
    assert_eq!(out["to"], 6);
    assert_eq!(out["responses"][0]["call_add"], 4);
    assert_eq!(out["responses"][1]["call_add"], 1);
}

#[test]
fn public_action_likelihoods_include_the_raiser_and_ignore_private_cards() {
    let prefix = [
        (3, "raise_to", 15),
        (0, "raise_to", 40),
        (1, "fold", 0),
        (2, "call", 0),
    ];
    let (_, a) = public(&spot(vec![160; 4], 3, [48, 49], &prefix));
    let (_, b) = public(&spot(vec![160; 4], 3, [0, 21], &prefix));
    for seat in 0..4 {
        assert_eq!(a.prior(seat), b.prior(seat));
        assert_ne!(a.prior(seat), [1.; CLASSES]);
    }
    assert!(a.prior(3)[class([48, 49])] > a.prior(3)[class([0, 21])]);
    let proposal = a.proposal(3, [0.5; CLASSES]);
    let mut rng = StdRng::seed_from_u64(5);
    let mut budget = 100_000;
    let mut saw_fixed = false;
    for _ in 0..1000 {
        let (holes, used, weight) = a.training(&proposal, &mut rng, &mut budget).unwrap();
        assert!(weight > 0. && weight.is_finite());
        assert_eq!(used.count_ones(), 8);
        saw_fixed |= holes[..4].iter().flatten().any(|&x| x == 48 || x == 49);
        let conditioned = b.sample(3, [48, 49], &mut rng, &mut budget).unwrap();
        assert_eq!(conditioned[3], [48, 49]);
        assert_eq!(
            conditioned[..4]
                .iter()
                .flatten()
                .fold(0u64, |m, &c| m | (1 << c))
                .count_ones(),
            8
        );
    }
    assert!(saw_fixed);
    assert!(b.sample(3, [48, 49], &mut rng, &mut 0).is_err());
}

#[test]
fn odd_rake_and_dead_cards_need_sampled_strengths_even_with_one_responder() {
    // The heads-up call creates 40 gross, 1 rake and an odd-chip decision.
    let odd = spot(vec![20; 2], 0, [42, 43], &[]);
    let larger = spot(vec![30; 3], 1, [42, 43], &[(0, "fold", 0)]);
    for h in [odd, larger] {
        let actor = h.actor().unwrap();
        let out = run(&h, actor, 7, 100, 1000).unwrap();
        assert_eq!(out["training"], "sampled");
        assert_eq!(out["train_samples"], 1000);
        assert_eq!(out["responses"].as_array().unwrap().len(), 1);
    }
    let even = spot(vec![30; 2], 0, [42, 43], &[]);
    let out = run(&even, 0, 7, 100, 1000).unwrap();
    assert_eq!(out["training"], "full_hu_cfr_plus");
    assert_eq!(out["train_samples"], 0);
}
