//! Evaluate choices on independently played, legal, raised pots.
//! The evaluator is allowed to settle the original deal. Search is given
//! only a redetermined snapshot. Exactly one tested decision per deck.
use arena_bots::{
    choose_with_rng, search_conditioned, search_conditioned_v2, search_conditioned_v3,
    search_with_options,
};
use arena_core::{hand_rank, Decision, Hand, Stakes};
use rand::{rngs::StdRng, seq::SliceRandom, Rng, SeedableRng};
use serde_json::{json, Value};
use std::{sync::OnceLock, time::Instant};
#[path = "action_quality/calibrate.rs"]
mod calibrate;
#[path = "action_quality/sizing_audit.rs"]
mod sizing_audit;

const SAMPLES: usize = 32;

#[derive(Clone, Copy, PartialEq, Debug)]
enum Family {
    Points,
    Equity,
    BuiltIn,
    Multiway,
    Mixed,
    LiveEquity,
    Sticky,
    Elastic,
    // Reserved for a new seat-by-seat mixture in the deep-table holdout.
    Field,
    Reserve,
}

// The development opponents assign points using high card, suitedness,
// pairs and gaps. Neither search implementation calls these functions.
fn points(cards: [u8; 2]) -> f64 {
    let h = cards[0].max(cards[1]) / 4;
    let l = cards[0].min(cards[1]) / 4;
    let high = [1., 1.5, 2., 2.5, 3., 3.5, 4., 4.5, 5., 6., 7., 8., 10.][h as usize];
    if h == l {
        return (2.0_f64 * high).max(5.);
    }
    let suit = if cards[0] % 4 == cards[1] % 4 { 2. } else { 0. };
    let gap = [0., 0., 1., 2., 4., 5.][(h - l).min(5) as usize];
    let straight = if h < 10 && h - l <= 2 { 1. } else { 0. };
    high + suit - gap + straight
}

// Independent equity oracle for evaluation policies. It receives the acting
// seat's own two cards and public board, never the true opposing holdings.
fn showdown(hole: [u8; 2], board: &[u8], opponents: usize, n: usize, rng: &mut StdRng) -> f64 {
    let mut deck: Vec<u8> = (0..52)
        .filter(|c| !hole.contains(c) && !board.contains(c))
        .collect();
    let mut seven = [0; 7];
    seven[..board.len()].copy_from_slice(board);
    let k = 5 - board.len();
    let mut sum = 0.;
    'sample: for _ in 0..n {
        let (draw, _) = deck.partial_shuffle(rng, k + opponents * 2);
        seven[board.len()..5].copy_from_slice(&draw[..k]);
        seven[5..].copy_from_slice(&hole);
        let target = hand_rank(&seven).unwrap();
        let mut ties = 1;
        for pair in draw[k..].chunks_exact(2) {
            seven[5..].copy_from_slice(pair);
            let rank = hand_rank(&seven).unwrap();
            if rank > target {
                continue 'sample;
            }
            ties += usize::from(rank == target);
        }
        sum += 1. / ties as f64;
    }
    sum / n as f64
}
fn equity(hole: [u8; 2]) -> f64 {
    static CHART: OnceLock<[[f64; 13]; 13]> = OnceLock::new();
    let chart = CHART.get_or_init(|| {
        let mut rng = StdRng::seed_from_u64(1188993554);
        std::array::from_fn(|i| {
            std::array::from_fn(|j| {
                let pair = [4 * i as u8, 4 * j as u8 + u8::from(i >= j)];
                showdown(pair, &[], 1, 4096, &mut rng)
            })
        })
    });
    let [a, b] = hole.map(|c| (c / 4) as usize);
    if hole[0] % 4 == hole[1] % 4 {
        chart[a.min(b)][a.max(b)]
    } else {
        chart[a.max(b)][a.min(b)]
    }
}

// An unseen population. Independently tabulate showdown shares against two
// random players. No calls into any policy or in-tree strength model.
fn share(hole: [u8; 2]) -> f64 {
    static CHART: OnceLock<[[f64; 13]; 13]> = OnceLock::new();
    let chart = CHART.get_or_init(|| {
        let mut rng = StdRng::seed_from_u64(819224873);
        std::array::from_fn(|i| {
            std::array::from_fn(|j| {
                let pair = [4 * i as u8, 4 * j as u8 + u8::from(i >= j)];
                showdown(pair, &[], 2, 8192, &mut rng)
            })
        })
    });
    let [a, b] = hole.map(|c| (c / 4) as usize);
    if hole[0] % 4 == hole[1] % 4 {
        chart[a.min(b)][a.max(b)]
    } else {
        chart[a.max(b)][a.min(b)]
    }
}

fn external(
    d: Decision<'_>,
    family: Family,
    style: f64,
    rng: &mut StdRng,
    odds: f64,
) -> (&'static str, u64) {
    let pot = (d.pot + d.call) as f64;
    let facing = d.bet + d.call;
    let risk = d.call as f64 / d.stack as f64;
    let depth = facing.max(d.bb) as f64 / d.bb as f64;
    let late = if d.on_button { 1. } else { 0. };
    let (play, raise) = if family == Family::Elastic {
        // Reserved for the relative-action holdout. A fresh, heterogeneous
        // caller pool: an early raise is more selective than a late one,
        // and the price of escalating an existing pot depends on its odds.
        let fair = 1. / (d.opponents + 1) as f64;
        let share = if d.board.is_empty() {
            0.55 * equity(d.hole) + 0.45 * share(d.hole)
        } else {
            showdown(d.hole, d.board, d.opponents, 40, rng)
        };
        let random = rng.gen_range(-0.027..0.027);
        let target = if d.board.is_empty() {
            0.411
                + 0.22 * (odds - 0.26)
                + 0.091 * risk
                + 0.026 * depth.ln().min(4.)
                + 0.004 * d.opponents as f64
                - 0.045 * style
                - 0.025 * late
        } else {
            (odds + 0.054 + 0.064 * risk - 0.043 * style).min(fair.max(odds))
        };
        (
            share + random >= target,
            share + random >= target + if d.board.is_empty() { 0.073 } else { 0.20 }
                || (d.call == 0 && rng.gen_bool(0.09)),
        )
    } else if family == Family::LiveEquity {
        // Held out of model fitting. Use noisy direct card enumeration on
        // every decision rather than a point system or cached class table.
        let n = d.opponents;
        let fair = 1. / (n + 1) as f64;
        let eq = showdown(
            d.hole,
            d.board,
            n,
            if d.board.is_empty() { 96 } else { 48 },
            rng,
        );
        let friction = 0.04 + 0.10 * risk - 0.035 * style;
        let threshold = if d.board.is_empty() {
            fair + (odds - fair) * 0.35 + friction + (depth.ln() * 0.032).min(0.16) - 0.02 * late
        } else {
            (odds + friction).min(fair.max(odds))
        };
        (
            eq >= threshold,
            eq >= (threshold + 0.09).max(fair + 0.12) || (d.call == 0 && rng.gen_bool(0.11)),
        )
    } else if family == Family::Multiway {
        if d.board.is_empty() {
            let value = share(d.hole) + 0.027 * style + 0.019 * late;
            let fee = 0.092 * odds + 0.08 * risk + 0.035 * depth.ln().min(3.6);
            let play = 0.303 + fee + 0.004 * d.opponents as f64;
            let random = rng.gen_range(-0.015..0.015);
            (
                value + random >= play,
                value + random >= play + if depth <= 1. { 0.06 } else { 0.1 },
            )
        } else {
            let eq = showdown(d.hole, d.board, d.opponents, 28, rng);
            let floor = (odds + 0.055 + 0.12 * risk - style * 0.05).min(odds.max(0.45));
            let raise_at = (0.95 / (d.opponents + 1) as f64 + 0.21).max(floor + 0.18);
            (
                eq >= floor,
                eq >= raise_at || (d.call == 0 && rng.gen_bool((0.09 + 0.07 * style).max(0.))),
            )
        }
    } else if !d.board.is_empty() {
        let eq = showdown(d.hole, d.board, d.opponents, 16, rng);
        let cut = odds + 0.07 + 0.09 * risk - 0.04 * style;
        let earn = (1.0 / (d.opponents + 1) as f64 + 0.16).max(0.45);
        (
            eq >= cut,
            eq >= earn.max(cut + 0.13) || (d.call == 0 && rng.gen_bool(0.09)),
        )
    } else if family == Family::Sticky {
        // Stress a distinct assumption: calling a large bet depends on
        // the price in the pot, without an ever-rising absolute BB tax.
        let eq = equity(d.hole) + 0.032 * style + 0.018 * late + rng.gen_range(-0.012..0.012);
        let cut = 0.49 + 0.005 * d.opponents as f64 + 0.12 * (odds - 0.25) + 0.055 * risk;
        (
            eq >= cut,
            eq >= cut + if depth <= 1. { 0.055 } else { 0.115 },
        )
    } else if family == Family::Points {
        let score = points(d.hole) + style * 1.35 + late * 0.65 + rng.gen_range(-0.7..0.7);
        let price = (depth.log2() * 0.86).min(5.) + 2.2 * risk;
        let cut = 4.65 + 0.12 * d.opponents as f64 + price;
        (
            score >= cut,
            score >= cut + if depth <= 1. { 2.0 } else { 3.0 },
        )
    } else {
        let eq = equity(d.hole) + 0.032 * style + 0.018 * late + rng.gen_range(-0.012..0.012);
        let tax = 0.03 * (depth.ln()).min(4.) + 0.088 * risk;
        let cut = 0.487 + 0.004 * d.opponents as f64 + tax + 0.12 * (odds - 0.3);
        (
            eq >= cut,
            eq >= cut + if depth <= 1. { 0.054 } else { 0.105 },
        )
    };
    if !play && d.call > 0 {
        return ("fold", 0);
    }
    if raise && d.all_in && d.call < d.stack && rng.gen_bool((0.69 + 0.12 * style).clamp(0., 1.)) {
        let fraction = if family == Family::Elastic {
            rng.gen_range(0.36..1.55)
        } else if family == Family::LiveEquity {
            [0.29, 0.45, 0.72, 1.07, 1.53][rng.gen_range(0..5)]
        } else if family == Family::Multiway {
            rng.gen_range(0.32..1.36)
        } else if family == Family::Points {
            rng.gen_range(0.4..1.1)
        } else {
            [0.37, 0.56, 0.88, 1.22][rng.gen_range(0..4)]
        };
        if let Some((lo, hi)) = d.full_raise {
            let to = (facing + (fraction * pot).round() as u64).max(lo);
            if to < hi {
                return ("raise_to", to);
            }
        }
        return ("all_in", 0);
    }
    if d.call == 0 {
        ("check", 0)
    } else {
        ("call", 0)
    }
}
#[derive(Clone)]
struct Game {
    hand: Hand,
    family: Family,
    players: Vec<(StdRng, f64, usize)>,
}
impl Game {
    fn advance(&mut self, i: usize) -> Result<(), String> {
        self.advance_with_odds(i, None)
    }

    // Only the matched post-decision sensitivity run passes a counter.
    // Keep historical samples, hero policy and all opponent RNG draws intact.
    fn advance_with_odds(&mut self, i: usize, clips: Option<&mut usize>) -> Result<(), String> {
        let (r, style, id) = &mut self.players[i];
        let d = self.hand.decision(i).unwrap();
        let family = if self.family == Family::Mixed {
            [Family::Points, Family::Equity, Family::BuiltIn][*id / 4]
        } else if self.family == Family::Reserve {
            [
                Family::Points,
                Family::Equity,
                Family::Multiway,
                Family::Elastic,
            ][*id]
        } else if self.family == Family::Field {
            [
                Family::Multiway,
                Family::LiveEquity,
                Family::Elastic,
                Family::Sticky,
            ][*id]
        } else {
            self.family
        };
        if family == Family::BuiltIn {
            let kind = ["steady", "loose", "tight", "book"][*id % 4];
            let (name, to) = choose_with_rng(&self.hand.policy_view(i), kind, d.bb, r);
            self.hand.act(i, &name, to)
        } else {
            let mut odds = d.call as f64 / (d.pot + d.call) as f64;
            if let Some(count) = clips {
                let covered = self.hand.call_odds(i).ok_or("Missing call price")?;
                if covered < odds {
                    return Err("Contestable pot exceeds gross pot".into());
                }
                *count += usize::from(covered > odds);
                odds = covered;
            }
            let (name, to) = external(d, family, *style, r, odds);
            self.hand.act(i, name, to)
        }
    }
    fn spot(
        n: usize,
        family: Family,
        board_len: usize,
        rng: &mut StdRng,
    ) -> Result<(Self, usize, usize), String> {
        Self::position(n, family, board_len, rng, false)
    }
    fn position(
        n: usize,
        family: Family,
        board_len: usize,
        rng: &mut StdRng,
        unseen_stakes: bool,
    ) -> Result<(Self, usize, usize), String> {
        // Pick the hero before dealing. Stop at the first eligible decision
        // of that seat. Selection never depends on that player's next action.
        for _ in 0..10_000 {
            let hero = rng.gen_range(0..n);
            let button = rng.gen_range(0..n);
            let (sb, bb, ante) = if unseen_stakes {
                [(1, 2, 0), (7, 16, 2), (25, 50, 5)][rng.gen_range(0..3)]
            } else {
                [(2, 5, 0), (5, 11, 1), (4, 7, 2)][rng.gen_range(0..3)]
            };
            let depth = if unseen_stakes {
                [17, 37, 71, 91]
            } else {
                [13, 26, 52, 103]
            }[rng.gen_range(0..4)];
            let stakes = Stakes {
                sb,
                bb,
                ante,
                rake_bps: if unseen_stakes {
                    [0, 250, 500][rng.gen_range(0..3)]
                } else {
                    325
                },
                rake_cap: if unseen_stakes { 2 * bb } else { 3 * bb },
            };
            let stacks = (0..n)
                .map(|_| bb * rng.gen_range(depth * 3 / 4..=depth * 5 / 4))
                .collect();
            let hand = Hand::with_stakes_rng(stacks, button, stakes, rng)?;
            let players = (0..n)
                .map(|_| {
                    (
                        StdRng::seed_from_u64(rng.gen()),
                        rng.gen_range(-1.0..1.0),
                        rng.gen_range(0..if family == Family::Mixed { 12 } else { 4 }),
                    )
                })
                .collect();
            let mut g = Self {
                hand,
                family,
                players,
            };
            while let Some(i) = g.hand.actor() {
                let d = g.hand.decision(i).unwrap();
                if d.board.len() > board_len {
                    break;
                }
                if i == hero
                    && d.board.len() == board_len
                    && (board_len > 0 || d.bet + d.call > d.bb)
                    && d.call > 0
                    && d.full_raise.is_some_and(|(lo, hi)| hi >= lo + 8)
                {
                    return Ok((g, i, (hero + n - button) % n));
                }
                g.advance(i)?;
            }
        }
        Err("No eligible decision".into())
    }
    fn settle(mut self, seat: usize, action: &str, to: u64) -> Result<f64, String> {
        let d = self.hand.decision(seat).unwrap();
        let (before, bb) = (d.stack, d.bb);
        self.hand.act(seat, action, to)?;
        // Continue the hero with the same independent policy too. Any
        // difference in payoff is caused by the first choice under test.
        while let Some(i) = self.hand.actor() {
            self.advance(i)?
        }
        Ok((self.hand.stacks()[seat] as f64 - before as f64) / bb as f64)
    }
}
#[derive(Default)]
struct Metric {
    sum: [f64; 3],
    squares: [f64; 2],
}
impl Metric {
    fn add(&mut self, v: [f64; 3]) {
        for (s, x) in self.sum.iter_mut().zip(v) {
            *s += x;
        }
        for (s, x) in self.squares.iter_mut().zip(v) {
            *s += (v[2] - x).powi(2);
        }
    }
    fn merge(&mut self, m: Self) {
        for (s, x) in self.sum.iter_mut().zip(m.sum) {
            *s += x
        }
        for (s, x) in self.squares.iter_mut().zip(m.squares) {
            *s += x
        }
    }
    fn report(&self, n: usize, v3: bool) -> Value {
        let n = n as f64;
        let means = self.sum.map(|x| x / n);
        let diff = |i: usize| {
            let delta = means[2] - means[i];
            let se = ((self.squares[i] / n - delta * delta).max(0.) / (n - 1.)).sqrt();
            json!({"delta":delta,"paired_se":se,"ci95":[delta-1.96*se,delta+1.96*se]})
        };
        if v3 {
            json!({"legacy":means[0],"v2":means[1],"v3":means[2],"vs_legacy":diff(0),"vs_v2":diff(1)})
        } else {
            json!({"legacy":means[0],"v1":means[1],"v2":means[2],"vs_legacy":diff(0),"vs_v1":diff(1)})
        }
    }
}
const METRICS: [&str; 10] = [
    "jam_mse_bb2",
    "jam_bias_bb",
    "custom_mse_bb2",
    "menu_mse_bb2",
    "chosen_payoff_bb",
    "best_ev_choice_payoff_bb",
    "custom_bias_bb",
    "nonjam_mse_bb2",
    "custom_paired_se_bb",
    "custom_se_bb",
];
#[derive(Default)]
struct Scores {
    count: usize,
    by_position: [usize; 9],
    multiway: usize,
    metrics: [Metric; METRICS.len()],
    changed: usize,
    custom_picked: [usize; 3],
    times: [Vec<u64>; 3],
}
impl Scores {
    fn merge(&mut self, s: Self) {
        self.count += s.count;
        self.multiway += s.multiway;
        self.changed += s.changed;
        for (i, j) in self.by_position.iter_mut().zip(s.by_position) {
            *i += j
        }
        for (i, j) in self.custom_picked.iter_mut().zip(s.custom_picked) {
            *i += j
        }
        for (i, j) in self.metrics.iter_mut().zip(s.metrics) {
            i.merge(j)
        }
        for (i, j) in self.times.iter_mut().zip(s.times) {
            i.extend(j)
        }
    }
    fn report(&mut self, v3: bool) -> Value {
        let mut out = json!({"spots":self.count,"hero_from_button":self.by_position,"multiway":self.multiway});
        out[if v3 {
            "changed_from_v2"
        } else {
            "changed_from_v1"
        }] = json!(self.changed);
        out[if v3 {
            "custom_picked_legacy_v2_v3"
        } else {
            "custom_picked_legacy_v1_v2"
        }] = json!(self.custom_picked);
        for (name, m) in METRICS
            .iter()
            .zip(&self.metrics)
            .take(if v3 { 10 } else { 6 })
        {
            out[*name] = m.report(self.count, v3)
        }
        out[if v3 {
            "p95_us_legacy_v2_v3"
        } else {
            "p95_us_legacy_v1_v2"
        }] = json!(self.times.each_mut().map(|t| {
            t.sort_unstable();
            t[95 * t.len() / 100]
        }));
        out
    }
}

fn compare(
    family: Family,
    seed: u64,
    n: usize,
    groups: usize,
    candidate: Option<usize>,
    board_len: usize,
) -> Result<Scores, String> {
    let mut rng = StdRng::seed_from_u64(seed);
    let mut scores = Scores::default();
    for _ in 0..groups {
        let (g, i, pos) = Game::spot(n, family, board_len, &mut rng)?;
        let d = g.hand.decision(i).unwrap();
        let snapshot = g.hand.sample_for(i, &mut rng)?;
        let (lo, hi) = d.full_raise.unwrap();
        let facing = d.bet + d.call;
        let pot = d.pot + d.call;
        let to = loop {
            let x = rng.gen_range(lo + 1..=(hi - 1).min((facing + 2 * pot).max(lo + 7)));
            if ![facing + pot / 2, facing + pot, facing + 65 * pot / 100].contains(&x) {
                break x;
            }
        };
        let policy_seed = rng.gen();
        let mut moves = Vec::new();
        let mut payoffs = Vec::new();
        let mut values = [[0.; 3]; METRICS.len()];
        let mut choices = [0; 3];
        type Search = fn(&Hand, usize, u64, u64, usize, bool, Option<u64>) -> Result<Value, String>;
        for (k, search) in [
            search_with_options as Search,
            if candidate.is_some() {
                search_conditioned_v2
            } else {
                search_conditioned
            },
            if candidate.is_some() {
                search_conditioned_v3
            } else {
                search_conditioned_v2
            },
        ]
        .into_iter()
        .enumerate()
        {
            let start = Instant::now();
            let samples = if k == 2 {
                candidate.unwrap_or(SAMPLES)
            } else {
                SAMPLES
            };
            let r = search(&snapshot, i, policy_seed, 2000, samples, false, Some(to))?;
            scores.times[k].push(start.elapsed().as_micros() as u64);
            let expected = if candidate.is_some() {
                ["legacy_v1", "conditioned_v2", "conditioned_v3"]
            } else {
                ["legacy_v1", "conditioned_v1", "conditioned_v2"]
            };
            if r["range_model"] != expected[k] || r["fallback"] != false || r["samples"] != samples
            {
                return Err("Missing model or incomplete samples".into());
            }
            let rows = r["actions"].as_array().unwrap();
            let mut top = 0;
            for (a, row) in rows.iter().enumerate() {
                let name = row["action"].as_str().unwrap();
                let amount = row["to"].as_u64().unwrap();
                if k == 0 {
                    moves.push((name.to_owned(), amount));
                    payoffs.push(g.clone().settle(i, name, amount)?);
                }
                assert_eq!(moves[a], (name.to_owned(), amount));
                let err = row["ev"].as_f64().unwrap() / d.bb as f64 - payoffs[a];
                if name == "all_in" {
                    values[0][k] = err * err;
                    values[1][k] = err
                }
                if name == "raise_to" && amount == to {
                    values[2][k] = err * err;
                    values[6][k] = err;
                    let closest = rows
                        .iter()
                        .enumerate()
                        .filter(|(_, r)| r["action"] == "raise_to" && r["to"] != to)
                        .min_by_key(|(_, r)| r["to"].as_u64().unwrap().abs_diff(to))
                        .unwrap()
                        .0;
                    values[8][k] = row["difference_se"][closest].as_f64().unwrap() / d.bb as f64;
                    values[9][k] = row["se"].as_f64().unwrap() / d.bb as f64;
                }
                if name != "all_in" && name != "fold" {
                    values[7][k] += err * err / (rows.len() - 2) as f64;
                }
                values[3][k] += err * err / rows.len() as f64;
                if rows[top]["ev"].as_f64() < row["ev"].as_f64() {
                    top = a
                }
            }
            assert_eq!(moves.len(), rows.len());
            assert_eq!(moves.last().unwrap().1, to);
            assert!(moves.iter().any(|m| m.0 == "all_in"));
            let selected = r["selected"].as_u64().unwrap() as usize;
            choices[k] = selected;
            values[4][k] = payoffs[selected];
            values[5][k] = payoffs[top];
            scores.custom_picked[k] += usize::from(moves[selected].1 == to);
        }
        scores.count += 1;
        scores.by_position[pos] += 1;
        scores.multiway += usize::from(d.opponents >= 2);
        scores.changed += usize::from(choices[1] != choices[2]);
        for (m, v) in scores.metrics.iter_mut().zip(values) {
            m.add(v)
        }
    }
    Ok(scores)
}

fn main() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let variant = args.next();
    if variant.as_deref() == Some("sizing-audit") {
        return sizing_audit::run(args);
    }
    if let Some(suite) = variant
        .as_deref()
        .and_then(|s| s.strip_prefix("calibrate-"))
    {
        return calibrate::run(suite, args);
    }
    let board_len = match variant.as_deref() {
        Some("v3-flop") => 3,
        Some("v3-turn") => 4,
        Some("v3-river" | "v3-river-holdout" | "v3-river-builtin") => 5,
        _ => 0,
    };
    let v3 = variant.as_ref().is_some_and(|s| s.starts_with("v3-"));
    let (family, seed) = match variant.as_deref() {
        Some("development") => (Family::Points, 71182036u64),
        Some("holdout") => (Family::Equity, 901225331),
        Some("builtin") => (Family::BuiltIn, 589013775),
        Some("v3-development") => (Family::Points, 47322834),
        Some("v3-equity") => (Family::Equity, 59360014),
        Some("v3-holdout") => (Family::Multiway, 2811018567),
        Some("v3-replication") => (Family::Multiway, 712948102),
        Some("v3-builtin") => (Family::BuiltIn, 908132778),
        Some("v3-flop") => (Family::Multiway, 126936879),
        Some("v3-turn") => (Family::Multiway, 941530789),
        Some("v3-river") => (Family::Multiway, 631489763),
        Some("v3-river-holdout") => (Family::Multiway, 761299313),
        Some("v3-river-builtin") => (Family::BuiltIn, 375501411),
        _ => return Err("Choose development, holdout, builtin, v3-development, v3-equity, v3-holdout, v3-replication, v3-builtin, v3-flop, v3-turn, v3-river, v3-river-holdout or v3-river-builtin".into()),
    };
    let groups = args
        .next()
        .unwrap_or_else(|| "1024".into())
        .parse::<usize>()
        .map_err(|_| "groups")?;
    if !(2..=4096).contains(&groups) || groups % 2 != 0 {
        return Err("Expected even group count 2 to 4096".into());
    }
    let mut candidate = v3.then_some(SAMPLES);
    if let Some(samples) = args.next() {
        let n: usize = samples.parse().map_err(|_| "samples")?;
        if !v3 || !(8..=256).contains(&n) {
            return Err("Expected 8..256 for v3 only".into());
        }
        candidate = Some(n);
    }
    let mut pool = Scores::default();
    let mut strata = Vec::new();
    std::thread::scope(|scope| -> Result<(), String> {
        let jobs = [3, 6, 9].map(|n| {
            (
                n,
                [0, 1].map(|part| {
                    scope.spawn(move || {
                        compare(
                            family,
                            seed ^ (2 * n + part) as u64,
                            n,
                            groups / 2,
                            candidate,
                            board_len,
                        )
                    })
                }),
            )
        });
        for (n, pair) in jobs {
            let mut group = Scores::default();
            for job in pair {
                group.merge(job.join().unwrap()?);
            }
            strata.push(json!({"seats":n,"report":group.report(v3)}));
            pool.merge(group);
        }
        Ok(())
    })?;
    let mut report = json!({"seed":seed,"family":format!("{family:?}"),"groups_per_size":groups,
        "samples":SAMPLES,"pooled":pool.report(v3),"strata":strata});
    if let Some(n) = candidate {
        report["samples_v3"] = json!(n);
        if board_len > 0 {
            report["board_len"] = json!(board_len);
        }
    }
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
    Ok(())
}
