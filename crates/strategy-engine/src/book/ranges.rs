//! Turn a completed preflop line into two full weighted ranges.
//! The solver multiplies the two reaches and normalizes over disjoint pairs.
use super::{replay, Move};
use arena_bots::book::BookReach;
use serde::Deserialize;
use serde_json::{json, Value};

#[cfg(test)]
mod tests;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RangeRequest {
    players: usize,
    sb: u64,
    bb: u64,
    #[serde(default, deserialize_with = "super::read_present")]
    buy_in: Option<u64>,
    #[serde(default, deserialize_with = "super::read_present")]
    stacks: Option<Vec<u64>>,
    #[serde(default)]
    ante: u64,
    history: Vec<Move>,
    board: [String; 3],
}

pub(crate) fn derive(input: &Value) -> Result<Value, String> {
    let q = RangeRequest::deserialize(input).map_err(|e| e.to_string())?;
    let mut dead = 0u64;
    for card in &q.board {
        dead |= 1u64 << crate::parse(card.as_bytes())?;
    }
    if dead.count_ones() != 3 {
        return Err("翻牌不能包含重复牌张".into());
    }
    let (hand, actors) = replay(
        q.players, q.sb, q.bb, q.ante, q.buy_in, q.stacks, &q.history,
    )?;
    let oop = hand
        .actor()
        .ok_or("翻前已结束，需要两位未全压的玩家进入翻牌")?;
    let state = hand.decision(oop).ok_or("无法读取翻牌状态")?;
    if state.board.len() != 3 || state.opponents != 1 {
        return Err("请完整输入翻前动作，直到刚好两位玩家进入翻牌".into());
    }
    if state.pot > 1_000_000_000 {
        return Err("底池超过翻后求解上限，请按比例缩小盲注、买入及下注".into());
    }
    let mut live = vec![true; q.players];
    for (&seat, m) in actors.iter().zip(&q.history) {
        if m.action == "fold" {
            live[seat] = false;
        }
    }
    let ip = (0..q.players)
        .find(|&i| i != oop && live[i])
        .ok_or("缺少翻牌对手")?;
    let stacks = hand.stacks();
    let stack = stacks[oop].min(stacks[ip]);
    if stack == 0 {
        return Err("全压后无法继续双人翻牌求解".into());
    }
    let model = arena_bots::book::embedded()?;
    let reach = model.flop_reach(&hand)?;
    let [a, b] = ranges(&reach, [oop, ip], dead)?;
    Ok(json!({
        "board":q.board, "oop":a, "ip":b, "oop_seat":oop, "ip_seat":ip,
        "pot":state.pot,"stack":stack,"min_bet":q.bb,"actors":actors,
        "depth_projections":reach.depth_projections,
        "projection":reach.projection,"projections":reach.projections,"version":model.version(),
    }))
}

pub(super) fn card(id: u8) -> String {
    format!(
        "{}{}",
        b"23456789TJQKA"[(id / 4) as usize] as char,
        b"cdhs"[(id % 4) as usize] as char
    )
}

struct Holding {
    mask: u64,
    cards: [u8; 2],
    weight: f64,
}

fn ranges(reach: &BookReach, seats: [usize; 2], dead: u64) -> Result<[Vec<Value>; 2], String> {
    let mut rows = [vec![], vec![]];
    for a in (1..52).rev() {
        for b in (0..a).rev() {
            let mask = (1u64 << a) | (1u64 << b);
            if dead & mask != 0 {
                continue;
            }
            for (row, &seat) in rows.iter_mut().zip(&seats) {
                let cards = [a, b];
                let weight = reach.weight(seat, cards).ok_or("无效位置或手牌")?;
                if weight > 0. {
                    row.push(Holding {
                        mask,
                        cards,
                        weight,
                    });
                }
            }
        }
    }
    // Dropping an isolated vertex cannot remove any compatible pair. Do
    // not multiply by compatible opponent mass here: the solver owns it.
    let [a, b] = &mut rows;
    a.retain(|x| b.iter().any(|y| x.mask & y.mask == 0));
    b.retain(|x| a.iter().any(|y| x.mask & y.mask == 0));
    for row in &rows {
        let total: f64 = row.iter().map(|h| h.weight).sum();
        if total == 0. {
            return Err("公共牌阻断后双方没有可同时持有的组合".into());
        }
        if row.iter().any(|h| h.weight / total < 1e-12) {
            return Err("翻前路线的组合权重差异过大，无法稳定求解".into());
        }
    }
    Ok(rows.map(|row| {
        row.into_iter()
            .map(|h| {
                let [a, b] = h.cards;
                json!({"combo":card(a)+&card(b),"weight":h.weight})
            })
            .collect()
    }))
}
