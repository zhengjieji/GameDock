//! Offline first-action training. For each sampled hidden deal, compare every
//! wager to calling with the same future board and per-seat random streams.
//! No test-time simulation enters these regression features.
use super::super::Game;
use super::{Equations, Family, Scores, Trial};
use arena_core::{hand_rank, Hand, Stakes};
use rand::{rngs::StdRng, seq::SliceRandom, Rng, SeedableRng};
use serde_json::{json, Value};
use std::time::Instant;

#[path = "response.rs"]
mod response;

const TRAIN: u64 = 18_330_481_231;

type Equity = [[f64; 4]; 169];

// Share of a random showdown against one random opponent, three random
// opponents, one opponent in the top fifth, and one in the top twentieth.
// Strength buckets are estimated once, with no dependency on test cards.
fn equity() -> Equity {
    let fair = super::strengths();
    let mut classes = (0..169).collect::<Vec<_>>();
    let mut buckets = [0; 169];
    classes.sort_by(|&a, &b| fair[b][0].total_cmp(&fair[a][0]));
    let mut seen = 0;
    for i in classes {
        let n = match (i / 13).cmp(&(i % 13)) {
            std::cmp::Ordering::Less => 4,
            std::cmp::Ordering::Greater => 12,
            _ => 6,
        };
        buckets[i] = usize::from(seen < 265) + usize::from(seen < 66);
        seen += n;
    }
    let mut rng = StdRng::seed_from_u64(16_835_592);
    std::array::from_fn(|i| {
        let a = (i / 13) as u8;
        let b = (i % 13) as u8;
        let hole = [4 * a, 4 * b + u8::from(a >= b)];
        let mut pool = (0..52).filter(|x| !hole.contains(x)).collect::<Vec<_>>();
        let mut sum = [0.; 2];
        let mut count = [0.; 2];
        for _ in 0..131072 {
            let (draw, _) = pool.partial_shuffle(&mut rng, 7);
            let bucket = buckets[class([draw[5], draw[6]])];
            if bucket == 0 {
                continue;
            }
            let villain = hand_rank(draw).unwrap();
            let mut hand = [0; 7];
            hand[..5].copy_from_slice(&draw[..5]);
            hand[5..].copy_from_slice(&hole);
            let rank = hand_rank(&hand).unwrap();
            let share = if rank > villain {
                1.
            } else if rank == villain {
                0.5
            } else {
                0.
            };
            for k in 0..bucket {
                sum[k] += share;
                count[k] += 1.;
            }
        }
        [fair[i][0], fair[i][1], sum[0] / count[0], sum[1] / count[1]]
    })
}

fn class([a, b]: [u8; 2]) -> usize {
    let [x, y] = [a, b].map(|c| (c / 4) as usize);
    if a % 4 == b % 4 {
        13 * x.min(y) + x.max(y)
    } else {
        13 * x.max(y) + x.min(y)
    }
}

#[derive(PartialEq, Debug)]
struct Context {
    pot: f64,
    cost: f64,
    cover: f64,
    bet: u64,
    bb: f64,
    holding: [f64; 9],
    public: [f64; 12],
}
impl Context {
    fn from(visible: &Hand, seat: usize, table: &Equity) -> Option<Self> {
        let d = visible.decision(seat)?;
        let line = visible.observations()?;
        let last = line.last()?;
        if !d.board.is_empty() || d.call == 0 || d.bet + d.call <= d.bb {
            return None;
        }
        let bb = d.bb as f64;
        let cost = d.call as f64 / bb;
        let pot = d.pot as f64 / bb;
        let price = (d.call + d.bet) as f64 / bb;
        let total = pot + cost;
        let cover = last
            .seats
            .iter()
            .enumerate()
            .filter(|(i, s)| *i != seat && !s.folded && !(*i == last.seat && last.action == "fold"))
            .map(|(_, s)| s.bet + s.stack)
            .max()?
            .saturating_sub(d.bet)
            .min(d.stack) as f64
            / bb;
        if cover <= cost {
            return None;
        }
        let raised = line.iter().rfind(|o| o.action == "raise_to")?;
        let opener = raised.seats[raised.seat];
        let ratio =
            (raised.to - (opener.bet + raised.call)) as f64 / (raised.pot + raised.call) as f64;
        let prior = line.iter().filter(|o| o.action == "raise_to").count();
        let active = d.opponents as f64;
        let [x, y] = d.hole;
        let [heads, many, broad, narrow] = table[class(d.hole)];
        let holding = [
            1.,
            (heads - 0.5) * 5.,
            (many - 0.25) * 6.,
            (broad - 0.35) * 6.,
            (narrow - 0.28) * 6.,
            (narrow - 0.4).max(0.) * 7.,
            (broad - 0.42).max(0.) * 8.,
            u8::from(x / 4 == y / 4) as f64,
            u8::from(x % 4 == y % 4) as f64,
        ];
        let public = [
            price.ln() - 1.,
            (cost / total - 0.25) * 4.,
            (active - 3.) * 0.3,
            u8::from(d.opponents == 1) as f64,
            (cover / total).ln() - 1.5,
            (total / price) - 2.,
            u8::from(d.on_button) as f64,
            (ratio - 0.7) * 2.,
            u8::from(prior > 1) as f64,
            (raised.seats.iter().filter(|s| !s.folded).count() as f64 - 5.) * 0.25,
            (opener.stack + opener.bet)
                .saturating_sub(d.bet)
                .min(d.stack) as f64
                / bb
                / cover
                - 1.,
            d.bet as f64 / (d.pot + d.call) as f64,
        ]
        .map(|x| x.clamp(-2., 2.));
        Some(Self {
            pot,
            cost,
            cover,
            bet: d.bet,
            bb,
            holding,
            public,
        })
    }
    // A continuous size surface for all non-passive actions. Covered overbets
    // use the same effective exposure regardless of how many uncalled chips
    // a player would receive back.
    fn terms(&self, risk: f64) -> Vec<f64> {
        self.terms_with(risk, u8::from(risk >= self.cover) as f64)
    }
    fn terms_with(&self, risk: f64, jam: f64) -> Vec<f64> {
        let total = self.pot + risk;
        let leverage = (risk - self.cost) / total;
        let portion = risk / self.cover;
        let mut terms = Vec::with_capacity(224);
        for b in self.holding {
            for w in [
                1.,
                leverage,
                portion,
                jam,
                leverage * leverage,
                leverage * portion,
            ] {
                terms.push(b * w);
            }
            for p in self.public {
                terms.push(b * p);
            }
        }
        for w in [leverage, portion, jam] {
            for p in self.public {
                terms.push(w * p);
            }
        }
        for p in self.public {
            terms.push(p * p);
        }
        terms
    }
}

fn train(count: usize) -> Result<Value, String> {
    let equity = equity();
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
                    let t = Trial::deal(family, [3, 6, 9][id % 3], false, &mut rng)?;
                    let Some(x) = Context::from(&t.visible, t.seat, table) else {
                        continue;
                    };
                    let d = t.visible.decision(t.seat).unwrap();
                    let (lo, hi) = d.full_raise.unwrap();
                    let settle = |a, b| t.game.clone().settle(t.seat, a, b);
                    let call = settle("call", 0)?;
                    let mut wagers = vec![t.to, hi];
                    let price = d.bet + d.call;
                    let denom = d.call + d.pot;
                    let standard = match (step / 8) % 3 {
                        0 => lo,
                        1 => (price + denom / 2).max(lo),
                        _ => (price + denom).max(lo),
                    };
                    if standard < hi && standard != t.to {
                        wagers.push(standard);
                    }
                    let weights = if family == Family::Sticky {
                        &mut sticky
                    } else {
                        &mut regular
                    };
                    let features = x.terms(x.cost);
                    let scale = x.pot + x.cost;
                    weights.add(&features, call / scale, 1.);
                    for &to in &wagers {
                        let risk = ((to - d.bet) as f64 / x.bb).min(x.cover);
                        let total = x.pot + risk;
                        let payoff = if to == hi {
                            settle("all_in", 0)?
                        } else {
                            settle("raise_to", to)?
                        };
                        let mut terms = x.terms(risk);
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
        "version":1,"training_seed":TRAIN,"training_positions":count}),
    )
}

struct Model {
    equity: Equity,
    regular: Vec<f64>,
    sticky: Vec<f64>,
}
impl Model {
    fn load(path: &str, version: u64) -> Result<Self, String> {
        let data: Value = serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        let equity: Vec<[f64; 4]> =
            serde_json::from_value(data["equity"].clone()).map_err(|e| e.to_string())?;
        let regular: Vec<f64> =
            serde_json::from_value(data["regular"].clone()).map_err(|e| e.to_string())?;
        let sticky: Vec<f64> =
            serde_json::from_value(data["sticky"].clone()).map_err(|e| e.to_string())?;
        if regular.len() != 210
            || sticky.len() != 210
            || data["version"] != version
            || equity.iter().flatten().any(|v| !(0.0..=1.).contains(v))
        {
            return Err("invalid weights".into());
        }
        Ok(Self {
            equity: equity.try_into().map_err(|_| "expected 169 classes")?,
            regular,
            sticky,
        })
    }
    fn evaluate(&self, x: &Context, options: &[Value]) -> Vec<[f64; 3]> {
        options
            .iter()
            .map(|a| {
                let risk = match a["action"].as_str().unwrap() {
                    "fold" => return [0.; 3],
                    "call" => x.cost,
                    "raise_to" => ((a["to"].as_u64().unwrap() - x.bet) as f64 / x.bb).min(x.cover),
                    "all_in" => x.cover,
                    _ => unreachable!(),
                };
                let terms = x.terms(risk);
                let mean = |w: &Vec<f64>| {
                    terms.iter().zip(w).map(|(a, b)| a * b).sum::<f64>() * (x.pot + risk)
                };
                [mean(&self.regular), mean(&self.sticky), risk]
            })
            .collect()
    }
}
fn relative(x: &Context, estimates: &[[f64; 3]], base: usize, mix: f64, margin: f64) -> usize {
    let [a0, b0, r0] = estimates[base];
    let mut id = base;
    let mut high = 0.;
    for (i, [a, b, risk]) in estimates.iter().copied().enumerate() {
        let regular = a - a0;
        let stress = b - b0;
        let gain = regular + (stress - regular).min(0.) * mix;
        let score = gain - margin * (x.pot + risk.max(r0));
        if score > high {
            id = i;
            high = score;
        }
    }
    id
}

fn choose(x: &Context, estimates: &[[f64; 3]], base: usize) -> usize {
    // Take extra care about reversing an intended fold into an effective
    // shove. Compare gains within each population, not two policies each
    // valued against a different population.
    let fraction = if base == 0 { 1. } else { 0.5 };
    relative(x, estimates, base, fraction, 0.02)
}

struct Outcome<'a> {
    menu: &'a [Value],
    payoffs: &'a [f64],
    base: usize,
    candidate: usize,
    custom: Option<usize>,
}
impl Outcome<'_> {
    fn record(&self, scores: &mut Scores) {
        let a = self.base;
        let b = self.candidate;
        scores.count += 1;
        scores.add("change", u8::from(a != b) as f64);
        scores.add("policy_vs_v3", self.payoffs[b] - self.payoffs[a]);
        for (key, id) in [("v3", a), ("policy", b)] {
            scores.add(format!("{key}_ev"), self.payoffs[id]);
            for (label, action) in [
                ("jam", "all_in"),
                ("raise", "raise_to"),
                ("call", "call"),
                ("fold", "fold"),
            ] {
                scores.add(
                    format!("{key}_{label}"),
                    u8::from(self.menu[id]["action"] == action) as f64,
                );
            }
            if let Some(j) = self.custom {
                scores.add(format!("{key}_custom"), u8::from(id == j) as f64);
            }
        }
    }
}
fn compare(
    t: Trial,
    scores: &mut Scores,
    model: &Model,
    samples: usize,
    screen: bool,
    custom: bool,
) -> Result<(), String> {
    let begin = Instant::now();
    let v3 = if custom {
        t.report(samples)?
    } else {
        arena_bots::search_conditioned_v3(&t.visible, t.seat, t.seed, 2000, samples, false, None)?
    };
    assert_eq!(v3["range_model"], "conditioned_v3");
    assert_eq!(v3["samples"], samples);
    assert_eq!(v3["fallback"], false);
    let menu = v3["actions"].as_array().unwrap();
    let base = v3["selected"].as_u64().unwrap() as usize;
    let start = Instant::now();
    let Some(x) = Context::from(&t.visible, t.seat, &model.equity) else {
        return Err("unsupported".into());
    };
    let estimates = model.evaluate(&x, menu);
    let selected = choose(&x, &estimates, base);
    scores
        .times
        .entry("v3")
        .or_default()
        .push(start.duration_since(begin).as_micros() as u64);
    scores
        .times
        .entry("selector")
        .or_default()
        .push(start.elapsed().as_micros() as u64);
    let payoffs = menu
        .iter()
        .map(|a| t.settle(a))
        .collect::<Result<Vec<_>, _>>()?;
    let jam = menu.len() - 1 - usize::from(custom);
    assert_eq!(menu[jam]["action"], "all_in");
    let d = t.visible.decision(t.seat).unwrap();
    let outcome = Outcome {
        menu,
        payoffs: &payoffs,
        base,
        candidate: selected,
        custom: custom.then_some(jam + 1),
    };
    outcome.record(scores);
    let depth = match d.stack / d.bb {
        0..=24 => "short",
        25..=52 => "middle",
        _ => "deep",
    };
    let active = if d.opponents >= 2 {
        "multiway"
    } else {
        "heads_up"
    };
    let original = menu[base]["action"].as_str().unwrap();
    let max = if estimates[selected][2] >= x.cover {
        "effective_shove"
    } else {
        "not_shove"
    };
    let pressure = if x.cost / (x.pot + x.cost) > 0.34 {
        "high_price"
    } else {
        "low_price"
    };
    let size = t.visible.stacks().len();
    for segment in [
        depth.to_owned(),
        active.to_owned(),
        format!("from_{original}"),
        max.to_owned(),
        pressure.to_owned(),
        format!("bb_{}", d.bb),
        format!("seats_{size}"),
    ] {
        outcome.record(scores.segments.entry(segment).or_default());
    }
    if base != selected {
        outcome.record(scores.segments.entry("changed".into()).or_default());
    }
    if custom {
        let price = t.to;
        let j = jam + 1;
        let nearest = (2..jam)
            .min_by_key(|&i| menu[i]["to"].as_u64().unwrap().abs_diff(price))
            .unwrap();
        let predicted = |i: usize| (estimates[i][0] + estimates[i][1]) * 0.5;
        let actual = |i: usize| payoffs[i];
        let v3_ev = |i: usize| menu[i]["ev"].as_f64().unwrap() / x.bb;
        for (name, i) in [("custom", 0), ("nearest_gap", nearest), ("call_gap", 1)] {
            let realized = actual(j) - actual(i);
            let m1 = (v3_ev(j) - v3_ev(i) - realized).powi(2);
            let m2 = (predicted(j) - predicted(i) - realized).powi(2);
            scores.add(format!("{name}_mse_v3"), m1);
            scores.add(format!("{name}_mse_blend"), m2);
            scores.add(format!("{name}_mse_blend_vs_v3"), m2 - m1);
        }
        if base == j || selected == j {
            outcome.record(scores.segments.entry("custom_in_pair".into()).or_default());
        }
    }
    if screen {
        for p in [0, 10, 20, 30, 40, 50, 75, 100] {
            for m in [0, 1, 2, 5, 10] {
                let candidate = relative(&x, &estimates, base, p as f64 / 100., m as f64 / 100.);
                let label = format!("p{p}_m{m}");
                scores.add(format!("{label}_vs_v3"), payoffs[candidate] - payoffs[base]);
                scores.add(format!("{label}_jam"), u8::from(candidate == jam) as f64);
                scores.add(format!("{label}_fold"), u8::from(candidate == 0) as f64);
            }
        }
    }
    Ok(())
}

// Pair entire deals from the first blind, including the many hands on which
// nobody raises before the test seat. One randomly placed policy per table.
// The two arms share the same unmodified hybrid policy outside the trained
// preflop response. The hero seed never enters an opponent's stream.
fn play(
    mut game: Game,
    hero: usize,
    model: &Model,
    policy: u8,
    seed: u64,
    bb: u64,
) -> Result<(f64, usize, usize), String> {
    let mut visits = 0;
    let mut changes = 0;
    while let Some(seat) = game.hand.actor() {
        if seat != hero {
            game.advance(seat)?;
            continue;
        }
        let d = game.hand.decision(seat).unwrap();
        let spot = d.board.is_empty()
            && d.call > 0
            && d.bet + d.call > d.bb
            && d.full_raise.is_some_and(|(lo, hi)| hi >= lo + 8);
        if policy != 0 && spot {
            let view = game.hand.sample_for(
                seat,
                &mut StdRng::seed_from_u64(seed ^ (visits as u64 + 101)),
            )?;
            let report = arena_bots::search_conditioned_v3(
                &view,
                seat,
                seed ^ visits as u64,
                2000,
                32,
                false,
                None,
            )?;
            assert_eq!(report["samples"], 32);
            assert_eq!(report["range_model"], "conditioned_v3");
            let menu = report["actions"].as_array().unwrap();
            let base = report["selected"].as_u64().unwrap() as usize;
            let selected = if policy == 2 {
                if let Some(ctx) = Context::from(&view, seat, &model.equity) {
                    choose(&ctx, &model.evaluate(&ctx, menu), base)
                } else {
                    base
                }
            } else {
                base
            };
            let action = &menu[selected];
            game.hand.act(
                seat,
                action["action"].as_str().unwrap(),
                action["to"].as_u64().unwrap(),
            )?;
            visits += 1;
            changes += usize::from(base != selected);
        } else {
            let (name, to) = arena_bots::choose_with_rng(
                &game.hand.policy_view(seat),
                "hybrid",
                bb,
                &mut game.players[hero].0,
            );
            game.hand.act(seat, &name, to)?;
        }
    }
    Ok((game.hand.stacks()[hero] as f64 / bb as f64, visits, changes))
}
fn rounds(count: usize, family: Family, seed: u64, model: &Model) -> Result<Value, String> {
    let mut scores = Scores::default();
    std::thread::scope(|scope| -> Result<(), String> {
        let jobs = std::array::from_fn::<_, 6, _>(|id| {
            scope.spawn(move || -> Result<Scores, String> {
                let mut scores = Scores::default();
                let n = [3, 5, 9][id % 3];
                let mut rng = StdRng::seed_from_u64(seed ^ id as u64);
                for _ in 0..count / 6 {
                    let button = rng.gen_range(0..n);
                    let hero = rng.gen_range(0..n);
                    let (sb, bb, ante) = [(3, 7, 1), (2, 4, 0), (10, 25, 2)][rng.gen_range(0..3)];
                    let depth = [16, 44, 88][rng.gen_range(0..3)];
                    let stacks = (0..n)
                        .map(|_| bb * rng.gen_range(depth * 3 / 4..=depth * 5 / 4))
                        .collect::<Vec<_>>();
                    let start = stacks[hero] as f64 / bb as f64;
                    let stakes = Stakes {
                        sb,
                        bb,
                        ante,
                        rake_bps: 375,
                        rake_cap: 2 * bb,
                    };
                    let hand = Hand::with_stakes_rng(stacks, button, stakes, &mut rng)?;
                    let players = (0..n)
                        .map(|_| {
                            (
                                StdRng::seed_from_u64(rng.gen()),
                                rng.gen_range(-1.0..1.0),
                                rng.gen_range(0..4),
                            )
                        })
                        .collect();
                    let game = Game {
                        hand,
                        family,
                        players,
                    };
                    let stream = rng.gen();
                    let (hybrid, _, _) = play(game.clone(), hero, model, 0, stream, bb)?;
                    let (reference, eligible, _) = play(game.clone(), hero, model, 1, stream, bb)?;
                    let (paired, _, switches) = play(game, hero, model, 2, stream, bb)?;
                    if switches == 0 {
                        assert_eq!(paired, reference);
                    }
                    if eligible == 0 {
                        assert_eq!(hybrid, reference);
                    }
                    let log = |s: &mut Scores| {
                        s.count += 1;
                        s.add("eligible", u8::from(eligible > 0) as f64);
                        s.add("changed", u8::from(switches > 0) as f64);
                        s.add("hybrid", hybrid - start);
                        s.add("policy", paired - start);
                        s.add("v3", reference - start);
                        s.add("policy_vs_v3", paired - reference);
                        s.add("policy_vs_hybrid", paired - hybrid);
                        s.add("v3_vs_hybrid", reference - hybrid);
                    };
                    log(&mut scores);
                    for k in [
                        format!("seats_{n}"),
                        format!("depth_{depth}"),
                        format!("bb_{bb}"),
                    ] {
                        log(scores.segments.entry(k).or_default());
                    }
                    if eligible > 0 {
                        log(scores.segments.entry("eligible".into()).or_default());
                    }
                }
                Ok(scores)
            })
        });
        for job in jobs {
            scores.merge(job.join().unwrap()?);
        }
        Ok(())
    })?;
    Ok(
        json!({"family":format!("{family:?}"),"seed":seed,"samples":32,
        "policy":"paired_50_2_fold100","units":"BB per dealt hand","pooled":scores.report()}),
    )
}

pub(super) fn run(
    suite: &str,
    count: usize,
    mut args: impl Iterator<Item = String>,
) -> Result<Value, String> {
    if let Some(family) = suite.strip_prefix("response-") {
        return response::run(family, count, args);
    }
    if suite == "train" {
        return train(count);
    }
    let model = Model::load(&args.next().ok_or("expected model file")?, 1)?;
    let (mut seed, family) = match suite
        .trim_start_matches("plain-")
        .trim_start_matches("hands-")
    {
        "screen-builtin" => (4819201531u64, Family::BuiltIn),
        "screen-multi" => (4819201724, Family::Multiway),
        "screen-live" => (4918623762, Family::LiveEquity),
        "screen-sticky" => (4899274623, Family::Sticky),
        "builtin" => (17902213838, Family::BuiltIn),
        "multi" => (18073549113, Family::Multiway),
        "live" => (17204092342, Family::LiveEquity),
        "sticky" => (16283053893, Family::Sticky),
        "elastic" => (19486357133, Family::Elastic),
        _ => return Err("unknown policy suite".into()),
    };
    if suite.starts_with("hands-") {
        return rounds(count, family, seed ^ 0xbed4_0d4b_32c0, &model);
    }
    let screen = suite.starts_with("screen");
    let custom = !suite.starts_with("plain-");
    if !custom {
        seed ^= 0x9124_487a_9bc3;
    }
    let mut scores = Scores::default();
    std::thread::scope(|scope| -> Result<(), String> {
        let jobs = std::array::from_fn::<_, 6, _>(|id| {
            let model = &model;
            scope.spawn(move || -> Result<Scores, String> {
                let n = [4, 7, 8][id % 3];
                let mut scores = Scores::default();
                let mut rng = StdRng::seed_from_u64(seed ^ ((2 * n + id / 3) as u64));
                for _ in 0..count / 6 {
                    let t = Trial::deal(family, n, true, &mut rng)?;
                    compare(t, &mut scores, model, 32, screen, custom)?;
                }
                Ok(scores)
            })
        });
        for job in jobs {
            scores.merge(job.join().unwrap()?);
        }
        Ok(())
    })?;
    Ok(
        json!({"family":format!("{family:?}"),"seed":seed,"samples":32,"custom":custom,
        "policy":"paired_50_2_fold100","pooled":scores.report()}),
    )
}
