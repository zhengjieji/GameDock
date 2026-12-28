//! Deal a single seat from per-combination preflop class weights.
//! The table is independent of the board and of other seats' cards.
use rand::Rng;

const CLASSES: usize = 169;
const DECK: u64 = (1 << 52) - 1;
const ONE: u64 = 1 << 53;
const MASK: u64 = (ONE << 1) - 1;
const ATTEMPTS: usize = 12;

const COUNTS: [u8; CLASSES] = {
    let mut counts = [0; CLASSES];
    let mut i = 0;
    while i < CLASSES {
        counts[i] = if i / 13 == i % 13 {
            6
        } else if i / 13 < i % 13 {
            4
        } else {
            12
        };
        i += 1;
    }
    counts
};

/// One Walker alias column per hand class, plus the original weights so
/// blocking even the entire high-mass part never erases a tiny live range.
/// There are no per-combination tables or heap allocations.
#[derive(Clone)]
pub struct HoleProposal {
    columns: [u64; CLASSES],
    weights: [f64; CLASSES],
    uniform: bool,
}

#[inline]
const fn cards(k: usize, ticket: u8) -> [u8; 2] {
    let a = (12 - k / 13) as u8 * 4;
    let b = (12 - k % 13) as u8 * 4;
    if a == b {
        const PAIRS: [[u8; 2]; 6] = [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]];
        let [x, y] = PAIRS[(ticket % 6) as usize];
        [a + x, b + y]
    } else if a > b {
        let suit = ticket & 3;
        [b + suit, a + suit]
    } else {
        let x = ticket / 3;
        let y = ticket % 3;
        [a + x, b + y + (y >= x) as u8]
    }
}

// Each ticket maps to a concrete pair of cards independent of the
// distribution. Avoid a second branch on the hand class on every retry.
static PAIRS_BY_TICKET: [[[u8; 2]; 12]; CLASSES] = {
    let mut result = [[[0; 2]; 12]; CLASSES];
    let mut i = 0;
    while i < CLASSES * 12 {
        result[i / 12][i % 12] = cards(i / 12, (i % 12) as u8);
        i += 1;
    }
    result
};

#[inline]
fn available([a, b]: [u8; 2], blocked: u64) -> bool {
    blocked & ((1 << a) | (1 << b)) == 0
}

fn remaining(blocked: u64) -> [u8; CLASSES] {
    let mut counts = [0; CLASSES];
    let suits: [u8; 13] = std::array::from_fn(|i| ((!blocked >> (4 * (12 - i))) & 15) as u8);
    for (i, &a) in suits.iter().enumerate() {
        let n = a.count_ones() as u8;
        counts[i * 13 + i] = [0, 0, 1, 3, 6][n as usize];
        for j in i + 1..13 {
            let b = suits[j];
            let same = (a & b).count_ones() as u8;
            counts[i * 13 + j] = same;
            counts[j * 13 + i] = n * b.count_ones() as u8 - same;
        }
    }
    counts
}

impl HoleProposal {
    /// Each entry is the weight of *each* concrete holding in that class,
    /// in [crate::book::class] order. At least one weight must be positive.
    pub fn new(weights: &[f64; CLASSES]) -> Result<Self, String> {
        let mut max = 0.0_f64;
        let mut uniform = true;
        for &w in weights {
            if !w.is_finite() || w < 0. {
                return Err("底牌权重必须为有限非负数".into());
            }
            max = max.max(w);
            uniform &= w == weights[0];
        }
        if max == 0. {
            return Err("底牌权重不能全为零".into());
        }
        let mut columns = [ONE; CLASSES];
        if !uniform {
            // Scale BEFORE multiplying by the combination count. Even an
            // all-subnormal input has a representable, nonzero total.
            let scale = 1. / max.max(f64::MIN_POSITIVE);
            let mut mass = [0.; CLASSES];
            let mut total = 0.;
            for k in 0..CLASSES {
                mass[k] = weights[k] * scale * f64::from(COUNTS[k]);
                total += mass[k];
            }
            let unit = total / CLASSES as f64;
            let quantum = ONE as f64 / unit;
            // A single work array holds both stacks. A column left over
            // after balancing already has a full acceptance threshold.
            let mut slots = [0u8; CLASSES];
            let (mut small, mut large) = (0, CLASSES);
            for (k, &v) in mass.iter().enumerate() {
                if v < unit {
                    slots[small] = k as u8;
                    small += 1;
                } else {
                    large -= 1;
                    slots[large] = k as u8;
                }
            }
            while small > 0 && large < CLASSES {
                small -= 1;
                let a = slots[small] as usize;
                let b = slots[large] as usize;
                let threshold = (mass[a] * quantum) as u64;
                columns[a] = ((b as u64) << 54) | threshold.min(ONE);
                mass[b] -= unit - mass[a];
                if mass[b] < unit {
                    slots[small] = b as u8;
                    small += 1;
                    large += 1;
                }
            }
        }
        Ok(Self {
            columns,
            weights: *weights,
            uniform,
        })
    }

    /// True only when every combination starts with the same positive weight.
    pub fn is_uniform(&self) -> bool {
        self.uniform
    }

    /// Sample two increasing card numbers, excluding the low 52 bits of
    /// `blocked`. Returns None only if no positive-weight holding survives.
    #[inline]
    pub fn sample(&self, blocked: u64, rng: &mut impl Rng) -> Option<[u8; 2]> {
        let free = DECK & !blocked;
        if free & free.wrapping_sub(1) == 0 {
            return None;
        }
        for _ in 0..ATTEMPTS {
            let word = rng.gen::<u64>();
            let pair = if self.uniform {
                // 52 * 51 equally likely ordered choices before sorting.
                const N: u32 = 52 * 51;
                let x = word as u32;
                if x >= u32::MAX / N * N {
                    continue;
                }
                let i = x % N;
                let a = (i / 51) as u8;
                let b = (i % 51) as u8;
                if b < a {
                    [b, a]
                } else {
                    [a, b + 1]
                }
            } else {
                // 11 bits give 169 * 12 equally likely tickets, rejecting
                // the last 20. The other 53 bits form an independent coin.
                // Twelve tickets split evenly over 6, 4 or 12 suit pairs
                // regardless of which column wins the coin flip.
                let ticket = (word & 2047) as usize;
                if ticket >= CLASSES * 12 {
                    continue;
                }
                let k = ticket / 12;
                let entry = self.columns[k];
                let picked = if (word >> 11) < (entry & MASK) {
                    k
                } else {
                    (entry >> 54) as usize
                };
                PAIRS_BY_TICKET[picked][ticket % 12]
            };
            if available(pair, blocked) {
                return Some(pair);
            }
        }
        self.conditional(blocked, rng)
    }

    // The rejection phase and this direct draw have the same conditional
    // law. Recompute live mass from the original weights, never by
    // subtracting nearly equal totals. Enumerate suits of one class only.
    #[cold]
    fn conditional(&self, blocked: u64, rng: &mut impl Rng) -> Option<[u8; 2]> {
        let counts = remaining(blocked);
        let mut top = 0.0_f64;
        for (k, &n) in counts.iter().enumerate() {
            if n > 0 {
                top = top.max(self.weights[k]);
            }
        }
        if top == 0. {
            return None;
        }
        let scale = 1. / top.max(f64::MIN_POSITIVE);
        let mass = |k: usize| {
            // Zero the blocked classes before rescaling: a blocked weight
            // can be arbitrarily large relative to the surviving ones.
            if counts[k] == 0 {
                0.
            } else {
                self.weights[k] * scale * f64::from(counts[k])
            }
        };
        let total: f64 = (0..CLASSES).map(mass).sum();
        let mut x = rng.gen::<f64>() * total;
        let mut selected = 0;
        for k in 0..CLASSES {
            let w = mass(k);
            if w > 0. {
                selected = k;
                if x < w {
                    break;
                }
                x -= w;
            }
        }
        let ordinal = rng.gen_range(0..counts[selected]);
        (0..COUNTS[selected])
            .map(|i| cards(selected, i))
            .filter(|&p| available(p, blocked))
            .nth(ordinal as usize)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::book::class;
    use rand::{rngs::StdRng, SeedableRng};

    fn all_hands() -> impl Iterator<Item = [u8; 2]> {
        (0..52).flat_map(|a| (a + 1..52).map(move |b| [a, b]))
    }

    fn weights() -> [f64; CLASSES] {
        let mut w = [0.; CLASSES];
        w[class([48, 49])] = 3.;
        w[class([44, 45])] = 4.;
        w[class([48, 44])] = 8.;
        w[class([48, 45])] = 1.;
        w
    }

    #[test]
    fn tickets_and_dead_card_counts_match_every_concrete_hand() {
        let mut seen = [[0; 52]; 52];
        for k in 0..CLASSES {
            for t in 0..12 {
                let [a, b] = cards(k, t);
                assert!(a < b && b < 52);
                assert_eq!(class([a, b]), k);
                seen[a as usize][b as usize] += 1;
            }
        }
        for [a, b] in all_hands() {
            assert_eq!(seen[a as usize][b as usize], 12 / COUNTS[class([a, b])]);
        }
        let mut rng = StdRng::seed_from_u64(340);
        let masks = [0, DECK, !DECK]
            .into_iter()
            .chain((0..256).map(|_| rng.gen::<u64>()));
        for blocked in masks {
            let mut oracle = [0; CLASSES];
            for [a, b] in all_hands() {
                if (blocked >> a) & 1 == 0 && (blocked >> b) & 1 == 0 {
                    oracle[class([a, b])] += 1;
                }
            }
            assert_eq!(remaining(blocked), oracle);
        }
    }

    #[test]
    fn packed_alias_mass_matches_expansion_including_sparse_ranges() {
        let mut rng = StdRng::seed_from_u64(35);
        for sparse in [1, 2, 3, 10, 40, 120, CLASSES] {
            for _ in 0..12 {
                let mut input = [0.; CLASSES];
                for i in 0..sparse {
                    input[(i * 37 + 18) % CLASSES] = rng.gen_range(0.1..10.);
                }
                let q = HoleProposal::new(&input).unwrap();
                assert!(!q.is_uniform());
                let mut observed = [0.; CLASSES];
                for (k, &word) in q.columns.iter().enumerate() {
                    let p = (word & MASK) as f64 / ONE as f64;
                    observed[k] += p;
                    observed[(word >> 54) as usize] += 1. - p;
                }
                let total: f64 = all_hands().map(|pair| input[class(pair)]).sum();
                for k in 0..CLASSES {
                    let expected = input[k] * f64::from(COUNTS[k]) / total;
                    assert!((observed[k] / CLASSES as f64 - expected).abs() < 2e-14);
                    if input[k] == 0. {
                        assert_eq!(observed[k], 0.);
                    }
                }
            }
        }
    }

    fn compare_draws(input: [f64; CLASSES], blocked: u64, seed: u64) {
        let mut rng = StdRng::seed_from_u64(seed);
        let q = HoleProposal::new(&input).unwrap();
        let mut counts = [[0u32; 52]; 52];
        const N: usize = 80_000;
        for _ in 0..N {
            let [a, b] = q.sample(blocked, &mut rng).unwrap();
            assert!(a < b);
            assert_eq!((blocked >> a) & 1 | (blocked >> b) & 1, 0);
            counts[a as usize][b as usize] += 1;
        }
        let live = |p: [u8; 2]| {
            if available(p, blocked) {
                input[class(p)]
            } else {
                0.
            }
        };
        let total = all_hands().map(live).sum::<f64>();
        for [a, b] in all_hands() {
            let p = live([a, b]) / total;
            let freq = counts[a as usize][b as usize] as f64;
            let expected = p * N as f64;
            assert!((freq - expected).abs() <= 7. * (expected * (1. - p)).sqrt() + 1.);
            if p == 0. {
                assert_eq!(freq, 0.);
            }
        }
    }

    #[test]
    fn conditional_distribution_keeps_pair_suited_and_offsuit_weights() {
        let blocked = (1 << 48) | (1 << 45);
        compare_draws(weights(), blocked, 567);
        compare_draws([1.; CLASSES], DECK ^ 0x37, 359);
        compare_draws([1.; CLASSES], blocked, 225);
        // Every fast draw hits the blocked giant class. The direct
        // sampler must retain the original distribution of the rest.
        let mut w = weights().map(|x| x * f64::from_bits(1));
        w[class([0, 1])] = f64::MAX;
        compare_draws(w, blocked | 0b1111, 231);
    }

    #[test]
    fn rejects_bad_weights_and_never_invents_an_unblocked_range() {
        for bad in [f64::INFINITY, f64::NEG_INFINITY, f64::NAN, -1.] {
            let mut w = [1.; CLASSES];
            w[51] = bad;
            assert!(HoleProposal::new(&w).is_err());
        }
        assert!(HoleProposal::new(&[0.; CLASSES]).is_err());
        let mut rng = StdRng::seed_from_u64(19);
        let uniform = HoleProposal::new(&[f64::MAX; CLASSES]).unwrap();
        assert!(uniform.is_uniform());
        assert_eq!(uniform.sample(u64::MAX, &mut rng), None);
        assert_eq!(uniform.sample(DECK ^ 1, &mut rng), None);
        assert_eq!(uniform.sample(!3, &mut rng), Some([0, 1]));
        let mut w = [0.; CLASSES];
        w[0] = f64::from_bits(1);
        let q = HoleProposal::new(&w).unwrap();
        assert!(!q.is_uniform());
        assert_eq!(q.sample(7 << 48, &mut rng), None);
        assert_eq!(q.sample(3 << 48, &mut rng), Some([50, 51]));
        assert_eq!(q.sample(!3, &mut rng), None);
    }

    #[test]
    #[ignore = "short local sampler timing"]
    fn hole_proposal_timing() {
        use std::{hint::black_box, time::Instant};
        let mut rng = StdRng::seed_from_u64(66);
        let w = std::array::from_fn(|_| rng.gen_range(0.02..1.));
        let start = Instant::now();
        for _ in 0..20_000 {
            black_box(HoleProposal::new(black_box(&w)).unwrap());
        }
        println!(
            "{} bytes, {:.1} ns/build",
            std::mem::size_of::<HoleProposal>(),
            start.elapsed().as_secs_f64() * 1e9 / 20_000.
        );
        for (input, mask) in [
            (w, 0),
            (w, 0x4110000421002),
            (w, 0x7330000f71002),
            ([1.; CLASSES], 0x4110000421002),
        ] {
            let proposal = HoleProposal::new(&input).unwrap();
            let start = Instant::now();
            for _ in 0..500_000 {
                black_box(proposal.sample(black_box(mask), &mut rng).unwrap());
            }
            println!(
                "uniform={} blocked={} {:.1} ns/hand",
                proposal.is_uniform(),
                mask.count_ones(),
                start.elapsed().as_secs_f64() * 1e9 / 500_000.
            );
        }
    }
}
