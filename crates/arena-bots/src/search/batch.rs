//! One shared rollout kernel for the bot, the sizing pilots and the final
//! review. Only the outer deals may run concurrently. Commit in seed order:
//! changing the reduction order changes the reported floating point values.
use super::*;
use std::sync::{
    atomic::{AtomicUsize, Ordering::Relaxed},
    mpsc,
};
use std::thread;
use thresholds::Rule;

struct Deal {
    assignment: [[u8; 2]; 9],
    values: Vec<f64>,
    replies: Option<response::Trace>,
    check: Option<thresholds::Trial>,
}

struct Scenario<'a> {
    sampled: &'a Hand,
    policies: &'a StdRng,
    board_seed: u64,
}

struct Plan<'a> {
    game: &'a Evaluation<'a>,
    d: Decision<'a>,
    actions: &'a [Action],
    seed: u64,
    deadline: Instant,
    explain: bool,
    seats: usize,
}

impl Batch {
    fn empty(plan: &Plan<'_>) -> Self {
        let n = plan.actions.len();
        let game = plan.game;
        Self {
            samples: 0,
            stats: Moments::new(
                n,
                matches!(game.purpose, Purpose::Review | Purpose::Responses),
            ),
            response_check: (game.purpose == Purpose::Responses)
                .then(|| thresholds::Report::new(n)),
            detail: game.fitted.filter(|_| plan.explain).map(|fit| {
                (
                    posterior::Marginals::new(fit, game.viewer),
                    response::Responses::new(game.viewer, plan.seats, n),
                )
            }),
        }
    }

    // No worker ever updates these arrays. In particular, a fast fold from
    // a later comparison can never replace an incomplete earlier deal.
    fn commit(&mut self, deal: &mut Deal, seats: usize) {
        if let Some((probabilities, reactions)) = &mut self.detail {
            probabilities.observe(&deal.assignment[..seats]);
            reactions.commit_with_cards(
                deal.replies.as_mut().expect("review trace"),
                &deal.assignment[..seats],
            );
        }
        self.samples += 1;
        self.stats.observe(&deal.values, self.samples);
        if let Some(report) = &mut self.response_check {
            report.observe(
                deal.check.as_ref().expect("paired responses"),
                &deal.values,
                self.samples,
            );
        }
    }
}

fn seeds(rng: &mut StdRng) -> [u64; 3] {
    [rng.gen(), rng.gen(), rng.gen()]
}

impl Plan<'_> {
    fn blank(&self) -> Deal {
        Deal {
            assignment: [[0; 2]; 9],
            values: vec![0.; self.actions.len()],
            replies: (self.explain && self.game.fitted.is_some())
                .then(|| response::Trace::new(self.game.viewer, self.actions.len())),
            check: (self.game.purpose == Purpose::Responses)
                .then(|| thresholds::Trial::new(self.actions.len())),
        }
    }

    fn simulate(
        &self,
        samples: usize,
        streams: [u64; 3],
        deal: &mut Deal,
        buffer: &mut arena_core::RolloutBuffer,
    ) -> Result<bool, String> {
        let Plan {
            game,
            actions,
            seed,
            deadline,
            ..
        } = *self;
        let Evaluation {
            root,
            viewer,
            fitted,
            coordinated,
            river,
            ..
        } = *game;
        if Instant::now() >= deadline {
            return Ok(false);
        }
        let d = self.d;
        let Deal {
            assignment,
            values,
            replies,
            check,
        } = deal;
        let mut dealer = StdRng::seed_from_u64(streams[0]);
        let policies = StdRng::seed_from_u64(streams[1]);
        // Voluntary chips are public evidence. Use a generic range independent
        // of identities, never carry a player's actions between hands.
        let mut ranges = StdRng::seed_from_u64(streams[2]);
        let mut second = None;
        let mut extra = (coordinated && d.board.len() < 5)
            .then(|| StdRng::seed_from_u64(seed ^ 0xdb25_15a7_d140_27e7 ^ samples as u64));
        let sampled = if let Some(line) = fitted {
            let Some(sampled) = line.sample(
                root,
                viewer,
                &mut dealer,
                &mut ranges,
                deadline,
                if replies.is_some() {
                    Some(posterior::Capture::Record(assignment))
                } else {
                    extra
                        .as_mut()
                        .map(|rng| posterior::Capture::Alternate(rng, &mut second))
                },
            )?
            else {
                return Ok(false);
            };
            sampled
        } else {
            root.sample_with(viewer, &mut dealer, |cards, acted, bet, paid| {
                if paid == 0 || (d.board.is_empty() && !acted) {
                    return true;
                }
                if ranges.gen_bool(0.07) {
                    return true;
                }
                let price = paid.max(d.bb) as f64 / d.bb as f64;
                let prior = estimate(cards, &[], d.opponents, 1, &mut ranges).unwrap();
                if d.board.is_empty() {
                    return prior >= (0.60 + 0.08 * price.ln()).min(0.94);
                }
                if paid > d.bb && prior < 0.60 {
                    return false;
                }
                if bet == 0 {
                    return true;
                }
                let equity = estimate(cards, d.board, d.opponents, 8, &mut ranges).unwrap();
                equity >= 1.0 / (d.opponents + 1) as f64
            })?
        };
        let scenario = Scenario {
            sampled: &sampled,
            policies: &policies,
            board_seed: seed ^ 0xc304_28f3_62b9_99a7 ^ samples as u64,
        };
        let mut shared = coordinated.then(|| {
            coordinated::Trial::new(
                policies.clone(),
                seed ^ 0xc304_28f3_62b9_99a7 ^ samples as u64,
                river,
            )
        });
        for (index, a) in actions.iter().enumerate() {
            if Instant::now() >= deadline {
                return Ok(false);
            }
            // Identical hypothetical private cards and runout for all actions.
            if let Some(shared) = &mut shared {
                let Some(value) = shared.evaluate(
                    fitted.unwrap(),
                    viewer,
                    *a,
                    &sampled,
                    second.as_ref(),
                    deadline,
                )?
                else {
                    return Ok(false);
                };
                values[index] = value;
                continue;
            }
            let mut base = Rule::Base([false; 2]);
            let Some(original) = self.play(
                &scenario,
                index,
                buffer,
                replies.as_mut(),
                check.is_some().then_some(&mut base),
            )?
            else {
                return Ok(false);
            };
            values[index] = original.0;
            if let Some(trial) = check {
                let Rule::Base(changed) = base else {
                    unreachable!()
                };
                trial.replies[0][index] = original.1;
                for (k, mut rule) in [Rule::Price, Rule::Guarded].into_iter().enumerate() {
                    let result = if changed[k] {
                        let Some(outcome) =
                            self.play(&scenario, index, buffer, None, Some(&mut rule))?
                        else {
                            return Ok(false);
                        };
                        outcome
                    } else {
                        original
                    };
                    trial.values[k][index] = result.0;
                    trial.replies[k + 1][index] = result.1;
                }
            }
        }
        // An over-budget final terminal draw also invalidates the entire trio.
        Ok(check.is_none() || Instant::now() < deadline)
    }

    fn play(
        &self,
        scenario: &Scenario<'_>,
        index: usize,
        buffer: &mut arena_core::RolloutBuffer,
        mut trace: Option<&mut response::Trace>,
        mut rule: Option<&mut Rule>,
    ) -> Result<Option<(f64, response::Reaction)>, String> {
        if rule.is_some() && Instant::now() >= self.deadline {
            return Ok(None);
        }
        let Evaluation {
            viewer,
            fitted,
            integrated,
            ..
        } = *self.game;
        let a = self.actions[index];
        let branch = buffer.reset(scenario.sampled)?;
        let mut decisions = scenario.policies.clone();
        let mut strongest = response::Reaction::None;
        if let Some(reactions) = &mut trace {
            reactions.begin(index);
        }
        branch.act(viewer, a.0, a.1)?;
        let mut step = 0;
        while let Some(p) = branch.actor() {
            if Instant::now() >= self.deadline {
                return Ok(None);
            }
            let actor = branch.decision(p).unwrap();
            let price = Price::hand(branch, p, actor, integrated);
            let next = if let Some(line) = fitted {
                line.respond(
                    actor,
                    posterior::Randomness::Sequential(&mut decisions),
                    step,
                    &price,
                    if p != viewer {
                        rule.as_deref_mut()
                    } else {
                        None
                    },
                )
            } else {
                continuation(actor, &mut decisions, step, &price)
            };
            let next = protect_split(next, branch, p, actor);
            if (rule.is_some() || trace.is_some())
                && actor.board.len() == self.d.board.len()
                && p != viewer
            {
                let reaction = if next == JAM && actor.stack == actor.call {
                    "call"
                } else {
                    next.0
                };
                strongest = strongest.max(response::Reaction::from_action(reaction));
                if let Some(reactions) = &mut trace {
                    reactions.act(p, reaction);
                }
            }
            branch.act(p, next.0, next.1)?;
            step += 1;
        }
        // Stack change from now. Refunds, odd chips, ties, rake and side pots
        // all flow through Hand. Inner boards never count as separate deals.
        let terminal = if integrated {
            let mut boards = StdRng::seed_from_u64(scenario.board_seed);
            branch.mean_terminal_stack(viewer, INTEGRATED_BOARDS, &mut boards)?
        } else {
            branch.stack_at(viewer).ok_or("Missing simulated seat")? as f64
        };
        let net = terminal - self.d.stack as f64;
        if let Some(reactions) = trace {
            reactions.end(net);
        }
        Ok(Some((net, strongest)))
    }

    fn serial(&self, rng: &mut StdRng, limit: usize) -> Result<Batch, String> {
        self.serial_loop::<false>(rng, limit, |_, _, _| {})
    }

    fn serial_loop<const TIMED: bool>(
        &self,
        rng: &mut StdRng,
        limit: usize,
        mut progress: impl FnMut(&Batch, &StdRng, Instant),
    ) -> Result<Batch, String> {
        let mut batch = Batch::empty(self);
        let mut deal = self.blank();
        let mut buffer = arena_core::RolloutBuffer::default();
        for index in 0..limit {
            // The policy choice takes the very next RNG draw. The three
            // seeds of a discarded deal must not move that draw forward.
            // This stack copy compiles out of ordinary searches and reviews.
            let previous = TIMED.then(|| rng.clone());
            let complete = self.simulate(index, seeds(rng), &mut deal, &mut buffer)?;
            if !complete || (TIMED && Instant::now() >= self.deadline) {
                if let Some(previous) = previous {
                    *rng = previous;
                }
                break;
            }
            batch.commit(&mut deal, self.seats);
            if TIMED && batch.samples >= 8 {
                let now = Instant::now();
                if now >= self.deadline {
                    break;
                }
                progress(&batch, rng, now);
            }
        }
        Ok(batch)
    }

    fn block(&self, start: usize, stream: &[[u64; 3]]) -> Result<Vec<Deal>, String> {
        let mut out = Vec::with_capacity(stream.len());
        let mut buffer = arena_core::RolloutBuffer::default();
        for (i, &triple) in stream.iter().enumerate() {
            let mut deal = self.blank();
            if !self.simulate(start + i, triple, &mut deal, &mut buffer)? {
                break;
            }
            out.push(deal);
        }
        Ok(out)
    }

    fn reduce(
        &self,
        batch: &mut Batch,
        limit: usize,
        inboxes: &[mpsc::Receiver<Result<Vec<Deal>, String>>],
    ) -> Result<(), String> {
        for id in 0..limit.div_ceil(CHUNK) {
            let mut rows = inboxes[id % inboxes.len()]
                .recv()
                .map_err(|_| "复盘计算线程中断")??;
            let target = (limit - id * CHUNK).min(CHUNK);
            for row in &mut rows {
                batch.commit(row, self.seats);
            }
            if rows.len() != target {
                break;
            }
        }
        Ok(())
    }

    fn parallel(&self, rng: &mut StdRng, limit: usize, lanes: usize) -> Result<Batch, String> {
        let mut batch = Batch::empty(self);
        // At most 240 KB of seeds, no private cards. The one mutable RNG
        // is consumed on the caller before scheduling any work.
        let streams = (0..limit).map(|_| seeds(rng)).collect::<Vec<_>>();
        let blocks = streams.chunks(CHUNK);
        thread::scope(|scope| {
            let mut inboxes = Vec::with_capacity(lanes);
            for lane in 0..lanes {
                let chunks = blocks.clone().enumerate().skip(lane).step_by(lanes);
                // Each lane may run at most one buffered block ahead.
                // Dropping all receivers releases senders on every early exit.
                let (tx, rx) = mpsc::sync_channel(1);
                thread::Builder::new()
                    .spawn_scoped(scope, move || {
                        for (id, seeds) in chunks {
                            let result = self.block(id * CHUNK, seeds);
                            let full = result.as_ref().is_ok_and(|v| v.len() == seeds.len());
                            if tx.send(result).is_err() || !full {
                                break;
                            }
                        }
                    })
                    .map_err(|_| "无法启动复盘计算线程")?;
                inboxes.push(rx);
            }
            self.reduce(&mut batch, limit, &inboxes)?;
            Ok(batch)
        })
    }
}

const CHUNK: usize = 8;
// Spare cores are shared by simultaneous reviews, including calls
// from the standalone Rust library without an HTTP admission limit.
static ACTIVE: AtomicUsize = AtomicUsize::new(0);
struct Workers(usize);
impl Workers {
    fn allocation(cores: usize, limit: usize, active: usize) -> usize {
        // Reserve the caller's core. On machines with room for three
        // parallel reviews, no two clients can consume the third's share.
        let available = cores.saturating_sub(1);
        let share = (available / 3).clamp(2, 8);
        let slots = limit
            .div_ceil(64)
            .min(share)
            .min(available.min(24).saturating_sub(active));
        if slots < 2 {
            0
        } else {
            slots
        }
    }
    fn acquire(limit: usize) -> Self {
        let cores = thread::available_parallelism().map_or(1, usize::from);
        let mut active = ACTIVE.load(Relaxed);
        loop {
            let n = Self::allocation(cores, limit, active);
            if n < 2 {
                return Self(0);
            }
            match ACTIVE.compare_exchange_weak(active, active + n, Relaxed, Relaxed) {
                Ok(_) => return Self(n),
                Err(actual) => active = actual,
            }
        }
    }
}
impl Drop for Workers {
    fn drop(&mut self) {
        if self.0 != 0 {
            ACTIVE.fetch_sub(self.0, Relaxed);
        }
    }
}

impl Evaluation<'_> {
    pub(super) fn timed_batch(
        &self,
        actions: &[Action],
        rng: &mut StdRng,
        window: &Window,
        progress: impl FnMut(&Batch, &StdRng, Instant),
    ) -> Result<Batch, String> {
        debug_assert!(self.purpose == Purpose::Play);
        let plan = self.plan(actions, window.seed, window.deadline, false)?;
        plan.serial_loop::<true>(rng, window.max_samples, progress)
    }

    fn plan<'a>(
        &'a self,
        actions: &'a [Action],
        seed: u64,
        deadline: Instant,
        explain: bool,
    ) -> Result<Plan<'a>, String> {
        Ok(Plan {
            game: self,
            d: self
                .root
                .decision(self.viewer)
                .ok_or("Missing public decision")?,
            actions,
            seed,
            deadline,
            explain,
            seats: self.root.stacks().len(),
        })
    }

    pub(super) fn batch(
        &self,
        actions: &[Action],
        seed: u64,
        rng: &mut StdRng,
        max_samples: usize,
        deadline: Instant,
        explain: bool,
    ) -> Result<Batch, String> {
        let plan = self.plan(actions, seed, deadline, explain)?;
        if self.purpose != Purpose::Play && !self.integrated {
            return Ok(Batch::empty(&plan));
        }
        // Live bot searches keep their time budget and single-thread
        // behaviour. Pilot batches also have a separate discovery deadline.
        if self.purpose != Purpose::Play
            && max_samples >= 128
            && deadline.saturating_duration_since(Instant::now()) >= Duration::from_millis(5)
        {
            let workers = Workers::acquire(max_samples);
            if workers.0 >= 2 {
                return plan.parallel(rng, max_samples, workers.0);
            }
        }
        plan.serial(rng, max_samples)
    }
}

#[cfg(test)]
mod paired;

#[cfg(test)]
mod tests {
    use super::*;
    use arena_core::{Stakes, StudyAction};

    #[test]
    fn simultaneous_reviews_share_spare_cores() {
        for cores in 1usize..=128 {
            let mut used = 0;
            let full = Workers::allocation(cores, 10_000, used);
            for i in 0..16 {
                let n = Workers::allocation(cores, 10_000, used);
                assert!(n == 0 || (2..=8).contains(&n));
                if cores >= 7 && i < 3 {
                    assert_eq!(n, full);
                }
                used += n;
                assert!(used <= cores.saturating_sub(1).min(24));
            }
        }
        assert_eq!(Workers::allocation(32, 10_000, 16), 8);
        assert_eq!(Workers::allocation(32, 128, 0), 2);
    }

    pub(super) fn spot() -> Hand {
        // A short blind moves all-in. Two opponents can continue playing
        // for a side pot. No cards besides the viewer's hand are known.
        let history = [
            (3, "raise_to", 7),
            (0, "call", 0),
            (1, "call", 0),
            (2, "call", 0),
            (1, "raise_to", 22),
            (2, "call", 0),
        ]
        .map(|(seat, action, to)| StudyAction {
            seat,
            action: action.into(),
            to,
        });
        Hand::from_study(
            vec![200, 30, 180, 150],
            0,
            Stakes {
                sb: 1,
                bb: 2,
                ante: 1,
                rake_bps: 500,
                rake_cap: 6,
            },
            3,
            [34, 18],
            &[31, 14, 39],
            &history,
        )
        .unwrap()
    }

    fn compare(a: &Batch, b: &Batch, root: &Hand) {
        assert_eq!(a.samples, b.samples);
        let bits = |v: &Stats| [v.mean.to_bits(), v.m2.to_bits()];
        assert_eq!(
            a.stats.results.iter().map(bits).collect::<Vec<_>>(),
            b.stats.results.iter().map(bits).collect::<Vec<_>>()
        );
        assert_eq!(
            a.stats
                .paired
                .iter()
                .flatten()
                .map(bits)
                .collect::<Vec<_>>(),
            b.stats
                .paired
                .iter()
                .flatten()
                .map(bits)
                .collect::<Vec<_>>()
        );
        if a.samples >= 2 {
            for i in 0..a.stats.results.len() {
                let bounds = |v: &Batch| v.stats.sensitivity.as_ref().map(|s| s.row(i, v.samples));
                assert_eq!(bounds(a), bounds(b));
            }
        }
        if a.samples > 0 {
            let explain = |x: &Batch| {
                x.detail
                    .as_ref()
                    .map(|(m, r)| review::breakdown(root, 3, m, r))
            };
            assert_eq!(explain(a), explain(b));
        }
    }

    fn check(f: impl FnOnce(&mut Plan<'_>)) {
        let root = spot();
        let fit = posterior::Ranges::fit(&root, 3, crate::book::embedded().unwrap(), None)
            .unwrap()
            .unwrap();
        let eval = Evaluation {
            root: &root,
            viewer: 3,
            fitted: Some(&fit),
            integrated: true,
            coordinated: false,
            river: None,
            purpose: Purpose::Review,
        };
        let d = root.decision(3).unwrap();
        let actions = [
            FOLD,
            CALL,
            requested_raise(d, 49).unwrap(),
            requested_raise(d, 55).unwrap(),
            JAM,
        ];
        f(&mut Plan {
            game: &eval,
            d,
            actions: &actions,
            seed: 2603001961,
            deadline: Instant::now() + Duration::from_secs(90),
            explain: true,
            seats: 4,
        });
    }

    #[test]
    fn chunks_preserve_ev_uncertainty_ranges_and_rng() {
        check(|p| {
            for details in [false, true] {
                p.explain = details;
                let mut reference = StdRng::seed_from_u64(5119);
                let mut initial = reference.clone();
                let a = p.serial(&mut reference, 139).unwrap();
                assert_eq!(a.samples, 139);
                for n in [2, 3, 8] {
                    let mut trial = initial.clone();
                    let b = p.parallel(&mut trial, 139, n).unwrap();
                    compare(&a, &b, p.game.root);
                    assert_eq!(reference, trial);
                }
                p.deadline = Instant::now();
                let expired = p.parallel(&mut initial, 139, 4).unwrap();
                assert_eq!(expired.samples, 0);
                assert!(expired
                    .stats
                    .results
                    .iter()
                    .all(|s| s.mean == 0. && s.m2 == 0.));
                p.deadline = Instant::now() + Duration::from_secs(90);
            }
        });
    }

    #[test]
    fn deadline_keeps_only_the_contiguous_prefix_even_if_later_lanes_finish_first() {
        check(|p| {
            let source = StdRng::seed_from_u64(907);
            let limit = CHUNK * 4 + 3;
            let mut stream = source.clone();
            let rows = (0..limit).map(|_| seeds(&mut stream)).collect::<Vec<_>>();
            for stop in [
                0,
                1,
                CHUNK - 1,
                CHUNK,
                CHUNK + 3,
                3 * CHUNK + 4,
                limit - 1,
                limit,
            ] {
                let (tx, rx): (Vec<_>, Vec<_>) = (0..3).map(|_| mpsc::channel()).unzip();
                // Lane zero finishes last. Only the lane that hit its
                // deadline is short. Later results from other lanes exist.
                for lane in [2, 1, 0] {
                    for (idx, chunk) in rows.chunks(CHUNK).enumerate().skip(lane).step_by(3) {
                        let start = idx * CHUNK;
                        let size = if start <= stop && stop < start + chunk.len() {
                            stop - start
                        } else {
                            chunk.len()
                        };
                        tx[lane].send(p.block(start, &chunk[..size])).unwrap();
                        if size < chunk.len() {
                            break;
                        }
                    }
                }
                drop(tx);
                let mut got = Batch::empty(p);
                p.reduce(&mut got, limit, &rx).unwrap();
                assert_eq!(got.samples, stop);
                compare(
                    &got,
                    &p.serial(&mut source.clone(), stop).unwrap(),
                    p.game.root,
                );
            }
        });
    }
}
