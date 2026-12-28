//! Independent, paired comparison against policies outside both rollout trees.
//! Every search gets a redetermined actor snapshot. Only the evaluator ever
//! sees the actual deck to settle actions and assess blind predictions.
use arena_bots::{choose_with_rng, search_conditioned, search_conditioned_v2, search_with_options};
use arena_core::{Hand, Stakes};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};
use std::time::Instant;

const SAMPLES: usize = 32;
const STYLES: [&str; 4] = ["tight", "steady", "loose", "book"];

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    V1,
    V2,
    Calibration,
}

#[derive(Clone)]
struct Deal {
    hand: Hand,
    streams: Vec<StdRng>,
    kinds: Vec<&'static str>,
    bb: u64,
    mode: Mode,
}
impl Deal {
    fn new(seats: usize, depth: usize, mode: Mode, rng: &mut StdRng) -> Result<Self, String> {
        let (sb, bb, ante, stacks) = [
            (3, 7, 1, [10, 14, 19, 23]),
            (4, 9, 0, [25, 38, 50, 66]),
            (5, 13, 2, [72, 90, 133, 165]),
        ][depth];
        let stakes = Stakes {
            sb,
            bb,
            ante,
            rake_bps: 375,
            rake_cap: 2 * bb,
        };
        let chips = (0..seats)
            .map(|_| bb * stacks[rng.gen_range(0..4)])
            .collect();
        let button = rng.gen_range(0..seats);
        let hand =
            Hand::with_stakes_rng(chips, button, stakes, &mut StdRng::seed_from_u64(rng.gen()))?;
        let streams = (0..seats)
            .map(|_| StdRng::seed_from_u64(rng.gen()))
            .collect();
        let kinds = (0..seats)
            .map(|_| STYLES[rng.gen_range(0..STYLES.len())])
            .collect();
        Ok(Self {
            hand,
            streams,
            kinds,
            mode,
            bb,
        })
    }
    fn background(&mut self, i: usize) -> Result<(), String> {
        let (a, to) = choose_with_rng(
            &self.hand.policy_view(i),
            self.kinds[i],
            self.bb,
            &mut self.streams[i],
        );
        self.hand.act(i, &a, to)
    }
    fn predict(&self, i: usize, seed: u64, alt: bool, stats: &mut Timing) -> Result<Value, String> {
        let snapshot = self
            .hand
            .sample_for(i, &mut StdRng::seed_from_u64(seed ^ 0xfcba31))?;
        let t = Instant::now();
        let f = match (alt, self.mode) {
            (false, Mode::Calibration) | (true, Mode::V1) => search_conditioned,
            (false, _) => search_with_options,

            (true, _) => search_conditioned_v2,
        };
        let r = f(&snapshot, i, seed, 2000, SAMPLES, false, None)?;
        stats.times[usize::from(alt)].push(t.elapsed().as_micros() as u64);
        if r["samples"] != SAMPLES
            || r["fallback"] != false
            || r["range_model"]
                != match (alt, self.mode) {
                    (false, Mode::Calibration) | (true, Mode::V1) => "conditioned_v1",
                    (false, _) => "legacy_v1",

                    (true, _) => "conditioned_v2",
                }
        {
            return Err("Incomplete paired search or missing public observations".into());
        }
        Ok(r)
    }
    fn play(mut self, hero: usize, alt: bool, stats: &mut Timing) -> Result<f64, String> {
        let start = self.hand.stacks()[hero];
        while let Some(i) = self.hand.actor() {
            if i == hero {
                let seed = self.streams[i].gen();
                let r = self.predict(i, seed, alt, stats)?;
                self.hand
                    .act(i, r["action"].as_str().unwrap(), r["to"].as_u64().unwrap())?;
            } else {
                self.background(i)?;
            }
        }
        Ok((self.hand.stacks()[hero] as f64 - start as f64) / self.bb as f64)
    }
    // Force one common terminal commitment independently of either model's
    // recommendation. No policy can improve its error by choosing easy spots.
    fn score(
        mut self,
        hero: usize,
        seed: u64,
        stats: &mut Timing,
        loss: &mut Comparison,
    ) -> Result<(), String> {
        let d = self.hand.decision(hero).unwrap();
        let start = d.stack;
        let target = if d.call == start { "call" } else { "all_in" };
        let mut predictions = [0.; 2];
        for (k, p) in predictions.iter_mut().enumerate() {
            let report = self.predict(hero, seed, k == 1, stats)?;
            let row = report["actions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|a| a["action"] == target)
                .unwrap();
            *p = row["ev"].as_f64().unwrap() / self.bb as f64;
        }
        self.hand.act(hero, target, 0)?;
        while let Some(i) = self.hand.actor() {
            assert_ne!(i, hero);
            self.background(i)?;
        }
        let actual = (self.hand.stacks()[hero] as f64 - start as f64) / self.bb as f64;
        let [a, b] = predictions.map(|p| (p - actual).powi(2));
        loss.push(a, b);
        Ok(())
    }
}

#[derive(Default)]
struct Timing {
    times: [Vec<u64>; 2],
}
impl Timing {
    fn report(&mut self) -> Value {
        let rows = self.times.each_mut().map(|v| {
            v.sort_unstable();
            json!({"decisions":v.len(),"median_us":v[v.len()/2],"p95_us":v[v.len()*95/100]})
        });
        json!({"legacy":rows[0],"conditioned":rows[1]})
    }
}
#[derive(Default, Clone, Copy)]
struct Comparison {
    n: u64,
    a: f64,
    b: f64,
    square: f64,
}
impl Comparison {
    fn push(&mut self, a: f64, b: f64) {
        self.n += 1;
        self.a += a;
        self.b += b;
        self.square += (b - a).powi(2);
    }
    fn merge(&mut self, other: &Self) {
        self.n += other.n;
        self.a += other.a;
        self.b += other.b;
        self.square += other.square;
    }
    fn report(&self) -> Value {
        if self.n < 2 {
            return json!({"n":self.n});
        }
        let n = self.n as f64;
        let delta = (self.b - self.a) / n;
        let se = ((self.square / n - delta.powi(2)).max(0.) / (n - 1.)).sqrt();
        json!({"n":self.n,"legacy":self.a/n,"conditioned":self.b/n,"delta":delta,"paired_se":se,
            "approx_ci95":[delta-1.96*se,delta+1.96*se]})
    }
}

#[derive(Default)]
struct ResultSet {
    play: Comparison,
    pre: Comparison,
    post: Comparison,
    timing: Timing,
}
impl ResultSet {
    fn extend(&mut self, other: &Self) {
        self.play.merge(&other.play);
        self.pre.merge(&other.pre);
        self.post.merge(&other.post);
        for (v, t) in self.timing.times.iter_mut().zip(&other.timing.times) {
            v.extend(t);
        }
    }
    fn report(&mut self, mode: Mode) -> Value {
        if mode == Mode::Calibration {
            let pair = |metric: &Comparison| {
                let mut x = metric.report();
                let Some(map) = x.as_object_mut() else {
                    unreachable!()
                };
                for (old, new) in [("legacy", "v1"), ("conditioned", "v2")] {
                    if let Some(value) = map.remove(old) {
                        map.insert(new.into(), value);
                    }
                }
                x
            };
            return json!({"preflop_facing_raise_mse_bb2":pair(&self.pre),"postflop_mse_bb2":pair(&self.post)});
        }
        json!({"play_bb100":self.play.report(),"preflop_facing_raise_mse_bb2":self.pre.report(),
            "postflop_mse_bb2":self.post.report(),"time":self.timing.report()})
    }
}

fn compare(n: usize, seed: u64, count: usize, mode: Mode) -> Result<ResultSet, String> {
    let mut r = ResultSet::default();
    let mut master = StdRng::seed_from_u64(seed);
    for _ in 0..count {
        let depth = master.gen_range(0..3);
        let mut deal = Deal::new(n, depth, mode, &mut master)?;
        if mode != Mode::Calibration {
            let mut scores = [0.; 2];
            for (k, s) in scores.iter_mut().enumerate() {
                for i in 0..n {
                    *s += deal.clone().play(i, k == 1, &mut r.timing)?;
                }
                *s *= 100. / n as f64;
            }
            // Cluster on the independent deck, never on the n rotations.
            r.play.push(scores[0], scores[1]);
        }
        let mut pre = false;
        let mut post = false;
        // Reference trajectory uses background policies in every seat.
        while let Some(i) = deal.hand.actor() {
            let d = deal.hand.decision(i).unwrap();
            if !pre && d.board.is_empty() && d.bet + d.call > deal.bb && d.all_in {
                deal.clone()
                    .score(i, master.gen(), &mut r.timing, &mut r.pre)?;
                pre = true;
            }
            if !d.board.is_empty() && d.all_in && !post {
                // Prefer facing action, but also include checks/bets.
                if d.call > 0 || master.gen_ratio(1, 3) {
                    deal.clone()
                        .score(i, master.gen(), &mut r.timing, &mut r.post)?;
                    post = true;
                }
            }
            if post {
                break;
            }
            deal.background(i)?;
        }
    }
    Ok(r)
}

fn main() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let count = args
        .next()
        .unwrap_or_else(|| "512".into())
        .parse::<usize>()
        .map_err(|_| "group count")?;
    let seed = args
        .next()
        .unwrap_or_else(|| "20261229".into())
        .parse::<u64>()
        .map_err(|_| "seed")?;
    let mode = match args.next().as_deref() {
        None | Some("v1") => Mode::V1,
        Some("v2") => Mode::V2,
        Some("calibration") => Mode::Calibration,
        _ => return Err("Expected v1, v2 or calibration".into()),
    };
    if !(2..=2048).contains(&count) || count % 2 != 0 {
        return Err("Select an even 2 to 2048 groups per seat count".into());
    }
    let mut rows = Vec::new();
    let mut pool = ResultSet::default();
    std::thread::scope(|scope| -> Result<(), String> {
        let mut work = Vec::new();
        for n in [3, 6, 9] {
            let jobs = [0, 1].map(|part| {
                scope.spawn(move || compare(n, seed ^ (2 * n + part) as u64, count / 2, mode))
            });
            work.push((n, jobs));
        }
        for (n, jobs) in work {
            let mut group = ResultSet::default();
            for job in jobs {
                group.extend(&job.join().unwrap()?);
            }
            pool.extend(&group);
            rows.push(json!({"seats":n,"results":group.report(mode)}));
        }
        Ok(())
    })?;
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({"seed":seed,"groups_per_table_size":count,"range_model":if mode==Mode::V1 {"conditioned_v1"}else{"conditioned_v2"},
        "samples":SAMPLES,"styles":STYLES,"strata":rows,"pooled":pool.report(mode)}))
        .unwrap()
    );
    Ok(())
}
