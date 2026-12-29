//! Paired opponent call thresholds. The outer sample, the initial policy
//! stream per action, and the terminal board stream all come from V2.
use super::{
    response::{Reaction, BRANCHES},
    Action, Moments, Stats,
};
use serde_json::{json, Value};

pub(super) enum Rule {
    Base([bool; 2]),
    Price,
    Guarded,
}

impl Rule {
    pub(super) fn folds(&mut self, equity: f64, pay: f64, odds: f64) -> bool {
        let strength = equity + 1e-10;
        let guarded = (pay + 0.075).min(1.);
        match self {
            Self::Base(changed) => {
                let base = strength < pay;
                // Before the first differing fold decision both state and
                // RNG are identical by construction. No such decision on
                // the entire trajectory means the terminal result is shared.
                changed[0] |= base != (strength < odds);
                changed[1] |= base != (strength < guarded);
                base
            }
            Self::Price => strength < odds,
            Self::Guarded => strength < guarded,
        }
    }
}

pub(super) struct Trial {
    pub values: [Vec<f64>; 2],
    pub replies: [Vec<Reaction>; 3],
}

impl Trial {
    pub(super) fn new(n: usize) -> Self {
        Self {
            values: std::array::from_fn(|_| vec![0.; n]),
            replies: std::array::from_fn(|_| vec![Reaction::None; n]),
        }
    }
}

pub(super) struct Report {
    variants: [Moments; 2],
    shifts: [Vec<Stats>; 2],
    replies: [Vec<[usize; 5]>; 3],
}

impl Report {
    pub(super) fn new(n: usize) -> Self {
        Self {
            variants: std::array::from_fn(|_| Moments::new(n, true)),
            shifts: std::array::from_fn(|_| vec![Stats::default(); n]),
            replies: std::array::from_fn(|_| vec![[0; 5]; n]),
        }
    }
    pub(super) fn observe(&mut self, trial: &Trial, base: &[f64], n: usize) {
        for (i, values) in trial.values.iter().enumerate() {
            self.variants[i].observe(values, n);
            for (j, &value) in values.iter().enumerate() {
                self.shifts[i][j].add(value - base[j], n);
            }
        }
        for (counts, replies) in self.replies.iter_mut().zip(&trial.replies) {
            for (row, &reply) in counts.iter_mut().zip(replies) {
                row[reply as usize] += 1;
            }
        }
    }
    pub(super) fn finish(
        &self,
        actions: &[Action],
        base: &Moments,
        samples: usize,
        seed: u64,
    ) -> Value {
        let profiles = ["base", "price", "guarded"]
            .into_iter()
            .enumerate()
            .map(|(p, rule)| {
                let stats = if p == 0 { base } else { &self.variants[p - 1] };
                let rows = actions
                    .iter()
                    .enumerate()
                    .map(|(i, &action)| {
                        let mut row = stats.row(i, action, samples);
                        row["shift"] = json!(stats.results[i].mean - base.results[i].mean);
                        row["shift_se"] = json!(if p == 0 {
                            0.
                        } else {
                            self.shifts[p - 1][i].se(samples).unwrap()
                        });
                        for (reply, name) in BRANCHES {
                            row["replies"][name] = json!(self.replies[p][i][reply as usize]);
                        }
                        row
                    })
                    .collect::<Vec<_>>();
                json!({"rule":rule,"actions":rows})
            })
            .collect::<Vec<_>>();
        json!({"method":"paired_call_thresholds","samples":samples,"seed":seed,"profiles":profiles})
    }
}
