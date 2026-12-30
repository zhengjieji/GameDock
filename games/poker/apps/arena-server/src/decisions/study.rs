//! Follow a single public path, never a lookup by pot size or nearest bet.
//! Observations stop immediately before the current action. Only the actor's
//! two private cards are used and only at the destination.
use super::*;
use arena_core::{Decision, Hand, Observation};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Candidates {
    seq: u64,
    #[serde(default)]
    jobs: Vec<String>,
}
pub async fn studies(
    State(rooms): State<Directory>,
    Extension(user): Extension<User>,
    headers: HeaderMap,
    Input(q): Input<Candidates>,
) -> Reply {
    if q.jobs.len() > 32 || q.jobs.iter().any(|id| !valid_job(id)) {
        return Err(err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "最多提供 32 个有效任务号",
        ));
    }
    let (table, token) = auth(&rooms, &headers)?;
    let hand = {
        let room = table.data.lock().map_err(|_| unavailable())?;
        let me = actor(&room, token, &user, q.seq)?;
        room.search_hand(me, q.seq).map_err(invalid)?
    };
    let mut offered = vec![];
    if user.study() {
        if let Ok(spot) = Spot::new(&hand) {
            for job in jobs::table_options(user.username.as_deref(), &q.jobs)? {
                if let Ok(bound) = spot.bind(&job) {
                    offered.push(bound.summary);
                }
            }
        }
    }
    let room = table.data.lock().map_err(|_| unavailable())?;
    rooms.auth.recheck(auth::session(&headers))?;
    actor(&room, token, &user, q.seq)?;
    Ok(Json(json!({"seq":q.seq,"studies":offered})))
}

struct Spot<'a> {
    current: Decision<'a>,
    line: Arc<[Observation]>,
    seat: usize,
    button: usize,
    stacks: [u64; 2],
    board: Vec<Value>,
    hand: [String; 2],
}
struct Bound<'a> {
    summary: Value,
    actions: Vec<Value>,
    row: &'a Value,
    index: usize,
}
fn mismatch() -> Failure {
    invalid("求解结果中没有当前牌面或下注路线".into())
}
fn side(button: usize, seat: usize) -> &'static str {
    if button == seat {
        "ip"
    } else {
        "oop"
    }
}
fn follows(edge: &Value, past: &Observation, cap: u64) -> bool {
    let label = edge["label"].as_str().unwrap_or("");
    match past.action {
        "check" => label == "Check",
        "call" => label.starts_with("Call ") && edge["to"] == past.seats[past.seat].bet + past.call,
        // A live wager may include uncallable chips. In heads up the
        // solver can only put the smaller stack at risk.
        "raise_to" => {
            (label.starts_with("Bet ")
                || label.starts_with("Raise to ")
                || label.starts_with("All-in "))
                && edge["to"] == past.to.min(cap)
        }
        _ => false,
    }
}
fn command(edge: &Value, d: Decision<'_>) -> Result<(&'static str, u64), Failure> {
    let label = edge["label"].as_str().ok_or_else(mismatch)?;
    let to = edge["to"].as_u64().ok_or_else(mismatch)?;
    match label {
        "Check" if d.call == 0 => Ok(("check", 0)),
        "Fold" if d.call > 0 => Ok(("fold", 0)),
        _ if label.starts_with("Call ") && d.call > 0 && to == d.bet + d.call => Ok(("call", 0)),
        _ if label.starts_with("Bet ")
            || label.starts_with("Raise to ")
            || label.starts_with("All-in ") =>
        {
            if d.full_raise
                .is_some_and(|(min, max)| (min..=max).contains(&to))
            {
                Ok(("raise_to", to))
            } else if d.all_in && to == d.bet + d.stack && to > d.bet + d.call {
                Ok(("all_in", 0))
            } else {
                Err(invalid("求解结果中有本桌不允许的下注金额".into()))
            }
        }
        _ => Err(mismatch()),
    }
}
impl<'a> Spot<'a> {
    fn new(hand: &'a Hand) -> Result<Self, Failure> {
        let seat = hand.actor().ok_or_else(unavailable)?;
        let current = hand.decision(seat).ok_or_else(unavailable)?;
        let line = hand.observations().ok_or_else(mismatch)?;
        let first = line.first().ok_or_else(mismatch)?;
        if first.seats.len() != 2 || current.board.len() < 3 {
            return Err(invalid(
                "仅支持从发牌时就只有两人的牌局，且须在翻牌后匹配求解结果".into(),
            ));
        }
        let view = hand.policy_view(seat);
        let cards = &view["seats"][seat]["cards"];
        let hand = [
            cards[0].as_str().ok_or_else(mismatch)?.to_owned(),
            cards[1].as_str().ok_or_else(mismatch)?.to_owned(),
        ];
        let stacks = [hand_stack(&view, 0)?, hand_stack(&view, 1)?];
        Ok(Self {
            current,
            button: first.button,
            line,
            seat,
            stacks,
            board: view["board"].as_array().ok_or_else(mismatch)?.clone(),
            hand,
        })
    }
    fn bind<'b>(&self, job: &'b jobs::Study) -> Result<Bound<'b>, Failure> {
        let result = &job.result;
        let stakes = self.line[0].stakes;
        if result["rake_bps"].as_u64().unwrap_or(0) != stakes.rake_bps
            || (stakes.rake_bps != 0 && result["rake_cap"] != stakes.rake_cap)
        {
            return Err(invalid("求解时的抽水比例或封顶与牌桌不同".into()));
        }
        let nodes = result["nodes"].as_array().ok_or_else(mismatch)?;
        let root = nodes.first().ok_or_else(mismatch)?;
        let len = root["board"].as_array().ok_or_else(mismatch)?.len();
        if !(3..=self.board.len()).contains(&len) || root["actor"] != "oop" {
            return Err(mismatch());
        }
        let mut line = self.line.iter().filter(|o| o.board_len >= len).peekable();
        let stacks = match line.peek() {
            Some(o) if o.board_len == len => [o.seats[0].stack, o.seats[1].stack],
            None if len == self.board.len() => self.stacks,
            _ => return Err(mismatch()),
        };
        if stacks[0].min(stacks[1]) != job.stack || self.current.bb != job.bb {
            return Err(invalid("求解起点的有效筹码或最小下注与牌桌不同".into()));
        }
        let mut n = root;
        while let Some(o) = line.next() {
            if n["pot"] != o.pot
                || n["actor"] != side(self.button, o.seat)
                || n["board"].as_array().map(Vec::as_slice) != self.board.get(..o.board_len)
            {
                return Err(mismatch());
            }
            let cap = o
                .seats
                .iter()
                .map(|s| s.stack + s.bet)
                .min()
                .ok_or_else(mismatch)?;
            let a = n["actions"]
                .as_array()
                .ok_or_else(mismatch)?
                .iter()
                .find(|e| follows(e, o, cap))
                .ok_or_else(mismatch)?;
            let next_len = line.peek().map_or(self.board.len(), |next| next.board_len);
            let child = if next_len == o.board_len {
                &a["child"]
            } else {
                let card = self.board.get(o.board_len).ok_or_else(mismatch)?;
                let deal = a["runouts"]
                    .as_array()
                    .ok_or_else(mismatch)?
                    .iter()
                    .find(|r| r["card"] == *card)
                    .ok_or_else(mismatch)?;
                &deal["child"]
            };
            n = nodes
                .get(child.as_u64().ok_or_else(mismatch)? as usize)
                .ok_or_else(mismatch)?;
        }
        let d = self.current;
        let invested = stacks[self.seat]
            .checked_sub(d.stack)
            .ok_or_else(mismatch)?;
        let other_paid = stacks[1 - self.seat]
            .checked_sub(self.stacks[1 - self.seat])
            .ok_or_else(mismatch)?;
        let unmatched = other_paid.saturating_sub(job.stack);
        let pot = d.pot.checked_sub(unmatched).ok_or_else(mismatch)?;
        if n["actor"] != side(self.button, self.seat)
            || n["pot"] != pot
            || n["board"].as_array() != Some(&self.board)
        {
            return Err(mismatch());
        }
        let [a, b] = &self.hand;
        let pair = format!("{a}{b}");
        let reverse = format!("{b}{a}");
        let (index, row) = n["combos"]
            .as_array()
            .ok_or_else(mismatch)?
            .iter()
            .enumerate()
            .find(|(_, v)| v["combo"] == pair || v["combo"] == reverse)
            .ok_or_else(|| invalid("你的底牌不在当前行动位置的求解范围内".into()))?;
        if row["reach"].as_f64().is_none_or(|x| x <= 0.) {
            return Err(invalid(
                "按这份策略，你的手牌不可能走到当前决策，无法使用该策略".into(),
            ));
        }
        let mut actions = vec![];
        let mut total = 0.;
        for (i, edge) in n["actions"]
            .as_array()
            .ok_or_else(mismatch)?
            .iter()
            .enumerate()
        {
            let (action, to) = command(edge, d)?;
            let frequency = row["strategy"][i]
                .as_f64()
                .filter(|v| *v >= 0.)
                .ok_or_else(mismatch)?;
            total += frequency;
            let raw = row["action_ev"][i].as_f64().ok_or_else(mismatch)?;
            actions.push(
                json!({"action":action,"to":to,"frequency":frequency,"root_ev":raw,
                                "ev":raw+invested as f64,"visits":null,"se":null}),
            );
        }
        if (total - 1.).abs() > 1e-8 {
            return Err(mismatch());
        }
        let summary = json!({"job":job.id,"node":n["id"],"source_id":n.get("source_id").unwrap_or(&n["id"]),
            "actor":n["actor"],"board":n["board"],"root_board":root["board"],"root_pot":root["pot"],
            "pot":pot,"unmatched":unmatched,"stack":job.stack,"invested":invested,
            "algorithm":result["algorithm"],"iterations":result["iterations"],"lock_count":result["lock_count"],
            "mean_gap_pct":result["mean_gap_pct"],"action_count":actions.len()});
        Ok(Bound {
            summary,
            actions,
            row,
            index,
        })
    }
}
fn hand_stack(view: &Value, seat: usize) -> Result<u64, Failure> {
    view["seats"][seat]["stack"].as_u64().ok_or_else(mismatch)
}

pub(super) fn policy(hand: &Hand, job: jobs::Study) -> Result<Value, Failure> {
    let spot = Spot::new(hand)?;
    let Bound {
        mut summary,
        actions,
        index,
        row,
    } = spot.bind(&job)?;
    let result = &job.result;
    let quality = match spot.board.len() {
        3 => "flop_quality",
        4 => "turn_quality",
        _ => "river_quality",
    };
    let info = &result[quality][summary["node"].to_string()];
    let extra = &info["rows"][index];
    summary["locked"] = row["locked"].clone();
    summary["own_path"] = extra[1].clone();
    summary["local_mean_gap_pct"] = json!(info["oop_gain"]
        .as_f64()
        .zip(info["ip_gain"].as_f64())
        .map(|(a, b)| 50. * (a + b) / summary["pot"].as_f64().unwrap()));
    summary["continuation_shift"] = json!(extra.as_array().and_then(|values| values
        .iter()
        .skip(2)
        .zip(&actions)
        .map(|(v, a)| v.as_f64().unwrap() - a["root_ev"].as_f64().unwrap())
        .reduce(f64::max)));
    let draw = OsRng.gen::<f64>();
    let mut total = 0.;
    let selected = actions
        .iter()
        .position(|a| {
            total += a["frequency"].as_f64().unwrap();
            draw < total
        })
        .or_else(|| {
            actions
                .iter()
                .rposition(|a| a["frequency"].as_f64().unwrap() > 0.)
        })
        .ok_or_else(mismatch)?;
    Ok(
        json!({"action":actions[selected]["action"],"to":actions[selected]["to"],"selected":selected,
        "actions":actions,"samples":0,"fallback":false,"source":"study","gap":result["gap"],
        "algorithm":result["algorithm"],"lock_count":result["lock_count"],"study":summary,
        "iterations":result["iterations"],"stop_reason":"matched_study"}),
    )
}
