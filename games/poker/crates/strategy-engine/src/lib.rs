//! Stateless off-table analytics. No bankrolls, accounts or private player records.
mod book;
pub mod call_equity;
mod call_ranges;
pub use book::drill::{jam_check, preflop_checks, PreflopChecks};
pub use book::response::adaptive::library as preflop_library;
pub use book::response::adaptive::{
    adaptive_preflop, adaptive_preflop_with_range, adaptive_preflop_with_training_seed,
    compare_responses as compare_preflop_responses, robust_evaluation as robust_preflop,
};
mod hu_jam;
pub mod preflop;
mod showdown;
pub mod suits;
use arena_core::{hand_rank, Hand};
use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};
use serde::Deserialize;
use serde_json::{json, Value};

pub fn study(kind: &str, input: &Value) -> Result<Value, String> {
    match kind {
        "book" => book::lookup(input),
        "preflop_drill" => book::drill::run(input),
        "preflop_library" => preflop_library::catalog(input),
        "book_ranges" => book::ranges::derive(input),
        "book_meta" => book::metadata(input),
        "hu_jam" => hu_jam::solve(input),
        "preflop" => preflop::solve(input),
        "icm" => icm(Inputs::deserialize(input).map_err(|e| e.to_string())?),
        "equity" => equity(Spot::deserialize(input).map_err(|e| e.to_string())?),
        "showdown" => showdown::solve(input),
        "match" => arena(Match::deserialize(input).map_err(|e| e.to_string())?),
        _ => Err("未知计算类型".into()),
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Inputs {
    stacks: Vec<u64>,
    payouts: Vec<u64>,
}
fn icm(x: Inputs) -> Result<Value, String> {
    let n = x.stacks.len();
    if !(2..=9).contains(&n)
        || x.stacks.contains(&0)
        || x.payouts.is_empty()
        || x.payouts.len() > n
        || x.payouts.windows(2).any(|p| p[0] < p[1])
        || x.stacks
            .iter()
            .chain(&x.payouts)
            .any(|&c| c > 1_000_000_000_000)
    {
        return Err("需要 2–9 位仍有筹码的玩家，奖金按名次递减，数值不超过一万亿".into());
    }
    // dp[mask] is the probability of exactly these players occupying the top k places.
    let mut dp = vec![0.; 1 << n];
    let mut ranks = vec![vec![0.; n]; n];
    dp[0] = 1.;
    for mask in 0usize..dp.len() - 1 {
        let chips = x
            .stacks
            .iter()
            .enumerate()
            .filter(|(i, _)| mask & (1 << i) == 0)
            .map(|(_, c)| *c)
            .sum::<u64>();
        for (i, &stack) in x.stacks.iter().enumerate() {
            if mask & (1 << i) == 0 {
                let p = dp[mask] * stack as f64 / chips as f64;
                ranks[i][mask.count_ones() as usize] += p;
                dp[mask | (1 << i)] += p;
            }
        }
    }
    let ev: Vec<_> = ranks
        .iter()
        .map(|r| {
            r.iter()
                .zip(&x.payouts)
                .map(|(p, a)| p * (*a as f64))
                .sum::<f64>()
        })
        .collect();
    Ok(json!({"ev":ev,"ranks":ranks}))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Spot {
    hero: String,
    board: Vec<String>,
    players: usize,
    samples: usize,
    seed: u64,
}
fn parse(text: &[u8]) -> Result<u8, String> {
    if let [r, s] = text {
        let rank = b"23456789TJQKA".iter().position(|x| x == r);
        let suit = b"cdhs".iter().position(|x| x == s);
        if let (Some(a), Some(b)) = (rank, suit) {
            return Ok((4 * a + b) as u8);
        }
    }
    Err("牌张格式有误，示例 As 或 Td".into())
}
fn equity(s: Spot) -> Result<Value, String> {
    if !(2..=9).contains(&s.players)
        || !matches!(s.board.len(), 0 | 3 | 4 | 5)
        || s.hero.len() != 4
        || !(2..=150000).contains(&s.samples)
    {
        return Err("输入两张底牌、0/3/4/5 张公共牌、2–9 人、2–150000 次抽样".into());
    }
    let mut cards = [0; 7];
    for (i, c) in s.board.iter().enumerate() {
        cards[i] = parse(c.as_bytes())?;
    }
    let hole = [
        parse(&s.hero.as_bytes()[..2])?,
        parse(&s.hero.as_bytes()[2..])?,
    ];
    let mut deck: Vec<u8> = (0..52)
        .filter(|c| !hole.contains(c) && !cards[..s.board.len()].contains(c))
        .collect();
    if deck.len() + s.board.len() != 50 {
        return Err("不能重复使用同一张牌".into());
    }
    let mut rng = StdRng::seed_from_u64(s.seed);
    let (mut sum, mut sq, mut wins, mut ties) = (0., 0., 0, 0);
    let missing = 5 - s.board.len();
    'run: for _ in 0..s.samples {
        let (deal, _) = deck.partial_shuffle(&mut rng, missing + (s.players - 1) * 2);
        cards[s.board.len()..5].copy_from_slice(&deal[..missing]);
        cards[5..].copy_from_slice(&hole);
        let rank = hand_rank(&cards).unwrap();
        let mut count = 1;
        for pair in deal[missing..].chunks_exact(2) {
            cards[5..].copy_from_slice(pair);
            let other = hand_rank(&cards).unwrap();
            if other > rank {
                continue 'run;
            }
            if other == rank {
                count += 1
            }
        }
        wins += i32::from(count == 1);
        ties += i32::from(count > 1);
        let share = 1. / count as f64;
        sum += share;
        sq += share * share;
    }
    let n = s.samples as f64;
    Ok(
        json!({"equity":sum/n,"wins":wins,"ties":ties,"samples":s.samples,"se":((sq-sum*sum/n).max(0.)/(n-1.)/n).sqrt()}),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Match {
    players: usize,
    rounds: usize,
    sb: u64,
    bb: u64,
    buy_in: u64,
    seed: u64,
    kind: String,
    baseline: String,
}
fn arena(x: Match) -> Result<Value, String> {
    let n = x.players;
    if !(2..=9).contains(&n)
        || x.sb == 0
        || x.sb > x.bb
        || x.bb > x.buy_in
        || x.buy_in > 1_000_000_000
        || !(2..=500).contains(&x.rounds)
        || [&x.kind, &x.baseline]
            .iter()
            .any(|s| !matches!(s.as_str(), "steady" | "tight" | "loose" | "book" | "hybrid"))
    {
        return Err("检查人数、2–500 组牌、盲注、买入和 AI 类型".into());
    }
    // Common random numbers within each independent block. Rotate the tested
    // policy over all seats, including each position and each pair of hole cards.
    let mut groups = Vec::new();
    let mut seats = vec![0.; n];
    for k in 0..x.rounds {
        let seed = x.seed.wrapping_add(k as u64);
        let mut change = 0.;
        for hero in 0..n {
            let mut dealer = StdRng::seed_from_u64(seed);
            let mut policy: Vec<_> = (0..n)
                .map(|i| StdRng::seed_from_u64(seed ^ (0xabc123u64 << 32) ^ ((i as u64) << 48)))
                .collect();
            let mut hand = Hand::with_rng(vec![x.buy_in; n], k % n, x.sb, x.bb, &mut dealer)?;
            let mut moves = 0;
            while let Some(i) = hand.actor() {
                let kind = if i == hero { &x.kind } else { &x.baseline };
                let (a, t) =
                    arena_bots::choose_with_rng(&hand.policy_view(i), kind, x.bb, &mut policy[i]);
                hand.act(i, &a, t)?;
                moves += 1;
                if moves > 512 {
                    return Err("Too many actions".into());
                }
            }
            let diff = (hand.stacks()[hero] as f64 - x.buy_in as f64) / x.bb as f64;
            change += diff;
            seats[(hero + n - k % n) % n] += diff;
        }
        groups.push(change * 100. / n as f64);
    }
    let r = x.rounds as f64;
    let avg = groups.iter().sum::<f64>() / r;
    let se = (groups.iter().map(|x| (x - avg).powi(2)).sum::<f64>() / (r - 1.) / r).sqrt();
    for v in &mut seats {
        *v *= 100. / r;
    }
    Ok(
        json!({"hands":x.rounds*n,"bb100":avg,"se":se,"ci95":[avg-1.96*se,avg+1.96*se],"positions":seats}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn icm_conservation() {
        let v = study("icm", &json!({"stacks":[200,100,100],"payouts":[70,30]})).unwrap();
        assert!((v["ev"][0].as_f64().unwrap() - 45.).abs() < 1e-9);
        for i in 0..3 {
            assert!(
                ((0..3)
                    .map(|s| v["ranks"][s][i].as_f64().unwrap())
                    .sum::<f64>()
                    - 1.)
                    .abs()
                    < 1e-9
            );
        }
        assert_eq!(v["ev"][1], v["ev"][2]);
        assert!(study("icm", &json!({"stacks":[0,100],"payouts":[10]})).is_err());
    }
    #[test]
    fn nine_way_split() {
        let mut x = json!({"hero":"2s3d","board":["Ac","Kc","Qc","Jc","Tc"],"seed":123,"samples":500,"players":9});
        let a = study("equity", &x).unwrap();
        assert!((a["equity"].as_f64().unwrap() - 1. / 9.).abs() < 1e-10);
        x["hero"] = json!("Ac2c");
        assert!(study("equity", &x).is_err());
    }
    #[test]
    fn rotations_identical_policy_zero_sum() {
        let v=study("match",&json!({"players":6,"rounds":5,"sb":2,"bb":5,"buy_in":500,"seed":123,"kind":"tight","baseline":"tight"})).unwrap();
        assert!(v["bb100"].as_f64().unwrap().abs() < 1e-9);
    }

    #[test]
    fn match_accepts_hybrid_as_challenger_and_control() {
        let mut job = json!({"players":6,"rounds":6,"sb":3,"bb":7,"buy_in":203,"seed":540,
            "kind":"hybrid","baseline":"book"});
        let small = study("match", &job).unwrap();
        assert_eq!(small["hands"], 36);
        assert!(small["bb100"].as_f64().unwrap().abs() < 1e-9);
        job["players"] = json!(9);
        job["baseline"] = json!("hybrid");
        let big = study("match", &job).unwrap();
        assert_eq!(big["hands"], 54);
        assert!(big["bb100"].as_f64().unwrap().abs() < 1e-9);
        job["kind"] = json!("steady");
        assert_eq!(study("match", &job).unwrap(), study("match", &job).unwrap());
        job["baseline"] = json!("unknown");
        assert!(study("match", &job).is_err());
    }
}
