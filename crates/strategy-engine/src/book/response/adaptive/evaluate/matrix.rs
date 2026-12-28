//! Evaluate all classes under one frozen continuation. One jointly drawn
//! deal is shared by every action within a class, including off-policy sizes.
//! No estimates from a player's answer go into this additional holdout.
use super::*;

struct Row {
    class: usize,
    ev: Vec<Moment>,
    differences: Vec<Vec<Moment>>,
    mix: Moment,
}

// For each pair, move at most p_i*p_j toward the higher value.
// All transfers read the same initial distribution. Their total cost
// from i is at most p_i*(1-p_i), so p'_i is in [p_i², 2p_i-p_i²].
// Two estimated standard errors set the scale, not a hypothesis test.
fn adjust(p: &[f64], differences: &[Vec<Moment>]) -> Vec<f64> {
    let mut out = p.to_vec();
    for i in 1..p.len() {
        for j in 0..i {
            let pair = &differences[i][j];
            let scale = 2. * pair.se();
            let fraction = if pair.mean == 0. {
                0.
            } else if scale == 0. {
                pair.mean.signum()
            } else {
                (pair.mean / scale).clamp(-1., 1.)
            };
            let transfer = p[i] * p[j] * fraction;
            out[i] += transfer;
            out[j] -= transfer;
        }
    }
    normalize(&mut out);
    out
}

fn combinations() -> [Vec<[u8; 2]>; CLASSES] {
    let mut pairs = std::array::from_fn(|_| Vec::new());
    for high in 1..52 {
        for low in 0..high {
            let pair = [low, high];
            pairs[class(pair)].push(pair);
        }
    }
    pairs
}

impl Game<'_> {
    fn estimate_class(
        &self,
        policy: &Fitted,
        k: usize,
        combos: &[[u8; 2]],
        seed: u64,
        samples: usize,
    ) -> Result<Row, String> {
        let n = self.options.len();
        let mut rng = StdRng::seed_from_u64(seed);
        let mut budget = samples * 512 + 4096;
        let mut row = Row {
            class: k,
            ev: vec![Moment::default(); n],
            differences: vec![vec![Moment::default(); n]; n],
            mix: Moment::default(),
        };
        // All earlier likelihoods depend on class only, so each suit
        // realization of this class has equal conditional probability.
        let mut deals = Vec::with_capacity(128);
        for start in (0..samples).step_by(128) {
            deals.clear();
            for _ in 0..(samples - start).min(128) {
                let hole = combos[rng.gen_range(0..combos.len())];
                let holes = self
                    .ranges
                    .sample(self.actor, hole, &mut rng, &mut budget)?;
                deals.push(Deal {
                    hand: self.hand.sample_public(&holes[..self.seats], &mut rng)?,
                    coins: rng.gen(),
                    post: rng.gen(),
                });
            }
            let block = self.replays(policy, &deals)?;
            for gains in block.values.chunks_exact(n) {
                let mut mixture = 0.;
                for (i, &x) in gains.iter().enumerate() {
                    row.ev[i].add(x);
                    mixture += policy.root[k].average[i] * x;
                    for (j, &y) in gains.iter().enumerate().take(i) {
                        row.differences[i][j].add(x - y);
                    }
                }
                // This estimates EV of the distribution, with the paired
                // covariance intact. No randomized choice of a single action.
                row.mix.add(mixture);
            }
        }
        Ok(row)
    }

    fn class_rows(
        &self,
        policy: &Fitted,
        seeds: &[u64; CLASSES],
        samples: usize,
        workers: usize,
    ) -> Result<Vec<Row>, String> {
        let pairs = combinations();
        // Class seeds and reduction order do not depend on worker count.
        use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
        let next = AtomicUsize::new(0);
        let group = || {
            std::iter::from_fn(|| {
                let k = next.fetch_add(1, Relaxed);
                (k < CLASSES).then_some(k)
            })
            .map(|k| self.estimate_class(policy, k, &pairs[k], seeds[k], samples))
            .collect::<Result<Vec<_>, String>>()
        };
        let mut rows = std::thread::scope(|scope| -> Result<Vec<Row>, String> {
            let mut jobs = Vec::new();
            for _ in 1..workers {
                jobs.push(
                    std::thread::Builder::new()
                        .spawn_scoped(scope, group)
                        .map_err(|_| "无法启动范围评估线程")?,
                );
            }
            let mut out = group()?;
            for job in jobs {
                out.extend(job.join().map_err(|_| "范围评估线程异常")??);
            }
            Ok(out)
        })?;
        rows.sort_unstable_by_key(|r| r.class);
        Ok(rows)
    }

    /// One limited improvement step on the opening distributions only.
    /// The continuation profile stays fixed. Never consult an evaluation
    /// seed, a student's cards, an answer, or the reach of another class.
    pub(in crate::book::response::adaptive) fn adjust_openings(
        &self,
        policy: &mut Fitted,
        training_seed: u64,
        samples: usize,
    ) -> Result<(), String> {
        let mut rng = StdRng::seed_from_u64(training_seed ^ 0xe41c_89b1_268a_a22b);
        let seeds = std::array::from_fn(|_| rng.gen());
        let workers = training::Workers::acquire();
        let rows = self.class_rows(policy, &seeds, samples, workers.0)?;
        let mut original = Vec::with_capacity(CLASSES);
        for row in rows {
            let root = &mut policy.root[row.class];
            let next = adjust(&root.average, &row.differences);
            original.push(std::mem::replace(&mut root.average, next));
        }
        policy.original = Some(original);
        policy.adjustment_per_class = samples;
        Ok(())
    }

    pub(in crate::book::response::adaptive) fn matrix(
        &self,
        policy: &Fitted,
        seed: u64,
        samples: usize,
        choices: &[Value],
        workers: usize,
    ) -> Result<Value, String> {
        if policy.root.iter().any(|r| r.visits == 0) {
            return Err("有手牌未获得训练频率，无法估计完整范围".into());
        }
        let order = choices
            .iter()
            .map(|c| {
                self.options
                    .binary_search(&Play::parse(c)?)
                    .map_err(|_| "范围估值行动与训练不一致".to_string())
            })
            .collect::<Result<Vec<_>, _>>()?;
        let mut rng = StdRng::seed_from_u64(seed ^ 0x3bdf_e906_972a_44c2);
        let seeds: [u64; CLASSES] = std::array::from_fn(|_| rng.gen());
        let (reach, reach_samples) = self.ranges.class_reach(self.actor, &mut rng)?;
        let rows = self.class_rows(policy, &seeds, samples, workers)?;
        let mut frequencies = vec![0.; order.len()];
        let mut ev = vec![0.; order.len()];
        let mut mix_ev = 0.;
        let mut table = Vec::with_capacity(CLASSES);
        for row in rows {
            let k = row.class;
            let p = &policy.root[k].average;
            for (slot, &i) in order.iter().enumerate() {
                frequencies[slot] += reach[k] * p[i];
                ev[slot] += reach[k] * row.ev[i].mean;
            }
            mix_ev += reach[k] * row.mix.mean;
            let difference_se = order
                .iter()
                .map(|&i| {
                    order
                        .iter()
                        .map(|&j| {
                            if i == j {
                                0.
                            } else {
                                row.differences[i.max(j)][i.min(j)].se()
                            }
                        })
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>();
            table.push(json!({
                "class":crate::hu_jam::label(k), "reach":reach[k],
                "frequencies":order.iter().map(|&i|p[i]).collect::<Vec<_>>(),
                "before_adjustment":policy.original.as_ref().map(|v|order.iter().map(|&i|v[k][i]).collect::<Vec<_>>()),
                "ev":order.iter().map(|&i|row.ev[i].mean).collect::<Vec<_>>(),
                "se":order.iter().map(|&i|row.ev[i].se()).collect::<Vec<_>>(),
                "difference_se":difference_se,"mix_ev":row.mix.mean,"mix_se":row.mix.se(),
            }));
        }
        Ok(json!({"method":"preflop_range","samples_per_class":samples,
            "seed":seed, "reach_samples":reach_samples,
            "adjustment_per_class":policy.adjustment_per_class,
            "train_samples":policy.root.iter().map(|r|r.visits).sum::<usize>(),
            "frequencies":frequencies,"ev":ev,"mix_ev":mix_ev,"table":table}))
    }
}

#[cfg(test)]
mod tests {
    use super::super::super::tests::{menu, three};
    use super::*;

    #[test]
    fn symmetric_adjustment_preserves_support_and_is_bounded() {
        let mut m = vec![vec![Moment::default(); 4]; 4];
        for sample in [[-1., 2., 2., 50.], [-1., 2., 2., 50.]] {
            for i in 1..4 {
                for j in 0..i {
                    m[i][j].add(sample[i] - sample[j]);
                }
            }
        }
        let p = [0.5, 0.3, 0.2, 0.];
        let q = adjust(&p, &m);
        for (v, w) in q.iter().zip([0.25, 0.45, 0.30, 0.]) {
            assert!((v - w).abs() < 1e-12);
        }
        let mut noisy = Moment::default();
        noisy.add(-1.);
        noisy.add(3.);
        m[1][0] = noisy;
        assert_eq!(adjust(&[0.5, 0.5], &m), [0.4375, 0.5625]);
    }

    #[test]
    fn range_does_not_condition_on_the_student_or_worker_count() {
        let h = three([50, 51]);
        let m = menu();
        let g = Game::new(&h, 1, &m).unwrap();
        let p = g.train(71, 1024).unwrap();
        let a = g.matrix(&p, 17, 21, &m, 1).unwrap();
        let other = three([0, 17]);
        let second = Game::new(&other, 1, &m).unwrap();
        assert_eq!(a, second.matrix(&p, 17, 21, &m, 5).unwrap());
        let reversed = m.into_iter().rev().collect::<Vec<_>>();
        let b = second.matrix(&p, 17, 21, &reversed, 2).unwrap();
        assert_eq!(a["mix_ev"], b["mix_ev"]);
        let mut mass = 0.;
        for k in 0..CLASSES {
            let row = &a["table"][k];
            let rev = &b["table"][k];
            mass += row["reach"].as_f64().unwrap();
            let mut mix = 0.;
            for i in 0..4 {
                assert_eq!(row["ev"][i], rev["ev"][3 - i]);
                assert_eq!(row["frequencies"][i], rev["frequencies"][3 - i]);
                mix += row["ev"][i].as_f64().unwrap() * row["frequencies"][i].as_f64().unwrap();
                assert_eq!(row["difference_se"][i][0], row["se"][i]);
                for j in 0..4 {
                    assert_eq!(
                        row["difference_se"][i][j],
                        rev["difference_se"][3 - i][3 - j]
                    );
                }
            }
            assert!((mix - row["mix_ev"].as_f64().unwrap()).abs() < 1e-10);
        }
        assert!((mass - 1.).abs() < 1e-10);
    }
}
