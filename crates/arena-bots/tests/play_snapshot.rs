//! A saved prefix must be indistinguishable from stopping there directly.
use arena_bots::{
    search_conditioned, search_conditioned_v2, search_conditioned_v3, search_until,
    search_with_options, PlayModel, PlaySnapshot, TimedSearch,
};
use arena_core::Hand;
use rand::{rngs::StdRng, SeedableRng};
use serde_json::Value;
use std::time::{Duration, Instant};

fn raised() -> Hand {
    let mut h =
        Hand::with_rng(vec![120, 75, 200], 0, 1, 2, &mut StdRng::seed_from_u64(919)).unwrap();
    h.act(0, "raise_to", 7).unwrap();
    h
}

fn query(model: PlayModel, max_samples: usize) -> TimedSearch {
    TimedSearch {
        seed: 5612299,
        deadline: Instant::now() + Duration::from_secs(10),
        max_samples,
        model,
        use_book: true,
        include_to: Some(23),
    }
}

fn normalized(mut row: Value) -> Value {
    for key in ["elapsed_ms", "stop_reason"] {
        row.as_object_mut().unwrap().remove(key).unwrap();
    }
    row
}

fn compare(hand: &Hand, q: TimedSearch, result: Value, n: usize) {
    let reference = match q.model {
        PlayModel::Legacy => search_with_options,
        PlayModel::ConditionedV1 => search_conditioned,
        PlayModel::ConditionedV2 => search_conditioned_v2,
        PlayModel::ConditionedV3 => search_conditioned_v3,
    };
    let ordinary = reference(
        hand,
        hand.actor().unwrap(),
        q.seed,
        2000,
        n,
        q.use_book,
        q.include_to,
    )
    .unwrap();
    assert_eq!(ordinary["samples"], n);
    assert_eq!(result["samples"], n);
    assert_eq!(result["fallback"], n < 8);
    assert_eq!(
        result["stop_reason"],
        if n == q.max_samples {
            "samples"
        } else {
            "deadline"
        }
    );
    assert_eq!(result.get("book_version").is_some(), q.use_book);
    if let Some(total) = q.include_to {
        assert!(result["actions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["to"] == total));
    }
    assert_eq!(normalized(result), normalized(ordinary));
}

fn audit(hand: &Hand, options: TimedSearch) {
    let mut saved = Vec::new();
    let viewer = hand.actor().unwrap();
    let before = hand.view(viewer);
    let final_value = search_until(hand, viewer, options, |snapshot| saved.push(snapshot)).unwrap();
    assert_eq!(before, hand.view(viewer));
    assert_eq!(final_value["samples"], options.max_samples);
    let elapsed = final_value["elapsed_ms"].as_f64().unwrap();
    if options.max_samples < 8 {
        assert!(saved.is_empty());
    } else {
        assert_eq!(saved.first().unwrap().samples(), 8);
        assert_eq!(saved.last().unwrap().samples(), options.max_samples);
    }
    // Consume out of order and across a thread boundary. No access to hand,
    // search state, workers or the producing thread's RNG is available.
    let reports = std::thread::spawn(move || {
        saved
            .into_iter()
            .rev()
            .map(|s: PlaySnapshot| (s.samples(), s.into_value()))
            .collect::<Vec<_>>()
    })
    .join()
    .unwrap();
    let mut prior = 0;
    let mut previous_ms = 0.;
    for (n, prefix) in reports.into_iter().rev() {
        assert!(n > prior && n - prior <= 128);
        let ms = prefix["elapsed_ms"].as_f64().unwrap();
        assert!((previous_ms..=elapsed).contains(&ms));
        prior = n;
        previous_ms = ms;
        compare(hand, options, prefix, n);
    }
    compare(hand, options, final_value, options.max_samples);
}

#[test]
fn every_published_prefix_matches_all_four_models_and_exact_wagers() {
    let mut hand = raised();
    for model in [
        PlayModel::Legacy,
        PlayModel::ConditionedV1,
        PlayModel::ConditionedV2,
        PlayModel::ConditionedV3,
    ] {
        audit(&hand, query(model, 19));
    }
    hand.act(1, "call", 0).unwrap();
    hand.act(2, "call", 0).unwrap();
    hand.act(1, "raise_to", 9).unwrap();
    for model in [
        PlayModel::Legacy,
        PlayModel::ConditionedV1,
        PlayModel::ConditionedV2,
    ] {
        let mut options = query(model, 22);
        options.use_book = false;
        options.seed = 29981731;
        audit(&hand, options);
    }
}

#[test]
fn minimum_samples_and_maximum_publication_stride() {
    let hand = raised();
    for n in [1, 2, 7, 8, 9, 270] {
        let mut options = query(PlayModel::Legacy, n);
        options.use_book = false;
        options.include_to = None;
        audit(&hand, options);
    }
}

#[test]
fn early_errors_never_start_a_rollout() {
    let h = raised();
    let mut q = query(PlayModel::ConditionedV2, 128);
    q.deadline = Instant::now();
    let fail = |_: PlaySnapshot| panic!("unexpected publication");
    assert_eq!(
        search_until(&h, 1, q, fail).unwrap_err(),
        "搜索截止时间已到"
    );
    assert_eq!(
        search_until(&h, 0, q, fail).unwrap_err(),
        "搜索截止时间已到"
    );
    q.deadline = Instant::now() + Duration::from_secs(1);
    assert!(search_until(&h, 0, q, fail).is_err());
    for n in [0, 10_001] {
        assert!(search_until(
            &h,
            1,
            TimedSearch {
                max_samples: n,
                ..q
            },
            fail
        )
        .is_err());
    }
    for to in [0, 7, 11, 76] {
        assert!(search_until(
            &h,
            1,
            TimedSearch {
                include_to: Some(to),
                ..q
            },
            fail
        )
        .is_err());
    }
}

#[test]
fn delayed_worker_cannot_spend_the_budget_twice_or_change_the_saved_draw() {
    let h = raised();
    let mut q = query(PlayModel::Legacy, 128);
    q.use_book = false;
    let mut snapshots = vec![];
    q.deadline = Instant::now() + Duration::from_millis(220);
    let result = search_until(&h, 1, q, |saved| {
        snapshots.push(saved);
        std::thread::sleep(
            q.deadline.saturating_duration_since(Instant::now()) + Duration::from_millis(5),
        );
    })
    .unwrap();
    assert_eq!(snapshots.len(), 1);
    let snapshot = snapshots.pop().unwrap().into_value();
    assert!(snapshot["elapsed_ms"].as_f64().unwrap() < 220.);
    assert_eq!(result["stop_reason"], "deadline");
    compare(&h, q, snapshot, 8);
    compare(&h, q, result, 8);
}

#[test]
fn publication_is_also_clock_driven() {
    let h = raised();
    let mut seen = vec![];
    let options = query(PlayModel::Legacy, 11);
    search_until(&h, 1, options, |saved| {
        seen.push(saved.samples());
        if saved.samples() == 8 {
            std::thread::sleep(Duration::from_millis(6));
        }
    })
    .unwrap();
    assert_eq!(&seen[..2], &[8, 9]);
    assert_eq!(seen.last(), Some(&11));
}

// A small optional timing readout with --nocapture. Wall time is descriptive;
// the invariant is that retaining the latest prefix does not change a move.
#[test]
fn replacing_the_latest_snapshot_preserves_fixed_seed_play() {
    let hand = raised();
    let n = if cfg!(debug_assertions) { 24 } else { 512 };
    let mut times = [vec![], vec![]];
    let mut captures = 0;
    for round in 0..4 {
        let mut control = None;
        for timed in [false, true, true, false] {
            let seed = 4231 + round;
            let mut latest = None;
            let mut q = query(PlayModel::Legacy, n);
            q.use_book = false;
            q.seed = seed;
            let start = Instant::now();
            let report = if timed {
                search_until(&hand, 1, q, |snapshot| {
                    latest = Some(snapshot);
                    captures += 1;
                })
            } else {
                search_with_options(&hand, 1, seed, 2000, n, false, q.include_to)
            }
            .unwrap();
            times[usize::from(timed)].push(start.elapsed().as_secs_f64() * 1000.);
            assert_eq!(report["samples"], n);
            let actual = normalized(report);
            assert_eq!(&actual, control.get_or_insert_with(|| actual.clone()));
            if timed {
                assert_eq!(normalized(latest.unwrap().into_value()), actual);
            }
        }
    }
    for row in &mut times {
        row.sort_by(f64::total_cmp);
    }
    let [direct, timed] = times.map(|v| (v[3] + v[4]) / 2.);
    eprintln!("{n} deals, 4 ABBA blocks, {captures} saved prefixes, median direct {direct:.4} ms, timed {timed:.4} ms, RNG state {} bytes",std::mem::size_of::<StdRng>());
}
