//! Offline example for the opt-in hybrid policy.
//! See the factorial comparisons in book_holdout.rs.
use arena_bots::{book, choose_with_rng};
use arena_core::Hand;
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};

/// Choose from an actor's legal view. Folds do not change the table size.
fn hybrid(view: &Value, bb: u64, rng: &mut impl Rng) -> (String, u64) {
    choose_with_rng(view, "hybrid", bb, rng)
}

fn main() -> Result<(), String> {
    let players = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "8".into())
        .parse::<usize>()
        .map_err(|_| "Expected a player count")?;
    if !(2..=9).contains(&players) {
        return Err("Expected 2 to 9 players".into());
    }
    let seed = std::env::args()
        .nth(2)
        .unwrap_or_else(|| "42".into())
        .parse::<u64>()
        .map_err(|_| "Expected a u64 seed")?;
    let mut master = StdRng::seed_from_u64(seed);
    let bb = 2;
    let mut hand = Hand::with_rng(
        vec![100; players],
        players.saturating_sub(3),
        1,
        bb,
        &mut StdRng::seed_from_u64(master.gen()),
    )?;
    let mut policies: Vec<_> = (0..players)
        .map(|_| StdRng::seed_from_u64(master.gen()))
        .collect();
    let mut actions = Vec::new();
    while let Some(i) = hand.actor() {
        let view = hand.view(i);
        let (action, to) = if i == 0 {
            hybrid(&view, bb, &mut policies[i])
        } else {
            choose_with_rng(&view, "steady", bb, &mut policies[i])
        };
        hand.act(i, &action, to)?;
        actions.push(json!({"actor":i,"action":action,"to":to,"street":view["street"]}));
    }
    assert_eq!(hand.stacks().iter().sum::<u64>(), 100 * players as u64);
    println!(
        "{}",
        json!({"players":players,"seed":seed,"hero":0,"actions":actions,
        "model":book::embedded()?.version(),"stacks":hand.stacks()})
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn follows_the_reference_arm_on_every_street() {
        let mut dealer = StdRng::seed_from_u64(918);
        for n in 2..=9 {
            let mut hand =
                Hand::with_rng(vec![200; n], n.saturating_sub(3_usize), 1, 2, &mut dealer).unwrap();
            let mut seen = [false; 4];
            while let Some(i) = hand.actor() {
                let v = hand.view(i);
                let street = hand.decision(i).unwrap().board.len().saturating_sub(2);
                seen[street] = true;
                let kind = if n >= 7 && street == 0 {
                    "steady"
                } else {
                    "book"
                };
                for seed in 0..4 {
                    let mut rng = StdRng::seed_from_u64(seed);
                    let mut reference = rng.clone();
                    assert_eq!(
                        hybrid(&v, 2, &mut rng),
                        choose_with_rng(&v, kind, 2, &mut reference)
                    );
                    assert_eq!(rng.gen::<u64>(), reference.gen::<u64>());
                }
                let a = if v["legal"]["check"] == true {
                    "check"
                } else if n >= 7 && i < n - 3 {
                    "fold"
                } else {
                    "call"
                };
                hand.act(i, a, 0).unwrap();
            }
            assert!(seen.into_iter().all(|s| s));
        }
    }
}
