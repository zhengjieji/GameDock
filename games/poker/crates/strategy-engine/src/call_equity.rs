//! Call vs fold after the last bet. The public history and the caller's two
//! cards are the only evidence. Never condition on a revealed showdown.
use super::{call_ranges::parse_range, parse, showdown::layers};
use arena_core::{Hand, Stakes, StudyAction};
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Instant;

mod engine;

type Row = Vec<([u8; 2], f64)>;
const MAX_SEED: u64 = (1 << 53) - 1;
const MAX_AMOUNT: u64 = 10_000_000_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    scenario: Option<Scenario>,
    position: Option<Position>,
    model: String,
    ranges: Vec<Option<String>>,
    #[serde(default = "samples")]
    samples: usize,
    #[serde(default = "seed")]
    seed: u64,
}
fn seed() -> u64 {
    42
}
fn samples() -> usize {
    32768
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Seat {
    paid: u64,
    folded: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Scenario {
    button: usize,
    viewer: usize,
    hole: [String; 2],
    board: Vec<String>,
    call_add: u64,
    seats: Vec<Seat>,
    rake_bps: u64,
    rake_cap: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Move {
    street: String,
    seat: usize,
    action: String,
    to: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Position {
    button: usize,
    viewer: usize,
    hole: [String; 2],
    board: Vec<String>,
    stacks: Vec<u64>,
    sb: u64,
    bb: u64,
    ante: u64,
    rake_bps: u64,
    rake_cap: u64,
    history: Vec<Move>,
}

fn cards(hole: &[String; 2], board: &[String]) -> Result<([u8; 2], Vec<u8>, u64), String> {
    if !matches!(board.len(), 0 | 3..=5) {
        return Err("公共牌须为 0、3、4 或 5 张".into());
    }
    let mut used = 0u64;
    let mut take = |s: &String| {
        let c = parse(s.as_bytes())?;
        if used & (1 << c) != 0 {
            return Err(String::from("你的手牌和公共牌中有重复的牌"));
        }
        used |= 1 << c;
        Ok(c)
    };
    Ok((
        [take(&hole[0])?, take(&hole[1])?],
        board.iter().map(&mut take).collect::<Result<_, String>>()?,
        used,
    ))
}

fn replay(p: Position, conditioned: bool) -> Result<(Scenario, Vec<Row>), String> {
    if !(2..=9).contains(&p.stacks.len())
        || p.history.len() > 256
        || [p.sb, p.bb, p.ante, p.rake_bps, p.rake_cap]
            .iter()
            .any(|&v| v > 1_000_000_000)
    {
        return Err("牌谱人数、盲注或历史长度超出限制".into());
    }
    let (hole, board, _) = cards(&p.hole, &p.board)?;
    let stakes = Stakes {
        sb: p.sb,
        bb: p.bb,
        ante: p.ante,
        rake_bps: p.rake_bps,
        rake_cap: p.rake_cap,
    };
    let actions = p
        .history
        .iter()
        .map(|m| StudyAction {
            seat: m.seat,
            action: m.action.clone(),
            to: m.to,
        })
        .collect::<Vec<_>>();
    let hand = Hand::from_study(p.stacks, p.button, stakes, p.viewer, hole, &board, &actions)?;
    let observations = hand.observations().ok_or("请使用能核对完整行动的牌谱")?;
    if observations.len() != p.history.len()
        || observations.iter().zip(&p.history).any(|(a, b)| {
            let street = match a.board_len {
                0 => "preflop",
                3 => "flop",
                4 => "turn",
                5 => "river",
                _ => return true,
            };
            a.seat != b.seat || street != b.street
        })
    {
        return Err("牌谱中的行动座位或街次不符".into());
    }
    if !hand.call_ends_betting(p.viewer) {
        return Err("跟注后仍有人可以行动，或当前无需跟注，请使用完整行动复盘".into());
    }
    let view = hand.view(p.viewer);
    let seats = view["seats"]
        .as_array()
        .ok_or("缺少座位")?
        .iter()
        .map(|s| {
            Ok(Seat {
                paid: s["paid"].as_u64().ok_or("缺少已投筹码")?,
                folded: s["state"] == "folded",
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    let defaults = if conditioned {
        arena_bots::review_ranges(&hand, p.viewer)?
    } else {
        vec![Vec::new(); seats.len()]
    };
    Ok((
        Scenario {
            button: p.button,
            viewer: p.viewer,
            hole: p.hole,
            board: p.board,
            call_add: hand.decision(p.viewer).ok_or("还没轮到你行动")?.call,
            seats,
            rake_bps: p.rake_bps,
            rake_cap: p.rake_cap,
        },
        defaults,
    ))
}

fn check_shape(input: &Value) -> Result<(), String> {
    for (name, field) in [("scenario", "seats"), ("position", "history")] {
        if let Some(v) = input.get(name) {
            if !v.is_object()
                || !v
                    .get(field)
                    .and_then(Value::as_array)
                    .is_some_and(|a| a.iter().all(Value::is_object))
            {
                return Err("请提供一个完整的场景对象或复盘对象".into());
            }
        }
    }
    if !input.is_object() {
        return Err("请提供对象".into());
    }
    Ok(())
}

/// Estimate or enumerate the caller's chip EV with an explicit range model.
/// The exact route and Monte Carlo route represent the same conditional law.
pub fn solve(input: &Value) -> Result<Value, String> {
    let start = Instant::now();
    check_shape(input)?;
    let q = Request::deserialize(input).map_err(|e| e.to_string())?;
    if !matches!(q.samples, 32768 | 131072)
        || q.seed > MAX_SEED
        || !matches!(q.model.as_str(), "uniform" | "conditioned_v2")
    {
        return Err(
            "模型须为 uniform 或 conditioned_v2，样本数 32768 或 131072，种子须为安全整数".into(),
        );
    }
    let (s, defaults) = match (q.scenario, q.position) {
        (Some(s), None) if q.model == "uniform" => {
            let rows = vec![Vec::new(); s.seats.len()];
            (s, rows)
        }
        (None, Some(p)) => replay(p, q.model == "conditioned_v2")?,
        _ => {
            return Err(
                "请选择手动设置或导入复盘局面。手动设置时，请选择 uniform 或填写自定义范围".into(),
            )
        }
    };
    let n = s.seats.len();
    if !(2..=9).contains(&n)
        || q.ranges.len() != n
        || s.button >= n
        || s.viewer >= n
        || s.seats[s.viewer].folded
        || s.rake_bps > 10000
        || s.rake_cap > 1_000_000_000
        || s.rake_bps > 0 && s.rake_cap == 0
    {
        return Err("请检查座位、庄位、范围数量和抽水设置".into());
    }
    let (hole, board, blocked) = cards(&s.hole, &s.board)?;
    let mut paid = s
        .seats
        .iter()
        .map(|p| (p.paid, !p.folded))
        .collect::<Vec<_>>();
    let max_other = paid
        .iter()
        .enumerate()
        .filter(|(i, p)| *i != s.viewer && p.1)
        .map(|(_, p)| p.0)
        .max()
        .unwrap_or(0);
    if s.call_add == 0
        || s.call_add > max_other.saturating_sub(paid[s.viewer].0)
        || paid.iter().any(|p| p.0 > MAX_AMOUNT || p.0 > max_other)
    {
        return Err(
            "跟注金额须大于零。跟注后，你的累计投入不能超过未弃牌对手的最高投入。请核对各家的投入金额".into(),
        );
    }
    paid[s.viewer].0 += s.call_add;
    if paid.iter().any(|&(p, live)| live && p == 0) {
        return Err("跟注后，每位未弃牌玩家的累计投入都须大于零".into());
    }
    // A covered call can leave the bettor with unmatched chips, but a
    // shorter caller may still be excluded from an already matched side pot.
    let top = paid.iter().position(|p| p.0 == max_other).unwrap();
    let second = paid
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != top)
        .map(|(_, p)| p.0)
        .max()
        .unwrap();
    paid[top].0 = second;
    let refund = max_other - second;
    let pots = layers(&paid, s.rake_bps, s.rake_cap);
    let mut ranges = vec![];
    let mut rows = vec![];
    for (i, ((seat, text), posterior)) in s.seats.iter().zip(&q.ranges).zip(defaults).enumerate() {
        if text.is_some() && (seat.folded || i == s.viewer) {
            return Err("你和已弃牌玩家的手牌范围须设为 null".into());
        }
        if i == s.viewer {
            ranges.push(json!({"source":"viewer","folded":false,"combos":1}));
            continue;
        }
        let (source, row) = if let Some(t) = text {
            if t.len() > 24000 {
                return Err("单席范围不可超过 24000 字节".into());
            }
            (
                "custom",
                parse_range(t, blocked).map_err(|e| format!("{} 号位：{}", i + 1, e))?,
            )
        } else if !posterior.is_empty() {
            ("conditioned_v2", posterior)
        } else {
            ("uniform", parse_range("*", blocked)?)
        };
        ranges.push(json!({"source":source,"folded":seat.folded,"combos":row.len()}));
        // A folded hand with no private information has a constant number
        // of completions left for any legal board. V2 folds carry evidence.
        if !seat.folded || source == "conditioned_v2" {
            rows.push(engine::Range::new(i, seat.folded, row));
        }
    }
    let mut r = engine::compute(
        engine::Input {
            hole,
            board,
            blocked,
            viewer: s.viewer,
            button: s.button,
            n,
            rows,
            pots,
            cost: s.call_add,
        },
        q.samples,
        q.seed,
    )?;
    r["model"] = json!(q.model);
    r["ranges"] = json!(ranges);
    r["seed"] = json!(q.seed);
    r["refund"] = json!(refund);
    r["elapsed_ms"] = json!(start.elapsed().as_secs_f64() * 1000.);
    Ok(r)
}
