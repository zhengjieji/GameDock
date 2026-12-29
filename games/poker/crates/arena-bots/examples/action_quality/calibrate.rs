//! Group loss by deal. Every estimate and observed payoff must refer to the
//! same wager on the same hidden hand; scoring code alone can settle it.
use super::{showdown, Family, Game};
#[path = "calibration.rs"]
mod calibration;
#[path = "policy.rs"]
mod policy;
use arena_bots::{choose_with_rng, search_conditioned_v2, search_conditioned_v3};
use arena_core::Hand;
use calibration::{Calibration, Row};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};
use std::{collections::BTreeMap, time::Instant};

const SAMPLES: usize = 32;
const TRAINING_SEED: u64 = 761_509_827;

fn strengths() -> [[f64; 2]; 169] {
    let mut rng = StdRng::seed_from_u64(19_121_351);
    std::array::from_fn(|class| {
        let a = (class / 13) as u8;
        let b = (class % 13) as u8;
        [1, 3].map(|n| showdown([4 * a, 4 * b + u8::from(a >= b)], &[], n, 8192, &mut rng))
    })
}

struct Trial {
    game: Game,
    seat: usize,
    visible: Hand,
    seed: u64,
    to: u64,
}
impl Trial {
    fn deal(family: Family, n: usize, unseen: bool, rng: &mut StdRng) -> Result<Self, String> {
        let (game, seat, _) = Game::position(n, family, 0, rng, unseen)?;
        let visible = game.hand.sample_for(seat, rng)?;
        let d = visible.decision(seat).unwrap();
        let (lo, hi) = d.full_raise.unwrap();
        let price = d.bet + d.call;
        let pot = d.pot + d.call;
        let to = loop {
            let amount = rng.gen_range(lo + 1..=(hi - 1).min((price + 2 * pot).max(lo + 7)));
            if ![price + pot / 2, price + pot, price + 65 * pot / 100].contains(&amount) {
                break amount;
            }
        };
        Ok(Self {
            game,
            seat,
            visible,
            seed: rng.gen(),
            to,
        })
    }
    fn settle(&self, action: &Value) -> Result<f64, String> {
        self.game.clone().settle(
            self.seat,
            action["action"].as_str().unwrap(),
            action["to"].as_u64().unwrap(),
        )
    }
    fn report(&self, samples: usize) -> Result<Value, String> {
        let report = search_conditioned_v3(
            &self.visible,
            self.seat,
            self.seed,
            2000,
            samples,
            false,
            Some(self.to),
        )?;
        assert_eq!(report["range_model"], "conditioned_v3");
        assert_eq!(report["samples"], samples);
        assert_eq!(
            report["actions"].as_array().unwrap().last().unwrap()["to"],
            self.to
        );
        Ok(report)
    }
}

// Least squares on both the EV error and the action-minus-call error. Using
// the same legal deal for both makes the latter robust to runout variance.
#[derive(Default)]
struct Equations {
    gram: Vec<Vec<f64>>,
    total_weight: f64,
}
impl Equations {
    fn add(&mut self, x: &[f64], y: f64, weight: f64) {
        if self.gram.is_empty() {
            self.gram = vec![vec![0.; x.len() + 1]; x.len()];
        }
        self.total_weight += weight;
        for (i, row) in self.gram.iter_mut().enumerate() {
            let a = weight * x[i];
            for (g, v) in row[..=i].iter_mut().zip(x) {
                *g += a * v;
            }
            row[x.len()] += a * y;
        }
    }
    fn observe(&mut self, rows: &[Row], returns: &[f64]) {
        let call = &rows[1];
        let weight = 1. / (rows.len() - 1) as f64;
        for (row, y) in rows[1..].iter().zip(&returns[1..]) {
            let residual = (y - row.raw) / row.scale;
            self.add(&row.terms, residual, weight);
            let rel = call.scale / row.scale;
            let paired: Vec<_> = row
                .terms
                .iter()
                .zip(&call.terms)
                .map(|(x, c)| x - c * rel)
                .collect();
            self.add(
                &paired,
                residual - (returns[1] - call.raw) / row.scale,
                weight,
            );
        }
    }
    fn merge(&mut self, other: Self) {
        if self.gram.is_empty() {
            *self = other;
            return;
        }
        self.total_weight += other.total_weight;
        for (row, line) in self.gram.iter_mut().zip(other.gram) {
            for (x, y) in row.iter_mut().zip(line) {
                *x += y;
            }
        }
    }
    fn solve(self) -> Vec<f64> {
        // Cholesky with a strictly positive ridge penalty. Fit residuals,
        // so the all-zero parameter vector is the original V3 estimate.
        let mut a = self.gram;
        let n = a.len();
        for i in 0..n {
            a[i][i] += self.total_weight * 0.0005;
            for j in 0..=i {
                let dot: f64 = a[i][..j].iter().zip(&a[j]).map(|(x, y)| x * y).sum();
                let v = a[i][j] - dot;
                a[i][j] = if i == j { v.sqrt() } else { v / a[j][j] };
            }
        }
        let mut x = vec![0.; n];
        for i in 0..n {
            let dot: f64 = a[i][..i].iter().zip(&x).map(|(u, v)| u * v).sum();
            x[i] = (a[i][n] - dot) / a[i][i];
        }
        for i in (0..n).rev() {
            let dot: f64 = (i + 1..n).map(|j| a[j][i] * x[j]).sum();
            x[i] = (x[i] - dot) / a[i][i];
        }
        assert!(x.iter().all(|a| a.is_finite()));
        x
    }
}
fn train(count: usize, sticky: bool) -> Result<Value, String> {
    let seed = if sticky { 3_914_105_622 } else { TRAINING_SEED };
    let cal = Calibration {
        strength: strengths(),
        coefficients: vec![],
    };
    let mut eq = Equations::default();
    std::thread::scope(|scope| -> Result<(), String> {
        let jobs = std::array::from_fn::<_, 6, _>(|part| {
            let model = &cal;
            scope.spawn(move || -> Result<Equations, String> {
                let mut rng = StdRng::seed_from_u64(seed ^ part as u64);
                let mut equations = Equations::default();
                for hand in 0..count / 6 {
                    let family = if sticky {
                        Family::Sticky
                    } else {
                        [
                            Family::Mixed,
                            Family::BuiltIn,
                            Family::Points,
                            Family::Equity,
                        ][hand % 4]
                    };
                    let trial = Trial::deal(family, [3, 6, 9][part % 3], false, &mut rng)?;
                    let report = trial.report(SAMPLES)?;
                    let rows = model.rows(&trial.visible, trial.seat, &report).unwrap();
                    let menu = report["actions"].as_array().unwrap();
                    assert_eq!(menu[1]["action"], "call");
                    let payoffs = menu
                        .iter()
                        .map(|a| trial.settle(a))
                        .collect::<Result<Vec<_>, _>>()?;
                    equations.observe(&rows, &payoffs);
                }
                Ok(equations)
            })
        });
        for job in jobs {
            eq.merge(job.join().unwrap()?);
        }
        Ok(())
    })?;
    Ok(
        json!({"version":1,"training_seed":seed,"positions":count,"samples":SAMPLES,
        "equity":cal.strength.as_slice(),"coefficients":eq.solve()}),
    )
}
#[derive(Default)]
struct Scores {
    count: usize,
    moments: BTreeMap<String, [f64; 2]>,
    times: BTreeMap<&'static str, Vec<u64>>,
    segments: BTreeMap<String, Scores>,
}
impl Scores {
    fn add(&mut self, key: impl Into<String>, value: f64) {
        let m = self.moments.entry(key.into()).or_default();
        m[0] += value;
        m[1] += value * value;
    }
    fn merge(&mut self, other: Self) {
        self.count += other.count;
        for (key, [sum, sq]) in other.moments {
            let m = self.moments.entry(key).or_default();
            m[0] += sum;
            m[1] += sq;
        }
        for (name, t) in other.times {
            self.times.entry(name).or_default().extend(t);
        }
        for (key, segment) in other.segments {
            self.segments.entry(key).or_default().merge(segment);
        }
    }
    fn report(&mut self) -> Value {
        let n = self.count as f64;
        let mut report = json!({"spots":self.count});
        for (key, &[sum, sq]) in &self.moments {
            let avg = sum / n;
            let err = ((sq / n - avg * avg).max(0.) / (n - 1.)).sqrt();
            report[key] = if key.contains("_vs_") {
                json!({"delta":avg,"paired_se":err,"ci95":[avg-1.96*err,avg+1.96*err]})
            } else {
                json!(avg)
            };
        }
        for (name, values) in &mut self.times {
            values.sort_unstable();
            report["micros"][*name] =
                json!({"p50":values[values.len()/2],"p95":values[values.len()*95/100]});
        }
        for (key, segment) in &mut self.segments {
            report["segments"][key] = segment.report();
        }
        report
    }
    fn metric(&mut self, key: &str, v: [f64; 3]) {
        for (i, name) in ["v2", "v3", "calibrated"].iter().enumerate() {
            self.add(format!("{key}_{name}"), v[i]);
            if i != 2 {
                self.add(format!("{key}_calibrated_vs_{name}"), v[2] - v[i]);
            }
        }
    }
    fn compare(
        &mut self,
        mut trial: Trial,
        cal: &Calibration,
        adverse: Option<&Calibration>,
        samples: usize,
        bench_ai: bool,
        repeat: bool,
    ) -> Result<(), String> {
        let Trial {
            ref visible,
            seat,
            seed,
            to,
            ..
        } = trial;
        let d = visible.decision(seat).unwrap();
        let bb = d.bb as f64;
        let start = Instant::now();
        let v2 = search_conditioned_v2(visible, seat, seed, 2000, samples, false, Some(to))?;
        let t2 = start.elapsed().as_micros() as u64;
        let start = Instant::now();
        let v3 = trial.report(samples)?;
        let t3 = start.elapsed().as_micros() as u64;
        let rows = cal.rows(visible, seat, &v3).ok_or("Unsupported position")?;
        let values = rows.iter().map(|r| cal.estimate(r)).collect::<Vec<_>>();
        let robust = adverse.map(|stress| stress.robust_pick(&rows, &values));
        let t4 = start.elapsed().as_micros() as u64;
        for (name, t) in [("v2", t2), ("v3", t3), ("v3_plus_calibration", t4)] {
            self.times.entry(name).or_default().push(t);
        }
        assert_eq!(v2["range_model"], "conditioned_v2");
        assert_eq!(v2["samples"], samples);
        let menu = v3["actions"].as_array().unwrap();
        let old = v2["actions"].as_array().unwrap();
        assert_eq!(menu.len(), old.len());
        let payoffs = menu
            .iter()
            .map(|a| trial.settle(a))
            .collect::<Result<Vec<_>, _>>()?;
        let v2_pick = v2["selected"].as_u64().unwrap() as usize;
        let v3_pick = v3["selected"].as_u64().unwrap() as usize;
        let mut best = [0; 3];
        let mut max = [0.; 3];
        let mut errors = Vec::new();
        for (i, a) in menu.iter().enumerate() {
            assert_eq!(a["action"], old[i]["action"]);
            assert_eq!(a["to"], old[i]["to"]);
            let estimate = [old[i]["ev"].as_f64().unwrap() / bb, rows[i].raw, values[i]];
            for k in 0..3 {
                if estimate[k] > max[k] {
                    best[k] = i;
                    max[k] = estimate[k];
                }
            }
            errors.push(estimate.map(|e| e - payoffs[i]));
        }
        let custom = menu.len() - 1;
        let jam = custom - 1;
        assert_eq!(menu[jam]["action"], "all_in");
        assert_eq!(menu[1]["action"], "call");
        let nearest = (2..jam)
            .min_by_key(|&i| menu[i]["to"].as_u64().unwrap().abs_diff(to))
            .unwrap();
        self.metric("custom_bias", errors[custom]);
        self.metric("custom_mse", errors[custom].map(|e| e * e));
        self.metric("jam_mse", errors[jam].map(|e| e * e));
        for (label, b) in [("gap_call_mse", 1), ("gap_nearest_mse", nearest)] {
            self.metric(
                label,
                std::array::from_fn(|k| (errors[custom][k] - errors[b][k]).powi(2)),
            );
        }
        self.metric(
            "menu_mse",
            std::array::from_fn(|k| {
                errors.iter().map(|r| r[k] * r[k]).sum::<f64>() / menu.len() as f64
            }),
        );
        self.metric(
            "nonjam_mse",
            std::array::from_fn(|k| {
                (1..menu.len())
                    .filter(|&i| i != jam)
                    .map(|i| errors[i][k].powi(2))
                    .sum::<f64>()
                    / (menu.len() - 2) as f64
            }),
        );
        self.metric("chosen", [v2_pick, v3_pick, best[2]].map(|i| payoffs[i]));
        self.metric("top", best.map(|i| payoffs[i]));
        if let Some(j) = robust {
            self.add("chosen_robust", payoffs[j]);
            for (k, b) in [
                ("v2", v2_pick),
                ("v3", v3_pick),
                ("calibrated", best[2]),
                ("v3_top", best[1]),
            ] {
                self.add(format!("chosen_robust_vs_{k}"), payoffs[j] - payoffs[b]);
            }
            for (label, pick) in [("fold", 0), ("call", 1), ("jam", jam), ("custom", custom)] {
                self.add(format!("robust_{label}"), u8::from(j == pick) as f64);
            }
        }
        let band = match d.stack / d.bb {
            0..=24 => "short",
            25..=52 => "medium",
            _ => "deep",
        };
        let active = if d.opponents >= 2 {
            "multiway"
        } else {
            "heads_up"
        };
        for group in [band.to_owned(), active.to_owned(), format!("bb_{}", d.bb)] {
            let s = self.segments.entry(group).or_default();
            s.count += 1;
            s.add(
                "custom_mse_calibrated_vs_v3",
                errors[custom][2].powi(2) - errors[custom][1].powi(2),
            );
            s.add(
                "chosen_calibrated_vs_v3",
                payoffs[best[2]] - payoffs[v3_pick],
            );
            if let Some(j) = robust {
                s.add("chosen_robust_vs_v3", payoffs[j] - payoffs[v3_pick]);
            }
        }
        for (name, i) in [
            ("v2", v2_pick),
            ("v3", v3_pick),
            ("v3_top", best[1]),
            ("calibrated", best[2]),
        ] {
            for (label, pick) in [("fold", 0), ("call", 1), ("jam", jam), ("custom", custom)] {
                self.add(format!("{name}_{label}"), u8::from(i == pick) as f64);
            }
        }
        self.add("diff_from_v3", u8::from(best[2] != v3_pick) as f64);
        self.add("multiway", u8::from(d.opponents >= 2) as f64);
        self.add("custom_to", to as f64 / bb);
        self.add("depth", d.stack as f64 / bb);
        if bench_ai {
            for bot in ["steady", "book", "hybrid", "search"] {
                let (name, total) = if bot == "search" {
                    // Same rollout cap and menu as choose_search. Relax the
                    // clock to avoid scheduling changing which move is tested.
                    let start = Instant::now();
                    let r = arena_bots::search(visible, seat, seed, 2000, 128)?;
                    let elapsed = start.elapsed().as_micros() as u64;
                    self.times.entry("search_128").or_default().push(elapsed);
                    self.add("search_over_25ms", u8::from(elapsed > 25000) as f64);
                    assert_eq!(r["samples"], 128);
                    (
                        r["action"].as_str().unwrap().to_owned(),
                        r["to"].as_u64().unwrap(),
                    )
                } else {
                    // The live book reads betting history. Give it the real
                    // redacted policy view, not the simulation's empty log.
                    choose_with_rng(
                        &trial.game.hand.policy_view(seat),
                        bot,
                        d.bb,
                        &mut StdRng::seed_from_u64(seed),
                    )
                };
                let gain = trial.game.clone().settle(seat, &name, total)?;
                if let Some(j) = robust {
                    self.add(format!("chosen_robust_vs_{bot}"), payoffs[j] - gain);
                }
                self.add(format!("chosen_{bot}"), gain);
                self.add(
                    format!("chosen_calibrated_vs_{bot}"),
                    payoffs[best[2]] - gain,
                );
            }
        }
        if repeat {
            trial.seed ^= 0x3b12_aacf_77ea_bb19;
            let other = trial.report(samples)?;
            let other_rows = cal.rows(&trial.visible, seat, &other).unwrap();
            let other_menu = other["actions"].as_array().unwrap();
            let other_values = other_rows
                .iter()
                .map(|a| cal.estimate(a))
                .collect::<Vec<_>>();
            let other_top = other_values.iter().enumerate().fold(0, |best, (i, &e)| {
                if e > other_values[best] {
                    i
                } else {
                    best
                }
            });
            let other_chosen = other["selected"].as_u64().unwrap() as usize;
            let changed = |a: usize, b: usize| {
                u8::from(
                    menu[a]["action"] != other_menu[b]["action"]
                        || menu[a]["to"] != other_menu[b]["to"],
                ) as f64
            };
            let ev_variance = (rows[custom].raw - other_rows.last().unwrap().raw).powi(2) * 0.5;
            let calibrated_variance = (values[custom] - other_values.last().unwrap()).powi(2) * 0.5;
            self.add("repeat_variance_v3", ev_variance);
            self.add("repeat_variance_calibrated", calibrated_variance);
            self.add(
                "repeat_variance_calibrated_vs_v3",
                calibrated_variance - ev_variance,
            );
            self.add("repeat_disagree_v3", changed(v3_pick, other_chosen));
            self.add("repeat_disagree_calibrated", changed(best[2], other_top));
            if let (Some(j), Some(stress)) = (robust, adverse) {
                let k = stress.robust_pick(&other_rows, &other_values);
                self.add("repeat_disagree_robust", changed(j, k));
                self.add(
                    "repeat_disagree_robust_vs_v3",
                    changed(j, k) - changed(v3_pick, other_chosen),
                );
            }
            self.add(
                "repeat_disagree_calibrated_vs_v3",
                changed(best[2], other_top) - changed(v3_pick, other_chosen),
            );
        }
        self.count += 1;
        Ok(())
    }
}
fn study(
    suite: &str,
    count: usize,
    weights: String,
    samples: usize,
    stress_file: Option<String>,
) -> Result<Value, String> {
    let (seed, family, unseen) = match suite {
        "development" => (431_879_121u64, Family::Mixed, true),
        "builtin" => (988_701_113, Family::BuiltIn, true),
        "holdout" => (811_079_613, Family::Multiway, true),
        "replication" => (1_877_214_311, Family::Multiway, true),
        "live-equity" => (971_883_142, Family::LiveEquity, true),
        "repeat" => (2_109_331_458, Family::Mixed, true),
        "recheck" => (8_213_311_163, Family::BuiltIn, true),
        "recheck-equity" => (2_713_114_162, Family::LiveEquity, true),
        _ => return Err("Unknown calibration suite".into()),
    };
    let data: Value = serde_json::from_slice(&std::fs::read(weights).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let cal = Calibration::load(&data)?;
    let stress = stress_file
        .map(|p| -> Result<Value, String> {
            serde_json::from_slice(&std::fs::read(p).map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())
        })
        .transpose()?;
    let adverse = stress.as_ref().map(Calibration::load).transpose()?;
    if adverse.as_ref().is_some_and(|a| a.strength != cal.strength) {
        return Err("Mismatched equity tables".into());
    }
    let mut pooled = Scores::default();
    let mut strata = Vec::new();
    std::thread::scope(|scope| -> Result<(), String> {
        let jobs = [4, 7, 8].map(|n| {
            (
                n,
                [0, 1].map(|part| {
                    let model = &cal;
                    let defense = adverse.as_ref();
                    scope.spawn(move || -> Result<Scores, String> {
                        let mut rng = StdRng::seed_from_u64(seed ^ (2 * n + part) as u64);
                        let mut scores = Scores::default();
                        for _ in 0..count / 6 {
                            let trial = Trial::deal(family, n, unseen, &mut rng)?;
                            scores.compare(
                                trial,
                                model,
                                defense,
                                samples,
                                !matches!(suite, "development" | "repeat"),
                                suite == "repeat",
                            )?;
                        }
                        Ok(scores)
                    })
                }),
            )
        });
        for (n, pair) in jobs {
            let mut group = Scores::default();
            for job in pair {
                group.merge(job.join().unwrap()?);
            }
            // Report segments pooled over table sizes, not tiny intersections.
            let mut by_size = group.report();
            by_size.as_object_mut().unwrap().remove("segments");
            strata.push(json!({"seats":n,"report":by_size}));
            pooled.merge(group);
        }
        Ok(())
    })?;
    let mut report = json!({"suite":suite,"seed":seed,"family":format!("{family:?}"),"samples":samples,
        "training_positions":data["positions"],"pooled":pooled.report(),"strata":strata});
    if let Some(s) = stress {
        report["adverse_training_positions"] = s["positions"].clone();
    }
    Ok(report)
}

pub(super) fn run(suite: &str, mut args: impl Iterator<Item = String>) -> Result<(), String> {
    let count = args
        .next()
        .ok_or("Missing count")?
        .parse::<usize>()
        .map_err(|_| "Invalid count")?;
    if !(24..=196608).contains(&count) || count % 24 != 0 {
        return Err("Use a multiple of 24, at most 196608".into());
    }
    let report = match suite {
        name if name.starts_with("policy-") => policy::run(&name[7..], count, args)?,
        "train" | "train-sticky" => train(count, suite == "train-sticky")?,
        _ => {
            let file = args.next().ok_or("Missing parameters")?;
            let samples = args
                .next()
                .map(|n| n.parse::<usize>())
                .transpose()
                .map_err(|_| "Invalid sample count")?
                .unwrap_or(SAMPLES);
            if !(8..=256).contains(&samples) {
                return Err("Expected 8 to 256 samples".into());
            }
            study(suite, count, file, samples, args.next())?
        }
    };
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weighted_normal_equations_match_closed_form() {
        let mut eq = Equations::default();
        eq.add(&[1., 1.], 2., 1.);
        let mut other = Equations::default();
        other.add(&[1., -1.], 4., 2.);
        eq.merge(other);
        let solution = eq.solve();
        let d = 3. + 0.0005 * 3.;
        let det = d * d - 1.;
        assert!((solution[0] - (d * 10. - 6.) / det).abs() < 1e-10);
        assert!((solution[1] - (10. - d * 6.) / det).abs() < 1e-10);
    }

    #[test]
    fn held_cards_and_wager_only_use_actor_information() {
        let mut rng = StdRng::seed_from_u64(356);
        let trial = Trial::deal(Family::BuiltIn, 7, true, &mut rng).unwrap();
        let report = trial.report(16).unwrap();
        let other = trial.game.hand.sample_for(trial.seat, &mut rng).unwrap();
        let model = Calibration {
            strength: [[0.5, 0.24]; 169],
            coefficients: vec![0.; 112],
        };
        let rows = model.rows(&trial.visible, trial.seat, &report).unwrap();
        assert_eq!(rows, model.rows(&other, trial.seat, &report).unwrap());
        let pick = report["selected"].as_u64().unwrap() as usize;
        let arms = report["actions"].as_array().unwrap();
        assert_eq!(arms.last().unwrap()["to"], trial.to);
        assert_eq!(rows.len(), arms.len());
        assert_eq!(rows[0].raw, 0.);
        let predicted = rows.iter().map(|v| model.estimate(v)).collect::<Vec<_>>();
        let robust = model.robust_pick(&rows, &predicted);
        assert!(predicted[robust] >= predicted[pick]);
        for (arm, &v) in arms.iter().zip(&predicted) {
            assert!(trial.settle(arm).unwrap().is_finite());
            assert!(v.is_finite());
        }
    }

    #[test]
    fn reject_incomplete_or_invalid_parameters() {
        let mut data =
            json!({"version":1,"equity":vec![[0.5,0.2];169],"coefficients":vec![0.;112]});
        assert!(Calibration::load(&data).is_ok());
        data["equity"][20][0] = json!(2.);
        assert!(Calibration::load(&data).is_err());
        data["equity"][20][0] = json!(0.4);
        data["coefficients"].as_array_mut().unwrap().pop();
        assert!(Calibration::load(&data).is_err());
    }
}
