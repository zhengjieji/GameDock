//! A one-bet river game. OOP checks to showdown or bets, IP folds or calls.
//! The uniform prior over compatible deals includes card removal.

use arena_core::hand_rank;
use serde::Deserialize;
use serde_json::{json, Value};
use std::cmp::Ordering;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    board: [String; 5],
    oop: Vec<String>,
    ip: Vec<String>,
    pot: u64,
    bet: u64,
    iterations: usize,
}

fn card(text: &[u8]) -> Result<u8, String> {
    let [rank, suit] = text else {
        return Err("Expected a card such as As".into());
    };
    let r = b"23456789TJQKA"
        .iter()
        .position(|v| v == rank)
        .ok_or("Invalid rank")?;
    let s = b"cdhs"
        .iter()
        .position(|v| v == suit)
        .ok_or("Invalid suit")?;
    Ok((4 * r + s) as u8)
}

struct Combo {
    mask: u64,
    rank: [u8; 6],
}

fn range(names: &[String], board: [u8; 5]) -> Result<Vec<Combo>, String> {
    if !(1..=64).contains(&names.len()) {
        return Err("Each range needs 1 to 64 combos".into());
    }
    let mut hands: Vec<Combo> = Vec::with_capacity(names.len());
    for name in names {
        if name.len() != 4 {
            return Err("Expected a combo such as AhAc".into());
        }
        let (first, second) = name.as_bytes().split_at(2);
        let (a, b) = (card(first)?, card(second)?);
        let mask = (1u64 << a) | (1u64 << b);
        if hands.iter().any(|h| h.mask == mask) {
            return Err("Duplicate combo within a range".into());
        }
        let [v, w, x, y, z] = board;
        let rank = hand_rank(&[v, w, x, y, z, a, b]).ok_or("Duplicate or board-blocked card")?;
        hands.push(Combo { mask, rank });
    }
    Ok(hands)
}

/// OOP chip returns net of new contributions. A fold always awards the pot.
struct Deal {
    i: usize,
    j: usize,
    check: f64,
    call: f64,
}

#[derive(Default, Clone)]
struct Info {
    passive: f64,
    aggressive: f64,
    delta: f64,
    weighted: f64,
}

impl Info {
    fn probability(&self) -> f64 {
        let sum = self.passive + self.aggressive;
        if sum == 0.0 {
            0.5
        } else {
            self.aggressive / sum
        }
    }

    fn update(&mut self, weight: f64) {
        let p = self.probability();
        self.passive = (self.passive - p * self.delta).max(0.0);
        self.aggressive = (self.aggressive + (1.0 - p) * self.delta).max(0.0);
        self.delta = 0.0;
        // Each player makes at most one decision, so own reach is always one.
        self.weighted += weight * self.probability();
    }
}

/// Re-evaluate fixed average strategies without looking at training regrets.
/// Maximize *after* summing over the unknown opponent hand at each information set.
fn evaluate(deals: &[Deal], pot: f64, bets: &[f64], calls: &[f64]) -> (f64, f64) {
    let mut oop = vec![[0.0; 2]; bets.len()];
    let mut ip = vec![[0.0; 2]; calls.len()];
    let mut value = 0.0;
    for d in deals {
        let p = bets[d.i];
        let q = calls[d.j];
        let bet = (1.0 - q) * pot + q * d.call;
        value += (1.0 - p) * d.check + p * bet;
        oop[d.i][0] += d.check;
        oop[d.i][1] += bet;
        // IP receives pot minus OOP's return. Check-down is common to both replies.
        ip[d.j][1] += p * (pot - d.call);
    }
    let gain = |values: &[[f64; 2]], probs: &[f64]| -> f64 {
        values
            .iter()
            .zip(probs)
            .map(|(&[a, b], &p)| {
                if a > b {
                    p * (a - b)
                } else {
                    (1.0 - p) * (b - a)
                }
            })
            .sum()
    };
    let n = deals.len() as f64;
    (value / n, (gain(&oop, bets) + gain(&ip, calls)) / n)
}

/// Solve a fixed river from concrete, equal-weight combos. Returns each
/// hand's average action frequency, OOP EV and the sum of both players'
/// best-response gains (NashConv), in chips per compatible deal.
pub fn solve(input: &Value) -> Result<Value, String> {
    let cfg = Input::deserialize(input).map_err(|e| e.to_string())?;
    if !(1..=20_000).contains(&cfg.iterations) {
        return Err("Iterations must be 1 to 20000".into());
    }
    if cfg.pot == 0 || cfg.bet == 0 || cfg.pot as u128 + 2 * cfg.bet as u128 >= 1u128 << 53 {
        return Err("Expected positive integer amounts with a JS-safe final pot".into());
    }
    let mut board = [0; 5];
    for (id, name) in board.iter_mut().zip(&cfg.board) {
        *id = card(name.as_bytes())?;
    }
    hand_rank(&board).ok_or("Duplicate board card")?;
    let left = range(&cfg.oop, board)?;
    let right = range(&cfg.ip, board)?;
    let (pot, bet) = (cfg.pot as f64, cfg.bet as f64);
    let mut deals = Vec::new();
    let mut seen = [false; 64];
    for (i, a) in left.iter().enumerate() {
        let before = deals.len();
        for (j, b) in right.iter().enumerate() {
            if a.mask & b.mask != 0 {
                continue;
            }
            seen[j] = true;
            let (check, call) = match a.rank.cmp(&b.rank) {
                Ordering::Greater => (pot, pot + bet),
                Ordering::Equal => (pot / 2.0, pot / 2.0),
                Ordering::Less => (0.0, -bet),
            };
            deals.push(Deal { i, j, check, call });
        }
        if before == deals.len() {
            return Err("OOP combo has no legal opponent".into());
        }
    }
    if seen[..right.len()].contains(&false) {
        return Err("IP combo has no legal opponent".into());
    }
    if cfg.iterations * deals.len() > 10_000_000 {
        return Err("Reduce iterations or ranges to at most 10 million pair-iterations".into());
    }
    let mut oop = vec![Info::default(); left.len()];
    let mut ip = vec![Info::default(); right.len()];
    for t in 1..=cfg.iterations {
        // Alternating CFR+. The common chance factor cancels in regret matching.
        for d in &deals {
            oop[d.i].delta += pot - d.check + ip[d.j].probability() * (d.call - pot);
        }
        for h in &mut oop {
            h.update(t as f64);
        }
        for d in &deals {
            ip[d.j].delta += oop[d.i].probability() * (pot - d.call);
        }
        for h in &mut ip {
            h.update(t as f64);
        }
    }
    let weight = (cfg.iterations * (cfg.iterations + 1) / 2) as f64;
    let average = |infos: &[Info]| {
        infos
            .iter()
            .map(|h| (h.weighted / weight).clamp(0.0, 1.0))
            .collect::<Vec<_>>()
    };
    let bets = average(&oop);
    let calls = average(&ip);
    let (ev, gap) = evaluate(&deals, pot, &bets, &calls);
    Ok(json!({
        "oop": cfg.oop.iter().zip(bets).map(|(combo,p)| json!({"combo":combo,"bet_freq":p})).collect::<Vec<_>>(),
        "ip": cfg.ip.iter().zip(calls).map(|(combo,p)| json!({"combo":combo,"call_freq":p})).collect::<Vec<_>>(),
        "oop_ev": ev, "gap": gap, "pairs": deals.len(), "iterations": cfg.iterations
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn polar() -> Value {
        json!({
            "board":["Ac","Ah","Kc","Kd","2d"], "oop":["AsAd","3c4c"],
            "ip":["KsKh"], "pot":100, "bet":100, "iterations":2000
        })
    }

    #[test]
    fn polarized_river_has_closed_form_equilibrium() {
        for b in [50, 100, 200] {
            let mut input = polar();
            input["bet"] = json!(b);
            let result = solve(&input).unwrap();
            let call = 100.0 / (100 + b) as f64;
            let ev = (100.0 + call * b as f64) * 0.5;
            assert_eq!(result["pairs"], 2);
            assert_eq!(result["oop"][0]["bet_freq"], 1.0);
            assert!((result["oop"][1]["bet_freq"].as_f64().unwrap() - (1.0 - call)).abs() < 0.002);
            assert!((result["ip"][0]["call_freq"].as_f64().unwrap() - call).abs() < 0.002);
            assert!((result["oop_ev"].as_f64().unwrap() - ev).abs() < 0.01);
            assert!(result["gap"].as_f64().unwrap() < 0.05);
        }
    }

    #[test]
    fn gap_is_sum_of_deviation_gains_without_clairvoyance() {
        let hands = [
            Deal {
                i: 0,
                j: 0,
                check: 100.0,
                call: 200.0,
            },
            Deal {
                i: 1,
                j: 0,
                check: 0.0,
                call: -100.0,
            },
        ];
        // Both players can gain 12.5 chips per deal by deviating alone.
        assert_eq!(evaluate(&hands, 100.0, &[0.5, 0.5], &[0.5]), (62.5, 25.0));
        assert_eq!(evaluate(&hands, 100.0, &[1.0, 0.5], &[0.5]), (75.0, 0.0));
    }

    #[test]
    fn exclude_collisions_and_split_odd_pot_on_board_tie() {
        let mut input = polar();
        input["board"] = json!(["Ts", "Js", "Qs", "Ks", "As"]);
        input["oop"] = json!(["2d3d", "2c3c"]);
        input["ip"] = json!(["2d5c", "AhKh"]);
        input["pot"] = json!(101);
        let out = solve(&input).unwrap();
        assert_eq!(out["pairs"], 3);
        assert!((out["oop_ev"].as_f64().unwrap() - 50.5).abs() < 0.001);
        assert!(out["gap"].as_f64().unwrap() < 0.001);
    }

    #[test]
    fn reject_invalid_cards_dead_combos_and_limits() {
        for (key, bad) in [
            ("board", json!(["Ac", "Ac", "Kc", "Kd", "2d"])),
            ("oop", json!(["3c3c"])),
            ("ip", json!(["AcQc"])),
            ("oop", json!(["AdAs", "AsAd"])),
            ("ip", json!(["3xQs"])),
            ("oop", json!(["Ks4d", "2h4h"])),
            ("ip", json!(["As3c", "KsKh"])),
            ("oop", json!([])),
            ("ip", json!(vec!["4d5h"; 65])),
            ("bet", json!(0)),
            ("pot", json!(-10)),
            ("iterations", json!(20001)),
            ("iterations", json!(0)),
        ] {
            let mut cfg = polar();
            cfg[key] = bad;
            assert!(solve(&cfg).is_err(), "{cfg}");
        }
    }

    #[test]
    fn reject_excessive_work_before_training() {
        let mut input = polar();
        let combos: Vec<_> = "3456789"
            .chars()
            .flat_map(|a| "3456789".chars().map(move |b| format!("{a}c{b}h")))
            .collect();
        input["oop"] = json!(combos);
        input["ip"] = json!(combos);
        input["iterations"] = json!(20000);
        assert!(solve(&input).unwrap_err().contains("pair-iterations"));
    }
}
