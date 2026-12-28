use super::*;
use crate::search::posterior::{hands, River};
use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};
use std::time::Instant;

#[path = "report.rs"]
mod report;

const BOARDS: [[u8; 5]; 6] = [
    [46, 27, 4, 17, 2],
    [0, 1, 24, 42, 51],
    [10, 22, 30, 37, 47],
    [34, 39, 26, 5, 2],
    [8, 12, 24, 29, 35],
    [32, 36, 40, 44, 48],
];

#[test]
fn odd_chips_count_all_interleaved_tied_seat_sets() {
    for k in 1..=8 {
        for before in 0..=k {
            for t in 0..=k {
                for remainder in 0..=t {
                    let awarded = (0u32..1 << k)
                        .filter(|set| {
                            set.count_ones() as usize == t
                                && ((set & ((1 << before) - 1)).count_ones() as usize) < remainder
                        })
                        .count();
                    assert_eq!(odd_sets(k, t, before, remainder), awarded as i128);
                }
            }
        }
    }
    assert!(WEIGHT[0] * ((1i128 << 53) - 1) < i128::MAX);
}

#[test]
fn closing_rule_requires_no_more_choices_and_matches_integer_engine_payouts() {
    use crate::search::{Price, CALL, FOLD};
    use arena_core::{Hand, Stakes, StudyAction};
    let board = BOARDS[5];
    let river = River::new(&board);
    for (bps, cap, ev) in [(500, 11, 41), (10_000, 500, -40)] {
        for wager in [20, 40] {
            let mut actions = vec![];
            let mut push = |seat, action: &str, to| {
                actions.push(StudyAction {
                    seat,
                    action: action.into(),
                    to,
                })
            };
            for i in [3, 4, 5, 0, 1] {
                push(i, "call", 0);
            }
            push(2, "check", 0);
            push(1, "raise_to", 20);
            for i in 2..=4 {
                push(i, "call", 0);
            }
            push(5, "fold", 0); // 20 dead chips
            for i in 1..=4 {
                push(i, "check", 0);
            }
            push(1, "raise_to", wager);
            for i in 2..=3 {
                push(i, "call", 0);
            }
            let state = |actor, history: &[StudyAction]| {
                Hand::from_study(
                    vec![20, 80, 80, 80, 80, 200],
                    0,
                    Stakes {
                        sb: 10,
                        bb: 20,
                        ante: 0,
                        rake_bps: bps,
                        rake_cap: cap,
                    },
                    actor,
                    [0, 1],
                    &board,
                    history,
                )
                .unwrap()
            };
            let lookup = |h: &Hand| {
                let i = h.actor().unwrap();
                let d = h.decision(i).unwrap();
                river.closing_action(h, i, d, &Price::hand(h, i, d, true))
            };
            let pending = state(3, &actions[..actions.len() - 1]);
            assert!(!pending.call_ends_betting(3));
            assert_eq!(lookup(&pending), None);
            let h = state(4, &actions);
            assert!(h.call_ends_betting(4));
            if wager == 20 {
                // a short re-raise remains legal
                assert_eq!(lookup(&h), None);
                continue;
            }
            let mut live = h.sample_for(4, &mut StdRng::seed_from_u64(12)).unwrap();
            let before = live.chips_at(4).unwrap();
            live.act(4, "call", 0).unwrap();
            assert_eq!(live.chips_at(4).unwrap() as i64 - before as i64, ev);
            assert_eq!(
                lookup(&h),
                Some((if ev >= 0 { CALL } else { FOLD }, ev as f64))
            );
        }
    }
}

#[test]
fn all_field_counts_agree_with_direct_partner_recursion() {
    fn direct(graph: &Graph, cards: u64, memo: &mut HashMap<u64, Counts>) -> Counts {
        if cards == 0 {
            let mut empty = [0; 45];
            empty[0] = 1;
            return empty;
        }
        if let Some(value) = memo.get(&cards) {
            return *value;
        }
        let a = cards.trailing_zeros() as usize;
        let rest = cards & (cards - 1);
        let mut result = direct(graph, rest, memo);
        for outcome in [WIN, TIE] {
            for b in bits(rest & graph.edges[a][outcome]) {
                let sub = direct(graph, rest ^ (1 << b), memo);
                for k in 1..=8 {
                    for t in 0..k {
                        result[start(k) + t + outcome] += sub[start(k - 1) + t];
                    }
                }
            }
        }
        memo.insert(cards, result);
        result
    }
    let mut rng = StdRng::seed_from_u64(891);
    for board in BOARDS {
        let fields = Fields::new(&board);
        let holes = hands(&board, &[]);
        for _ in 0..2 {
            let (deck, graph) = fields.graph(holes.choose(&mut rng).unwrap().cards);
            let mut remaining: Vec<_> = bits(deck).collect();
            remaining.shuffle(&mut rng);
            let subset = remaining[..16].iter().fold(0, |s, i| s | (1u64 << i));
            assert_eq!(
                graph.count(subset, &mut Memo::default()).unwrap(),
                direct(&graph, subset, &mut HashMap::new())
            );
        }
    }
}

#[test]
fn class_cache_matches_blockers_single_and_two_rival_counts() {
    for board in BOARDS {
        let fields = Fields::new(&board);
        let river = River::new(&board);
        for hole in hands(&board, &[]).into_iter().step_by(13).map(|h| h.cards) {
            let shares = fields.shares(hole);
            let (deck, graph) = fields.graph(hole);
            let counts = graph.count(deck, &mut Memo::default()).unwrap();
            assert_eq!(shares, &equity(&counts, 45));
            assert!(shares.windows(2).all(|w| w[0] + 1e-14 >= w[1]));
            for (k, &s) in shares.iter().enumerate().take(3) {
                assert!((s - river.layered_equity(hole, k)).abs() < 1e-14);
            }
            if board == BOARDS[5] {
                for (k, &s) in shares.iter().enumerate() {
                    assert!((s - 1. / (k + 1) as f64).abs() < 1e-14);
                }
            }
        }
    }
}

#[test]
fn deadline_discards_incomplete_cache_and_keeps_a_retry_exact() {
    let board = [22, 38, 26, 16, 3];
    let hole = [11, 23];
    let river = River::new(&board);
    assert!(!river.prepare_fields(hole, Instant::now()));
    assert!(river
        .fields
        .get()
        .unwrap()
        .values
        .iter()
        .all(|v| v.get().is_none()));
    assert!(river.prepare_fields(hole, Instant::now() + std::time::Duration::from_secs(2)));
    let other = River::new(&board);
    for k in 3..=8 {
        assert_eq!(river.layered_equity(hole, k), other.layered_equity(hole, k));
    }
}

#[test]
#[ignore = "release timing of split river lookup and stress boards"]
fn time_split_fields() {
    let mut rng = StdRng::seed_from_u64(7791);
    let mut cards: Vec<u8> = (0..52).collect();
    let mut times = vec![];
    let generated = (0..60).map(|_| {
        cards.shuffle(&mut rng);
        cards[..5].try_into().unwrap()
    });
    for (i, board) in BOARDS.into_iter().chain(generated).enumerate() {
        let all = hands(&board, &[]);
        let river = River::new(&board);
        let start = Instant::now();
        let mut peak = 0;
        for hand in &all {
            let before = Instant::now();
            std::hint::black_box(river.layered_equity(hand.cards, 8));
            peak = peak.max(before.elapsed().as_micros());
        }
        let cold = start.elapsed().as_micros();
        let start = Instant::now();
        for _ in 0..16 {
            for hand in &all {
                std::hint::black_box(river.layered_equity(hand.cards, 8));
            }
        }
        let warm = start.elapsed().as_nanos() / (16 * all.len()) as u128;
        let used = river
            .fields
            .get()
            .unwrap()
            .values
            .iter()
            .filter(|v| v.get().is_some())
            .count();
        if i < 6 {
            println!("{board:?} cache={used} cold_us={cold} warm_ns={warm}");
        }
        times.push((cold, board, warm, peak));
    }
    times.sort_unstable();
    println!(
        "peak inclusive single cold lookup us={}",
        times.iter().map(|r| r.3).max().unwrap()
    );
    println!(
        "66 boards median_us={} p95={:?} max={:?}",
        (times[32].0 + times[33].0) / 2,
        times[62],
        times[65]
    );
}
