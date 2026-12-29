use super::schema::*;
use arena_core::hand_rank;
use rand::{rngs::StdRng, Rng, SeedableRng};

const WIDTHS: [f64; 10] = [0.02, 0.035, 0.055, 0.085, 0.13, 0.2, 0.32, 0.5, 0.7, 1.0];
const SEED: u64 = 0x8575_0452_2347;
const THREADS: usize = 8;
const MAX_OPP: usize = 4;
type Grid = [[f64; MAX_OPP]; WIDTHS.len()];
type Cards = [u8; 2];

pub struct Equity {
    pub percentile: f64,
    pub suited: bool,
    pub pair: bool,
    curve: Grid,
}
impl Equity {
    pub fn against(&self, width: f64, opponents: usize) -> f64 {
        let k = opponents.min(MAX_OPP) - 1;
        let j = WIDTHS.partition_point(|&w| w < width).min(WIDTHS.len() - 1);
        let mut value = self.curve[j][k];
        if j > 0 {
            let f = (WIDTHS[j] - width) / (WIDTHS[j] - WIDTHS[j - 1]);
            value += (self.curve[j - 1][k] - value) * f;
        }
        // At more than four opponents extrapolate by preserving equity
        // relative to an equal share. This is a stated approximation.
        value * (k + 2) as f64 / (opponents + 1) as f64
    }
}

fn mask([a, b]: Cards) -> u64 {
    (1u64 << a) | (1u64 << b)
}

// Sampling hole cards before the board avoids favoring runouts that block
// high-frequency holdings. Every sample uses disjoint physical cards.
fn equity(hero: Cards, opponents: usize, range: &[Cards], rng: &mut StdRng, samples: usize) -> f64 {
    let mut score = 0.;
    let hole = mask(hero);
    let mut other = [[0; 2]; MAX_OPP];
    let mut seven = [0; 7];
    'deal: for _ in 0..samples {
        let mut dead = hole;
        for pair in &mut other[..opponents] {
            loop {
                let c = range[rng.gen_range(0..range.len())];
                let m = mask(c);
                if dead & m == 0 {
                    *pair = c;
                    dead |= m;
                    break;
                }
            }
        }
        for card in &mut seven[..5] {
            loop {
                let c = rng.gen_range(0..52u8);
                if dead & (1 << c) == 0 {
                    *card = c;
                    dead |= 1 << c;
                    break;
                }
            }
        }
        seven[5..].copy_from_slice(&hero);
        let rank = hand_rank(&seven).unwrap();
        let mut winners = 1;
        for pair in &other[..opponents] {
            seven[5..].copy_from_slice(pair);
            let their = hand_rank(&seven).unwrap();
            if their > rank {
                continue 'deal;
            }
            winners += usize::from(their == rank);
        }
        score += 1. / winners as f64;
    }
    score / samples as f64
}

fn parallel<T: Send>(f: impl Fn(usize) -> T + Sync) -> Vec<T> {
    std::thread::scope(|scope| {
        let f = &f;
        let jobs = (0..THREADS)
            .map(|t| {
                scope.spawn(move || {
                    (t * CLASSES / THREADS..(t + 1) * CLASSES / THREADS)
                        .map(f)
                        .collect::<Vec<_>>()
                })
            })
            .collect::<Vec<_>>();
        jobs.into_iter().flat_map(|j| j.join().unwrap()).collect()
    })
}

pub fn train() -> Vec<Equity> {
    let mut all: Vec<_> = (0..52).flat_map(|a| (0..a).map(move |b| [a, b])).collect();
    let mut representatives = [[0; 2]; CLASSES];
    for &c in &all {
        representatives[class(c)] = c;
    }
    let scores = parallel(|i| {
        let mut rng = StdRng::seed_from_u64(SEED + i as u64);
        let h = representatives[i];
        let hu = equity(h, 1, &all, &mut rng, 4 * SAMPLES);
        let multi = equity(h, 3, &all, &mut rng, 4 * SAMPLES);
        0.65 * hu + 0.35 * multi
    });
    all.sort_by(|&a, &b| scores[class(b)].total_cmp(&scores[class(a)]));
    let mut ranges = Vec::new();
    for width in WIDTHS {
        let last = all[(width * all.len() as f64).ceil() as usize - 1];
        let limit = all.iter().rposition(|&c| class(c) == class(last)).unwrap() + 1;
        // Even after hero + 3 opponents, the strongest range contains
        // compatible holdings. Verify this invariant via the top five pairs.
        let range = &all[..limit];
        assert!(
            (8..=12)
                .filter(|r| range.contains(&[4 * r + 1, 4 * r]))
                .count()
                >= 4
        );
        ranges.push(range);
    }
    parallel(|i| {
        let hero = representatives[i];
        let mut rng = StdRng::seed_from_u64(SEED + 10000 + i as u64);
        let mut curve = [[0.; MAX_OPP]; WIDTHS.len()];
        for (row, range) in curve.iter_mut().zip(&ranges) {
            for (j, v) in row.iter_mut().enumerate() {
                *v = equity(hero, j + 1, range, &mut rng, SAMPLES);
            }
        }
        let first = all.iter().position(|&h| class(h) == i).unwrap();
        let end = all.iter().rposition(|&h| class(h) == i).unwrap() + 1;
        Equity {
            percentile: (first + end) as f64 / (2. * all.len() as f64),
            suited: hero[0] % 4 == hero[1] % 4,
            pair: hero[0] / 4 == hero[1] / 4,
            curve,
        }
    })
}
