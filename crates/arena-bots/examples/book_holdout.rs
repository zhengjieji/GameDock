//! Holdout comparison, blocked by deal and policy stream. The original and
//! large experiments cross pre/postflop policies. A separate untouched sample
//! compares the shipped hybrid dispatch with three complete alternatives.
use arena_bots::{book, choose_with_rng};
use arena_core::{Hand, Stakes};
use rand::{rngs::StdRng, seq::SliceRandom, Rng, SeedableRng};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

const SEEDS: [u64; 3] = [0x26a5_6941, 0x8112_b7ac, 0xbe95_a6c1];
// Independent follow-up for 7–9 players. Never pool the exploratory and
// follow-up samples or select a policy on the follow-up observations.
const LARGE_SEEDS: [u64; 3] = [0x671b_bd51, 0x08a1_7137, 0xff62_74a2];
const HYBRID_SEEDS: [u64; 3] = [0xa458_9716, 0x7415_a18b, 0x965c_c45d];
const HYBRID_ARMS: [&str; 4] = ["steady", "book", "tight", "hybrid"];
const HYBRID_EFFECTS: [&str; 6] = [
    "hybrid_minus_steady",
    "hybrid_minus_book",
    "hybrid_minus_tight",
    "book_minus_steady",
    "book_minus_tight",
    "steady_minus_tight",
];
const BOOT_SEED: u64 = 0x85dd_8390;
const REPS: usize = 2000;
const ACTIONS: [&str; 5] = ["fold", "check", "call", "raise_to", "all_in"];
const ARMS: [&str; 4] = ["steady", "pre_only", "post_only", "book"];
const EFFECTS: [&str; 6] = [
    "pre_only",
    "post_only",
    "full",
    "pre_given_book_post",
    "post_given_book_pre",
    "interaction",
];

#[derive(Clone, Copy)]
struct Scenario {
    name: &'static str,
    stakes: Stakes,
    depths: [u64; 4],
    policies: [&'static str; 4],
}
const CASES: [Scenario; 3] = [
    Scenario {
        name: "short",
        stakes: Stakes {
            sb: 5,
            bb: 11,
            ante: 1,
            rake_bps: 0,
            rake_cap: 0,
        },
        depths: [7, 12, 16, 19],
        policies: ["steady", "loose", "tight", "loose"],
    },
    Scenario {
        name: "mid",
        stakes: Stakes {
            sb: 7,
            bb: 13,
            ante: 2,
            rake_bps: 300,
            rake_cap: 26,
        },
        depths: [23, 34, 43, 57],
        policies: ["book", "steady", "tight", "loose"],
    },
    Scenario {
        name: "deep",
        stakes: Stakes {
            sb: 5,
            bb: 8,
            ante: 0,
            rake_bps: 500,
            rake_cap: 24,
        },
        depths: [28, 63, 119, 167],
        policies: ["book", "loose", "tight", "book"],
    },
];
// Neither these joint blind/depth settings nor their deal streams were used
// to choose the 7-seat cutoff. All three ratios lie off the lookup grid.
const HYBRID_CASES: [Scenario; 3] = [
    Scenario {
        name: "short",
        stakes: Stakes {
            sb: 3,
            bb: 7,
            ante: 1,
            rake_bps: 0,
            rake_cap: 0,
        },
        depths: [6, 9, 13, 18],
        policies: ["steady", "tight", "loose", "book"],
    },
    Scenario {
        name: "mid",
        stakes: Stakes {
            sb: 4,
            bb: 9,
            ante: 0,
            rake_bps: 200,
            rake_cap: 18,
        },
        depths: [24, 31, 39, 54],
        policies: ["steady", "loose", "hybrid", "book"],
    },
    Scenario {
        name: "deep",
        stakes: Stakes {
            sb: 7,
            bb: 12,
            ante: 1,
            rake_bps: 400,
            rake_cap: 30,
        },
        depths: [42, 76, 108, 158],
        policies: ["loose", "tight", "book", "hybrid"],
    },
];

type Arms = [f64; 4];
type Effects = [f64; 6];

fn effects([base, pre, post, full]: Arms, hybrid: bool) -> Effects {
    if hybrid {
        let (steady, book, tight, hybrid) = (base, pre, post, full);
        return [
            hybrid - steady,
            hybrid - book,
            hybrid - tight,
            book - steady,
            book - tight,
            steady - tight,
        ];
    }
    [
        pre - base,
        post - base,
        full - base,
        full - post,
        full - pre,
        full - pre - post + base,
    ]
}

#[derive(Clone, Copy)]
struct Block {
    seed: u64,
    n: usize,
    case: usize,
    hybrid: bool,
}
#[derive(Default)]
struct Data {
    deals: Vec<Arms>,
    preflop: [[usize; 5]; 4],
    postflop: [[usize; 5]; 4],
    rake: [u64; 4],
}
struct Deal {
    stacks: Vec<u64>,
    hand: Hand,
    policy_seeds: Vec<[u64; 4]>,
    styles: Vec<&'static str>,
    hybrid: bool,
}
impl Deal {
    fn new(rng: &mut StdRng, n: usize, case: Scenario, hybrid: bool) -> Self {
        let stacks = loop {
            let values: Vec<u64> = (0..n)
                .map(|_| case.stakes.bb * case.depths[rng.gen_range(0..4)])
                .collect();
            if !hybrid || values.iter().any(|x| *x != values[0]) {
                break values;
            }
        };
        let hand = Hand::with_stakes_rng(
            stacks.clone(),
            rng.gen_range(0..n),
            case.stakes,
            &mut StdRng::seed_from_u64(rng.gen()),
        )
        .unwrap();
        Self {
            stacks,
            hand,
            policy_seeds: (0..n).map(|_| rng.gen()).collect(),
            styles: if hybrid {
                // Balance styles within a deal. After substituting the hero,
                // every table of 3+ still faces at least two opponent kinds.
                let mut styles = Vec::with_capacity(n);
                while styles.len() < n {
                    let mut cycle = case.policies;
                    cycle.shuffle(rng);
                    styles.extend(cycle.into_iter().take(n - styles.len()));
                }
                styles.shuffle(rng);
                styles
            } else {
                (0..n).map(|_| case.policies[rng.gen_range(0..4)]).collect()
            },
            hybrid,
        }
    }
    fn play(&self, hero: usize, arm: usize, stakes: Stakes, stats: &mut Data) -> i64 {
        let mut h = self.hand.clone();
        // The per-seat and per-street RNG is reset for every counterfactual.
        // Diverging preflop sample counts cannot shift postflop random draws.
        let mut current = usize::MAX;
        let mut rngs = Vec::with_capacity(self.stacks.len());
        while let Some(i) = h.actor() {
            let board = h.decision(i).unwrap().board.len();
            if board != current {
                current = board;
                let street = board.saturating_sub(2);
                rngs.clear();
                rngs.extend(
                    self.policy_seeds
                        .iter()
                        .map(|s| StdRng::seed_from_u64(s[street])),
                );
            }
            let kind = if i != hero {
                self.styles[i]
            } else if self.hybrid {
                HYBRID_ARMS[arm]
            } else if arm & (if board == 0 { 1 } else { 2 }) != 0 {
                "book"
            } else {
                "steady"
            };
            let (a, t) = choose_with_rng(&h.view(i), kind, stakes.bb, &mut rngs[i]);
            if i == hero {
                let counts = if board == 0 {
                    &mut stats.preflop
                } else {
                    &mut stats.postflop
                };
                counts[arm][ACTIONS.iter().position(|k| *k == a).unwrap()] += 1;
            }
            h.act(i, &a, t).unwrap();
        }
        let rake = if stakes.rake_bps == 0 {
            0
        } else {
            h.view(hero)["rake"].as_u64().unwrap()
        };
        assert!(rake <= stakes.rake_cap);
        let final_stacks = h.stacks();
        assert_eq!(
            final_stacks.iter().sum::<u64>() + rake,
            self.stacks.iter().sum::<u64>()
        );
        stats.rake[arm] += rake;
        final_stacks[hero] as i64 - self.stacks[hero] as i64
    }
}
impl Block {
    fn run(self, groups: usize) -> Data {
        let mut rng =
            StdRng::seed_from_u64((self.seed << 32) + ((self.n as u64) << 8) + self.case as u64);
        let mut data = Data::default();
        let case = if self.hybrid {
            HYBRID_CASES[self.case]
        } else {
            CASES[self.case]
        };
        for _ in 0..groups {
            let d = Deal::new(&mut rng, self.n, case, self.hybrid);
            let mut result = [0.; 4];
            for seat in 0..self.n {
                let mut values = [0; 4];
                for (arm, x) in values.iter_mut().enumerate() {
                    *x = d.play(seat, arm, case.stakes, &mut data);
                    result[arm] += *x as f64;
                }
                if self.hybrid && self.n <= 6 {
                    assert_eq!(values[1], values[3]);
                }
            }
            data.deals
                .push(result.map(|x| x * 100. / (self.n as f64 * case.stakes.bb as f64)));
        }
        // Same preflop policy implies the same preflop trajectory, even if
        // the terminal outcome differs because of postflop actions.
        if self.hybrid {
            let reference = usize::from(self.n <= 6);
            assert_eq!(data.preflop[reference], data.preflop[3]);
            if self.n <= 6 {
                assert_eq!(data.postflop[1], data.postflop[3]);
            }
        } else {
            assert_eq!(data.preflop[0], data.preflop[2]);
            assert_eq!(data.preflop[1], data.preflop[3]);
        }
        data
    }
}

fn average(data: &[Arms]) -> Arms {
    let mut sum = [0.; 4];
    for row in data {
        for (a, x) in sum.iter_mut().zip(row) {
            *a += x;
        }
    }
    sum.map(|v| v / data.len() as f64)
}

fn bootstrap(data: &[Arms], rng: &mut StdRng, hybrid: bool) -> Vec<Effects> {
    // Resample whole deals with every counterfactual and rotation intact.
    (0..REPS)
        .map(|_| {
            let mut sum = [0.; 4];
            for _ in 0..data.len() {
                let row = &data[rng.gen_range(0..data.len())];
                for (a, x) in sum.iter_mut().zip(row) {
                    *a += x;
                }
            }
            effects(sum.map(|v| v / data.len() as f64), hybrid)
        })
        .collect()
}
struct Report {
    name: String,
    groups: usize,
    hands: usize,
    means: Effects,
    draws: Vec<Effects>,
    se: Effects,
}
impl Report {
    fn new(
        name: String,
        rows: &[(Block, Data, Vec<Effects>)],
        filter: impl Fn(Block) -> bool,
    ) -> Self {
        let mut groups = 0;
        let mut hands = 0;
        let mut count = 0;
        let mut means = [0.; 6];
        let mut draws = vec![[0.; 6]; REPS];
        for (b, d, samples) in rows {
            if !filter(*b) {
                continue;
            }
            groups += d.deals.len();
            hands += d.deals.len() * b.n * 4;
            count += 1;
            for (v, m) in means.iter_mut().zip(effects(average(&d.deals), b.hybrid)) {
                *v += m;
            }
            for (dst, src) in draws.iter_mut().zip(samples) {
                for (v, x) in dst.iter_mut().zip(src) {
                    *v += x;
                }
            }
        }
        assert!(count > 0);
        let denom = count as f64;
        let means = means.map(|x| x / denom);
        for d in &mut draws {
            *d = d.map(|x| x / denom);
        }
        let se = std::array::from_fn(|j| {
            let m = draws.iter().map(|r| r[j]).sum::<f64>() / REPS as f64;
            (draws.iter().map(|r| (r[j] - m).powi(2)).sum::<f64>() / (REPS - 1) as f64).sqrt()
        });
        Self {
            name,
            groups,
            hands,
            means,
            draws,
            se,
        }
    }

    fn to_json(&self, critical: f64, names: &[&str; 6]) -> Value {
        let mut result = json!({});
        for (i, k) in names.iter().enumerate() {
            let mut d = self.draws.iter().map(|v| v[i]).collect::<Vec<_>>();
            d.sort_by(f64::total_cmp);
            let mu = self.means[i];
            let width = critical * self.se[i];
            result[*k] = json!({"delta":mu,"se":self.se[i],"ci95":[d[REPS/40],d[REPS-REPS/40-1]],
                "family95":[mu-width,mu+width]});
        }
        json!({"name":self.name,"groups":self.groups,"hands":self.hands,"result":result})
    }
}

fn family_cutoff(reports: &[Report]) -> f64 {
    // Max absolute studentized estimation error across all contrasts and
    // summaries. The same bootstrap resamples back every overlapping cohort.
    let mut maxima = vec![0_f64; REPS];
    for report in reports {
        for (m, row) in maxima.iter_mut().zip(&report.draws) {
            for ((&x, mu), se) in row.iter().zip(report.means).zip(report.se) {
                if se > 0. {
                    *m = m.max((x - mu).abs() / se);
                }
            }
        }
    }
    maxima.sort_by(f64::total_cmp);
    maxima[REPS * 19 / 20]
}

fn main() -> Result<(), String> {
    let groups = std::env::args()
        .nth(1)
        .map(|s| s.parse::<usize>())
        .transpose()
        .map_err(|_| "Expected a group count")?
        .unwrap_or(384);
    if !(2..=4096).contains(&groups) {
        return Err("Expected 2 to 4096 groups per stratum".into());
    }
    let version = book::embedded()?.version();
    let (large, hybrid) = match std::env::args().nth(2).as_deref() {
        None => (false, false),
        Some("large") => (true, false),
        Some("hybrid") => (false, true),
        Some(_) => return Err("Optional second argument must be large or hybrid".into()),
    };
    let first = if large { 7 } else { 2 };
    let seeds = if hybrid {
        HYBRID_SEEDS
    } else if large {
        LARGE_SEEDS
    } else {
        SEEDS
    };
    let boot_seed = if hybrid {
        BOOT_SEED + 2000
    } else if large {
        BOOT_SEED + 1000
    } else {
        BOOT_SEED
    };
    let (cases, arms, keys) = if hybrid {
        (&HYBRID_CASES, HYBRID_ARMS, HYBRID_EFFECTS)
    } else {
        (&CASES, ARMS, EFFECTS)
    };
    let mut blocks = vec![];
    for n in first..=9 {
        for case in 0..cases.len() {
            for seed in seeds {
                blocks.push(Block {
                    seed,
                    n,
                    case,
                    hybrid,
                });
            }
        }
    }
    let next = AtomicUsize::new(0);
    let worker = || {
        let mut out = vec![];
        loop {
            let i = next.fetch_add(1, Ordering::Relaxed);
            if i >= blocks.len() {
                break;
            }
            let block = blocks[i];
            let data = block.run(groups);
            let samples = bootstrap(
                &data.deals,
                &mut StdRng::seed_from_u64(boot_seed + i as u64),
                hybrid,
            );
            out.push((i, (block, data, samples)));
        }
        out
    };
    let mut all = std::thread::scope(|scope| {
        let jobs = (0..8).map(|_| scope.spawn(worker)).collect::<Vec<_>>();
        jobs.into_iter()
            .flat_map(|j| j.join().unwrap())
            .collect::<Vec<_>>()
    });
    all.sort_by_key(|r| r.0);
    let rows = all.into_iter().map(|r| r.1).collect::<Vec<_>>();
    let mut reports = vec![Report::new("all".into(), &rows, |_| true)];
    if !large {
        reports.push(Report::new("multiway".into(), &rows, |b| b.n >= 3));
    }
    if hybrid {
        reports.push(Report::new("2to6".into(), &rows, |b| b.n <= 6));
        reports.push(Report::new("7to9".into(), &rows, |b| b.n >= 7));
    }
    for n in first..=9 {
        reports.push(Report::new(format!("{n}max"), &rows, |b| b.n == n));
    }
    for (i, s) in cases.iter().enumerate() {
        reports.push(Report::new(s.name.into(), &rows, |b| b.case == i));
        if hybrid {
            reports.push(Report::new(format!("7to9_{}", s.name), &rows, |b| {
                b.n >= 7 && b.case == i
            }));
        }
    }
    let cutoff = family_cutoff(&reports);
    let stats = reports
        .iter()
        .map(|s| s.to_json(cutoff, &keys))
        .collect::<Vec<_>>();
    let strata=rows.iter().map(|(b,d,_)| json!({"n":b.n,"seed":b.seed,"case":cases[b.case].name,
        "bb100":average(&d.deals),"pre_actions":d.preflop,"post_actions":d.postflop,"rake_chips":d.rake})).collect::<Vec<_>>();
    let scenarios = cases
        .iter()
        .map(|c| {
            json!({"name":c.name,"sb":c.stakes.sb,"bb":c.stakes.bb,
        "ante":c.stakes.ante,"rake_bps":c.stakes.rake_bps,"rake_cap":c.stakes.rake_cap,
        "depths_bb":c.depths,"styles":c.policies})
        })
        .collect::<Vec<_>>();
    println!(
        "{}",
        json!({"version":version,"arms":arms,"actions":ACTIONS,"scenarios":scenarios,"groups_per_stratum":groups,
        "strata":strata,"reports":stats,"bootstrap":{"draws":REPS,"seed":boot_seed,"max_t":cutoff,"contrasts":reports.len()*EFFECTS.len()}})
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn factorial_contrasts_separate_main_and_interaction_terms() {
        assert_eq!(effects([1., 4., 6., 9.], false), [3., 5., 8., 3., 5., 0.]);
        assert_eq!(effects([1., 4., 6., 7.], false), [3., 5., 6., 1., 3., -2.]);
        assert_eq!(effects([1., 4., 6., 7.], true), [6., 3., 1., 3., -2., -5.]);
    }

    #[test]
    fn registered_holdout_uses_fresh_seeds_and_unequal_stacks() {
        for seed in HYBRID_SEEDS {
            assert!(!SEEDS.contains(&seed) && !LARGE_SEEDS.contains(&seed));
        }
        let mut rng = StdRng::seed_from_u64(71);
        for case in HYBRID_CASES {
            for n in 2..=9 {
                let deal = Deal::new(&mut rng, n, case, true);
                assert!(deal.stacks.iter().any(|x| *x != deal.stacks[0]));
                if n > 2 {
                    for i in 0..n {
                        let first = deal.styles[(i + 1) % n];
                        assert!((0..n).any(|j| j != i && deal.styles[j] != first));
                    }
                }
            }
        }
    }

    #[test]
    fn resampling_keeps_all_arms_together() {
        // Payoffs have substantial variance but all paired differences
        // are constant. Resampling individual arms would fail this test.
        let samples = [[-60., -58., -57., -55.], [12., 14., 15., 17.]];
        let draws = bootstrap(&samples, &mut StdRng::seed_from_u64(1), false);
        assert!(draws.iter().all(|r| *r == [2., 3., 5., 2., 3., 0.]));
    }

    #[test]
    fn full_deal_reproducible_and_arms_are_isolated() {
        let block = Block {
            n: 6,
            seed: SEEDS[0],
            case: 1,
            hybrid: false,
        };
        let first = block.run(6);
        let second = block.run(6);
        assert_eq!(first.preflop, second.preflop);
        assert_eq!(first.postflop, second.postflop);
        assert_eq!(first.rake, second.rake);
        assert_eq!(first.deals, second.deals);
        assert!(first.rake.iter().any(|v| *v > 0));
    }

    #[test]
    fn grouped_reports_count_only_independent_deals() {
        let mut rows = vec![];
        for n in [2_usize, 9] {
            let a = [0., 0., 0., n as f64];
            rows.push((
                Block {
                    n,
                    seed: SEEDS[0],
                    case: 0,
                    hybrid: false,
                },
                Data {
                    deals: vec![a; 2],
                    ..Default::default()
                },
                vec![effects(a, false); REPS],
            ));
        }
        let both = Report::new("both".into(), &rows, |_| true);
        assert_eq!(both.groups, 4);
        assert_eq!(both.hands, 88);
        assert_eq!(both.means[2], 5.5);
        let multi = Report::new("multi".into(), &rows, |b| b.n > 2);
        assert_eq!(multi.groups, 2);
        assert_eq!(multi.hands, 72);
        assert_eq!(multi.means[2], 9.);
        assert_eq!(family_cutoff(&[both, multi]), 0.);
    }
}
