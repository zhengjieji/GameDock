//! Lightweight opponents for practice tables. These policies are heuristics.
//! Each decision uses only the acting seat's view, with no history across hands.

use arena_core::{hand_rank, ShowdownBoard};
use rand::{seq::SliceRandom, Rng};
use serde_json::Value;
use std::cmp::Ordering;

pub mod book;
mod chop;
mod layers;
mod search;
pub use search::{
    choose_search, explain_actions, review_actions, review_ranges, review_responses, review_sizing,
    search, search_conditioned, search_conditioned_v2, search_conditioned_v3, search_until,
    search_with_book, search_with_options, HoleProposal, PlayModel, PlaySnapshot, PostflopRollout,
    PreflopField, TimedSearch,
};

const SAMPLES: usize = 64;
const STEADY_PERCENT: u64 = 65;

/// Return (action, street total). Only a raise carries an amount.
pub fn choose(view: &Value, kind: &str, bb: u64) -> (String, u64) {
    choose_with_rng(view, kind, bb, &mut rand::thread_rng())
}

/// For reproducible practice runs, pass a seeded RNG distinct from the dealer's.
/// The optional `hybrid` policy uses steady preflop on 7–9 seat deals, and
/// book everywhere else. Use seats dealt in, including those already folded.
pub fn choose_with_rng(view: &Value, kind: &str, bb: u64, rng: &mut impl Rng) -> (String, u64) {
    let kind = match kind {
        "hybrid"
            if view["street"] == "preflop"
                && view["seats"]
                    .as_array()
                    .is_some_and(|s| (7..=9).contains(&s.len())) =>
        {
            "steady"
        }
        "hybrid" => "book",
        other => other,
    };
    if kind == "book" {
        if let Some(choice) = book::choose(view, rng) {
            return choice;
        }
    }
    let legal = &view["legal"];
    let free = legal["check"] == true;
    let give_up = if free { "check" } else { "fold" };
    let Some(actor) = view["actor"].as_u64().map(|i| i as usize) else {
        return (give_up.into(), 0);
    };
    let Some((strength, opponents, price)) = assess(view, actor, rng) else {
        return (give_up.into(), 0);
    };
    let seat = &view["seats"][actor];
    let bet = seat["bet"].as_u64().unwrap_or(0);
    let stack = seat["stack"].as_u64().unwrap_or(0);
    let call = legal["call_add"].as_u64().unwrap_or(0);
    let after_call = view["pot"].as_u64().unwrap_or(0).saturating_add(call);
    let preflop = view["street"] == "preflop";
    let (looseness, fire, size) = match kind {
        "tight" => (-0.075, 0.52, 50),
        "loose" => (0.095, 0.78, 80),
        _ => (0.0, 0.66, STEADY_PERCENT),
    };
    let margin = looseness + rng.gen_range(-0.04..0.04);
    let facing = bet.saturating_add(call);
    let (continue_at, raise_at) = if preflop {
        // A heuristic strength score, not a percentage chance of winning.
        let depth = facing.max(bb) as f64 / bb.max(1) as f64;
        let pressure = (0.085 * depth.ln()).min(0.32);
        let position = if view["button"] == view["actor"] {
            0.055
        } else {
            0.0
        };
        let short_handed = 0.035 * (4usize.saturating_sub(opponents)) as f64;
        let threshold = 0.645 + pressure - position - short_handed - margin;
        (
            threshold.min(0.985),
            threshold + if depth <= 1.0 { 0.065 } else { 0.16 },
        )
    } else {
        // Opponents are sampled uniformly, so require a cushion when facing a bet.
        let odds = price.odds.unwrap_or(0.);
        let risk = call as f64 / stack.max(1) as f64;
        let fair_share = price.fair(opponents);
        let threshold = odds + 0.115 + 0.09 * risk - margin;
        let value = (fair_share + 0.17).max(0.38) + if free { 0.0 } else { 0.08 };
        // Avoid folding a split pot when the shared board plays for everyone.
        (
            threshold.min(fair_share.max(odds)),
            value.max(threshold + 0.12) - margin * 0.5,
        )
    };

    let value_bet = strength >= raise_at && rng.gen_bool(fire);
    let bluff = free && opponents <= 2 && !preflop && rng.gen_bool(0.06 + 0.4 * looseness);
    if stack > call && (value_bet || bluff) {
        let increment = after_call.saturating_mul(size) / 100;
        let target = facing.saturating_add(increment.max(bb));
        if let (Some(lo), Some(hi)) = (
            legal["min_raise_to"].as_u64(),
            legal["max_raise_to"].as_u64(),
        ) {
            if lo <= hi {
                return ("raise_to".into(), target.clamp(lo, hi));
            }
        } else if value_bet && legal["all_in"] == true {
            // A short all-in can be the only permitted increase.
            return ("all_in".into(), 0);
        }
    }
    if !free && call > 0 && (strength + 1e-12 >= continue_at || chop::safe_call(view)) {
        ("call".into(), 0)
    } else {
        (give_up.into(), 0)
    }
}

/// Mirror Hand::call_odds from a public snapshot. Cap each contribution
/// separately, including dead chips from folded seats. Keep the full pot for
/// sizing raises and as a fallback for legacy views missing any paid amount.
fn public_call_odds(view: &Value, actor: usize, call: u64, after_call: u64) -> f64 {
    if call == 0 {
        return 0.;
    }
    let available = view["seats"].as_array().and_then(|seats| {
        let cap = seats.get(actor)?["paid"].as_u64()?.checked_add(call)?;
        seats.iter().try_fold(call, |sum, seat| {
            sum.checked_add(seat["paid"].as_u64()?.min(cap))
        })
    });
    call as f64 / available.unwrap_or(after_call).max(1) as f64
}

fn parse_card(v: &Value) -> Option<u8> {
    let &[r, s] = v.as_str()?.as_bytes() else {
        return None;
    };
    let rank = b"23456789TJQKA".iter().position(|&x| x == r)?;
    let suit = b"cdhs".iter().position(|&x| x == s)?;
    Some((rank * 4 + suit) as u8)
}

fn assess(view: &Value, actor: usize, rng: &mut impl Rng) -> Option<(f64, usize, layers::Price)> {
    let seats = view["seats"].as_array()?;
    let cards = seats.get(actor)?["cards"].as_array()?;
    let hole = [parse_card(cards.first()?)?, parse_card(cards.get(1)?)?];
    let opponents = seats
        .iter()
        .enumerate()
        .filter(|(i, s)| *i != actor && s["state"] != "folded")
        .count();
    if !(1..=8).contains(&opponents) || hole[0] == hole[1] {
        return None;
    }
    let mut board = [0; 5];
    let len = if view["street"] == "preflop" {
        0
    } else {
        let public = view["board"].as_array()?;
        if !(3..=5).contains(&public.len()) {
            return None;
        }
        for (dest, card) in board.iter_mut().zip(public) {
            *dest = parse_card(card)?;
        }
        public.len()
    };
    let price = layers::Price::view(view, actor, opponents);
    let equity = price.estimate(hole, &board[..len], opponents, SAMPLES, rng)?;
    Some((equity, opponents, price))
}

fn preflop_score(hole: [u8; 2]) -> f64 {
    let high = (hole[0].max(hole[1]) / 4 + 2) as f64;
    let low = (hole[0].min(hole[1]) / 4 + 2) as f64;
    if high == low {
        0.62 + 0.027 * high
    } else {
        let suited = if hole[0] % 4 == hole[1] % 4 {
            0.075
        } else {
            0.0
        };
        let connected = if high - low == 1.0 { 0.045 } else { 0.0 };
        0.034 * high + 0.024 * low + suited + connected
    }
}

fn estimate(
    hole: [u8; 2],
    board: &[u8],
    opponents: usize,
    samples: usize,
    rng: &mut impl Rng,
) -> Option<f64> {
    if board.is_empty() {
        return Some(preflop_score(hole));
    }
    Some(shares::<false>(hole, board, opponents, samples, rng)?[opponents])
}

// With PREFIX each deal also scores the smaller fields from the same
// shuffle, without repeating a single rank evaluation. Once a hand beats
// the hero, every longer prefix loses too. Keep the full-field fast path.
fn shares<const PREFIX: bool>(
    hole: [u8; 2],
    board: &[u8],
    opponents: usize,
    samples: usize,
    rng: &mut impl Rng,
) -> Option<[f64; 9]> {
    let mut runout = [0; 5];
    runout.get_mut(..board.len())?.copy_from_slice(board);
    let mut deck = [0; 52];
    let mut len = 0;
    for id in 0..52 {
        if !hole.contains(&id) && !board.contains(&id) {
            deck[len] = id;
            len += 1;
        }
    }
    if len + board.len() + 2 != 52 {
        return None;
    }
    let missing = 5 - board.len();
    // Compare all hands on one validated board. On the river the hero's
    // rank also stays fixed across samples. Keep the deck in place and
    // consume the same partial shuffle even when no public cards are drawn.
    let fixed = if missing == 0 {
        let table = ShowdownBoard::new(runout)?;
        Some((table, table.rank(hole)?))
    } else {
        None
    };
    let mut wins = [0.0; 9];
    'deal: for _ in 0..samples {
        let (sample, _) = deck[..len].partial_shuffle(rng, missing + opponents * 2);
        let (table, hero) = if let Some(ranks) = fixed {
            ranks
        } else {
            runout[board.len()..].copy_from_slice(&sample[..missing]);
            let table = ShowdownBoard::new(runout)?;
            (table, table.rank(hole)?)
        };
        let mut winners = 1;
        for (i, pair) in sample[missing..].chunks_exact(2).enumerate() {
            match hero.cmp(&table.rank([pair[0], pair[1]])?) {
                Ordering::Less => continue 'deal,
                Ordering::Equal => winners += 1,
                Ordering::Greater => {}
            }
            if PREFIX {
                wins[i + 1] += 1.0 / winners as f64;
            }
        }
        if !PREFIX {
            wins[opponents] += 1.0 / winners as f64;
        }
    }
    if PREFIX {
        for x in &mut wins[1..=opponents] {
            *x /= samples as f64;
        }
    } else {
        wins[opponents] /= samples as f64;
    }
    Some(wins)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod estimate_tests;
