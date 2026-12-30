//! Heads-up no-rake push/fold. All legal preflop holdings and boards are
//! enumerated offline. Conditional on a hand of a given class each of its
//! suit realisations faces the same distribution against a symmetric policy.
//! A best response therefore does not need a suit abstraction assumption.
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::OnceLock;

mod refine;

const N: usize = 169;
const BOARDS: u64 = 1_712_304;
const DEALS: u64 = 1326 * 1225 * BOARDS;
const COUNTS: &[u8] = include_bytes!("../models/hu169-v1.bin");
const VERSION: &str = "RRHU169A";
type Row = [f64; N];

fn class(a: u8, b: u8) -> usize {
    let hi = 12 - a.max(b) / 4;
    let lo = 12 - a.min(b) / 4;
    let (i, j) = if a % 4 == b % 4 { (hi, lo) } else { (lo, hi) };
    (13 * i + j) as usize
}

pub(crate) fn label(k: usize) -> String {
    let (a, b) = (k / 13, k % 13);
    let rank = |i: usize| b"AKQJT98765432"[i] as char;
    let suffix = if a == b {
        ""
    } else if a < b {
        "s"
    } else {
        "o"
    };
    format!("{}{}{}", rank(a.min(b)), rank(a.max(b)), suffix)
}

fn combos(i: usize) -> u64 {
    match (i / 13).cmp(&(i % 13)) {
        std::cmp::Ordering::Equal => 6,
        std::cmp::Ordering::Less => 4,
        std::cmp::Ordering::Greater => 12,
    }
}

pub(crate) struct Matrix {
    pub(crate) prob: Vec<Row>,
    pub(crate) equity: Vec<Row>,
    pub(crate) tie: Vec<Row>,
}

impl Matrix {
    fn from_counts(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() != 8 + N * N * 16 || &bytes[..8] != VERSION.as_bytes() {
            return Err("翻前对局计数文件格式不正确".into());
        }
        let word = |i: usize, j: usize, k: usize| {
            let offset: usize = 8 + 16 * (i * N + j) + 8 * k;
            u64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap())
        };
        // Derive denominators independently of the file. Remove the two
        // cards of a single representative holding for each hero class.
        let mut hero = [[0; 2]; N];
        for a in 0..52 {
            for b in 0..a {
                hero[class(a, b)] = [a, b];
            }
        }
        let mut prob = vec![[0.; N]; N];
        let mut equity = vec![[0.; N]; N];
        let mut ties = vec![[0.; N]; N];
        for i in 0..N {
            let mut remaining = [0u64; N];
            for a in 0..52 {
                if hero[i].contains(&a) {
                    continue;
                }
                for b in 0..a {
                    if !hero[i].contains(&b) {
                        remaining[class(a, b)] += 1;
                    }
                }
            }
            for (j, &other) in remaining.iter().enumerate() {
                let count = combos(i) * other * BOARDS;
                let win = word(i, j, 0);
                let loss = word(j, i, 0);
                let tie = word(i, j, 1);
                if win > count
                    || loss > count
                    || tie > count
                    || tie != word(j, i, 1)
                    || win + loss + tie != count
                {
                    return Err(format!("对局计数不一致 {} / {}", label(i), label(j)));
                }
                prob[i][j] = count as f64 / DEALS as f64;
                ties[i][j] = tie as f64 / count as f64;
                equity[i][j] = (2 * win + tie) as f64 / (2 * count) as f64;
            }
        }
        Ok(Self {
            prob,
            equity,
            tie: ties,
        })
    }
}

static TABLE: OnceLock<Result<Matrix, String>> = OnceLock::new();

pub(crate) fn matrix() -> Result<&'static Matrix, String> {
    TABLE
        .get_or_init(|| Matrix::from_counts(COUNTS))
        .as_ref()
        .map_err(Clone::clone)
}

/// Independent heads-up showdown reference with exact card removal.
#[cfg(test)]
pub(crate) fn response_equity(prior: Row) -> Result<Row, String> {
    let m = matrix()?;
    let eq: Row = std::array::from_fn(|i| {
        let mut mass = 0.;
        let mut win = 0.;
        for (j, x) in prior.iter().enumerate() {
            let p = m.prob[i][j] * x;
            mass += p;
            win += p * m.equity[i][j];
        }
        win / mass
    });
    Ok(eq)
}

/// Gains in BB of switching one seat at a time to a best response. The
/// two input strategies need not come from this solver. In particular,
/// no strategy or sampled payoff enters the exact best response.
#[cfg(test)]
pub(crate) fn push_fold_gains(shove: Row, call: Row, depth: f64) -> [f64; 2] {
    let m = matrix().unwrap();
    let mut out = [0.; 2];
    for i in 0..N {
        let (mut sb, mut bb) = (0., 0.);
        for j in 0..N {
            let joint = m.prob[i][j];
            let edge = depth * (2. * m.equity[i][j] - 1.);
            // SB risks depth minus half a blind, BB risks depth minus one.
            sb += joint * ((1. - call[j]) * 1.5 + call[j] * (edge + 0.5));
            bb += joint * shove[j] * (edge + 1.);
        }
        out[0] += sb.max(0.) - sb * shove[i];
        out[1] += bb.max(0.) - bb * call[i];
    }
    out
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    sb: u64,
    bb: u64,
    #[serde(default)]
    ante: u64,
    #[serde(default, deserialize_with = "present")]
    buy_in: Option<u64>,
    #[serde(default, deserialize_with = "present")]
    stacks: Option<[u64; 2]>,
    #[serde(default, deserialize_with = "present")]
    hero: Option<String>,
    #[serde(default = "default_iterations")]
    iterations: usize,
    #[serde(default)]
    refine: bool,
}

fn default_iterations() -> usize {
    1500
}

fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

struct Player {
    yes: Row,
    no: Row,
    strategy: Row,
    average: Row,
}

impl Player {
    fn new() -> Self {
        Self {
            yes: [0.; N],
            no: [0.; N],
            strategy: [0.; N],
            average: [0.; N],
        }
    }
    // Given the other player's current strategy, update the two
    // counterfactual regrets and propagate only changed probabilities.
    // The signed payoffs already contain the chance probability.
    fn step(&mut self, t: usize, gain: &Row, effects: &[Row], other: &mut Row) {
        // The first profile is uniform. Subsequent updates use the
        // current strategy of the other player before regret matching.
        if t > 1 {
            self.update(gain);
        }
        for (i, effect) in effects.iter().enumerate() {
            let last = self.strategy[i];
            let total = self.yes[i] + self.no[i];
            let p = if total == 0. {
                0.5
            } else {
                self.yes[i] / total
            };
            self.average[i] += (p - self.average[i]) * (2. / (t + 1) as f64);
            self.strategy[i] = p;
            if p != last {
                let delta = p - last;
                for (v, &s) in other.iter_mut().zip(effect) {
                    *v += delta * s;
                }
            }
        }
    }
    fn update(&mut self, gain: &Row) {
        for (i, &v) in gain.iter().enumerate() {
            let p = self.strategy[i];
            self.yes[i] = (self.yes[i] + (1. - p) * v).max(0.);
            self.no[i] = (self.no[i] - p * v).max(0.);
        }
    }
}

fn strategies(m: &Matrix, small: f64, big: f64, stack: f64, iterations: usize) -> (Row, Row) {
    // Fold is zero at this decision. Each extra chip gained by BB
    // by calling is lost by SB relative to an uncontested shove.
    let sb: Row = std::array::from_fn(|i| (small + big) * combos(i) as f64 / 1326.);
    let mut trans = vec![[0.; N]; N];
    let mut cost = vec![[0.; N]; N];
    for (i, row) in cost.iter_mut().enumerate() {
        for (j, v) in row.iter_mut().enumerate() {
            *v = m.prob[i][j] * (big + stack * (1. - 2. * m.equity[i][j]));
            trans[j][i] = -*v;
        }
    }
    iterate(sb, &cost, &trans, iterations)
}

/// An arbitrary heads-up prefix can bias both ranges. The suit-invariant
/// likelihood multiplies the actual *joint* hand mass, preserving blockers.
/// Payoffs from the pot layers include prior bets and unmatched chips.
/// Returns [shove, call] in the actor's order, independent of the button.
pub(super) fn weighted(
    first: &Row,
    second: &Row,
    // (jam vs fold minus decline, call gain for responder, effect on jammer).
    payoffs: impl Fn(f64) -> (f64, f64, f64),
    iterations: usize,
) -> Result<[Row; 2], String> {
    let m = matrix()?;
    let mut base = [0.; N];
    let mut cost = vec![[0.; N]; N];
    let mut trans = vec![[0.; N]; N];
    for (i, row) in cost.iter_mut().enumerate() {
        for (j, v) in row.iter_mut().enumerate() {
            let mass = first[i] * second[j] * m.prob[i][j];
            let (decline, respond, effect) = payoffs(m.equity[i][j]);
            base[i] += mass * decline;
            *v = mass * respond;
            trans[j][i] = mass * effect;
        }
    }
    let (shove, call) = iterate(base, &cost, &trans, iterations);
    Ok([shove, call])
}

fn iterate(mut sb: Row, cost: &[Row], trans: &[Row], iterations: usize) -> (Row, Row) {
    let mut a = Player::new();
    let mut b = Player::new();
    let mut bb = [0.; N];
    for t in 1..=iterations {
        a.step(t, &sb, cost, &mut bb);
        b.step(t, &bb, trans, &mut sb);
    }
    (a.average, b.average)
}

fn conditional(value: f64, p: f64) -> Option<f64> {
    if p > 0. {
        Some((value / p).clamp(0., 1.))
    } else {
        None
    }
}

pub(super) fn solve(input: &Value) -> Result<Value, String> {
    let q = Request::deserialize(input).map_err(|e| e.to_string())?;
    let stacks = match (q.buy_in, q.stacks) {
        (Some(x), None) => [x, x],
        (None, Some(s)) => s,
        _ => return Err("须填写统一买入或两席起始筹码，二选一".into()),
    };
    if q.sb == 0
        || q.sb > q.bb
        || !(1..=10000).contains(&q.iterations)
        || stacks
            .iter()
            .any(|&s| s > 1_000_000_000 || s <= q.ante.saturating_add(q.bb))
    {
        return Err(
            "请核对盲注、前注、买入或迭代次数。每席买入须高于前注加大盲，迭代范围为 1–10000".into(),
        );
    }
    let hero = if let Some(hand) = q.hero {
        if hand.len() != 4 {
            return Err("请输入两张底牌".into());
        }
        let (a, b) = hand.as_bytes().split_at(2);
        let (a, b) = (super::parse(a)?, super::parse(b)?);
        if a == b {
            return Err("底牌重复".into());
        }
        Some(label(class(a, b)))
    } else {
        None
    };
    let m = matrix()?;
    let stack = stacks[0].min(stacks[1]);
    let small = (q.sb + q.ante) as f64;
    let big = (q.bb + q.ante) as f64;
    let depth = stack as f64;
    let baseline = strategies(m, small, big, depth, q.iterations);
    let candidate = if q.refine {
        refine::profile(m, small, big, depth, q.bb as f64, &baseline)
    } else {
        None
    };
    let (x, y) = candidate.unwrap_or(baseline);
    // Recompute values and best responses from scratch. No incremental
    // training accumulators enter the displayed EVs or exploitability.
    let mut shove = Vec::with_capacity(N);
    let mut call = Vec::with_capacity(N);
    let (mut p_jam, mut p_both, mut sb_net, mut gap) = (0., 0., -small, 0.);
    for i in 0..N {
        let weight = combos(i) as f64 / 1326.;
        let (mut defend, mut win, mut faced, mut share) = (0., 0., 0., 0.);
        for j in 0..N {
            let joint = m.prob[i][j];
            defend += joint * y[j];
            win += joint * y[j] * m.equity[i][j];
            faced += joint * x[j];
            share += joint * x[j] * m.equity[i][j];
        }
        let gain = (weight - defend) * (small + big) + 2. * depth * win - (depth - small) * defend;
        let response = 2. * depth * share - (depth - big) * faced;
        p_jam += weight * x[i];
        p_both += defend * x[i];
        sb_net += x[i] * gain;
        gap += gain.max(0.) - x[i] * gain + response.max(0.) - y[i] * response;
        let name = label(i);
        shove.push(json!({"class":name,"combos":combos(i),"frequency":x[i],
            "opponent_frequency":(defend/weight).clamp(0.,1.),
            "showdown_equity":conditional(win,defend),"ev":gain/weight}));
        call.push(json!({"class":name,"combos":combos(i),"frequency":y[i],
            "opponent_frequency":(faced/weight).clamp(0.,1.),
            "showdown_equity":conditional(share,faced),
            "ev":if faced>0.{Some(response/faced)}else{None}}));
    }
    let ev = sb_net / q.bb as f64;
    let nash = gap.max(0.) / q.bb as f64;
    let mut output = json!({
        "method":"hu_jam_cfr_plus","counts_version":VERSION,
        "sb":q.sb,"bb":q.bb,"ante":q.ante,"stacks":stacks,
        "effective_stack":stack,"iterations":q.iterations,
        "exploitability_bb":nash*0.5,"nash_conv_bb":nash,
        "ev_bb":[ev,-ev],"shove_frequency":p_jam.clamp(0.,1.),
        "call_frequency":conditional(p_both,p_jam),"shove":shove,"call":call
    });
    if let Some(name) = hero {
        output["class"] = json!(name);
    }
    if q.refine {
        output["refined"] = json!(candidate.is_some());
    }
    Ok(output)
}

#[cfg(test)]
mod tests;
