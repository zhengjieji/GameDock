//! One deal only. Each seat's likelihood is independent before conditioning
//! on disjoint cards. Neither the sampled holdings nor the runout is retained.
use super::Ranges;

// Dense triangular storage. Both the model pool and each blocker mask are
// traversed in ascending card order.
fn slot(a: usize, b: usize) -> usize {
    debug_assert!(a < b && b < 52);
    b * (b - 1) / 2 + a
}

struct Mass {
    total: f64,
    card: [f64; 52],
    pair: Vec<f64>,
}

impl Mass {
    fn empty() -> Self {
        Self {
            total: 0.,
            card: [0.; 52],
            pair: vec![0.; 52 * 51 / 2],
        }
    }

    // Mass of sets that contain neither a nor b. Sets containing both
    // were subtracted twice, even when those cards came from distinct seats.
    fn compatible(&self, a: usize, b: usize) -> f64 {
        ((self.total - self.card[a]) - (self.card[b] - self.pair[slot(a, b)])).max(0.)
    }
}

struct Opponent {
    seat: usize,
    has_action: bool,
    prior: Mass,
    observed: Mass,
}

impl Opponent {
    fn condition(&mut self, mut blockers: u64) {
        // At most seven other opponents, i.e. 14 cards and 91 pairs.
        // Z is this seat's available mass. A holding can overlap a set of
        // blockers at most twice, so inclusion-exclusion stops at pairs.
        let mut cards = [0; 14];
        let mut pairs = [0; 14 * 13 / 2];
        let (mut n, mut k) = (0, 0);
        let mut z = self.prior.total;
        while blockers != 0 {
            let b = blockers.trailing_zeros() as usize;
            blockers &= blockers - 1;
            z -= self.prior.card[b];
            for &a in &cards[..n] {
                let ix = slot(a, b);
                z += self.prior.pair[ix];
                pairs[k] = ix;
                k += 1;
            }
            cards[n] = b;
            n += 1;
        }
        // Given the other seats, every unblocked holding h contributes
        // prior(h) / Z. Store just the moments of the blocker sets weighted
        // by 1/Z. Reconstruct all holdings once at finish, never per sample.
        debug_assert!(z > 0.);
        let weight = z.recip();
        self.observed.total += weight;
        for &card in &cards[..n] {
            self.observed.card[card] += weight;
        }
        for &pair in &pairs[..k] {
            self.observed.pair[pair] += weight;
        }
    }
}

pub(in crate::search) struct Marginals {
    pool: Vec<[u8; 2]>,
    allowed: u64,
    opponents: Vec<Opponent>,
}

impl Marginals {
    pub(in crate::search) fn new(fit: &Ranges, viewer: usize) -> Self {
        let pool: Vec<_> = fit.pool.iter().map(|h| h.cards).collect();
        let allowed = fit.pool.iter().fold(0, |mask, h| mask | h.mask);
        let mut opponents = Vec::new();
        for seat in (0..fit.seats).filter(|&s| s != viewer) {
            let distribution = fit.active.iter().find(|d| d.seat == seat);
            let mut prior = Mass::empty();
            let mut previous = 0.;
            for (i, &[a, b]) in pool.iter().enumerate() {
                // Use the actual sampling CDF, including tempering and its
                // support floor. No voluntary action means uniform weight.
                let weight = distribution.map_or(1., |d| {
                    let mass = d.cumulative[i] - previous;
                    previous = d.cumulative[i];
                    mass
                });
                let (a, b) = (a as usize, b as usize);
                prior.total += weight;
                prior.card[a] += weight;
                prior.card[b] += weight;
                prior.pair[slot(a, b)] = weight;
            }
            opponents.push(Opponent {
                seat,
                has_action: distribution.is_some(),
                prior,
                observed: Mass::empty(),
            });
        }
        Self {
            pool,
            allowed,
            opponents,
        }
    }

    pub(in crate::search) fn exact(&self) -> bool {
        self.opponents.len() <= 2 || self.opponents.iter().filter(|r| r.has_action).count() <= 1
    }

    /// Supply all seats from one *completed* joint simulation. The viewer
    /// and board were already removed from the candidate pool during fit.
    pub(in crate::search) fn observe(&mut self, cards: &[[u8; 2]]) {
        if self.exact() {
            return;
        }
        // Include folded, all-in and unacted opponents. Ignore an invalid
        // assignment as a whole rather than updating only some of the seats.
        let mut occupied = 0_u64;
        for row in &self.opponents {
            let Some(pair) = cards.get(row.seat) else {
                return;
            };
            for &id in pair {
                if id >= 52 || (self.allowed & !occupied) & (1 << id) == 0 {
                    return;
                }
                occupied |= 1 << id;
            }
        }
        for row in &mut self.opponents {
            let [a, b] = cards[row.seat];
            row.condition(occupied ^ (1 << a) ^ (1 << b));
        }
    }

    pub(in crate::search) fn finish(&self, seat: usize) -> Vec<([u8; 2], f64)> {
        let Some(row) = self.opponents.iter().find(|r| r.seat == seat) else {
            return vec![];
        };
        let blockers = if self.exact() {
            // At most one other seat has action evidence. Once this pair
            // and that seat's cards are fixed, all uniform seats have the
            // same number of disjoint completions for every assignment.
            self.opponents
                .iter()
                .find(|r| r.seat != seat && r.has_action)
                .map(|r| &r.prior)
        } else {
            if row.observed.total == 0. {
                return vec![];
            }
            Some(&row.observed)
        };
        let mut out = Vec::with_capacity(self.pool.len());
        let mut sum = 0.;
        for &cards in &self.pool {
            let [a, b] = cards.map(usize::from);
            let weight = row.prior.pair[slot(a, b)] * blockers.map_or(1., |m| m.compatible(a, b));
            sum += weight;
            out.push((cards, weight));
        }
        debug_assert!(sum > 0.);
        for (_, mass) in &mut out {
            *mass /= sum;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::super::{hands, Capture, Distribution, Ranges};
    use super::Marginals;
    use arena_core::Hand;
    use rand::{rngs::StdRng, RngCore, SeedableRng};
    use std::time::{Duration, Instant};

    // Concentrated, overlapping ranges on the river. The first fourteen
    // cards can all be blocked by the other opponents in a nine-seat deal.
    fn concentrated(seats: usize, acted: &[usize]) -> Ranges {
        let pool = hands(&[45, 46, 47, 48, 49], &[51, 50]);
        let active = acted
            .iter()
            .map(|&seat| {
                let mut sum = 0.;
                let cumulative = pool
                    .iter()
                    .map(|h| {
                        let [a, b] = h.cards;
                        sum += if a < 14 && (seat == 0 || (b as usize + seat) % 3 == 1) {
                            1.
                        } else {
                            0.002
                        };
                        sum
                    })
                    .collect();
                Distribution { seat, cumulative }
            })
            .collect();
        Ranges {
            seats,
            pool,
            active,
            book: crate::book::embedded().unwrap(),
        }
    }

    fn weights(fit: &Ranges, seat: usize) -> Vec<f64> {
        let Some(row) = fit.active.iter().find(|d| d.seat == seat) else {
            return vec![1.; fit.pool.len()];
        };
        let prefix = std::iter::once(0.).chain(row.cumulative.iter().copied());
        row.cumulative
            .iter()
            .zip(prefix)
            .map(|(v, prev)| v - prev)
            .collect()
    }

    fn compare(fit: &Ranges, result: &Marginals, seat: usize, expected: &[f64]) {
        let actual = result.finish(seat);
        assert_eq!(actual.len(), fit.pool.len());
        assert!(actual.windows(2).all(|w| w[0].0 < w[1].0));
        assert!((actual.iter().map(|p| p.1).sum::<f64>() - 1.).abs() < 1e-12);
        let total = expected.iter().sum::<f64>();
        for ((h, p), (&weight, candidate)) in actual.into_iter().zip(expected.iter().zip(&fit.pool))
        {
            assert_eq!(h, candidate.cards);
            assert!(h[0] < h[1] && p >= 0.);
            assert!(
                (p - weight / total).abs() < 1e-12,
                "seat {seat}, {h:?}: {p} vs {}",
                weight / total
            );
        }
    }

    #[test]
    fn no_evidence_is_exactly_uniform_up_to_nine_seats() {
        for seats in 2..=9 {
            let fit = concentrated(seats, &[]);
            let mut result = Marginals::new(&fit, 0);
            assert!(result.exact());
            result.observe(&deal(0));
            assert!(result.finish(0).is_empty() && result.finish(seats).is_empty());
            for seat in 1..seats {
                let range = result.finish(seat);
                assert_eq!(range.len(), 990);
                assert!(range.iter().all(|(h, p)| h[1] < 45 && *p == 1. / 990.));
            }
        }
    }

    #[test]
    fn exact_matches_every_disjoint_pair_including_a_uniform_seat() {
        for (n, acted) in [(3, &[2, 0][..]), (3, &[0]), (9, &[2])] {
            let fit = concentrated(n, acted);
            let result = Marginals::new(&fit, 1);
            assert!(result.exact());
            let left = weights(&fit, 0);
            let right = weights(&fit, 2);
            let mut a = vec![0.; fit.pool.len()];
            let mut b = a.clone();
            // Exhaust all 990 x 990 assignments, summing the two marginals
            // independently. Extra uniform seats have equal multiplicity.
            for (i, x) in fit.pool.iter().enumerate() {
                for (j, y) in fit.pool.iter().enumerate() {
                    if x.mask & y.mask == 0 {
                        let joint = left[i] * right[j];
                        a[i] += joint;
                        b[j] += joint;
                    }
                }
            }
            compare(&fit, &result, 0, &a);
            compare(&fit, &result, 2, &b);
            for seat in 3..n {
                compare(&fit, &result, seat, &a);
            }
        }
        let hu = concentrated(2, &[0]);
        compare(&hu, &Marginals::new(&hu, 1), 0, &weights(&hu, 0));
    }

    fn deal(offset: u8) -> [[u8; 2]; 9] {
        let mut cards = [[0; 2]; 9];
        // Viewer 8. With offset 0, seat 0 faces all fourteen high-weight
        // blockers, split across seven other people in reverse card order.
        cards[8] = [51, 50];
        for i in 0..8 {
            let a = (i * 2 + offset) % 45;
            cards[((i + 1) % 8) as usize] = [(a + 1) % 45, a];
        }
        cards
    }

    // Straightforward Rao-Blackwell reference. Iterate over every holding
    // on every sample and normalize separately before averaging.
    fn direct(fit: &Ranges, viewer: usize, seat: usize, draws: &[[[u8; 2]; 9]]) -> Vec<f64> {
        let prior = weights(fit, seat);
        let mut sum = vec![0.; prior.len()];
        for draw in draws {
            let mut blocked = [false; 52];
            for (i, pair) in draw[..fit.seats].iter().enumerate() {
                if i != viewer && i != seat {
                    for &id in pair {
                        blocked[id as usize] = true;
                    }
                }
            }
            let mut allowed = prior.clone();
            for (mass, candidate) in allowed.iter_mut().zip(&fit.pool) {
                if candidate.cards.iter().any(|&id| blocked[id as usize]) {
                    *mass = 0.;
                }
            }
            let normalizer = allowed.iter().sum::<f64>();
            for (s, mass) in sum.iter_mut().zip(allowed) {
                *s += mass / normalizer;
            }
        }
        sum
    }

    #[test]
    fn multiway_conditioning_includes_cross_seat_blockers_and_normalizes_per_sample() {
        for seats in 4..=9 {
            let fit = concentrated(seats, &[2, 0]);
            let viewer = seats - 1;
            let mut result = Marginals::new(&fit, viewer);
            assert!(!result.exact());
            assert!(result.finish(0).is_empty());
            let mut draws = vec![];
            for offset in [0, 13, 24, 44, 31, 0, 5] {
                let mut draw = deal(offset);
                draw[viewer] = [51, 50];
                result.observe(&draw[..seats]);
                draws.push(draw);
            }
            for seat in 0..viewer {
                compare(&fit, &result, seat, &direct(&fit, viewer, seat, &draws));
            }
        }
    }

    #[test]
    fn ignores_invalid_draws_and_integrates_away_the_target_pair() {
        let fit = concentrated(9, &[5, 2, 0]);
        let mut a = Marginals::new(&fit, 8);
        let mut b = Marginals::new(&fit, 8);
        let mut cards = deal(0);
        a.observe(&cards[..7]);
        for bad in [[0, 20], [50, 51], [40, 45], [10, 10], [255, 52]] {
            cards[0] = bad;
            a.observe(&cards);
        }
        assert!((0..8).all(|seat| a.finish(seat).is_empty()));
        a.observe(&deal(0));
        cards[0] = [20, 33];
        b.observe(&cards);
        assert_eq!(a.finish(0), b.finish(0));
        assert_ne!(a.finish(2), b.finish(2));
        let row = a.finish(0);
        assert!(row.iter().all(|(h, p)| (*p > 0.) == (h[0] >= 14)));
    }

    #[test]
    fn recorded_joint_samples_preserve_rng_and_include_folds_jams_and_unacted_blinds() {
        let mut rng = StdRng::seed_from_u64(613);
        let mut live = Hand::with_rng(vec![100, 90, 75, 20, 30], 0, 2, 5, &mut rng).unwrap();
        live.act(3, "all_in", 0).unwrap();
        live.act(4, "fold", 0).unwrap();
        live.act(0, "call", 0).unwrap();
        let root = live.sample_for(1, &mut rng).unwrap();
        let fit = Ranges::fit(&root, 1, crate::book::embedded().unwrap(), None)
            .unwrap()
            .unwrap();
        assert_eq!(fit.active.len(), 3);
        assert!(!fit.active.iter().any(|r| r.seat == 2));
        let mut result = Marginals::new(&fit, 1);
        let mut draws = vec![];
        let mut dealer = StdRng::seed_from_u64(637);
        let deadline = Instant::now() + Duration::from_secs(2);
        for _ in 0..24 {
            let (mut other, mut policy) = (dealer.clone(), rng.clone());
            let mut cards = [[255; 2]; 9];
            let seen = fit
                .sample(
                    &root,
                    1,
                    &mut dealer,
                    &mut rng,
                    deadline,
                    Some(Capture::Record(&mut cards)),
                )
                .unwrap()
                .unwrap();
            let plain = fit
                .sample(&root, 1, &mut other, &mut policy, deadline, None)
                .unwrap()
                .unwrap();
            assert_eq!(dealer.next_u64(), other.next_u64());
            assert_eq!(rng.next_u64(), policy.next_u64());
            for seat in 0..5 {
                assert_eq!(seen.view(seat), plain.view(seat));
            }
            assert_eq!(cards[1], root.decision(1).unwrap().hole);
            assert_eq!(cards[5..], [[255; 2]; 4]);
            result.observe(&cards);
            draws.push(cards);
        }
        for seat in [0, 2, 3, 4] {
            compare(&fit, &result, seat, &direct(&fit, 1, seat, &draws));
        }
    }
}
