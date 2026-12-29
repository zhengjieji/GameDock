//! A small in-process cache for browsing other combinations, retrying
//! the same question or increasing the independent evaluation budget.
//! Neither the keys nor policies contain the student's private holding.
//! Only training is shared. Each caller evaluates its own cards and seed.
use super::{Fitted, Game, Play, STEPS};
use std::{
    collections::VecDeque,
    panic::{catch_unwind, resume_unwind, AssertUnwindSafe},
    sync::{mpsc, Arc, Mutex},
};

const MAX_ENTRIES: usize = 6;
const TOTAL_CELLS: usize = 524_288;
const MAX_KEY: usize = 32768;
static CACHE: Mutex<Cache<Fit>> = Mutex::new(Cache::new());

pub(super) struct Fit {
    policy: Fitted,
    pub(super) library: bool,
}

impl std::ops::Deref for Fit {
    type Target = Fitted;
    fn deref(&self) -> &Fitted {
        &self.policy
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Key {
    prefix: Vec<u8>,
    seed: u64,
    options: Vec<Play>,
    integrated: bool,
}
impl Key {
    fn new(game: &Game<'_>, seed: u64) -> Option<Self> {
        Some(Self {
            prefix: game.hand.public_preflop_key()?,
            seed,
            options: game.options.clone(),
            integrated: false,
        })
    }
}

type Outcome<T> = Result<Arc<T>, String>;

struct Entry<T> {
    key: Key,
    cells: usize,
    value: Arc<T>,
}

struct Flight<T> {
    key: Key,
    waiters: Vec<mpsc::Sender<Outcome<T>>>,
}

struct Cache<T> {
    ready: VecDeque<Entry<T>>,
    running: Vec<Flight<T>>,
}

impl<T> Cache<T> {
    const fn new() -> Self {
        Self {
            ready: VecDeque::new(),
            running: Vec::new(),
        }
    }
}

/// Atomically hit the LRU, join an existing fit, or become its sole owner.
/// In-flight entries are separate from the LRU so eviction cannot start
/// duplicate work, even for a fit that turns out to exceed the cell budget.
fn shared<T>(
    cache: &Mutex<Cache<T>>,
    key: Key,
    fit: impl FnOnce() -> Result<(T, usize), String>,
) -> Outcome<T> {
    {
        let mut state = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = state.ready.iter().position(|entry| entry.key == key) {
            let hit = state.ready.remove(i).expect("indexed cache entry");
            let value = Arc::clone(&hit.value);
            state.ready.push_front(hit);
            return Ok(value);
        }
        if let Some(active) = state.running.iter_mut().find(|job| job.key == key) {
            let (send, receive) = mpsc::channel();
            active.waiters.push(send);
            drop(state);
            return receive
                .recv()
                .unwrap_or_else(|_| Err("训练线程异常".into()));
        }
        state.running.push(Flight {
            key: key.clone(),
            waiters: Vec::new(),
        });
    }

    // Catch only to unregister the owner and release all waiters. No
    // partially trained value is reused, and the owner keeps its panic.
    let result = catch_unwind(AssertUnwindSafe(fit));
    let mut evicted = Vec::new();
    let mut state = cache.lock().unwrap_or_else(|e| e.into_inner());
    let index = state
        .running
        .iter()
        .position(|job| job.key == key)
        .expect("registered fit");
    let waiters = state.running.swap_remove(index).waiters;
    let outcome = match result {
        Err(panic) => {
            drop(state);
            drop(waiters);
            resume_unwind(panic);
        }
        Ok(Err(error)) => Err(error),
        Ok(Ok((fitted, cells))) => {
            let value = Arc::new(fitted);
            if cells <= TOTAL_CELLS && key.prefix.len() <= MAX_KEY {
                let mut total = cells + state.ready.iter().map(|e| e.cells).sum::<usize>();
                while state.ready.len() >= MAX_ENTRIES || total > TOTAL_CELLS {
                    let old = state.ready.pop_back().expect("entry to evict");
                    total -= old.cells;
                    evicted.push(old);
                }
                state.ready.push_front(Entry {
                    key,
                    cells,
                    value: Arc::clone(&value),
                });
            }
            Ok(value)
        }
    };
    drop(state);
    for waiter in waiters {
        let _ = waiter.send(outcome.clone());
    }
    // Destruction of a large evicted policy also happens outside the lock.
    drop(evicted);
    outcome
}

pub(super) fn trained(game: &Game<'_>, seed: u64) -> Result<Arc<Fit>, String> {
    with_responses(game, seed, false)
}

pub(super) fn with_responses(
    game: &Game<'_>,
    seed: u64,
    integrated: bool,
) -> Result<Arc<Fit>, String> {
    let train = || {
        if integrated {
            game.train_with(seed, STEPS, super::Rules::INTEGRATED)
        } else {
            game.train(seed, STEPS)
        }
    };
    let Some(mut key) = Key::new(game, seed) else {
        return Ok(Arc::new(Fit {
            policy: train()?,
            library: false,
        }));
    };
    // Same public prefix, seed and menu, but distinct training algorithms.
    // Only the original trainer can read the V27 library. Both algorithms
    // share the existing memory cap and request coalescing mechanism.
    key.integrated = integrated;
    let record = if integrated {
        None
    } else {
        super::library::find(&key.prefix, &key.options, seed)
    };
    shared(&CACHE, key, || {
        let policy = match record {
            Some(row) => row.load(game)?,
            None => train()?,
        };
        let cells = policy.cells.capacity();
        Ok((
            Fit {
                policy,
                library: record.is_some(),
            },
            cells,
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use arena_core::{Hand, Stakes, StudyAction};
    use serde_json::json;
    use std::thread;
    use std::time::{Duration, Instant};

    const TIMEOUT: Duration = Duration::from_secs(5);
    const FOLLOWERS: usize = 5;

    fn key(seed: u64) -> Key {
        Key {
            prefix: vec![2, 4],
            seed,
            options: vec![Play::Fold, Play::Call],
            integrated: false,
        }
    }

    // The owner finishes only once every duplicate has joined this flight.
    // Delaying the test threads with sleeps would not establish that fact.
    fn concurrent(
        cache: &Mutex<Cache<u64>>,
        key: &Key,
        fit: impl FnOnce() -> Result<(u64, usize), String> + Send,
    ) -> (thread::Result<Outcome<u64>>, Vec<Outcome<u64>>) {
        thread::scope(|scope| {
            let (started, ready) = mpsc::channel();
            let owner = scope.spawn(move || {
                shared(cache, key.clone(), || {
                    started.send(()).unwrap();
                    let deadline = Instant::now() + TIMEOUT;
                    while !cache.try_lock().is_ok_and(|state| {
                        state
                            .running
                            .iter()
                            .any(|job| job.key == *key && job.waiters.len() == FOLLOWERS)
                    }) {
                        assert!(Instant::now() < deadline, "duplicate callers did not join");
                        thread::yield_now();
                    }
                    fit()
                })
            });
            ready.recv_timeout(TIMEOUT).unwrap();
            let others = (0..FOLLOWERS)
                .map(|_| {
                    scope.spawn(|| shared(cache, key.clone(), || panic!("duplicate training")))
                })
                .collect::<Vec<_>>();
            let first = owner.join();
            let rest = others.into_iter().map(|job| job.join().unwrap()).collect();
            (first, rest)
        })
    }

    #[test]
    fn concurrent_callers_share_the_result_even_when_it_cannot_be_retained() {
        let cache = Mutex::new(Cache::new());
        let mut long = key(3);
        long.prefix.resize(MAX_KEY + 1, 0);
        for (k, cells, keep) in [
            (key(1), TOTAL_CELLS + 1, false),
            (long, 1, false),
            (key(2), 1, true),
        ] {
            let (owner, waiters) = concurrent(&cache, &k, || Ok((71, cells)));
            let first = owner.unwrap().unwrap();
            for value in waiters {
                assert!(Arc::ptr_eq(&first, &value.unwrap()));
            }
            let state = cache.lock().unwrap();
            assert!(state.running.is_empty());
            assert_eq!(state.ready.len(), usize::from(keep));
            drop(state);
            if keep {
                let hit = shared(&cache, k, || panic!("cache miss")).unwrap();
                assert!(Arc::ptr_eq(&hit, &first));
            }
        }
    }

    #[test]
    fn errors_and_panics_wake_all_waiters_and_allow_a_fresh_retry() {
        let cache = Mutex::new(Cache::new());
        let k = key(4);
        let (owner, rest) = concurrent(&cache, &k, || Err("fitting failed".into()));
        assert_eq!(owner.unwrap().unwrap_err(), "fitting failed");
        for result in rest {
            assert_eq!(result.unwrap_err(), "fitting failed");
        }
        let (owner, rest) = concurrent(&cache, &k, || panic!("aborted fit"));
        assert!(owner.is_err());
        for result in rest {
            assert_eq!(result.unwrap_err(), "训练线程异常");
        }
        let state = cache.lock().unwrap();
        assert!(state.running.is_empty() && state.ready.is_empty());
        drop(state);
        assert_eq!(*shared(&cache, k, || Ok((93, 3))).unwrap(), 93);
    }

    #[test]
    fn other_keys_train_and_evict_during_a_blocked_fit() {
        let cache = &Mutex::new(Cache::new());
        thread::scope(|scope| {
            let (started, ready) = mpsc::channel();
            let (finish, permit) = mpsc::channel();
            let job = scope.spawn(move || {
                shared(cache, key(0), || {
                    started.send(()).unwrap();
                    permit.recv_timeout(TIMEOUT).unwrap();
                    Ok((41, 1))
                })
            });
            ready.recv_timeout(TIMEOUT).unwrap();
            for i in 1..=MAX_ENTRIES as u64 + 1 {
                assert_eq!(*shared(cache, key(i), || Ok((i, 1))).unwrap(), i);
            }
            assert_eq!(cache.lock().unwrap().running.len(), 1);
            finish.send(()).unwrap();
            let value = job.join().unwrap().unwrap();
            let hit = shared(cache, key(0), || panic!("evicted pending fit")).unwrap();
            assert!(Arc::ptr_eq(&value, &hit));
        });
    }

    #[test]
    fn hits_refresh_lru_and_both_retention_limits_apply() {
        let cache = Mutex::new(Cache::new());
        for i in 0..MAX_ENTRIES as u64 {
            shared(&cache, key(i), || Ok((i, 1))).unwrap();
        }
        shared(&cache, key(0), || panic!("oldest entry lost")).unwrap();
        shared(&cache, key(20), || Ok((20, 1))).unwrap();
        {
            let state = cache.lock().unwrap();
            assert_eq!(state.ready.len(), MAX_ENTRIES);
            assert!(state.ready.iter().any(|e| e.key == key(0)));
            assert!(!state.ready.iter().any(|e| e.key == key(1)));
        }
        shared(&cache, key(21), || Ok((21, TOTAL_CELLS - 1))).unwrap();
        {
            let state = cache.lock().unwrap();
            assert_eq!(state.ready.len(), 2);
            assert!(state.ready[1].key == key(20));
        }
        shared(&cache, key(22), || Ok((22, TOTAL_CELLS))).unwrap();
        let state = cache.lock().unwrap();
        assert_eq!(state.ready.len(), 1);
        assert!(state.ready[0].key == key(22));
    }

    fn example(cards: [u8; 2], stack: u64, cap: u64, price: u64) -> Hand {
        Hand::from_study(
            vec![130, stack, 111],
            0,
            Stakes {
                sb: 1,
                bb: 2,
                ante: 1,
                rake_bps: 500,
                rake_cap: cap,
            },
            1,
            cards,
            &[],
            &[StudyAction {
                seat: 0,
                action: "raise_to".into(),
                to: price,
            }],
        )
        .unwrap()
    }
    #[test]
    fn keys_preserve_rules_and_prices_but_ignore_order_and_private_cards() {
        let choices = [
            json!({"action":"fold","to":0}),
            json!({"action":"call","to":0}),
            json!({"action":"all_in","to":0}),
        ];
        let h = example([8, 13], 210, 5, 9);
        let g = Game::new(&h, 1, &choices).unwrap();
        let key = Key::new(&g, 732).unwrap();
        assert!(
            key != Key {
                integrated: true,
                ..key.clone()
            }
        );
        let other = example([14, 46], 210, 5, 9);
        let other_game = Game::new(&other, 1, &choices).unwrap();
        assert!(key == Key::new(&other_game, 732).unwrap());
        assert!(key != Key::new(&g, 733).unwrap());
        for changed in [
            example([8, 13], 210, 6, 9),
            example([8, 13], 209, 5, 9),
            example([8, 13], 210, 5, 8),
        ] {
            assert!(key != Key::new(&Game::new(&changed, 1, &choices).unwrap(), 732).unwrap());
        }
        let mut swapped = choices.clone();
        swapped.swap(1, 2);
        assert!(key == Key::new(&Game::new(&h, 1, &swapped).unwrap(), 732).unwrap());
        assert!(key != Key::new(&Game::new(&h, 1, &choices[..2]).unwrap(), 732).unwrap());
        let train = trained(&g, 732).unwrap();
        assert!(Arc::ptr_eq(&train, &trained(&other_game, 732).unwrap()));
        assert_eq!(
            g.evaluate(&train, 732, 512, &choices).unwrap()["table"],
            other_game.evaluate(&train, 732, 512, &choices).unwrap()["table"]
        );
    }
}
