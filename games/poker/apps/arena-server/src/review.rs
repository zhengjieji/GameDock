//! Offline study. The only deal information allowed here is the public prefix
//! and the acting player's holding. Never look up a table or a real deck.
use super::{study_queue::StudyQueue, Directory, HeaderMap, Input, Reply, State};
use arena_core::{Hand, Stakes, StudyAction};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Move {
    seat: usize,
    street: String,
    action: String,
    to: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Review {
    stacks: Vec<u64>,
    button: usize,
    sb: u64,
    bb: u64,
    ante: u64,
    rake_bps: u64,
    rake_cap: u64,
    viewer: usize,
    hole: [String; 2],
    board: Vec<String>,
    history: Vec<Move>,
    #[serde(default)]
    include_to: Vec<u64>,
    #[serde(default)]
    explain: bool,
    #[serde(default)]
    stress: bool,
    #[serde(default)]
    adaptive: bool,
    #[serde(default)]
    robust: bool,
    #[serde(default)]
    branch_check: bool,
    #[serde(default)]
    response_check: bool,
    #[serde(default, deserialize_with = "read_present")]
    training_seed: Option<u64>,
    #[serde(default, deserialize_with = "read_present")]
    range_samples: Option<usize>,
    #[serde(default)]
    optimize_sizes: bool,
    #[serde(default = "budget")]
    budget_ms: u64,
    #[serde(default = "samples")]
    max_samples: usize,
    #[serde(default = "seed")]
    seed: u64,
}

fn read_present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

fn budget() -> u64 {
    1500
}
fn samples() -> usize {
    2000
}
fn seed() -> u64 {
    20261226
}

fn card(code: &str) -> Result<u8, String> {
    let [rank, suit] = code.as_bytes() else {
        return Err("请用两个字符表示一张牌，例如 As".into());
    };
    let r = b"23456789TJQKA"
        .iter()
        .position(|v| v == rank)
        .ok_or("无效的点数")?;
    let s = b"cdhs".iter().position(|v| v == suit).ok_or("无效的花色")?;
    Ok((4 * r + s) as u8)
}

fn compare(q: Review) -> Result<Value, String> {
    if q.response_check
        && (!matches!(q.board.len(), 3..=5)
            || q.stress
            || q.adaptive
            || q.robust
            || q.branch_check
            || q.training_seed.is_some()
            || q.range_samples.is_some())
    {
        return Err("跟注门槛对照只支持翻后复盘，不能混用翻前训练、范围或全压分析选项".into());
    }
    if q.branch_check && !q.robust {
        return Err("换应对模型需要同时开启 robust".into());
    }
    if q.robust
        && (!q.adaptive
            || !q.board.is_empty()
            || q.range_samples.is_some()
            || q.stress
            || q.optimize_sizes)
    {
        return Err(
            "换策略比较只支持开启 adaptive 的翻前复盘，不能同时估计范围、复核全压或搜索其他金额"
                .into(),
        );
    }
    if let Some(n) = q.range_samples {
        if !matches!(n, 256 | 1024 | 4096)
            || !q.board.is_empty()
            || !q.adaptive
            || q.stress
            || q.optimize_sizes
        {
            return Err("整张范围估值仅支持启用 adaptive 的翻前复盘，每类 256、1024 或 4096 组，不能同时复核全压或优化下注额".into());
        }
    }
    if q.seed > (1_u64 << 53) - 1
        || q.training_seed.is_some_and(|s| !q.adaptive || s >= 1 << 53)
        || q.history.len() > 256
        || q.include_to.len() > 8
        || !matches!(q.board.len(), 0 | 3 | 4 | 5)
        || !(2..=9).contains(&q.stacks.len())
        || [q.sb, q.bb, q.ante, q.rake_cap]
            .into_iter()
            .any(|v| v > 1_000_000_000)
        || !(1..=2000).contains(&q.budget_ms)
        || !(1..=10_000).contains(&q.max_samples)
    {
        return Err("不支持该牌谱或计算参数".into());
    }
    let stakes = Stakes {
        sb: q.sb,
        bb: q.bb,
        ante: q.ante,
        rake_bps: q.rake_bps,
        rake_cap: q.rake_cap,
    };
    let board = q
        .board
        .iter()
        .map(|c| card(c))
        .collect::<Result<Vec<_>, _>>()?;
    let hole = [card(&q.hole[0])?, card(&q.hole[1])?];
    let history = q
        .history
        .iter()
        .map(|m| StudyAction {
            seat: m.seat,
            action: m.action.clone(),
            to: m.to,
        })
        .collect::<Vec<_>>();
    let hand = Hand::from_study(q.stacks, q.button, stakes, q.viewer, hole, &board, &history)?;
    let observed = hand.observations().ok_or("无法核对完整行动")?;
    if observed.len() != q.history.len()
        || observed.iter().zip(&q.history).any(|(o, m)| {
            let street = match o.board_len {
                0 => "preflop",
                3 => "flop",
                4 => "turn",
                5 => "river",
                _ => "invalid",
            };
            o.seat != m.seat || m.street != street
        })
    {
        return Err("行动顺序与街次不一致".into());
    }
    let state = hand.view(q.viewer);
    let seats = state["seats"]
        .as_array()
        .ok_or("缺少座位")?
        .iter()
        .map(|s| {
            json!({
                "stack":s["stack"],"bet":s["bet"],"paid":s["paid"],"state":s["state"]
            })
        })
        .collect::<Vec<_>>();
    let stress = q.stress && board.is_empty() && state["legal"]["all_in"] == true;
    let mut result = if q.response_check {
        arena_bots::review_responses(
            &hand,
            q.viewer,
            q.seed,
            q.budget_ms,
            q.max_samples,
            &q.include_to,
            q.explain,
            q.optimize_sizes,
        )?
    } else if q.optimize_sizes {
        arena_bots::review_sizing(
            &hand,
            q.viewer,
            q.seed,
            q.budget_ms,
            q.max_samples,
            &q.include_to,
            q.explain || stress,
        )?
    } else {
        let run = if q.explain || stress {
            arena_bots::explain_actions
        } else {
            arena_bots::review_actions
        };
        run(
            &hand,
            q.viewer,
            q.seed,
            q.budget_ms,
            q.max_samples,
            &q.include_to,
        )?
    };
    // Recommendation probabilities in table search describe that bot's
    // randomization, not action frequencies from a multiplayer equilibrium.
    let mut actions = Vec::new();
    if result["review_ready"] == true {
        for a in result["actions"].as_array().ok_or("无可比较行动")? {
            actions.push(
                json!({"action":a["action"],"to":a["to"],"ev":a["ev"],"se":a["se"],
                "difference_se":a["difference_se"],"difference_loo":a["difference_loo"]}),
            );
        }
    }
    let mut reply = json!({
        "method":"paired_rollout","review_ready":result["review_ready"],"review_status":result["review_status"],
        "range_model":result["range_model"],"range_basis":result["range_basis"],
        "samples":result["samples"],"seed":q.seed,"elapsed_ms":result["elapsed_ms"],
        "stop_reason":result["stop_reason"],"actions":actions,
        "position":{"actor":state["actor"],"board":state["board"],"street":state["street"],
            "pot":state["pot"],"seats":seats,"legal":state["legal"]}
    });
    if q.robust {
        if result["review_ready"] != true {
            return Err("基础复盘样本不足，无法比较策略，请提高样本上限或时限".into());
        }
        let seed = q.training_seed.unwrap_or(q.seed);
        reply["adaptive"] = strategy_engine::adaptive_preflop_with_training_seed(
            &hand,
            q.viewer,
            q.seed,
            seed,
            q.max_samples,
            &actions,
        )?;
        let (ordinary, branch) = strategy_engine::compare_preflop_responses(
            &hand,
            q.viewer,
            q.seed,
            seed,
            &actions,
            q.branch_check,
        )?;
        reply["robust"] = ordinary;
        if let Some(check) = branch {
            reply["branch_check"] = check;
        }
    } else if let Some(n) = q.range_samples {
        if result["review_ready"] != true {
            return Err("基础复盘样本不足，无法估计完整范围，请提高样本上限或时限".into());
        }
        let (report, matrix) = strategy_engine::adaptive_preflop_with_range(
            &hand,
            q.viewer,
            q.seed,
            q.training_seed.unwrap_or(q.seed),
            q.max_samples,
            &actions,
            n,
        )?;
        reply["adaptive"] = report;
        reply["range_eval"] = matrix;
    } else if board.is_empty() && result["review_ready"] == true {
        let check = stress && actions.iter().any(|m| m["action"] == "all_in");
        let checks = strategy_engine::preflop_checks(
            &hand,
            q.viewer,
            q.seed,
            q.max_samples,
            &actions,
            q.adaptive.then_some(q.training_seed.unwrap_or(q.seed)),
            check.then_some(&result),
        );
        match checks.adaptive {
            Some(Ok(report)) => reply["adaptive"] = report,
            Some(Err(e)) => reply["adaptive_error"] = Value::String(e),
            None => {}
        }
        match checks.shove {
            Some(Ok(report)) => reply["jam_check"] = report,
            Some(Err(e)) => reply["jam_check_error"] = Value::String(e),
            None => {}
        }
    }
    if q.explain {
        if let Some(detail) = result.get_mut("explanation") {
            reply["explanation"] = detail.take();
        }
    }
    if q.response_check && reply["review_ready"] == true {
        reply["response_check"] = result
            .get_mut("response_check")
            .filter(|v| v.is_object())
            .ok_or("未完成跟注门槛对照")?
            .take();
    }
    if let Some(plan) = result.get_mut("sizing") {
        reply["sizing"] = plan.take();
    }
    Ok(reply)
}

static QUEUE: StudyQueue = StudyQueue::new();

pub async fn range_equity(
    State(service): State<Directory>,
    headers: HeaderMap,
    Input(q): Input<postflop_solver::equity::Request>,
) -> Reply {
    QUEUE
        .run(service, headers, move || {
            postflop_solver::equity::analyze(q)
        })
        .await
}

pub async fn call_equity(
    State(service): State<Directory>,
    headers: HeaderMap,
    Input(q): Input<Value>,
) -> Reply {
    QUEUE
        .run(service, headers, move || {
            strategy_engine::call_equity::solve(&q)
        })
        .await
}

pub async fn review(
    State(service): State<Directory>,
    headers: HeaderMap,
    Input(q): Input<Review>,
) -> Reply {
    QUEUE.run(service, headers, move || compare(q)).await
}
