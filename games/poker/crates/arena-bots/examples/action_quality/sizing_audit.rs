//! Offline external evaluation, one isolated sizing choice per original deal.
//! Run: action_quality sizing-audit smoke 1 256 all
//! The count is PER (table size, street, opponent family) cell. "holdout"
//! and "replica" reserve two other seed domains. No policy is fitted here.
//! Append "contestable" to replay the SAME choices with corrected caller odds.
use super::{choose_with_rng, Family, Game, Hand, Stakes, StdRng};
use rand::{Rng, SeedableRng};
use serde_json::{json, Value};
use std::{collections::BTreeMap, time::Instant};

const SEATS: [usize; 5] = [3, 4, 6, 8, 9];
const STREETS: [(&str, usize); 4] = [("preflop", 0), ("flop", 3), ("turn", 4), ("river", 5)];
const OPPONENTS: [(&str, Family); 6] = [
    ("multi", Family::Multiway),
    ("live", Family::LiveEquity),
    ("elastic", Family::Elastic),
    ("sticky", Family::Sticky),
    ("field", Family::Field),
    ("reserve", Family::Reserve),
];
const DEPTHS: [u64; 5] = [15, 35, 75, 140, 220];
const STAKES: [(u64, u64, u64); 4] = [(1, 2, 0), (2, 5, 1), (5, 10, 0), (10, 25, 2)];
const RAKES: [u64; 3] = [0, 250, 500];
const BUDGET_MS: u64 = 2000;

struct Cell {
    seats: usize,
    street: &'static str,
    board: usize,
    population: &'static str,
    family: Family,
    seed: u64,
}

struct Spot {
    game: Game,
    hero: usize,
    original: u64,
    stakes: Stakes,
    depth: u64,
    hero_buy_in: u64,
    total: u64,
    decisions: usize,
}

fn hero_action(game: &mut Game, hero: usize, bb: u64) -> (String, u64) {
    choose_with_rng(
        &game.hand.policy_view(hero),
        "hybrid",
        bb,
        &mut game.players[hero].0,
    )
}

fn live_caps(hand: &Hand, hero: usize) -> (u64, usize) {
    let view = hand.policy_view(hero);
    view["seats"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .filter(|(i, s)| *i != hero && s["state"] == "active")
        .map(|(_, s)| s["bet"].as_u64().unwrap() + s["stack"].as_u64().unwrap())
        .fold((0, 0), |(cap, n), amount| (cap.max(amount), n + 1))
}

impl Cell {
    // Eligibility depends exclusively on the independently played line and
    // the original hybrid choice. Select at most once on the designated street.
    fn draw(&self, rng: &mut StdRng, deals: &mut usize) -> Result<Spot, String> {
        let n = self.seats;
        for _ in 0..100_000 {
            *deals += 1;
            let hero = rng.gen_range(0..n);
            let button = rng.gen_range(0..n);
            let depth = DEPTHS[rng.gen_range(0..DEPTHS.len())];
            let (sb, bb, ante) = STAKES[rng.gen_range(0..STAKES.len())];
            let stakes = Stakes {
                sb,
                bb,
                ante,
                rake_bps: RAKES[rng.gen_range(0..RAKES.len())],
                rake_cap: 2 * bb,
            };
            let stacks: Vec<_> = (0..n)
                .map(|_| bb * rng.gen_range(depth * 3 / 4..=depth * 5 / 4))
                .collect();
            let hero_buy_in = stacks[hero] / bb;
            let total = stacks.iter().sum();
            let players = (0..n)
                .map(|_| {
                    (
                        StdRng::seed_from_u64(rng.gen()),
                        rng.gen_range(-1.0..1.0),
                        rng.gen_range(0..4),
                    )
                })
                .collect();
            let mut game = Game {
                hand: Hand::with_stakes_rng(stacks, button, stakes, rng)?,
                family: self.family,
                players,
            };
            let mut decisions = 0;
            while let Some(i) = game.hand.actor() {
                let street = game.hand.decision(i).unwrap().board.len();
                if street > self.board {
                    break;
                }
                if i != hero {
                    game.advance(i)?;
                } else {
                    let (name, to) = hero_action(&mut game, hero, bb);
                    let d = game.hand.decision(i).unwrap();
                    if street == self.board && name == "raise_to" && to < d.bet + d.stack {
                        // At least nine legal integers and two distinct
                        // amounts that a still-active opponent can match.
                        if d.full_raise.is_some_and(|(lo, hi)| {
                            hi >= lo + 8 && live_caps(&game.hand, hero).0 > lo
                        }) {
                            return Ok(Spot {
                                game,
                                hero,
                                original: to,
                                stakes,
                                depth,
                                hero_buy_in,
                                total,
                                decisions,
                            });
                        }
                        break;
                    }
                    if name == "fold" || name == "all_in" {
                        break;
                    }
                    game.hand.act(i, &name, to)?;
                }
                decisions += 1;
            }
        }
        Err("No eligible hybrid wager after 100000 deals".into())
    }
}

impl Spot {
    fn snapshot(&self, seed: u64) -> Result<Hand, String> {
        let h = &self.game.hand;
        let root = h.sample_for(self.hero, &mut StdRng::seed_from_u64(seed))?;
        let history = root.observations().ok_or("Missing public history")?;
        if history.len() != self.decisions {
            return Err("Incomplete public observations".into());
        }
        let public = h.policy_view(self.hero);
        let masked = root.policy_view(self.hero);
        for field in [
            "street", "board", "button", "actor", "seats", "pot", "legal", "sb", "bb", "ante",
            "rake_bps", "rake_cap",
        ] {
            if public[field] != masked[field] {
                return Err(format!("Snapshot changed {field}"));
            }
        }
        for (seat, row) in masked["seats"].as_array().unwrap().iter().enumerate() {
            if row["cards"].as_array().unwrap().len() != 2 * usize::from(seat == self.hero) {
                return Err("Unredacted cards".into());
            }
        }
        Ok(root)
    }

    fn settle(&self, to: u64, stream: u64, mut clips: Option<&mut usize>) -> Result<f64, String> {
        let mut game = self.game.clone();
        let d = game.hand.decision(self.hero).unwrap();
        let before = d.stack;
        if to == d.bet + d.stack {
            game.hand.act(self.hero, "all_in", 0)?;
        } else {
            game.hand.act(self.hero, "raise_to", to)?;
        }
        // Key continuation draws by (street, seat, decision number). An extra
        // action in one branch cannot shift another seat's or street's stream.
        let mut visits = [[0u32; 9]; 6];
        while let Some(i) = game.hand.actor() {
            let street = game.hand.decision(i).unwrap().board.len();
            let index = &mut visits[street][i];
            let key = (((street * 9 + i) as u64) << 32) | u64::from(*index);
            game.players[i].0 = StdRng::seed_from_u64(stream ^ key);
            *index += 1;
            if i == self.hero {
                let (action, amount) = hero_action(&mut game, i, self.stakes.bb);
                game.hand.act(i, &action, amount)?;
            } else {
                game.advance_with_odds(i, clips.as_deref_mut())?;
            }
        }
        let final_stacks = game.hand.stacks();
        let rake = game.hand.policy_view(self.hero)["rake"]
            .as_u64()
            .ok_or("Missing rake")?;
        if final_stacks.iter().sum::<u64>() + rake != self.total {
            return Err("Terminal chip accounting mismatch".into());
        }
        Ok((final_stacks[self.hero] as f64 - before as f64) / self.stakes.bb as f64)
    }
}

const ARMS: [&str; 5] = [
    "hybrid",
    "fixed",
    "candidate",
    "guarded_fixed",
    "guarded_candidate",
];
// First two comparisons were defined before smoke. The rest are diagnostic.
const CONTRASTS: [(usize, usize, &str); 8] = [
    (2, 0, "vs_hybrid_bb"),
    (2, 1, "vs_fixed_bb"),
    (1, 0, "fixed_vs_hybrid_bb"),
    (4, 0, "guarded_candidate_vs_hybrid_bb"),
    (3, 0, "guarded_fixed_vs_hybrid_bb"),
    (4, 3, "guarded_candidate_vs_guarded_fixed_bb"),
    (4, 2, "guarded_candidate_vs_candidate_bb"),
    (3, 1, "guarded_fixed_vs_fixed_bb"),
];
const K: usize = CONTRASTS.len();

struct Trial {
    stream: u64,
    amounts: [u64; ARMS.len()],
    profit: [f64; ARMS.len()],
    predicted: f64,
    off_menu: bool,
    effective_to: [u64; ARMS.len()],
    responders: usize,
    elapsed_us: u64,
}

fn evaluate(
    spot: &Spot,
    rng: &mut StdRng,
    samples: usize,
    cross_check: bool,
) -> Result<Trial, String> {
    let root = spot.snapshot(rng.gen())?;
    let model_seed = rng.gen();
    let stream = rng.gen();
    let d = root.decision(spot.hero).unwrap();
    let (lo, hi) = d.full_raise.ok_or("No free raise")?;
    let started = Instant::now();
    let result = arena_bots::review_sizing(
        &root,
        spot.hero,
        model_seed,
        BUDGET_MS,
        samples,
        &[spot.original],
        false,
    )?;
    let elapsed_us = started.elapsed().as_micros() as u64;
    let sizing = &result["sizing"];
    if sizing["status"] != "validated"
        || result["samples"] != samples
        || result["review_ready"] != true
        || result["range_model"] != "conditioned_v2"
        || result["stop_reason"] != "samples"
    {
        return Err(format!(
            "Incomplete evaluation, status {}, samples {}, expected {samples}",
            sizing["status"], result["samples"]
        ));
    }
    let fixed: Vec<u64> = serde_json::from_value(sizing["fixed_to"].clone())
        .map_err(|e| format!("Bad fixed menu: {e}"))?;
    let reference = sizing["reference_to"].as_u64().ok_or("Missing reference")?;
    let candidate = sizing["candidate_to"].as_u64().ok_or("Missing candidate")?;
    let raw = [spot.original, reference, candidate];
    // Tag unmatchable excess separately. Settlement still uses the exact
    // amounts returned by each arm, never a clipped or rounded substitute.
    let (cover, responders) = live_caps(&root, spot.hero);
    if cover <= lo {
        return Err("No distinct matchable amounts".into());
    }
    let price = d.bet + d.call;
    let pot = d.pot + d.call;
    if hi != d.bet + d.stack
        || fixed.len() > 5
        || !fixed.windows(2).all(|w| w[0] < w[1])
        || !fixed.iter().chain(&raw).all(|t| (lo..=hi).contains(t))
        || ![
            lo,
            hi,
            reference,
            (price + pot / 2).clamp(lo, hi),
            (price + pot).clamp(lo, hi),
        ]
        .iter()
        .all(|t| fixed.contains(t))
    {
        return Err("Illegal amount or invalid reference menu".into());
    }
    let rounds = sizing["rounds"].as_array().ok_or("Missing pilot rounds")?;
    let expected = if cover.clamp(lo, hi) - lo < 24 { 2 } else { 3 };
    if rounds.len() != expected || sizing["min_to"] != lo || sizing["max_to"] != hi {
        return Err("Missing sizing round or mismatched bounds".into());
    }
    for (i, round) in rounds.iter().enumerate() {
        let tested: Vec<u64> = serde_json::from_value(round["amounts"].clone())
            .map_err(|e| format!("Bad pilot menu: {e}"))?;
        if round["samples"] != (samples / 4).min(384)
            || !tested.windows(2).all(|w| w[0] < w[1])
            || !tested.iter().all(|to| (lo..=hi).contains(to))
            || !fixed.iter().all(|to| tested.contains(to))
            || !tested.contains(&spot.original)
            || (i + 1 == rounds.len() && !tested.contains(&candidate))
        {
            return Err(format!("Invalid pilot round {i}"));
        }
    }
    // The first three arms are frozen before validation. The last two
    // explicitly use validation to gate a change; only the external deal
    // can be used to estimate the payoffs of those guarded strategies.
    let rows = result["actions"]
        .as_array()
        .ok_or("Missing validation rows")?;
    let position = |to: u64| {
        rows.iter()
            .position(|a| {
                (to == hi && a["action"] == "all_in")
                    || (a["action"] == "raise_to" && a["to"] == to)
            })
            .filter(|&i| rows[i]["visits"] == samples)
            .ok_or("Missing validation row")
    };
    // Independently reconstruct the reference menu on the first instance
    // in each cell. A matching original amount is allowed to occur naturally.
    if cross_check {
        let plain =
            arena_bots::review_actions(&root, spot.hero, model_seed, BUDGET_MS, samples, &[])?;
        let mut plain_raises = Vec::new();
        for a in plain["actions"]
            .as_array()
            .ok_or("Missing control actions")?
        {
            let to = match a["action"].as_str() {
                Some("all_in") => hi,
                Some("raise_to") => a["to"].as_u64().ok_or("Missing control amount")?,
                _ => continue,
            };
            plain_raises.push(to);
            let row = &rows[position(to)?];
            if a["ev"] != row["ev"] || a["se"] != row["se"] {
                return Err("Fixed validation stream changed".into());
            }
        }
        plain_raises.sort_unstable();
        if fixed != plain_raises || plain["samples"] != samples {
            return Err("Mismatched fixed menu control".into());
        }
    }
    let base = position(spot.original)?;
    let original_ev = rows[base]["ev"].as_f64().ok_or("Missing original EV")?;
    let guard = |to: u64| -> Result<(u64, f64), String> {
        let i = position(to)?;
        let delta = rows[i]["ev"].as_f64().ok_or("Missing comparison EV")? - original_ev;
        let se = rows[i]["difference_se"][base]
            .as_f64()
            .ok_or("Missing paired SE")?;
        let low = rows[i]["difference_loo"][base][0]
            .as_f64()
            .ok_or("Missing LOO lower bound")?;
        let high = rows[i]["difference_loo"][base][1]
            .as_f64()
            .ok_or("Missing LOO upper bound")?;
        if se < 0. || low > delta + 1e-7 || high < delta - 1e-7 {
            return Err("Inconsistent paired comparison".into());
        }
        Ok((
            if delta > 3. * se && low > 0. {
                to
            } else {
                spot.original
            },
            delta,
        ))
    };
    let (guarded_fixed, fixed_delta) = guard(reference)?;
    let (guarded_candidate, candidate_delta) = guard(candidate)?;
    let predicted = (candidate_delta - fixed_delta) / d.bb as f64;
    let amounts = [
        spot.original,
        reference,
        candidate,
        guarded_fixed,
        guarded_candidate,
    ];
    let mut profit = [0.; ARMS.len()];
    for (i, &amount) in amounts.iter().enumerate() {
        profit[i] = spot.settle(amount, stream, None)?;
        for j in 0..i {
            if amount == amounts[j] && profit[i] != profit[j] {
                return Err("Equal amounts diverged under matched continuations".into());
            }
        }
    }
    Ok(Trial {
        stream,
        amounts,
        profit,
        predicted,
        off_menu: !fixed.contains(&candidate),
        effective_to: amounts.map(|x| x.min(cover.max(price))),
        responders,
        elapsed_us,
    })
}

impl Trial {
    // Reuse the five original amounts and all continuation streams. Never
    // reselect a deal or rerun the sizing model because an opponent changed.
    fn sensitivity(&self, id: u64, spot: &Spot) -> Result<Value, String> {
        let mut affected = [0usize; ARMS.len()];
        let mut contestable = [0.; ARMS.len()];
        for (i, &to) in self.amounts.iter().enumerate() {
            contestable[i] = spot.settle(to, self.stream, Some(&mut affected[i]))?;
            if affected[i] == 0 && contestable[i] != self.profit[i] {
                return Err("Payoff changed without any clipped pot".into());
            }
            for j in 0..i {
                if to == self.amounts[j]
                    && (contestable[i] != contestable[j] || affected[i] != affected[j])
                {
                    return Err("Equal bets diverged under contestable odds".into());
                }
            }
        }
        Ok(json!({
            "id":id.to_string(), "amounts":self.amounts, "effective_to":self.effective_to,
            "original":self.profit, "contestable":contestable, "affected":affected,
            "responders":self.responders, "opponents":spot.game.hand.decision(spot.hero).unwrap().opponents,
            "off_menu":self.off_menu, "predicted":self.predicted
        }))
    }
}

#[derive(Default)]
struct Stats {
    n: usize,
    sum: [f64; ARMS.len()],
    delta: [f64; K],
    squares: [f64; K],
    changed: [usize; K],
    effective_changed: [usize; K],
    improved: [usize; K],
    worsened: [usize; K],
    excess: [usize; ARMS.len()],
    predicted: f64,
    off_menu: usize,
}

impl Stats {
    fn add(&mut self, t: &Trial) {
        self.n += 1;
        for (s, v) in self.sum.iter_mut().zip(t.profit) {
            *s += v;
        }
        for (j, excess) in self.excess.iter_mut().enumerate() {
            *excess += usize::from(t.amounts[j] > t.effective_to[j]);
        }
        for (j, (left, right, _)) in CONTRASTS.into_iter().enumerate() {
            let diff = t.profit[left] - t.profit[right];
            self.delta[j] += diff;
            self.squares[j] += diff * diff;
            self.changed[j] += usize::from(t.amounts[left] != t.amounts[right]);
            self.effective_changed[j] += usize::from(t.effective_to[left] != t.effective_to[right]);
            self.improved[j] += usize::from(diff > 0.);
            self.worsened[j] += usize::from(diff < 0.);
        }
        self.predicted += t.predicted;
        self.off_menu += usize::from(t.off_menu);
    }

    fn variance(&self, j: usize) -> f64 {
        let n = self.n as f64;
        (self.squares[j] - self.delta[j].powi(2) / n).max(0.) / (n - 1.)
    }

    fn report(&self) -> Value {
        let n = self.n as f64;
        let diff = |j| {
            json!({
                "mean":self.delta[j] / n, "changed":self.changed[j],
                "effective_changed":self.effective_changed[j],
                "improved":self.improved[j],"worsened":self.worsened[j],
                "unstratified_paired_se":(self.n>1).then(|| (self.variance(j)/n).sqrt()),
            })
        };
        let mut row = json!({
            "n":self.n, "off_menu":self.off_menu, "profit_bb":self.sum.map(|x| x/n),
            "above_largest_live_stack":self.excess,
            "model_validation_vs_fixed_bb":self.predicted/n,
        });
        for (j, (_, _, key)) in CONTRASTS.into_iter().enumerate() {
            row[key] = diff(j);
        }
        row
    }
}

#[derive(Default)]
struct Report {
    odds_rows: Option<Vec<Value>>,
    overall: Stats,
    groups: BTreeMap<String, Stats>,
    cells: Vec<Value>,
    deals: usize,
    times: Vec<u64>,
    sum_variance: [f64; K],
}

impl Report {
    fn add(&mut self, cell: &Cell, spot: &Spot, t: &Trial) {
        self.overall.add(t);
        self.times.push(t.elapsed_us);
        let d = spot.game.hand.decision(spot.hero).unwrap();
        let s = spot.stakes;
        let pot = d.pot + d.call;
        let increment = t.amounts[2] - d.bet - d.call;
        let choice = if t.amounts[2] == d.bet + d.stack {
            "all_in"
        } else if increment * 2 <= pot {
            "at_most_half"
        } else if increment <= pot {
            "half_to_pot"
        } else {
            "overbet"
        };
        let raised = if d.board.is_empty() {
            d.bet + d.call > d.bb
        } else {
            d.call > 0
        };
        let buy_in = match spot.hero_buy_in {
            0..=25 => "short_25_or_less",
            26..=60 => "medium_26_60",
            61..=120 => "regular_61_120",
            _ => "deep_over_120",
        };
        let mut tags = vec![
            format!("table_{}", cell.seats),
            format!("street_{}", cell.street),
            format!("opponent_{}", cell.population),
            format!("depth_{}", spot.depth),
            format!("buy_in_{buy_in}"),
            format!("stakes_{}_{}_{}", s.sb, s.bb, s.ante),
            format!("rake_bps_{}", s.rake_bps),
            format!("candidate_{choice}"),
            if t.responders > 1 {
                "multiple_can_act"
            } else {
                "one_can_act"
            }
            .into(),
            if t.effective_to == t.amounts {
                "all_coverable"
            } else {
                "any_above_cover"
            }
            .into(),
            if t.effective_to[2] < t.amounts[2] {
                "candidate_above_cover"
            } else {
                "candidate_coverable"
            }
            .into(),
            if raised { "facing_raise" } else { "opening" }.into(),
            if d.opponents > 1 {
                "multiway"
            } else {
                "one_opponent"
            }
            .into(),
        ];
        if matches!(cell.family, Family::Field | Family::Reserve) {
            let mut styles = spot
                .game
                .players
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != spot.hero)
                .map(|(_, (_, _, id))| id);
            let first = styles.next().unwrap();
            if styles.any(|id| id != first) {
                tags.push("heterogeneous_opponents".into());
            }
        }
        if t.off_menu {
            tags.push("off_menu".into());
            tags.push(format!("off_menu_{}", cell.street));
            if d.opponents > 1 {
                tags.push("off_menu_multiway".into());
            }
        }
        if t.amounts[4] != t.amounts[0] {
            tags.push("guarded_candidate_changed".into());
            if t.off_menu {
                tags.push("guarded_off_menu_changed".into());
            }
        }
        if t.amounts[3] != t.amounts[0] {
            tags.push("guarded_fixed_changed".into());
        }
        if t.amounts[4] != t.amounts[3] {
            tags.push("guarded_strategies_differ".into());
        }
        for tag in tags {
            self.groups.entry(tag).or_default().add(t);
        }
    }

    fn cell(&mut self, cell: Cell, count: usize, samples: usize) -> Result<(), String> {
        let mut stats = Stats::default();
        let mut deals = 0;
        for k in 0..count {
            // Stable prefixes even if an evaluator changes how many random
            // draws it consumes. Holdout, replica and smoke cannot share IDs.
            let id = cell.seed + k as u64;
            let mut rng = StdRng::seed_from_u64(id);
            let spot = cell
                .draw(&mut StdRng::seed_from_u64(rng.gen()), &mut deals)
                .map_err(|e| format!("Deal {id}: {e}"))?;
            let trial = evaluate(&spot, &mut rng, samples, k == 0)
                .map_err(|e| format!("Deal {id}: {e}"))?;
            if let Some(rows) = &mut self.odds_rows {
                rows.push(
                    trial
                        .sensitivity(id, &spot)
                        .map_err(|e| format!("Deal {id}: {e}"))?,
                );
            }
            self.add(&cell, &spot, &trial);
            stats.add(&trial);
        }
        self.deals += deals;
        if count > 1 {
            for j in 0..K {
                self.sum_variance[j] += stats.variance(j);
            }
        }
        // Save sufficient statistics for independent recombination without
        // outputting any deal's private cards, runout or policy random tape.
        self.cells.push(json!({
            "first_id":cell.seed.to_string(), "seats":cell.seats, "street":cell.street,
            "opponents":cell.population, "deals":deals, "n":count, "off_menu":stats.off_menu,
            "profit_sum_bb":stats.sum, "delta_sum_bb":stats.delta,
            "delta_sum_squares_bb2":stats.squares,
        }));
        Ok(())
    }

    fn finish(mut self, phase: &str, count: usize, samples: usize) -> Value {
        self.times.sort_unstable();
        let n = self.times.len();
        let h = self.cells.len() as f64;
        // Equal cell weights, independent deals in every cell. Estimate
        // Var(sum(mean_h)/H) = sum(s_h^2)/(H^2 * count). Two primary contrasts
        // use the Bonferroni normal quantile Phi^-1(1 - .05 / (2 * 2)).
        let primary = |j: usize| {
            let mean = self.overall.delta[j] / n as f64;
            let se = (count > 1).then(|| (self.sum_variance[j] / (h * h * count as f64)).sqrt());
            let interval = se.filter(|&s| s > 0.).map(|s| {
                let width = 2.241402727604947 * s;
                [mean - width, mean + width]
            });
            json!({"mean":mean,"stratified_paired_se":se,"approx_joint_ci95":interval})
        };
        let groups = self
            .groups
            .iter()
            .map(|(k, stats)| (k, stats.report()))
            .collect::<BTreeMap<_, _>>();
        let diagnostic_se: BTreeMap<_, _> = CONTRASTS
            .into_iter()
            .enumerate()
            .skip(2)
            .map(|(j, (_, _, name))| (name, primary(j)["stratified_paired_se"].clone()))
            .collect();
        json!({
            "protocol":"sizing-audit-v2","phase":phase,"per_cell":count,
            "arms": ARMS,"paired_deltas":CONTRASTS.map(|(l,r,key)| json!([key,l,r])),
            "units":"BB per eligible decision relative to current stack",
            "target":"equal cell weights, first eligible nonjam hybrid wager on target street",
            "eligible":"hi - lo >= 8 and largest active opponent bet + stack > lo",
            "include_to":"original hybrid amount",
            "guard":"switch only when validation gain over hybrid > 3 paired SE and minimum leave-one-out gain > 0",
            "plain_menu_checks":self.cells.len(),
            "depths_bb":DEPTHS,"stakes":STAKES,"rake_bps":RAKES,
            "validation_samples":samples,"pilot_samples_per_round":(samples/4).min(384),
            "budget_ms":BUDGET_MS,"deals":self.deals,
            "model_us":{"median":(self.times[(n-1)/2]+self.times[n/2]) as f64/2.,
                "p95":self.times[(95*n).div_ceil(100)-1],"max":self.times[n-1]},
            "overall":self.overall.report(),"primary_vs_hybrid_bb":primary(0),"primary_vs_fixed_bb":primary(1),
            "diagnostic_stratified_paired_se":diagnostic_se,
            "diagnostics":groups,"cells":self.cells,
        })
    }
}

pub(super) fn run(mut args: impl Iterator<Item = String>) -> Result<(), String> {
    let phase = args.next().unwrap_or_else(|| "smoke".into());
    let domain: u64 = match phase.as_str() {
        "smoke" => 0x5341_3100_0000_0000,
        "holdout" => 0x5341_3200_0000_0000,
        "replica" => 0x5341_3300_0000_0000,
        _ => return Err("Expected smoke, holdout or replica".into()),
    };
    let count: usize = args
        .next()
        .unwrap_or_else(|| "1".into())
        .parse()
        .map_err(|_| "Bad count")?;
    let samples: usize = args
        .next()
        .unwrap_or_else(|| "256".into())
        .parse()
        .map_err(|_| "Bad sample count")?;
    let family = args.next().unwrap_or_else(|| "all".into());
    let comparison = args.next();
    if !(1..=65536).contains(&count)
        || !(128..=10000).contains(&samples)
        || (family != "all" && !OPPONENTS.iter().any(|&(name, _)| name == family))
        || comparison.as_deref().is_some_and(|s| s != "contestable")
        || args.next().is_some()
    {
        return Err("sizing-audit smoke|holdout|replica [1..65536] [128..10000] [all|multi|live|elastic|sticky|field|reserve] [contestable]".into());
    }
    let mut report = Report {
        odds_rows: comparison.map(|_| Vec::new()),
        ..Report::default()
    };
    for (i, (population, strategy)) in OPPONENTS.into_iter().enumerate() {
        if family != "all" && family != population {
            continue;
        }
        for seats in SEATS {
            for (street, board) in STREETS {
                let seed =
                    domain | ((i as u64) << 32) | ((seats as u64) << 24) | ((board as u64) << 16);
                report.cell(
                    Cell {
                        seats,
                        street,
                        board,
                        population,
                        family: strategy,
                        seed,
                    },
                    count,
                    samples,
                )?;
            }
        }
    }
    let rows = report.odds_rows.take();
    let mut output = report.finish(&phase, count, samples);
    if let Some(rows) = rows {
        output["odds_rows"] = Value::Array(rows);
        output["sensitivity"] = json!(
            "external call odds after the isolated wager only; all original summaries unchanged"
        );
    }
    println!("{output}");
    Ok(())
}
