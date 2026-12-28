//! Controlled sizing experiment. Freeze the choice to make a non-all-in raise.
//! Learn from paired differences between two raises, never between a call and
//! a raise. The original bet, projected public state and own cards are known;
//! only the evaluator and trainer can see the full deal or the opponents.
use super::super::Equity;
use super::{sizing::Cubic, Action, Context, Deal, Equations, Family, Goal, Model, Scores};
use arena_core::Hand;
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};
use std::time::Instant;

#[path = "robust.rs"]
mod robust;

const TRAIN: u64 = 0x4555_c013_4610_0000;
const FEATURES: usize = 9 + 12 + 6;
const DIM: usize = 3 * FEATURES;

#[derive(Debug, PartialEq)]
struct Position {
    base: u64,
    lo: u64,
    hi: u64,
    price: u64,
    unit: u64,
    bb: u64,
    multi: bool,
    features: [f64; FEATURES],
}

impl Position {
    fn from(view: &Hand, hero: usize, action: Action, table: &Equity) -> Option<Self> {
        let Action::Raise(base) = action else {
            return None;
        };
        let x = Context::from(view, hero, table)?;
        let d = view.decision(hero)?;
        let (lo, high) = d.full_raise?;
        // Only genuinely different, noncommitting risks in both arms.
        let cover = x.bet + (x.bb * x.cover).round() as u64;
        let hi = high.min(cover).checked_sub(1)?;
        if lo >= hi || !(lo..=hi).contains(&base) {
            return None;
        }
        let price = d.bet + d.call;
        let unit = d.pot + d.call;
        let mut features = [0.; FEATURES];
        features[..9].copy_from_slice(&x.holding);
        features[9..21].copy_from_slice(&x.public);
        let mut k = 21;
        for hand in [x.holding[3], x.holding[5]] {
            for field in [x.public[0], x.public[2], x.public[4]] {
                features[k] = hand * field;
                k += 1;
            }
        }
        Some(Self {
            base,
            lo,
            hi,
            price,
            unit,
            bb: d.bb,
            multi: d.opponents > 1,
            features,
        })
    }

    fn z(&self, to: u64) -> f64 {
        1. + (to - self.price) as f64 / self.unit as f64
    }
    fn menu(&self) -> [u64; 5] {
        [
            self.lo,
            self.hi,
            self.price + self.unit / 2,
            self.price + 65 * self.unit / 100,
            self.price + self.unit,
        ]
        .map(|to| to.clamp(self.lo, self.hi))
    }
    fn standard(&self, to: u64) -> bool {
        self.menu().contains(&to)
    }
    fn terms(&self, to: u64) -> Vec<f64> {
        let z = self.z(to);
        let r = self.z(self.base);
        let diff = [1. / z - 1. / r, z - r, (z * z - r * r) / self.z(self.hi)];
        self.features
            .iter()
            .flat_map(|a| diff.map(|b| a * b))
            .collect()
    }
    fn curve(&self, weights: &[f64]) -> Cubic {
        let mut coefficients = [0.; 3];
        for (row, feature) in weights.chunks_exact(3).zip(self.features) {
            for (c, v) in coefficients.iter_mut().zip(row) {
                *c += feature * v;
            }
        }
        let [d, b, a] = coefficients;
        let z = self.z(self.base);
        let a = a / self.z(self.hi);
        Cubic([d, -(d / z + b * z + a * z * z), b, a])
    }
}

fn position(t: &mut Deal, rng: &mut StdRng, chart: &Equity) -> Result<Option<Position>, String> {
    if let Some(a @ Action::Raise(_)) = t.run(Goal::FirstDecisionOrFlop)? {
        let view = t.game.hand.sample_for(t.hero, rng)?;
        Ok(Position::from(&view, t.hero, a, chart))
    } else {
        Ok(None)
    }
}

fn train(count: usize, table: &Equity) -> Result<Value, String> {
    let mut pooled = Vec::new();
    std::thread::scope(|scope| -> Result<(), String> {
        let jobs = [false, true].map(|stress| {
            scope.spawn(move || -> Result<_, String> {
                let mut rng = StdRng::seed_from_u64(TRAIN + u64::from(stress));
                let mut eq = Equations::default();
                let mut draws = 0;
                let mut kept = 0;
                while kept < count / 2 {
                    draws += 1;
                    if draws > count * 300 {
                        return Err("insufficient natural raises".into());
                    }
                    let family = if stress {
                        Family::Sticky
                    } else {
                        [
                            Family::Points,
                            Family::Equity,
                            Family::BuiltIn,
                            Family::Mixed,
                        ][rng.gen_range(0..4)]
                    };
                    let n = [3, 6, 9][rng.gen_range(0..3)];
                    let depth = [15, 35, 60, 100, 150][rng.gen_range(0..5)];
                    let mut t = Deal::new(n, family, &mut rng, depth, true)?;
                    let Some(p) = position(&mut t, &mut rng, table)? else {
                        continue;
                    };
                    let default = t.settle(Action::Raise(p.base))?;
                    let mut wagers = vec![
                        p.lo,
                        rng.gen_range(p.lo..=p.hi.min(p.lo + p.unit)),
                        rng.gen_range(p.lo..=p.hi),
                        rng.gen_range(p.lo..=p.hi.min(p.lo + 3 * p.unit)),
                    ];
                    wagers.sort_unstable();
                    wagers.dedup();
                    wagers.retain(|&to| to != p.base);
                    if wagers.is_empty() {
                        continue;
                    }
                    kept += 1;
                    for &to in &wagers {
                        let payoff = t.settle(Action::Raise(to))?;
                        let target = (payoff - default) * p.bb as f64 / p.unit as f64;
                        let variance = p.z(p.base).max(p.z(to)).powi(2);
                        eq.add(&p.terms(to), target, 1. / (variance * wagers.len() as f64));
                    }
                }
                Ok(json!({"dealt":draws,"raises":kept,"stress":stress,"weights":eq.solve()}))
            })
        });
        for job in jobs {
            pooled.push(job.join().unwrap()?);
        }
        Ok(())
    })?;
    Ok(json!({"version":3,"training_seed":TRAIN,"models":pooled,"training_raises":count}))
}

// For z=(pot+risk)/(pot+call), the estimated paired gain in pots has
// the form d/z+c+b*z+a*z^2. A soft quadratic cost for leaving the
// reference amount preserves the same form. The worst of the ordinary
// and stress-mixture estimates peaks at an endpoint, stationary point or
// crossing. Neighbors of every such point suffice for integer chip amounts.
#[derive(Clone, Copy)]
struct Rule {
    stress: f64,
    cost: f64,
    minimum: f64,
}
struct Envelope {
    regular: Cubic,
    blend: Cubic,
}
impl Envelope {
    fn new(p: &Position, models: &[Vec<f64>; 2], rule: Rule) -> Self {
        let [a, b] = models.each_ref().map(|w| p.curve(w));
        let r = p.z(p.base);
        let penalize = |mut f: Cubic| {
            f.0[1] -= rule.cost * r * r;
            f.0[2] += 2. * rule.cost * r;
            f.0[3] -= rule.cost;
            f
        };
        let blend = Cubic(std::array::from_fn(|i| {
            a.0[i] + rule.stress * (b.0[i] - a.0[i])
        }));
        Self {
            regular: penalize(a),
            blend: penalize(blend),
        }
    }
    fn gain(&self, z: f64) -> f64 {
        self.regular.evaluate(z).min(self.blend.evaluate(z)) / z
    }
    fn pick(&self, p: &Position, minimum: f64, menu: bool) -> u64 {
        let mut best = p.base;
        let mut high = minimum;
        let mut check = |to: u64| {
            let to = to.clamp(p.lo, p.hi);
            let v = self.gain(p.z(to));
            if v > high + 1e-12 {
                best = to;
                high = v;
            }
        };
        if menu {
            for amount in p.menu() {
                check(amount);
            }
        } else {
            check(p.lo);
            check(p.hi);
            let mut points = Vec::with_capacity(24);
            for f in [
                self.regular.turn(),
                self.blend.turn(),
                self.regular.diff(self.blend),
            ] {
                f.candidates(p.z(p.lo), p.z(p.hi), &mut points);
            }
            for z in points {
                let value = p.price + ((z - 1.) * p.unit as f64).floor() as u64;
                check(value);
                check(value + 1);
            }
        }
        best
    }
}
fn models(path: &str) -> Result<[Vec<f64>; 2], String> {
    let data: Value = serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    if data["version"] != 3
        || data["training_seed"] != TRAIN
        || data["models"][0]["stress"] != false
        || data["models"][1]["stress"] != true
    {
        return Err("invalid sizing model".into());
    }
    let mut out = [vec![], vec![]];
    for (i, w) in out.iter_mut().enumerate() {
        *w = serde_json::from_value::<Vec<f64>>(data["models"][i]["weights"].clone())
            .map_err(|e| e.to_string())?;
        if w.len() != DIM || w.iter().any(|v| !v.is_finite()) {
            return Err("invalid coefficients".into());
        }
    }
    Ok(out)
}

#[derive(Clone, Copy)]
struct Outcome {
    policy: f64,
    menu: f64,
    to: u64,
}
impl Outcome {
    fn add(&self, s: &mut Scores, p: &Position) {
        s.count += 1;
        s.add("free_vs_hybrid", self.policy);
        s.add("menu_vs_hybrid", self.menu);
        s.add("free_vs_menu", self.policy - self.menu);
        s.add("original_pot_fraction", p.z(p.base) - 1.);
        s.add("selected_pot_fraction", p.z(self.to) - 1.);
        s.add("changed", u8::from(self.to != p.base) as f64);
        s.add("larger", u8::from(self.to > p.base) as f64);
        s.add(
            "nonstandard",
            u8::from(self.to != p.base && !p.standard(self.to)) as f64,
        );
    }
}
struct Pool<'a> {
    table: &'a Equity,
    models: &'a [Vec<f64>; 2],
    screen: bool,
    deep: bool,
    family: Option<Family>,
}
fn screen_rules() -> Vec<(String, Rule)> {
    let mut all = Vec::new();
    for mix in [0, 50, 100] {
        for penalty in [0, 1, 5, 20] {
            let rule = Rule {
                stress: mix as f64 / 100.,
                cost: penalty as f64 / 100.,
                minimum: 0.005,
            };
            all.push((format!("mix{mix}_cost{penalty}"), rule));
        }
    }
    all
}
impl Pool<'_> {
    fn evaluate(&self, count: usize, seed: u64, rule: Rule) -> Result<Value, String> {
        let mut rng = StdRng::seed_from_u64(seed);
        let mut pooled = Scores::default();
        let mut all = Scores::default();
        let rules = screen_rules();
        let mut eligible = 0;
        let mut sized = 0;
        let mut multi = 0;
        let mut original_amounts = std::collections::BTreeSet::new();
        let mut new_amounts = std::collections::BTreeSet::new();
        for i in 0..count {
            let family = self.family.unwrap_or_else(|| {
                [
                    Family::BuiltIn,
                    Family::Sticky,
                    Family::Mixed,
                    Family::Equity,
                    Family::Points,
                ][rng.gen_range(0..5)]
            });
            let n = if self.deep { [7, 8, 9] } else { [3, 5, 9] }[i % 3];
            let depth = if self.deep {
                [80, 120, 160]
            } else {
                [17, 42, 91]
            }[rng.gen_range(0..3)];
            let mut t = Deal::new(n, family, &mut rng, depth, false)?;
            // Outside this exact spot every action and payoff of both policies
            // coincide. The paired difference is identically zero, without
            // needing to simulate the remaining streets twice.
            let Some(p) = position(&mut t, &mut rng, self.table)? else {
                all.count += 1;
                continue;
            };
            eligible += 1;
            multi += usize::from(p.multi);
            let mut cache = Vec::new();
            let mut payoff = |to: u64| -> Result<f64, String> {
                if let Some(&(_, value)) = cache.iter().find(|&&(known, _)| known == to) {
                    return Ok(value);
                }
                let value = t.settle(Action::Raise(to))?;
                cache.push((to, value));
                Ok(value)
            };
            let hybrid = payoff(p.base)?;
            let mut evaluate = |rule: Rule| -> Result<Outcome, String> {
                let clock = Instant::now();
                let curve = Envelope::new(&p, self.models, rule);
                let to = curve.pick(&p, rule.minimum, false);
                if !self.screen {
                    pooled
                        .times
                        .entry("select")
                        .or_default()
                        .push(clock.elapsed().as_micros() as u64);
                }
                let standard = curve.pick(&p, rule.minimum, true);
                Ok(Outcome {
                    policy: payoff(to)? - hybrid,
                    menu: payoff(standard)? - hybrid,
                    to,
                })
            };
            if self.screen {
                for (key, option) in &rules {
                    let result = evaluate(*option)?;
                    let score = pooled.segments.entry(key.clone()).or_default();
                    result.add(score, &p);
                    if result.to != p.base && !p.standard(result.to) {
                        result.add(score.segments.entry("nonstandard".into()).or_default(), &p);
                    }
                }
                continue;
            }
            let value = evaluate(rule)?;
            value.add(&mut pooled, &p);
            original_amounts.insert(p.base);
            new_amounts.insert(value.to);
            all.count += 1;
            all.add("free_vs_hybrid", value.policy);
            all.add("menu_vs_hybrid", value.menu);
            all.add("free_vs_menu", value.policy - value.menu);
            let mut tags = vec![
                format!("depth_{depth}"),
                format!("seats_{n}"),
                format!("bb_{}", p.bb),
                if p.multi {
                    "multiway".into()
                } else {
                    "heads_up".into()
                },
            ];
            if value.to != p.base {
                tags.push(if value.to > p.base {
                    "larger".into()
                } else {
                    "smaller".into()
                });
                if value.to == p.hi {
                    tags.push("upper_bound".into());
                }
                if value.to == p.lo {
                    tags.push("minimum".into());
                }
                if !p.standard(value.to) {
                    sized += 1;
                    tags.push("nonstandard".into());
                    tags.push(format!("nonstandard_depth_{depth}"));
                    tags.push(format!("nonstandard_seats_{n}"));
                    tags.push(if value.to > p.base {
                        "nonstandard_larger".into()
                    } else {
                        "nonstandard_smaller".into()
                    });
                    if value.to - p.lo >= p.bb && p.hi - value.to >= p.bb {
                        tags.push("nonstandard_interior".into());
                    }
                    if p.multi {
                        tags.push("nonstandard_multiway".into());
                    }
                }
            }
            for tag in tags {
                value.add(pooled.segments.entry(tag).or_default(), &p);
            }
        }
        if self.screen {
            pooled.count = eligible;
        }
        let mut report = json!({"seed":seed,"deep":self.deep,"dealt":count,"eligible":eligible,
            "multiway":multi,"conditional":pooled.report(),"evaluation":"paired BB/decision, fixed noncommitting raises"});
        if !self.screen {
            report["per_hand"] = all.report();
            report["distinct_totals"] = json!([original_amounts.len(), new_amounts.len()]);
            report["count_nonstandard"] = json!(sized);
        }
        Ok(report)
    }
}

pub(super) fn run(
    task: &str,
    count: usize,
    mut args: impl Iterator<Item = String>,
) -> Result<Value, String> {
    let model = Model::load(&args.next().ok_or("expected equity table")?, 2)?;
    if task == "train" {
        return train(count, &model.equity);
    }
    let beta = models(&args.next().ok_or("expected trained coefficients")?)?;
    if let Some(mode) = task.strip_prefix("robust-") {
        return robust::run(mode, count, &model.equity, &beta, args);
    }
    let (mode, group) = task.split_once('-').ok_or("expected mode and opponents")?;
    let (deep, screen, stage) = match mode {
        "screen" => (false, true, 0),
        "screenlarge" => (true, true, 1),
        "regular" => (false, false, 2),
        "deep" => (true, false, 3),
        "confirm" => (false, false, 4),
        "larger" => (true, false, 5),
        _ => return Err("expected screen, screenlarge, regular, deep, confirm or larger".into()),
    };
    let (family, id) = match group {
        "mix" if screen => (None, 0),
        "builtin" => (Some(Family::BuiltIn), 1),
        "live" => (Some(Family::LiveEquity), 2),
        "multi" => (Some(Family::Multiway), 3),
        "sticky" => (Some(Family::Sticky), 4),
        "elastic" => (Some(Family::Elastic), 5),
        _ => return Err("expected opponent group".into()),
    };
    let seed = 0x32ca_3740_f06e_7a20u64 + stage * 16 + id;
    let rule = Rule {
        stress: 0.5,
        cost: 0.20,
        minimum: 0.005,
    };
    let mut report = Pool {
        table: &model.equity,
        models: &beta,
        screen,
        deep,
        family,
    }
    .evaluate(count, seed, rule)?;
    report["group"] = json!(group);
    report["mode"] = json!(mode);
    if !screen {
        report["rule"] = json!({"stress":rule.stress,"cost":rule.cost,"minimum":rule.minimum});
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stopping_at_the_flop_preserves_the_hybrid_counterfactual() {
        let mut rng = StdRng::seed_from_u64(910007965);
        let mut seen = [0; 2];
        for i in 0..512 {
            let mut quick =
                Deal::new([3, 6, 9][i % 3], Family::Mixed, &mut rng, 95, false).unwrap();
            let mut reference = Deal {
                game: quick.game.clone(),
                ..quick
            };
            let intercepted = quick.run(Goal::FirstDecisionOrFlop).unwrap();
            assert_eq!(intercepted, reference.run(Goal::FirstDecision).unwrap());
            seen[usize::from(intercepted.is_some())] += 1;
            if let Some(action) = intercepted {
                action.act(&mut quick.game, quick.hero).unwrap();
                action.act(&mut reference.game, reference.hero).unwrap();
                reference.run(Goal::Settle).unwrap();
            }
            quick.run(Goal::Settle).unwrap();
            assert_eq!(quick.game.hand.stacks(), reference.game.hand.stacks());
        }
        assert!(seen.iter().all(|count| *count > 0));
    }

    #[test]
    fn envelope_matches_paired_targets_and_exhaustive_chip_search() {
        let mut rng = StdRng::seed_from_u64(8774400);
        for _ in 0..512 {
            let price = rng.gen_range(2..=400);
            let lo = price + rng.gen_range(1..=price);
            let hi = lo + rng.gen_range(1..=4000);
            let p = Position {
                lo,
                hi,
                price,
                unit: price + rng.gen_range(0..=1024),
                base: rng.gen_range(lo..=hi),
                bb: 2,
                multi: true,
                features: std::array::from_fn(|_| rng.gen_range(-1.0..1.0)),
            };
            let models = std::array::from_fn(|_| {
                (0..DIM)
                    .map(|_| rng.gen_range(-3.0..3.0))
                    .collect::<Vec<_>>()
            });
            let rule = Rule {
                stress: rng.gen_range(0.0..=1.0),
                cost: rng.gen_range(0.0..0.5),
                minimum: 0.005,
            };
            let curve = Envelope::new(&p, &models, rule);
            for to in [p.lo, p.hi, p.base, rng.gen_range(lo..=hi)] {
                let [a, b] = models
                    .each_ref()
                    .map(|w| p.terms(to).iter().zip(w).map(|(x, y)| x * y).sum::<f64>());
                let gain =
                    a.min(a + rule.stress * (b - a)) - rule.cost * (p.z(to) - p.z(p.base)).powi(2);
                assert!((curve.gain(p.z(to)) - gain).abs() < 1e-8)
            }
            let free = curve.pick(&p, rule.minimum, false);
            let menu = curve.pick(&p, rule.minimum, true);
            assert!((lo..=hi).contains(&free));
            assert!(menu == p.base || p.standard(menu));
            assert_eq!(curve.pick(&p, f64::INFINITY, false), p.base);
            let exact = (lo..=hi)
                .map(|to| curve.gain(p.z(to)))
                .fold(f64::NEG_INFINITY, f64::max);
            if exact <= rule.minimum {
                assert_eq!(free, p.base);
            } else {
                assert!((curve.gain(p.z(free)) - exact).abs() < 1e-8);
            }
        }
    }
    #[test]
    fn fixed_raises_use_only_visible_state_and_preserve_action_class() {
        let mut rng = StdRng::seed_from_u64(16332999);
        let table = [[0.5; 4]; 169];
        let mut kept = 0;
        for _ in 0..3000 {
            let mut t = Deal::new(7, Family::BuiltIn, &mut rng, 100, false).unwrap();
            let Some(p) = position(&mut t, &mut rng, &table).unwrap() else {
                continue;
            };
            let view = t.game.hand.sample_for(t.hero, &mut rng).unwrap();
            let again = Position::from(&view, t.hero, Action::Raise(p.base), &table).unwrap();
            assert_eq!(p, again);
            for action in [
                Action::Call,
                Action::Fold,
                Action::AllIn,
                Action::Raise(p.hi + 1),
            ] {
                assert!(Position::from(&view, t.hero, action, &table).is_none());
            }
            let baseline = t.settle(Action::Raise(p.base)).unwrap();
            assert!(t.settle(Action::Raise(p.lo)).unwrap().is_finite());
            assert!(t.settle(Action::Raise(p.hi)).unwrap().is_finite());
            assert_eq!(baseline, t.settle(Action::Raise(p.base)).unwrap());
            kept += 1;
            if kept == 8 {
                break;
            }
        }
        assert_eq!(kept, 8);
    }
}
