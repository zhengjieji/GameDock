//! Optimize the minimum of the relative gains on every legal integer
//! amount. z=(pot+risk)/(pot+call) is >= 1 throughout the search.
//! On each segment, multiplying utility by z produces a cubic. Its zeros,
//! and zeros of the two individual derivatives, contain every possible
//! interior extremum of the lower envelope.
use super::{Action, Context, Model};

#[derive(Clone, Copy)]
pub(super) struct Cubic(pub(super) [f64; 4]);
impl Cubic {
    pub(super) fn evaluate(self, z: f64) -> f64 {
        let [d, c, b, a] = self.0;
        ((a * z + b) * z + c) * z + d
    }
    pub(super) fn diff(self, other: Self) -> Self {
        Self(std::array::from_fn(|i| self.0[i] - other.0[i]))
    }
    pub(super) fn turn(self) -> Self {
        // z^2 times d(cubic/z)/dz.
        let [d, _, b, a] = self.0;
        Self([-d, 0., b, 2. * a])
    }
    pub(super) fn candidates(self, lo: f64, hi: f64, out: &mut Vec<f64>) {
        // Split at the real roots of the derivative to isolate each sign
        // change. Include every split point (even a tangency).
        let [_, c, b, a] = self.0;
        let mut cuts = [lo, hi, hi, hi];
        let mut size = 2;
        let mut add = |z: f64| {
            if z > lo && z < hi {
                cuts[size] = z;
                size += 1;
            }
        };
        if a == 0. {
            if b != 0. {
                add(-c / (2. * b));
            }
        } else {
            let det = b * b - 3. * a * c;
            if det >= 0. {
                let q = -b - det.sqrt().copysign(b);
                add(q / (3. * a));
                if q != 0. {
                    add(c / q);
                }
            }
        }
        cuts[..size].sort_by(f64::total_cmp);
        out.extend_from_slice(&cuts[..size]);
        for seg in cuts[..size].windows(2) {
            let mut l = seg[0];
            let mut r = seg[1];
            let sign = self.evaluate(l).is_sign_negative();
            if sign == self.evaluate(r).is_sign_negative() {
                continue;
            }
            for _ in 0..55 {
                let m = (l + r) * 0.5;
                if m == l || m == r {
                    break;
                }
                if self.evaluate(m).is_sign_negative() == sign {
                    l = m;
                } else {
                    r = m;
                }
            }
            out.push((l + r) * 0.5);
        }
    }
}
struct Fit([f64; 6]);
impl Fit {
    fn from(x: &Context, weights: &[f64]) -> Self {
        let mut w = weights.iter();
        let mut beta = [0.; 6];
        for value in x.holding {
            for col in &mut beta {
                *col += value * w.next().unwrap();
            }
            for v in x.public {
                beta[0] += value * v * w.next().unwrap();
            }
        }
        for col in &mut beta[1..4] {
            for v in x.public {
                *col += v * w.next().unwrap();
            }
        }
        for v in x.public {
            beta[0] += v * v * w.next().unwrap();
        }
        debug_assert!(w.next().is_none());
        Self(beta)
    }
    fn segment(&self, x: &Context, upper: bool) -> Cubic {
        let [constant, leverage, fraction, jam, square, product] = self.0;
        let a = (x.pot + x.cost) / x.cover;
        let b = x.pot / x.cover;
        let smooth = if upper { jam } else { 0. };
        Cubic([
            square,
            -leverage - 2. * square + b * product,
            constant + leverage + square
                - b * fraction
                - (a + b) * product
                - (5. * b + 4.) * smooth,
            a * (fraction + product + 5. * smooth),
        ])
    }
}
pub(super) struct Surface<'a> {
    x: &'a Context,
    fits: [[Cubic; 2]; 2],
    scale: f64,
    limit: f64,
    bend: f64,
}
impl<'a> Surface<'a> {
    pub(super) fn from(x: &'a Context, model: &Model) -> Self {
        let scale = x.pot + x.cost;
        let fits = [&model.regular, &model.sticky].map(|w| {
            let fit = Fit::from(x, w);
            [fit.segment(x, false), fit.segment(x, true)]
        });
        Self {
            x,
            fits,
            scale,
            limit: (x.pot + x.cover) / scale,
            bend: (x.pot + 0.8 * x.cover) / scale,
        }
    }
    fn z(&self, a: Action) -> f64 {
        (self.x.pot + a.risk(self.x)) / self.scale
    }
    pub(super) fn values(&self, a: Action) -> [f64; 2] {
        if a == Action::Fold {
            return [0.; 2];
        }
        let z = self.z(a);
        self.fits
            .map(|s| s[usize::from(z >= self.bend)].evaluate(z) / z)
    }
    fn score(
        &self,
        action: Action,
        center: [f64; 2],
        reference: f64,
        mix: f64,
        margin: f64,
    ) -> f64 {
        let [a, b] = self.values(action);
        let regular = a - center[0];
        let broad = b - center[1];
        regular + (broad - regular).min(0.) * mix - margin * reference.max(self.z(action))
    }
    pub(super) fn pick(&self, base: Action, bounds: (u64, u64), mix: f64, margin: f64) -> Action {
        let (lo, hi) = bounds;
        let center = self.values(base);
        let reference = self.z(base);
        let mut best = base;
        let mut high = 0.;
        let mut test = |a| {
            let score = self.score(a, center, reference, mix, margin);
            if score > high + 1e-12 {
                best = a;
                high = score;
            }
        };
        test(Action::Fold);
        test(Action::Call);
        let coverage = self.x.bet + (self.x.cover * self.x.bb).round() as u64;
        let last = coverage.clamp(lo, hi);
        let mut totals = vec![lo, last];
        let start = self.z(Action::Raise(lo));
        let mut cuts = [
            start,
            self.bend.clamp(start, self.limit),
            reference.clamp(start, self.limit),
            self.limit,
        ];
        cuts.sort_by(f64::total_cmp);
        let mut roots = Vec::with_capacity(64);
        for window in cuts.windows(2) {
            let (l, h) = (window[0], window[1]);
            if l == h {
                continue;
            }
            let mid = 0.5 * (l + h);
            let mode = usize::from(mid >= self.bend);
            let mut primary = self.fits[0][mode];
            let mut broad = self.fits[1][mode];
            primary.0[1] -= center[0];
            broad.0[1] -= center[1];
            let delta = broad.diff(primary);
            let mut blended = Cubic(std::array::from_fn(|i| primary.0[i] + mix * delta.0[i]));
            if mid > reference {
                primary.0[2] -= margin;
                blended.0[2] -= margin;
            }
            for c in [delta, primary.turn(), blended.turn()] {
                c.candidates(l, h, &mut roots);
            }
        }
        for z in roots {
            let total = self.x.bet + ((z * self.scale - self.x.pot) * self.x.bb).floor() as u64;
            totals.push(total.clamp(lo, last));
            totals.push(total.saturating_add(1).clamp(lo, last));
        }
        totals.sort_unstable();
        totals.dedup();
        for to in totals {
            test(if to == hi {
                Action::AllIn
            } else {
                Action::Raise(to)
            });
        }
        best
    }
}

#[cfg(test)]
mod tests {
    use super::super::soft_terms;
    use super::*;
    use rand::{rngs::StdRng, Rng, SeedableRng};
    #[test]
    fn continuous_formula_matches_every_integer_candidate() {
        let mut rng = StdRng::seed_from_u64(2314071181);
        for _ in 0..512 {
            let cost = rng.gen_range(1..30);
            let cover = rng.gen_range(cost + 1..=450);
            let bet = rng.gen_range(0..18);
            let bb = 1.;
            let ctx = Context {
                pot: rng.gen_range(cost..=70) as f64,
                cost: cost as f64,
                cover: cover as f64,
                bet,
                bb,
                holding: std::array::from_fn(|_| rng.gen_range(-1.5..1.5)),
                public: std::array::from_fn(|_| rng.gen_range(-1.5..1.5)),
            };
            let lo = bet + cost + rng.gen_range(1..22);
            let hi = (bet + cover + rng.gen_range(0..80)).max(lo);
            let weights = Model {
                regular: (0..210).map(|_| rng.gen_range(-0.2..0.2)).collect(),
                sticky: (0..210).map(|_| rng.gen_range(-0.2..0.2)).collect(),
                equity: [[0.; 4]; 169],
            };
            let fit = Surface::from(&ctx, &weights);
            let base = [
                Action::Fold,
                Action::Call,
                Action::Raise(rng.gen_range(lo..=hi)),
                Action::AllIn,
            ][rng.gen_range(0..4)];
            let mix = rng.gen_range(0.0..1.);
            let threshold = rng.gen_range(0.0..0.1);
            let baseline = fit.values(base);
            let risk = fit.z(base);
            let score = |a| {
                if a == base {
                    0.
                } else {
                    fit.score(a, baseline, risk, mix, threshold)
                }
            };
            let selected = fit.pick(base, (lo, hi), mix, threshold);
            let best = score(selected);
            for a in [Action::Fold, Action::Call, Action::AllIn]
                .into_iter()
                .chain((lo..hi).map(Action::Raise))
            {
                assert!(
                    best + 1e-8 >= score(a),
                    "{best} {:?} vs {} {:?}",
                    selected,
                    score(a),
                    a
                );
                if a == Action::Fold {
                    continue;
                }
                let amount = a.risk(&ctx);
                let terms = soft_terms(&ctx, amount);
                for (i, w) in [&weights.regular, &weights.sticky].iter().enumerate() {
                    let direct =
                        terms.iter().zip(w.iter()).map(|(a, b)| a * b).sum::<f64>() * fit.z(a);
                    assert!((direct - fit.values(a)[i]).abs() < 1e-8);
                }
            }
        }
    }
    #[test]
    fn optimum_can_be_between_standard_sizes_at_high_chip_counts() {
        let ctx = Context {
            pot: 40.,
            cost: 10.,
            cover: 100.,
            bet: 1_000_000,
            bb: 1_000_000.,
            holding: [0.; 9],
            public: [0.; 12],
        };
        let optimum = 1.624351;
        let curve = Cubic([0., -optimum * optimum + 3., 2. * optimum, -1.]);
        let surface = Surface {
            x: &ctx,
            fits: [[curve; 2]; 2],
            scale: 50.,
            limit: 2.8,
            bend: 2.4,
        };
        let target = ctx.bet + ((optimum * 50. - 40.) * ctx.bb).round() as u64;
        let picked = surface.pick(Action::Fold, (21_000_000, 101_000_000), 0.5, 0.);
        assert_eq!(picked, Action::Raise(target));
    }
}
