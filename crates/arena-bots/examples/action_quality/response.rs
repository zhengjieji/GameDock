//! Full-hand evaluation: the same hero policy continues every branch.
use super::{Context, Equations, Family, Game, Model, Scores};
use arena_core::{Hand, Stakes};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};

const TRAIN: u64 = 0x4a0b_118c_333a;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Action {
    Fold,
    Call,
    Raise(u64),
    AllIn,
}
impl Action {
    fn from(name: &str, to: u64, hi: u64) -> Self {
        match name {
            "fold" => Self::Fold,
            "call" => Self::Call,
            "raise_to" if to < hi => Self::Raise(to),
            "raise_to" | "all_in" => Self::AllIn,
            _ => unreachable!(),
        }
    }
    fn risk(self, x: &Context) -> f64 {
        match self {
            Self::Fold => 0.,
            Self::Call => x.cost,
            Self::Raise(to) => ((to - x.bet) as f64 / x.bb).min(x.cover),
            Self::AllIn => x.cover,
        }
    }
    fn act(self, game: &mut Game, seat: usize) -> Result<(), String> {
        let (name, to) = match self {
            Self::Fold => ("fold", 0),
            Self::Call => ("call", 0),
            Self::Raise(to) => ("raise_to", to),
            Self::AllIn => ("all_in", 0),
        };
        game.hand.act(seat, name, to)
    }
}

struct Deal {
    game: Game,
    hero: usize,
    start: u64,
    bb: u64,
}
#[derive(Clone, Copy, PartialEq)]
enum Goal {
    Settle,
    // Complete the hand if there is no eligible preflop decision.
    FirstDecision,
    // Paired-difference experiments can skip a shared postflop continuation.
    FirstDecisionOrFlop,
}
impl Deal {
    fn new(
        n: usize,
        family: Family,
        rng: &mut StdRng,
        depth: u64,
        training: bool,
    ) -> Result<Self, String> {
        let hero = rng.gen_range(0..n);
        let button = rng.gen_range(0..n);
        let (sb, bb, ante) = if training {
            [(2, 5, 0), (5, 11, 1), (4, 7, 2)][rng.gen_range(0..3)]
        } else {
            [(3, 7, 1), (2, 4, 0), (10, 25, 2)][rng.gen_range(0..3)]
        };
        let stacks = (0..n)
            .map(|_| bb * rng.gen_range(depth * 3 / 4..=depth * 5 / 4))
            .collect::<Vec<_>>();
        let start = stacks[hero];
        let stakes = Stakes {
            sb,
            bb,
            ante,
            rake_bps: if training {
                325
            } else {
                [0, 250, 500][rng.gen_range(0..3)]
            },
            rake_cap: 2 * bb,
        };
        let hand = Hand::with_stakes_rng(stacks, button, stakes, rng)?;
        let players = (0..n)
            .map(|_| {
                (
                    StdRng::seed_from_u64(rng.gen()),
                    rng.gen_range(-1.0..1.0),
                    rng.gen_range(0..if family == Family::Mixed { 12 } else { 4 }),
                )
            })
            .collect();
        Ok(Self {
            game: Game {
                hand,
                family,
                players,
            },
            hero,
            start,
            bb,
        })
    }
    // Intercept at most one preflop decision facing a raise. On every
    // other turn the hero uses the normal hybrid policy.
    fn run(&mut self, goal: Goal) -> Result<Option<Action>, String> {
        while let Some(seat) = self.game.hand.actor() {
            if goal == Goal::FirstDecisionOrFlop
                && !self.game.hand.decision(seat).unwrap().board.is_empty()
            {
                return Ok(None);
            }
            if seat != self.hero {
                self.game.advance(seat)?;
                continue;
            }
            let d = self.game.hand.decision(seat).unwrap();
            let (name, to) = arena_bots::choose_with_rng(
                &self.game.hand.policy_view(seat),
                "hybrid",
                self.bb,
                &mut self.game.players[seat].0,
            );
            if goal != Goal::Settle && d.board.is_empty() && d.call > 0 && d.bet + d.call > d.bb {
                if let Some((lo, hi)) = d.full_raise {
                    if hi >= lo + 8 {
                        return Ok(Some(Action::from(&name, to, hi)));
                    }
                }
            }
            self.game.hand.act(seat, &name, to)?;
        }
        Ok(None)
    }
    fn payoff(&self) -> f64 {
        (self.game.hand.stacks()[self.hero] as f64 - self.start as f64) / self.bb as f64
    }
    fn settle(&self, a: Action) -> Result<f64, String> {
        let mut trial = Self {
            game: self.game.clone(),
            ..*self
        };
        a.act(&mut trial.game, trial.hero)?;
        trial.run(Goal::Settle)?;
        Ok(trial.payoff())
    }
}
fn soft_terms(x: &Context, risk: f64) -> Vec<f64> {
    // Fade continuously into the all-in term. A step change at the exact
    // last chip would create an artificial optimum one chip short of a jam.
    x.terms_with(risk, (5. * risk / x.cover - 4.).max(0.))
}
fn train(count: usize) -> Result<Value, String> {
    let equity = super::equity();
    let mut regular = Equations::default();
    let mut sticky = Equations::default();
    std::thread::scope(|scope| -> Result<(), String> {
        let jobs = std::array::from_fn::<_, 6, _>(|id| {
            let table = &equity;
            scope.spawn(move || -> Result<_, String> {
                let mut rng = StdRng::seed_from_u64(TRAIN + id as u64);
                let mut regular = Equations::default();
                let mut sticky = Equations::default();
                for step in 0..count / 6 {
                    let family = [
                        Family::Equity,
                        Family::Sticky,
                        Family::Points,
                        Family::BuiltIn,
                        Family::Mixed,
                        Family::Sticky,
                        Family::BuiltIn,
                        Family::Mixed,
                    ][step % 8];
                    let depth = [13, 31, 65, 100, 155][rng.gen_range(0..5)];
                    let (t, base, x) = loop {
                        let mut t = Deal::new([3, 6, 9][id % 3], family, &mut rng, depth, true)?;
                        if let Some(base) = t.run(Goal::FirstDecision)? {
                            let view = t.game.hand.sample_for(t.hero, &mut rng)?;
                            if let Some(x) = Context::from(&view, t.hero, table) {
                                break (t, base, x);
                            }
                        }
                    };
                    let d = t.game.hand.decision(t.hero).unwrap();
                    let (lo, hi) = d.full_raise.unwrap();
                    let price = d.bet + d.call;
                    let denom = d.call + d.pot;
                    let random = rng.gen_range(lo..=(hi - 1).min((price + 2 * denom).max(lo + 7)));
                    let standard = match (step / 8) % 3 {
                        0 => lo,
                        1 => (price + denom / 2).max(lo),
                        _ => (price + denom).max(lo),
                    };
                    let mut wagers = vec![
                        Action::AllIn,
                        Action::Raise(random),
                        Action::Raise(rng.gen_range(lo..hi)),
                    ];
                    if standard < hi {
                        wagers.push(Action::Raise(standard));
                    }
                    if matches!(base, Action::Raise(_)) && !wagers.contains(&base) {
                        wagers.push(base);
                    }
                    let weights = if family == Family::Sticky {
                        &mut sticky
                    } else {
                        &mut regular
                    };
                    let shift = t.settle(Action::Fold)?;
                    let call = t.settle(Action::Call)? - shift;
                    let features = soft_terms(&x, x.cost);
                    let scale = x.pot + x.cost;
                    weights.add(&features, call / scale, 1.);
                    for &a in &wagers {
                        let risk = a.risk(&x);
                        let total = x.pot + risk;
                        let payoff = t.settle(a)? - shift;
                        let mut terms = soft_terms(&x, risk);
                        weights.add(&terms, payoff / total, 1. / wagers.len() as f64);
                        for (a, &b) in terms.iter_mut().zip(&features) {
                            *a -= b * scale / total;
                        }
                        weights.add(&terms, (payoff - call) / total, 1. / wagers.len() as f64);
                    }
                }
                Ok((regular, sticky))
            })
        });
        for job in jobs {
            let (a, b) = job.join().unwrap()?;
            regular.merge(a);
            sticky.merge(b);
        }
        Ok(())
    })?;
    Ok(
        json!({"equity":equity.as_slice(),"regular":regular.solve(),"sticky":sticky.solve(),
        "version":2,"training_seed":TRAIN,"training_positions":count}),
    )
}
#[path = "resize.rs"]
mod resize;
#[path = "sizing.rs"]
mod sizing;
use sizing::Surface;
use std::time::Instant;

fn trial(
    n: usize,
    family: Family,
    model: &Model,
    prior: &Model,
    rng: &mut StdRng,
    profile: &str,
    scores: &mut Scores,
) -> Result<(), String> {
    let screen = profile == "screen";
    let deep = matches!(profile, "deep" | "replicate");
    let audit = matches!(profile, "deep" | "final");
    let depth = if deep {
        [80, 120, 160][rng.gen_range(0..3)]
    } else {
        [17, 42, 91][rng.gen_range(0..3)]
    };
    let mut t = Deal::new(n, family, rng, depth, false)?;
    let base = t.run(Goal::FirstDecision)?;
    let mut rng = StdRng::seed_from_u64(rng.gen());
    let default = if let Some(a) = base {
        t.settle(a)?
    } else {
        t.payoff()
    };
    let mut selected = base;
    let mut v3 = base;
    let mut paired = base;
    let mut changed_size = false;
    let mut exposure = false;
    let mut active = false;
    let mut supported = false;
    let mut base_committed = false;
    let mut selected_committed = false;
    let mut options = Vec::new();
    let mut selection_kind = "uncovered";
    let mut old_cap = false;
    let mut v3_cap = false;
    if let Some(a) = base {
        let view = t.game.hand.sample_for(t.hero, &mut rng)?;
        let d = view.decision(t.hero).unwrap();
        active = d.opponents >= 2;
        let bounds = d.full_raise.unwrap();
        let begin = Instant::now();
        if let Some(x) = Context::from(&view, t.hero, &model.equity) {
            supported = true;
            let surface = Surface::from(&x, model);
            let choice = surface.pick(
                a,
                bounds,
                if screen && a == Action::Fold { 1. } else { 0.5 },
                0.02,
            );
            scores
                .times
                .entry("selector")
                .or_default()
                .push(begin.elapsed().as_micros() as u64);
            selected = Some(choice);
            selection_kind = match choice {
                Action::Fold => "fold",
                Action::Call => "call",
                Action::Raise(_) => "raise",
                Action::AllIn => "shove",
            };
            exposure = choice.risk(&x) > a.risk(&x);
            base_committed = a.risk(&x) >= x.cover;
            selected_committed = choice.risk(&x) >= x.cover;
            let price = d.call + d.bet;
            let denom = d.pot + d.call;
            changed_size = (screen || !selected_committed)
                && matches!(choice,Action::Raise(to) if choice!=a && ![bounds.0,price+denom/2,price+denom,price+65*denom/100].contains(&to));
            if screen {
                for p in [25, 50, 75, 100] {
                    for m in [0, 2, 5] {
                        let option = surface.pick(a, bounds, p as f64 / 100., m as f64 / 100.);
                        options.push((format!("p{p}_m{m}"), option));
                    }
                }
            } else if audit {
                let report = arena_bots::search_conditioned_v3(
                    &view,
                    t.hero,
                    rng.gen(),
                    2000,
                    32,
                    false,
                    None,
                )?;
                assert_eq!(report["samples"], 32);
                assert_eq!(report["range_model"], "conditioned_v3");
                let menu = report["actions"].as_array().unwrap();
                let orig = report["selected"].as_u64().unwrap() as usize;
                let old = super::choose(&x, &prior.evaluate(&x, menu), orig);
                let action = |i: usize| {
                    Some(Action::from(
                        menu[i]["action"].as_str().unwrap(),
                        menu[i]["to"].as_u64().unwrap(),
                        bounds.1,
                    ))
                };
                v3 = action(orig);
                paired = action(old);
                old_cap = paired.unwrap().risk(&x) >= x.cover;
                v3_cap = v3.unwrap().risk(&x) >= x.cover;
            }
        }
    }
    let mut cache = vec![(base, default)];
    let mut value = |a: Option<Action>| -> Result<f64, String> {
        if let Some((_, val)) = cache.iter().find(|(known, _)| *known == a) {
            return Ok(*val);
        }
        let val = t.settle(a.unwrap())?;
        cache.push((a, val));
        Ok(val)
    };
    let result = value(selected)?;
    let search = value(v3)?;
    let comparison = value(paired)?;
    let record = |s: &mut Scores| {
        s.count += 1;
        s.add("eligible", u8::from(supported) as f64);
        s.add("changed", u8::from(selected != base) as f64);
        s.add("nonstandard_size", u8::from(changed_size) as f64);
        s.add("more_exposure", u8::from(exposure) as f64);
        s.add("hybrid_at_cap", u8::from(base_committed) as f64);
        s.add("policy_at_cap", u8::from(selected_committed) as f64);
        s.add("policy", result);
        s.add("hybrid", default);
        s.add("policy_vs_hybrid", result - default);
        if audit {
            s.add("v3", search);
            s.add("paired_at_cap", u8::from(old_cap) as f64);
            s.add("v3_at_cap", u8::from(v3_cap) as f64);
            s.add("paired", comparison);
            s.add("policy_vs_v3", result - search);
            s.add("paired_vs_v3", comparison - search);
            s.add("policy_vs_paired", result - comparison);
        }
        for (key, act) in [
            ("hybrid", base),
            ("policy", selected),
            ("v3", v3),
            ("paired", paired),
        ] {
            if !audit && (key == "v3" || key == "paired") {
                continue;
            }
            s.add(
                format!("{key}_jam"),
                u8::from(act == Some(Action::AllIn)) as f64,
            );
            s.add(
                format!("{key}_fold"),
                u8::from(act == Some(Action::Fold)) as f64,
            );
        }
    };
    record(scores);
    for key in [
        format!("depth_{depth}"),
        format!("seats_{n}"),
        format!("bb_{}", t.bb),
    ] {
        record(scores.segments.entry(key).or_default());
    }
    if supported {
        record(scores.segments.entry("eligible".into()).or_default());
        if matches!(profile, "general" | "replicate") {
            record(
                scores
                    .segments
                    .entry(format!("selected_{selection_kind}"))
                    .or_default(),
            );
            if selected != base {
                record(
                    scores
                        .segments
                        .entry(format!("changed_to_{selection_kind}"))
                        .or_default(),
                );
            }
            if active {
                record(
                    scores
                        .segments
                        .entry(format!("active_{selection_kind}"))
                        .or_default(),
                );
            }
        }
        record(
            scores
                .segments
                .entry(if active {
                    "multiway".into()
                } else {
                    "heads_up".into()
                })
                .or_default(),
        );
        if changed_size {
            record(
                scores
                    .segments
                    .entry("nonstandard_size".into())
                    .or_default(),
            );
        }
    }
    if screen {
        for (key, a) in options {
            let s = scores.segments.entry(key).or_default();
            s.count += 1;
            s.add("policy_vs_hybrid", value(Some(a))? - default);
            s.add("jam", u8::from(a == Action::AllIn) as f64);
            s.add("fold", u8::from(a == Action::Fold) as f64);
        }
    }
    Ok(())
}
pub(super) fn run(
    suite: &str,
    count: usize,
    mut args: impl Iterator<Item = String>,
) -> Result<Value, String> {
    if let Some(task) = suite.strip_prefix("resize-") {
        return resize::run(task, count, args);
    }
    if suite == "train" {
        return train(count);
    }
    let model = Model::load(&args.next().ok_or("expected response weights")?, 2)?;
    let prior = Model::load(&args.next().ok_or("expected v1 weights")?, 1)?;
    let (profile, opponents) = suite.split_once('-').ok_or("expected profile and family")?;
    let (family, seed) = match opponents {
        "builtin" => (Family::BuiltIn, 0x31743b5128u64),
        "multi" => (Family::Multiway, 0x42452abff0),
        "live" => (Family::LiveEquity, 0x24a17531c5),
        "sticky" => (Family::Sticky, 0x8315322f23),
        "elastic" => (Family::Elastic, 0x55bc1489fe),
        _ => return Err("Unknown family".into()),
    };
    let seed = seed
        ^ match profile {
            "replicate" => 0x24b26470,
            "general" => 0x4339877f,
            "screen" => 0x341ac,
            "deep" => 0xc9531,
            "final" => 0x44bbd,
            _ => return Err("Unknown profile".into()),
        };
    let mut pooled = Scores::default();
    std::thread::scope(|scope| -> Result<(), String> {
        let jobs = std::array::from_fn::<_, 6, _>(|id| {
            let model = &model;
            let prior = &prior;
            scope.spawn(move || -> Result<Scores, String> {
                let n = if matches!(profile, "deep" | "replicate") {
                    [7, 8, 9]
                } else {
                    [3, 5, 9]
                }[id % 3];
                let mut scores = Scores::default();
                let mut rng = StdRng::seed_from_u64(seed ^ id as u64);
                for _ in 0..count / 6 {
                    trial(n, family, model, prior, &mut rng, profile, &mut scores)?;
                }
                Ok(scores)
            })
        });
        for job in jobs {
            pooled.merge(job.join().unwrap()?);
        }
        Ok(())
    })?;
    Ok(
        json!({"family":format!("{family:?}"),"seed":seed,"profile":profile,
        "rule":if profile=="screen" {"screen"} else {"hybrid_50_2"},
        "units":"BB per dealt hand","pooled":pooled.report()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_context_ignores_hidden_deal_and_opponent_streams() {
        let mut rng = StdRng::seed_from_u64(405192);
        let equity = [[0.53, 0.32, 0.43, 0.39]; 169];
        let mut seen = 0;
        for _ in 0..96 {
            let mut d = Deal::new(8, Family::BuiltIn, &mut rng, 80, false).unwrap();
            let Some(base) = d.run(Goal::FirstDecision).unwrap() else {
                continue;
            };
            let one = d.game.hand.sample_for(d.hero, &mut rng).unwrap();
            let two = d.game.hand.sample_for(d.hero, &mut rng).unwrap();
            let a = Context::from(&one, d.hero, &equity);
            let b = Context::from(&two, d.hero, &equity);
            assert_eq!(a, b);
            assert_eq!(a, Context::from(&d.game.hand, d.hero, &equity));
            assert_eq!(d.settle(base).unwrap(), d.settle(base).unwrap());
            seen += 1;
        }
        assert!(seen > 10);
    }
}
