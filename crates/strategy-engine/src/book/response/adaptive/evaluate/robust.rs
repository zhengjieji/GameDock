//! Solve one decision against three independently fitted continuation profiles.
//! No assumption that an adversary observes the sampled action. First choose
//! a distribution, then the adversary chooses a whole profile. Only after
//! that is one action sampled. Validation draws never enter either LP.
use super::*;
mod minimax;

const SELECT: usize = 32_768;
const VALIDATE: usize = 131_072;
const MASK: u64 = (1 << 53) - 1;

fn dot(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}
fn peak(a: &[f64]) -> f64 {
    a.iter().copied().fold(f64::NEG_INFINITY, f64::max)
}

struct Solution {
    strategy: Vec<f64>,
    model_weights: Vec<f64>,
    max_regret: f64,
    lower_bound: f64,
}

// Minimize the largest row cost. At a vertex of the epigraph over
// the probability simplex, k positive columns require k tight row
// constraints. Both LPs have min(row count, column count) <= 3.
// Enumerate their independent bases, allowing rank-deficient ties
// to be witnessed by a smaller basis or another active constraint.
fn minimize(cost: &[Vec<f64>]) -> Vec<f64> {
    let n = cost[0].len();
    let mut bound = f64::INFINITY;
    let mut best = Vec::new();
    let mut consider = |indices: &[usize], p: &[f64]| {
        if p.iter().any(|&x| !x.is_finite() || x < -1e-12) {
            return;
        }
        let mut x = vec![0.; n];
        for (&i, &weight) in indices.iter().zip(p) {
            x[i] = weight.max(0.);
        }
        normalize(&mut x);
        let worst = cost
            .iter()
            .map(|row| dot(&x, row))
            .fold(f64::NEG_INFINITY, f64::max);
        if worst < bound {
            bound = worst;
            best = x;
        }
    };
    for i in 0..n {
        consider(&[i], &[1.]);
    }
    for (r, a) in cost.iter().enumerate() {
        for (s, b) in cost[..r].iter().enumerate() {
            let d = |i: usize| a[i] - b[i];
            for i in 0..n {
                for j in 0..i {
                    let denom = d(i) - d(j);
                    if denom != 0. {
                        let x = -d(j) / denom;
                        consider(&[i, j], &[x, 1. - x]);
                    }
                }
            }
            for c in &cost[..s] {
                let e = |i: usize| a[i] - c[i];
                let cross = |i, j| d(i) * e(j) - d(j) * e(i);
                for i in 0..n {
                    for j in 0..i {
                        for k in 0..j {
                            let w = [cross(j, k), cross(k, i), cross(i, j)];
                            let denom = w.iter().sum::<f64>();
                            if denom != 0. {
                                consider(&[i, j, k], &w.map(|v| v / denom));
                            }
                        }
                    }
                }
            }
        }
    }
    best
}

fn solve(ev: &[Vec<f64>]) -> Result<Solution, String> {
    let n = ev.first().map_or(0, Vec::len);
    if ev.len() != 3
        || !(2..=LIMIT).contains(&n)
        || ev
            .iter()
            .any(|a| a.len() != n || a.iter().any(|x| !x.is_finite()))
    {
        return Err("换策略比较需要三组完整行动收益".into());
    }
    let mut loss = ev
        .iter()
        .map(|a| {
            let top = peak(a);
            a.iter().map(|x| top - x).collect::<Vec<_>>()
        })
        .collect::<Vec<_>>();
    let scale = loss.iter().map(|x| peak(x)).fold(0., f64::max);
    if !scale.is_finite() {
        return Err("行动收益差超出范围".into());
    }
    if scale > 0. {
        for v in loss.iter_mut().flatten() {
            *v /= scale;
        }
    }
    let strategy = minimize(&loss);
    // A feasible opponent distribution proves a lower bound against
    // *all* player distributions, not just the supports examined above.
    let dual = (0..n)
        .map(|j| loss.iter().map(|row| -row[j]).collect::<Vec<_>>())
        .collect::<Vec<_>>();
    let model_weights = minimize(&dual);
    let upper = loss.iter().map(|r| dot(&strategy, r)).fold(0., f64::max);
    let lower = dual
        .iter()
        .map(|r| -dot(&model_weights, r))
        .fold(f64::INFINITY, f64::min);
    if !upper.is_finite() || !lower.is_finite() || (upper - lower).abs() > 1e-9 {
        return Err("无法验证跨策略求解的上下界".into());
    }
    Ok(Solution {
        strategy,
        model_weights,
        max_regret: upper * scale,
        lower_bound: lower * scale,
    })
}

// SE of X_i - sum_j p_j X_j. Recover the covariance of paired
// differences by polarization. Omit zero terms so an almost pure
// strategy doesn't lose all precision to cancellation of O(1) terms.
fn vs_strategy(i: usize, p: &[f64], errors: &[Vec<f64>]) -> f64 {
    let mut v = 0.;
    for (j, &a) in p.iter().enumerate() {
        if i == j || a == 0. {
            continue;
        }
        v += (a * errors[i][j]).powi(2);
        for (k, &b) in p[..j].iter().enumerate() {
            if k != i && b > 0. {
                v += a * b * (errors[i][j].powi(2) + errors[i][k].powi(2) - errors[j][k].powi(2));
            }
        }
    }
    v.max(0.).sqrt()
}

struct Profile {
    training_seed: u64,
    seed: u64,
    frequencies: Vec<f64>,
    selection_ev: Vec<f64>,
    selection_se: Vec<f64>,
    validation: Totals,
}

impl Game<'_> {
    fn refit_profiles<const N: usize>(
        &self,
        training_seed: u64,
        seed: u64,
        fits: [&Fitted; N],
    ) -> Result<[Profile; N], String> {
        let k = class(self.hand.decision(self.actor).ok_or("行动者不一致")?.hole);
        let workers = training::Workers::acquire();
        let estimate = |n| -> Result<[Totals; N], String> {
            Ok(self
                .precision_models(fits, seed, n, workers.0)?
                .map(|[mut total, rest]| {
                    total.merge(rest);
                    total
                }))
        };
        let mut rows = estimate(SELECT)?.into_iter().zip(estimate(VALIDATE)?);
        Ok(fits.map(|policy| {
            let (selection, validation) = rows.next().expect("one result per model");
            Profile {
                training_seed,
                seed,
                frequencies: policy.root[k].average.clone(),
                selection_ev: selection.stats.iter().map(|x| x.mean).collect(),
                selection_se: selection.stats.iter().map(Moment::se).collect(),
                validation,
            }
        }))
    }
}

pub fn robust_evaluation(
    hand: &Hand,
    actor: usize,
    seed: u64,
    training_seed: u64,
    choices: &[Value],
) -> Result<Value, String> {
    compare_responses(hand, actor, seed, training_seed, choices, false).map(|x| x.0)
}

/// The two fits in a pair have identical public input, training seed and
/// holdout deals. Only the treatment of opening shoves during fitting
/// changes. This is not evidence from six independent training seeds.
pub fn compare_responses(
    hand: &Hand,
    actor: usize,
    seed: u64,
    training_seed: u64,
    choices: &[Value],
    branch_check: bool,
) -> Result<(Value, Option<Value>), String> {
    let start = Instant::now();
    if seed > MASK || training_seed > MASK {
        return Err("策略与评估种子须为非负安全整数".into());
    }
    let menu = aliases::Aliases::new(hand, actor, choices)?;
    let game = Game::new(hand, actor, &menu.choices)?;
    if branch_check {
        let eligible = hand
            .with_public_preflop(|d| {
                d.seats
                    .iter()
                    .enumerate()
                    .filter(|(i, s)| *i != actor && !s.folded && s.stack > 0)
                    .count()
            })
            .unwrap_or(0);
        if eligible < 2 || !choices.iter().any(|v| v["action"] == "all_in") {
            return Err("换应对模型需要全压选项和至少两位仍可行动的对手".into());
        }
    }
    // Solve in canonical order, then project onto the original order and
    // aliases. No duplicate prices inside either optimization problem.
    let order = game.presentation_order(&menu.choices)?;
    let slots = menu.slots.iter().map(|&s| order[s]).collect::<Vec<_>>();
    let axis = |xs: &[f64]| slots.iter().map(|&j| xs[j]).collect::<Vec<_>>();
    let mass = |p: &[f64]| {
        slots
            .iter()
            .enumerate()
            .map(|(i, &j)| {
                if menu.representatives[i] == i {
                    p[j]
                } else {
                    0.
                }
            })
            .collect::<Vec<_>>()
    };
    let mut profiles = Vec::with_capacity(6);
    let mut alternative = Vec::with_capacity(3);
    for i in 0..3u64 {
        let source = (training_seed + i * 0x3c6ef373) & MASK;
        let stream = (seed + i * 0x9e3779b9) & MASK;
        let a = cache::with_responses(&game, source, false)?;
        if branch_check {
            let b = cache::with_responses(&game, source, true)?;
            let [first, second] = game.refit_profiles(source, stream, [&a, &b])?;
            profiles.push(first);
            alternative.push(second);
        } else {
            let [first] = game.refit_profiles(source, stream, [&a])?;
            profiles.push(first);
        }
    }
    let describe = |profiles: &[Profile], fit: &Solution, method: &str| {
        let mut validated_max_regret = 0f64;
        let mut results = Vec::new();
        for p in profiles {
            let ev = p
                .validation
                .stats
                .iter()
                .map(|m| m.mean)
                .collect::<Vec<_>>();
            let se = p
                .validation
                .stats
                .iter()
                .map(Moment::se)
                .collect::<Vec<_>>();
            let ds = p
                .validation
                .diff
                .iter()
                .map(|r| r.iter().map(Moment::se).collect::<Vec<_>>())
                .collect::<Vec<_>>();
            let strategy_ev = dot(&fit.strategy, &ev);
            validated_max_regret = validated_max_regret.max(peak(&ev) - strategy_ev);
            results.push(json!({
            "seed":p.seed,"training_seed":p.training_seed,
            "frequencies":mass(&p.frequencies),
            "selection_ev":axis(&p.selection_ev),"selection_se":axis(&p.selection_se),
            "response_counts":slots.iter().map(|&i| {
                let trace = &p.validation.traces[i];
                json!({"decisions":trace.decisions,"untrained":trace.untrained})
            }).collect::<Vec<_>>(),
            "ev":axis(&ev),"se":axis(&se),
            "difference_se":slots.iter().map(|&i|axis(&ds[i])).collect::<Vec<_>>(),
            "strategy_ev":strategy_ev,
            "vs_strategy_se":slots.iter().map(|&i|vs_strategy(i,&fit.strategy,&ds)).collect::<Vec<_>>()
        }));
        }
        json!({"method":method,"seed":seed,"training_seed":training_seed,
            "selection_samples":SELECT,"validation_samples":VALIDATE,"representative_indices":menu.representatives,
            "strategy":mass(&fit.strategy),"model_weights":fit.model_weights,"max_regret":fit.max_regret,
            "lower_bound":fit.lower_bound,"validated_max_regret":validated_max_regret,"profiles":results,
            "elapsed_ms":start.elapsed().as_secs_f64()*1000.
        })
    };
    let mut payoffs = profiles
        .iter()
        .map(|p| p.selection_ev.clone())
        .collect::<Vec<_>>();
    let base = solve(&payoffs)?;
    let original = describe(&profiles, &base, "preflop_minimax_regret");
    if !branch_check {
        return Ok((original, None));
    }
    payoffs.extend(alternative.iter().map(|p| p.selection_ev.clone()));
    profiles.extend(alternative);
    let fit = minimax::solve(&payoffs)?;
    let mut check = describe(&profiles, &fit, "preflop_branch_minimax");
    // Both policies must see the same six evaluation environments. Do
    // not compare the old three-profile max with the six-profile max.
    let regret = |row: &[f64]| peak(row) - dot(&base.strategy, row);
    check["baseline_max_regret"] = json!(payoffs.iter().map(|r| regret(r)).fold(0., f64::max));
    check["baseline_validated_max_regret"] = json!(profiles
        .iter()
        .map(|p| {
            regret(
                &p.validation
                    .stats
                    .iter()
                    .map(|v| v.mean)
                    .collect::<Vec<_>>(),
            )
        })
        .fold(0., f64::max));
    Ok((original, Some(check)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(x: f64, y: f64) {
        assert!(
            (x - y).abs() < 2e-9 * (1. + x.abs().max(y.abs())),
            "{x} vs {y}"
        );
    }
    fn certify(ev: &[Vec<f64>]) -> Solution {
        let s = solve(ev).unwrap();
        for weights in [&s.strategy, &s.model_weights] {
            close(weights.iter().sum(), 1.);
            assert!(weights.iter().all(|x| (0.0..=1.0).contains(x)));
        }
        // Two feasible strategies and coincident primal and dual objectives
        // prove optimality independently of the basis enumeration order.
        let mut upper = 0f64;
        let mut lower = f64::INFINITY;
        for (k, v) in ev.iter().enumerate() {
            let gap = peak(v) - dot(v, &s.strategy);
            upper = upper.max(gap);
            if s.model_weights[k] > 1e-8 {
                close(gap, s.max_regret);
            }
        }
        for (i, &prob) in s.strategy.iter().enumerate() {
            let gap: f64 = ev
                .iter()
                .zip(&s.model_weights)
                .map(|(a, w)| w * (peak(a) - a[i]))
                .sum();
            lower = lower.min(gap);
            if prob > 1e-8 {
                close(gap, s.max_regret);
            }
        }
        close(upper, lower);
        close(upper, s.max_regret);
        close(lower, s.lower_bound);
        s
    }

    #[test]
    fn supports_of_one_two_and_three_and_dominated_options() {
        let pure = certify(&[vec![3., 5., 5.], vec![-3., -2., -4.], vec![0., 0., 0.]]);
        assert_eq!(pure.strategy, [0., 1., 0.]);
        let two = certify(&[vec![2., 0., -7.], vec![7., 11., -6.], vec![2., 2., 1.]]);
        close(two.strategy[0], 1. / 3.);
        close(two.strategy[1], 2. / 3.);
        close(two.max_regret, 4. / 3.);
        let three = certify(&[vec![10., 0., 0.], vec![0., 10., 0.], vec![0., 0., 10.]]);
        for x in three.strategy {
            close(x, 1. / 3.);
        }
        close(three.max_regret, 20. / 3.);
    }

    #[test]
    fn both_bounds_hold_on_degenerate_and_random_games() {
        use rand::Rng;
        let mut rng = StdRng::seed_from_u64(4197);
        for n in 2..=7 {
            for g in 0..200 {
                let mut a: Vec<Vec<_>> = (0..3)
                    .map(|_| (0..n).map(|_| rng.gen_range(-8..=12) as f64).collect())
                    .collect();
                if g % 5 == 0 {
                    a[0] = a[1].clone();
                }
                if g % 7 == 0 {
                    a[2].fill(-7.);
                }
                if g % 11 == 0 {
                    for row in &mut a {
                        row[n - 1] = row[0];
                    }
                }
                let x = certify(&a);
                for (i, row) in a.iter_mut().enumerate() {
                    row.reverse();
                    for v in row {
                        *v = *v * 11. + (i * 3) as f64;
                    }
                }
                a.reverse();
                close(certify(&a).max_regret, x.max_regret * 11.);
            }
        }
        assert!(solve(&[vec![0., 0.], vec![1., 1.], vec![f64::NAN, 5.]]).is_err());
        assert!(solve(&[vec![1., 2.], vec![3.], vec![4., 5.]]).is_err());
    }

    #[test]
    fn strategy_error_is_the_error_of_the_actual_paired_differences() {
        let data = [
            [0., 75., -25.],
            [0., 15., 15.],
            [0., -40., -40.],
            [0., 7., 1.],
            [0., 9., 95.],
        ];
        let err = |p: &[f64], i: usize| {
            let mut m = Moment::default();
            for row in &data {
                m.add(row[i] - dot(row, p));
            }
            m.se()
        };
        let errors = (0..3)
            .map(|i| {
                (0..3)
                    .map(|j| {
                        let mut p = [0.; 3];
                        p[j] = 1.;
                        err(&p, i)
                    })
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        for p in [
            [0., 1., 0.],
            [0.1, 0.6, 0.3],
            [0.5, 0., 0.5],
            [1. - 1e-11, 1e-11, 0.],
        ] {
            for i in 0..3 {
                close(vs_strategy(i, &p, &errors), err(&p, i));
            }
        }
    }
}
