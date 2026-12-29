//! Postflop continuation, conditioned only on this hand's public payments.
use super::schema::class;
use crate::{layers::Price, parse_card};
use arena_core::hand_rank;
use rand::{seq::SliceRandom, Rng};
use serde_json::Value;

pub(super) fn postflop(v: &Value, rank: &[u8], rng: &mut impl Rng) -> Option<(String, u64)> {
    let i = v["actor"].as_u64()? as usize;
    let seats = v["seats"].as_array()?;
    let s = seats.get(i)?;
    let hole = [parse_card(&s["cards"][0])?, parse_card(&s["cards"][1])?];
    let board = v["board"].as_array()?;
    if !(3..=5).contains(&board.len()) || !(2..=9).contains(&seats.len()) {
        return None;
    }
    let mut seven = [0; 7];
    for (c, text) in seven.iter_mut().zip(board) {
        *c = parse_card(text)?;
    }
    let mut deck = [0; 52];
    let mut count = 0;
    for c in 0..52 {
        if !hole.contains(&c) && !seven[..board.len()].contains(&c) {
            deck[count] = c;
            count += 1;
        }
    }
    if count + board.len() + 2 != 52 {
        return None;
    }
    let bb = v["bb"].as_u64()?;
    let ante = v["ante"].as_u64()?;
    let mut priors = Vec::new();
    for (j, t) in seats.iter().enumerate() {
        if i == j || t["state"] == "folded" {
            continue;
        }
        let paid = matched_payment(seats, j)?.saturating_sub(ante);
        let prior = paid as f64 / bb.max(1) as f64;
        let width = if prior <= 1.0 {
            0.75
        } else {
            (0.48 / prior.sqrt()).clamp(0.075, 0.45)
        };
        priors.push((width * 255.0) as u8);
    }
    let opponents = priors.len();
    if opponents == 0 {
        return None;
    }
    let price = Price::view(v, i, opponents);
    // Keep the rejection sampler and its seat-specific priors in deal order.
    // Only reorder showdown comparisons, from deepest to shortest stack.
    let order = showdown_order(seats, i, &price);
    let mut wins = [0.; 9];
    const TRIALS: usize = 96;
    let mut sampled = [[0; 2]; 8];
    'deal: for _ in 0..TRIALS {
        let mut left = count;
        for (p, &threshold) in priors.iter().enumerate() {
            for attempt in 0..12 {
                let (pair, _) = deck[..left].partial_shuffle(rng, 2);
                let cards = [pair[0], pair[1]];
                if attempt == 11 || rank[class(cards)] <= threshold || rng.gen_bool(0.025) {
                    sampled[p] = cards;
                    left -= 2;
                    break;
                }
            }
        }
        let (runout, _) = deck[..left].partial_shuffle(rng, 5 - board.len());
        seven[board.len()..5].copy_from_slice(runout);
        seven[5..].copy_from_slice(&hole);
        let hero = hand_rank(&seven)?;
        let mut ties = 1;
        for (j, &other) in order[..opponents].iter().enumerate() {
            seven[5..].copy_from_slice(&sampled[other]);
            let their = hand_rank(&seven)?;
            if their > hero {
                continue 'deal;
            }
            ties += usize::from(their == hero);
            if price.split.is_some() {
                wins[j + 1] += 1. / ties as f64;
            }
        }
        if price.split.is_none() {
            wins[opponents] += 1. / ties as f64;
        }
    }
    let equity = price.equity(opponents, |k| wins[k] / TRIALS as f64);
    let fair = price.fair(opponents);
    let legal = &v["legal"];
    let stack = s["stack"].as_u64()?;
    let call = legal["call_add"].as_u64()?;
    let pot = v["pot"].as_u64()?.checked_add(call)?;
    let odds = price.odds.unwrap_or(0.);
    let risk = call as f64 / stack.max(1) as f64;
    let margin = 0.09 + 0.06 * risk;
    if call > 0
        && equity + 1e-10 < (odds + margin).min(fair.max(odds))
        && !crate::chop::safe_call(v)
    {
        return Some(("fold".into(), 0));
    }
    let strong = equity > (fair + 0.18).max(0.41) + if call > 0 { 0.1 } else { 0. };
    let bluff = call == 0 && opponents == 1 && equity < 0.25 && rng.gen_bool(0.065);
    if (bluff || strong && rng.gen_bool(0.78)) && stack > call && legal["all_in"] == true {
        if let (Some(lo), Some(hi)) = (
            legal["min_raise_to"].as_u64(),
            legal["max_raise_to"].as_u64(),
        ) {
            if lo <= hi {
                let bet = if equity > 0.84 { 4 * pot / 5 } else { pot / 2 };
                let to = (s["bet"].as_u64()? + call + bet).clamp(lo, hi);
                return Some(("raise_to".into(), to));
            }
        } else if strong {
            return Some(("all_in".into(), 0));
        }
    }
    Some((if call > 0 { "call" } else { "check" }.into(), 0))
}

fn showdown_order(seats: &[Value], actor: usize, price: &Price) -> [usize; 8] {
    let mut order = std::array::from_fn(|i| i);
    if price.split.is_some() {
        let mut depth = [0; 8];
        let mut count = 0;
        for (index, row) in seats.iter().enumerate() {
            if index != actor && row["state"] != "folded" {
                // A split price is available only after validating all seats.
                depth[count] = row["paid"].as_u64().unwrap() + row["stack"].as_u64().unwrap();
                count += 1;
            }
        }
        order[..count].sort_by_key(|&i| std::cmp::Reverse(depth[i]));
    }
    order
}

// A refund is not evidence of a stronger holding. Retain the full payment
// when a deeper live player can cover it, even if the actor is short.
fn matched_payment(seats: &[Value], bettor: usize) -> Option<u64> {
    let paid = seats[bettor]["paid"].as_u64()?;
    let mut cover = 0;
    for (i, other) in seats.iter().enumerate() {
        if i == bettor {
            continue;
        }
        let mut chips = other["paid"].as_u64()?;
        if other["state"] == "active" {
            chips = chips.checked_add(other["stack"].as_u64()?)?;
        }
        if chips >= paid {
            return Some(paid);
        }
        cover = cover.max(chips);
    }
    Some(cover)
}

#[test]
fn side_pot_order_indexes_the_compact_sampled_priors_only() {
    let view = serde_json::json!({
        "actor": 3, "street":"flop", "legal":{"call_add":80}, "rake_bps":0,"rake_cap":0,
        "seats":[
            {"paid":3,"state":"all_in","stack":0},
            {"paid":10,"state":"folded","stack":150},
            {"paid":8,"state":"active","stack":140},
            {"paid":20,"state":"active","stack":80},
            {"paid":100,"state":"all_in","stack":0},
            {"paid":11,"state":"all_in","stack":0},
            {"paid":100,"state":"all_in","stack":0}
        ]
    });
    let price = Price::view(&view, 3, 5);
    assert!(price.split.is_some());
    let order = showdown_order(view["seats"].as_array().unwrap(), 3, &price);
    assert_eq!(&order[..5], &[1, 2, 4, 3, 0]);
}

#[test]
fn only_matched_chips_signal_strength() {
    let mut seats = serde_json::json!([
        {"paid":405,"state":"active","stack":95},
        {"paid":17,"state":"active","stack":13},
        {"paid":5,"state":"folded","stack":495}
    ]);
    let payment = |v: &Value| matched_payment(v.as_array().unwrap(), 0);
    assert_eq!(payment(&seats), Some(30));
    seats[2]["state"] = "active".into();
    assert_eq!(payment(&seats), Some(405));
    seats[2]["state"] = "all_in".into();
    seats[2]["paid"] = 75.into();
    seats[2]["stack"] = 0.into();
    assert_eq!(payment(&seats), Some(75));
}
