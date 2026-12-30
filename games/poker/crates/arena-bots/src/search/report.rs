//! Paired continuation probes consumed by tests/side-pots.mjs. Keep the
//! equity oracle outside Rust and out of the policy implementation.
use super::{
    posterior::{Randomness, Ranges, River},
    Price, CALL, FOLD,
};
use crate::layers::tests::{river, BOARD};
use arena_core::Decision;
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::json;

const REPEATS: usize = 64;

fn probe(model: &Ranges, d: Decision<'_>, price: &Price, rng: &mut StdRng, moments: &mut [i64; 3]) {
    let mut replay = rng.clone();
    let action = model.continuation(d, Randomness::Sequential(rng), 0, price);
    assert!(matches!(action, CALL | FOLD));
    // Replay the exact sample used by the live policy after its noise draw.
    // The stacks allow only a call or fold, so no raise draw can intervene.
    let _: f64 = replay.gen_range(-0.045..0.045);
    let equity = price
        .estimate(d.hole, d.board, d.opponents, 12, &mut replay)
        .unwrap();
    assert_eq!(*rng, replay);
    // EVs for these two pots and 12 draws are multiples of one sixth-chip.
    let units = 6. * ((d.pot + d.call) as f64 * equity - d.call as f64);
    assert!((units - units.round()).abs() < 1e-8);
    let ev = units.round() as i64;
    moments[0] += ev;
    moments[1] += ev * ev;
    moments[2] += i64::from(action == CALL);
}

#[test]
#[ignore = "paired all-hole river experiment for tests/side-pots.mjs"]
fn report_multi_layers() {
    let seed = 0x0410_5001;
    let mut rng = StdRng::seed_from_u64(seed);
    for board in [BOARD, [0, 1, 24, 42, 51], [10, 22, 30, 37, 47]] {
        let h = river(board, [48, 6], 160);
        let model = Ranges::fit(&h, 2, crate::book::embedded().unwrap(), None)
            .unwrap()
            .unwrap();
        let base = h.decision(2).unwrap();
        let lookup = River::new(&board);
        let real = Price::hand(&h, 2, base, true);
        let flat = Price {
            odds: real.odds,
            split: None,
            scale: 1.,
        };
        let layers = real.split.unwrap();
        assert_eq!((base.call, base.stack, layers.gross), (160, 160, 420));
        let mut rows = Vec::new();
        for first in 0..52 {
            for second in first + 1..52 {
                if board.contains(&first) || board.contains(&second) {
                    continue;
                }
                // This continuation reads only d's hole and public prices.
                // The fit is never used to sample or condition the two rivals.
                let d = Decision {
                    hole: [first, second],
                    ..base
                };
                let mut old = [0; 3];
                let mut new = [0; 3];
                for _ in 0..REPEATS {
                    let mut baseline = rng.clone();
                    probe(&model, d, &flat, &mut baseline, &mut old);
                    probe(&model, d, &real, &mut rng, &mut new);
                    assert_eq!(rng, baseline);
                }
                let joint = real.equity(2, |k| lookup.layered_equity(d.hole, k));
                rows.push((d.hole, old, new, joint * 420. - 160.));
            }
        }
        println!(
            "MULTI_LAYERS {}",
            json!({
                "board":board, "seed":seed,"repeats":REPEATS,"rows":rows,
                "main":layers.net[2], "side":layers.net[1],"call":base.call
            })
        );
    }
}

#[test]
#[ignore = "single-threaded release timing, excluded from deterministic report"]
fn time_multi_layers() {
    use std::{hint::black_box, time::Instant};
    const CALLS: u128 = 4096;
    let h = river(BOARD, [48, 6], 160);
    let d = h.decision(2).unwrap();
    let layered = Price::hand(&h, 2, d, true);
    let flat = Price {
        odds: layered.odds,
        split: None,
        scale: 1.,
    };
    let mut times = [[0u128; 9]; 4];
    for i in 0..9 {
        for j in 0..2 {
            let mode = (j + i) % 2;
            let price = [&flat, &layered][mode];
            let mut rng = StdRng::seed_from_u64(i as u64);
            let start = Instant::now();
            for _ in 0..CALLS {
                black_box(
                    price
                        .estimate(d.hole, d.board, d.opponents, 12, &mut rng)
                        .unwrap(),
                );
            }
            times[mode][i] = start.elapsed().as_nanos() / CALLS;
        }
        let lookup = River::new(&BOARD);
        let start = Instant::now();
        black_box(lookup.layered_equity(d.hole, 2));
        times[2][i] = start.elapsed().as_nanos();
        let start = Instant::now();
        for _ in 0..CALLS {
            black_box(layered.equity(2, |k| lookup.layered_equity(black_box(d.hole), k)));
        }
        times[3][i] = start.elapsed().as_nanos() / CALLS;
    }
    for (tag, mut results) in ["flat", "layered", "joint_build", "joint_lookup"]
        .into_iter()
        .zip(times)
    {
        results.sort_unstable();
        println!("{tag} median_ns={}", results[4]);
    }
}
