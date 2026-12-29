//! Run with scripts/compare_arrange.py. Each sample is one 27-card hand.
mod arrange;
#[allow(dead_code)]
mod cards;
mod old;

use cards::{moves, resolve, Play};
use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

#[derive(Default)]
struct Stats {
    flush_hands: usize,
    bombs: usize,
    low_singles: usize,
    low_pairs: usize,
    groups: usize,
    proven: usize,
}

impl Stats {
    fn record(&mut self, hand: &[u8], level: u8, groups: &[Play], exact: bool) {
        let mut ids = Vec::with_capacity(hand.len());
        for p in groups {
            assert!(resolve(&p.cards, level).contains(p));
            ids.extend_from_slice(&p.cards);
            // Use comparison strength so a promoted rank never counts as low.
            match p.kind.as_str() {
                "bomb" => self.bombs += 1,
                "single" if p.high <= 10 => self.low_singles += 1,
                "pair" if p.high <= 10 => self.low_pairs += 1,
                _ => {}
            }
        }
        ids.sort_unstable();
        let mut expected = hand.to_vec();
        expected.sort_unstable();
        assert_eq!(ids, expected);
        self.flush_hands += usize::from(groups.iter().any(|p| p.kind == "flush"));
        self.groups += groups.len();
        self.proven += usize::from(exact);
    }

    fn report(&self, mode: &str, version: &str, n: usize) {
        println!(
            "{mode:8} {version} {:11} {:6} {:11} {:9} {:6} {:6.3} {:6}",
            self.flush_hands,
            self.bombs,
            self.low_singles,
            self.low_pairs,
            self.groups,
            self.groups as f64 / n as f64,
            self.proven
        );
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    let n: usize = args.next().unwrap().parse().unwrap();
    let seed: u64 = args.next().unwrap().parse().unwrap();
    let mut rng = StdRng::seed_from_u64(seed);
    let mut deck: Vec<u8> = (0..108).collect();
    let mut possible = 0;
    let mut stats =
        ["balanced", "control", "fewest"].map(|mode| (mode, Stats::default(), Stats::default()));
    for i in 0..n {
        // Shuffle the previous permutation in place to reproduce the sample.
        deck.shuffle(&mut rng);
        let hand = &deck[..27];
        let level = 2 + (i % 13) as u8;
        possible += usize::from(moves(hand, level).iter().any(|p| p.kind == "flush"));
        for (mode, before, after) in &mut stats {
            let a = old::arrange(hand, level, mode);
            let b = arrange::arrange(hand, level, mode);
            before.record(hand, level, &a.groups, a.exact);
            after.record(hand, level, &b.groups, b.exact);
        }
    }
    println!("hands={n} seed={seed} hands_with_possible_straight_flush={possible}");
    println!("mode     ver flush_hands  bombs low_singles low_pairs groups   mean proven");
    for (mode, before, after) in stats {
        before.report(mode, "old", n);
        after.report(mode, "new", n);
    }
}
