//! All root sizes are trained together. Only public actions, positions and
//! the acting player's own two cards enter a decision. The remaining
//! preflop tree is sampled with external-sampling counterfactual updates.
//! The postflop policy is fixed and is identical in training and evaluation.
use super::{deal::Ranges, CLASSES, MAX};
use arena_bots::{book::class, PostflopRollout};
use arena_core::{Decision, Hand};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::RwLock;
use std::time::Instant;

mod aliases;
mod cache;
mod defense;
mod evaluate;
pub use evaluate::robust::{compare_responses, robust_evaluation};
mod history;
pub mod library;
mod shove;
#[cfg(test)]
mod tests;
mod training;

// Fixed logical jobs keep reduction and sampling order independent of
// scheduling. 64 batches of 1024 deals, including on narrow machines.
const LANES: usize = 8;
const STEPS: usize = 65_536 / LANES;
const BATCH: usize = 1024 / LANES;
const ALL_SEATS: u16 = (1 << MAX) - 1;
const LIMIT: usize = 32;
type Mass = [f64; 4];
type Chips = [f64; MAX];

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum Play {
    Fold,
    Check,
    Call,
    Raise(u64),
    Jam,
}

impl Play {
    fn parse(v: &Value) -> Result<Self, String> {
        match (v["action"].as_str(), v["to"].as_u64()) {
            (Some("fold"), Some(0)) => Ok(Self::Fold),
            (Some("check"), Some(0)) => Ok(Self::Check),
            (Some("call"), Some(0)) => Ok(Self::Call),
            (Some("all_in"), Some(0)) => Ok(Self::Jam),
            (Some("raise_to"), Some(to)) if to != 0 => Ok(Self::Raise(to)),
            _ => Err("翻前自我对弈的候选格式不正确".into()),
        }
    }
    fn apply(self, h: &mut Hand, i: usize) -> Result<(), String> {
        match self {
            Self::Fold => h.act(i, "fold", 0),
            Self::Call => h.act(i, "call", 0),
            Self::Check => h.act(i, "check", 0),
            Self::Jam => h.act(i, "all_in", 0),
            Self::Raise(to) => h.act(i, "raise_to", to),
        }
    }
}

/// Keep the policy that generated a response tree with the fitted values.
/// Holdouts must replay exactly the same move indices and closing decisions.
#[derive(Clone, Copy, PartialEq)]
struct Rules {
    respond: u16,
    chart: bool,
    close: bool,
    aligned: bool,
    root_reach: bool,
    priced: bool,
    merge_cover: bool,
    fair: bool,
    separate: bool,
    informed: u16,
    exploration: f64,
    integrate_jam: bool,
}

impl Rules {
    const CURRENT: Self = Self::V27;
    // Opt in through the two-model comparison only. Do not change the
    // default policy or the protocol used by the persistent library.
    const INTEGRATED: Self = Self {
        integrate_jam: true,
        ..Self::V27
    };
    // Negative transfer on a second multiway panel. Keep the proposal
    // available to the paired test only, never select it at runtime.
    #[cfg(test)]
    const EXPLORE: Self = Self {
        exploration: 0.5,
        ..Self::V27
    };
    const V27: Self = Self {
        informed: ALL_SEATS,
        ..Self::V25
    };
    const V25: Self = Self {
        separate: true,
        priced: true,
        merge_cover: true,
        fair: true,
        ..Self::V24
    };
    const V24: Self = Self {
        integrate_jam: false,
        exploration: 0.,
        informed: 0,
        separate: false,
        priced: false,
        merge_cover: false,
        fair: false,
        respond: ALL_SEATS,
        chart: true,
        close: true,
        aligned: true,
        root_reach: true,
    };
    #[cfg(test)]
    const V22: Self = Self {
        integrate_jam: false,
        exploration: 0.,
        informed: 0,
        separate: false,
        priced: false,
        merge_cover: false,
        fair: false,
        respond: ALL_SEATS,
        chart: true,
        close: false,
        aligned: false,
        root_reach: false,
    };

    fn rollout(self, seed: u64) -> PostflopRollout {
        PostflopRollout::responsive(seed, self.respond)
            .with_closing(if self.close { ALL_SEATS } else { 0 })
            .with_layer_fairness(if self.fair { ALL_SEATS } else { 0 })
    }

    fn responses(self, h: &Hand, line: Line, d: Decision<'_>) -> ([Play; 4], usize, bool) {
        let (mut moves, n) = line.menu(d);
        if self.merge_cover && n >= 3 {
            if let Play::Raise(to) = moves[n - 2] {
                if h.cover_to().is_some_and(|cover| to >= cover) {
                    debug_assert_eq!(moves[n - 1], Play::Jam);
                    moves[n - 2] = Play::Jam;
                    return (moves, n - 1, true);
                }
            }
        }
        (moves, n, false)
    }

    fn root(self, index: usize, play: Play) -> Line {
        let mut line = Line::root(index);
        if self.aligned {
            // Share three regular raises across the candidate and its
            // continuation. A limp leaves the open, 3-bet and 4-bet.
            line.remaining = 3 - u8::from(matches!(play, Play::Raise(_)));
            line.short_size = true;
        }
        line
    }
}

#[derive(Clone, Copy)]
struct Line {
    path: u128,
    remaining: u8,
    short_size: bool,
    round: usize,
}

impl Line {
    // Six-bit root. Prefix codes for option indices 1,0,2,3 are
    // 0,10,110,111. At most 8 initial responses, 3*8 after ordinary
    // raises, and 8+7+...+1 after jams. Each call uses one bit, each
    // fold or check one extra (<=9 folds plus the big blind option),
    // each raise at most two extra (<=3 ordinary and 9 jams).
    // Even the loose bound 6+68+10+24 fits u128.
    fn root(index: usize) -> Self {
        Self {
            path: (32 + index) as u128,
            remaining: 2,
            short_size: false,
            round: 0,
        }
    }
    fn push(self, index: usize, play: Play) -> Self {
        let (bits, suffix) = [(2, 2), (1, 0), (3, 6), (3, 7)][index];
        debug_assert!(self.path <= u128::MAX >> bits);
        Self {
            path: self.path << bits | suffix,
            round: self.round + usize::from(matches!(play, Play::Jam | Play::Raise(_))),
            remaining: self.remaining - u8::from(matches!(play, Play::Raise(_))),
            short_size: self.short_size,
        }
    }
    fn menu(self, d: Decision<'_>) -> ([Play; 4], usize) {
        let mut items = [Play::Jam; 4];
        let mut n = if d.call > 0 {
            items[0] = Play::Fold;
            items[1] = Play::Call;
            2
        } else {
            items[0] = Play::Check;
            1
        };
        if d.all_in && d.stack > d.call {
            if let Some((low, cap)) = d.full_raise {
                if self.remaining != 0 {
                    let price = d.bet + d.call;
                    let mut to = low.max(price + (d.pot + d.call) * 3 / 4);
                    if self.short_size && to >= cap {
                        to = low.max(price + (d.pot + d.call) / 2);
                        if to >= cap {
                            to = low;
                        }
                    }
                    if to < cap {
                        items[n] = Play::Raise(to);
                        n += 1;
                    }
                }
            }
            items[n] = Play::Jam;
            n += 1;
        }
        (items, n)
    }
}

fn normalize(xs: &mut [f64]) {
    for x in xs.iter_mut() {
        *x = x.max(0.);
    }
    let total: f64 = xs.iter().sum();
    if total > 0. {
        for x in xs {
            *x /= total;
        }
    } else {
        xs.fill(1. / xs.len() as f64);
    }
}

// With a fixed price a seat acts only once. Each additional price
// change needs an all-in or one of the three non-all-in reraises. One
// independent variate per seat and round couples alternative sizes even
// if an earlier seat has folded. No value is reused on a realized path.
struct Coins([[f64; MAX]; MAX + 4]);

impl Coins {
    fn new(seed: u64) -> Self {
        let mut rng = StdRng::seed_from_u64(seed);
        Self(std::array::from_fn(|_| std::array::from_fn(|_| rng.gen())))
    }
    fn choose(&self, p: &[f64], i: usize, line: Line) -> usize {
        draw(p, self.0[line.round][i])
    }
}
fn draw(probs: &[f64], mut x: f64) -> usize {
    for (i, &p) in probs.iter().enumerate() {
        x -= p;
        if x < 0. {
            return i;
        }
    }
    probs.len() - 1
}

// Each opening class has its own regret and strategy vectors. Root history
// probabilities are sampling weights, never inputs to the seat's policy.
struct Root {
    prior: Vec<f64>,
    regret: Vec<f64>,
    average: Vec<f64>,
    visits: usize,
    variation: f64,
}
impl Root {
    fn new(n: usize) -> Self {
        Self {
            prior: Vec::new(),
            regret: vec![0.; n],
            average: vec![0.; n],
            visits: 0,
            variation: 0.,
        }
    }
    // Exponential weights at the root, with a separate temperature for
    // each class. The prior is the reference measure, not an EV bonus.
    // Accumulated conditional payoff variance scales with
    // chips squared, so changing units never affects this choice.
    fn strategy(&self) -> Vec<f64> {
        let t = (self.variation / (self.regret.len() as f64).ln()).sqrt();
        let max = self
            .regret
            .iter()
            .copied()
            .fold(f64::NEG_INFINITY, f64::max);
        let mut p = self
            .regret
            .iter()
            .map(|v| {
                if *v == max {
                    1.
                } else if t > 0. {
                    ((v - max) / t).exp()
                } else {
                    0.
                }
            })
            .collect::<Vec<_>>();
        for (w, q) in p.iter_mut().zip(&self.prior) {
            *w *= q;
        }
        normalize(&mut p);
        p
    }
    fn accumulate(&mut self, p: &[f64], pay: &[f64], w: f64) {
        let value = pay.iter().zip(p).map(|(v, q)| v * q).sum::<f64>();
        self.visits += 1;
        self.variation += w
            * w
            * pay
                .iter()
                .zip(p)
                .map(|(v, q)| q * (v - value).powi(2))
                .sum::<f64>();
        for (r, &v) in self.regret.iter_mut().zip(pay) {
            *r += w * (v - value);
        }
    }
}

#[derive(Default)]
struct Cell {
    regret: Mass,
    spread: f64,
    separate: bool,
    scale: [f64; 3],
    sum: Mass,
    // For the exact public path, store the length of the previous
    // decision prefix by this same seat. 0 denotes no parent, 1 the
    // opening decision. Response prefixes have at least six bits.
    parent_bits: u8,
    n: u8,
    prior: Mass,
    last: f64,
    used: f64,
}
impl Cell {
    fn blank(&self) -> Self {
        Self {
            n: self.n,
            separate: self.separate,
            parent_bits: self.parent_bits,
            prior: self.prior,
            ..Default::default()
        }
    }
}

struct Policy {
    shove: Option<Box<shove::Shove>>,
    root: Vec<Root>,
    cells: HashMap<(u128, u8), Cell>,
}

impl Policy {
    fn new(n: usize) -> Self {
        Self {
            shove: None,
            root: (0..CLASSES).map(|_| Root::new(n)).collect(),
            cells: HashMap::new(),
        }
    }

    // Integrate the old profile up to this batch. A visit under sampled
    // opponents must NOT multiply the time average by the opponents'
    // changing reach. Collect at changes only, propagating the previous
    // own decision's cumulative selected mass even across unvisited batches.
    fn collect(&mut self, key: (u128, u8), stamp: f64) -> &mut Cell {
        let c = &self.cells[&key];
        if c.last == stamp {
            return self.cells.get_mut(&key).expect("registered response");
        }
        let reach = if c.parent_bits == 0 {
            stamp
        } else if c.parent_bits == 1 {
            let index = (key.0 >> (128 - key.0.leading_zeros() - 6)) as usize - 32;
            self.root[key.1 as usize].average[index]
        } else {
            let shift = 128 - key.0.leading_zeros() - u32::from(c.parent_bits);
            let parent = (key.0 >> shift, key.1);
            let action = if (key.0 >> (shift - 1)) & 1 == 0 {
                1
            } else if (key.0 >> (shift - 2)) & 1 == 0 {
                0
            } else {
                2 + ((key.0 >> (shift - 3)) & 1) as usize
            };
            self.collect(parent, stamp).sum[action]
        };
        let cell = self.cells.get_mut(&key).expect("registered response");
        let p = cell.strategy();
        for (mass, x) in cell.sum.iter_mut().zip(p) {
            *mass += (reach - cell.used) * x;
        }
        cell.used = reach;
        cell.last = stamp;
        cell
    }
    fn merge(&mut self, delta: Policy, stamp: f64) {
        for (root, d) in self.root.iter_mut().zip(delta.root) {
            root.visits += d.visits;
            root.variation += d.variation;
            for (r, v) in root.regret.iter_mut().zip(d.regret) {
                *r += v;
            }
        }
        // Every response of an updating seat and all its parent
        // decisions occur within the same traversal. Register them all
        // before integrating to avoid any dependence on hash map order.
        for (&key, d) in &delta.cells {
            self.cells.entry(key).or_insert_with(|| d.blank());
        }
        for (key, d) in delta.cells {
            let cell = self.collect(key, stamp);
            cell.spread += d.spread;
            for (s, delta) in cell.scale.iter_mut().zip(d.scale) {
                *s += delta;
            }
            for j in 0..4 {
                cell.regret[j] += d.regret[j];
            }
        }
    }
}
impl Cell {
    fn strategy(&self) -> Mass {
        if self.separate {
            return self.nested();
        }
        if self.spread == 0. {
            return self.prior;
        }
        let n = self.n as usize;
        let t = self.spread.sqrt() / 2.;
        let max = self.regret[..n]
            .iter()
            .copied()
            .fold(f64::NEG_INFINITY, f64::max);
        let mut p = self.prior;
        for (x, r) in p[..n].iter_mut().zip(self.regret) {
            *x = (*x + 0.01) * ((r - max) / t).exp();
        }
        normalize(&mut p[..n]);
        p
    }
}

// Only the normalized responses are needed for all future holdouts.
// Discard regrets, time integrals and reach bookkeeping before caching.
struct Fitted {
    rules: Rules,
    original: Option<Vec<Vec<f64>>>,
    adjustment_per_class: usize,
    root: Vec<Root>,
    cells: HashMap<(u128, u8), Mass>,
}

struct Game<'a> {
    hand: &'a Hand,
    actor: usize,
    seats: usize,
    ranges: Ranges,
    options: Vec<Play>,
    book: &'static arena_bots::book::Book<'static>,
    prefix_raises: usize,
    history: history::PublicPaths,
}
impl Game<'_> {
    fn new<'a>(hand: &'a Hand, actor: usize, choices: &[Value]) -> Result<Game<'a>, String> {
        let d = hand.decision(actor).ok_or("缺少翻前行动者")?;
        if !d.board.is_empty() || !(2..=LIMIT).contains(&choices.len()) {
            return Err("翻前自我对弈需要 2–32 个不重复的翻前行动".into());
        }
        let seats = hand.stacks().len();
        let observations = hand.observations().ok_or("翻前行动不完整")?;
        let ranges = Ranges::new(seats, &observations)?;
        let mut options: Vec<_> = choices.iter().map(Play::parse).collect::<Result<_, _>>()?;
        // Keep the same game and RNG paths for any permutation of a menu.
        options.sort_unstable();
        for (i, a) in options.iter().enumerate() {
            if options[..i].contains(a) {
                return Err("重复候选行动".into());
            }
        }
        let book = arena_bots::book::embedded()?;
        let prefix_raises = observations
            .iter()
            .filter(|o| o.action == "raise_to")
            .count();
        Ok(Game {
            hand,
            actor,
            seats,
            ranges,
            options,
            book,
            prefix_raises,
            history: history::PublicPaths::new(seats, &observations, book)?,
        })
    }
}

// Scoped to one worker and one public game. The prefix code uniquely
// identifies the public decision in that game. Bound memory regardless
// of how many rare lines appear.
type Charts = HashMap<u128, Box<arena_bots::book::ResponseChart>>;

struct Trial<'a> {
    charts: &'a mut Charts,
    rules: Rules,
    game: &'a Game<'a>,
    frozen: &'a Policy,
    coins: Coins,
    boards: StdRng,
    post: PostflopRollout,
    weight: f64,
    response_weight: f64,
}

impl Game<'_> {
    fn raises(&self, line: Line) -> usize {
        let root = (line.path >> (128 - line.path.leading_zeros() - 6)) as usize - 32;
        self.prefix_raises
            + line.round
            + usize::from(matches!(self.options[root], Play::Jam | Play::Raise(_)))
    }
    fn prior(
        &self,
        rules: Rules,
        h: &Hand,
        line: Line,
        k: usize,
        moves: &[Play],
        covered: bool,
    ) -> Mass {
        let units = if rules.priced {
            self.book.priced_response_prior(h, self.raises(line), k)
        } else {
            self.book.response_prior(h, self.raises(line), k)
        }
        .expect("valid preflop seat");
        Self::project(units, moves, covered)
    }
    fn project([fold, passive, raise, jam]: Mass, moves: &[Play], covered: bool) -> Mass {
        // One non-all-in raise size is offered. At the raise cap, project a
        // missing regular raise onto a passive action, never a forced shove.
        // If the regular raise itself covers every opponent, its
        // action is still present as the single covering wager.
        let add = if covered || moves.iter().any(|p| matches!(p, Play::Raise(_))) {
            0.
        } else {
            raise
        };
        let mut p = [0.; 4];
        for (x, a) in p.iter_mut().zip(moves) {
            *x = match a {
                Play::Fold => fold,
                Play::Call | Play::Check => passive + add,
                Play::Raise(_) => raise,
                Play::Jam => {
                    if covered {
                        jam + raise
                    } else {
                        jam
                    }
                }
            };
        }
        normalize(&mut p[..moves.len()]);
        p
    }
}
impl Game<'_> {
    // With multiple bet sizes, the initial mass of a family of ordinary
    // raises comes from the public chart. Divide this mass equally, so
    // a custom size gets support without assigning it the frequency of a
    // different amount. As for later responses, allow learning away from
    // every zero in the chart. Restricted push/fold and call/fold games
    // keep their independent, neutral initialization.
    fn initialize_openings(&self, roots: &mut [Root]) -> Result<(), String> {
        let regular = self
            .options
            .iter()
            .filter(|a| matches!(a, Play::Raise(_)))
            .count();
        if regular == 0 {
            return Ok(());
        }
        for (k, r) in roots.iter_mut().enumerate() {
            let [fold, passive, raise, jam] = self
                .book
                .response_prior(self.hand, self.prefix_raises, k)
                .ok_or("缺少翻前范围")?;
            r.prior = self
                .options
                .iter()
                .map(|play| {
                    let q = match play {
                        Play::Fold => fold,
                        Play::Check | Play::Call => passive,
                        Play::Raise(_) => raise / regular as f64,
                        Play::Jam => jam,
                    };
                    q + 0.01
                })
                .collect();
        }
        Ok(())
    }

    // Freeze one strategy profile for all workers in a batch. Merge in
    // worker order so changing the OS scheduler cannot change the result.
    fn train(&self, seed: u64, steps: usize) -> Result<Fitted, String> {
        self.train_with(seed, steps, Rules::CURRENT)
    }

    fn train_with(&self, seed: u64, steps: usize, rules: Rules) -> Result<Fitted, String> {
        let mut fit = self.fit(seed, steps, LANES, BATCH, rules)?;
        // Keep the enumerated push/fold game and all jam-only menus
        // unchanged. A regular sizing has downstream sampled decisions.
        if self.options.iter().any(|p| matches!(p, Play::Raise(_))) {
            self.adjust_openings(&mut fit, seed, (steps / 32).clamp(2, 256))?;
        }
        Ok(fit)
    }
}

/// Train on the public prefix and all candidates as a single game, then
/// replay each candidate on identical independent holdout deals. This API
/// accepts only server-generated menus, never arbitrary client-supplied EVs.
pub fn adaptive_preflop(
    hand: &Hand,
    actor: usize,
    seed: u64,
    samples: usize,
    choices: &[Value],
) -> Result<Value, String> {
    adaptive_preflop_with_training_seed(hand, actor, seed, seed, samples, choices)
}

/// A fixed training seed isolates holdout noise. A fixed evaluation seed
/// instead gives independent strategy fits the very same evaluation deals.
pub fn adaptive_preflop_with_training_seed(
    hand: &Hand,
    actor: usize,
    seed: u64,
    training_seed: u64,
    samples: usize,
    choices: &[Value],
) -> Result<Value, String> {
    let start = Instant::now();
    if !(2..=10000).contains(&samples) {
        return Err("独立评估需要 2–10,000 组样本".into());
    }
    let menu = aliases::Aliases::new(hand, actor, choices)?;
    let game = Game::new(hand, actor, &menu.choices)?;
    let policy = cache::trained(&game, training_seed)?;
    Ok(timed(
        menu.expand(game.evaluate(&policy, seed, samples, &menu.choices)?)?,
        training_seed,
        start,
        policy.library,
    ))
}

/// Dedicated, independent paired rerun under the original continuation.
/// Study requests use server-generated legal choices only.
pub(crate) fn precision_evaluation(
    hand: &Hand,
    actor: usize,
    seed: u64,
    training_seed: u64,
    samples: usize,
    choices: &[Value],
) -> Result<Value, String> {
    let start = Instant::now();
    if !matches!(samples, 32_768 | 131_072) || seed >= 1 << 53 || training_seed >= 1 << 53 {
        return Err("单手精算需要安全整数种子及 32768 或 131072 组样本".into());
    }
    let menu = aliases::Aliases::new(hand, actor, choices)?;
    let game = Game::new(hand, actor, &menu.choices)?;
    let policy = cache::trained(&game, training_seed)?;
    let workers = training::Workers::acquire();
    let report = game.precision(&policy, seed, samples, &menu.choices, workers.0)?;
    Ok(timed(
        menu.expand(report)?,
        training_seed,
        start,
        policy.library,
    ))
}

fn timed(mut report: Value, training_seed: u64, start: Instant, library: bool) -> Value {
    if library {
        report["policy_source"] = json!("library");
    }
    report["training_seed"] = json!(training_seed);
    report["elapsed_ms"] = json!(start.elapsed().as_secs_f64() * 1000.);
    report
}

/// Range inspection and replay share a single fit. When replay also asks
/// for the student's own EV, keep the policy alive across both independent
/// holdouts, even if it is too large to retain in the shared cache.
fn range_reports(
    hand: &Hand,
    actor: usize,
    seed: u64,
    training_seed: u64,
    samples: usize,
    choices: &[Value],
    hand_samples: Option<usize>,
) -> Result<(Option<Value>, Value), String> {
    let start = Instant::now();
    if !matches!(samples, 256 | 1024 | 4096)
        || seed >= 1 << 53
        || training_seed >= 1 << 53
        || hand_samples.is_some_and(|n| !(2..=10_000).contains(&n))
    {
        return Err(
            "范围估值需要非负安全整数种子、每类 256、1024 或 4096 组及合法的单手样本数".into(),
        );
    }
    let menu = aliases::Aliases::new(hand, actor, choices)?;
    let game = Game::new(hand, actor, &menu.choices)?;
    let policy = cache::trained(&game, training_seed)?;
    let single = if let Some(n) = hand_samples {
        Some(timed(
            menu.expand(game.evaluate(&policy, seed, n, &menu.choices)?)?,
            training_seed,
            start,
            policy.library,
        ))
    } else {
        None
    };
    let start = if single.is_some() {
        Instant::now()
    } else {
        start
    };
    let workers = training::Workers::acquire();
    let matrix = menu.expand(game.matrix(&policy, seed, samples, &menu.choices, workers.0)?)?;
    Ok((single, timed(matrix, training_seed, start, policy.library)))
}

pub(crate) fn range_evaluation(
    hand: &Hand,
    actor: usize,
    seed: u64,
    training_seed: u64,
    samples: usize,
    choices: &[Value],
) -> Result<Value, String> {
    Ok(range_reports(hand, actor, seed, training_seed, samples, choices, None)?.1)
}

/// Return the ordinary combo report and a separately sampled 169-class
/// matrix. Both axes of every comparison follow the supplied action order.
pub fn adaptive_preflop_with_range(
    hand: &Hand,
    actor: usize,
    seed: u64,
    training_seed: u64,
    samples: usize,
    choices: &[Value],
    range_samples: usize,
) -> Result<(Value, Value), String> {
    let (single, matrix) = range_reports(
        hand,
        actor,
        seed,
        training_seed,
        range_samples,
        choices,
        Some(samples),
    )?;
    Ok((single.ok_or("缺少个人组合估值")?, matrix))
}
