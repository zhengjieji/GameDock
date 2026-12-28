//! A small zero-sum game over a menu of actions and continuation profiles.
//! Only the selection batch enters this LP. The certificate is evaluated
//! on the original regret matrix, independently of the simplex tableau.
use super::{dot, peak, Solution, LIMIT};

const MODELS: usize = 6;
const WIDTH: usize = LIMIT + MODELS + 1;
const EPS: f64 = 1e-13;
const GAP: f64 = 1e-9;

fn distribution(mut weights: Vec<f64>) -> Result<Vec<f64>, String> {
    for x in &mut weights {
        if !x.is_finite() {
            return Err("跨策略求解得到非有限权重".into());
        }
        // Project roundoff at zero back to feasibility. Any material
        // distortion is checked against both players' guarantees below.
        *x = x.max(0.);
    }
    let total = weights.iter().sum::<f64>();
    if total <= 0. || !total.is_finite() {
        return Err("跨策略求解无法归一化权重".into());
    }
    for x in &mut weights {
        *x /= total;
    }
    Ok(weights)
}

// Shift normalized regrets by one to make every entry strictly positive.
// max sum(x) subject to (1 + L)x <= 1, x >= 0. For a distribution p,
// x = p / (1 + max_i (Lp)_i), so maximizing the mass minimizes regret.
// Dual prices y appear in the objective's slack columns. Normalizing x
// and y separately gives the two players' strategies.
fn simplex(loss: &[Vec<f64>]) -> Result<(Vec<f64>, Vec<f64>), String> {
    let m = loss.len();
    let n = loss[0].len();
    let rhs = n + m;
    let mut tableau = [[0.; WIDTH]; MODELS + 1];
    let mut basis = [0; MODELS];
    for (i, row) in loss.iter().enumerate() {
        for (j, v) in row.iter().enumerate() {
            tableau[i][j] = 1. + v;
        }
        basis[i] = n + i;
        tableau[i][basis[i]] = 1.;
        tableau[i][rhs] = 1.;
    }
    tableau[m][..n].fill(-1.);

    // Start with all slacks basic. Bland's least-index rule breaks
    // degenerate ties; a hard cap bounds work even on ill-conditioned input.
    for _ in 0..4096 {
        let Some(j) = (0..rhs).find(|&j| tableau[m][j] < -EPS) else {
            let mut x = vec![0.; n];
            for (i, &b) in basis[..m].iter().enumerate() {
                if b < n {
                    x[b] = tableau[i][rhs];
                }
            }
            return Ok((distribution(x)?, distribution(tableau[m][n..rhs].to_vec())?));
        };
        let ratio = |i: usize| tableau[i][rhs].max(0.) / tableau[i][j];
        let r = (0..m)
            .filter(|&i| tableau[i][j] > EPS)
            .min_by(|&i, &k| ratio(i).total_cmp(&ratio(k)).then(basis[i].cmp(&basis[k])))
            .ok_or("跨策略求解没有可用主元")?;
        let pivot = tableau[r][j];
        for x in &mut tableau[r][..=rhs] {
            *x /= pivot;
        }
        let pivot_row = tableau[r];
        for (i, row) in tableau[..=m].iter_mut().enumerate() {
            if i == r {
                continue;
            }
            let factor = row[j];
            for (v, u) in row[..=rhs].iter_mut().zip(pivot_row) {
                *v -= factor * u;
            }
            row[j] = 0.;
        }
        basis[r] = j;
    }
    Err("跨策略求解未在迭代上限内收敛".into())
}

pub(super) fn solve(ev: &[Vec<f64>]) -> Result<Solution, String> {
    let n = ev.first().map_or(0, Vec::len);
    if !(1..=MODELS).contains(&ev.len())
        || !(2..=LIMIT).contains(&n)
        || ev
            .iter()
            .any(|a| a.len() != n || a.iter().any(|v| !v.is_finite()))
    {
        return Err("跨策略求解需要 1–6 组完整的行动收益".into());
    }
    let mut loss = ev
        .iter()
        .map(|row| {
            let top = peak(row);
            row.iter().map(|v| top - v).collect::<Vec<_>>()
        })
        .collect::<Vec<_>>();
    let scale = loss.iter().map(|a| peak(a)).fold(0., f64::max);
    if !scale.is_finite() {
        return Err("行动收益差超出范围".into());
    }
    if scale > 0. {
        for v in loss.iter_mut().flatten() {
            *v /= scale;
        }
    }
    let (strategy, model_weights) = simplex(&loss)?;
    // Any feasible action mix witnesses an upper bound. Any distribution
    // over profiles bounds the cost of every pure action (hence every mix)
    // from below. Verify both on all entries, including zero-weight ones.
    let upper = loss.iter().map(|r| dot(&strategy, r)).fold(0., f64::max);
    let lower = (0..n)
        .map(|j| {
            loss.iter()
                .zip(&model_weights)
                .map(|(r, w)| r[j] * w)
                .sum::<f64>()
        })
        .fold(f64::INFINITY, f64::min);
    if !upper.is_finite() || !lower.is_finite() || (upper - lower).abs() > GAP {
        return Err("无法验证跨策略求解的上下界".into());
    }
    // The normalized game has costs in [0,1]. Clip a possible last-bit
    // overshoot before converting back to chip units at extreme scales.
    Ok(Solution {
        strategy,
        model_weights,
        max_regret: upper.min(1.) * scale,
        lower_bound: lower.min(upper).min(1.) * scale,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, Rng, SeedableRng};

    fn close(x: f64, y: f64) {
        assert!((x - y).abs() <= 1e-9, "{x} vs {y}");
    }

    fn certify(ev: &[Vec<f64>]) -> Solution {
        let answer = solve(ev).unwrap();
        assert_eq!(answer.strategy.len(), ev[0].len());
        assert_eq!(answer.model_weights.len(), ev.len());
        for weights in [&answer.strategy, &answer.model_weights] {
            close(weights.iter().sum(), 1.);
            assert!(weights.iter().all(|x| (0.0..=1.0).contains(x)));
        }
        let peaks: Vec<_> = ev.iter().map(|a| peak(a)).collect();
        let scale = ev
            .iter()
            .zip(&peaks)
            .flat_map(|(a, h)| a.iter().map(move |v| h - v))
            .fold(0., f64::max);
        let scale = if scale == 0. { 1. } else { scale };
        let rows: Vec<_> = ev
            .iter()
            .zip(&peaks)
            .map(|(a, h)| (h - dot(a, &answer.strategy)) / scale)
            .collect();
        let columns = (0..ev[0].len()).map(|j| {
            ev.iter()
                .zip(&peaks)
                .zip(&answer.model_weights)
                .map(|((a, h), w)| (h - a[j]) * w / scale)
                .sum::<f64>()
        });
        close(answer.max_regret / scale, peak(&rows));
        close(
            answer.lower_bound / scale,
            columns.fold(f64::INFINITY, f64::min),
        );
        assert!(answer.lower_bound <= answer.max_regret);
        close(answer.lower_bound / scale, answer.max_regret / scale);
        answer
    }

    #[test]
    fn six_way_support_is_invariant_under_permutation_and_units() {
        // Loss is d_i on the matching column and zero elsewhere. Both
        // players must equalize all six products d_i * weight_i.
        let costs = [1., 2., 4., 8., 16., 32.];
        let value = 32. / 63.;
        let rows = [3, 2, 0, 5, 4, 1];
        let cols = [5, 3, 1, 4, 0, 2];
        for unit in [1e-280, 1., 1e280] {
            let ev: Vec<_> = rows
                .iter()
                .map(|&i| {
                    let mut row: Vec<_> = cols
                        .iter()
                        .map(|&j| {
                            let base = i as f64;
                            unit * if i == j { base - costs[i] } else { base }
                        })
                        .collect();
                    row.resize(LIMIT, -50. * unit);
                    row
                })
                .collect();
            let answer = certify(&ev);
            close(answer.max_regret / unit, value);
            for j in 0..6 {
                close(answer.strategy[j], value / costs[cols[j]]);
                close(answer.model_weights[j], value / costs[rows[j]]);
            }
            assert!(answer.strategy[6..].iter().all(|&x| x == 0.));
        }
    }

    #[test]
    fn handles_flat_repeated_and_nearly_tied_profiles() {
        for m in 1..=6 {
            let same = certify(&vec![vec![3., -2., 3., 7., 7.]; m]);
            assert_eq!(same.max_regret, 0.);
            assert_eq!(same.strategy[3], 1.);
            assert_eq!(certify(&vec![vec![0.; LIMIT]; m]).max_regret, 0.);
        }
        for d in [1e-2, 1e-8, 1e-12, 1e-15] {
            let a = vec![0., -d, -1., -1.];
            let b = vec![-d, 0., -1., -1.];
            let game = [a.clone(), b.clone(), a.clone(), b.clone(), a, b];
            close(certify(&game).max_regret, d * 0.5);
        }
    }

    #[test]
    fn random_certificates_and_three_profile_enumeration_agree() {
        let mut rng = StdRng::seed_from_u64(0x34_6604);
        for n in [2, 3, 6, 7, 16, LIMIT] {
            for t in 0..48 {
                let mut ev: Vec<Vec<f64>> = (0..MODELS)
                    .map(|_| (0..n).map(|_| rng.gen_range(-40..=40) as f64).collect())
                    .collect();
                if t % 3 == 0 {
                    ev[1] = ev[2].clone();
                }
                if t % 5 == 0 {
                    for row in &mut ev {
                        row[n - 1] = row[0];
                    }
                }
                let all = certify(&ev);
                let three = certify(&ev[..3]);
                let old = super::super::solve(&ev[..3]).unwrap();
                close(three.max_regret, old.max_regret);
                assert!(all.max_regret + 1e-9 >= three.max_regret);
                let second = solve(&ev).unwrap();
                assert_eq!(all.strategy, second.strategy);
                assert_eq!(all.model_weights, second.model_weights);
            }
        }
    }

    #[test]
    fn rejects_bad_shapes_and_nonfinite_losses() {
        for bad in [
            vec![],
            vec![vec![0., 1.]; 7],
            vec![vec![]],
            vec![vec![0.]],
            vec![vec![1.; LIMIT + 1]],
            vec![vec![0., 1.], vec![2., 3., 4.]],
            vec![vec![0., f64::NAN]],
            vec![vec![0., f64::INFINITY]],
            vec![vec![f64::MAX, -f64::MAX]],
        ] {
            assert!(solve(&bad).is_err());
        }
    }
}
