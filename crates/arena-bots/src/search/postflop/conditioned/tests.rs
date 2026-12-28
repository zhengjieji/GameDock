use super::*;
use crate::search::{PostflopRollout, JAM};
use arena_core::{hand_rank, Stakes, StudyAction};
use rand::seq::SliceRandom;

const QUADS: [u8; 5] = [0, 1, 2, 3, 4];
const DRY: [u8; 5] = [44, 29, 18, 7, 0]; // Kc 9d 6h 3s 2c

fn river(board: &[u8], hero: u64, rake_bps: u64) -> Hand {
    let line = [
        (0, "raise_to", 100),
        (1, "call", 0),
        (2, "call", 0),
        (2, "check", 0),
        (0, "check", 0),
        (2, "check", 0),
        (0, "check", 0),
    ]
    .map(|(seat, action, to)| StudyAction {
        seat,
        action: action.to_owned(),
        to,
    });
    Hand::from_study(
        vec![hero, 100, 300],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            rake_bps,
            rake_cap: 17,
            ..Default::default()
        },
        2,
        [47, 51],
        board,
        &line,
    )
    .unwrap()
}

// Exact last-bet oracle for this three-way river. Before the 2/3 pot shove,
// both opposing holdings are uniform. A probe's share in sixths is 0, 2,
// 3 or 6. Count disjoint ordered pairs by removing card overlaps, then
// convolve 12 independent probes. No production policy or probe is called.
fn oracle(board: &[u8], hero: [u8; 2]) -> (f64, f64, f64) {
    let pairs: Vec<_> = (0..52)
        .flat_map(|i| (i + 1..52).map(move |j| [i, j]))
        .filter(|h| h.iter().all(|c| !board.contains(c)))
        .map(|h| {
            let mut cards = [0; 7];
            cards[..5].copy_from_slice(board);
            cards[5..].copy_from_slice(&h);
            (h, hand_rank(&cards).unwrap())
        })
        .collect();
    let own = pairs.iter().find(|(h, _)| *h == hero).unwrap().1;
    let blocked = |h: [u8; 2]| h.iter().any(|c| hero.contains(c));
    let (mut raw, mut weighted, mut mass) = (0., 0., 0.);
    for &(bettor, rank) in &pairs {
        if blocked(bettor) {
            continue;
        }
        let mut lower = [0_i64; 52];
        let mut ties = [0_i64; 52];
        let (mut l, mut t) = (0_i64, 0_i64);
        let mut wins = 0.;
        for &(h, other) in &pairs {
            if h.iter().any(|c| bettor.contains(c)) {
                continue;
            }
            if other < rank {
                l += 1;
                for c in h {
                    lower[c as usize] += 1;
                }
            } else if other == rank {
                t += 1;
                for c in h {
                    ties[c as usize] += 1;
                }
            }
            if !blocked(h) && own >= other && own >= rank {
                wins += 300. / (1 + i32::from(own == rank) + i32::from(own == other)) as f64;
            }
        }
        let side = match own.cmp(&rank) {
            std::cmp::Ordering::Greater => 400.,
            std::cmp::Ordering::Equal => 200.,
            _ => 0.,
        };
        let net = side + wins / 903. - 200.;
        let both = l * (l + 1) - lower.iter().map(|n| n * n).sum::<i64>();
        let one = 2 * (l * t - lower.iter().zip(ties).map(|(a, b)| a * b).sum::<i64>());
        let two = t * (t + 1) - ties.iter().map(|n| n * n).sum::<i64>();
        let total = 990 * 903;
        let none = total - both - one - two;
        let mut dist = [0.; 73];
        dist[0] = 1.;
        for trial in 0..12 {
            let mut next = [0.; 73];
            for j in 0..=trial * 6 {
                for (v, n) in [(0, none), (2, two), (3, one), (6, both)] {
                    next[j + v] += dist[j] * n as f64 / total as f64;
                }
            }
            dist = next;
        }
        // 1/3 + 0.17 requires at least 37/72 equity.
        let bet = 0.045 + 0.955 * 0.68 * dist[37..].iter().sum::<f64>();
        mass += bet;
        weighted += net * bet;
        raw += net;
    }
    (raw / 990., weighted / mass, mass / 990.)
}

#[test]
fn action_selection_reverses_two_river_calls_but_retains_value_calls() {
    for (board, hero, profitable) in [
        (QUADS, [10, 39], false),
        (DRY, [25, 26], false),
        (DRY, [14, 46], true),
    ] {
        let (uniform, target, frequency) = oracle(&board, hero);
        assert!(uniform > 0.);
        assert_eq!(target > 0., profitable);
        let mut rng = StdRng::seed_from_u64(330222);
        let initial = river(&board, 300, 0);
        let mut pool = (0..52)
            .filter(|c| !board.contains(c) && !hero.contains(c))
            .collect::<Vec<_>>();
        let (mut trials, mut calls, mut old_calls) = (0, 0, 0);
        let (mut old, mut new, mut always) = (0., 0., 0.);
        let mut squares = 0.;
        let mut weight = 0.;
        let mut weighted = 0.;
        for _ in 0..4096 {
            let (cards, _) = pool.partial_shuffle(&mut rng, 4);
            let holes = [hero, [cards[2], cards[3]], [cards[0], cards[1]]];
            let h = initial.sample_public(&holes, &mut rng).unwrap();
            let seed = rng.gen();
            let d = h.decision(2).unwrap();
            let wager = Wager::new(&h, 2, d, JAM, 0);
            let independent = rng.gen();
            let fields = Fields::new(&board, 2, independent);
            let p = wager.likelihood(&board, holes[2], word(independent, 0), &fields, 0) as f64
                / 10_000.;
            let mut called = h.clone();
            called.act(2, "all_in", 0).unwrap();
            called.act(0, "call", 0).unwrap();
            let gain = called.chips_at(0).unwrap() as f64 - 200.;
            weight += p;
            weighted += p * gain;
            let mut base = PostflopRollout::new(seed);
            if base.choose(&h, d, 2, 20, 0).unwrap() != JAM {
                continue;
            }
            trials += 1;
            always += gain;
            let mut prior = h.clone();
            base.finish(&mut prior).unwrap();
            old_calls += i32::from(prior.view(0)["seats"][0]["state"] != "folded");
            old += prior.chips_at(0).unwrap() as f64 - 200.;
            let mut after = h;
            PostflopRollout::conditioned(seed)
                .finish(&mut after)
                .unwrap();
            calls += i32::from(after.view(0)["seats"][0]["state"] != "folded");
            let gain = after.chips_at(0).unwrap() as f64 - 200.;
            new += gain;
            squares += gain * gain;
        }
        let n = f64::from(trials);
        // At fixed caller information the policy has no access to the actual
        // deal. Integrate the independent showdown value exactly to separate
        // decision quality from luck in the observed sample of shoves.
        let expected = target * f64::from(calls) / n;
        let se = ((squares - new * new / n).max(0.) / (n * (n - 1.))).sqrt();
        eprintln!("board={board:?} hero={hero:?} uniform={uniform:.3} target={target:.3} model={:.3} shoves={trials} actual={:.3} old={:.3} new={:.3} se={se:.3} call counts {old_calls}->{calls} expected={expected:.3}",weighted/weight,always/n,old/n,new/n);
        assert!((new / n - expected).abs() < 4. * se + 1e-8);
        assert!((n / 4096. - frequency).abs() < 0.03);
        assert!((weighted / weight - target).abs() < 30.);
        assert!((always / n - target).abs() < 35.);
        if profitable {
            assert!(expected > target * 0.75);
            assert!(new / n > 0.);
        } else {
            assert!((new - old) / n > 22.);
        }
    }
}

#[test]
fn ignores_private_cards_prices_short_calls_and_prunes_only_proven_votes() {
    let mut rng = StdRng::seed_from_u64(17);
    for (hero, bps) in [(300, 0), (111, 500), (205, 1250)] {
        let h = river(&DRY, hero, bps);
        let mut branches =
            [[[25, 26], [1, 2], [48, 49]], [[25, 26], [48, 49], [3, 4]]].map(|holes| {
                let mut candidate = h.sample_public(&holes, &mut rng).unwrap();
                let wager = Wager::new(&candidate, 2, candidate.decision(2).unwrap(), JAM, 0);
                candidate.act(2, "all_in", 0).unwrap();
                (wager, candidate)
            });
        assert_ne!(branches[0].1.view(2), branches[1].1.view(2));
        for seed in 0..128 {
            let [a, b] = branches.each_ref().map(|(w, h)| {
                let d = h.decision(0).unwrap();
                let choice = w.price(h, d, 0, seed).unwrap();
                assert!(matches!(choice, Some(CALL | FOLD)));
                assert_eq!(choice, w.vote::<false>(h, d, 0, seed).unwrap());
                choice
            });
            assert_eq!(a, b);
        }
        for (_, branch) in &mut branches {
            let before = branch.view(0);
            let mut uniform = branch.clone();
            let mut adapted = branch.clone();
            PostflopRollout::new(311).finish(&mut uniform).unwrap();
            // No wager was observed inside finish, so no policy is assumed.
            PostflopRollout::conditioned(311)
                .finish(&mut adapted)
                .unwrap();
            assert_eq!(uniform.stacks(), adapted.stacks());
            assert_eq!(branch.view(0), before);
        }
    }
}

#[test]
fn a_pending_caller_prevents_showdown_pricing() {
    let line: Vec<_> = [0, 1, 2, 1, 2, 0, 1, 2, 0]
        .into_iter()
        .enumerate()
        .map(|(i, seat)| StudyAction {
            seat,
            action: if i < 2 { "call" } else { "check" }.into(),
            to: 0,
        })
        .collect();
    let initial = Hand::from_study(
        vec![100; 3],
        0,
        Stakes {
            sb: 1,
            bb: 2,
            ..Default::default()
        },
        1,
        [47, 51],
        &DRY,
        &line,
    )
    .unwrap();
    let mut h = initial
        .sample_for(1, &mut StdRng::seed_from_u64(707))
        .unwrap();
    let d = h.decision(1).unwrap();
    let wager = Wager::new(&h, 1, d, Action("raise_to", 4), 0);
    let impossible = Wager::new(&h, 1, d, Action("raise_to", 6), 0);
    h.act(1, "raise_to", 4).unwrap();
    assert_eq!(wager.price(&h, h.decision(2).unwrap(), 2, 9).unwrap(), None);
    h.act(2, "call", 0).unwrap();
    let d = h.decision(0).unwrap();
    assert!(wager.price(&h, d, 0, 9).unwrap().is_some());
    assert_eq!(impossible.price(&h, d, 0, 9).unwrap(), None);
}
