//! A restricted game for checking unusually profitable preflop shoves.
//! The raiser can jam or decline (fold, or check down if checking is legal).
//! Responders can call or fold. Everyone checks down any remaining streets.
//! With exactly two seats we can integrate every deal in the training
//! game. Multiplayer training and all independent evaluations use samples.
pub(crate) mod adaptive;
mod deal;
mod game;
#[cfg(test)]
mod tests;

use arena_bots::book::class;
use arena_core::Hand;
use deal::{board, Ranges};
use game::Game;
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};

const MAX: usize = 9;
const CLASSES: usize = 169;
const TRAIN: usize = 100_000;
type Holes = [[u8; 2]; MAX];
type Profile = Vec<[f64; CLASSES]>;

/// Draw one question from the training model's public-line distribution.
/// The replay's synthetic cards never enter the range or the blocker mask.
/// Discard the other holdings immediately. No board or answer is sampled.
pub(super) fn deal_actor(hand: &Hand, seed: u64) -> Result<[u8; 2], String> {
    let actor = hand.actor().ok_or("翻前已结束，无人待行动")?;
    if !hand.decision(actor).is_some_and(|d| d.board.is_empty()) {
        return Err("已进入翻后".into());
    }
    let line = hand.observations().ok_or("缺少完整的翻前历史")?;
    let ranges = Ranges::new(hand.stacks().len(), &line)?;
    // A separate stream from strategy training, assessment and shove checks.
    let mut rng = StdRng::seed_from_u64(seed ^ 0x9d70_2bf6_11cf_8aa3);
    let mut budget = 4096;
    Ok(ranges.rejection(None, &mut rng, &mut budget)?[actor])
}

#[derive(Clone, Copy, Default)]
struct Regrets {
    yes: f64,
    no: f64,
    mass: f64,
    last: usize,
}

impl Regrets {
    fn probability(&self) -> f64 {
        let sum = self.yes.max(0.) + self.no.max(0.);
        if sum > 0. {
            self.yes.max(0.) / sum
        } else {
            0.5
        }
    }

    // Each seat acts only once. Its own reach is always one. Accumulate
    // the linearly weighted average lazily over all intervening deals.
    fn update(&mut self, step: usize, difference: f64) {
        let p = self.probability();
        self.mass += (weight(step) - weight(self.last)) * p;
        self.last = step;
        self.yes += (1. - p) * difference;
        self.no -= p * difference;
    }

    fn average(self, steps: usize) -> f64 {
        let total = weight(steps);
        ((self.mass + (total - weight(self.last)) * self.probability()) / total).min(1.)
    }
}

fn weight(t: usize) -> f64 {
    (t * (t + 1) / 2) as f64
}

// Node 0 is the jam decision. The leading bit identifies the next
// responder. Every lower bit records exactly which earlier seat called.
fn node(j: usize, callers: usize) -> usize {
    (1 << j) | (callers & ((1 << j) - 1))
}

const FULL_ITERATIONS: usize = 1500;

fn full(game: &Game, ranges: &Ranges) -> Result<Profile, String> {
    let hero = game.hero;
    let other = 1 - hero;
    let uncontested = game.jam[0].heads_up(hero, 1.);
    let [jam, call] = crate::hu_jam::weighted(
        &ranges.prior(hero),
        &ranges.prior(other),
        |equity| {
            let decline = game
                .check
                .as_ref()
                .map_or(0., |pot| pot.heads_up(hero, equity));
            (
                uncontested - decline,
                game.jam[1].heads_up(other, 1. - equity),
                game.jam[1].heads_up(hero, equity) - uncontested,
            )
        },
        FULL_ITERATIONS,
    )?;
    Ok(vec![jam, call])
}

fn train(game: &Game, ranges: &Ranges, seed: u64, steps: usize) -> Result<Profile, String> {
    let mut rng = StdRng::seed_from_u64(seed ^ 0x4abc_b7d3_182f_a605);
    let mut budget = steps * 80 + 4096;
    let mut info = vec![[Regrets::default(); CLASSES]; game.jam.len()];
    let mut proposal = ranges.proposal(game.hero, [0.5; CLASSES]);
    for t in 1..=steps {
        // No hero card is known at this point, even as a blocker.
        if t % 256 == 0 {
            proposal = ranges.proposal(game.hero, info[0].map(|x| x.probability()));
        }
        let (holes, used, correction) = ranges.training(&proposal, &mut rng, &mut budget)?;
        let root = class(holes[game.hero]);
        let jam = info[0][root].probability();
        let weight = correction * t as f64;
        let mut hands = [0; MAX];
        let mut coins = [0.; MAX];
        let mut path = 0;
        for (j, r) in game.responses.iter().enumerate() {
            hands[j] = class(holes[r.seat]);
            coins[j] = rng.gen::<f64>();
            if coins[j] < info[node(j, path)][hands[j]].probability() {
                path |= 1 << j;
            }
        }
        let ranks = std::array::from_fn::<_, 3, _>(|_| game.rank(&holes, board(used, &mut rng)));
        let gain = |pot: &game::Pot, i: usize| ranks.iter().map(|r| pot.gain(i, r)).sum::<f64>();
        let decline = game.check.as_ref().map_or(0., |pot| gain(pot, game.hero));
        info[0][root].update(t, weight * (gain(&game.jam[path], game.hero) - decline));

        // External sampling. Integrate the root's jam probability exactly.
        // Earlier responses are sampled once. Evaluate each respondent's
        // counterfactual call against the same downstream random numbers,
        // but with strategies keyed by the changed public action sequence.
        // Fold earns zero. Forward updates leave all later policies frozen.
        if jam == 0. {
            continue;
        }
        for (j, r) in game.responses.iter().enumerate() {
            let key = node(j, path);
            let mut called = path;
            if path & (1 << j) == 0 {
                called = key;
                for k in j + 1..game.responses.len() {
                    if coins[k] < info[node(k, called)][hands[k]].probability() {
                        called |= 1 << k;
                    }
                }
            }
            info[key][hands[j]].update(t, weight * jam * gain(&game.jam[called], r.seat));
        }
    }
    Ok(info
        .into_iter()
        .map(|row| row.map(|x| x.average(steps)))
        .collect())
}

fn check_down(hand: &mut Hand) -> Result<(), String> {
    while let Some(seat) = hand.actor() {
        hand.act(seat, "check", 0)?;
    }
    Ok(())
}

/// One sample is either the jam payout or *its difference* from checking
/// down the same deal (folding pays zero). A sampled check is correlated
/// with the jam, so the jam's marginal SE cannot be used for this contrast.
#[derive(Default)]
struct HoldoutPayoff {
    mean: f64,
    m2: f64,
    total: i128,
    low: i64,
    high: i64,
}

impl HoldoutPayoff {
    fn add(&mut self, n: usize, chips: i64) {
        let change = chips as f64 - self.mean;
        self.mean += change / n as f64;
        self.m2 += change * (chips as f64 - self.mean);
        self.total += chips as i128;
        if n == 1 {
            self.low = chips;
            self.high = chips;
        } else {
            self.low = self.low.min(chips);
            self.high = self.high.max(chips);
        }
    }

    fn se(&self, n: f64) -> f64 {
        (self.m2.max(0.) / (n * (n - 1.))).sqrt()
    }

    fn loo(&self, n: f64) -> [f64; 2] {
        // Extremal leave-one-out means omit the largest and smallest
        // observations. Subtract in integer chips to preserve exact ties.
        [self.high, self.low].map(|x| (self.total - x as i128) as f64 / (n - 1.))
    }
}

pub(crate) fn study(hand: &Hand, actor: usize, seed: u64, samples: usize) -> Result<Value, String> {
    run(hand, actor, seed, samples, TRAIN)
}

fn run(
    hand: &Hand,
    actor: usize,
    seed: u64,
    samples: usize,
    steps: usize,
) -> Result<Value, String> {
    let d = hand.decision(actor).ok_or("当前行动座位不符")?;
    if !d.board.is_empty() || !d.all_in || d.stack <= d.call || !(2..=10_000).contains(&samples) {
        return Err("需要可以全压加注的翻前局面和 2–10000 次评估".into());
    }
    let game = Game::new(&hand.policy_view(usize::MAX), actor, d.call == 0)?;
    let line = hand.observations().ok_or("缺少完整的翻前历史")?;
    let ranges = Ranges::new(game.seats, &line)?;
    // With a third dealt seat the folded cards are blockers too. Never
    // approximate a short-handed response at a larger table by HU values.
    let exact = game.seats == 2 && game.jam.iter().chain(&game.check).all(|p| p.even());
    let (strategy, training, train_samples, train_iterations) = if exact {
        (
            full(&game, &ranges)?,
            "full_hu_cfr_plus",
            0,
            FULL_ITERATIONS,
        )
    } else {
        (train(&game, &ranges, seed, steps)?, "sampled", steps, 0)
    };

    // Freeze the average profile before conditioning on the student's
    // hand. Play a fresh sample through the actual settlement engine.
    let mut rng = StdRng::seed_from_u64(seed ^ 0xfa51_973c_1a98_52d2);
    let mut budget = samples * 512 + 4096;
    let mut calls = [0usize; MAX];
    let mut folds = 0usize;
    let mut jam = HoldoutPayoff::default();
    let mut difference = HoldoutPayoff::default();
    let mut check_sum = 0.;
    for i in 1..=samples {
        let holes = ranges.sample(actor, d.hole, &mut rng, &mut budget)?;
        let mut assignment = holes.map(Some);
        assignment[actor] = None;
        let mut trial = hand.sample_hypotheses(actor, &assignment[..game.seats], &mut rng)?;
        let decline = if game.check.is_some() {
            let mut baseline = trial.clone();
            check_down(&mut baseline)?;
            let gain = baseline.stacks()[actor] as i64 - d.stack as i64;
            check_sum += gain as f64;
            gain
        } else {
            0
        };
        trial.act(actor, "all_in", 0)?;
        let mut path = 0;
        for (j, r) in game.responses.iter().enumerate() {
            let p = strategy[node(j, path)][class(holes[r.seat])];
            if rng.gen::<f64>() < p {
                trial.act(r.seat, "call", 0)?;
                calls[j] += 1;
                path |= 1 << j;
            } else {
                trial.act(r.seat, "fold", 0)?;
            }
        }
        folds += usize::from(path == 0);
        check_down(&mut trial)?;
        let gain = trial.stacks()[actor] as i64 - d.stack as i64;
        jam.add(i, gain);
        difference.add(i, gain - decline);
    }
    let n = samples as f64;
    let responses: Vec<_> = game
        .responses
        .iter()
        .enumerate()
        .map(|(j, r)| {
            let p = calls[j] as f64 / n;
            json!({"seat":r.seat, "call_add":r.add, "call_frequency":p,
            "call_se":(p * (1. - p) / (n - 1.)).sqrt()})
        })
        .collect();
    let all_fold = folds as f64 / n;
    let uncontested = if game.prior_all_in { 0. } else { all_fold };
    let mut out = json!({
        "method":"prefix_jam_self_play", "training":training,"train_samples":train_samples,"train_iterations":train_iterations, "samples":samples,
        "seed":seed, "to":game.to, "ev":jam.mean, "se":jam.se(n),
        "difference_se":difference.se(n), "difference_loo":difference.loo(n),
        "hero_frequency":strategy[0][class(d.hole)],
        "all_fold_frequency":all_fold, "uncontested_frequency":uncontested,
        "showdown_frequency":1. - uncontested, "responses":responses
    });
    if game.check.is_some() {
        out["check_ev"] = json!(check_sum / n);
    } else {
        out["fold_ev"] = json!(0.);
    }
    Ok(out)
}

#[cfg(test)]
mod paired_holdout {
    use super::*;
    use arena_core::{Stakes, StudyAction};

    fn position(actor: usize, history: &[StudyAction]) -> Hand {
        Hand::from_study(
            vec![20; 3],
            0,
            Stakes {
                sb: 1,
                bb: 2,
                ..Default::default()
            },
            actor,
            [8, 35],
            &[],
            history,
        )
        .unwrap()
    }

    #[test]
    fn fold_is_zero_and_every_deletion_matches_the_direct_mean() {
        let out = run(&position(0, &[]), 0, 42, 64, 16).unwrap();
        assert_eq!(out["fold_ev"], 0.);
        assert_eq!(out["difference_se"], out["se"]);
        let ev = out["ev"].as_f64().unwrap();
        assert!(out["difference_loo"][0].as_f64().unwrap() <= ev);
        assert!(out["difference_loo"][1].as_f64().unwrap() >= ev);

        // A zero lower endpoint must remain zero, even after an extreme win.
        let observations = [9_000_000_000, -19, 2, 1, 16];
        let mut payoff = HoldoutPayoff::default();
        for (i, &x) in observations.iter().enumerate() {
            payoff.add(i + 1, x);
        }
        let n = observations.len() as f64;
        let avg = observations.iter().sum::<i64>() as f64 / n;
        let squares = observations
            .iter()
            .map(|&x| (x as f64 - avg).powi(2))
            .sum::<f64>();
        let se = (squares / (n * (n - 1.))).sqrt();
        assert!((payoff.se(n) - se).abs() <= se * 1e-14);
        let mut means = std::array::from_fn::<_, 5, _>(|i| {
            observations
                .iter()
                .enumerate()
                .filter(|&(j, _)| j != i)
                .map(|(_, &v)| v)
                .sum::<i64>() as f64
                / (n - 1.)
        });
        means.sort_by(f64::total_cmp);
        assert_eq!(payoff.loo(n), [0., means[4]]);
        assert_eq!(payoff.loo(n)[0], means[0]);
    }

    #[test]
    fn free_check_uses_the_same_showdown_as_each_called_jam() {
        let hand = position(
            2,
            &[
                StudyAction {
                    seat: 0,
                    action: "fold".into(),
                    to: 0,
                },
                StudyAction {
                    seat: 1,
                    action: "call".into(),
                    to: 0,
                },
            ],
        );
        // Both blinds have 18 left and the pot is 4. For each possible
        // showdown (loss/tie/win) list the jam and check net proceeds.
        // If the SB folds the jam always wins 4, even on a losing board.
        let legal = [
            (-18., 0.),
            (2., 2.),
            (22., 4.),
            (4., 0.),
            (4., 2.),
            (4., 4.),
        ];
        let mut differs = false;
        for seed in 0..16 {
            let out = run(&hand, 2, seed, 2, 1).unwrap();
            // With two deals each leave-one-out mean is the other payoff.
            // The paired SE equals half the absolute gap between them.
            assert!(legal.iter().any(|&(x, a)| legal.iter().any(|&(y, b)| {
                let mut gaps: [f64; 2] = [x - a, y - b];
                gaps.sort_by(f64::total_cmp);
                out["ev"] == (x + y) / 2.
                    && out["check_ev"] == (a + b) / 2.
                    && out["difference_loo"] == json!(gaps)
                    && out["difference_se"] == (gaps[1] - gaps[0]) / 2.
            })));
            differs |= out["difference_se"] != out["se"];
        }
        assert!(
            differs,
            "a variable check payoff must influence uncertainty"
        );
    }
}
