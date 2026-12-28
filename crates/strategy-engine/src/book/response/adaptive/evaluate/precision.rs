//! High-precision study of one exact holding against a fixed policy.
//! Each budget uses fresh deals, independent of the learner's first
//! evaluation, of range estimation and of the other study budget.
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

const SHARDS: usize = 64;
const BLOCK: usize = 128;

impl Moment {
    // Merge disjoint observations. Averaging standard errors would omit
    // between-shard variation and would be wrong even for equal shards.
    fn merge(&mut self, other: Self) {
        if other.n == 0 {
            return;
        }
        if self.n == 0 {
            *self = other;
            return;
        }
        let n = self.n + other.n;
        let delta = other.mean - self.mean;
        let fraction = other.n as f64 / n as f64;
        self.m2 += other.m2 + delta * delta * self.n as f64 * fraction;
        self.mean += delta * fraction;
        self.n = n;
        self.low = self.low.min(other.low);
        self.high = self.high.max(other.high);
    }
}

impl Totals {
    pub(super) fn merge(&mut self, other: Self) {
        self.mix.merge(other.mix);
        for (a, b) in self.vs_mix.iter_mut().zip(other.vs_mix) {
            a.merge(b);
        }
        for (a, b) in self.stats.iter_mut().zip(other.stats) {
            a.merge(b);
        }
        for (a, b) in self
            .diff
            .iter_mut()
            .flatten()
            .zip(other.diff.into_iter().flatten())
        {
            a.merge(b);
        }
        for (a, b) in self.traces.iter_mut().zip(other.traces) {
            a.merge(b);
        }
        for (a, b) in self
            .switches
            .iter_mut()
            .flatten()
            .zip(other.switches.into_iter().flatten())
        {
            for j in 0..16 {
                a.counts[j] += b.counts[j];
                a.from[j] += b.from[j];
                a.to[j] += b.to[j];
            }
        }
    }

    fn summary(&self, order: &[usize]) -> Value {
        let diff = order
            .iter()
            .map(|&i| {
                order
                    .iter()
                    .map(|&j| self.diff[i][j].se())
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        json!({
            "mix_ev":self.mix.mean,
            "ev":order.iter().map(|&i|self.stats[i].mean).collect::<Vec<_>>(),
            "se":order.iter().map(|&i|self.stats[i].se()).collect::<Vec<_>>(),
            "difference_se":diff,
        })
    }
}

fn stream(seed: u64, samples: usize, shard: usize) -> StdRng {
    // Separate domains even when a caller supplies the very same seed.
    // Explicit little-endian fields also avoid truncation on 32-bit hosts.
    let mut key = [0u8; 32];
    key[..8].copy_from_slice(b"rr-hand1");
    key[8..16].copy_from_slice(&seed.to_le_bytes());
    key[16..24].copy_from_slice(&(samples as u64).to_le_bytes());
    key[24..].copy_from_slice(&(shard as u64).to_le_bytes());
    StdRng::from_seed(key)
}

impl Game<'_> {
    // Independent policy lookup on the same deal. Only identical action
    // paths can share settlement and the path-indexed postflop rollout.
    fn paired_replays(&self, a: &Fitted, b: &Fitted, deals: &[Deal]) -> Result<[Block; 2], String> {
        let n = self.options.len();
        let mut blocks = std::array::from_fn(|_| Block {
            traces: vec![Breakdown::default(); n],
            values: Vec::with_capacity(n * deals.len()),
            stops: Vec::with_capacity(n * deals.len()),
        });
        for deal in deals {
            let mut trial = Holdout {
                coins: Coins::new(deal.coins),
                post: a.rules.rollout(deal.post),
                #[cfg(test)]
                probe: None,
            };
            for j in 0..n {
                let mut trace = Breakdown::default();
                let mut other = Follower {
                    policy: b,
                    matched: true,
                    untrained: 0,
                };
                let first = self.play_following(
                    deal.hand.clone(),
                    j,
                    a,
                    &mut trial,
                    &mut trace,
                    Some(&mut other),
                )?;
                let (second, trace_b) = if other.matched {
                    (
                        first,
                        Breakdown {
                            untrained: other.untrained,
                            ..trace.clone()
                        },
                    )
                } else {
                    let mut trace_b = Breakdown::default();
                    let result = self.play(deal.hand.clone(), j, b, &mut trial, &mut trace_b)?;
                    (result, trace_b)
                };
                for (block, ((gain, stop), mut t)) in
                    blocks.iter_mut().zip([(first, trace), (second, trace_b)])
                {
                    t.counts[stop as usize] += 1;
                    t.total[stop as usize] += gain;
                    block.traces[j].merge(t);
                    block.stops.push(stop);
                    block.values.push(gain);
                }
            }
        }
        Ok(blocks)
    }

    fn shard<const N: usize>(
        &self,
        fits: [&Fitted; N],
        samples: usize,
        mut rng: StdRng,
    ) -> Result<[Totals; N], String> {
        let hole = self.hand.decision(self.actor).ok_or("行动者不一致")?.hole;
        let k = class(hole);
        for fit in fits {
            let policy = &fit.root[k];
            if policy.visits == 0 || policy.average.len() != self.options.len() {
                return Err("指定起手牌没有足够训练样本".into());
            }
        }
        let mut total = std::array::from_fn(|_| Totals::new(self.options.len()));
        let mut budget = samples * 512 + 4096;
        let mut deals = Vec::with_capacity(BLOCK);
        for start in (0..samples).step_by(BLOCK) {
            deals.clear();
            for _ in 0..(samples - start).min(BLOCK) {
                let holes = self
                    .ranges
                    .sample(self.actor, hole, &mut rng, &mut budget)?;
                deals.push(Deal {
                    hand: self.hand.sample_public(&holes[..self.seats], &mut rng)?,
                    coins: rng.gen(),
                    post: rng.gen(),
                });
            }
            match fits.as_slice() {
                [a, b] => {
                    for ((t, fit), block) in total
                        .iter_mut()
                        .zip(fits)
                        .zip(self.paired_replays(a, b, &deals)?)
                    {
                        t.add_block(block, Some(&fit.root[k].average));
                    }
                }
                [a] => total[0].add_block(self.replays(a, &deals)?, Some(&a.root[k].average)),
                _ => return Err("精算模型数不符".into()),
            }
        }
        Ok(total)
    }

    pub(super) fn precision_halves(
        &self,
        policy: &Fitted,
        seed: u64,
        samples: usize,
        workers: usize,
    ) -> Result<[Totals; 2], String> {
        let [one] = self.precision_models([policy], seed, samples, workers)?;
        Ok(one)
    }

    pub(super) fn precision_models<const N: usize>(
        &self,
        fits: [&Fitted; N],
        seed: u64,
        samples: usize,
        workers: usize,
    ) -> Result<[[Totals; 2]; N], String> {
        if let [a, b] = fits.as_slice() {
            if a.rules != Rules::V27 || b.rules != Rules::INTEGRATED {
                return Err("应对模型的回放规则不兼容".into());
            }
        }
        let n = self.options.len();
        if samples < SHARDS || samples % SHARDS != 0 {
            return Err("精算任务规模不符".into());
        }
        // Never materialize a 131,072-deal game tree. Workers draw and
        // replay short runs. Reductions follow logical shard order even
        // when physical thread counts differ between machines.
        let next = AtomicUsize::new(0);
        let worker = || {
            let mut tasks = Vec::new();
            loop {
                let i = next.fetch_add(1, Relaxed);
                if i >= SHARDS {
                    break;
                }
                let total = self.shard(fits, samples / SHARDS, stream(seed, samples, i))?;
                tasks.push((i, total));
            }
            Ok::<_, String>(tasks)
        };
        let mut totals = std::thread::scope(|scope| {
            let mut jobs = Vec::new();
            for _ in 1..workers.min(SHARDS) {
                jobs.push(
                    std::thread::Builder::new()
                        .spawn_scoped(scope, worker)
                        .map_err(|_| "无法启动单手精算线程")?,
                );
            }
            let mut blocks = worker()?;
            for task in jobs {
                blocks.extend(task.join().map_err(|_| "单手精算线程异常")??);
            }
            Ok::<_, String>(blocks)
        })?;
        totals.sort_unstable_by_key(|(i, _)| *i);
        let mut halves = std::array::from_fn(|_| [Totals::new(n), Totals::new(n)]);
        for (i, blocks) in totals {
            for (model, block) in halves.iter_mut().zip(blocks) {
                model[i / (SHARDS / 2)].merge(block);
            }
        }
        if halves.iter().flatten().any(|a| a.mix.n != samples / 2) {
            return Err("单手精算发牌不足".into());
        }
        Ok(halves)
    }

    pub(in crate::book::response::adaptive) fn precision(
        &self,
        policy: &Fitted,
        seed: u64,
        samples: usize,
        choices: &[Value],
        workers: usize,
    ) -> Result<Value, String> {
        let order = self.presentation_order(choices)?;
        if order.len() != self.options.len() {
            return Err("精算任务规模不符".into());
        }
        let halves = self.precision_halves(policy, seed, samples, workers)?;
        let summaries = halves.each_ref().map(|half| half.summary(&order));
        let [mut total, second] = halves;
        total.merge(second);
        let mix_ev = total.mix.mean;
        let mix_se = total.mix.se();
        let vs_mix_se = order
            .iter()
            .map(|&i| total.vs_mix[i].se())
            .collect::<Vec<_>>();
        let mut result = self.report(policy, seed, samples, choices, total)?;
        result["halves"] = json!(summaries);
        result["mix_ev"] = json!(mix_ev);
        result["mix_se"] = json!(mix_se);
        result["vs_mix_se"] = json!(vs_mix_se);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::book::response::adaptive::tests::{menu, three};

    fn close(a: f64, b: f64) {
        assert!((a - b).abs() < 1e-9_f64 * (1. + b.abs()), "{a} versus {b}");
    }

    #[test]
    fn merged_moments_match_direct_means_errors_and_omissions() {
        let pieces = [
            vec![],
            vec![-31., 7., -31.],
            vec![151.],
            vec![0., 1.75, 36., 5., -42., 1.],
        ];
        let v: Vec<f64> = pieces.iter().flatten().copied().collect();
        let mut total = Moment::default();
        for part in pieces {
            let mut next = Moment::default();
            for x in part {
                next.add(x);
            }
            total.merge(next);
        }
        let n = v.len() as f64;
        let mean = v.iter().sum::<f64>() / n;
        let var = v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (n * (n - 1.));
        close(mean, total.mean);
        close(var.sqrt(), total.se());
        let mut loo: Vec<_> = (0..v.len())
            .map(|i| {
                v.iter()
                    .enumerate()
                    .filter(|(j, _)| *j != i)
                    .map(|(_, x)| x)
                    .sum::<f64>()
                    / (n - 1.)
            })
            .collect();
        loo.sort_by(f64::total_cmp);
        close(total.loo()[0], loo[0]);
        close(total.loo()[1], *loo.last().unwrap());
    }

    #[test]
    fn budget_seed_and_shard_define_independent_streams() {
        let mut starts = std::collections::HashSet::new();
        for seed in [0, 42, (1u64 << 53) - 1] {
            assert!(
                starts.insert(StdRng::seed_from_u64(seed ^ 0x7fc1_35a2_ed96_b078).gen::<u128>())
            );
            for count in [32_768, 131_072] {
                for shard in 0..SHARDS {
                    assert!(starts.insert(stream(seed, count, shard).gen::<u128>()));
                }
            }
        }
    }

    #[test]
    fn paired_precision_is_reproducible_and_respects_menu_order() {
        let hand = three([48, 45]);
        let mut choices = menu();
        let game = Game::new(&hand, 1, &choices).unwrap();
        let fit = game.train(19, 1024).unwrap();
        let first = game.precision(&fit, 41, 4096, &choices, 1).unwrap();
        let again = game.precision(&fit, 41, 4096, &choices, 7).unwrap();
        assert_eq!(first, again);
        assert_ne!(first["halves"][0]["ev"], first["halves"][1]["ev"]);
        assert_eq!(
            first["table"],
            game.evaluate(&fit, 41, 64, &choices).unwrap()["table"]
        );
        choices.reverse();
        let perm = game.precision(&fit, 41, 4096, &choices, 3).unwrap();
        for i in 0..4 {
            assert_eq!(perm["vs_mix_se"][i], first["vs_mix_se"][3 - i]);
            for metric in ["ev", "se", "frequency", "breakdown"] {
                assert_eq!(perm["actions"][i][metric], first["actions"][3 - i][metric]);
            }
            for j in 0..4 {
                for half in 0..2 {
                    assert_eq!(
                        perm["halves"][half]["difference_se"][i][j],
                        first["halves"][half]["difference_se"][3 - i][3 - j]
                    );
                }
                assert_eq!(
                    perm["actions"][i]["switch_to"][j],
                    first["actions"][3 - i]["switch_to"][3 - j]
                );
            }
        }
        assert_eq!(perm["mix_ev"], first["mix_ev"]);
        assert_eq!(perm["mix_se"], first["mix_se"]);
    }

    #[test]
    fn all_in_versus_weighted_replies_matches_complete_hu_counts() {
        // A hand-independent opponent policy would miss an accidental
        // class/response permutation. Use very different call rates.
        let hole = [48, 45];
        let hand = Hand::from_study(
            vec![20, 20],
            0,
            arena_core::Stakes {
                sb: 1,
                bb: 2,
                ..Default::default()
            },
            0,
            hole,
            &[],
            &[],
        )
        .unwrap();
        let choices = vec![
            json!({"action":"all_in","to":0}),
            json!({"action":"fold","to":0}),
        ];
        let game = Game::new(&hand, 0, &choices).unwrap();
        let mut policy = game.train(77, 1024).unwrap();
        let h = class(hole);
        let path = policy.rules.root(1, Play::Jam).path;
        let m = crate::hu_jam::matrix().unwrap();
        let total = m.prob[h].iter().sum::<f64>();
        let mut mean = 0.;
        let mut square = 0.;
        for k in 0..CLASSES {
            let call = if k / 13 == k % 13 || k / 13 < 2 {
                0.95
            } else {
                0.08
            };
            policy
                .cells
                .insert((path, k as u8), [1. - call, call, 0., 0.]);
            let p = m.prob[h][k] / total;
            let tie = m.tie[h][k];
            let win = m.equity[h][k] - tie / 2.;
            let lose = 1. - win - tie;
            // SB has 19 left, and wins 3 when BB folds. In a called
            // pot it finishes with 40, 20 or 0 chips including its SB.
            mean += p * ((1. - call) * 3. + call * (21. * win + tie - 19. * lose));
            square += p * ((1. - call) * 9. + call * (441. * win + tie + 361. * lose));
        }
        policy.root[h].average = vec![0.625, 0.375];
        let report = game.precision(&policy, 33, 131072, &choices, 4).unwrap();
        let value = report["actions"][0]["ev"].as_f64().unwrap();
        let se = report["actions"][0]["se"].as_f64().unwrap();
        let exact_se = ((square - mean * mean) / 131072.).sqrt();
        assert!(
            (value - mean).abs() < 4. * exact_se,
            "expected {mean}, got {value} +/- {se}"
        );
        assert!((se / exact_se - 1.).abs() < 0.03);
        close(report["mix_ev"].as_f64().unwrap(), 0.375 * value);
        close(report["mix_se"].as_f64().unwrap(), 0.375 * se);
        close(report["vs_mix_se"][0].as_f64().unwrap(), 0.625 * se);
        close(report["vs_mix_se"][1].as_f64().unwrap(), 0.375 * se);
    }
}

#[test]
fn shared_branches_preserve_both_complete_replays() {
    let mut panel: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../docs/examples/preflop-defenders.json"
    )))
    .unwrap();
    panel[0]["hero"] = json!("AsKd");
    let (hand, menu, _) = continuation::prepare_question(&panel[0]);
    let game = Game::new(&hand, hand.actor().unwrap(), &menu).unwrap();
    let a = game.train_with(73, 8192, Rules::V27).unwrap();
    let b = game.train_with(73, 8192, Rules::INTEGRATED).unwrap();
    let both = game.precision_models([&a, &b], 852, 16384, 3).unwrap();
    assert_ne!(both[0][0].stats, both[1][0].stats);
    for (fit, expected) in [&a, &b].into_iter().zip(both) {
        assert_eq!(game.precision_halves(fit, 852, 16384, 1).unwrap(), expected);
    }
    assert!(game.precision_models([&b, &a], 852, 64, 1).is_err());
}
