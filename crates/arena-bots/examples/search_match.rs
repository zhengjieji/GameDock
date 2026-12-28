//! Paired, position-balanced comparison of rollout play against steady bots.
use arena_bots::{choose_with_rng, search};
use arena_core::Hand;
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};

const GROUPS: usize = 100;
const SAMPLES: usize = 32;
const STACK: u64 = 100;
const BB: u64 = 2;
const SEED: u64 = 20261221;

#[derive(Default)]
struct Counts {
    decisions: u64,
    samples: u64,
    fallback: u64,
    deadlines: u64,
}

fn play(
    button: usize,
    deck: u64,
    policies: &[u64],
    hero: Option<usize>,
    counts: &mut Counts,
) -> Result<Vec<u64>, String> {
    let n = policies.len();
    let mut hand = Hand::with_rng(
        vec![STACK; n],
        button,
        1,
        BB,
        &mut StdRng::seed_from_u64(deck),
    )?;
    // Other seats reuse their own random stream even if action order changes.
    let mut rngs: Vec<_> = policies
        .iter()
        .copied()
        .map(StdRng::seed_from_u64)
        .collect();
    while let Some(i) = hand.actor() {
        if Some(i) == hero {
            let advice = search(&hand, i, rngs[i].gen(), 2000, SAMPLES)?;
            counts.decisions += 1;
            counts.samples += advice["samples"].as_u64().unwrap();
            counts.fallback += u64::from(advice["fallback"] == true);
            counts.deadlines += u64::from(advice["stop_reason"] == "deadline");
            hand.act(
                i,
                advice["action"].as_str().unwrap(),
                advice["to"].as_u64().unwrap(),
            )?;
        } else {
            let (action, to) = choose_with_rng(&hand.view(i), "steady", BB, &mut rngs[i]);
            hand.act(i, &action, to)?;
        }
    }
    let stacks = hand.stacks();
    assert_eq!(stacks.iter().sum::<u64>(), STACK * n as u64);
    Ok(stacks)
}

fn compare(n: usize, seed: u64) -> Result<Value, String> {
    let mut master = StdRng::seed_from_u64(seed + n as u64);
    let mut counts = Counts::default();
    let mut groups = Vec::with_capacity(GROUPS);
    for _ in 0..GROUPS {
        let button = master.gen_range(0..n);
        let deck = master.gen();
        let policies: Vec<u64> = (0..n).map(|_| master.gen()).collect();
        // The all-steady control is identical for every rotation. Play it
        // once, then take each seat's own paired difference from this hand.
        let control = play(button, deck, &policies, None, &mut counts)?;
        let mut gain = 0.0;
        for (seat, &baseline) in control.iter().enumerate() {
            let stacks = play(button, deck, &policies, Some(seat), &mut counts)?;
            gain += stacks[seat] as f64 - baseline as f64;
        }
        groups.push(100.0 * gain / (n as f64 * BB as f64));
    }
    let k = groups.len() as f64;
    let mean = groups.iter().sum::<f64>() / k;
    let se = (groups.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / ((k - 1.0) * k)).sqrt();
    // Student t, two-sided 95%, 99 degrees of freedom.
    let width = 1.984217 * se;
    Ok(json!({
        "players":n, "seed":seed+n as u64, "groups":GROUPS, "search_hands":n*GROUPS,
        "control_hands":GROUPS, "delta_bb100":mean, "se_bb100":se,
        "ci95":[mean-width,mean+width], "search_decisions":counts.decisions,
        "samples":counts.samples,"target_per_decision":SAMPLES,
        "fallback":counts.fallback,"deadlines":counts.deadlines
    }))
}

fn main() -> Result<(), String> {
    let seed = std::env::args()
        .nth(1)
        .map(|v| v.parse::<u64>())
        .transpose()
        .map_err(|_| "Expected numeric seed")?
        .unwrap_or(SEED);
    if seed > u64::MAX - 9 {
        return Err("Seed too large".into());
    }
    for n in [2, 3, 6, 9] {
        println!("{}", compare(n, seed)?);
    }
    Ok(())
}
