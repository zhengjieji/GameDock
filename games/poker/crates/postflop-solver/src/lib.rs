//! Heads-up no-limit hold'em, one fixed postflop betting tree, optional capped rake.
//! Alternating CFR+ or DCFR with full public-card traversal.
mod cards;
pub mod checkpoint;
mod cuda;
pub mod equity;
mod locks;
#[cfg(test)]
mod tests;
mod traverse;
mod tree;
mod view;
pub use view::{project_seek, sweep_seek, Projected, Viewer};

use cards::Deck;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use traverse::{Pass, Runner, Workers};
use tree::Builder;

/// A capability supplied by the caller, never by a JSON request or an
/// imported strategy. Larger budgets also require an explicit large_tree job.
#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Profile {
    #[default]
    Standard,
    Workstation,
    HighMemory,
}
impl From<bool> for Profile {
    fn from(workstation: bool) -> Self {
        if workstation {
            Self::Workstation
        } else {
            Self::Standard
        }
    }
}

#[derive(Deserialize, Clone)]
#[serde(untagged, deny_unknown_fields)]
pub enum Entry {
    Bare(String),
    Weighted { combo: String, weight: f64 },
}
#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Algorithm {
    #[default]
    CfrPlus,
    Dcfr,
}

/// Training device requested by the caller. Auto may choose CPU at startup.
#[derive(Clone, Copy, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Backend {
    Auto,
    #[default]
    Cpu,
    Cuda,
}
impl<'de> Deserialize<'de> for Backend {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        // Only accept string selectors, including in checkpoint metadata.
        // The default enum deserializer also accepts {"cuda":null}.
        match String::deserialize(d)?.as_str() {
            "auto" => Ok(Self::Auto),
            "cpu" => Ok(Self::Cpu),
            "cuda" => Ok(Self::Cuda),
            _ => Err(serde::de::Error::custom("Expected cpu, cuda or auto")),
        }
    }
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum Street {
    Flop = 3,
    Turn = 4,
    River = 5,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct StreetMenu {
    street: Street,
    bets: Vec<u64>,
    raises: Vec<u64>,
    max_raises: usize,
    allow_all_in: bool,
}

/// Additional wager totals at one decision on every matching public board.
/// Each completed street in `prior` includes its closing check or call.
/// `path` contains only the actions so far on the target street.
#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct ExactAction {
    #[serde(default)]
    prior: Vec<Vec<u64>>,
    path: Vec<u64>,
    to: Vec<u64>,
}

fn valid_menu(bets: &[u64], raises: &[u64], max_raises: usize) -> bool {
    bets.len() <= 8
        && raises.len() <= 8
        && max_raises <= 8
        && bets.iter().chain(raises).all(|v| (1..=10000).contains(v))
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Config {
    #[serde(skip)]
    high_memory: bool,
    #[serde(default)]
    exact_actions: Vec<ExactAction>,
    #[serde(default)]
    street_menus: Vec<StreetMenu>,
    #[serde(default)]
    large_tree: bool,
    #[serde(default)]
    backend: Backend,
    #[serde(default)]
    algorithm: Algorithm,
    #[serde(default)]
    locks: Vec<locks::Lock>,
    #[serde(default = "one_thread")]
    threads: usize,
    board: Vec<String>,
    oop: Vec<Entry>,
    ip: Vec<Entry>,
    pot: u64,
    stack: u64,
    #[serde(default)]
    rake_bps: u64,
    #[serde(default)]
    rake_cap: u64,
    bets: Vec<u64>,
    #[serde(default)]
    raises: Vec<u64>,
    #[serde(default)]
    max_raises: usize,
    #[serde(default)]
    allow_all_in: bool,
    #[serde(default = "one")]
    min_bet: u64,
    iterations: usize,
    target_gap: Option<f64>,
    #[serde(default)]
    root_only: bool,
    #[serde(default, deserialize_with = "read_runout")]
    export_runout: Option<Vec<String>>,
    #[serde(default)]
    collect_curve: bool,
}
fn read_runout<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<String>>, D::Error> {
    Vec::<String>::deserialize(d).map(Some)
}
fn one() -> u64 {
    1
}
fn one_thread() -> usize {
    1
}
impl Config {
    fn profile(&self) -> Profile {
        if self.large_tree && self.high_memory {
            Profile::HighMemory
        } else {
            Profile::from(self.large_tree)
        }
    }

    fn scheduled(&self, n: usize) -> bool {
        n.is_multiple_of(25)
            && (self.target_gap.is_some() || (self.collect_curve && (n / 25).is_power_of_two()))
    }

    fn validate(&self) -> Result<(), String> {
        if self.large_tree && usize::BITS < 64 {
            return Err("Large trees require a 64-bit target".into());
        }
        if !(1..=8).contains(&self.threads) {
            return Err("Expected 1 to 8 threads".into());
        }
        if !(3..=5).contains(&self.board.len()) {
            return Err("Expected 3 to 5 public cards".into());
        }
        if let Some(cards) = &self.export_runout {
            if self.root_only {
                return Err("export_runout cannot be combined with root_only".into());
            }
            if cards.len() + self.board.len() > 5 {
                return Err("export_runout extends past the river".into());
            }
        }
        if [self.oop.len(), self.ip.len()]
            .iter()
            .any(|n| !(1..=1326).contains(n))
        {
            return Err("Provide 1 to 1326 combos in each range".into());
        }
        for n in [self.pot, self.stack, self.min_bet] {
            if !(1..=1_000_000_000).contains(&n) {
                return Err("Pot, stack and min_bet must be 1 to 1 billion chips".into());
            }
        }
        if self.rake_bps > 10_000
            || self.rake_cap > 1_000_000_000
            || (self.rake_bps != 0 && self.rake_cap == 0)
        {
            return Err("Rake must be 0 to 10000 bps with a positive cap up to 1 billion chips when enabled".into());
        }
        if self.rake_bps != 0 && self.backend == Backend::Cuda {
            return Err("Capped rake requires CPU or auto".into());
        }
        let mut seen = [false; 6];
        if self.exact_actions.len() > 32 {
            return Err("At most 32 exact_actions paths".into());
        }
        for (index, extra) in self.exact_actions.iter().enumerate() {
            // A completed round can contain a check, bet, eight raises and
            // a call. The last two totals match for both check/check and call.
            if extra.prior.len() > 5 - self.board.len()
                || extra.prior.iter().any(|round| {
                    !(2..=11).contains(&round.len())
                        || round[round.len() - 1] != round[round.len() - 2]
                        || round.iter().any(|&n| n >= self.stack)
                })
                || extra.path.len() > 9
                || !(1..=8).contains(&extra.to.len())
                || extra.path.iter().any(|&n| n >= self.stack)
                || extra
                    .to
                    .iter()
                    .enumerate()
                    .any(|(i, n)| !(1..=self.stack).contains(n) || extra.to[..i].contains(n))
                || self.exact_actions[..index]
                    .iter()
                    .any(|old| old.prior == extra.prior && old.path == extra.path)
            {
                return Err(format!("Invalid or duplicate exact_actions entry {index}"));
            }
        }
        for m in &self.street_menus {
            let street = m.street as usize;
            if street < self.board.len() || seen[street] {
                return Err("Duplicate street or override before the starting board".into());
            }
            seen[street] = true;
        }
        if !valid_menu(&self.bets, &self.raises, self.max_raises)
            || self
                .street_menus
                .iter()
                .any(|m| !valid_menu(&m.bets, &m.raises, m.max_raises))
        {
            return Err("At most 8 sizes per menu (1 to 10000 percent), raise cap 0 to 8".into());
        }
        if !(1..=20_000).contains(&self.iterations)
            || self.target_gap.is_some_and(|v| v < 0.0 || !v.is_finite())
        {
            return Err(
                "Expected 1 to 20000 iterations and an optional nonnegative target_gap".into(),
            );
        }
        tree::validate_exact(self)
    }
}

/// Measure the betting tree without training, allocating strategy rows or
/// opening a device. This does not check locks or reserve a worker.
pub fn estimate(input: &Value, workstation: bool) -> Result<Value, String> {
    estimate_with_profile(input, workstation.into())
}

pub fn estimate_with_profile(input: &Value, profile: Profile) -> Result<Value, String> {
    estimate_resume_with_profile(input, 0, profile)
}

/// Estimate the cost of reaching an absolute iteration target from a prior
/// checkpoint. The returned max_iterations is also absolute. For a read-only
/// projection, supply the completed count as the target and its export path.
/// Tightening a reached target without a saved curve needs one additional
/// verification pass. Subtract one from the available steps in that case.
/// This is advisory: actual execution derives the offset from the verified
/// checkpoint, never from caller-supplied JSON or this estimate.
pub fn estimate_resume_with_profile(
    input: &Value,
    completed: usize,
    profile: Profile,
) -> Result<Value, String> {
    let mut cfg = Config::deserialize(input).map_err(|e| e.to_string())?;
    cfg.high_memory = profile == Profile::HighMemory;
    cfg.validate()?;
    let deck = Deck::for_estimate(&cfg)?;
    tree::measure(&cfg, &deck, profile != Profile::Standard, completed)
}

/// Solve a static hand. See docs/SOLVER.md for the input and output schema.
pub fn solve(input: &Value) -> Result<Value, String> {
    solve_with(input, |_, _| true)
}

/// Progress receives (completed iterations, requested limit). Return false to cancel.
pub fn solve_with(
    input: &Value,
    mut progress: impl FnMut(usize, usize) -> bool,
) -> Result<Value, String> {
    solve_with_checkpoint(input, None, |n, total, _| progress(n, total))
}

/// At each complete pair of player updates, the callback can serialize a
/// portable checkpoint. Initial callbacks during tree construction have no
/// frame. The new iteration limit is absolute, including all resumed work.
/// On resume, an explicit backend applies to the additional iterations.
/// Omitting it keeps the archive's setting. An existing target_gap may be
/// tightened to a value below all previous scheduled measurements. All
/// other parameters must match.
pub fn solve_with_checkpoint(
    input: &Value,
    resume: Option<&[u8]>,
    progress: impl FnMut(usize, usize, Option<&mut checkpoint::Frame<'_>>) -> bool,
) -> Result<Value, String> {
    // Preserve the original library API. It accepts large_tree but cannot
    // grant the higher profile, even when resuming a portable checkpoint.
    solve_with_profile(input, resume, Profile::Workstation, progress)
}

pub fn solve_with_profile(
    input: &Value,
    resume: Option<&[u8]>,
    profile: Profile,
    progress: impl FnMut(usize, usize, Option<&mut checkpoint::Frame<'_>>) -> bool,
) -> Result<Value, String> {
    solve_with_view(input, resume, profile, progress).map(|(result, _)| result)
}

/// A caller requesting Frame::encode_for_browsing on the final iteration
/// also receives an optional exact, indexed projection of that same file.
pub fn solve_with_view(
    input: &Value,
    resume: Option<&[u8]>,
    profile: Profile,
    progress: impl FnMut(usize, usize, Option<&mut checkpoint::Frame<'_>>) -> bool,
) -> Result<(Value, Option<Viewer>), String> {
    let effective;
    let (input, saved) = if let Some(data) = resume {
        let (saved, request) = checkpoint::Saved::parse(data, input, profile)?;
        effective = request;
        (&effective, Some(saved))
    } else {
        (input, None)
    };
    let mut cfg = Config::deserialize(input).map_err(|e| e.to_string())?;
    cfg.high_memory = profile == Profile::HighMemory;
    cfg.validate()?;
    if cfg.large_tree && profile == Profile::Standard {
        return Err("Large tree requires workstation mode".into());
    }
    run(input, cfg, saved, Mode::Solve, progress)
}

/// Rebuild the original game and profile one public-card path using the saved
/// average policy. No new training steps, even if the saved run stopped early.
/// Cards must use the suits of checkpoint::inspect(data)?.input.
pub fn leg_from_checkpoint(data: &[u8], runout: &[String]) -> Result<Value, String> {
    leg_with_limits(data, runout, false)
}

/// The caller must explicitly opt into workstation-sized allocations for an
/// imported view. A portable file cannot raise its own resource limits.
pub fn leg_with_limits(data: &[u8], runout: &[String], workstation: bool) -> Result<Value, String> {
    leg_with_profile(data, runout, workstation.into())
}

/// Read the complete RRCP, calculating profile and best-response values
/// together. Use an empty runout to export all decisions on the starting
/// street only, including flop_quality for an archive starting on the flop.
pub fn leg_with_profile(data: &[u8], runout: &[String], profile: Profile) -> Result<Value, String> {
    read_leg(data, runout, profile, Mode::Inspect, |_, _, _| true).map(|(result, _)| result)
}

/// Validate the complete portable archive once. Subsequent projections are
/// bound to its immutable allocation and never accept user-supplied offsets.
pub fn open_with_view(
    data: bytes::Bytes,
    runout: &[String],
    profile: Profile,
    progress: impl FnMut(usize, usize, Option<&mut checkpoint::Frame<'_>>) -> bool,
) -> Result<(Value, Option<Viewer>), String> {
    read_leg(&data, runout, profile, Mode::Open(data.clone()), progress)
}

enum Mode {
    Solve,
    Inspect,
    Open(bytes::Bytes),
}

fn read_leg(
    data: &[u8],
    runout: &[String],
    profile: Profile,
    mode: Mode,
    progress: impl FnMut(usize, usize, Option<&mut checkpoint::Frame<'_>>) -> bool,
) -> Result<(Value, Option<Viewer>), String> {
    let saved = checkpoint::Saved::decode(data, profile)?;
    let mut input = saved.input().clone();
    input["iterations"] = json!(saved.completed());
    input["root_only"] = json!(false);
    input["export_runout"] = json!(runout);
    let mut cfg = Config::deserialize(&input).map_err(|e| e.to_string())?;
    cfg.high_memory = profile == Profile::HighMemory;
    cfg.validate()?;
    // Reports and best responses are always computed on the host.
    cfg.backend = Backend::Cpu;
    run(&input, cfg, Some(saved), mode, progress)
}

fn run(
    input: &Value,
    cfg: Config,
    saved: Option<checkpoint::Saved<'_>>,
    mode: Mode,
    mut progress: impl FnMut(usize, usize, Option<&mut checkpoint::Frame<'_>>) -> bool,
) -> Result<(Value, Option<Viewer>), String> {
    let profile_only = !matches!(mode, Mode::Solve);
    let mut iterations = saved.as_ref().map_or(0, |s| s.completed());
    let unrecorded_goal = if profile_only {
        None
    } else {
        saved.as_ref().and_then(checkpoint::Saved::unrecorded_goal)
    };
    if !progress(iterations, cfg.iterations, None) {
        return Err("Cancelled".into());
    }
    let deck = Deck::new(&cfg)?;
    let mut builder = Builder {
        cfg: &cfg,
        deck: &deck,
        budget: Default::default(),
        progress: &mut |_, total| progress(iterations, total, None),
    };
    // Keep the absolute iteration number for optimizer schedules, progress,
    // validation and exports. Only the work charged to this run is incremental.
    let mut root = builder.build(iterations, unrecorded_goal.is_some())?;
    let budget = builder.budget;
    locks::apply(&cfg.locks, &deck, &mut root)?;
    let (mut curve, mut encoded) = match (saved, mode) {
        (Some(saved), Mode::Open(data)) => {
            let (curve, index) = saved.restore_indexed(&mut root, &cfg)?;
            (curve, index.map(|index| view::Encoded { data, index }))
        }
        (Some(saved), _) => (saved.restore(&mut root, &cfg)?, None),
        (None, _) => (Vec::new(), None),
    };
    if !progress(iterations, cfg.iterations, None) {
        return Err("Cancelled".into());
    }
    let threads = if cfg.board.len() == 5 { 1 } else { cfg.threads };
    let (report, boundaries) = std::thread::scope(|scope| -> Result<_, String> {
        let pool = Workers::new(scope, &deck, budget.depth, threads)?;
        let mut runner = Runner::new(&deck, budget.depth, &pool);
        if let Some(old_target) = unrecorded_goal {
            // Older archives without history store only the stop flag.
            // Recompute the actual gap before any training or GPU upload.
            let previous = runner.gap(&mut root);
            if !previous.is_finite() || previous > old_target {
                return Err("Checkpoint stop condition differs from its restored strategy".into());
            }
            if cfg.target_gap.is_none_or(|target| previous <= target) {
                return Err("Checkpoint already reached the requested target".into());
            }
        }
        let backend = if cfg.rake_bps != 0 {
            Backend::Cpu
        } else {
            cfg.backend
        };
        let mut gpu = cuda::Trainer::start(&deck, &root, backend, cfg.profile())?;
        let mut gpu_report = Value::Null;
        let mut gap = 0.0;
        while iterations < cfg.iterations {
            iterations += 1;
            let pass = Pass::training(iterations, cfg.algorithm);
            if let Some(gpu) = gpu.as_mut() {
                gpu.step(pass)?;
            } else {
                runner.run(&mut root, 0, pass);
                runner.run(&mut root, 1, pass);
            }
            // Reuse every target check. Without a target, sample at 25, 50, 100,
            // ... so the extra best-response passes grow only logarithmically.
            let scheduled = cfg.scheduled(iterations);
            let mut finished = iterations == cfg.iterations;
            let mut goal_met = false;
            if finished || scheduled {
                if let Some(g) = gpu.as_mut() {
                    g.sync(&mut root)?;
                }
                gap = runner.gap(&mut root);
                if cfg.collect_curve {
                    curve.push(json!({
                        "iterations":iterations,"gap":gap,"mean_gap_pct":50.0*gap/cfg.pot as f64
                    }));
                }
                goal_met = cfg.target_gap.is_some_and(|goal| gap <= goal);
                finished |= goal_met;
                // There will be no more training after the final readback.
                // Do not keep multi-GiB device allocations through a file
                // encode, paused final callback, or CPU strategy export.
                if finished {
                    if let Some(done) = gpu.take() {
                        gpu_report = done.info();
                    }
                }
            }
            let mut frame = checkpoint::Frame {
                browsing: None,
                profile: cfg.profile(),
                cell_count: budget.cells,
                input,
                root: &mut root,
                iterations,
                curve: &curve,
                node_count: budget.nodes,
                finished,
                goal_met: scheduled && goal_met,
                scheduled,
                gpu: if !scheduled && !finished {
                    gpu.as_mut()
                } else {
                    None
                },
            };
            if !progress(iterations, cfg.iterations, Some(&mut frame)) {
                return Err("Cancelled".into());
            }
            if finished {
                encoded = frame.browsing.take();
                break;
            }
        }
        if encoded.is_some() {
            runner.boundaries = view::Boundaries::prepare(&deck, &root, cfg.profile());
        }
        runner.projected = budget.projected;
        runner.output = vec![Value::Null; budget.exported_nodes];
        let ([oop_ev, ip_ev], response_gap) = runner.complete_profile(&mut root);
        if profile_only {
            gap = response_gap;
            if cfg.collect_curve && !cfg.scheduled(iterations) {
                curve.push(json!({
                    "iterations":iterations,"gap":gap,"mean_gap_pct":50.0*gap/cfg.pot as f64
                }));
            }
        } else {
            debug_assert_eq!(response_gap, gap);
        }
        let mut report = json!({
            "backend": if gpu_report.is_null() { "cpu" } else { "cuda" }, "gpu":gpu_report,
            "algorithm":cfg.algorithm,"lock_count":cfg.locks.len(),"threads":threads,
            "oop_ev":oop_ev,"ip_ev":ip_ev,"gap":gap,"iterations":iterations,
            "pairs":deck.pairs,"node_count":budget.nodes,"root_only":cfg.root_only,
            "mean_gap_pct":50.0*gap/cfg.pot as f64,
            "stop_reason":if cfg.scheduled(iterations) && cfg.target_gap.is_some_and(|goal|gap<=goal) {"target"} else {"iterations"}
        });
        runner.finish_report(&mut report);
        if cfg.rake_bps != 0 {
            report["rake_bps"] = json!(cfg.rake_bps);
            report["rake_cap"] = json!(cfg.rake_cap);
            report["expected_rake"] =
                json!((cfg.pot as f64 - oop_ev - ip_ev).clamp(0.0, cfg.rake_cap as f64));
        }
        report["strategy_cells"] = json!(budget.cells);
        report["accumulator_bytes"] = json!(budget.cells * std::mem::size_of::<tree::Cell>());
        report["exported_nodes"] = json!(budget.exported_nodes);
        if let Some(path) = &cfg.export_runout {
            report["export_runout"] = json!(path);
        }
        if cfg.collect_curve {
            report["curve"] = Value::Array(curve);
        }
        Ok((report, runner.boundaries))
    })?;
    let viewer = encoded
        .zip(boundaries)
        .map(|(encoded, boundaries)| Viewer::new(encoded, boundaries, deck, &report, cfg));
    Ok((report, viewer))
}
