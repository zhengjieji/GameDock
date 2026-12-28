//! Integer street totals for paired rollout batches. A batch always includes
//! the original menu and explicit sizes. The caller supplies fresh common
//! draws for each batch and reserves an independent validation set.
use arena_core::Decision;
use std::collections::BTreeSet;

const ENUMERATE: u64 = 24;
const MAX_POINTS: usize = 48;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Selection {
    /// Additional amounts to include alongside the original menu in validation.
    pub(super) extra: Vec<u64>,
    /// Best fixed raise in the last batch, excluding user-only additions.
    pub(super) benchmark: u64,
    /// Frozen before validation. May coincide with the benchmark.
    pub(super) candidate: u64,
}

pub(super) struct Search {
    fixed: BTreeSet<u64>,
    keep: BTreeSet<u64>,
    points: Vec<u64>,
    limit: u64,
    batches_left: u8,
    selection: Option<Selection>,
}

// Round to the nearest chip without floating point or intermediate overflow.
fn portion(amount: u64, num: u64, den: u64) -> u64 {
    let value = (u128::from(amount) * u128::from(num) + u128::from(den / 2)) / u128::from(den);
    value.min(u128::from(u64::MAX)) as u64
}

impl Search {
    /// caps are bet + remaining stack of each opponent who can act. All
    /// other inputs are full street totals, including the actor's jam at hi.
    pub(super) fn new(
        d: Decision<'_>,
        caps: &[u64],
        fixed: &[u64],
        custom: &[u64],
    ) -> Option<Self> {
        let (lo, hi) = d.full_raise?;
        let legal = |x: &u64| (lo..=hi).contains(x);
        let fixed: BTreeSet<_> = fixed.iter().copied().filter(legal).collect();
        let mut keep = fixed.clone();
        keep.extend(custom.iter().copied().filter(legal));
        if fixed.is_empty() || keep.len() + 2 > MAX_POINTS {
            return None;
        }
        // Any excess over the deepest live opponent comes back uncalled.
        // Even when nobody can cover a minimum raise, lo is still legal.
        let limit = caps.iter().copied().max().unwrap_or(hi).clamp(lo, hi);
        let small = limit - lo < ENUMERATE;
        let mut points = keep.clone();
        points.extend([lo, hi]);
        if small {
            points.extend(lo..=if hi - lo < ENUMERATE { hi } else { limit });
        } else {
            let price = d.bet.saturating_add(d.call);
            let pot = d.pot.saturating_add(d.call);
            let mut add = |x: u64| {
                if points.len() < MAX_POINTS && (lo..=limit).contains(&x) {
                    points.insert(x);
                }
            };
            // Each opponent has their own threshold for a full call. A
            // subsequent full re-raise needs 2*target - price chips in total.
            let stacks: BTreeSet<_> = caps.iter().copied().collect();
            for &cap in &stacks {
                add(cap);
            }
            for &cap in &stacks {
                if cap >= price {
                    add(price + (cap - price) / 2);
                }
            }
            for (num, den) in [
                (1, 4),
                (1, 3),
                (1, 2),
                (2, 3),
                (3, 4),
                (1, 1),
                (5, 4),
                (3, 2),
                (2, 1),
                (3, 1),
            ] {
                add(price.saturating_add(portion(pot, num, den)));
            }
            for (num, den) in [(2, 1), (5, 2), (3, 1), (4, 1)] {
                add(portion(price, num, den));
            }
            for num in [1, 2, 3] {
                add(lo + portion(limit - lo, num, 4));
            }
            for cap in stacks {
                add(cap.saturating_sub(1));
            }
        }
        Some(Self {
            fixed,
            keep,
            points: points.into_iter().collect(),
            limit,
            batches_left: if small { 2 } else { 3 },
            selection: None,
        })
    }

    pub(super) fn points(&self) -> &[u64] {
        &self.points
    }

    pub(super) fn selection(&self) -> Option<Selection> {
        self.selection.clone()
    }

    /// Scores and paired standard errors must be from the same completed
    /// comparisons, indexed in points() order. True requests a new batch.
    pub(super) fn advance(&mut self, means: &[f64], difference_se: &[Vec<f64>]) -> bool {
        let n = self.points.len();
        if self.batches_left == 0
            || means.len() != n
            || difference_se.len() != n
            || means.iter().any(|v| !v.is_finite())
            || difference_se
                .iter()
                .any(|row| row.len() != n || row.iter().any(|se| !se.is_finite() || *se < 0.))
        {
            return false;
        }
        let fixed = |i: &usize| self.fixed.contains(&self.points[*i]);
        let best = (0..n)
            .filter(fixed)
            .min_by(|&i, &j| means[j].total_cmp(&means[i]).then(i.cmp(&j)))
            .expect("fixed actions retained");
        // The extra standard-error margin is a search heuristic. It is
        // not a significance test on adaptively selected amounts.
        let score =
            |i: usize, penalty: f64| (means[i] - means[best]) - penalty * difference_se[i][best];
        let mut ranked: Vec<_> = (0..n).filter(|&i| self.points[i] <= self.limit).collect();
        self.batches_left -= 1;
        let margin = if self.batches_left == 0 { 2. } else { 1. };
        ranked.sort_by(|&i, &j| {
            score(j, margin)
                .total_cmp(&score(i, margin))
                .then(i.cmp(&j))
        });
        if self.batches_left == 0 {
            let benchmark = self.points[best];
            // If the mandatory menu already has a covering bet, another
            // amount that covers every seat offers no additional contest.
            ranked.retain(|&i| {
                self.points[i] < self.limit || self.keep.range(self.limit..).next().is_none()
            });
            let candidate = ranked
                .first()
                .filter(|&&i| score(i, margin) > 0.)
                .map_or(benchmark, |&i| self.points[i]);
            let extra = ranked
                .iter()
                .map(|&i| self.points[i])
                .filter(|x| !self.keep.contains(x))
                .take(2)
                .collect();
            self.selection = Some(Selection {
                extra,
                benchmark,
                candidate,
            });
            return false;
        }

        // Explore the strongest conservative peak and a second region. Keep
        // the raw leader if uncertainty moved it away from the first peak.
        let first = ranked[0];
        let raw = ranked
            .iter()
            .copied()
            .min_by(|&i, &j| means[j].total_cmp(&means[i]).then(i.cmp(&j)))
            .unwrap();
        let second = if raw != first {
            Some(raw)
        } else {
            ranked.iter().copied().find(|i| i.abs_diff(first) > 1)
        };
        let mut next = self.keep.clone();
        for i in [Some(first), second].into_iter().flatten() {
            let center = self.points[i];
            next.insert(center);
            let left = self.points[i.saturating_sub(1)];
            let right = self
                .points
                .get(i + 1)
                .copied()
                .unwrap_or(center)
                .min(self.limit);
            // Bisect each half again, plus a one-chip probe to detect a
            // sharp discontinuity at the full-call or re-raise boundary.
            for (low, high) in [(left, center), (center, right)] {
                for num in [1, 2, 3] {
                    next.insert(low + portion(high - low, num, 4));
                }
            }
            if center > left {
                next.insert(center - 1);
            }
            if center < right {
                next.insert(center + 1);
            }
        }
        self.points = next.into_iter().collect();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spot(hi: u64) -> Decision<'static> {
        Decision {
            hole: [0, 1],
            board: &[],
            opponents: 3,
            bb: 5,
            on_button: false,
            pot: 15,
            stack: hi,
            bet: 0,
            call: 5,
            full_raise: Some((10, hi)),
            all_in: true,
        }
    }

    fn batch(search: &mut Search, ev: impl Fn(u64) -> f64, se: f64) -> bool {
        let points = search.points();
        assert!(points.windows(2).all(|p| p[0] < p[1]));
        assert!(points.len() <= MAX_POINTS);
        let means: Vec<_> = points.iter().copied().map(ev).collect();
        let errors: Vec<Vec<_>> = points
            .iter()
            .map(|x| {
                points
                    .iter()
                    .map(|y| if x == y { 0. } else { se })
                    .collect()
            })
            .collect();
        search.advance(&means, &errors)
    }

    #[test]
    fn initial_sizes_include_price_pot_and_opponent_thresholds() {
        let caps = [700, 213, 53, 1200];
        let fixed = [10, 15, 25, 1000];
        let custom = [11, 55, 121, 121, 1000];
        let mut search = Search::new(spot(1000), &caps, &fixed, &custom).unwrap();
        // Price 5, pot after calling 20. Full re-raise against the 213
        // stack is last possible at 109. At 110 the minimum becomes 215.
        for x in [10, 1000, 53, 213, 700, 109, 13, 20, 25, 35, 45, 65] {
            assert!(search.points().contains(&x), "missing total {x}");
        }
        let swapped = Search::new(spot(1000), &[53, 1200, 213, 700], &fixed, &custom).unwrap();
        assert_eq!(search.points(), swapped.points());
        for r in 0..3 {
            assert!(search.selection().is_none());
            for x in fixed.iter().chain(&custom) {
                assert!(search.points().contains(x));
            }
            assert_eq!(
                batch(&mut search, |x| -(x.abs_diff(109) as f64), 0.1),
                r < 2
            );
        }
        let choice = search.selection().unwrap();
        assert_eq!(choice.candidate, 109);
        assert_eq!(choice.benchmark, 25);
        assert!(choice.extra.contains(&109) && choice.extra.len() <= 2);
        assert!(choice
            .extra
            .iter()
            .all(|x| !custom.contains(x) && !fixed.contains(x)));
    }

    #[test]
    fn wide_search_can_refine_to_an_unlisted_chip() {
        let mut search = Search::new(spot(120), &[120], &[10, 15, 25, 120], &[]).unwrap();
        assert!(!search.points().contains(&37));
        for r in 0..3 {
            assert_eq!(
                batch(&mut search, |x| -(x.abs_diff(37) as f64).powi(2), 0.),
                r < 2
            );
        }
        let choice = search.selection().unwrap();
        assert_eq!(choice.candidate, 37);
        assert!(choice.extra.contains(&37));
    }

    #[test]
    fn enumerate_24_then_decide_only_on_the_new_batch_with_paired_errors() {
        for (se, winner) in [(0.5, 17), (1., 20), (3., 20)] {
            let mut search = Search::new(spot(33), &[50], &[10, 20, 33], &[17]).unwrap();
            assert_eq!(search.points(), &(10..=33).collect::<Vec<_>>());
            assert!(batch(&mut search, |x| if x == 10 { 1000. } else { 0. }, 0.));
            assert!(!batch(
                &mut search,
                |x| match x {
                    17 => 12.,
                    20 => 10.,
                    _ => 0.,
                },
                se
            ));
            let choice = search.selection().unwrap();
            assert_eq!((choice.candidate, choice.benchmark), (winner, 20));
            assert!(!choice.extra.contains(&17));
        }
    }

    #[test]
    fn short_and_overcovering_stacks_do_not_create_equivalent_challenges() {
        let mut no_raise = spot(9);
        no_raise.full_raise = None;
        assert!(Search::new(no_raise, &[50], &[9], &[]).is_none());
        for (hi, cap) in [(10, 50), (1000, 7), (1000, 10)] {
            let mut search = Search::new(spot(hi), &[cap], &[10, hi], &[]).unwrap();
            assert!(search.points().iter().all(|x| [10, hi].contains(x)));
            assert!(batch(&mut search, |_| 0., 0.));
            assert!(!batch(&mut search, |_| 0., 0.));
            let choice = search.selection().unwrap();
            assert_eq!((choice.benchmark, choice.candidate), (10, 10));
            assert!(choice.extra.is_empty());
        }
        let mut search = Search::new(spot(1000), &[35, 57], &[10, 25, 1000], &[102]).unwrap();
        for r in 0..3 {
            assert!(search.points().contains(&102) && search.points().contains(&1000));
            assert!(search
                .points()
                .iter()
                .all(|&x| x <= 57 || x == 102 || x == 1000));
            assert_eq!(batch(&mut search, |x| x.min(57) as f64, 0.), r < 2);
        }
        let choice = search.selection().unwrap();
        assert_eq!((choice.benchmark, choice.candidate), (1000, 1000));
        assert!(choice.extra.iter().all(|&x| x < 57));
    }

    #[test]
    fn postflop_price_zero_and_maximum_integer_stacks_are_bounded() {
        let mut d = spot(u64::MAX);
        d.board = &[2, 3, 4, 5, 6];
        d.call = 0;
        d.pot = u64::MAX - 1;
        let caps = [11, 34, 52, 77, 90, 300, 502, u64::MAX];
        let fixed = [10, 12, 15, 50, u64::MAX];
        let custom = [32, 42, 49, 57, 98, 103, 205, 700];
        let mut search = Search::new(d, &caps, &fixed, &custom).unwrap();
        assert!(search.points().contains(&(u64::MAX / 2)));
        for r in 0..3 {
            assert!(search.points().iter().all(|&x| x >= 10));
            assert_eq!(batch(&mut search, |x| x as f64, 0.), r < 2);
        }
        assert_eq!(search.selection().unwrap().benchmark, u64::MAX);
    }
}
