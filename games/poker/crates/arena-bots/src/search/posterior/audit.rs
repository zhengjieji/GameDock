//! Offline forecast audit. Query each model using only a redetermined actor
//! snapshot, then score the probability assigned to a held-out combination.
use super::*;
use crate::choose_with_rng;
use arena_core::Stakes;
use rand::SeedableRng;
use serde_json::{json, Value};

// Seat 0 opens, seat 1 acts next, so there are no previous sampled seats.
// On each rejected draw legacy reshuffles two cards from the same 50.
// Integrate the 24 proposals and the final uniform fallback analytically.
fn predict(snapshot: &Hand, target: [u8; 2]) -> [f64; 2] {
    let ranges = Ranges::fit(snapshot, 1, crate::book::embedded().unwrap(), None)
        .unwrap()
        .unwrap();
    assert_eq!(ranges.active.len(), 1);
    let row = &ranges.active[0];
    assert_eq!(row.seat, 0);
    let i = ranges
        .pool
        .iter()
        .position(|h| h.index == index(target))
        .unwrap();
    let mass = &row.cumulative;
    let p = (mass[i] - if i > 0 { mass[i - 1] } else { 0. }) / mass.last().unwrap();
    let action = &snapshot.observations().unwrap()[0];
    let bb = action.stakes.bb as f64;
    let n = ranges.pool.len() as f64;
    assert_eq!(n, 1225.);
    let cutoff = (0.6 + 0.08 * (action.to as f64 / bb).max(1.).ln()).min(0.94);
    let acceptance = |cards| {
        if action.action == "fold" || crate::preflop_score(cards) >= cutoff {
            1.
        } else {
            0.07
        }
    };
    let total = ranges.pool.iter().map(|h| acceptance(h.cards)).sum::<f64>();
    let tail = (1. - total / n).powi(24);
    let old = acceptance(target) * (1. - tail) / total + tail / n;
    [old, p]
}

#[derive(Default)]
struct Loss {
    records: u32,
    previous: f64,
    current: f64,
    sum_sq: f64,
}
impl Loss {
    fn add(&mut self, p: [f64; 2]) {
        let [a, b] = p.map(|x| -x.ln());
        self.records += 1;
        self.previous += a;
        self.current += b;
        self.sum_sq += (a - b).powi(2);
    }
    fn report(&self) -> Value {
        let n = self.records as f64;
        let delta = (self.current - self.previous) / n;
        let se = ((self.sum_sq / n - delta.powi(2)).max(0.) / (n - 1.)).sqrt();
        json!({"n":self.records,"legacy":self.previous/n,"conditioned":self.current/n,
           "delta":delta,"paired_se":se,"approx_ci95":[delta-1.96*se,delta+1.96*se]})
    }
}

#[test]
#[ignore = "independent held-out opening-card log loss"]
fn heldout_opener() {
    const SEED: u64 = 441711002;
    const COUNT: usize = 24000;
    let mut all = Loss::default();
    let mut by_action: [Loss; 3] = Default::default();
    let mut by_style: [Loss; 4] = Default::default();
    let mut rng = StdRng::seed_from_u64(SEED);
    for _ in 0..COUNT {
        let n = [3, 6, 9][rng.gen_range(0..3)];
        let depth = [13, 32, 57, 113][rng.gen_range(0..4)];
        let style = rng.gen_range(0..4);
        let kind = ["tight", "steady", "loose", "book"][style];
        let stakes = Stakes {
            sb: 3,
            bb: 7,
            ante: rng.gen_range(0..=1),
            ..Default::default()
        };
        let mut h = Hand::with_stakes_rng(vec![depth * 7; n], n - 3, stakes, &mut rng).unwrap();
        let truth = h.decision(0).unwrap().hole;
        let (a, to) = choose_with_rng(&h.policy_view(0), kind, 7, &mut rng);
        h.act(0, &a, to).unwrap();
        let snapshot = h.sample_for(1, &mut rng).unwrap();
        let prob = predict(&snapshot, truth);
        let action = match a.as_str() {
            "fold" => 0,
            "call" => 1,
            _ => 2,
        };
        by_action[action].add(prob);
        by_style[style].add(prob);
        all.add(prob);
    }
    let report = json!({"seed":SEED,"all":all.report(),
        "actions":{"fold":by_action[0].report(),"limp":by_action[1].report(),"raise":by_action[2].report()},
        "policies":{"tight":by_style[0].report(),"steady":by_style[1].report(),"loose":by_style[2].report(),"book":by_style[3].report()}});
    println!("{report}");
}
