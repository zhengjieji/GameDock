//! Run with cargo run --release -p postflop-solver --example solve_time.
use postflop_solver::solve;
use serde_json::json;
use std::time::Instant;

fn main() {
    let board = ["2c", "5d", "8s", "Jh", "Kc"];
    let mut deck = vec![];
    for rank in "23456789TJQKA".chars() {
        for suit in "cdhs".chars() {
            let card = format!("{rank}{suit}");
            if !board.contains(&card.as_str()) {
                deck.push(card);
            }
        }
    }
    let mut hands = vec![];
    for (i, card) in deck.iter().enumerate() {
        for other in &deck[..i] {
            hands.push(format!("{card}{other}"));
        }
    }
    // Spread both ranges across ranks and include overlapping holdings.
    for (street, size, iterations) in [(5, 1081, 500), (5, 40, 6000), (4, 80, 100), (3, 8, 15)] {
        let sample = |offset| {
            (0..size)
                .map(|i: usize| &hands[(i * 113 + offset) % hands.len()])
                .collect::<Vec<_>>()
        };
        let input = json!({
            "board":board[..street], "oop":sample(0), "ip":sample(11),
            "pot":100, "stack":100, "bets":if street==5 {vec![33,75,100]} else {vec![100]},
            "iterations":iterations, "algorithm":"dcfr", "threads":1, "root_only":true
        });
        let start = Instant::now();
        let result = solve(&input).unwrap();
        println!(
            "{street} cards, {size} hands, {iterations} iterations: {:.2} ms, EV {}, gap {}",
            start.elapsed().as_secs_f64() * 1e3,
            result["oop_ev"],
            result["gap"]
        );
    }
}
