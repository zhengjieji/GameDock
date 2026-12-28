//! Keep the eight logical random streams and all floating point updates
//! in their original order. An expensive multiway hand should not leave
//! seven workers idle at the end of every strategy snapshot.
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use std::sync::{mpsc, Mutex};

mod jam;

const CHUNK: usize = 8;
// Limit concurrent use of spare cores across unrelated requests.
static BUSY: AtomicUsize = AtomicUsize::new(0);

pub(super) struct Workers(pub(super) usize);
impl Workers {
    pub(super) fn acquire() -> Self {
        let hw = std::thread::available_parallelism().map_or(1, usize::from);
        let mut count = BUSY.load(Relaxed);
        loop {
            // Keep a minimum share for a new interactive request even when
            // another table already occupies a small machine.
            let n = hw.saturating_sub(count).clamp(hw.min(4), 20);
            match BUSY.compare_exchange_weak(count, count + n, Relaxed, Relaxed) {
                Ok(_) => return Self(n),
                Err(used) => count = used,
            }
        }
    }
}
impl Drop for Workers {
    fn drop(&mut self) {
        BUSY.fetch_sub(self.0, Relaxed);
    }
}

// All randomness shared between deals is consumed by the producer. Each
// worker owns a complete traversal, including its off-policy alternatives.
struct Deal {
    k: usize,
    h: Hand,
    selected: usize,
    correction: f64,
    response_weight: f64,
    coins: u64,
    post: u64,
    boards: u64,
    p: Vec<f64>,
}
struct Response {
    key: (u128, u8),
    prior: Mass,
    parent_bits: u8,
    separate: bool,
    p: Mass,
    pay: Mass,
    weight: f64,
    mean: f64,
    n: usize,
}
struct RootValue {
    k: usize,
    p: Vec<f64>,
    pay: Vec<f64>,
    weight: f64,
}
#[derive(Default)]
struct Updates {
    roots: Vec<RootValue>,
    responses: Vec<Response>,
}
impl Updates {
    fn apply(self, policy: &mut Policy) {
        for RootValue { k, p, pay, weight } in self.roots {
            policy.root[k].accumulate(&p, &pay, weight);
        }
        for Response {
            key,
            prior,
            parent_bits,
            separate,
            p,
            pay,
            weight,
            mean,
            n,
        } in self.responses
        {
            let cell = policy.cells.entry(key).or_insert_with(|| Cell {
                prior,
                parent_bits,
                n: n as u8,
                separate,
                ..Default::default()
            });
            if cell.separate {
                cell.update_nested(p, pay, weight);
            } else {
                let lo = pay[..n].iter().copied().fold(f64::INFINITY, f64::min);
                let hi = pay[..n].iter().copied().fold(f64::NEG_INFINITY, f64::max);
                cell.spread += (weight * (hi - lo)).powi(2);
                for (regret, &v) in cell.regret.iter_mut().zip(&pay[..n]) {
                    *regret += weight * (v - mean);
                }
            }
        }
    }
}
type ResultSet = Result<Updates, String>;
type Responses = Vec<mpsc::Receiver<ResultSet>>;
struct Task {
    deals: Vec<Deal>,
    reply: mpsc::Sender<ResultSet>,
}

impl Trial<'_> {
    fn walk(
        &mut self,
        h: &mut Hand,
        mut line: Line,
        responses: &mut Vec<Response>,
        mask: u16,
        mut own: [u8; MAX],
    ) -> Result<Chips, String> {
        while let Some(i) = h.actor() {
            let d = h.decision(i).ok_or("缺少响应行动")?;
            if !d.board.is_empty() {
                self.game.rollout(&mut self.post, h, line, self.rules)?;
                break;
            }
            let (moves, n, covered) = self.rules.responses(h, line, d);
            let k = class(d.hole);
            let key = (line.path, k as u8);
            let (p, prior) = if let Some(cell) = self.frozen.cells.get(&key) {
                (cell.strategy(), cell.prior)
            } else {
                let cold = if let Some(chart) = self.charts.get(&line.path) {
                    Game::project(chart.prior(k).unwrap(), &moves[..n], covered)
                } else if self.charts.len() < 1024 {
                    let chart = if self.rules.priced {
                        self.game
                            .book
                            .priced_response_chart(h, self.game.raises(line))
                    } else {
                        self.game.book.response_chart(h, self.game.raises(line))
                    }
                    .expect("valid preflop seat");
                    let p = Game::project(chart.prior(k).unwrap(), &moves[..n], covered);
                    self.charts.insert(line.path, Box::new(chart));
                    p
                } else {
                    self.game
                        .prior(self.rules, h, line, k, &moves[..n], covered)
                };
                (cold, cold)
            };
            let chosen = self.coins.choose(&p[..n], i, line);
            if mask & (1 << i) == 0 {
                moves[chosen].apply(h, i)?;
                line = line.push(chosen, moves[chosen]);
                continue;
            }
            let mut pay = [0.; 4];
            let mut result = [0.; MAX];
            let parent_bits = own[i];
            own[i] = (128 - line.path.leading_zeros()) as u8;
            let remaining = d.stack;
            for (j, &play) in moves[..n].iter().enumerate() {
                // When only this actor is updating, no one can observe
                // the continuation after the actor has folded.
                if play == Play::Fold && (j != chosen || mask == 1 << i) {
                    pay[j] = remaining as f64;
                    continue;
                }
                // The final arm owns the input state. Earlier arms still
                // receive a fresh copy, in the original reduction order.
                let mut copy;
                let branch = if j + 1 == n {
                    &mut *h
                } else {
                    copy = h.clone();
                    &mut copy
                };
                play.apply(branch, i)?;
                let evaluate = if j == chosen { mask } else { 1 << i };
                let values = self.walk(branch, line.push(j, play), responses, evaluate, own)?;
                pay[j] = values[i];
                if j == chosen {
                    result = values;
                }
            }
            let mean = pay.iter().zip(p).map(|(&v, q)| v * q).sum::<f64>();
            let weight = if i == self.game.actor {
                self.weight
            } else {
                self.weight * self.response_weight
            };
            responses.push(Response {
                key,
                prior,
                parent_bits,
                separate: self.rules.separate && n > 2,
                n,
                p,
                pay,
                weight,
                mean,
            });
            result[i] = mean;
            return Ok(result);
        }
        // Common extra runouts reduce the impact of a single lucky
        // showdown. These never enter an action or the independent EV test.
        h.mean_terminal_stacks(8, &mut self.boards.clone())
    }
}

// Root actions are already traversed for the opener. Only one branch
// updates the *other* seats. Mix their conditional sampling law with
// uniform exploration, preserving the original reach in expectation:
// E[1{selected == j} p_j / q_j] = p_j. Never charge this weight to
// the opener, to folded branches or to an exactly enumerated shove.
fn select_response(p: &[f64], epsilon: f64, ticket: impl FnOnce() -> f64) -> (usize, f64) {
    let live: f64 = p.iter().sum();
    if live <= 0. {
        return (p.len(), 0.);
    }
    let ticket = ticket();
    if epsilon == 0. || p.len() == 1 {
        return (draw(p, ticket * live), live);
    }
    let mut q = [0.; LIMIT];
    let q = &mut q[..p.len()];
    for (j, v) in q.iter_mut().enumerate() {
        *v = (1. - epsilon) * (p[j] / live) + epsilon / p.len() as f64;
    }
    let j = draw(q, ticket);
    (j, p[j] / q[j])
}

impl Game<'_> {
    fn enqueue(
        &self,
        seed: u64,
        steps: usize,
        frozen: &Policy,
        proposal: &super::super::deal::Proposal,
        queue: &mpsc::Sender<Task>,
        epsilon: f64,
    ) -> Result<Responses, String> {
        let mut rng = StdRng::seed_from_u64(seed);
        let mut budget = steps * 80 + 4096;
        let mut replies = Vec::with_capacity(steps.div_ceil(CHUNK));
        let mut deals = Vec::with_capacity(CHUNK);
        for step in 1..=steps {
            let (holes, _, correction) = self.ranges.training(proposal, &mut rng, &mut budget)?;
            let k = class(holes[self.actor]);
            let h = self.hand.sample_public(&holes[..self.seats], &mut rng)?;
            let p = frozen.root[k].strategy();
            // Condition the external trajectory on the opening player
            // continuing. A fold contains no response to update. Correct the
            // changed reach for every player other than the opening player.
            let skip = usize::from(self.options[0] == Play::Fold);
            // A fully enumerated response has no sampled update.
            let stop = frozen.shove.as_ref().map_or(p.len(), |s| s.slot);
            let ongoing = &p[skip..stop];
            let (offset, response_weight) = select_response(ongoing, epsilon, || rng.gen());
            let selected = skip + offset;

            deals.push(Deal {
                k,
                h,
                p,
                selected,
                correction,
                response_weight,
                coins: rng.gen(),
                post: rng.gen(),
                boards: rng.gen(),
            });
            if step % CHUNK == 0 || step == steps {
                let (reply, receive) = mpsc::channel();
                queue
                    .send(Task {
                        deals: std::mem::replace(&mut deals, Vec::with_capacity(CHUNK)),
                        reply,
                    })
                    .map_err(|_| "无法分发训练任务")?;
                replies.push(receive);
            }
        }
        Ok(replies)
    }

    fn play_deals(
        &self,
        deals: Vec<Deal>,
        frozen: &Policy,
        rules: Rules,
        charts: &mut Charts,
    ) -> ResultSet {
        let mut updates = Updates::default();
        for Deal {
            k,
            mut h,
            p,
            selected,
            correction,
            response_weight,
            coins,
            post,
            boards,
        } in deals
        {
            let mut pay = vec![0.; p.len()];
            let stop = frozen.shove.as_ref().map_or(p.len(), |s| s.slot);
            let mut trial = Trial {
                charts,
                rules,
                game: self,
                frozen,
                coins: Coins::new(coins),
                post: rules.rollout(post),
                weight: correction,
                response_weight,

                boards: StdRng::seed_from_u64(boards),
            };
            for (j, &play) in self.options.iter().enumerate() {
                if let Some(jam) = frozen.shove.as_ref().filter(|s| j == s.slot) {
                    pay[j] = jam.end[k];
                    continue;
                }
                if play == Play::Fold {
                    pay[j] = h.chips_at(self.actor).ok_or("缺少决策筹码")? as f64;
                    continue;
                }
                let mut copy;
                let branch = if j + 1 == stop {
                    &mut h
                } else {
                    copy = h.clone();
                    &mut copy
                };
                play.apply(branch, self.actor)?;
                if rules.integrate_jam && play == Play::Jam {
                    // This branch is traversed once on EVERY deal. Only
                    // defenders carry the opener's current reach, even
                    // when this was also the sampled opening action.
                    let root = rules.root(j, play);
                    pay[j] =
                        trial.jam_value(branch, root, &mut updates.responses, p[j])?[self.actor];
                    continue;
                }
                // The opener evaluates all alternatives. Other seats
                // update along one importance-weighted root branch.
                let mask = if j == selected && response_weight > 0. {
                    (1 << self.seats) - 1
                } else {
                    1 << self.actor
                };
                // Regret is counterfactual. Only the average strategy
                // includes the actor's own opening probability.
                let mut own = [0; MAX];
                own[self.actor] = u8::from(rules.root_reach);
                pay[j] = trial.walk(
                    branch,
                    rules.root(j, play),
                    &mut updates.responses,
                    mask,
                    own,
                )?[self.actor];
            }

            updates.roots.push(RootValue {
                k,
                p,
                pay,
                weight: trial.weight,
            });
        }
        Ok(updates)
    }

    // The independent continuation test freezes 0.19's sampling plan
    // and preflop profile to isolate the effect of the postflop policy.
    pub(super) fn fit(
        &self,
        seed: u64,
        steps: usize,
        lanes: usize,
        batch_size: usize,
        rules: Rules,
    ) -> Result<Fitted, String> {
        let mut initial = Policy::new(self.options.len());
        initial.shove = shove::Shove::build(self)?;
        if rules.chart {
            self.initialize_openings(&mut initial.root)?;
        }
        let workers = Workers::acquire();
        let mut policy = self.train_policy(
            initial,
            Plan {
                seed,
                steps,
                lanes,
                batch_size,
                rules,
            },
            workers.0,
        )?;
        for r in &mut policy.root {
            normalize(&mut r.average);
        }
        let mut cells = HashMap::with_capacity(policy.cells.len());
        for (key, cell) in policy.cells {
            if cell.sum.iter().any(|&x| x > 0.) {
                let mut p = cell.sum;
                normalize(&mut p[..cell.n as usize]);
                cells.insert(key, p);
            }
        }
        if let Some(jam) = policy.shove {
            jam.finish(&mut cells);
        }
        cells.shrink_to_fit();
        Ok(Fitted {
            rules,
            original: None,
            adjustment_per_class: 0,
            root: policy.root,
            cells,
        })
    }

    fn train_policy(&self, initial: Policy, plan: Plan, threads: usize) -> Result<Policy, String> {
        let Plan {
            seed,
            steps,
            lanes,
            batch_size,
            rules,
        } = plan;
        let mut stream = StdRng::seed_from_u64(seed ^ 0x1853_b25d_2d90_a1f3);
        let proposal = self.ranges.balanced(self.actor);
        let epsilon = if self.options.iter().any(|m| matches!(m, Play::Raise(_))) {
            rules.exploration
        } else {
            0.
        };
        let profile = RwLock::new(initial);
        let (queue, work) = mpsc::channel::<Task>();
        let inbox = Mutex::new(work);
        std::thread::scope(|scope| -> Result<(), String> {
            // Drop the sole task sender on all exits before joining workers.
            let queue = queue;
            let inbox = &inbox;
            let profile = &profile;
            for _ in 0..threads {
                std::thread::Builder::new()
                    .spawn_scoped(scope, move || {
                        let mut charts = Charts::new();
                        loop {
                            let task = inbox.lock().expect("training queue").recv();
                            let Ok(Task { deals, reply }) = task else {
                                break;
                            };
                            let update = profile
                                .read()
                                .map_err(|_| "策略不可用".to_owned())
                                .and_then(|p| self.play_deals(deals, &p, rules, &mut charts));
                            let _ = reply.send(update);
                        }
                    })
                    .map_err(|_| "无法启动训练线程")?;
            }
            let mut stamp = 0.;
            for start in (0..steps).step_by(batch_size) {
                let count = batch_size.min(steps - start);
                let step = start + count;
                {
                    let mut frozen = profile.write().map_err(|_| "策略不可用")?;
                    let Policy { root, shove, .. } = &mut *frozen;
                    if let Some(jam) = shove {
                        jam.step(root, step as f64 * count as f64);
                    }
                }

                let frozen = profile.read().map_err(|_| "策略不可用")?;
                let mut pending = Vec::with_capacity(lanes);
                for _ in 0..lanes {
                    pending.push(self.enqueue(
                        stream.gen(),
                        count,
                        &frozen,
                        &proposal,
                        &queue,
                        epsilon,
                    )?);
                }
                drop(frozen);
                let mut batches = Vec::with_capacity(lanes);
                for replies in pending {
                    let mut delta = Policy::new(self.options.len());
                    for reply in replies {
                        reply.recv().map_err(|_| "训练线程异常")??.apply(&mut delta);
                    }
                    batches.push(delta);
                }
                let mut profile = profile.write().map_err(|_| "策略不可用")?;
                for r in &mut profile.root {
                    let p = r.strategy();
                    for (v, x) in r.average.iter_mut().zip(p) {
                        *v += step as f64 * count as f64 * x;
                    }
                }
                stamp += step as f64 * count as f64;
                for delta in batches {
                    profile.merge(delta, stamp);
                }
            }
            let mut profile = profile.write().map_err(|_| "策略不可用")?;
            let keys: Vec<_> = profile.cells.keys().copied().collect();
            for key in keys {
                profile.collect(key, stamp);
            }
            Ok(())
        })?;

        profile.into_inner().map_err(|_| "策略不可用".to_owned())
    }
}

struct Plan {
    seed: u64,
    steps: usize,
    lanes: usize,
    batch_size: usize,
    rules: Rules,
}
#[cfg(test)]
#[test]
fn scheduling_preserves_every_regret_and_reach_with_partial_chunks() {
    use super::tests::{menu, three};
    let hand = three([41, 42]);
    let game = Game::new(&hand, 1, &menu()).unwrap();
    // An odd batch size leaves a tail packet in every stream. The final
    // partial epoch also exercises the distinct averaging weights.
    for rules in [Rules::V27, Rules::EXPLORE, Rules::INTEGRATED] {
        let solve = |threads| {
            let mut initial = Policy::new(game.options.len());
            initial.shove = shove::Shove::build(&game).unwrap();
            game.initialize_openings(&mut initial.root).unwrap();
            game.train_policy(
                initial,
                Plan {
                    seed: 7331,
                    steps: 61,
                    lanes: 3,
                    batch_size: 25,
                    rules,
                },
                threads,
            )
            .unwrap()
        };
        let baseline = solve(1);
        let parallel = solve(7);
        assert_eq!(
            baseline.root.iter().map(|r| r.visits).sum::<usize>(),
            3 * 61
        );
        for (a, b) in baseline.root.iter().zip(&parallel.root) {
            assert_eq!(a.visits, b.visits);
            assert_eq!(a.variation.to_bits(), b.variation.to_bits());
            assert_eq!(a.regret, b.regret);
            assert_eq!(a.average, b.average);
        }
        assert!(!baseline.cells.is_empty());
        assert_eq!(baseline.cells.len(), parallel.cells.len());
        for (key, a) in baseline.cells {
            let b = &parallel.cells[&key];
            assert_eq!(a.regret.map(f64::to_bits), b.regret.map(f64::to_bits));
            assert_eq!(a.sum.map(f64::to_bits), b.sum.map(f64::to_bits));
            assert_eq!(a.spread.to_bits(), b.spread.to_bits());
            assert_eq!(a.scale, b.scale);
            assert_eq!(a.used.to_bits(), b.used.to_bits());
        }
    }
}

#[test]
fn response_sampling_preserves_counterfactual_reach() {
    // The rest of the mass is assigned to folds and exact branches.
    // All interval boundaries here are representable binary fractions.
    let p = [0.25, 0.0625, 0., 0.1875];
    let eps = Rules::EXPLORE.exploration;
    assert_eq!(eps, 0.5);
    let mut counts = [0; 4];
    let mut integrated = [0.; 4];
    for k in 0..128 {
        let ticket = k as f64 / 128.;
        let (j, weight) = select_response(&p, eps, || ticket);
        counts[j] += 1;
        assert!(weight <= 1.);
        integrated[j] += weight / 128.;
        assert_eq!(
            select_response(&p, 0., || ticket),
            (draw(&p, ticket * 0.5), 0.5)
        );
    }
    assert_eq!(counts, [48, 24, 16, 40]);
    for (a, b) in integrated.iter().zip(p) {
        assert!((a - b).abs() < 1e-14);
    }
    for no_reach in [&[][..], &[0., 0.][..]] {
        assert_eq!(
            select_response(no_reach, eps, || panic!("unexpected draw")),
            (no_reach.len(), 0.)
        );
    }
    assert_eq!(select_response(&[0.125], eps, || 0.9), (0, 0.125));
    let tiny = [1e-280, 0.25];
    let (j, w) = select_response(&tiny, eps, || 0.);
    assert_eq!(j, 0);
    assert_eq!(w, 4. * tiny[0]);
}
