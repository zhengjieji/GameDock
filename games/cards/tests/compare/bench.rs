//! Paired policy comparison. See the games/cards README for the protocol.
use dock_cards::{Game, Round, Rules};
use dock_cards_reference as old;
use rand::{rngs::StdRng, SeedableRng};
use serde_json::json;
use std::time::Instant;

fn deal(game: Game, seats: usize, seed: u64, elapsed: &mut Vec<u128>) -> (Round, old::Round) {
    let start = Instant::now();
    let current = Round::deal(
        game,
        seats,
        Rules::default(),
        &mut StdRng::seed_from_u64(seed),
    )
    .unwrap();
    elapsed.push(start.elapsed().as_micros());
    let reference = old::Round::deal(
        match game {
            Game::Landlord => old::Game::Landlord,
            Game::Thirteen => old::Game::Thirteen,
        },
        seats,
        old::Rules::default(),
        &mut StdRng::seed_from_u64(seed),
    )
    .unwrap();
    // Compatibility checks are outside the measured path. Simulate restoring
    // a room created by the baseline, including its original suggestions.
    let restored: Round = serde_json::from_slice(&serde_json::to_vec(&reference).unwrap()).unwrap();
    for i in 0..seats {
        let view = reference.view(i);
        assert_eq!(current.view(i)["hand"], view["hand"]);
        assert_eq!(restored.view(i), view);
        if game == Game::Thirteen {
            assert_eq!(restored.automatic(i), reference.automatic(i));
        }
    }
    (current, reference)
}

fn latency(mut samples: Vec<u128>) {
    samples.sort_unstable();
    for p in [50, 95, 99] {
        print!("  p{p} {} us", samples[p * samples.len() / 100]);
    }
    println!();
}

fn landlord(n: u64) {
    let mut times = vec![];
    let mut wins = [0; 2];
    let mut points = 0i64;
    for seed in 2048..2048 + n {
        let (mut new, mut old) = deal(Game::Landlord, 3, seed, &mut vec![]);
        let lord = (0..3).find(|&s| new.pending(s)).unwrap();
        // Fix the bid and landlord, then switch policies without reshuffling.
        let mut rng = StdRng::seed_from_u64(seed);
        new.play(lord, &json!({"bid":3}), &mut rng).unwrap();
        old.play(lord, &json!({"bid":3}), &mut rng).unwrap();
        for (role, won) in wins.iter_mut().enumerate() {
            let mut new = new.clone();
            let mut old = old.clone();
            for _ in 0..200 {
                let actor = (0..3).find(|&s| new.pending(s)).unwrap();
                let action = if (actor == lord) == (role == 0) {
                    let t = Instant::now();
                    let a = new.automatic(actor);
                    times.push(t.elapsed().as_micros());
                    a
                } else {
                    old.automatic(actor)
                };
                new.play(actor, &action, &mut rng).unwrap();
                old.play(actor, &action, &mut rng).unwrap();
                if new.scores().is_some() {
                    break;
                }
            }
            let scores = new.scores().expect("deal did not end");
            assert_eq!(scores, old.scores().unwrap());
            let net = if role == 0 {
                scores[lord]
            } else {
                -scores[lord]
            };
            points += i64::from(net);
            *won += u64::from(net > 0);
        }
    }
    println!(
        "Dou Dizhu over {n} pairs. New landlord wins {}, new farmers win {}, net {points:+}",
        wins[0], wins[1]
    );
    print!("Decision latency");
    latency(times);
}

fn thirteen(seats: usize, n: u64, first: u64) {
    let mut times = vec![];
    let (mut better, mut worse, mut gain) = (0, 0, 0i64);
    for seed in first..first + n {
        let (current, base) = deal(Game::Thirteen, seats, seed, &mut times);
        let mut rng = StdRng::seed_from_u64(seed);
        let actions: Vec<_> = (0..seats).map(|s| base.automatic(s)).collect();
        let result = |replace: Option<usize>, rng: &mut StdRng| {
            let mut trial = base.clone();
            for (s, a) in actions.iter().enumerate() {
                if Some(s) == replace {
                    trial.play(s, &current.automatic(s), rng).unwrap();
                } else {
                    trial.play(s, a, rng).unwrap();
                }
            }
            trial.scores().unwrap()
        };
        let baseline = result(None, &mut rng);
        for i in 0..seats {
            // Change just one seat. Score both variants with the reference
            // settlement code so a rule change cannot inflate the result.
            let diff = result(Some(i), &mut rng)[i] - baseline[i];
            better += i32::from(diff > 0);
            worse += i32::from(diff < 0);
            gain += i64::from(diff);
        }
    }
    let comparisons = n * seats as u64;
    println!("Chinese Poker, {seats} seats over {n} deals. Better {better}, worse {worse}, net {gain:+} ({:+.3}/seat)",gain as f64/comparisons as f64);
    print!("Deal latency");
    latency(times);
}

fn main() {
    let quick = std::env::args().any(|a| a == "--quick");
    landlord(if quick { 16 } else { 4096 });
    for seats in 2..=4 {
        let (n, start) = if seats == 4 {
            (1000, 4096)
        } else {
            (400, 6400)
        };
        thirteen(seats, if quick { 4 } else { n }, start);
    }
}
