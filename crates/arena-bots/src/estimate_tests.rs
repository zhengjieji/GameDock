use super::{estimate, preflop_score, SAMPLES};
use arena_core::hand_rank;
use rand::{rngs::StdRng, seq::SliceRandom, Rng, SeedableRng};
use std::{cmp::Ordering, hint::black_box, time::Instant};

// Independent baseline from v0.28. Keep the full seven-card evaluator,
// copied deck construction, and the order of shuffles and arithmetic.
fn baseline(
    hole: [u8; 2],
    board: &[u8],
    opponents: usize,
    samples: usize,
    rng: &mut StdRng,
) -> Option<f64> {
    if board.is_empty() {
        return Some(preflop_score(hole));
    }
    let mut seven = [0; 7];
    seven[..board.len()].copy_from_slice(board);
    let mut deck = [0; 52];
    let mut len = 0;
    for id in 0..52 {
        if !hole.contains(&id) && !seven[..board.len()].contains(&id) {
            deck[len] = id;
            len += 1;
        }
    }
    if len + board.len() + 2 != 52 {
        return None;
    }
    let missing = 5 - board.len();
    let mut wins = 0.0;
    'deal: for _ in 0..samples {
        let (sample, _) = deck[..len].partial_shuffle(rng, missing + opponents * 2);
        seven[board.len()..5].copy_from_slice(&sample[..missing]);
        seven[5..].copy_from_slice(&hole);
        let hero = hand_rank(&seven)?;
        let mut winners = 1;
        for pair in sample[missing..].chunks_exact(2) {
            seven[5..].copy_from_slice(pair);
            match hero.cmp(&hand_rank(&seven)?) {
                Ordering::Less => continue 'deal,
                Ordering::Equal => winners += 1,
                Ordering::Greater => {}
            }
        }
        wins += 1.0 / winners as f64;
    }
    Some(wins / samples as f64)
}

fn deals() -> Vec<[u8; 7]> {
    let mut rng = StdRng::seed_from_u64(0xa045_c82b);
    let mut deck: Vec<u8> = (0..52).collect();
    let mut cases = vec![
        [32, 36, 40, 44, 48, 1, 2], // forced split, including nonbinary shares
        [48, 0, 4, 8, 12, 49, 13],  // five-high straight flush
        [0, 1, 2, 3, 51, 11, 21],   // quads on board
        [14, 12, 15, 4, 5, 6, 51],  // multiple trips
    ];
    for _ in 0..124 {
        let (cards, _) = deck.partial_shuffle(&mut rng, 7);
        cases.push(cards.try_into().unwrap());
    }
    cases
}

#[test]
fn estimate_matches_every_rollout_prefix_and_rng() {
    let mut stream = StdRng::seed_from_u64(0x569a_93e3);
    for cards in deals() {
        let hole = [cards[5], cards[6]];
        for n in [0, 3, 4, 5] {
            let board = &cards[..n];
            for opponents in 1..=8 {
                // Restart both estimators at the same point for every prefix
                // to catch differences even if final aggregate wins agree.
                let mut start = StdRng::seed_from_u64(stream.gen());
                let _ = start.gen::<u32>();
                for samples in (1..=12).chain([SAMPLES]) {
                    let mut old = start.clone();
                    let mut new = start.clone();
                    let a = baseline(hole, board, opponents, samples, &mut old).unwrap();
                    let b = estimate(hole, board, opponents, samples, &mut new).unwrap();
                    assert_eq!(
                        a.to_bits(),
                        b.to_bits(),
                        "{hole:?} {board:?} {opponents} {samples}"
                    );
                    assert_eq!(old, new);
                    if n == 0 {
                        assert_eq!(new, start);
                    }
                }
            }
        }
    }
}

#[test]
fn estimate_rejects_invalid_cards_without_drawing() {
    let mut rng = StdRng::seed_from_u64(39);
    let before = rng.clone();
    for (hole, board) in [
        ([3, 3], &[0, 1, 2][..]),
        ([2, 4], &[0, 1, 2]),
        ([4, 5], &[0, 1, 2, 2]),
        ([3, 52], &[0, 1, 2]),
        ([6, 7], &[0, 1, 2, 3, 255]),
        ([6, 7], &[0, 1, 2, 3, 6]),
    ] {
        assert_eq!(baseline(hole, board, 3, 12, &mut rng), None);
        assert_eq!(rng, before);
        assert_eq!(estimate(hole, board, 3, 12, &mut rng), None);
        assert_eq!(rng, before);
    }
    assert_eq!(estimate([6, 7], &[0, 1, 2, 3, 4, 5], 3, 12, &mut rng), None);
    assert_eq!(rng, before);
}

#[test]
#[ignore = "single-threaded release microbenchmark of the 12-draw review estimate"]
fn estimate_shared_board_timing() {
    type Estimator = fn([u8; 2], &[u8], usize, usize, &mut StdRng) -> Option<f64>;
    let cases = deals();
    const REPEATS: usize = 32;
    let calls = REPEATS * cases.len();
    for len in 3..=5 {
        for opponents in [1, 2, 8] {
            let time = |f: Estimator, seed| {
                let mut rng = StdRng::seed_from_u64(seed);
                let begin = Instant::now();
                let mut sum = 0.;
                for _ in 0..REPEATS {
                    for c in &cases {
                        sum +=
                            black_box(f([c[5], c[6]], &c[..len], opponents, 12, &mut rng).unwrap());
                    }
                }
                (begin.elapsed().as_nanos(), sum.to_bits(), rng)
            };
            let mut old = [0; 5];
            let mut new = [0; 5];
            // Alternate which implementation runs first. Use medians and
            // check the checksum and end of stream on each paired trial.
            for i in 0..5 {
                let trial = |f| time(f, 0xa627_977e + i as u64);
                let (a, b) = if i % 2 == 0 {
                    (trial(baseline), trial(estimate))
                } else {
                    let b = trial(estimate);
                    (trial(baseline), b)
                };
                assert_eq!((a.1, a.2), (b.1, b.2));
                old[i] = a.0;
                new[i] = b.0;
            }
            old.sort_unstable();
            new.sort_unstable();
            println!(
                "street_len={len} opponents={opponents} calls={calls} draws=12 median_ns_per_call old={} shared={} speedup={:.3}",
                old[2] / calls as u128, new[2] / calls as u128, old[2] as f64 / new[2] as f64
            );
        }
    }
}
