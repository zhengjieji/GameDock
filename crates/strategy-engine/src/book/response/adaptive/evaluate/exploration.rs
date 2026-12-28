//! Fixed-budget transfer test for the external traversal proposal. Train
//! two source fits and two independent reference fits per public question.
//! Compare unilateral changes on fresh, shared whole-table deals.
use super::*;

const SAMPLES: usize = 16_384;
const RULES: [Rules; 2] = [Rules::V27, Rules::EXPLORE];

#[derive(Default)]
struct Score {
    estimate: Moment,
    sum: f64,
    squares: f64,
    higher: usize,
    lower: usize,
}
impl Score {
    fn add(&mut self, x: f64) {
        self.estimate.add(x);
        self.sum += x;
        self.squares += x * x;
        self.higher += usize::from(x > 0.);
        self.lower += usize::from(x < 0.);
    }

    fn row(&self) -> Value {
        let e = &self.estimate;
        json!({
            "delta_bb": e.mean, "paired_se_bb": e.se(), "leave_one_out_bb": e.loo(),
            "sum": self.sum, "sum_squares": self.squares, "min": e.low, "max": e.high,
            "higher": self.higher, "lower": self.lower, "equal": e.n-self.higher-self.lower
        })
    }
}

#[derive(Default)]
struct Paired {
    scores: [Score; 3],
    products: f64,
}
impl Paired {
    fn add(&mut self, [a, b]: [f64; 2]) {
        self.scores[0].add(a);
        self.scores[1].add(b);
        self.scores[2].add((a + b) * 0.5);
        self.products += a * b;
    }

    fn row(&self) -> Value {
        json!({"scores": self.scores.each_ref().map(Score::row), "sum_products": self.products})
    }
}

// Counts are conditional diagnostics. Only the first opportunity is a
// common set of information states across the two intervention policies.
#[derive(Default, Clone)]
struct Coverage {
    roots: usize,
    first: [usize; 2],
    missing_first: [usize; 2],
    decisions: [usize; 2],
    missing: [usize; 2],
}
impl Coverage {
    fn row(&self) -> Value {
        assert_eq!(self.first[0], self.first[1]);
        json!({"roots": self.roots, "first": self.first[0], "missing_first": self.missing_first,
               "decisions": self.decisions, "missing": self.missing})
    }
}

struct Replay<'a> {
    game: &'a Game<'a>,
    reference: &'a Fitted,
    hand: Hand,
    line: Line,
    coins: &'a Coins,
    post: u64,
}

impl Replay<'_> {
    // Return the target's terminal stack. This is a one-seat substitution,
    // not a new strategy profile for all opponents on the same replay.
    fn pay(&self, target: usize, source: &Fitted, arm: usize, coverage: &mut Coverage) -> u64 {
        let mut h = self.hand.clone();
        let mut line = self.line;
        let mut seen = false;
        while let Some(i) = h.actor() {
            let d = h.decision(i).unwrap();
            if !d.board.is_empty() {
                let rules = self.reference.rules;
                self.game
                    .rollout(&mut rules.rollout(self.post), &mut h, line, rules)
                    .unwrap();
                break;
            }
            let fit = if i == target { source } else { self.reference };
            let (moves, n, covered) = fit.rules.responses(&h, line, d);
            let k = class(d.hole);
            let trained = fit.cells.get(&(line.path, k as u8));
            if i == target {
                let missing = usize::from(trained.is_none());
                if !seen {
                    coverage.first[arm] += 1;
                    coverage.missing_first[arm] += missing;
                    seen = true;
                }
                coverage.decisions[arm] += 1;
                coverage.missing[arm] += missing;
            }
            let p = trained.copied().unwrap_or_else(|| {
                self.game
                    .prior(fit.rules, &h, line, k, &moves[..n], covered)
            });
            let j = self.coins.choose(&p[..n], i, line);
            if i == target && moves[j] == Play::Fold {
                return d.stack;
            }
            moves[j].apply(&mut h, i).unwrap();
            line = line.push(j, moves[j]);
        }
        h.chips_at(target).unwrap()
    }
}

fn run(
    case: usize,
    input: &Value,
    n: usize,
    formal: bool,
    seeds: [u64; 3],
    profiles: [Rules; 2],
) -> Value {
    let (hand, menu, answer) = continuation::prepare_question(input);
    let actor = hand.actor().unwrap();
    let distinct = aliases::Aliases::new(&hand, actor, &menu).unwrap();
    let game = Game::new(&hand, actor, &distinct.choices).unwrap();
    assert!(game.options.contains(&answer));
    let bb = hand.decision(actor).unwrap().bb as f64;
    let defenders: Vec<_> = hand
        .with_public_preflop(|p| {
            p.seats
                .iter()
                .enumerate()
                .filter_map(|(i, s)| (i != actor && !s.folded && s.stack > 0).then_some(i))
                .collect()
        })
        .unwrap();
    assert!(!defenders.is_empty());
    let source_seed = seeds[0] + case as u64 * 109_211;
    let reference_seed = seeds[1] + case as u64 * 131_011;
    let deal_seed = seeds[2] + case as u64 * 165_101;
    let fit = |seed| profiles.map(|rule| game.train_with(seed, STEPS, rule).unwrap());
    let sources = fit(source_seed);
    let references = fit(reference_seed);
    let training: Vec<_> = sources
        .iter()
        .chain(&references)
        .map(|f| {
            assert!(f.root.iter().all(|r| r.visits > 0));
            let mut data = json!({"samples": f.root.iter().map(|r| r.visits).sum::<usize>(),
               "adjustment_per_class": f.adjustment_per_class, "cells": f.cells.len()});
            if profiles[1].integrate_jam {
                let counts =
                    game.options
                        .iter()
                        .position(|p| *p == Play::Jam)
                        .map_or([0; 3], |j| {
                            let l = f.rules.root(j, Play::Jam);
                            [l, l.push(0, Play::Fold), l.push(1, Play::Call)].map(|line| {
                                (0..CLASSES)
                                    .filter(|&k| f.cells.contains_key(&(line.path, k as u8)))
                                    .count()
                            })
                        });
                data["integrated"] = json!(f.rules.integrate_jam);
                data["jam_classes"] = json!(counts);
            }
            data
        })
        .collect();
    let mut rng = StdRng::seed_from_u64(deal_seed);
    let mut budget = n * 512 + 4096;
    let mut classes = [0usize; CLASSES];
    let mut coverage = profiles.map(|_| vec![Coverage::default(); game.options.len()]);
    let mut defense = Paired::default();
    let mut opening = Paired::default();
    for _ in 0..n {
        let holes = game.ranges.rejection(None, &mut rng, &mut budget).unwrap();
        let k = class(holes[actor]);
        classes[k] += 1;
        let h = hand.sample_public(&holes[..game.seats], &mut rng).unwrap();
        let root_coin = rng.gen();
        let coins = Coins::new(rng.gen());
        let post = rng.gen();
        let mut defended = [0.; 2];
        let mut opened = [0.; 2];
        for (r, reference) in references.iter().enumerate() {
            let index = draw(&reference.root[k].average, root_coin);
            let selected = game.options[index];
            let trace = &mut coverage[r][index];
            trace.roots += 1;
            if selected != Play::Fold {
                let mut branch = h.clone();
                selected.apply(&mut branch, actor).unwrap();
                let replay = Replay {
                    game: &game,
                    reference,
                    hand: branch,
                    line: reference.rules.root(index, selected),
                    coins: &coins,
                    post,
                };
                let mut gain = 0i64;
                for &target in &defenders {
                    let before = trace.first;
                    let old = replay.pay(target, &sources[0], 0, trace);
                    let new = replay.pay(target, &sources[1], 1, trace);
                    assert_eq!(trace.first[0], trace.first[1]);
                    if trace.first == before {
                        assert_eq!(old, new);
                    }
                    gain += new as i64 - old as i64;
                }
                defended[r] = gain as f64 / (bb * defenders.len() as f64);
            }
            // Independently change ONLY the first action distribution.
            // Integrate its probability rather than sampling another coin.
            // Even a reference root fold leaves all alternatives to test.
            let mut trial = Holdout {
                coins: Coins(coins.0),
                post: reference.rules.rollout(post),
                probe: None,
            };
            let mut summary = Breakdown::default();
            for (j, &play) in game.options.iter().enumerate() {
                if play == Play::Fold {
                    continue;
                }
                let (chips, _) = game
                    .play(h.clone(), j, reference, &mut trial, &mut summary)
                    .unwrap();
                let change = sources[1].root[k].average[j] - sources[0].root[k].average[j];
                opened[r] += change * chips / bb;
            }
        }
        defense.add(defended);
        opening.add(opened);
    }
    let actions: Vec<_> = game.options.iter().map(|p| format!("{p:?}")).collect();
    let coverage = coverage
        .each_ref()
        .map(|rows| rows.iter().map(Coverage::row).collect::<Vec<_>>());
    json!({
        "case": case + 1, "input": input, "actor": actor, "defenders": defenders,
        "exploration": profiles.map(|rules| rules.exploration),
        "source_seed": source_seed, "reference_seed": reference_seed, "deal_seed": deal_seed,
        "training": training, "samples": n, "formal": formal, "class_counts": classes.as_slice(),
        "actions": actions, "coverage": coverage, "defense": defense.row(), "opening": opening.row()
    })
}

fn limit(name: &str, default: usize, range: std::ops::RangeInclusive<usize>) -> usize {
    let value = std::env::var(name).map_or(default, |s| s.parse().expect("integer limit"));
    assert!(range.contains(&value), "invalid {name}");
    value
}

#[test]
#[ignore = "unilateral preflop response and opening transfer, two independent reference fits"]
fn paired_preflop_exploration() {
    study(false);
}

#[test]
#[ignore = "paired opening shove branch integration and out-of-sample response transfer"]
fn paired_integrated_jam() {
    study(true);
}

fn study(integrate: bool) {
    let (questions, cases, seeds) = match std::env::var("POKERLAB_EXPLORATION_PANEL").as_deref() {
        Err(std::env::VarError::NotPresent) | Ok("defenders") => (
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../docs/examples/preflop-defenders.json"
            )),
            10,
            [28_100_401, 73_082_303, 91_705_259],
        ),
        Ok("multi") => (
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../docs/examples/preflop-explore-multi.json"
            )),
            14,
            [294_100_401, 373_082_303, 491_705_259],
        ),
        _ => panic!("expected POKERLAB_EXPLORATION_PANEL=defenders or multi"),
    };
    let (label, profiles, seeds) = if integrate {
        (
            "INTEGRATE",
            [Rules::V27, Rules::INTEGRATED],
            if cases == 10 {
                [33_100_401, 83_082_303, 101_705_259]
            } else {
                [334_100_401, 413_082_303, 531_705_259]
            },
        )
    } else {
        ("EXPLORE", RULES, seeds)
    };
    let panel: Vec<Value> = serde_json::from_str(questions).unwrap();
    assert_eq!(panel.len(), cases);
    let count = limit("POKERLAB_EXPLORATION_CASES", cases, 1..=cases);
    let samples = limit("POKERLAB_EXPLORATION_SAMPLES", SAMPLES, 2..=65_536);
    let formal = count == cases && samples == SAMPLES;
    for (i, input) in panel.iter().take(count).enumerate() {
        println!(
            "{label} {}",
            run(i, input, samples, formal, seeds, profiles)
        );
    }
}

// Fixed user-reported case from spot-check-0321. Only the fitting seed
// varies. The evaluator deals identical cards for the 16 fitted policies.
#[test]
#[ignore = "single AKo calibration, two training rules on the archived precision deals"]
fn paired_pin_jam() {
    const SEED: u64 = 967_123_435;
    const N: usize = 131_072;
    let panel: Vec<Value> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-defenders.json"
    )))
    .unwrap();
    let mut q = panel[0].clone();
    q["hero"] = json!("AsKd");
    let (hand, menu, answer) = continuation::prepare_question(&q);
    let actor = hand.actor().unwrap();
    assert_eq!((actor, answer), (1, Play::Raise(85)));
    let distinct = aliases::Aliases::new(&hand, actor, &menu).unwrap();
    assert_eq!(distinct.choices, menu);
    let game = Game::new(&hand, actor, &menu).unwrap();
    let root = game.options.binary_search(&Play::Jam).unwrap();
    let jam = game
        .presentation_order(&menu)
        .unwrap()
        .iter()
        .position(|&i| i == root)
        .unwrap();
    let k = class(hand.decision(actor).unwrap().hole);
    assert_eq!(crate::hu_jam::label(k), "AKo");
    println!(
        "PIN_INPUT {}",
        json!({"input": q, "choices": menu, "actor": actor,
        "seed": SEED, "samples": N, "class": crate::hu_jam::label(k)})
    );
    for training_seed in 42..=49 {
        // Alternate the timed order. Never reuse an installed library entry.
        let mut arms = [("v27", Rules::V27), ("integrated", Rules::INTEGRATED)];
        if training_seed % 2 != 0 {
            arms.reverse();
        }
        for (name, rules) in arms {
            let start = Instant::now();
            let fit = game.train_with(training_seed, STEPS, rules).unwrap();
            let train_ms = start.elapsed().as_secs_f64() * 1000.;
            // BB acts first. BTN faces distinct public states after BB
            // folds or calls. Counts are classes with trained cells, not
            // the probability of taking a branch in the holdout sample.
            let bb = rules.root(root, Play::Jam);
            let paths = [bb, bb.push(0, Play::Fold), bb.push(1, Play::Call)];
            let classes = paths.map(|line| {
                (0..CLASSES)
                    .filter(|&c| fit.cells.contains_key(&(line.path, c as u8)))
                    .count()
            });
            let workers = training::Workers::acquire();
            let start = Instant::now();
            let p = game.precision(&fit, SEED, N, &menu, workers.0).unwrap();
            let precision_ms = start.elapsed().as_secs_f64() * 1000.;
            let actions = p["actions"].as_array().unwrap();
            let column = |field: &str| actions.iter().map(|a| &a[field]).collect::<Vec<_>>();
            assert_eq!(p["table"][k]["frequencies"], json!(column("frequency")));
            assert_eq!(p["samples"], N);
            let push = &actions[jam];
            assert_eq!(push["action"], "all_in");
            let halves: Vec<_> = p["halves"].as_array().unwrap().iter().map(|h| {
                json!({"ev": h["ev"], "se": h["se"], "jam_difference_se": h["difference_se"][jam]})
            }).collect();
            println!(
                "PIN_ROW {}",
                json!({
                    "rules": name, "training_seed": training_seed, "train_ms": train_ms,
                    "precision_ms": precision_ms, "train_samples": p["train_samples"],
                    "adjustment_per_class": p["adjustment_per_class"],
                    "visits": p["table"][k]["visits"], "frequency": column("frequency"),
                    "ev": column("ev"), "se": column("se"), "jam_classes": classes,
                    "jam_breakdown": push["breakdown"], "jam_difference_se": push["difference_se"],
                    "jam_difference_loo": push["difference_loo"], "halves": halves
                })
            );
        }
    }
}
