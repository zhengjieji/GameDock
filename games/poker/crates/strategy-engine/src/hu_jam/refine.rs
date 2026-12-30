//! For a no-rake push/fold game, a pure strategy for each hand class except
//! a few mixed classes is often enough. CFR+ suggests the support. The
//! indifference equations determine its frequencies. Never trust the guess:
//! check every class on both sides before using it.
use super::{combos, Matrix, Row, N};

const LIMIT: usize = 8;
type Square = [[f64; LIMIT]; LIMIT];

fn frequencies(mut matrix: Square, mut rhs: [f64; LIMIT], n: usize) -> Option<[f64; LIMIT]> {
    for k in 0..n {
        let pivot = (k..n).max_by(|&a, &b| matrix[a][k].abs().total_cmp(&matrix[b][k].abs()))?;
        if matrix[pivot][k].abs() < 1e-15 {
            return None;
        }
        matrix.swap(k, pivot);
        rhs.swap(k, pivot);
        let row = matrix[k];
        for i in k + 1..n {
            let scale = matrix[i][k] / row[k];
            for (v, &p) in matrix[i][k..n].iter_mut().zip(&row[k..n]) {
                *v -= scale * p;
            }
            rhs[i] -= scale * rhs[k];
        }
    }
    for i in (0..n).rev() {
        let mut b = rhs[i];
        for (m, v) in matrix[i][i + 1..n].iter().zip(&rhs[i + 1..n]) {
            b -= m * v;
        }
        rhs[i] = b / matrix[i][i];
        if !(0.0..=1.0).contains(&rhs[i]) {
            return None;
        }
    }
    Some(rhs)
}

fn support(avg: &Row) -> [usize; N] {
    let mut order = std::array::from_fn(|i| i);
    order.sort_by(|&a, &b| (avg[a] - 0.5).abs().total_cmp(&(avg[b] - 0.5).abs()));
    order
}

pub(super) fn profile(
    m: &Matrix,
    small: f64,
    big: f64,
    stack: f64,
    bb: f64,
    baseline: &(Row, Row),
) -> Option<(Row, Row)> {
    // Work in BB so the acceptance tolerance is independent of chip scale.
    let base: Row = std::array::from_fn(|i| (small + big) / bb * combos(i) as f64 / 1326.);
    let cost: Vec<Row> = (0..N)
        .map(|i| {
            std::array::from_fn(|j| m.prob[i][j] * (big + stack * (1. - 2. * m.equity[i][j])) / bb)
        })
        .collect();
    let gains = |x: &Row, y: &Row| {
        let mut shove = base;
        let mut call = [0.; N];
        for (i, row) in cost.iter().enumerate() {
            for (j, &v) in row.iter().enumerate() {
                shove[i] -= v * y[j];
                call[j] += v * x[i];
            }
        }
        (shove, call)
    };
    let gap = |x: &Row, y: &Row| {
        let (a, b) = gains(x, y);
        a.iter()
            .zip(x)
            .chain(b.iter().zip(y))
            .map(|(&v, &p)| v.max(0.) - v * p)
            .sum::<f64>()
    };
    let raw = gap(&baseline.0, &baseline.1);
    let left = support(&baseline.0);
    let right = support(&baseline.1);
    let mut fixed_x = baseline.0.map(f64::round);
    let mut fixed_y = baseline.1.map(f64::round);
    for n in 0..=LIMIT {
        let (mut x, mut y) = (fixed_x, fixed_y);
        if n > 0 {
            fixed_x[left[n - 1]] = 0.;
            fixed_y[right[n - 1]] = 0.;
            let (a, b) = gains(&fixed_x, &fixed_y);
            let mut matrix = [[0.; LIMIT]; LIMIT];
            let mut transpose = matrix;
            for (i, &si) in left[..n].iter().enumerate() {
                for (j, &sj) in right[..n].iter().enumerate() {
                    matrix[i][j] = cost[si][sj];
                    transpose[j][i] = matrix[i][j];
                }
            }
            let Some(shove) = frequencies(transpose, std::array::from_fn(|i| -b[right[i]]), n)
            else {
                continue;
            };
            let Some(call) = frequencies(matrix, std::array::from_fn(|i| a[left[i]]), n) else {
                continue;
            };
            for i in 0..n {
                x[left[i]] = shove[i];
                y[right[i]] = call[i];
            }
        }
        let residual = gap(&x, &y);
        if residual <= 1e-12 && residual < raw {
            return Some((x, y));
        }
    }
    None
}
