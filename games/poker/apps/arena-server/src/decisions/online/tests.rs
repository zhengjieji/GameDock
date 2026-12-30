use super::*;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    mpsc,
};
use tokio::sync::Semaphore;

fn admitted() -> Clock {
    let mut clock = Clock::start();
    clock.mark();
    clock
}

fn respond(clock: Clock, result: Estimate) -> Response {
    clock.finish(result.map(Json))
}

#[tokio::test]
async fn descheduled_worker_keeps_slot_and_only_one_complete_prefix_can_commit() {
    static POOL: Semaphore = Semaphore::const_new(1);
    let hand = arena_core::Hand::new(vec![200; 3], 0, 1, 2).unwrap();
    let actor = hand.actor().unwrap();
    let reference = hand.clone();
    let commits = Arc::new(AtomicUsize::new(0));
    let writes = commits.clone();
    let (tx, rx) = mpsc::channel();
    let (release, blocked) = mpsc::channel();
    // Match server startup. Conditioned searches need the validated book even
    // with use_book=false. This test times a request, not the first decode.
    arena_bots::book::embedded().unwrap();
    let clock = admitted();
    let cutoff = clock.deadline(Duration::from_millis(150));
    let hard = clock.deadline(Duration::from_secs(2));
    let response = dispatch(
        clock,
        (POOL.try_acquire().unwrap(), 1),
        cutoff,
        hard,
        move |seed, deadline, publish| {
            assert_eq!(deadline, cutoff);
            let q = TimedSearch {
                seed,
                deadline,
                max_samples: 512,
                model: PlayModel::ConditionedV2,
                use_book: false,
                include_to: Some(11),
            };
            arena_bots::search_until(&hand, actor, q, |snapshot| {
                assert_eq!(snapshot.samples(), 8);
                tx.send(seed).unwrap();
                publish(snapshot);
                blocked.recv_timeout(Duration::from_secs(4)).unwrap();
            })
            .map_err(invalid)
        },
        move |time, result| {
            writes.fetch_add(1, Ordering::SeqCst);
            assert!(Instant::now() < hard);
            respond(time, result)
        },
    )
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let diagnostics = response.headers()["x-pokerlab-search"].to_str().unwrap();
    assert!(diagnostics.starts_with("outcome=prefix;"), "{diagnostics}");
    assert!(diagnostics.ends_with(";samples=8"));
    assert_eq!(POOL.available_permits(), 0);
    // The replacement is already admitted. It must wait for the old CPU
    // worker, not reject the next decision or start an extra simulation.
    let next = worker_slot(&POOL, hard);
    tokio::pin!(next);
    tokio::select! {
        _ = &mut next => panic!("worker permit returned before release"),
        _ = tokio::time::sleep(Duration::from_millis(5)) => {}
    }
    let seed = rx.recv_timeout(Duration::from_secs(1)).unwrap();
    release.send(()).unwrap();
    let _returned = next.await.unwrap();
    assert_eq!(commits.load(Ordering::SeqCst), 1);
    let data = axum::body::to_bytes(response.into_body(), 1 << 20)
        .await
        .unwrap();
    let mut actual: Value = serde_json::from_slice(&data).unwrap();
    let mut expected =
        arena_bots::search_conditioned_v2(&reference, actor, seed, 2000, 8, false, Some(11))
            .unwrap();
    assert_eq!(actual["stop_reason"], "deadline");
    for value in [&mut expected, &mut actual] {
        value.as_object_mut().unwrap().remove("elapsed_ms");
        value.as_object_mut().unwrap().remove("stop_reason");
    }
    assert_eq!(actual, expected);
}

#[tokio::test]
async fn worker_wait_expires_within_the_original_request() {
    static BUSY: Semaphore = Semaphore::const_new(1);
    let old = BUSY.try_acquire().unwrap();
    let hard = Instant::now() + Duration::from_millis(10);
    let err = worker_slot(&BUSY, hard).await.unwrap_err();
    assert_eq!(err.0, StatusCode::REQUEST_TIMEOUT);
    drop(old);
    assert_eq!(BUSY.available_permits(), 1);
    let err = worker_slot(&BUSY, hard).await.unwrap_err();
    assert_eq!(err.0, StatusCode::REQUEST_TIMEOUT);
}

#[tokio::test]
async fn no_complete_snapshot_before_timeout_cannot_become_advice() {
    static POOL: Semaphore = Semaphore::const_new(1);
    let (release, blocked) = mpsc::channel();
    let clock = admitted();
    let result = dispatch(
        clock,
        (POOL.try_acquire().unwrap(), 1),
        clock.deadline(Duration::from_millis(25)),
        clock.deadline(Duration::from_millis(150)),
        move |_, _, _| {
            blocked.recv_timeout(Duration::from_secs(3)).unwrap();
            Ok(json!({"late":true}))
        },
        respond,
    )
    .await
    .unwrap();
    assert_eq!(result.status(), StatusCode::REQUEST_TIMEOUT);
    assert_eq!(result.headers()["x-pokerlab-timeout-stage"], "search");
    let fields = result.headers()["x-pokerlab-search"].to_str().unwrap();
    assert!(fields.starts_with("outcome=timeout;"));
    assert!(!fields.contains("samples="));
    release.send(()).unwrap();
    let _returned = tokio::time::timeout(Duration::from_secs(2), POOL.acquire())
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn expired_queue_never_starts_and_invalid_input_has_no_timing() {
    static POOL: Semaphore = Semaphore::const_new(1);
    let now = Instant::now();
    let result = dispatch(
        admitted(),
        (POOL.try_acquire().unwrap(), 1),
        now,
        now,
        |_, _, _| panic!("queue expired"),
        respond,
    )
    .await
    .unwrap();
    assert_eq!(result.status(), StatusCode::REQUEST_TIMEOUT);
    assert_eq!(result.headers()["x-pokerlab-timeout-stage"], "queue");
    assert!(!result.headers().contains_key("x-pokerlab-search"));
    let result = dispatch(
        admitted(),
        (POOL.try_acquire().unwrap(), 1),
        now + Duration::from_secs(1),
        now + Duration::from_secs(2),
        |_, _, _| Err(invalid("invalid action".into())),
        respond,
    )
    .await
    .unwrap();
    assert!(!result.status().is_success());
    assert!(!result.headers().contains_key("server-timing"));
    assert!(!result.headers().contains_key("x-pokerlab-search"));
}
