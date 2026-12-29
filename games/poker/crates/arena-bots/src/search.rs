//! Paired rollout search on a single legal decision. Never use actual hidden
//! cards, even to rank a simulated terminal state.
use super::{choose_with_rng, estimate, layers::Price};
mod batch;
mod coordinated;
mod discovery;
mod posterior;
mod postflop;
#[cfg(test)]
mod report;
mod response;
mod review;
mod sizing;
mod thresholds;
mod timed;
use arena_core::{Decision, Hand};
pub use posterior::review_ranges;
pub use postflop::{HoleProposal, PostflopRollout, PreflopField};
use rand::{rngs::StdRng, Rng, SeedableRng};
pub use review::{explain_actions, review_actions, review_responses, review_sizing};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
pub use timed::{search_until, PlayModel, PlaySnapshot, TimedSearch};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Action(&'static str, u64);

const CHECK: Action = Action("check", 0);
const CALL: Action = Action("call", 0);
const FOLD: Action = Action("fold", 0);
const JAM: Action = Action("all_in", 0);
const INTEGRATED_BOARDS: usize = 8;

fn protect_split(action: Action, hand: &Hand, seat: usize, d: Decision<'_>) -> Action {
    if action == FOLD
        && d.call == d.stack
        && crate::chop::locked(d.board)
        && crate::chop::safe_call(&hand.policy_view(seat))
    {
        return CALL;
    }
    action
}

fn raise(d: Decision<'_>, target: u64) -> Action {
    if let Some((lo, hi)) = d.full_raise {
        let target = target.max(lo);
        if target < hi {
            return Action("raise_to", target);
        }
    }
    JAM
}

// Policy sizes can be rounded into range. A player's actual choice must
// match a legal action exactly, including a short raise that is all-in.
fn requested_raise(d: Decision<'_>, to: u64) -> Result<Action, String> {
    if d.all_in && d.stack > d.call && to == d.bet + d.stack {
        return Ok(JAM);
    }
    if d.full_raise.is_some_and(|(lo, hi)| (lo..=hi).contains(&to)) {
        return Ok(Action("raise_to", to));
    }
    Err("指定金额不符合本轮的下注或加注范围".into())
}

fn menu(d: Decision<'_>, baseline: (&str, u64), review: bool) -> (Vec<Action>, usize) {
    let mut actions = if d.call == 0 {
        vec![CHECK]
    } else {
        vec![FOLD, CALL]
    };
    if d.all_in && d.stack > d.call {
        if let Some((lo, _)) = d.full_raise {
            let price = d.bet + d.call;
            let pot = d.pot + d.call;
            for target in [lo, price + pot / 2, price + pot] {
                let a = raise(d, target);
                if a != JAM && !actions.contains(&a) {
                    actions.push(a);
                }
            }
            // Keep the reference raise in preflop reviews even when a
            // different random seed or hand makes the reference player
            // choose a passive action. The menu is public information.
            if review && d.board.is_empty() {
                let a = raise(d, price + (pot * super::STEADY_PERCENT / 100).max(d.bb));
                if a != JAM && !actions.contains(&a) {
                    actions.push(a);
                }
            } else if baseline.0 == "raise_to" {
                let a = raise(d, baseline.1);
                if a != JAM && !actions.contains(&a) {
                    actions.push(a);
                }
            }
        }
        actions.push(JAM);
    }
    let base = if baseline.0 == "raise_to" {
        raise(d, baseline.1)
    } else {
        actions
            .iter()
            .copied()
            .find(|a| a.0 == baseline.0)
            .unwrap_or(actions[0])
    };
    let index = actions.iter().position(|a| *a == base).unwrap_or(0);
    (actions, index)
}

/// Continuations use only the simulated actor's own public decision view.
/// Equity probes use fresh hypothetical holdings, never the sampled opponents.
fn continuation(d: Decision<'_>, rng: &mut StdRng, step: usize, price: &Price) -> Action {
    let passive = if d.call > 0 { CALL } else { CHECK };
    // Bound long raise wars while still letting the engine settle every pot.
    if step >= 72 {
        return passive;
    }
    let strength = price
        .estimate(d.hole, d.board, d.opponents, 8, rng)
        .expect("valid actor hand and public cards");
    let pot = d.pot + d.call;
    let margin = rng.gen_range(-0.045..0.045);
    let (continue_at, value_at) = if d.board.is_empty() {
        let price = (d.bet + d.call).max(d.bb) as f64 / d.bb as f64;
        let late = if d.on_button { 0.05 } else { 0.0 };
        let threshold =
            0.53 + 0.032 * d.opponents.min(4) as f64 + 0.075 * price.ln() - late + margin;
        (
            threshold.min(0.96),
            threshold + if price <= 1.0 { 0.10 } else { 0.17 },
        )
    } else {
        let odds = price.odds.unwrap_or(0.);
        let fair = price.fair(d.opponents);
        let threshold = odds + 0.075 + margin;
        (
            threshold.min(fair.max(odds)),
            (fair + 0.18).max(0.44).max(threshold + 0.15),
        )
    };
    if d.call > 0 && strength < continue_at {
        return FOLD;
    }
    if d.all_in
        && d.stack > d.call
        && ((strength >= value_at && rng.gen_bool(0.60))
            || (d.call == 0 && d.opponents <= 2 && rng.gen_bool(0.04)))
    {
        return raise(d, d.bet + d.call + (pot * 2 / 3).max(d.bb));
    }
    passive
}

#[derive(Default, Clone, Copy)]
struct Stats {
    mean: f64,
    m2: f64,
}
impl Stats {
    fn add(&mut self, x: f64, n: usize) {
        let delta = x - self.mean;
        self.mean += delta / n as f64;
        self.m2 += delta * (x - self.mean);
    }
    fn se(self, n: usize) -> Option<f64> {
        (n >= 2).then(|| (self.m2.max(0.0) / (n - 1) as f64 / n as f64).sqrt())
    }
}

/// The budget is cooperative. Check at every simulated decision and discard
/// the whole unfinished comparison, never favor the first actions in the list.
pub fn search(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
) -> Result<Value, String> {
    search_with_options(hand, viewer, seed, budget_ms, max_samples, false, None)
}

/// Optional chart prior. Baseline-only search remains independently selectable.
pub fn search_with_book(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
) -> Result<Value, String> {
    search_with_options(hand, viewer, seed, budget_ms, max_samples, true, None)
}

/// Include an exact street-total opening bet or raise in the same paired
/// rollouts as the default menu. This does not commit the player's action.
pub fn search_with_options(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
    use_book: bool,
    include_to: Option<u64>,
) -> Result<Value, String> {
    run(
        hand,
        viewer,
        seed,
        budget_ms,
        max_samples,
        Model {
            use_book,
            include_to: include_to.as_slice(),
            conditioned: Method::Off,
        },
    )
}

/// Infer opponents' ranges from this hand's publicly observed decisions.
/// Does not profile seats, access a private history or reveal hypothetical cards.
pub fn search_conditioned(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
    use_book: bool,
    include_to: Option<u64>,
) -> Result<Value, String> {
    run(
        hand,
        viewer,
        seed,
        budget_ms,
        max_samples,
        Model {
            use_book,
            include_to: include_to.as_slice(),
            conditioned: Method::Original,
        },
    )
}
/// Integrate future all-in boards without resampling strategy decisions.
pub fn search_conditioned_v2(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
    use_book: bool,
    include_to: Option<u64>,
) -> Result<Value, String> {
    run(
        hand,
        viewer,
        seed,
        budget_ms,
        max_samples,
        Model {
            use_book,
            include_to: include_to.as_slice(),
            conditioned: Method::Integrated,
        },
    )
}

/// Use coordinated continuation sampling for candidate comparisons.
pub fn search_conditioned_v3(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
    use_book: bool,
    include_to: Option<u64>,
) -> Result<Value, String> {
    run(
        hand,
        viewer,
        seed,
        budget_ms,
        max_samples,
        Model {
            use_book,
            include_to: include_to.as_slice(),
            conditioned: Method::Coordinated,
        },
    )
}

#[derive(Clone, Copy, PartialEq)]
enum Method {
    Off,
    Original,
    Integrated,
    Coordinated,
    Review,
    Explain,
    Size { explain: bool },
    Responses { explain: bool, optimize_sizes: bool },
}
struct Model<'a> {
    use_book: bool,
    include_to: &'a [u64],
    conditioned: Method,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Purpose {
    Play,
    Pilot,
    Review,
    Responses,
}

struct Evaluation<'a> {
    root: &'a Hand,
    viewer: usize,
    fitted: Option<&'a posterior::Ranges>,
    integrated: bool,
    coordinated: bool,
    river: Option<&'a posterior::River>,
    purpose: Purpose,
}

struct Batch {
    samples: usize,
    stats: Moments,
    detail: Option<(posterior::Marginals, response::Responses)>,
    response_check: Option<thresholds::Report>,
}

struct Moments {
    results: Vec<Stats>,
    paired: Vec<Vec<Stats>>,
    sensitivity: Option<review::Sensitivity>,
}

impl Moments {
    fn new(n: usize, review: bool) -> Self {
        Self {
            results: vec![Stats::default(); n],
            paired: vec![vec![Stats::default(); n]; n],
            sensitivity: review.then(|| review::Sensitivity::new(n)),
        }
    }
    fn observe(&mut self, values: &[f64], samples: usize) {
        if let Some(loo) = &mut self.sensitivity {
            loo.observe(values);
        }
        for (i, &x) in values.iter().enumerate() {
            self.results[i].add(x, samples);
            for (j, &y) in values[..i].iter().enumerate() {
                self.paired[i][j].add(x - y, samples);
            }
        }
    }
    fn difference_se(&self, i: usize, j: usize, samples: usize) -> Option<f64> {
        self.paired[i.max(j)][i.min(j)].se(samples)
    }
    fn row(&self, i: usize, a: Action, samples: usize) -> Value {
        let mut row = json!({
            "action":a.0, "to":a.1,
            "ev":(samples>0).then_some(self.results[i].mean), "se":self.results[i].se(samples),
        });
        if samples >= 2 {
            row["difference_se"] = json!((0..self.results.len())
                .map(|j| self.difference_se(i, j, samples).unwrap())
                .collect::<Vec<_>>());
            if let Some(loo) = &self.sensitivity {
                row["difference_loo"] = json!(loo.row(i, samples));
            }
        }
        row
    }
}

struct Window {
    start: Instant,
    deadline: Instant,
    seed: u64,
    max_samples: usize,
}

fn run(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
    model: Model<'_>,
) -> Result<Value, String> {
    let start = Instant::now();
    if !(1..=2000).contains(&budget_ms) || !(1..=10_000).contains(&max_samples) {
        return Err("搜索时限为 1–2000 毫秒，样本上限为 1–10000".into());
    }
    let deadline = start + Duration::from_millis(budget_ms);
    evaluate(
        hand,
        viewer,
        Window {
            start,
            deadline,
            seed,
            max_samples,
        },
        model,
        None,
    )
}

fn evaluate(
    hand: &Hand,
    viewer: usize,
    window: Window,
    model: Model<'_>,
    publish: Option<&mut dyn FnMut(PlaySnapshot)>,
) -> Result<Value, String> {
    let Window {
        start,
        deadline,
        seed,
        max_samples,
    } = window;
    let Model {
        use_book,
        include_to,
        conditioned,
    } = model;
    let d = hand.decision(viewer).ok_or("当前不是你的行动轮次")?;
    let review = matches!(
        conditioned,
        Method::Review | Method::Explain | Method::Size { .. } | Method::Responses { .. }
    );
    let requested = include_to
        .iter()
        .map(|&to| requested_raise(d, to))
        .collect::<Result<Vec<_>, _>>()?;
    let mut rng = StdRng::seed_from_u64(seed);
    // Strip the history, deck order and every other holding before any bot
    // can observe this position. Resample again for every paired comparison.
    let root = hand.sample_for(viewer, &mut rng)?;
    let fitted = if conditioned != Method::Off {
        posterior::Ranges::fit(&root, viewer, crate::book::embedded()?, Some(deadline))?
    } else {
        None
    };
    let integrated = (review || matches!(conditioned, Method::Integrated | Method::Coordinated))
        && fitted.is_some();
    let coordinated = conditioned == Method::Coordinated && integrated;
    // Only the already-public river can share a table across sampled deals.
    let river = (coordinated && d.board.len() == 5).then(|| posterior::River::new(d.board));
    let model = if use_book {
        Some(crate::book::embedded()?)
    } else {
        None
    };
    // Retain the original variance reference. Replacing it with a random
    // chart action would also change the noise penalty on every other action.
    let baseline = choose_with_rng(&root.view(viewer), "steady", d.bb, &mut rng);
    let (mut actions, base) = menu(d, (&baseline.0, baseline.1), review);
    let prior = if use_book && d.board.is_empty() {
        let mut chart_rng = StdRng::seed_from_u64(seed ^ 0x3542_9d47);
        let entry = choose_with_rng(&hand.policy_view(viewer), "book", d.bb, &mut chart_rng);
        let (menu, id) = menu(d, (&entry.0, entry.1), false);
        let candidate = menu[id];
        Some(
            actions
                .iter()
                .position(|a| *a == candidate)
                .unwrap_or_else(|| {
                    actions.push(candidate);
                    actions.len() - 1
                }),
        )
    } else {
        None
    };
    let fixed_len = actions.len();
    // Append only. Preserve existing baseline/book indexes and the random
    // streams for every branch. Incomplete comparisons are discarded below.
    for action in requested {
        if !actions.contains(&action) {
            actions.push(action);
        }
    }
    let simulation = Evaluation {
        root: &root,
        viewer,
        fitted: fitted.as_ref(),
        integrated,
        coordinated,
        river: river.as_ref(),
        purpose: if matches!(conditioned, Method::Responses { .. }) {
            Purpose::Responses
        } else if review {
            Purpose::Review
        } else {
            Purpose::Play
        },
    };
    let price_search = if matches!(
        conditioned,
        Method::Size { .. }
            | Method::Responses {
                optimize_sizes: true,
                ..
            }
    ) {
        let plan = discovery::Plan::discover(
            &simulation,
            &actions[..fixed_len],
            include_to,
            seed,
            max_samples,
            start + (deadline - start) * 55 / 100,
        )?;
        for &target in plan.extras() {
            let act = requested_raise(d, target)?;
            if !actions.contains(&act) {
                actions.push(act);
            }
        }
        Some(plan)
    } else {
        None
    };
    let explain = matches!(
        conditioned,
        Method::Explain | Method::Size { explain: true } | Method::Responses { explain: true, .. }
    );
    let score = Scorecard {
        actions,
        base,
        prior,
        book_version: model.map(|book| book.version()),
        range_model: if coordinated {
            "conditioned_v3"
        } else if integrated {
            "conditioned_v2"
        } else if fitted.is_some() {
            "conditioned_v1"
        } else {
            "legacy_v1"
        },
        seed,
        max_samples,
        review,
        stack: d.stack,
        bet: d.bet,
        call: d.call,
        opponents: d.opponents,
        bb: d.bb,
        pot: d.pot,
    };
    if let Some(publish) = publish {
        return timed::play(&simulation, &mut rng, score, window, publish);
    }
    let actions = &score.actions;
    let Batch {
        samples,
        stats,
        detail,
        response_check,
    } = simulation.batch(actions, seed, &mut rng, max_samples, deadline, explain)?;
    let mut out = score.value(&stats, samples, &mut rng);
    let fallback = samples < 8;
    if review {
        review::describe(&mut out, &root, viewer, integrated, fallback);
        if let Some((ranges, reactions)) = detail.filter(|_| !fallback) {
            out["explanation"] = review::breakdown(&root, viewer, &ranges, &reactions);
        }
        if let Some(check) = response_check.filter(|_| integrated && !fallback) {
            out["response_check"] = check.finish(actions, &stats, samples, seed);
        }
    }
    if let Some(plan) = price_search {
        out["sizing"] = plan.describe(samples);
    }
    out["elapsed_ms"] = json!(start.elapsed().as_secs_f64() * 1000.0);
    Ok(out)
}

// Only immutable scoring inputs are shared with a snapshot. No Hand,
// simulation buffers, private observations or borrowed policy data escape.
struct Scorecard {
    actions: Vec<Action>,
    base: usize,
    prior: Option<usize>,
    book_version: Option<&'static str>,
    range_model: &'static str,
    seed: u64,
    max_samples: usize,
    review: bool,
    stack: u64,
    bet: u64,
    call: u64,
    opponents: usize,
    bb: u64,
    pot: u64,
}

impl Scorecard {
    fn value(&self, stats: &Moments, samples: usize, rng: &mut StdRng) -> Value {
        let Self {
            ref actions,
            base,
            prior,
            seed,
            max_samples,
            review,
            ..
        } = *self;
        let results = &stats.results;
        let difference_se = |i: usize, j: usize| stats.difference_se(i, j, samples);
        let fallback = samples < 8;
        let mut frequencies = vec![0.0; actions.len()];
        let mut selected = base;
        // Reviews never present a sampled policy choice as an answer key.
        if fallback && !review {
            frequencies[base] = 1.0;
        } else if !review {
            // Penalize the uncertainty of a change relative to the baseline and
            // charge one virtual loss on the extra chips risked by an aggressive
            // action. A rare uncalled overbet should not dominate a tiny sample.
            let risk = |a: Action| match a.0 {
                "all_in" => self.stack,
                "raise_to" => a.1 - self.bet,
                "call" => self.call,
                _ => 0,
            };
            for (i, s) in frequencies.iter_mut().enumerate() {
                let extra = risk(actions[i]).saturating_sub(risk(actions[base]));
                let uncertainty = if self.opponents >= 2 { 1.64 } else { 0.8 };
                *s = results[i].mean
                    - uncertainty * difference_se(i, base).unwrap()
                    - extra as f64 / samples as f64;
                // Weak prior only. Its influence decays as rollout counts grow.
                if prior == Some(i) {
                    *s += 0.15 * self.bb as f64 * (32. / samples as f64).sqrt().min(1.);
                }
            }
            let top = frequencies
                .iter()
                .copied()
                .fold(f64::NEG_INFINITY, f64::max);
            let temperature = (0.12 * self.bb as f64 + 0.005 * self.pot as f64)
                * (32.0 / samples as f64).sqrt().min(1.0);
            let mut total = 0.0;
            for s in &mut frequencies {
                *s = ((*s - top) / temperature).exp();
                total += *s;
            }
            let mut draw = rng.gen::<f64>();
            for (i, s) in frequencies.iter_mut().enumerate() {
                *s /= total;
                if draw >= 0.0 && draw < *s {
                    selected = i;
                }
                draw -= *s;
            }
        }
        let rows = actions
            .iter()
            .enumerate()
            .map(|(i, a)| {
                let mut row = stats.row(i, *a, samples);
                row["visits"] = json!(samples);
                row["paired_se"] = json!(difference_se(i, base));
                row["frequency"] = if review {
                    Value::Null
                } else {
                    json!(frequencies[i])
                };
                row
            })
            .collect::<Vec<_>>();
        let choice = actions[selected];
        let mut out = json!({
            "action":choice.0, "to":choice.1, "selected":selected, "baseline":base,
            "samples":samples, "seed":seed, "fallback":fallback,
            "range_model":self.range_model,
            "stop_reason":if samples==max_samples {"samples"} else {"deadline"},
            "ev":(samples>0).then_some(results[selected].mean)
        });
        out["actions"] = Value::Array(rows);
        if let Some(version) = self.book_version {
            out["book_version"] = json!(version);
            out["book_action"] = json!(prior);
        }
        out
    }
}

/// Short time slice for a practice-table bot. No private analysis is broadcast.
pub fn choose_search(hand: &Hand, actor: usize, seed: u64) -> Result<(String, u64), String> {
    let report = search(hand, actor, seed, 25, 128)?;
    Ok((
        report["action"].as_str().unwrap().to_owned(),
        report["to"].as_u64().unwrap(),
    ))
}

#[cfg(test)]
mod price_tests {
    use super::*;
    use arena_core::{Stakes, StudyAction};

    #[test]
    fn preflop_review_sizes_are_public_for_every_reference_choice() {
        let h = Hand::from_study(
            vec![150, 150, 150],
            0,
            Stakes {
                sb: 2,
                bb: 5,
                ..Default::default()
            },
            1,
            [17, 23],
            &[],
            &[StudyAction {
                seat: 0,
                action: "raise_to".into(),
                to: 15,
            }],
        )
        .unwrap();
        let d = h.decision(1).unwrap();
        let steady = d.bet + d.call + (d.pot + d.call) * super::super::STEADY_PERCENT / 100;
        let expected = menu(d, ("call", 0), true).0;
        assert!(expected.contains(&Action("raise_to", steady)));
        for act in [FOLD, CALL, Action("raise_to", steady), JAM] {
            let (options, idx) = menu(d, (act.0, act.1), true);
            assert_eq!(options, expected);
            assert_eq!(options[idx], act);
        }
    }

    #[test]
    fn uncallable_excess_cannot_buy_a_different_river_decision() {
        // Both blinds have 25 behind. On the royal flush board, counting
        // unmatched chips can induce one or both to call a larger wager.
        let history = [0, 1, 2, 1, 2, 0, 1, 2, 0, 1, 2]
            .into_iter()
            .enumerate()
            .map(|(i, seat)| StudyAction {
                seat,
                action: if i < 2 { "call" } else { "check" }.into(),
                to: 0,
            })
            .collect::<Vec<_>>();
        let h = Hand::from_study(
            vec![1000, 30, 30],
            0,
            Stakes {
                sb: 2,
                bb: 5,
                ante: 0,
                rake_bps: 0,
                rake_cap: 0,
            },
            0,
            [0, 1],
            &[51, 47, 43, 39, 35],
            &history,
        )
        .unwrap();
        for method in [
            Method::Off,
            Method::Original,
            Method::Integrated,
            Method::Review,
        ] {
            let out = run(
                &h,
                0,
                519,
                2000,
                64,
                Model {
                    use_book: false,
                    include_to: &[25, 400],
                    conditioned: method,
                },
            )
            .unwrap();
            assert_eq!(out["samples"], 64);
            let rows = out["actions"].as_array().unwrap();
            let row = |to| {
                rows.iter()
                    .find(|a| a["to"] == to && a["action"] == "raise_to")
                    .unwrap()
            };
            let jam = rows.iter().find(|a| a["action"] == "all_in").unwrap();
            assert_eq!(row(25)["ev"], 5.);
            for a in [row(400), jam] {
                assert_eq!(row(25)["ev"], a["ev"]);
                assert_eq!(row(25)["difference_se"], a["difference_se"]);
            }
        }
    }
}
