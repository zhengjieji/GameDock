use super::*;
mod matrix;
mod precision;
pub(super) mod robust;

#[cfg(test)]
mod closing;
#[cfg(test)]
pub(super) mod continuation;
#[cfg(test)]
mod defense_check;
#[cfg(test)]
mod exploration;
#[cfg(test)]
mod openings;
#[cfg(test)]
mod reach;

/// Store one paired difference per holdout observation via stable online
/// moments. Deleting any one pair changes only its own contribution.
#[derive(Default, Clone)]
#[cfg_attr(test, derive(Debug, PartialEq))]
struct Moment {
    n: usize,
    mean: f64,
    m2: f64,
    low: f64,
    high: f64,
}
impl Moment {
    fn add(&mut self, x: f64) {
        if self.n == 0 {
            self.low = x;
            self.high = x;
        }
        self.n += 1;
        let d = x - self.mean;
        self.mean += d / self.n as f64;
        self.m2 += d * (x - self.mean);
        self.low = self.low.min(x);
        self.high = self.high.max(x);
    }
    fn se(&self) -> f64 {
        (self.m2.max(0.) / (self.n as f64 * (self.n - 1) as f64)).sqrt()
    }
    fn loo(&self) -> [f64; 2] {
        let total = self.mean * self.n as f64;
        [self.high, self.low].map(|v| (total - v) / (self.n - 1) as f64)
    }
}

// Mutually exclusive stopping points on the sampled preflop line. The
// contributed EVs, unlike conditional EVs, sum to the full action EV.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stop {
    Fold,
    Uncontested,
    Runout,
    Postflop,
}

#[derive(Clone, Default)]
#[cfg_attr(test, derive(Debug, PartialEq))]
struct Breakdown {
    counts: [usize; 4],
    total: [f64; 4],
    opponent_jams: usize,
    decisions: usize,
    untrained: usize,
}

impl Breakdown {
    fn merge(&mut self, b: Self) {
        self.decisions += b.decisions;
        self.opponent_jams += b.opponent_jams;
        self.untrained += b.untrained;
        for i in 0..4 {
            self.counts[i] += b.counts[i];
            self.total[i] += b.total[i];
        }
    }

    fn report(&self, n: usize) -> Value {
        let outcomes = ["fold", "uncontested", "runout", "postflop"]
            .iter()
            .enumerate()
            .map(|(i, kind)| {
                let count = self.counts[i];
                let total = self.total[i];
                json!({"kind":kind,"count":count,"ev":(count>0).then(||total/count as f64),
                "contribution":total/n as f64})
            })
            .collect::<Vec<_>>();
        json!({"outcomes":outcomes,"opponent_jams":self.opponent_jams,
            "decisions":self.decisions,"untrained":self.untrained})
    }
}

// Same initial deal and random tapes, both opening decisions. Grouping
// only the two marginal breakdowns would lose which hands changed paths.
// Store sums from the decision point, not unpublished cards or trajectories.
#[derive(Clone, Default)]
#[cfg_attr(test, derive(Debug, PartialEq))]
struct Switch {
    counts: [usize; 16],
    from: [f64; 16],
    to: [f64; 16],
}
impl Switch {
    fn add(&mut self, a: Stop, b: Stop, old: f64, new: f64) {
        let k = a as usize * 4 + b as usize;
        self.counts[k] += 1;
        self.from[k] += old;
        self.to[k] += new;
    }

    fn report(&self) -> Vec<Value> {
        self.counts
            .iter()
            .enumerate()
            .filter(|(_, n)| **n != 0)
            .map(|(k, &n)| json!([k / 4, k % 4, n, self.from[k], self.to[k]]))
            .collect()
    }
}

struct Deal {
    hand: Hand,
    coins: u64,
    post: u64,
}

struct Block {
    stops: Vec<Stop>,
    values: Vec<f64>,
    traces: Vec<Breakdown>,
}

impl Game<'_> {
    fn replays(&self, policy: &Fitted, deals: &[Deal]) -> Result<Block, String> {
        let n = self.options.len();
        let mut traces = vec![Breakdown::default(); n];
        let mut stops = Vec::with_capacity(deals.len() * n);
        let mut values = Vec::with_capacity(deals.len() * n);
        for deal in deals {
            let mut trial = Holdout {
                coins: Coins::new(deal.coins),
                post: policy.rules.rollout(deal.post),
                #[cfg(test)]
                probe: None,
            };
            for (j, trace) in traces.iter_mut().enumerate() {
                let (gain, stop) = self.play(deal.hand.clone(), j, policy, &mut trial, trace)?;
                trace.counts[stop as usize] += 1;
                trace.total[stop as usize] += gain;
                stops.push(stop);
                values.push(gain);
            }
        }
        Ok(Block {
            values,
            traces,
            stops,
        })
    }

    // Partition already sampled deals. In particular, a rejected tuple
    // cannot move the random stream for any action or any other worker.
    // At most 10,000 deals per request, no simulated histories retained.
    fn parallel_replays(
        &self,
        policy: &Fitted,
        deals: &[Deal],
        workers: usize,
    ) -> Result<Block, String> {
        let n = self.options.len();
        if workers == 1 {
            return self.replays(policy, deals);
        }
        std::thread::scope(|scope| {
            let mut jobs = Vec::new();
            let mut blocks = deals.chunks(deals.len().div_ceil(workers));
            let first = blocks.next().expect("nonempty evaluation");
            for chunk in blocks {
                jobs.push(
                    std::thread::Builder::new()
                        .spawn_scoped(scope, move || self.replays(policy, chunk))
                        .map_err(|_| "无法启动翻前评估线程")?,
                );
            }
            // Keep the caller busy and join in the original deal order.
            let mut rows = self.replays(policy, first)?;
            rows.stops.reserve((deals.len() - first.len()) * n);
            rows.values.reserve((deals.len() - first.len()) * n);
            for job in jobs {
                let block = job.join().map_err(|_| "翻前评估线程异常")??;
                rows.stops.extend(block.stops);
                rows.values.extend(block.values);
                for (a, b) in rows.traces.iter_mut().zip(block.traces) {
                    a.merge(b);
                }
            }
            Ok(rows)
        })
    }
}

// The same paired estimator drives an ordinary response and a precision
// study. Ordinary calls retain their exact sample and reduction order.
#[cfg_attr(test, derive(Debug, PartialEq))]
struct Totals {
    stats: Vec<Moment>,
    diff: Vec<Vec<Moment>>,
    traces: Vec<Breakdown>,
    switches: Vec<Vec<Switch>>,
    mix: Moment,
    vs_mix: Vec<Moment>,
}

impl Totals {
    fn new(n: usize) -> Self {
        Self {
            stats: vec![Moment::default(); n],
            diff: vec![vec![Moment::default(); n]; n],
            traces: vec![Breakdown::default(); n],
            switches: vec![vec![Switch::default(); n]; n],
            mix: Moment::default(),
            vs_mix: vec![Moment::default(); n],
        }
    }

    fn add_block(&mut self, block: Block, weights: Option<&[f64]>) {
        let Block {
            stops,
            values,
            traces,
        } = block;
        let n = self.stats.len();
        for (a, b) in self.traces.iter_mut().zip(traces) {
            a.merge(b);
        }
        for (values, stops) in values.chunks_exact(n).zip(stops.chunks_exact(n)) {
            if let Some(w) = weights {
                // The reference is the expected policy return on this
                // deal, not a fresh coin toss or an independent mean.
                let mix = values.iter().zip(w).map(|(x, p)| p * x).sum();
                self.mix.add(mix);
                for (m, &x) in self.vs_mix.iter_mut().zip(values) {
                    m.add(x - mix);
                }
            }
            for (m, &value) in self.stats.iter_mut().zip(values) {
                m.add(value);
            }
            for (i, row) in self.diff.iter_mut().enumerate() {
                for (j, m) in row.iter_mut().enumerate() {
                    m.add(values[i] - values[j]);
                    self.switches[i][j].add(stops[i], stops[j], values[i], values[j]);
                }
            }
        }
    }
}

struct Follower<'a> {
    policy: &'a Fitted,
    matched: bool,
    untrained: usize,
}

struct Holdout {
    coins: Coins,
    post: PostflopRollout,
    #[cfg(test)]
    probe: Option<continuation::Probe>,
}
impl Game<'_> {
    fn play(
        &self,
        h: Hand,
        index: usize,
        policy: &Fitted,
        trial: &mut Holdout,
        trace: &mut Breakdown,
    ) -> Result<(f64, Stop), String> {
        self.play_following(h, index, policy, trial, trace, None)
    }

    fn play_following(
        &self,
        mut h: Hand,
        index: usize,
        policy: &Fitted,
        trial: &mut Holdout,
        trace: &mut Breakdown,
        mut follower: Option<&mut Follower<'_>>,
    ) -> Result<(f64, Stop), String> {
        let mut line = policy.rules.root(index, self.options[index]);
        let before = h.chips_at(self.actor).ok_or("缺少起始座位")? as f64;
        if self.options[index] == Play::Fold {
            return Ok((0., Stop::Fold));
        }
        self.options[index].apply(&mut h, self.actor)?;
        let mut stop = Stop::Runout;
        let mut jam = false;
        while let Some(i) = h.actor() {
            let d = h.decision(i).ok_or("缺少后续决策")?;
            if !d.board.is_empty() {
                stop = Stop::Postflop;
                #[cfg(test)]
                if let Some(p) = &mut trial.probe {
                    p.flop = Some(h.clone());
                    p.path = line.path;
                }
                self.rollout(&mut trial.post, &mut h, line, policy.rules)?;
                break;
            }
            let (moves, n, covered) = policy.rules.responses(&h, line, d);
            let k = class(d.hole);
            trace.decisions += 1;
            let p = policy
                .cells
                .get(&(line.path, k as u8))
                .copied()
                .unwrap_or_else(|| {
                    trace.untrained += 1;
                    self.prior(policy.rules, &h, line, k, &moves[..n], covered)
                });
            let j = trial.coins.choose(&p[..n], i, line);
            // Both models see the same cards and a coin indexed by seat and
            // line. A missing cell must still count against its own model.
            if let Some(f) = follower.as_deref_mut().filter(|f| f.matched) {
                let q = f
                    .policy
                    .cells
                    .get(&(line.path, k as u8))
                    .copied()
                    .unwrap_or_else(|| {
                        f.untrained += 1;
                        self.prior(f.policy.rules, &h, line, k, &moves[..n], covered)
                    });
                f.matched = j == trial.coins.choose(&q[..n], i, line);
            }
            #[cfg(test)]
            let j = if i == self.actor && trial.probe.as_ref().is_some_and(|p| p.lock) {
                // Control: from the next decision onward fold facing any
                // positive price and check when play is free.
                assert!(matches!(moves[0], Play::Check | Play::Fold));
                0
            } else {
                j
            };
            let action = moves[j];
            if i != self.actor && action == Play::Jam && !jam {
                trace.opponent_jams += 1;
                jam = true;
            }
            if action == Play::Fold {
                if i == self.actor {
                    return Ok((d.stack as f64 - before, Stop::Fold));
                }
                if d.opponents == 1 {
                    stop = Stop::Uncontested;
                }
            }
            action.apply(&mut h, i)?;
            line = line.push(j, action);
        }
        Ok((
            h.chips_at(self.actor).ok_or("缺少结算座位")? as f64 - before,
            stop,
        ))
    }

    pub(super) fn evaluate(
        &self,
        policy: &Fitted,
        seed: u64,
        samples: usize,
        choices: &[Value],
    ) -> Result<Value, String> {
        let d = self.hand.decision(self.actor).ok_or("行动者不一致")?;
        let n = choices.len();
        let mut rng = StdRng::seed_from_u64(seed ^ 0x7fc1_35a2_ed96_b078);
        let mut deals = Vec::with_capacity(samples);
        let mut budget = samples * 512 + 4096;
        for _ in 0..samples {
            // Rejection sampling, independent of the training proposals.
            let holes = self
                .ranges
                .sample(self.actor, d.hole, &mut rng, &mut budget)?;
            deals.push(Deal {
                hand: self.hand.sample_public(&holes[..self.seats], &mut rng)?,
                coins: rng.gen(),
                post: rng.gen(),
            });
        }
        let workers = std::thread::available_parallelism()
            .map_or(1, usize::from)
            .min(LANES)
            .min(samples.div_ceil(128));
        let block = self.parallel_replays(policy, &deals, workers)?;
        let mut totals = Totals::new(n);
        totals.add_block(block, None);
        self.report(policy, seed, samples, choices, totals)
    }

    fn presentation_order(&self, choices: &[Value]) -> Result<Vec<usize>, String> {
        // Present rows, both axes of each paired matrix and class
        // frequencies in the caller's original order.
        choices
            .iter()
            .map(|v| {
                let play = Play::parse(v)?;
                self.options
                    .binary_search(&play)
                    .map_err(|_| "候选行动不一致".to_string())
            })
            .collect()
    }

    fn report(
        &self,
        policy: &Fitted,
        seed: u64,
        samples: usize,
        choices: &[Value],
        totals: Totals,
    ) -> Result<Value, String> {
        let d = self.hand.decision(self.actor).ok_or("行动者不一致")?;
        let Totals {
            stats,
            diff,
            traces,
            switches,
            ..
        } = totals;
        let order = self.presentation_order(choices)?;
        let mut table = Vec::with_capacity(CLASSES);
        let mut train_samples = 0;
        for k in 0..CLASSES {
            let r = &policy.root[k];
            let visits = r.visits;
            let frequencies = if visits > 0 {
                order.iter().map(|&i| r.average[i]).collect::<Vec<_>>()
            } else {
                vec![]
            };
            train_samples += visits;
            let before = if visits > 0 {
                policy
                    .original
                    .as_ref()
                    .map(|v| order.iter().map(|&i| v[k][i]).collect::<Vec<_>>())
            } else {
                None
            };
            table.push(
                json!({"class":crate::hu_jam::label(k),"visits":visits,"frequencies":frequencies,
                    "before_adjustment":before}),
            );
        }
        let target = &table[class(d.hole)];
        if target["visits"] == 0 {
            return Err("指定起手牌没有足够训练样本".into());
        }
        let actions = choices
            .iter()
            .enumerate()
            .map(|(slot, c)| {
                let i = order[slot];
                json!({
                    "action":c["action"],"to":c["to"],"frequency":target["frequencies"][slot],
                    "ev":stats[i].mean,"se":stats[i].se(),
                    "all_fold_frequency":traces[i].counts[Stop::Uncontested as usize] as f64/samples as f64,
                    "breakdown":traces[i].report(samples),
                    "switch_to":order.iter().map(|&j|switches[i][j].report()).collect::<Vec<_>>(),
                    "difference_se":order.iter().map(|&j|diff[i][j].se()).collect::<Vec<_>>(),
                    "difference_loo":order.iter().map(|&j|diff[i][j].loo()).collect::<Vec<_>>()
                })
            })
            .collect::<Vec<_>>();
        Ok(
            json!({"method":"preflop_mccfr","train_samples":train_samples,"seed":seed,
            "adjustment_per_class":policy.adjustment_per_class,
            "samples":samples,"actions":actions,"table":table}),
        )
    }
}

#[test]
fn paired_moment_matches_direct_omission() {
    let mut m = Moment::default();
    for v in [6., -3., 0., 5.] {
        m.add(v);
    }
    assert_eq!(m.mean, 2.);
    assert_eq!(m.loo(), [2. / 3., 11. / 3.]);
    assert!((m.se() - (54_f64 / 12.).sqrt()).abs() < 1e-12);
}

#[test]
fn splitting_holdouts_preserves_every_deal_and_joint_outcome() {
    let h = super::tests::three([50, 51]);
    let m = super::tests::menu();
    let game = Game::new(&h, 1, &m).unwrap();
    let fit = game.train(103, 256).unwrap();
    let mut rng = StdRng::seed_from_u64(77);
    let mut budget = 100000;
    let mut deals = Vec::new();
    // Joint rejection, asymmetric stacks, rake, and an uneven last block.
    for _ in 0..277 {
        let holes = game
            .ranges
            .sample(1, [50, 51], &mut rng, &mut budget)
            .unwrap();
        deals.push(Deal {
            hand: h.sample_public(&holes[..3], &mut rng).unwrap(),
            coins: rng.gen(),
            post: rng.gen(),
        });
    }
    let serial = game.parallel_replays(&fit, &deals, 1).unwrap();
    for workers in [2, 3, 8] {
        let split = game.parallel_replays(&fit, &deals, workers).unwrap();
        assert_eq!(serial.values, split.values);
        assert_eq!(serial.stops, split.stops);
        for (expected, actual) in serial.traces.iter().zip(split.traces) {
            assert_eq!(expected.report(277), actual.report(277));
        }
    }
}
