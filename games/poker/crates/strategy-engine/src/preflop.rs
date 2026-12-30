//! Equal stacks, ante paid by each seat, one simultaneous chance sample per
//! training step. The public history abstraction retains the all-in count.
use arena_core::hand_rank;
use rand::{rngs::StdRng, seq::SliceRandom, Rng, SeedableRng};
use serde::Deserialize;
use serde_json::{json, Value};
use std::cmp::Ordering;

const N: usize = 9;
const CLASSES: usize = 169;
type Rank = [u8; 6];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    players: usize,
    sb: u64,
    bb: u64,
    #[serde(default)]
    ante: u64,
    buy_in: u64,
    samples: usize,
    seed: u64,
    hero: String,
    position: usize,
    shoves: usize,
    #[serde(default)]
    table: bool,
}

fn class(a: u8, b: u8) -> usize {
    let (hi, lo) = ((a.max(b) / 4) as usize, (a.min(b) / 4) as usize);
    if a % 4 == b % 4 {
        hi * 13 + lo
    } else {
        lo * 13 + hi
    }
}

fn label(id: usize) -> String {
    let rank = |r: usize| b"23456789TJQKA"[r] as char;
    let (a, b) = (id / 13, id % 13);
    let suffix = match a.cmp(&b) {
        Ordering::Equal => "",
        Ordering::Greater => "s",
        Ordering::Less => "o",
    };
    format!("{}{}{}", rank(a.max(b)), rank(a.min(b)), suffix)
}

impl Request {
    fn validate(&self) -> Result<usize, String> {
        if !(2..=N).contains(&self.players)
            || self.position >= self.players
            || self.shoves > self.position
            || self.hero.len() != 4
        {
            return Err("人数应为 2–9 人，请核对行动位置、此前全压的人数和两张底牌".into());
        }
        if self.position + 1 == self.players && self.shoves == 0 {
            return Err("前面无人全压，大盲直接赢得底池，无需行动".into());
        }
        if self.sb == 0
            || self.sb > self.bb
            || self.buy_in > 1_000_000_000
            || self.bb.saturating_add(self.ante) >= self.buy_in
        {
            return Err("小盲须大于零且不超过大盲。买入须大于大盲与前注之和，且不超过十亿".into());
        }
        if !(1000..=200_000).contains(&self.samples) {
            return Err("训练样本数范围为 1000–200000".into());
        }
        let (a, b) = self.hero.as_bytes().split_at(2);
        let (a, b) = (super::parse(a)?, super::parse(b)?);
        if a == b {
            return Err("底牌重复".into());
        }
        Ok(class(a, b))
    }
}

struct Game {
    n: usize,
    forced: [f64; N],
    extra: [f64; N],
    pot: f64,
}

impl Game {
    fn new(r: &Request) -> Self {
        // In action order the final two seats are SB and BB, including HU.
        let n = r.players;
        let mut forced = [0.0; N];
        forced[..n].fill(r.ante as f64);
        forced[n - 2] += r.sb as f64;
        forced[n - 1] += r.bb as f64;
        Self {
            n,
            extra: forced.map(|x| r.buy_in as f64 - x),
            pot: forced.iter().sum(),
            forced,
        }
    }
}

#[derive(Default)]
struct Deal {
    classes: [usize; N],
    ranks: [Rank; N],
}

impl Deal {
    fn draw(n: usize, rng: &mut StdRng) -> Self {
        let mut deck: [u8; 52] = std::array::from_fn(|i| i as u8);
        let (cards, _) = deck.partial_shuffle(rng, 5 + n * 2);
        let mut seven = [0; 7];
        seven[..5].copy_from_slice(&cards[..5]);
        let mut deal = Deal::default();
        for (p, pair) in cards[5..].chunks_exact(2).enumerate() {
            deal.classes[p] = class(pair[0], pair[1]);
            seven[5..].copy_from_slice(pair);
            deal.ranks[p] = hand_rank(&seven).expect("seven distinct cards");
        }
        deal
    }
}

#[derive(Default, Clone, Copy)]
struct Cell {
    shove: f64,
    fold: f64,
    freq_sum: f64,
    samples: usize,
    visits: usize,
    reach: f64,
}

impl Cell {
    fn probability(self) -> f64 {
        let sum = self.shove + self.fold;
        // Exploration keeps all paths live, including rare multiway calls.
        if sum > 0.0 {
            0.01 + 0.98 * self.shove / sum
        } else {
            0.5
        }
    }
    fn average(self) -> f64 {
        if self.samples == 0 {
            0.5
        } else {
            self.freq_sum / self.samples as f64
        }
    }
    fn export(self, p: usize, m: usize, h: usize) -> Value {
        json!({"position":p, "shoves":m, "class":label(h), "visits":self.visits,
            "class_samples":self.samples, "reach_samples":self.reach,
            "shove_freq":(self.samples > 0).then(||self.average())})
    }
}

type Table = Vec<[Cell; N]>;

#[derive(Default, Clone, Copy)]
struct Update {
    prob: f64,
    reach: f64,
    delta: f64,
}

struct Walk<'a> {
    game: &'a Game,
    deal: &'a Deal,
    rows: [[Update; N]; N],
    // Prior all-in count for each shover on the current recursion path.
    counts: [usize; N],
}

impl Walk<'_> {
    fn visit(&mut self, p: usize, m: usize, pot: f64, best: Rank, winners: u16, reach: f64) {
        if p == self.game.n {
            let gross = reach * pot / winners.count_ones() as f64;
            let mut bits = winners;
            while bits != 0 {
                let i = bits.trailing_zeros() as usize;
                bits &= bits - 1;
                // Remove the winner's own action probability to obtain the
                // payoff had they forced a shove at this information set.
                let row = &mut self.rows[i][self.counts[i]];
                row.delta += gross / row.prob;
            }
            return;
        }
        if p + 1 == self.game.n && m == 0 {
            // A walk has no shover, and no decision for the BB.
            return;
        }
        let row = &mut self.rows[p][m];
        let prob = row.prob;
        row.reach += reach;
        // Fold forfeits the forced chips. Only the remaining stack is at risk.
        row.delta -= reach * self.game.extra[p];
        self.visit(p + 1, m, pot, best, winners, reach * (1.0 - prob));
        let rank = self.deal.ranks[p];
        let mask = match rank.cmp(&best) {
            Ordering::Greater => 1 << p,
            Ordering::Equal => winners | (1 << p),
            Ordering::Less => winners,
        };
        self.counts[p] = m;
        self.visit(
            p + 1,
            m + 1,
            pot + self.game.extra[p],
            best.max(rank),
            mask,
            reach * prob,
        );
    }
}

fn train(game: &Game, samples: usize, rng: &mut StdRng) -> Table {
    let mut table = vec![[Cell::default(); N]; game.n * CLASSES];
    for _ in 0..samples {
        let deal = Deal::draw(game.n, rng);
        let mut walk = Walk {
            game,
            deal: &deal,
            rows: Default::default(),
            counts: [0; N],
        };
        let mut shoves = 0;
        for p in 0..game.n {
            let bucket = &mut table[p * CLASSES + deal.classes[p]];
            for (m, row) in bucket[..=p].iter().enumerate() {
                walk.rows[p][m].prob = row.probability();
            }
            // An independent action path measures how often the bucket would
            // be visited. Regret updates below integrate every action path.
            if p + 1 != game.n || shoves != 0 {
                bucket[shoves].visits += 1;
                shoves += usize::from(rng.gen::<f64>() < walk.rows[p][shoves].prob);
            }
        }
        walk.visit(0, 0, game.pot, [0; 6], 0, 1.0);
        for p in 0..game.n {
            let bucket = &mut table[p * CLASSES + deal.classes[p]];
            for (m, cell) in bucket[..=p].iter_mut().enumerate() {
                let u = walk.rows[p][m];
                if u.reach == 0.0 {
                    continue;
                }
                cell.reach += u.reach;
                cell.samples += 1;
                cell.freq_sum += u.prob;
                cell.shove = (cell.shove + (1.0 - u.prob) * u.delta).max(0.0);
                cell.fold = (cell.fold - u.prob * u.delta).max(0.0);
            }
        }
    }
    table
}

// Independent sample path accounting for evaluation. Uncalled chips come
// back to the sole winner together with the opponents' forced contributions.
fn settle(game: &Game, deal: &Deal, mut action: impl FnMut(usize, usize) -> bool) -> [f64; N] {
    let mut net = game.forced.map(|x| -x);
    let mut pot = game.pot;
    let mut best = [0; 6];
    let mut winners = 0u16;
    let mut m = 0;
    for (p, balance) in net.iter_mut().enumerate().take(game.n) {
        if m == 0 && p + 1 == game.n {
            *balance += pot;
            return net;
        }
        if action(p, m) {
            m += 1;
            *balance -= game.extra[p];
            pot += game.extra[p];
            if deal.ranks[p] > best {
                winners = 0;
                best = deal.ranks[p];
            }
            if deal.ranks[p] == best {
                winners |= 1 << p;
            }
        }
    }
    for (p, balance) in net.iter_mut().enumerate().take(game.n) {
        if winners & (1 << p) != 0 {
            *balance += pot / winners.count_ones() as f64;
        }
    }
    net
}

fn evaluate(game: &Game, table: &Table, r: &Request, rng: &mut StdRng) -> Value {
    let deals = (r.samples / 5).min(20_000);
    let mut positions = vec![0.0; game.n];
    let (mut sum, mut sq) = (0.0, 0.0);
    for _ in 0..deals {
        let d = Deal::draw(game.n, rng);
        let coins: [f64; N] = rng.gen();
        let play = |p: usize, m: usize| coins[p] < table[p * CLASSES + d.classes[p]][m].average();
        let net = settle(game, &d, play);
        let mut delta = 0.0;
        for hero in 0..game.n {
            positions[hero] += net[hero];
            delta += settle(game, &d, |p, m| {
                if p == hero {
                    play(p, m)
                } else {
                    coins[p] < 0.5
                }
            })[hero];
        }
        let change = delta * 100.0 / (r.bb as f64 * game.n as f64);
        sum += change;
        sq += change * change;
    }
    let count = deals as f64;
    for x in &mut positions {
        *x *= 100.0 / (r.bb as f64 * count);
    }
    let se = ((sq - sum * sum / count).max(0.0) / (count - 1.0) / count).sqrt();
    json!({"deals":deals,"self_play_bb100":positions,"baseline_shove_freq":0.5,
        "vs_baseline_bb100":sum/count,"se_bb100":se})
}

/// Train a fresh, deterministic shove/fold abstraction and look up one spot.
pub fn solve(input: &Value) -> Result<Value, String> {
    let r = Request::deserialize(input).map_err(|e| e.to_string())?;
    let id = r.validate()?;
    let game = Game::new(&r);
    let mut rng = StdRng::seed_from_u64(r.seed);
    let table = train(&game, r.samples, &mut rng);
    let mut out = table[r.position * CLASSES + id][r.shoves].export(r.position, r.shoves, id);
    out["evaluation"] = evaluate(&game, &table, &r, &mut rng);
    out["players"] = json!(r.players);
    out["samples"] = json!(r.samples);
    out["seed"] = json!(r.seed);
    if r.table {
        let mut rows = Vec::new();
        for p in 0..game.n {
            for m in usize::from(p + 1 == game.n)..=p {
                for h in 0..CLASSES {
                    rows.push(table[p * CLASSES + h][m].export(p, m, h));
                }
            }
        }
        out["table"] = Value::Array(rows);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn example() -> Value {
        json!({"players":3,"sb":1,"bb":2,"ante":1,"buy_in":20,"samples":1000,
            "seed":42,"hero":"AsKd","position":0,"shoves":0})
    }

    #[test]
    fn split_pot_walk_and_uncalled_shove() {
        let mut cfg = Request::deserialize(&example()).unwrap();
        let game = Game::new(&cfg);
        let d = Deal::default();
        assert_eq!(&settle(&game, &d, |_, _| false)[..3], &[-1., -2., 3.]);
        assert_eq!(&settle(&game, &d, |p, _| p == 1)[..3], &[-1., 4., -3.]);
        assert_eq!(&settle(&game, &d, |p, _| p != 2)[..3], &[1.5, 1.5, -3.]);
        cfg.players = 2;
        let game = Game::new(&cfg);
        assert_eq!(&settle(&game, &d, |_, _| false)[..2], &[-2., 2.]);
        assert_eq!(&settle(&game, &d, |_, _| true)[..2], &[0., 0.]);
    }

    #[test]
    fn counterfactual_updates_match_explicit_deviations() {
        let game = Game::new(&Request::deserialize(&example()).unwrap());
        let mut deal = Deal::default();
        deal.ranks[1][0] = 5;
        let mut walk = Walk {
            game: &game,
            deal: &deal,
            rows: Default::default(),
            counts: [0; N],
        };
        for row in walk.rows.iter_mut().flatten() {
            row.prob = 0.5;
        }
        walk.visit(0, 0, game.pot, [0; 6], 0, 1.);
        for p in 0..3 {
            for m in 0..=p {
                let mut gain = 0.;
                for bits in 0u32..8 {
                    let payoff = |shove| {
                        settle(&game, &deal, |i, n| {
                            if i == p && n == m {
                                shove
                            } else {
                                bits & (1 << i) != 0
                            }
                        })[p]
                    };
                    gain += (payoff(true) - payoff(false)) / 8.;
                }
                assert_eq!(gain, walk.rows[p][m].delta);
            }
        }
    }

    #[test]
    fn deterministic_export_and_lookup() {
        let mut cfg = example();
        cfg["table"] = json!(true);
        let result = solve(&cfg).unwrap();
        assert_eq!(result["class"], "AKo");
        assert_eq!(label(class(51, 47)), "AKs");
        assert_eq!(label(class(50, 51)), "AA");
        let rows = result["table"].as_array().unwrap();
        assert_eq!(rows.len(), 5 * 169);
        assert_eq!(
            rows[..169]
                .iter()
                .map(|r| r["visits"].as_u64().unwrap())
                .sum::<u64>(),
            1000
        );
        assert_eq!(result["visits"], result["class_samples"]);
        let bb100 = result["evaluation"]["self_play_bb100"].as_array().unwrap();
        assert!(bb100.iter().map(|x| x.as_f64().unwrap()).sum::<f64>().abs() < 1e-7);
        cfg["table"] = json!(false);
        cfg["hero"] = json!("KcAh");
        let check = solve(&cfg).unwrap();
        assert_eq!(check["shove_freq"], result["shove_freq"]);
        assert_eq!(check["evaluation"], result["evaluation"]);
    }

    #[test]
    fn learns_value_of_premium_hands_in_six_max() {
        let mut cfg = example();
        cfg["players"] = json!(6);
        cfg["ante"] = json!(0);
        cfg["samples"] = json!(100000);
        let req = Request::deserialize(&cfg).unwrap();
        let table = train(
            &Game::new(&req),
            req.samples,
            &mut StdRng::seed_from_u64(req.seed),
        );
        let aces = table[class(51, 50)][0];
        let seven_two = table[class(20, 1)][0];
        assert!(aces.average() > 0.85);
        assert!(seven_two.average() < 0.15);
    }

    #[test]
    fn validate_inputs_and_nine_players() {
        for (k, v) in [
            ("players", 10),
            ("position", 2),
            ("samples", 200001),
            ("buy_in", 3),
            ("shoves", 1),
        ] {
            let mut cfg = example();
            cfg[k] = json!(v);
            assert!(solve(&cfg).is_err());
        }
        let mut cfg = example();
        cfg["hero"] = json!("AsAs");
        assert!(solve(&cfg).is_err());
        cfg["players"] = json!(9);
        cfg["hero"] = json!("AhAd");
        cfg["position"] = json!(8);
        cfg["shoves"] = json!(8);
        let v = solve(&cfg).unwrap();
        assert!(v["reach_samples"].as_f64().unwrap() > 0.);
        assert!((0.0..=1.0).contains(&v["shove_freq"].as_f64().unwrap()));
    }
}
