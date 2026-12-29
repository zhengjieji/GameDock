//! Factor a responder's legal menu into binary decisions without
//! removing actions. In particular a very costly shove no longer
//! determines the learning rate for calling versus folding.
use super::{Cell, Mass};

impl Cell {
    /// The last move (all-in) competes with continuing to the smaller
    /// menu. With four legal actions an ordinary raise competes with
    /// fold/call and the last decision is call versus fold. No card,
    /// chip or public action changes until one leaf is selected.
    pub(super) fn nested(&self) -> Mass {
        let n = self.n as usize;
        debug_assert!(self.separate && (3..=4).contains(&n));
        if self.scale == [0.; 3] {
            return self.prior;
        }
        let mut p = [0.; 4];
        p[0] = 1.;
        let mut smaller = self.prior[0] + 0.01;
        for j in 1..n {
            let this = self.prior[j] + 0.01;
            let square = self.scale[j - 1];
            let z = if square > 0. {
                2. * self.regret[j - 1] / square.sqrt()
            } else {
                0.
            };
            // Separate the two numerators rather than subtracting the
            // rare arm from one. Both exponents are nonpositive.
            let a = smaller * (-z.max(0.)).exp();
            let b = this * z.min(0.).exp();
            let keep = a / (a + b);
            for x in &mut p[..j] {
                *x *= keep;
            }
            p[j] = b / (a + b);
            smaller += this;
        }
        p
    }

    /// Compare one action with the conditional mixture below it on
    /// the *same* deal. The outer gate is the same player's decision,
    /// so do not multiply the counterfactual update by its reach.
    pub(super) fn update_nested(&mut self, p: Mass, value: Mass, weight: f64) {
        let mut mass = p[0];
        let mut lower = value[0];
        for j in 1..self.n as usize {
            let diff = weight * (value[j] - lower);
            self.regret[j - 1] += diff;
            self.scale[j - 1] += diff * diff;
            mass += p[j];
            // Before the very first update a chart can put all its
            // mass on a later action. Use the conditional smoothed
            // reference (uniform if all entries are zero) in that case.
            let conditional = if mass > 0. {
                p[j] / mass
            } else {
                1. / (j + 1) as f64
            };
            lower += (value[j] - lower) * conditional;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cell(n: u8) -> Cell {
        Cell {
            n,
            separate: true,
            prior: if n == 4 {
                [0.7, 0.2, 0.1, 0.]
            } else {
                [0.7, 0.3, 0., 0.]
            },
            ..Default::default()
        }
    }

    #[test]
    fn an_unrelated_all_in_cannot_change_conditional_fold_call_odds() {
        for n in [3, 4] {
            let solve = |shove: f64, units: f64| {
                let mut c = cell(n);
                for i in 0..36 {
                    let mut value = [100., 101., 100., 0.];
                    value[n as usize - 1] = if i % 2 == 0 { shove } else { 0. };
                    c.update_nested(c.strategy(), value.map(|v| v * units), 0.5);
                }
                c.strategy()
            };
            let odds = |p: Mass| p[1] / (p[0] + p[1]);
            let base = solve(2., 1.);
            assert!(odds(base) > 0.999);
            for (shove, units) in [(2000., 1.), (1e9, 1.), (2000., 100.)] {
                let p = solve(shove, units);
                assert!((odds(base) - odds(p)).abs() < 1e-12);
                assert!((p.iter().sum::<f64>() - 1.).abs() < 1e-12);
                assert!(p[n as usize..].iter().all(|v| *v == 0.));
            }
        }
    }

    #[test]
    fn each_comparison_uses_the_conditional_distribution_and_own_scale() {
        let mut c = cell(4);
        let p = [0.25, 0.25, 0.25, 0.25];
        c.update_nested(p, [2., 4., 9., 7.], 0.5);
        assert_eq!(c.regret, [1., 3., 1., 0.]);
        assert_eq!(c.scale, [1., 9., 1.]);
        let mut flat = cell(4);
        flat.update_nested(p, [4.; 4], 1.);
        assert_eq!(flat.strategy(), flat.prior);
        flat.prior = [0., 0., 0., 1.];
        flat.update_nested(flat.strategy(), [2., 4., 9., 7.], 0.5);
        assert_eq!(flat.regret, c.regret);
        assert!(flat.strategy().iter().all(|x| *x > 0. && x.is_finite()));
    }

    #[test]
    fn repeated_money_losing_calls_must_converge_to_folds() {
        let mut c = cell(4);
        c.prior = [0., 0., 0., 1.];
        for _ in 0..64 {
            c.update_nested(c.strategy(), [51., 50., 38., 0.], 1.);
        }
        assert!(c.strategy()[0] > 0.999);
    }
}
