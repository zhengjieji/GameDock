//! Build the betting state using the same engine as the public table. Deals
//! here are synthetic and never become part of a lookup.
pub(super) mod drill;
pub(super) mod ranges;
pub(crate) mod response;

use arena_core::{Hand, Stakes};
use rand::{rngs::StdRng, SeedableRng};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Move {
    action: String,
    #[serde(default)]
    to: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    players: usize,
    sb: u64,
    bb: u64,
    #[serde(default, deserialize_with = "read_present")]
    buy_in: Option<u64>,
    #[serde(default, deserialize_with = "read_present")]
    stacks: Option<Vec<u64>>,
    #[serde(default)]
    ante: u64,
    hero: String,
    #[serde(default)]
    history: Vec<Move>,
    #[serde(default)]
    table: bool,
}

// A missing field is optional. An explicit null amount or array is invalid.
fn read_present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

pub(super) fn metadata(input: &Value) -> Result<Value, String> {
    if input != &json!({}) {
        return Err("查询模型信息应提交空对象".into());
    }
    Ok(arena_bots::book::embedded()?.metadata())
}

pub(super) fn lookup(input: &Value) -> Result<Value, String> {
    let q = Request::deserialize(input).map_err(|e| e.to_string())?;
    prepare(&q)?.book(q.table)
}

struct Prepared {
    actor: usize,
    actors: Vec<usize>,
    hole: [u8; 2],
    view: Value,
}

impl Prepared {
    fn book(&self, table: bool) -> Result<Value, String> {
        let mut out = arena_bots::book::embedded()?.lookup(&self.view, table)?;
        out["actors"] = json!(self.actors);
        out["pot"] = self.view["pot"].clone();
        out["legal"] = self.view["legal"].clone();
        Ok(out)
    }
}

fn prepare(q: &Request) -> Result<Prepared, String> {
    if q.hero.len() != 4 {
        return Err("需要两张底牌".into());
    }
    let (a, b) = q.hero.as_bytes().split_at(2);
    let hole = [super::parse(a)?, super::parse(b)?];
    if hole[0] == hole[1] {
        return Err("底牌重复".into());
    }
    let (hand, actors) = replay(
        q.players,
        q.sb,
        q.bb,
        q.ante,
        q.buy_in,
        q.stacks.clone(),
        &q.history,
    )?;
    let actor = hand.actor().ok_or("翻前行动已结束")?;
    if !hand.decision(actor).unwrap().board.is_empty() {
        return Err("已进入翻后".into());
    }
    let mut view = hand.view(actor);
    view["seats"][actor]["cards"] = json!([&q.hero[..2], &q.hero[2..]]);
    Ok(Prepared {
        actor,
        actors,
        hole,
        view,
    })
}

fn replay(
    players: usize,
    sb: u64,
    bb: u64,
    ante: u64,
    buy_in: Option<u64>,
    stacks: Option<Vec<u64>>,
    history: &[Move],
) -> Result<(Hand, Vec<usize>), String> {
    if !(2..=9).contains(&players) || history.len() > 128 || sb == 0 || sb > bb {
        return Err("需要 2–9 人、合法盲注、买入高于前注和大盲之和及最多 128 步历史".into());
    }
    let stacks = match (buy_in, stacks) {
        (Some(amount), None) => vec![amount; players],
        (None, Some(amounts)) if amounts.len() == players => amounts,
        _ => {
            return Err(
                "请提供统一买入 buy_in 或按翻前位置排列的每人起始筹码 stacks，二选一".into(),
            )
        }
    };
    if stacks
        .iter()
        .any(|&amount| amount > 1_000_000_000 || amount <= ante.saturating_add(bb))
    {
        return Err("每人起始筹码须高于前注和大盲之和，最多十亿".into());
    }
    let mut hand = Hand::with_stakes_rng(
        stacks,
        players.saturating_sub(3),
        Stakes {
            sb,
            bb,
            ante,
            ..Default::default()
        },
        &mut StdRng::seed_from_u64(0),
    )?;
    let mut next = Vec::new();
    for (index, m) in history.iter().enumerate() {
        let actor = hand.actor().ok_or("牌局已结束")?;
        if !hand.decision(actor).unwrap().board.is_empty() {
            return Err("行动记录包含翻牌后的操作，请只提供翻前行动".into());
        }
        if m.action != "raise_to" && m.to != 0 {
            return Err("仅 raise_to 可指定目标总额".into());
        }
        hand.act(actor, &m.action, m.to)
            .map_err(|_| format!("第 {} 步不合法，位置 {} 无法执行", index + 1, actor))?;
        next.push(actor);
    }
    Ok((hand, next))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tree_contexts_follow_legal_betting_history() {
        let mut q = json!({"players":6,"sb":1,"bb":2,"buy_in":100,"hero":"AhQs"});
        let lines: &[(&str, &[u64])] = &[
            ("unopened", &[]),
            ("limped", &[0]),
            ("multi_limp", &[0, 0]),
            ("small_open", &[5]),
            ("open", &[6]),
            ("overcall", &[6, 0]),
            ("three_bet", &[4, 6]),
            ("four_bet", &[4, 6, 8]),
            ("shove", &[100]),
            ("multi_shove", &[100, 0]),
        ];
        for &(context, line) in lines {
            q["history"] = Value::Array(
                line.iter()
                    .map(|target| match target {
                        0 => json!({"action":"call"}),
                        100 => json!({"action":"all_in"}),
                        _ => json!({"action":"raise_to","to":target}),
                    })
                    .collect(),
            );
            assert_eq!(lookup(&q).unwrap()["context"], context);
        }
    }

    #[test]
    fn history_and_coverage() {
        let mut q = json!({"players":6,"sb":1,"bb":2,"buy_in":100,"hero":"AsKd","table":true,
            "history":[{"action":"fold"},{"action":"raise_to","to":6}]});
        let r = lookup(&q).unwrap();
        assert_eq!(r["position"], 2);
        assert_eq!(r["actors"], json!([0, 1]));
        assert_eq!(r["class"], "AKo");
        assert_eq!(r["projection"]["exact"], true);
        assert_eq!(r["context"], "open");
        assert_eq!(r["table"].as_array().unwrap().len(), 169);
        for row in r["table"].as_array().unwrap() {
            let actions = row["actions"].as_array().unwrap();
            assert_eq!(
                actions
                    .iter()
                    .map(|a| a["frequency"].as_f64().unwrap())
                    .sum::<f64>(),
                1.
            );
            assert!(actions
                .iter()
                .all(|a| a["action"] != "raise_to" || a["to"].as_u64().unwrap() >= 10));
        }
        q["history"] = json!([{"action":"check"}]);
        assert!(lookup(&q).is_err());
        q["history"] = json!([{"action":"raise_to","to":6},{"action":"raise_to","to":16}]);
        assert_eq!(lookup(&q).unwrap()["context"], "three_bet");
    }
    #[test]
    fn heads_up_and_invalid_requests() {
        let mut q = json!({"players":2,"sb":2,"bb":5,"ante":1,"buy_in":81,"hero":"AsAd"});
        let r = lookup(&q).unwrap();
        assert_eq!(r["position"], 0);
        assert_eq!(r["projection"]["exact"], false);
        q["history"] = json!([{"action":"all_in"}]);
        let response = lookup(&q).unwrap();
        assert_eq!(response["context"], "shove");
        assert_eq!(response["actions"].as_array().unwrap().len(), 2);
        assert_eq!(response["actions"][1]["frequency"], 1.0);
        q["history"] = json!([{"action":"call"},{"action":"check"}]);
        assert!(lookup(&q).is_err());
        q["hero"] = json!("AsAs");
        q["history"] = json!([]);
        assert!(lookup(&q).is_err());
    }
}
