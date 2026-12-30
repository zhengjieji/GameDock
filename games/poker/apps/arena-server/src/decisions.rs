//! Advice for a single authenticated actor on the built-in training table.
//! Never hold a room lock while waiting for a worker or performing a search.
use super::*;
use serde::{Deserialize, Serialize};
use std::time::Duration;

type Failure = (StatusCode, Json<Value>);

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Turn {
    seq: u64,
    results: HashMap<String, (Query, Value)>,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum RangeModel {
    LegacyV1,
    ConditionedV1,
    ConditionedV2,
    ConditionedV3,
}

fn requested_model<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<RangeModel>, D::Error> {
    // The wire format allows only a string, never an externally tagged object.
    let name = String::deserialize(d)?;
    RangeModel::deserialize(serde::de::value::StringDeserializer::new(name)).map(Some)
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Query {
    decision_id: String,
    seq: u64,
    #[serde(default = "budget")]
    budget_ms: u64,
    #[serde(default = "samples")]
    max_samples: usize,
    #[serde(default)]
    use_book: bool,
    #[serde(default)]
    conditioned: bool,
    #[serde(
        default,
        deserialize_with = "requested_model",
        skip_serializing_if = "Option::is_none"
    )]
    range_model: Option<RangeModel>,
    #[serde(
        default,
        deserialize_with = "requested_total",
        skip_serializing_if = "Option::is_none"
    )]
    include_to: Option<u64>,
    // Explicit selection. No nearest-neighbour or automatic previous-job reuse.
    job: Option<String>,
}
// The field can be omitted. A present value must be a positive integer,
// even when the request is an idempotent retry of a cached decision.
fn requested_total<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    std::num::NonZeroU64::deserialize(d).map(|n| Some(n.get()))
}
fn budget() -> u64 {
    100
}
fn samples() -> usize {
    1000
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Apply {
    seq: u64,
    decision_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BuyIn {
    sb: u64,
    bb: u64,
    min_buy_in: u64,
    max_buy_in: u64,
    buy_in: u64,
}
pub async fn buy_in(Input(b): Input<BuyIn>) -> Reply {
    if b.sb == 0
        || b.sb > b.bb
        || b.bb > b.min_buy_in
        || b.min_buy_in > b.max_buy_in
        || b.max_buy_in > 1_000_000_000
        || b.buy_in > 1_000_000_000
    {
        return Err(err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "无效的盲注或买入范围",
        ));
    }
    Ok(Json(
        json!({"allowed":(b.min_buy_in..=b.max_buy_in).contains(&b.buy_in),
      "depth_bb":b.buy_in as f64 / b.bb as f64, "buy_in":b.buy_in}),
    ))
}

fn auth<'a>(directory: &Directory, headers: &'a HeaderMap) -> Result<(Shared, &'a str), Failure> {
    let code = headers
        .get("x-room")
        .and_then(|s| s.to_str().ok())
        .unwrap_or("");
    let token = headers
        .get("x-token")
        .and_then(|s| s.to_str().ok())
        .unwrap_or("");
    Ok((find(directory, code)?, token))
}
fn actor(room: &Room, token: &str, user: &User, seq: u64) -> Result<usize, Failure> {
    let me = room
        .identify(token, user.username.as_deref())
        .ok_or_else(|| err(StatusCode::UNAUTHORIZED, "席位已失效"))?;
    room.search_auth(me, seq).map_err(invalid)?;
    Ok(me)
}
fn expired() -> Failure {
    err(
        StatusCode::REQUEST_TIMEOUT,
        "本次决策的计算时间已用完，请确认是否仍轮到你行动",
    )
}

mod online;
mod study;
mod timing;
pub use study::studies;
use timing::Clock;

fn valid_job(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

const SEARCH_SLOTS: usize = 16;
pub async fn suggest(
    State(rooms): State<Directory>,
    Extension(user): Extension<User>,
    headers: HeaderMap,
    Input(q): Input<Query>,
) -> Response {
    let mut clock = Clock::start();
    match admit(rooms, user, headers, q, &mut clock).await {
        Ok(response) => response,
        Err(error) => clock.finish(Err(error)),
    }
}

async fn admit(
    rooms: Directory,
    user: User,
    headers: HeaderMap,
    q: Query,
    clock: &mut Clock,
) -> Result<Response, Failure> {
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(SEARCH_SLOTS);
    if q.decision_id.is_empty()
        || q.decision_id.len() > 64
        || !q
            .decision_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        || !(2..=2000).contains(&q.budget_ms)
        || !(1..=10000).contains(&q.max_samples)
        || q.job.as_ref().is_some_and(|id| !valid_job(id))
    {
        return Err(err(
            StatusCode::UNPROCESSABLE_ENTITY,
            "请检查决策 ID、任务号、预算和采样数",
        ));
    }
    if q.use_book && q.job.is_some() {
        return Err(invalid("请只选择牌谱或求解任务之一".into()));
    }
    if q.range_model.is_some() && q.conditioned {
        return Err(invalid("只需指定一种范围模型".into()));
    }
    if (q.conditioned || q.range_model.is_some()) && q.job.is_some() {
        return Err(invalid("求解任务使用固定范围，无法同时推断对手范围".into()));
    }
    if q.include_to.is_some() && q.job.is_some() {
        return Err(invalid("指定求解任务时无法增加树外下注额".into()));
    }
    let (table, token) = auth(&rooms, &headers)?;
    {
        let room = table.data.lock().map_err(|_| unavailable())?;
        actor(&room, token, &user, q.seq)?;
    }
    let budget = Duration::from_millis(q.budget_ms);
    let _advice = tokio::time::timeout(
        budget.saturating_sub(clock.elapsed()),
        table.advice.clone().lock_owned(),
    )
    .await
    .map_err(|_| expired())?;
    let mut hand = {
        let room = table.data.lock().map_err(|_| unavailable())?;
        rooms.auth.recheck(auth::session(&headers))?;
        let me = actor(&room, token, &user, q.seq)?;
        if clock.elapsed() >= budget {
            return Err(expired());
        }
        let turn = &room.advice;
        if let Some((prior, v)) = turn.results.get(&q.decision_id) {
            if prior != &q {
                return Err(invalid("同一决策 ID 的参数不能改变".into()));
            }
            return Ok(clock.finish(Ok(Json(v.clone()))));
        }
        if turn.results.len() >= 8 {
            return Err(err(StatusCode::TOO_MANY_REQUESTS, "本轮训练次数已达上限"));
        }
        room.search_hand(me, q.seq).map_err(invalid)?
    };
    let a = hand.actor().ok_or_else(unavailable)?;
    if matches!(q.range_model, Some(RangeModel::ConditionedV3))
        && !hand.decision(a).ok_or_else(unavailable)?.board.is_empty()
    {
        return Err(invalid("V3 实验估值仅支持翻前行动".into()));
    }

    let permit = if q.job.is_none() {
        Some(
            SLOTS
                .try_acquire()
                .map_err(|_| err(StatusCode::TOO_MANY_REQUESTS, "决策计算繁忙"))?,
        )
    } else {
        None
    };
    clock.mark();
    let mut timer = *clock;
    let game = hand.clone();
    let work = q.clone();
    let identity = user.clone();
    // Exactly one owner may validate and persist the decision, even if the
    // client disconnects or the search resumes after handing off a prefix.
    let finish = move |mut timer: Clock, computed: Result<Value, Failure>| {
        let _advice = _advice;
        let issue = || -> Reply {
            let mut output = computed?;
            if q.job.is_none() {
                output["source"] = json!(if output["fallback"] == true {
                    "baseline"
                } else {
                    "rollout"
                });
            }
            if timer.elapsed() >= budget {
                return Err(expired());
            }
            timer.mark();
            let token = headers
                .get("x-token")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();
            // Revalidate the returned move using the engine on a redetermined copy.
            hand.act(
                a,
                output["action"].as_str().ok_or_else(unavailable)?,
                output["to"].as_u64().unwrap_or(0),
            )
            .map_err(invalid)?;
            let mut room = table.data.lock().map_err(|_| unavailable())?;
            rooms.auth.recheck(auth::session(&headers))?;
            actor(&room, token, &user, q.seq)?;
            if timer.elapsed() >= budget {
                return Err(expired());
            }
            output["seq"] = json!(q.seq);
            output["decision_id"] = json!(q.decision_id);
            output["version"] = json!(env!("CARGO_PKG_VERSION"));
            output["server_ms"] = json!(timer.elapsed().as_secs_f64() * 1000.);
            timer.mark();
            table.update(&rooms, &mut room, |room| {
                room.advice.seq = q.seq;
                room.advice
                    .results
                    .insert(q.decision_id.clone(), (q, output.clone()));
                Ok(())
            })?;
            Ok(Json(output))
        };
        let result = issue();
        timer.finish(result)
    };
    if let Some(permit) = permit {
        let active = SEARCH_SLOTS - SLOTS.available_permits();
        return online::run(timer, work, game, a, (permit, active), finish).await;
    }
    tokio::task::spawn_blocking(move || {
        if timer.elapsed() >= budget {
            return finish(timer, Err(expired()));
        }
        timer.mark();
        let solve = || {
            let id = work.job.as_deref().ok_or_else(unavailable)?;
            if !identity.study() {
                return Err(err(StatusCode::FORBIDDEN, "当前账号没有求解权限"));
            }
            study::policy(&game, jobs::for_table(id, identity.username.as_deref())?)
        };
        finish(timer, solve())
    })
    .await
    .map_err(|_| unavailable())
}

pub async fn apply(
    State(rooms): State<Directory>,
    Extension(user): Extension<User>,
    headers: HeaderMap,
    Input(q): Input<Apply>,
) -> Reply {
    let (table, token) = auth(&rooms, &headers)?;
    {
        let room = table.data.lock().map_err(|_| unavailable())?;
        actor(&room, token, &user, q.seq)?;
    }
    let _advice = table.advice.lock().await;
    let mut room = table.data.lock().map_err(|_| unavailable())?;
    rooms.auth.recheck(auth::session(&headers))?;
    let me = actor(&room, token, &user, q.seq)?;
    let turn = &room.advice;
    let (_, v) = turn
        .results
        .get(&q.decision_id)
        .filter(|_| turn.seq == q.seq)
        .ok_or_else(|| invalid("未找到建议，或建议已过期".into()))?;
    let command = Command {
        seq: q.seq,
        action: v["action"].as_str().ok_or_else(unavailable)?.into(),
        to: v["to"].as_u64(),
        kind: None,
        seat: None,
        buy_in: None,
        rebuy_revision: None,
        listed: None,
        review: false,
    };
    table.update(&rooms, &mut room, |room| {
        room.command(me, command).map_err(invalid)
    })?;
    Ok(Json(room.view(me)))
}
