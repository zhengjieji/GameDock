//! Run with scripts/compare.mjs ai. Each deal starts fresh, without tribute.
#[allow(dead_code, unused_imports)]
mod ai;
mod cards;
#[allow(dead_code)]
mod game;
#[allow(dead_code, unused_imports)]
mod old;

use game::Game;
use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};
use std::time::Instant;

#[derive(Default)]
struct Stats {
    ns: Vec<u64>,
    wins: [usize; 3],
    actual: usize,
    searches: usize,
    partner_replies: usize,
    partner_options: usize,
    partner_bombs: usize,
    stops_available: usize,
    passed: usize,
    direct_exits: usize,
    joker_leads: usize,
    joker_opportunities: usize,
}
impl Stats {
    fn merge(&mut self, other: Self) {
        self.ns.extend(other.ns);
        for (sum, count) in self.wins.iter_mut().zip(other.wins) {
            *sum += count;
        }
        self.actual += other.actual;
        self.searches += other.searches;
        self.partner_replies += other.partner_replies;
        self.partner_options += other.partner_options;
        self.partner_bombs += other.partner_bombs;
        self.stops_available += other.stops_available;
        self.passed += other.passed;
        self.direct_exits += other.direct_exits;
        self.joker_leads += other.joker_leads;
        self.joker_opportunities += other.joker_opportunities;
    }

    fn report(&mut self, name: &str, games: usize) {
        self.ns.sort_unstable();
        let n = self.ns.len();
        let wins = self.wins.iter().sum::<usize>();
        let points = self.wins[0] + 2 * self.wins[1] + 3 * self.wins[2];
        let mean = self.ns.iter().sum::<u64>() as f64 / n as f64 / 1000.0;
        let p95 = self.ns[(n * 95).div_ceil(100) - 1] as f64 / 1000.0;
        let max = self.ns[n - 1] as f64 / 1000.0;
        println!(
            "{name} first={wins}/{games} ({:.3}%) points={points} ({:.4}/game) 1/2/3={:?} capped={}",
            100.0 * wins as f64 / games as f64,
            points as f64 / games as f64,
            self.wins,
            self.actual,
        );
        println!("  decisions={n} mean_us={mean:.2} p95_us={p95:.2} max_us={max:.2}");
        println!(
            "  over partner: played={} legal_opportunities={} bombs_or_flushes={}",
            self.partner_replies, self.partner_options, self.partner_bombs
        );
        println!("  opponent leads with 1-3 left: bombs available={} passed={} leader out on next play={}",
            self.stops_available, self.passed, self.direct_exits);
        println!(
            "  lead holding 10+ cards and a red joker: single red joker={}/{}",
            self.joker_leads, self.joker_opportunities
        );
        if self.searches > 0 {
            println!(
                "  decisions with completed endgame search={}",
                self.searches
            );
        }
    }
}

fn round(
    deck: &[u8],
    level: u8,
    first: usize,
    candidate_team: usize,
    stats: &mut [Stats; 2],
    control: bool,
) -> i32 {
    let mut g = Game::new(deck.to_vec(), level, first);
    let mut played = vec![];
    // Only count publicly played cards. No other seat's private hand is accessed.
    let mut counts = [27; 4];
    let mut passed_to = Vec::new();
    while g.phase == "play" {
        assert!(g.events.len() < 432);
        let seat = g.turn;
        let is_new = seat % 2 == candidate_team;
        let hand = &g.hands[seat];
        assert_eq!(hand.len(), counts[seat]);
        let top = g.top.as_ref();
        let leader = g.leader;
        let start = Instant::now();
        let chosen = if is_new && !control {
            let pick = ai::suggest(&ai::View {
                hand,
                seat,
                level,
                levels: g.levels,
                ace_tries: g.active_attempts(),
                counts,
                top,
                leader,
                played: &played,
                history: &g.events,
            })
            .into_iter()
            .next()
            .unwrap();
            stats[1].searches += usize::from(pick.plan.endgame);
            pick.play
        } else {
            old::suggest(&old::View {
                hand,
                seat,
                level,
                #[cfg(feature = "old_levels")]
                levels: g.levels,
                #[cfg(feature = "old_attempts")]
                ace_tries: g.active_attempts(),
                counts,
                top,
                leader,
                played: &played,
                #[cfg(not(feature = "legacy"))]
                history: &g.events,
            })
            .into_iter()
            .next()
            .unwrap()
            .play
        };
        stats[is_new as usize]
            .ns
            .push(start.elapsed().as_nanos() as u64);
        // Count opportunities outside the decision timer, including a partner's last play.
        if let Some(top) = top.filter(|_| leader == (seat + 2) % 4) {
            let seat_stats = &mut stats[is_new as usize];
            if let Some(play) = &chosen {
                seat_stats.partner_replies += 1;
                seat_stats.partner_bombs +=
                    usize::from(matches!(play.kind.as_str(), "bomb" | "flush" | "kings"));
            }
            if chosen.is_some()
                || cards::moves(hand, level)
                    .iter()
                    .any(|p| cards::beats(p, top))
            {
                seat_stats.partner_options += 1;
            }
        }
        // Observe a missed stop only until the next non-pass. Two seats
        // passing the same threat count as two separate decisions.
        let policy = is_new as usize;
        if let Some(top) = top {
            if leader % 2 != seat % 2
                && (1..=3).contains(&counts[leader])
                && cards::moves(hand, level).iter().any(|p| {
                    matches!(p.kind.as_str(), "bomb" | "flush" | "kings") && cards::beats(p, top)
                })
            {
                stats[policy].stops_available += 1;
                if chosen.is_none() {
                    stats[policy].passed += 1;
                    passed_to.push((policy, leader));
                }
            }
        } else if hand.len() >= 10 && hand.iter().any(|id| id % 54 == 53) {
            stats[policy].joker_opportunities += 1;
            stats[policy].joker_leads += usize::from(
                chosen
                    .as_ref()
                    .is_some_and(|p| p.kind == "single" && p.high == 17),
            );
        }
        if let Some(p) = chosen {
            for (who, prior_leader) in passed_to.drain(..) {
                if seat == prior_leader && hand.len() == p.cards.len() {
                    stats[who].direct_exits += 1;
                }
            }
            g.apply(seat, "play", &p.cards, &p.kind, p.high).unwrap();
            counts[seat] -= p.cards.len();
            played.extend_from_slice(&p.cards);
        } else {
            g.apply(seat, "pass", &[], "", 0).unwrap();
        }
    }
    let winner = g.winner.unwrap();
    assert_eq!(winner, g.finish[0] % 2);
    // The first finisher's partner in second/third/fourth earns 3/2/1 before the ace cap.
    let partner = (g.finish[0] + 2) % 4;
    let points = 4 - g.finish.iter().position(|&s| s == partner).unwrap();
    let winner_is_new = winner == candidate_team;
    let team = &mut stats[winner_is_new as usize];
    team.wins[points - 1] += 1;
    let increase = (g.levels[winner] - level) as usize;
    assert_eq!(increase, points.min(14 - level as usize));
    team.actual += increase;
    if winner_is_new {
        points as i32
    } else {
        -(points as i32)
    }
}

// Treat a pair of games on the same shuffled deck as one observation.
fn paired(name: &str, n: usize, sum: f64, squares: f64) {
    if n < 2 {
        return;
    }
    let mean = sum / n as f64;
    let s2 = ((squares - sum * mean) / (n - 1) as f64).max(0.);
    let margin = 1.96 * (s2 / n as f64).sqrt();
    println!(
        "{name} mean={mean:.5} 95% normal paired CI [{:.5}, {:.5}]",
        mean - margin,
        mean + margin
    );
}

#[derive(Default)]
struct Batch {
    stats: [Stats; 2],
    pairs: Vec<(i32, i32, i32)>,
}

fn simulate(start: usize, decks: &[[u8; 108]], control: bool) -> Batch {
    let mut batch = Batch::default();
    for (i, deck) in (start..).zip(decks) {
        // A cycle of 52 decks covers all 13 levels and all four opening seats.
        let level = (i % 13) as u8 + 2;
        let first = i % 4;
        // Keep the cards and opener fixed. Swap policies between partnerships.
        let side = (i / 4) % 2;
        let a = round(deck, level, first, side, &mut batch.stats, control);
        let b = round(deck, level, first, 1 - side, &mut batch.stats, control);
        if control {
            assert_eq!(a, -b);
        }
        let cap = 14 - i32::from(level);
        batch
            .pairs
            .push((a, b, a.clamp(-cap, cap) + b.clamp(-cap, cap)));
    }
    batch
}

fn main() {
    let args: Vec<_> = std::env::args().collect();
    let n: usize = args[1].parse().unwrap();
    let seed: u64 = args[2].parse().unwrap();
    let workers = args[3].parse::<usize>().unwrap().min(n);
    let control = args.get(4).is_some_and(|s| s == "--control");
    let mut rng = StdRng::seed_from_u64(seed);
    let t = Instant::now();
    // Shuffle in the original, serial order. Only simulations run in parallel.
    let decks: Vec<[u8; 108]> = (0..n)
        .map(|_| {
            let mut deck = std::array::from_fn(|index| index as u8);
            deck.shuffle(&mut rng);
            deck
        })
        .collect();
    let chunk_size = n.div_ceil(workers);
    let runs = std::thread::scope(|s| {
        let handles: Vec<_> = decks
            .chunks(chunk_size)
            .enumerate()
            .map(|(index, chunk)| s.spawn(move || simulate(index * chunk_size, chunk, control)))
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().unwrap())
            .collect::<Vec<_>>()
    });
    let mut stats = [Stats::default(), Stats::default()];
    let mut first_each = [0usize; 3];
    let mut points_each = [0usize; 3];
    let mut diff = 0_i64;
    let mut sum2 = 0_i64;
    let mut actual = 0_i64;
    let mut actual2 = 0_i64;
    for Batch {
        stats: local,
        pairs,
    } in runs
    {
        for (team, partial) in stats.iter_mut().zip(local) {
            team.merge(partial);
        }
        for (a, b, capped) in pairs {
            first_each[(a > 0) as usize + (b > 0) as usize] += 1;
            points_each[((a + b).signum() + 1) as usize] += 1;
            diff += i64::from(a + b);
            sum2 += i64::from((a + b).pow(2));
            actual += i64::from(capped);
            actual2 += i64::from(capped.pow(2));
        }
    }
    assert_eq!(actual, stats[1].actual as i64 - stats[0].actual as i64);
    println!(
        "pairs={n} seed={seed} workers={workers} control={control} elapsed={:.2}s",
        t.elapsed().as_secs_f64()
    );
    stats[0].report("old", 2 * n);
    stats[1].report(if control { "old-control" } else { "new" }, 2 * n);
    println!("pairs lost/tied/won first={first_each:?} points={points_each:?} net_points={diff}");
    println!("net_levels_after_ace_cap={actual}");
    if control {
        return;
    }
    paired(
        "new share of first finishes",
        n,
        first_each[2] as f64 + 0.5 * first_each[1] as f64,
        first_each[2] as f64 + 0.25 * first_each[1] as f64,
    );
    paired(
        "new minus old, points per game",
        n,
        diff as f64 / 2.,
        sum2 as f64 / 4.,
    );
    paired(
        "new minus old, levels per game after ace cap",
        n,
        actual as f64 / 2.,
        actual2 as f64 / 4.,
    );
}
