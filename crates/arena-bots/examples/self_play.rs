//! Single-thread offline benchmark. Each hand starts at 100 BB.
use arena_bots::choose_with_rng;
use arena_core::Hand;
use rand::{rngs::StdRng, SeedableRng};
use std::time::Instant;

fn main() -> Result<(), String> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let usage = "Usage: self_play [seats:2..9] [hands:1..1000000]";
    let n: usize = args
        .first()
        .map_or(Ok(6), |v| v.parse())
        .map_err(|_| usage)?;
    let count: usize = args
        .get(1)
        .map_or(Ok(1000), |v| v.parse())
        .map_err(|_| usage)?;
    if args.len() > 2 || !(2..=9).contains(&n) || !(1..=1_000_000).contains(&count) {
        return Err(usage.into());
    }
    let mut dealer = StdRng::seed_from_u64(42);
    let mut bots = StdRng::seed_from_u64(2026);
    let mut actions = 0u64;
    let mut times = Vec::new();
    let start = Instant::now();
    for i in 0..count {
        let mut h = Hand::with_rng(vec![200; n], i % n, 1, 2, &mut dealer)?;
        while let Some(j) = h.actor() {
            let before = Instant::now();
            let kind = ["steady", "tight", "loose"][j % 3];
            let (name, to) = choose_with_rng(&h.view(j), kind, 2, &mut bots);
            h.act(j, &name, to)?;
            // Cap sample memory even on long runs.
            if times.len() < 100_000 {
                times.push(before.elapsed().as_nanos() as u64);
            }
            actions += 1;
        }
        assert_eq!(h.stacks().iter().sum::<u64>(), n as u64 * 200);
    }
    let seconds = start.elapsed().as_secs_f64();
    times.sort_unstable();
    let micros = |pct| times[(times.len() - 1) * pct / 100usize] as f64 / 1000.;
    println!("{n} seats, {count} hands, {actions} actions in {seconds:.3}s, {:.1} hands/s, action p50 {:.1} us, p95 {:.1} us, p99 {:.1} us",count as f64/seconds,micros(50),micros(95),micros(99));
    Ok(())
}
