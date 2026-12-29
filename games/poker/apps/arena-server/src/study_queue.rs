//! Interactive study requests can arrive together when several players
//! finish a hand. Keep a short FIFO wait separate from the simulation
//! clock. Never put table commands or live decisions in this queue.
use super::{auth, err, unavailable, Directory, HeaderMap, Json, Reply, StatusCode, Value};
use std::time::Duration;
use tokio::sync::{Semaphore, SemaphorePermit};
use tokio::time::timeout;

pub(super) struct StudyQueue {
    running: Semaphore,
    waiting: Semaphore,
}

impl StudyQueue {
    pub(super) const fn new() -> Self {
        Self {
            running: Semaphore::const_new(3),
            waiting: Semaphore::const_new(3),
        }
    }

    async fn reserve(&self, wait: Duration) -> Option<SemaphorePermit<'_>> {
        if let Ok(p) = self.running.try_acquire() {
            return Some(p);
        }
        // Hold the waiting slot only until admission, timeout or cancellation.
        let _waiter = self.waiting.try_acquire().ok()?;
        timeout(wait, self.running.acquire()).await.ok()?.ok()
    }

    pub(super) async fn run(
        &'static self,
        service: Directory,
        headers: HeaderMap,
        work: impl FnOnce() -> Result<Value, String> + Send + 'static,
    ) -> Reply {
        let permit = self.reserve(Duration::from_millis(350)).await;
        checked_work(service, headers, permit, "分析队列繁忙，请稍后再试", work).await
    }
}

/// Keep the same session through admission, blocking-pool dispatch and delivery.
/// The river solver supplies its own immediate permit instead of joining a queue.
pub(super) async fn checked_work(
    service: Directory,
    headers: HeaderMap,
    permit: Option<SemaphorePermit<'static>>,
    busy: &'static str,
    work: impl FnOnce() -> Result<Value, String> + Send + 'static,
) -> Reply {
    let session = auth::session(&headers);
    service.auth.recheck(session)?;
    let permit = permit.ok_or_else(|| err(StatusCode::TOO_MANY_REQUESTS, busy))?;
    let compute = if service.auth.platform() {
        Some(
            super::jobs::WORKERS
                .try_acquire()
                .map_err(|_| err(StatusCode::TOO_MANY_REQUESTS, busy))?,
        )
    } else {
        None
    };
    let worker = service.clone();
    let token = session.to_owned();
    let result = tokio::task::spawn_blocking(move || {
        // A disconnected client must not release a slot still in use.
        let _permit = (permit, compute);
        worker.auth.recheck(&token)?;
        work()
            .map(Json)
            .map_err(|msg| err(StatusCode::UNPROCESSABLE_ENTITY, &msg))
    })
    .await;
    service.auth.recheck(session)?;
    result.map_err(|_| unavailable())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Service, State};
    use serde_json::json;
    use std::{
        future::Future,
        task::{Context, Waker},
    };
    use tokio::sync::oneshot;

    async fn login() -> (Directory, HeaderMap) {
        let key = "c".repeat(64);
        let service = Directory::new(Service {
            auth: auth::Access::with_test_account(&key),
            tables: Default::default(),
            store: None,
        });
        let input = serde_json::from_value(json!({"username":"member","key":key})).unwrap();
        let Json(reply) = auth::login(State(service.clone()), Json(input))
            .await
            .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-session",
            reply["session"].as_str().unwrap().parse().unwrap(),
        );
        service.auth.recheck(auth::session(&headers)).unwrap();
        (service, headers)
    }

    async fn logout(service: Directory, headers: HeaderMap) {
        let Json(reply) = auth::logout(State(service), headers).await.unwrap();
        assert_eq!(reply["authenticated"], false);
    }

    #[tokio::test]
    async fn logout_while_waiting_discards_work_and_takes_priority_over_capacity() {
        static QUEUE: StudyQueue = StudyQueue::new();
        let (service, headers) = login().await;
        let full = QUEUE.running.acquire_many(3).await.unwrap();
        let (entered, mut started) = oneshot::channel();
        let mut request = Box::pin(QUEUE.run(service.clone(), headers.clone(), move || {
            entered.send(()).unwrap();
            Ok(json!(42))
        }));
        assert!(request
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
            .is_pending());
        assert_eq!(QUEUE.waiting.available_permits(), 2);
        let remaining = QUEUE.waiting.acquire_many(2).await.unwrap();
        let busy = QUEUE
            .run(service.clone(), headers.clone(), || unreachable!())
            .await;
        assert_eq!(busy.unwrap_err().0, StatusCode::TOO_MANY_REQUESTS);
        logout(service.clone(), headers.clone()).await;
        let revoked = QUEUE.run(service, headers, || unreachable!()).await;
        assert_eq!(revoked.unwrap_err().0, StatusCode::UNAUTHORIZED);
        drop((remaining, full));
        assert_eq!(request.await.unwrap_err().0, StatusCode::UNAUTHORIZED);
        assert_eq!(
            started.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        );
        assert_eq!(QUEUE.running.available_permits(), 3);
        assert_eq!(QUEUE.waiting.available_permits(), 3);
    }

    #[test]
    fn logout_after_admission_before_blocking_worker_starts() {
        static QUEUE: StudyQueue = StudyQueue::new();
        // Hold the sole blocking worker so the request is admitted but its
        // closure cannot begin until we explicitly release the worker.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            let (service, headers) = login().await;
            let (ready, busy) = oneshot::channel();
            let (release, resume) = oneshot::channel();
            let blocker = tokio::task::spawn_blocking(move || {
                ready.send(()).unwrap();
                resume.blocking_recv().unwrap();
            });
            busy.await.unwrap();
            let (entered, mut started) = oneshot::channel();
            let mut request = Box::pin(QUEUE.run(service.clone(), headers.clone(), move || {
                entered.send(()).unwrap();
                Ok(json!(42))
            }));
            assert!(request
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending());
            assert_eq!(QUEUE.running.available_permits(), 2);
            logout(service, headers).await;
            release.send(()).unwrap();
            blocker.await.unwrap();
            assert_eq!(request.await.unwrap_err().0, StatusCode::UNAUTHORIZED);
            assert_eq!(
                started.try_recv(),
                Err(oneshot::error::TryRecvError::Closed)
            );
            assert_eq!(QUEUE.running.available_permits(), 3);
        });
    }

    #[tokio::test]
    async fn logout_during_work_withholds_result_and_releases_capacity() {
        static QUEUE: StudyQueue = StudyQueue::new();
        let (service, headers) = login().await;
        let (entered, started) = oneshot::channel();
        let (release, resume) = oneshot::channel();
        let request = tokio::spawn(QUEUE.run(service.clone(), headers.clone(), move || {
            entered.send(()).unwrap();
            resume.blocking_recv().unwrap();
            Ok(json!({"private":42}))
        }));
        started.await.unwrap();
        logout(service, headers).await;
        assert_eq!(QUEUE.running.available_permits(), 2);
        release.send(()).unwrap();
        let (status, Json(reply)) = request.await.unwrap().unwrap_err();
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        assert!(reply.get("private").is_none());
        assert_eq!(QUEUE.running.available_permits(), 3);
    }

    #[tokio::test]
    async fn fifo_waiters_release_capacity_on_cancellation_and_admission() {
        let gate = StudyQueue::new();
        let mut busy: Vec<_> = (0..3)
            .map(|_| gate.running.try_acquire().unwrap())
            .collect();
        let join = || Box::pin(gate.reserve(Duration::from_secs(10)));
        let mut cx = Context::from_waker(Waker::noop());
        let mut first = join();
        let mut cancel = join();
        let mut third = join();
        for q in [&mut first, &mut cancel, &mut third] {
            assert!(q.as_mut().poll(&mut cx).is_pending());
        }
        assert_eq!(gate.waiting.available_permits(), 0);
        assert!(gate.reserve(Duration::from_secs(10)).await.is_none());
        drop(cancel);
        assert_eq!(gate.waiting.available_permits(), 1);
        let mut last = join();
        assert!(last.as_mut().poll(&mut cx).is_pending());
        drop(busy.pop());
        assert!(last.as_mut().poll(&mut cx).is_pending());
        assert!(third.as_mut().poll(&mut cx).is_pending());
        let first = first.await.unwrap();
        assert_eq!(gate.waiting.available_permits(), 1);
        drop(first);
        assert!(last.as_mut().poll(&mut cx).is_pending());
        drop(third.await.unwrap());
        drop(last.await.unwrap());
        drop(busy);
        assert_eq!(gate.running.available_permits(), 3);
        assert_eq!(gate.waiting.available_permits(), 3);
    }

    #[tokio::test]
    async fn expired_request_does_not_run_later() {
        let gate = StudyQueue::new();
        let full = gate.running.acquire_many(3).await.unwrap();
        assert!(gate.reserve(Duration::from_millis(2)).await.is_none());
        assert_eq!(gate.waiting.available_permits(), 3);
        drop(full);
        assert_eq!(gate.running.available_permits(), 3);
        assert!(gate.reserve(Duration::ZERO).await.is_some());
    }
}
