//! Run with scripts/compare.mjs arrange. Each sample is one 27-card hand.
#[cfg(feature = "seated")]
#[allow(dead_code, unused_imports)]
mod ai;
pub mod arrange;
#[allow(dead_code)]
mod cards;
#[cfg(feature = "seated")]
#[allow(dead_code)]
mod game;
#[allow(dead_code, unused_imports)]
mod old;

use cards::{moves, resolve, Play};
use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};
use std::time::Instant;

#[derive(Default)]
struct Stats {
    flush_hands: usize,
    bombs: usize,
    singles: usize,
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
        self.singles += groups.iter().filter(|p| p.kind == "single").count();
        self.groups += groups.len();
        self.proven += usize::from(exact);
    }

    fn report(&self, mode: &str, version: &str, n: usize) {
        println!(
            "{mode:8} {version} {:11} {:6} {:7} {:11} {:9} {:6} {:6.3} {:6}",
            self.flush_hands,
            self.bombs,
            self.singles,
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
    let mut examples: usize = args.next().unwrap().parse().unwrap();
    let mut rng = StdRng::seed_from_u64(seed);
    let mut deck: Vec<u8> = (0..108).collect();
    let mut possible = 0;
    let mut alternatives = [0; 3];
    let mut timings = Vec::with_capacity(n);
    let mut stats =
        ["balanced", "control", "fewest"].map(|mode| (mode, Stats::default(), Stats::default()));
    for i in 0..n {
        // Shuffle the previous permutation in place to reproduce the sample.
        deck.shuffle(&mut rng);
        let hand = &deck[..27];
        let level = 2 + (i % 13) as u8;
        possible += usize::from(moves(hand, level).iter().any(|p| p.kind == "flush"));
        let now = Instant::now();
        let comparison = arrange::arrange_options(hand, level, "balanced", &[], &[]);
        timings.push(now.elapsed());
        alternatives[comparison.options.len() - 1] += 1;
        for (mode, before, after) in &mut stats {
            let a = old::arrange(hand, level, mode);
            let b = arrange::arrange(hand, level, mode);
            if examples > 0 && *mode == "balanced" && a.groups != b.groups {
                println!("deal {} level={level} cards={hand:?}", i + 1);
                for (label, groups) in [("old", &a.groups), ("new", &b.groups)] {
                    let summary = groups
                        .iter()
                        .map(|p| format!("{}{}{:?}", p.kind, p.high, p.cards))
                        .collect::<Vec<_>>()
                        .join(" ");
                    println!("{label}: {summary}");
                }
                examples -= 1;
            }
            let option = comparison
                .options
                .iter()
                .find(|o| o.modes.contains(mode))
                .unwrap();
            assert_eq!(option.turns, b.groups.len());
            assert_eq!(option.groups, b.groups, "{mode} at {level}: {hand:?}");
            before.record(hand, level, &a.groups, a.exact);
            after.record(hand, level, &b.groups, b.exact);
        }
    }
    println!("hands={n} seed={seed} hands_with_possible_straight_flush={possible}");
    timings.sort_unstable();
    println!(
        "hands_with_1_2_3_choices={alternatives:?} compare_p50={:?} compare_p95={:?} compare_max={:?}",
        timings[n / 2], timings[n * 95 / 100], timings[n - 1]
    );
    println!("mode     ver flush_hands  bombs singles low_singles low_pairs groups   mean proven");
    for (mode, before, after) in stats {
        before.report(mode, "old", n);
        after.report(mode, "new", n);
    }
    #[cfg(feature = "endings")]
    endings(args.next().unwrap().parse().unwrap(), seed);
}

/// Compare the selected partitions, not the tactical search. Giving the
/// opponents every unseen card overestimates the replies they can make.
#[cfg(feature = "endings")]
fn endings(samples: usize, seed: u64) {
    let mut rng = StdRng::seed_from_u64(seed);
    let mut deck: Vec<u8> = (0..108).collect();
    let mut bins = [[0_usize; 2]; 2];
    for i in 0..samples {
        deck.shuffle(&mut rng);
        let size = 6 + i % 7;
        let (hand, unseen) = deck.split_at(size);
        let (outside, gone) = unseen.split_at(3 + i % 9);
        let level = 2 + (i % 13) as u8;
        let before = old::arrange_with_context(hand, level, "balanced", gone, &[]);
        #[cfg(not(feature = "seated"))]
        let (after, replies) = (
            arrange::arrange_with_context(hand, level, "balanced", gone, &[]),
            moves(outside, level),
        );
        #[cfg(feature = "seated")]
        let (after, replies) = {
            // No gifts or other constraints here. Every opposing reply
            // that fits either seat is possible in at least one assignment.
            let a = 1 + (i / 9) % (outside.len() - 2);
            let b = 1 + (i / 17) % (outside.len() - a - 1);
            let view = ai::View {
                seat: 0,
                hand,
                level,
                levels: [level; 2],
                ace_tries: [0; 2],
                top: None,
                leader: 0,
                played: gone,
                history: &[],
                counts: [size, a, outside.len() - a - b, b],
            };
            let after = view.bounds().with_pins(hand, "balanced", &[]);
            let mut replies = moves(outside, level);
            replies.retain(|p| p.cards.len() <= a.max(b));
            (after, replies)
        };
        Stats::default().record(hand, level, &after.groups, after.exact);
        let run = |groups: &[Play]| {
            let exposed = groups
                .iter()
                .filter(|p| replies.iter().any(|q| cards::beats(q, p)))
                .count();
            usize::from(exposed <= 1)
        };
        bins[run(&before.groups)][run(&after.groups)] += 1;
    }
    let [[_, gained], [lost, both]] = bins;
    println!(
        "endings={samples} runouts_old={} runouts_new={} gained={gained} lost={lost}",
        both + lost,
        both + gained
    );
}
