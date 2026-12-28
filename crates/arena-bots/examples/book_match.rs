//! Position-balanced comparison, paired within deal, independent across deals.
use arena_bots::{book, choose_with_rng, search, search_with_book};
use arena_core::Hand;
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

const DEPTHS: [u64; 3] = [15, 50, 100];
const OTHERS: [&str; 3] = ["steady", "tight", "loose"];
const SEEDS: [u64; 3] = [0x3457_8373, 0x763b_063b, 0x551f_ea44];
const BB: u64 = 2;

#[derive(Default)]
struct Counts {
    decisions: u64,
    draws: u64,
    fallback: u64,
    deadline: u64,
}
#[derive(Default)]
struct Moments {
    sum: f64,
    squares: f64,
    n: usize,
}
impl Moments {
    fn add(&mut self, x: f64) {
        self.sum += x;
        self.squares += x * x;
        self.n += 1;
    }
    fn interval(&self) -> Value {
        let n = self.n as f64;
        let mean = self.sum / n;
        let se = ((self.squares - self.sum * self.sum / n).max(0.) / (n - 1.) / n).sqrt();
        json!({"groups":self.n,"delta":mean,"se":se,"ci95":[mean-1.96*se,mean+1.96*se]})
    }
}

#[derive(Clone, Copy)]
struct Stratum {
    players: usize,
    depth: u64,
    opponent: usize,
    rollout: bool,
    preflop_only: bool,
}
struct Deal {
    game: Stratum,
    button: usize,
    deck: u64,
    policies: Vec<u64>,
}
impl Deal {
    fn net(&self, seat: usize, with_book: bool, stats: &mut Counts) -> i64 {
        let n = self.game.players;
        let start = self.game.depth * BB;
        let mut h = Hand::with_rng(
            vec![start; n],
            self.button,
            1,
            BB,
            &mut StdRng::seed_from_u64(self.deck),
        )
        .unwrap();
        let mut rng: Vec<_> = self
            .policies
            .iter()
            .copied()
            .map(StdRng::seed_from_u64)
            .collect();
        while let Some(i) = h.actor() {
            if i == seat {
                stats.decisions += 1;
            }
            if i == seat && self.game.rollout {
                let solver = if with_book { search_with_book } else { search };
                let result = solver(&h, i, rng[i].gen(), 2000, 32).unwrap();
                stats.draws += result["samples"].as_u64().unwrap();
                stats.fallback += u64::from(result["fallback"] == true);
                stats.deadline += u64::from(result["stop_reason"] == "deadline");
                h.act(
                    i,
                    result["action"].as_str().unwrap(),
                    result["to"].as_u64().unwrap(),
                )
                .unwrap();
            } else {
                let kind = if i != seat {
                    OTHERS[self.game.opponent]
                } else if with_book
                    && (!self.game.preflop_only || h.decision(i).unwrap().board.is_empty())
                {
                    "book"
                } else {
                    "steady"
                };
                let (a, t) = choose_with_rng(&h.view(i), kind, BB, &mut rng[i]);
                h.act(i, &a, t).unwrap();
            }
        }
        let stacks = h.stacks();
        assert_eq!(stacks.iter().sum::<u64>(), n as u64 * start);
        stacks[seat] as i64 - start as i64
    }
}

fn compare(s: Stratum, per_seed: usize, pilot: bool) -> Value {
    let n = s.players;
    let (mut treated, mut control, mut all) =
        (Counts::default(), Counts::default(), Moments::default());
    let mut runs = vec![];
    for seed in if pilot { &[7u64][..] } else { &SEEDS[..] } {
        let key = (seed << 32) + (s.depth << 16) + ((n as u64) << 8) + s.opponent as u64;
        let mut master = StdRng::seed_from_u64(key);
        let mut moments = Moments::default();
        for _ in 0..per_seed {
            let deal = Deal {
                game: s,
                button: master.gen_range(0..n),
                deck: master.gen(),
                policies: (0..n).map(|_| master.gen()).collect(),
            };
            let mut diff = 0;
            for seat in 0..n {
                diff += deal.net(seat, true, &mut treated) - deal.net(seat, false, &mut control);
            }
            let delta = 100. * diff as f64 / (n as f64 * BB as f64);
            moments.add(delta);
            all.add(delta);
        }
        runs.push(json!({"seed":seed,"result":moments.interval()}));
    }
    let counts = |m: Counts| json!({"decisions":m.decisions,"samples":m.draws,"fallback":m.fallback,"deadline":m.deadline});
    json!({"players":n,"depth_bb":s.depth,"opponent":OTHERS[s.opponent],"hands_per_arm":n*all.n,
        "control":counts(control),"treated":counts(treated),"result":all.interval(),"runs":runs})
}

fn main() -> Result<(), String> {
    let args = std::env::args().collect::<Vec<_>>();
    let mode = args.get(1).map(String::as_str).unwrap_or("book");
    if !matches!(mode, "book" | "preflop" | "search") {
        return Err("Expected book, preflop or search".into());
    }
    let k = args
        .get(2)
        .map(|v| v.parse::<usize>())
        .transpose()
        .map_err(|_| "Invalid group count")?
        .unwrap_or(256);
    if !(2..=10000).contains(&k) {
        return Err("Need 2 to 10000 groups per seed".into());
    }
    let pilot = args.get(3).is_some_and(|s| s == "pilot");
    let model = book::embedded()?;
    let mut strata = Vec::new();
    for players in 2..=9 {
        for depth in DEPTHS {
            for opponent in 0..OTHERS.len() {
                strata.push(Stratum {
                    players,
                    depth,
                    opponent,
                    rollout: mode == "search",
                    preflop_only: mode == "preflop",
                });
            }
        }
    }
    let next = AtomicUsize::new(0);
    let worker = || {
        let mut output = vec![];
        loop {
            let i = next.fetch_add(1, Ordering::Relaxed);
            if i >= strata.len() {
                break;
            }
            output.push((i, compare(strata[i], k, pilot)));
        }
        output
    };
    let mut results = std::thread::scope(|scope| {
        let jobs = (0..8).map(|_| scope.spawn(worker)).collect::<Vec<_>>();
        jobs.into_iter()
            .flat_map(|j| j.join().unwrap())
            .collect::<Vec<_>>()
    });
    results.sort_by_key(|r| r.0);
    let rows: Vec<Value> = results.into_iter().map(|r| r.1).collect();
    let n = rows.len() as f64;
    let mean = rows
        .iter()
        .map(|r| r["result"]["delta"].as_f64().unwrap())
        .sum::<f64>()
        / n;
    let se = rows
        .iter()
        .map(|r| r["result"]["se"].as_f64().unwrap().powi(2))
        .sum::<f64>()
        .sqrt()
        / n;
    eprintln!(
        "{mode} equal-weight strata: {mean:.2} bb/100, 95% CI [{:.2}, {:.2}]",
        mean - 1.96 * se,
        mean + 1.96 * se
    );
    println!(
        "{}",
        json!({"mode":mode,"pilot":pilot,"version":model.version(),"strata":rows})
    );
    Ok(())
}
