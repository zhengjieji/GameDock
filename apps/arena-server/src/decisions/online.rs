//! Keep the normal validation path on the CPU worker. A second worker can
//! claim the same one-shot validator if the first stops making progress.
use super::*;
use arena_bots::{PlayModel, PlaySnapshot, TimedSearch};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::sync::{Semaphore, SemaphorePermit};

type Estimate = Result<Value, Failure>;
type Slot = (SemaphorePermit<'static>, usize);
static WORKERS: Semaphore = Semaphore::const_new(SEARCH_SLOTS);

// Admission limits live requests, and is held until the one-shot validator
// returns. A worker may outlive that request after a handoff. Do not count
// it as another live caller or let its replacement oversubscribe the CPU.
async fn worker_slot(
    pool: &'static Semaphore,
    hard: Instant,
) -> Result<SemaphorePermit<'static>, Failure> {
    if Instant::now() >= hard {
        return Err(expired());
    }
    tokio::time::timeout_at(tokio::time::Instant::from_std(hard), pool.acquire())
        .await
        .map_err(|_| expired())?
        .map_err(|_| unavailable())
}
struct Gate<F> {
    finish: Option<F>,
    clock: Clock,
    latest: Option<PlaySnapshot>,
}

pub(super) async fn run(
    clock: Clock,
    q: Query,
    hand: arena_core::Hand,
    actor: usize,
    slot: Slot,
    finish: impl FnOnce(Clock, Estimate) -> Response + Send + 'static,
) -> Result<Response, Failure> {
    let model = match q.range_model {
        Some(RangeModel::ConditionedV3) => PlayModel::ConditionedV3,
        Some(RangeModel::ConditionedV2) => PlayModel::ConditionedV2,
        Some(RangeModel::ConditionedV1) => PlayModel::ConditionedV1,
        None if q.conditioned => PlayModel::ConditionedV1,
        _ => PlayModel::Legacy,
    };
    let reserve = if slot.1 > 1 {
        (q.budget_ms / 12).clamp(1, 18)
    } else {
        (q.budget_ms / 20).clamp(1, 5)
    };
    let hard = clock.deadline(Duration::from_millis(q.budget_ms));
    let cutoff = hard - Duration::from_millis(reserve);
    let (admission, active) = slot;
    let worker = match worker_slot(&WORKERS, hard).await {
        Ok(permit) => permit,
        Err(cause) => return Ok(finish(clock, Err(cause))),
    };
    dispatch(
        clock,
        (worker, active),
        cutoff,
        hard,
        move |seed, deadline, publish| {
            let options = TimedSearch {
                seed,
                deadline,
                max_samples: q.max_samples,
                model,
                use_book: q.use_book,
                include_to: q.include_to,
            };
            arena_bots::search_until(&hand, actor, options, publish).map_err(|msg| {
                if msg == "搜索截止时间已到" {
                    expired()
                } else {
                    invalid(msg)
                }
            })
        },
        move |clock, result| {
            let _admission = admission;
            finish(clock, result)
        },
    )
    .await
}

async fn dispatch(
    clock: Clock,
    (permit, active): Slot,
    cutoff: Instant,
    hard: Instant,
    search: impl FnOnce(u64, Instant, &mut dyn FnMut(PlaySnapshot)) -> Estimate + Send + 'static,
    finish: impl FnOnce(Clock, Estimate) -> Response + Send + 'static,
) -> Result<Response, Failure> {
    let gate = Arc::new(Mutex::new(Gate {
        finish: Some(finish),
        clock,
        latest: None,
    }));
    let worker = Arc::clone(&gate);
    let mut task = tokio::task::spawn_blocking(move || {
        // A late worker still counts towards the CPU cap even when a response
        // has already been issued on a different thread.
        let _permit = permit;
        let start = || -> Result<_, Failure> {
            if Instant::now() >= hard {
                return Err(expired());
            }
            worker.lock().map_err(|_| unavailable())?.clock.mark();
            let seed = OsRng.gen_range(0..(1u64 << 53));
            let now = Instant::now();
            let minimum = now + Duration::from_millis(1);
            if minimum > hard {
                return Err(expired());
            }
            // Small budgets retain the previous minimum window, bounded by
            // the original admission deadline. No new relative timer.
            let deadline = cutoff.max(minimum);
            let mut state = worker.lock().map_err(|_| unavailable())?;
            if state.finish.is_none() {
                return Err(expired());
            }
            state.clock.begin_search(active, deadline - now);
            Ok((seed, deadline))
        };
        let result = start().and_then(|(seed, deadline)| {
            search(seed, deadline, &mut |snapshot| {
                let old = {
                    let Ok(mut state) = worker.lock() else { return };
                    if state.finish.is_none() {
                        return;
                    }
                    state.latest.replace(snapshot)
                };
                drop(old);
            })
        });
        let (mut timer, finish) = {
            let mut state = worker.lock().ok()?;
            (state.clock, state.finish.take()?)
        };
        if let Ok(value) = &result {
            timer.observed(value, false);
        }
        Some(finish(timer, result))
    });
    // Allow cooperative completion first. Never hold the gate across an
    // await, snapshot scoring, authentication, room lock or storage I/O.
    let alarm = (cutoff + Duration::from_millis(1)).min(hard);
    for at in [alarm, hard] {
        tokio::select! {
            biased;
            response = &mut task => return response.ok().flatten().ok_or_else(unavailable),
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(at)) => {}
        }
        let claim = {
            let mut state = gate.lock().map_err(|_| unavailable())?;
            if state.finish.is_none() {
                break;
            }
            if state.latest.is_none() && Instant::now() < hard {
                continue;
            }
            (
                state.clock,
                state.finish.take().ok_or_else(unavailable)?,
                state.latest.take(),
            )
        };
        let (mut timer, finish, latest) = claim;
        return tokio::task::spawn_blocking(move || {
            let result = latest
                .map(|snapshot| {
                    let value = snapshot.into_value();
                    timer.observed(&value, true);
                    value
                })
                .ok_or_else(expired);
            finish(timer, result)
        })
        .await
        .map_err(|_| unavailable());
    }
    task.await.ok().flatten().ok_or_else(unavailable)
}

#[cfg(test)]
mod tests;
