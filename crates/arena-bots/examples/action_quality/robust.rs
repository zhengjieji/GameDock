//! Separate study of the decision to resize a raise on 7--9 player tables.
//! Every comparator sees the same information and plays out the same deck.
use super::super::Equations;
use super::Scores;
use super::{position, Action, Deal, Envelope, Equity, Family, Position, Rule};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};
use std::time::Instant;

const FIT: u64 = 0x4065_cd91_5db7_2310;
const PRIOR: Rule = Rule {
    stress: 0.5,
    cost: 0.20,
    minimum: 0.005,
};
const SIZES: [u64; 10] = [25, 40, 55, 80, 100, 130, 170, 225, 300, 425];

fn samples(
    table: &Equity,
    weights: &[Vec<f64>; 2],
    count: usize,
    wide: bool,
) -> Result<Value, String> {
    let mut rng = StdRng::seed_from_u64(FIT + u64::from(wide));
    let mut rows = Vec::new();
    let mut dealt = 0;
    while rows.len() < count {
        dealt += 1;
        if dealt > count * 500 {
            return Err("insufficient natural raises".into());
        }
        let family = if wide {
            Family::Sticky
        } else {
            [
                Family::Mixed,
                Family::Points,
                Family::BuiltIn,
                Family::Equity,
            ][rng.gen_range(0..4)]
        };
        let n = [7, 8, 9][rng.gen_range(0..3)];
        let depth = [45, 70, 100, 135, 185][rng.gen_range(0..5)];
        let mut t = Deal::new(n, family, &mut rng, depth, true)?;
        let Some(p) = position(&mut t, &mut rng, table)? else {
            continue;
        };
        let prior = Envelope::new(&p, weights, PRIOR).pick(&p, PRIOR.minimum, false);
        let base = t.settle(Action::Raise(p.base))?;
        let mut choices = vec![prior, p.lo, p.hi];
        choices.extend(
            SIZES
                .iter()
                .map(|q| (p.price + p.unit * q / 100).clamp(p.lo, p.hi)),
        );
        choices.extend((0..3).map(|_| rng.gen_range(p.lo..=p.hi)));
        choices.sort_unstable();
        choices.dedup();
        let mut amounts = Vec::new();
        for to in choices {
            if to == p.base {
                continue;
            }
            let payoff = t.settle(Action::Raise(to))?;
            amounts.push((to, payoff - base));
        }
        rows.push(
            json!({"x":p.features,"price":p.price,"unit":p.unit,"bb":p.bb,
           "base":p.base,"lo":p.lo,"hi":p.hi,"prior":prior,"outcomes":amounts}),
        );
    }
    Ok(json!({"rows":rows,"seed":FIT+u64::from(wide),"dealt":dealt}))
}

const ODDS: [u64; 19] = [
    25, 33, 40, 50, 60, 65, 67, 75, 80, 90, 100, 110, 125, 133, 150, 175, 200, 250, 300,
];
const MULTIPLES: [u64; 7] = [200, 220, 250, 300, 350, 400, 500];
fn dense(p: &Position) -> Vec<u64> {
    let mut options = vec![p.base, p.lo, p.hi];
    options.extend(
        ODDS.iter()
            .map(|q| (p.price + p.unit * q / 100).clamp(p.lo, p.hi)),
    );
    options.extend(
        MULTIPLES
            .iter()
            .map(|q| (p.price * q / 100).clamp(p.lo, p.hi)),
    );
    options.sort_unstable();
    options.dedup();
    options
}
fn restrict(p: &Position, options: &[u64], min: f64, f: impl Fn(u64) -> f64) -> u64 {
    let mut choice = p.base;
    let mut high = min;
    for &to in options {
        let v = f(to);
        if v > high + 1e-12 {
            high = v;
            choice = to;
        }
    }
    choice
}

const FEATURES: usize = 16;

// Learn the local slope and curvature of a paired return in units of
// sqrt(effective BB). The local coordinate is the change in pot fraction.
fn factors(x: &[f64], base: u64, unit: u64, hi: u64) -> [f64; FEATURES] {
    let strength = (x[4] - 1.5) * 0.7;
    let opponents = x[11];
    let odds = x[10];
    let leverage = (((hi - base) as f64 / unit as f64).ln_1p() - 2.).clamp(-2., 2.);
    [
        1.,
        strength,
        x[7] - 0.5,
        x[8],
        opponents,
        x[12],
        x[15],
        x[17],
        odds,
        x[16],
        x[14],
        leverage,
        strength * opponents,
        strength * leverage,
        strength * odds,
        strength * x[17],
    ]
}
fn scale(price: u64, hi: u64, bb: u64) -> f64 {
    ((hi - price + 1) as f64 / bb as f64).max(1.).sqrt()
}
fn load(path: &str) -> Result<Value, String> {
    serde_json::from_slice(&std::fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}
fn fit(path: &str, count: usize, wide: bool) -> Result<Value, String> {
    let training = load(path)?;
    let rows = training["rows"].as_array().ok_or("expected sampled rows")?;
    if training["seed"] != FIT + u64::from(wide) || rows.len() != count {
        return Err("unexpected training split".into());
    }
    let mut eq = Equations::default();
    let mut checks = Scores::default();
    let mut used = 0;
    for r in rows {
        let input = |key: &str| r[key].as_u64().ok_or("bad training data");
        let (price, unit, bb, base, hi, lo, prior) = (
            input("price")?,
            input("unit")?,
            input("bb")?,
            input("base")?,
            input("hi")?,
            input("lo")?,
            input("prior")?,
        );
        let x: Vec<f64> = serde_json::from_value(r["x"].clone()).map_err(|e| e.to_string())?;
        let mut returns: Vec<(u64, f64)> =
            serde_json::from_value(r["outcomes"].clone()).map_err(|e| e.to_string())?;
        if x.len() != super::FEATURES
            || lo <= price
            || hi < base
            || base < lo
            || unit == 0
            || bb == 0
            || returns
                .iter()
                .any(|(to, v)| !(lo..=hi).contains(to) || !v.is_finite())
        {
            return Err("invalid training record".into());
        }
        let row = factors(&x, base, unit, hi);
        let arm = |to: u64| -> Result<f64, String> {
            if to == base {
                return Ok(0.);
            }
            returns
                .iter()
                .find(|(z, _)| *z == to)
                .map(|(_, v)| *v)
                .ok_or("missing arm".into())
        };
        let q = arm(prior)?;
        let full = arm((price + unit).clamp(lo, hi))?;
        let large = arm(hi)?;
        let record = |s: &mut Scores| {
            s.count += 1;
            s.add("previous_vs_hybrid", q);
            s.add("pot_vs_hybrid", full);
            s.add("ceiling_vs_hybrid", large);
        };
        record(&mut checks);
        let direction = if prior < base {
            "smaller"
        } else if prior > base {
            "larger"
        } else {
            "same"
        };
        record(checks.segments.entry(direction.into()).or_default());
        returns.retain(|(to, _)| (*to - price) as f64 / unit as f64 <= 1.70);
        for &(to, v) in &returns {
            let d = (to as f64 - base as f64) / unit as f64;
            let terms = row
                .iter()
                .flat_map(|&a| [a * d / 3., a * d * d / 3.])
                .collect::<Vec<_>>();
            eq.add(&terms, v / scale(price, hi, bb), 1. / returns.len() as f64);
            used += 1;
        }
    }
    if used == 0 {
        return Err("no supported amounts".into());
    }
    let beta = eq.solve().iter().map(|v| v / 3.).collect::<Vec<_>>();
    Ok(
        json!({"seed":training["seed"],"dealt":training["dealt"],"rows":count,
       "pairs":used,"beta":beta,"audit":checks.report()}),
    )
}

struct Local([Vec<f64>; 2]);
impl Local {
    fn from_file(path: &str) -> Result<Self, String> {
        let data = load(path)?;
        let mut out = [vec![], vec![]];
        for (i, w) in out.iter_mut().enumerate() {
            let fit = &data["fits"][i];
            *w = serde_json::from_value::<Vec<f64>>(fit["beta"].clone())
                .map_err(|e| e.to_string())?;
            if fit["seed"] != FIT + i as u64
                || w.len() != 2 * FEATURES
                || w.iter().any(|v| !v.is_finite())
            {
                return Err("invalid local fit".into());
            }
        }
        Ok(Self(out))
    }
    fn predict(&self, p: &Position) -> [[f64; 2]; 2] {
        let x = factors(&p.features, p.base, p.unit, p.hi);
        self.0.each_ref().map(|weights| {
            let mut y = [0.; 2];
            for (a, w) in x.iter().zip(weights.chunks_exact(2)) {
                y[0] += a * w[0];
                y[1] += a * w[1];
            }
            y
        })
    }
}

#[derive(Clone, Copy)]
struct Guard {
    spread: f64,
    cost: f64,
    minimum: f64,
}
impl Guard {
    fn pick(self, p: &Position, estimates: [[f64; 2]; 2], menu: Option<&[u64]>) -> u64 {
        let [[m, k], [m1, k1]] = estimates;
        // Keep the lower of the two estimates that bracket the center
        // mixture. The curvature bound discourages unsupported extrapolation.
        let [a, b] = [0.5 - self.spread, 0.5 + self.spread].map(|f| {
            let slope = m + f * (m1 - m);
            let curvature = (k + f * (k1 - k)).min(-0.5 * slope.abs()) - self.cost;
            [slope, curvature]
        });
        let score = |to: u64| {
            let d = (to as f64 - p.base as f64) / p.unit as f64;
            (d * (a[0] + d * a[1])).min(d * (b[0] + d * b[1]))
        };
        if let Some(options) = menu {
            return restrict(p, options, self.minimum, score);
        }
        // Endpoints, stationary points, and the two intersections (one is
        // the baseline d=0). Project each onto adjacent integer amounts.
        let mut options = vec![p.base, p.lo, p.hi];
        for delta in [
            -a[0] / (2. * a[1]),
            -b[0] / (2. * b[1]),
            (a[0] - b[0]) / (b[1] - a[1]),
        ] {
            if delta.is_finite() {
                let to = p.base as f64 + delta * p.unit as f64;
                for chip in [to.floor(), to.ceil()] {
                    options.push((chip as u64).clamp(p.lo, p.hi));
                }
            }
        }
        restrict(p, &options, self.minimum, score)
    }
}

#[derive(Clone, Copy)]
struct Trial {
    base: f64,
    old: f64,
    old_dense: f64,
    new: f64,
    new_dense: f64,
    sensitive: f64,
    sensitive_dense: f64,
    sensitive_to: u64,
    choice: u64,
    prior: u64,
    off_grid: bool,
    prior_off_grid: bool,
    grid_count: usize,
}
impl Trial {
    fn deltas(&self, s: &mut Scores) {
        s.add("new_vs_hybrid", self.new - self.base);
        s.add("new_vs_previous", self.new - self.old);
        s.add("new_vs_dense", self.new - self.new_dense);
        s.add("dense_vs_previous_dense", self.new_dense - self.old_dense);
        s.add("previous_vs_hybrid", self.old - self.base);
        s.add("previous_vs_dense", self.old - self.old_dense);
        s.add("dense_vs_hybrid", self.new_dense - self.base);
        s.add("sensitive_vs_hybrid", self.sensitive - self.base);
        s.add("sensitive_vs_previous", self.sensitive - self.old);
        s.add("sensitive_vs_dense", self.sensitive - self.sensitive_dense);
        s.add("new_vs_sensitive", self.new - self.sensitive);
    }
    fn record(&self, p: &Position, s: &mut Scores) {
        s.count += 1;
        self.deltas(s);
        s.add("new_changed", u8::from(self.choice != p.base) as f64);
        s.add(
            "sensitive_changed",
            u8::from(self.sensitive_to != p.base) as f64,
        );
        s.add("new_larger", u8::from(self.choice > p.base) as f64);
        s.add("new_fraction", p.z(self.choice) - 1.);
        s.add("previous_fraction", p.z(self.prior) - 1.);
        s.add("off_grid", u8::from(self.off_grid) as f64);
        s.add("previous_off_grid", u8::from(self.prior_off_grid) as f64);
        s.add("options", self.grid_count as f64);
    }
    fn audit(&self, p: &Position, n: usize, depth: u64, s: &mut Scores) {
        self.record(p, s);
        let mut tags = vec![
            format!("seats_{n}"),
            format!("depth_{depth}"),
            format!("bb_{}", p.bb),
            if p.multi { "multiway" } else { "heads_up" }.to_owned(),
        ];
        if self.choice != p.base {
            tags.push("changed".into());
        }
        if self.choice != self.prior {
            tags.push("revised".into());
        }
        if self.off_grid {
            tags.push("off_grid".into());
            if p.multi {
                tags.push("off_grid_multiway".into());
            }
        }
        if self.prior_off_grid {
            tags.push("previous_off_grid".into());
        }
        if self.prior != p.base {
            tags.push(
                if self.prior > p.base {
                    "previous_larger"
                } else {
                    "previous_smaller"
                }
                .into(),
            );
        }
        if self.choice == p.hi {
            tags.push("upper_bound".into());
        }
        if self.choice == p.lo {
            tags.push("lower_bound".into());
        }
        for tag in tags {
            self.record(p, s.segments.entry(tag).or_default());
        }
    }
}

struct Policy<'a> {
    local: &'a Local,
    table: &'a Equity,
    prior: &'a [Vec<f64>; 2],
}
impl Policy<'_> {
    fn play(
        &self,
        t: &Deal,
        p: &Position,
        record: &mut Scores,
        fallback: bool,
    ) -> Result<Trial, String> {
        let menu = dense(p);
        let full_start = Instant::now();
        let curve = Envelope::new(p, self.prior, PRIOR);
        let prior = curve.pick(p, PRIOR.minimum, false);
        let start = if fallback { full_start } else { Instant::now() };
        let choose = |to, other| if fallback && to == p.base { other } else { to };
        let local = self.pick(p, None);
        let choice = choose(local, prior);
        record
            .times
            .entry("new")
            .or_default()
            .push(start.elapsed().as_micros() as u64);
        let restricted = restrict(p, &menu, PRIOR.minimum, |to| curve.gain(p.z(to)));
        let grid = choose(self.pick(p, Some(&menu)), restricted);
        let sensitive = SENSITIVE.pick(p, self.local.predict(p), None);
        let sensitive_grid = SENSITIVE.pick(p, self.local.predict(p), Some(&menu));
        let mut seen = Vec::new();
        let mut payoff = |to: u64| -> Result<f64, String> {
            if let Some(&(_, value)) = seen.iter().find(|&&(z, _)| to == z) {
                return Ok(value);
            }
            let v = t.settle(Action::Raise(to))?;
            seen.push((to, v));
            Ok(v)
        };
        let trial = Trial {
            base: payoff(p.base)?,
            old: payoff(prior)?,
            old_dense: payoff(restricted)?,
            new: payoff(choice)?,
            new_dense: payoff(grid)?,
            sensitive: payoff(sensitive)?,
            sensitive_dense: payoff(sensitive_grid)?,
            sensitive_to: sensitive,
            choice,
            prior,
            off_grid: !menu.contains(&choice),
            prior_off_grid: !menu.contains(&prior),
            grid_count: menu.len(),
        };
        if fallback {
            let tag = if local == p.base {
                "fallback"
            } else {
                "override"
            };
            trial.record(p, record.segments.entry(tag.into()).or_default());
            record.add("local_vs_hybrid", payoff(local)? - trial.base);
            record.add("new_vs_local", trial.new - payoff(local)?);
        }
        Ok(trial)
    }
    fn held_out(&self, group: &str, count: usize, phase: &str) -> Result<Value, String> {
        let (family, id) = match group {
            "builtin" => (Family::BuiltIn, 1),
            "live" => (Family::LiveEquity, 2),
            "multi" => (Family::Multiway, 3),
            "sticky" => (Family::Sticky, 4),
            "elastic" => (Family::Elastic, 5),
            "field" => (Family::Field, 6),
            "reserve" => (Family::Reserve, 7),
            _ => return Err("unknown group".into()),
        };
        let (stage, fallback) = match phase {
            "first" => (0, false),
            "repeat" => (1, false),
            "closed" => (2, true),
            "replica" => (3, true),
            _ => return Err("expected first, repeat, closed or replica".into()),
        };
        if family == Family::Reserve && !fallback {
            return Err("reserve is a final holdout only".into());
        }
        let seed = 0x588d_3041_c8cf_fef0u64 + stage * 16 + id;
        let mut rng = StdRng::seed_from_u64(seed);
        let mut conditional = Scores::default();
        let mut all = Scores::default();
        for i in 0..count {
            all.count += 1;
            let n = [7, 8, 9][i % 3];
            let depth = if family == Family::Reserve {
                [95, 145, 200]
            } else {
                [80, 120, 160]
            }[rng.gen_range(0..3)];
            let mut t = Deal::new(n, family, &mut rng, depth, false)?;
            let Some(p) = position(&mut t, &mut rng, self.table)? else {
                continue;
            };
            let v = self.play(&t, &p, &mut conditional, fallback)?;
            v.deltas(&mut all);
            v.audit(&p, n, depth, &mut conditional);
        }
        Ok(
            json!({"seed":seed,"group":group,"phase":phase,"dealt":count,
          "rule":[CHOSEN.spread,CHOSEN.cost,CHOSEN.minimum],"sensitive_minimum": SENSITIVE.minimum,
          "pot_percent":ODDS,"raise_percent":MULTIPLES,
          "conditional":conditional.report(),"per_hand":all.report()}),
        )
    }
}

const CHOSEN: Guard = Guard {
    spread: 0.,
    cost: 0.1,
    minimum: 0.08,
};
// Threshold ablation. Never select a deployment threshold from holdout results.
const SENSITIVE: Guard = Guard {
    minimum: 0.01,
    ..CHOSEN
};
impl Policy<'_> {
    fn pick(&self, p: &Position, options: Option<&[u64]>) -> u64 {
        CHOSEN.pick(p, self.local.predict(p), options)
    }
    fn screen(&self, count: usize, stress: bool) -> Result<Value, String> {
        let seed = 0x4190_5572_c8c2_6100 + u64::from(stress);
        let mut rng = StdRng::seed_from_u64(seed);
        let mut record = Scores::default();
        let mut guards = Vec::new();
        for spread in [0, 25, 50] {
            for cost in [10, 50, 125] {
                for min in [1, 8] {
                    let g = Guard {
                        spread: spread as f64 / 100.,
                        cost: cost as f64 / 100.,
                        minimum: min as f64 / 100.,
                    };
                    guards.push((format!("{spread}-{cost}-{min}"), g));
                }
            }
        }
        for i in 0..count {
            let family = if stress {
                Family::Sticky
            } else {
                [
                    Family::BuiltIn,
                    Family::Equity,
                    Family::Points,
                    Family::Mixed,
                ][rng.gen_range(0..4)]
            };
            let depth = [55, 85, 125, 175][rng.gen_range(0..4)];
            let mut t = Deal::new([7, 8, 9][i % 3], family, &mut rng, depth, true)?;
            let Some(p) = position(&mut t, &mut rng, self.table)? else {
                continue;
            };
            let old = Envelope::new(&p, self.prior, PRIOR).pick(&p, PRIOR.minimum, false);
            let x = self.local.predict(&p);
            let mut cache = Vec::new();
            let mut payout = |to: u64| -> Result<f64, String> {
                if let Some(&(_, v)) = cache.iter().find(|&&(z, _)| to == z) {
                    return Ok(v);
                }
                let value = t.settle(Action::Raise(to))?;
                cache.push((to, value));
                Ok(value)
            };
            let base = payout(p.base)?;
            let prev = payout(old)?;
            record.count += 1;
            record.add("previous_vs_hybrid", prev - base);
            for (name, g) in &guards {
                let pick = g.pick(&p, x, None);
                let current = payout(pick)?;
                let score = record.segments.entry(name.clone()).or_default();
                score.count += 1;
                score.add("new_vs_hybrid", current - base);
                score.add("new_vs_previous", current - prev);
                score.add("changed", u8::from(pick != p.base) as f64);
                score.add("fraction", p.z(pick) - 1.);
            }
        }
        Ok(json!({"seed":seed,"stress":stress,"dealt":count,"conditional":record.report()}))
    }
}

pub(super) fn run(
    task: &str,
    count: usize,
    table: &Equity,
    weights: &[Vec<f64>; 2],
    mut args: impl Iterator<Item = String>,
) -> Result<Value, String> {
    if matches!(task, "fit" | "wide") {
        return samples(table, weights, count, task == "wide");
    }
    let path = args.next().ok_or("expected local model or training rows")?;
    if task == "train" {
        let extra = args.next().ok_or("expected stress training rows")?;
        return Ok(json!({"fits":[fit(&path,count,false)?,fit(&extra,count,true)?]}));
    }
    let model = Local::from_file(&path)?;
    let policy = Policy {
        table,
        prior: weights,
        local: &model,
    };
    if matches!(task, "validate" | "stress") {
        return policy.screen(count, task == "stress");
    }
    let (phase, family) = task.split_once('-').ok_or("expected phase and family")?;
    policy.held_out(family, count, phase)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spot(lo: u64, hi: u64, base: u64, unit: u64) -> Position {
        Position {
            lo,
            hi,
            base,
            unit,
            price: lo - 1,
            bb: 2,
            multi: true,
            features: [0.; super::super::FEATURES],
        }
    }

    #[test]
    fn projected_stationary_points_match_every_integer_chip() {
        let mut rng = StdRng::seed_from_u64(6873319);
        for i in 0..768 {
            let lo = rng.gen_range(4..200);
            let hi = lo + rng.gen_range(1..4500);
            let p = spot(lo, hi, rng.gen_range(lo..=hi), rng.gen_range(50..1300));
            let g = Guard {
                spread: [0., 0.25, 0.5][i % 3],
                cost: [0.1, 0.5, 1.25][(i / 3) % 3],
                minimum: [0.01, 0.08][i % 2],
            };
            let estimates =
                std::array::from_fn(|_| [rng.gen_range(-3.0..3.0), rng.gen_range(-2.0..2.0)]);
            let options = (lo..=hi).collect::<Vec<_>>();
            let grid = dense(&p);
            let free = g.pick(&p, estimates, None);
            assert!((lo..=hi).contains(&free));
            assert_eq!(free, g.pick(&p, estimates, Some(&options)));
            assert!(grid.contains(&g.pick(&p, estimates, Some(&grid))));
            for a in [lo, hi, p.base] {
                assert!(grid.contains(&a));
            }
            assert!(grid.windows(2).all(|a| a[0] < a[1]));
        }
    }

    #[test]
    fn dense_does_not_force_free_amounts_or_hide_disagreement() {
        let p = spot(4001, 50000, 10500, 10000);
        let values = [[1.5, -2.]; 2];
        let choice = CHOSEN.pick(&p, values, None);
        assert!(!dense(&p).contains(&choice));
        assert_eq!(choice, 14071);
        assert_eq!(CHOSEN.pick(&p, [[2., -1.], [-2., -1.]], None), p.base);
        let moderate = [[0.45, -1.]; 2];
        assert_eq!(CHOSEN.pick(&p, moderate, None), p.base);
        assert_ne!(SENSITIVE.pick(&p, moderate, None), p.base);
    }
}
