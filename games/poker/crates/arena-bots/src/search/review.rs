//! Retrospective comparisons. Do not expose a sampled bot decision as an
//! answer key. Every entry is measured against the stack at this decision.
use super::{run, Method, Model, INTEGRATED_BOARDS};
use arena_core::Hand;
use serde_json::{json, Value};

/// Evaluate a decision on paired V2 simulations, without playing an action.
///
/// `include_to` contains up to eight exact street totals, including the
/// player's original raise when applicable. Inputs are validated before
/// deduplication. A raise committing the last chip appears as `all_in` at
/// `to = 0`. An all-in call is already covered by `call` and is not a raise.
/// `budget_ms` is 1..=2000, and `max_samples` is 1..=10000.
///
/// Only compare results marked `review_ready`. The `review_status` is
/// `ready` after eight completed comparisons, `insufficient_samples` for
/// fewer, or `range_unavailable` when the V2 fit could not be completed.
/// An intact line with no opponent decisions has `range_basis = uniform`.
/// Missing observations give `range_model = unavailable` and zero samples.
///
/// Rows always have `action`,
/// `to`, `visits`, `ev`, `se`, and `paired_se` (against `baseline`). For two
/// or more complete samples, `difference_se[j]` describes the paired error
/// of this row minus row j. `difference_loo[j]` gives the smallest and
/// largest such mean difference obtained by removing one whole sample.
/// This diagnostic measures sensitivity to individual simulated deals.
/// It provides no probability coverage guarantee. Each EV is measured in
/// chips relative to the acting seat's current stack. The recommendation
/// and frequency fields are null. Only complete comparisons count.
pub fn review_actions(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
    include_to: &[u64],
) -> Result<Value, String> {
    compare(
        hand,
        viewer,
        seed,
        budget_ms,
        max_samples,
        include_to,
        Method::Review,
    )
}

/// The same paired comparison, with within-hand model ranges and a breakdown
/// of how the simulated opponents responded to each exact candidate.
pub fn explain_actions(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
    include_to: &[u64],
) -> Result<Value, String> {
    compare(
        hand,
        viewer,
        seed,
        budget_ms,
        max_samples,
        include_to,
        Method::Explain,
    )
}

/// Discover integer raise totals on separate pilot deals. Freeze the selected
/// prices, then score them alongside the original menu using the same deals
/// as a non-optimizing review with this seed. The result is conditional on
/// taking an aggressive action, never a recommendation to raise.
pub fn review_sizing(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
    include_to: &[u64],
    explain: bool,
) -> Result<Value, String> {
    compare(
        hand,
        viewer,
        seed,
        budget_ms,
        max_samples,
        include_to,
        Method::Size { explain },
    )
}

/// Compare V2 with two alternative opponent call thresholds on the same
/// postflop deals. These are hypothetical continuations, not player profiles.
/// The baseline, sizing pilots, and the viewer's own continuation are unchanged.
/// `response_check` is present only on a ready review. Each `shift_se` measures
/// the paired change in stack EV from the base rule, in chips per outer deal.
#[allow(clippy::too_many_arguments)]
pub fn review_responses(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
    include_to: &[u64],
    explain: bool,
    optimize_sizes: bool,
) -> Result<Value, String> {
    if hand
        .decision(viewer)
        .ok_or("当前不是你的行动轮次")?
        .board
        .is_empty()
    {
        return Err("跟注门槛比较只适用于翻牌、转牌或河牌".into());
    }
    compare(
        hand,
        viewer,
        seed,
        budget_ms,
        max_samples,
        include_to,
        Method::Responses {
            explain,
            optimize_sizes,
        },
    )
}

fn compare(
    hand: &Hand,
    viewer: usize,
    seed: u64,
    budget_ms: u64,
    max_samples: usize,
    include_to: &[u64],
    mode: Method,
) -> Result<Value, String> {
    if include_to.len() > 8 {
        return Err("最多可比较 8 个自选下注或加注金额".into());
    }
    run(
        hand,
        viewer,
        seed,
        budget_ms,
        max_samples,
        Model {
            use_book: false,
            include_to,
            conditioned: mode,
        },
    )
}

pub(super) fn breakdown(
    root: &Hand,
    viewer: usize,
    model: &super::posterior::Marginals,
    responses: &super::response::Responses,
) -> Value {
    let public = root.view(viewer);
    let mut ranges = vec![];
    for (seat, row) in public["seats"].as_array().unwrap().iter().enumerate() {
        if seat == viewer || row["state"] == "folded" {
            continue;
        }
        let combos: Vec<_> = model
            .finish(seat)
            .into_iter()
            .map(|(cards, mass)| {
                let mut name = String::with_capacity(4);
                for c in cards.into_iter().rev() {
                    name.push(b"23456789TJQKA"[usize::from(c / 4)] as char);
                    name.push(b"cdhs"[usize::from(c % 4)] as char);
                }
                (name, mass)
            })
            .collect();
        ranges.push(json!({"seat":seat,"combos":combos}));
    }
    json!({"range_method":if model.exact() {"exact"} else {"conditional"},
        "ranges":ranges,"responses":responses.finish()})
}

pub(super) fn describe(out: &mut Value, root: &Hand, viewer: usize, fitted: bool, fallback: bool) {
    let line = root.observations();
    let basis = if !fitted {
        "unavailable"
    } else if line
        .as_ref()
        .is_some_and(|rows| rows.iter().any(|r| r.seat != viewer))
    {
        "public_actions"
    } else {
        // An intact but empty line has no evidence to weight any opponent.
        "uniform"
    };
    if !fitted {
        out["range_model"] = json!("unavailable");
        if line.is_none() {
            out["stop_reason"] = json!("missing_history");
        }
    }
    out["range_basis"] = json!(basis);
    out["requested_range_model"] = json!("conditioned_v2");
    out["review_ready"] = json!(fitted && !fallback);
    out["review_status"] = json!(if !fitted {
        "range_unavailable"
    } else if fallback {
        "insufficient_samples"
    } else {
        "ready"
    });
    for key in ["action", "to", "selected", "ev"] {
        out[key] = Value::Null;
    }
}

// The terminal value in V2 is an integer stack, or the average of eight
// integer settlements. Represent the observed results in eighths to avoid
// cancelling the largest draw against the sum during deletion. One deal
// contains <= 2^53-1 chips, hence pair differences fit i64 after scaling.
// A sum over 10,000 such differences can exceed i64.
#[derive(Clone, Copy)]
struct Extremes {
    low: i64,
    high: i64,
    sum: i128,
}

pub(super) struct Sensitivity(Vec<Vec<Extremes>>);

impl Sensitivity {
    pub(super) fn new(actions: usize) -> Self {
        let empty = Extremes {
            low: i64::MAX,
            high: i64::MIN,
            sum: 0,
        };
        Self((0..actions).map(|i| vec![empty; i]).collect())
    }

    pub(super) fn observe(&mut self, values: &[f64]) {
        let units = |x: f64| {
            let u = x * INTEGRATED_BOARDS as f64;
            debug_assert_eq!(u.fract(), 0.);
            u as i64
        };
        for (i, row) in self.0.iter_mut().enumerate() {
            let x = units(values[i]);
            for (j, stats) in row.iter_mut().enumerate() {
                let delta = x - units(values[j]);
                stats.low = stats.low.min(delta);
                stats.high = stats.high.max(delta);
                stats.sum += i128::from(delta);
            }
        }
    }

    pub(super) fn row(&self, i: usize, n: usize) -> Vec<[f64; 2]> {
        // With n completed deals and observed differences d, removing deal k
        // leaves (sum(d)-d[k])/(n-1). Its extrema occur at max(d) and min(d).
        debug_assert!(n >= 2);
        let denominator = ((n - 1) * INTEGRATED_BOARDS) as f64;
        (0..self.0.len())
            .map(|j| {
                if i == j {
                    return [0., 0.];
                }
                let b = self.0[i.max(j)][i.min(j)];
                let low = (b.sum - i128::from(b.high)) as f64 / denominator;
                let high = (b.sum - i128::from(b.low)) as f64 / denominator;
                if i > j {
                    [low, high]
                } else {
                    [-high, -low]
                }
            })
            .collect()
    }
}
