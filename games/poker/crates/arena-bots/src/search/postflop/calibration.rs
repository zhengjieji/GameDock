//! HU calibration at an exogenously fixed flop or turn. Uniform ranges at
//! entry; the preflop actions merely construct the public pot and stacks.
//! Run in release mode with --ignored --nocapture. The oracle integrates
//! the *original* betting rule, not the new caller's inference algorithm.
use super::PostflopRollout;
use crate::search::JAM;
use arena_core::{hand_rank, Hand, Stakes, StudyAction};
use rand::{rngs::StdRng, seq::SliceRandom, Rng, SeedableRng};
use serde_json::json;

const BOARD: [u8; 4] = [45, 23, 0, 6]; // Kd 7s 2c 3h
const AQ: [u8; 2] = [40, 48]; // Qc Ac
const KQ: [u8; 2] = [42, 47]; // Qh Ks
const ALL: u16 = 0x1ff;
const BB: f64 = 20.;
const CALL: f64 = 213.;
const POT: f64 = 746.; // 320 + 213 + 213

fn position(board: &[u8]) -> Hand {
    let history = [
        (0, "raise_to", 160),
        (1, "call", 0),
        (1, "check", 0),
        (0, "check", 0),
    ]
    .map(|(seat, action, to)| StudyAction {
        seat,
        action: action.into(),
        to,
    });
    let mut free = (0..52).filter(|c| !board.contains(c));
    Hand::from_study(
        vec![373; 2],
        0,
        Stakes {
            sb: 10,
            bb: 20,
            ..Default::default()
        },
        1,
        [free.next().unwrap(), free.next().unwrap()],
        board,
        &history[..if board.len() == 3 { 2 } else { 4 }],
    )
    .unwrap()
}

#[derive(Clone, Copy, Default)]
struct ResultCount {
    wins: u16,
    ties: u16,
}

// One entry per possible SB holding. Units are BB from the call decision.
#[derive(Default)]
struct Row {
    uniform: f64,
    jam: f64,
    old_call: f64,
    mass: f64,
    ev: f64,
    premium_ev: f64,
    premium_jam_ev: f64,
}

fn overlap(a: [u8; 2], b: [u8; 2]) -> bool {
    a.contains(&b[0]) || a.contains(&b[1])
}

// Integrate the 12 independent uniform equity probes as a convolution
// in half-points. No calls to Draw, Probe, Wager, or either response model.
fn rates(wins: f64, ties: f64) -> (f64, f64) {
    let mut p = [0.; 25];
    p[0] = 1.;
    for n in 0..12 {
        let prev = p;
        p.fill(0.);
        for i in 0..=2 * n {
            p[i] += prev[i] * (1. - wins - ties);
            p[i + 1] += prev[i] * ties;
            p[i + 2] += prev[i] * wins;
        }
    }
    // BB first-in: bluff with .045 or value with .68 above .67.
    // SB facing the jam: pot odds + .095 + .075 risk + uniform noise
    // [-.045,.045), capped at .5. A call can never reopen the betting.
    let jam = 0.045 + 0.955 * 0.68 * p[17..].iter().sum::<f64>();
    let call = p
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let fraction = if i >= 12 {
                1.
            } else {
                ((i as f64 / 24. - CALL / POT - 0.095 - 0.075 + 0.045) / 0.09).clamp(0., 1.)
            };
            p * fraction
        })
        .sum();
    (jam, call)
}

fn oracle(board: &[u8]) -> (Vec<[u8; 2]>, Vec<Row>) {
    // Given two private hands there are C(45,2) complete boards on
    // the flop, or 44 on the turn. No betting remains after a call,
    // hence both orders of each turn-river pair give the same payoff.
    let (pairs, others, runouts) = match board.len() {
        3 => (1176, 1081, 990u16),
        4 => (1128, 1035, 44u16),
        _ => panic!("expected flop or turn"),
    };
    let outcomes = f64::from(others) * f64::from(runouts);
    let pool: Vec<_> = (0..52).filter(|c| !board.contains(c)).collect();
    let hands: Vec<_> = pool
        .iter()
        .enumerate()
        .flat_map(|(i, &a)| pool[i + 1..].iter().map(move |&b| [a, b]))
        .collect();
    assert_eq!(hands.len(), pairs);
    let mut counts = vec![vec![ResultCount::default(); hands.len()]; hands.len()];
    // Rank each holding once per board. An impossible hand has the
    // sentinel rank and never earns its opponent win or tie credit.
    // Mask overlapping private hands once after counting all boards.
    let mut count_board = |d: u8, e: u8| {
        let ranks: Vec<_> = hands
            .iter()
            .map(|&[x, y]| {
                hand_rank(&[board[0], board[1], board[2], d, e, x, y]).map_or(u32::MAX, |rank| {
                    rank.iter().fold(0u32, |k, &r| k * 16 + u32::from(r))
                })
            })
            .collect();
        for (row, &a) in counts.iter_mut().zip(&ranks) {
            if a == u32::MAX {
                continue;
            }
            for (cell, &b) in row.iter_mut().zip(&ranks) {
                cell.wins += u16::from(a > b);
                cell.ties += u16::from(a == b);
            }
        }
    };
    if board.len() == 3 {
        for &[d, e] in &hands {
            count_board(d, e);
        }
    } else {
        for e in pool {
            count_board(board[3], e);
        }
    }
    for (i, row) in counts.iter_mut().enumerate() {
        for (cell, &h) in row.iter_mut().zip(&hands) {
            if overlap(hands[i], h) {
                *cell = ResultCount::default();
            }
        }
    }
    let mut rows: Vec<Row> = counts
        .iter()
        .map(|row| {
            let wins = row.iter().map(|c| f64::from(c.wins)).sum::<f64>() / outcomes;
            let ties = row.iter().map(|c| f64::from(c.ties)).sum::<f64>() / outcomes;
            let (jam, old_call) = rates(wins, ties);
            Row {
                uniform: wins + ties / 2.,
                jam,
                old_call,
                ..Row::default()
            }
        })
        .collect();
    for (i, results) in counts.iter().enumerate() {
        let (mut ev, mut mass, mut premium, mut n, mut premium_jam, mut m) =
            (0., 0., 0., 0., 0., 0.);
        for (j, c) in results.iter().enumerate() {
            if overlap(hands[i], hands[j]) {
                continue;
            }
            assert_eq!(c.wins + c.ties + counts[j][i].wins, runouts);
            let equity = (f64::from(c.wins) + 0.5 * f64::from(c.ties)) / f64::from(runouts);
            let call_ev = (equity * POT - CALL) / BB;
            let weight = rows[j].jam;
            ev += weight * call_ev;
            mass += weight;
            // Artificial tight range for sensitivity only, not the actual
            // range of a 3-bettor or a second prior for the strategy test.
            let [a, b] = hands[j].map(|c| c / 4);
            if a == b && a >= 10 || [a, b] == [11, 12] {
                premium += call_ev;
                n += 1.;
                premium_jam += weight * call_ev;
                m += weight;
            }
        }
        rows[i].mass = mass;
        rows[i].ev = ev / mass;
        rows[i].premium_ev = premium / n;
        rows[i].premium_jam_ev = premium_jam / m;
    }
    (hands, rows)
}

#[derive(Default)]
struct Mean {
    sum: f64,
    sq: f64,
    n: usize,
}
impl Mean {
    fn add(&mut self, x: f64) {
        self.sum += x;
        self.sq += x * x;
        self.n += 1;
    }
    fn mean(&self) -> f64 {
        self.sum / self.n as f64
    }
    fn se(&self) -> f64 {
        ((self.sq / self.n as f64 - self.mean().powi(2)).max(0.) / (self.n - 1) as f64).sqrt()
    }
    fn check(&self, expected: f64, second_moment: f64) {
        // Use the oracle variance. A rare fold can easily occur zero
        // times in a fixed-hand run, making the empirical SE zero.
        let se = ((second_moment - expected * expected).max(0.) / self.n as f64).sqrt();
        assert!(
            (self.mean() - expected).abs() <= 6. * se + 1e-10,
            "{} vs {expected}, oracle se {se}",
            self.mean()
        );
    }
}

struct PairResult {
    board: String,
    old_loss: f64,
    new_loss: f64,
    improvement: f64,
    se: f64,
    realized: f64,
    realized_se: f64,
}

fn cards(cards: &[u8]) -> String {
    cards
        .iter()
        .map(|&c| {
            format!(
                "{}{}",
                b"23456789TJQKA"[usize::from(c / 4)] as char,
                b"cdhs"[usize::from(c % 4)] as char
            )
        })
        .collect()
}

fn paired(
    board: &[u8],
    hands: &[[u8; 2]],
    rows: &[Row],
    hero: Option<[u8; 2]>,
    seed: u64,
    samples: usize,
) -> PairResult {
    let root = position(board);
    let mut rng = StdRng::seed_from_u64(seed);
    let fixed = hero.map(|hand| hands.iter().position(|h| *h == hand).unwrap());
    let exact = |value: fn(&Row) -> f64| {
        if let Some(i) = fixed {
            return value(&rows[i]);
        }
        rows.iter().map(|r| r.mass * value(r)).sum::<f64>()
            / rows.iter().map(|r| r.mass).sum::<f64>()
    };
    let exact_call = exact(|r| r.old_call);
    let exact_loss = exact(|r| r.ev.max(0.) - r.ev * r.old_call);
    let mut old_call = Mean::default();
    let mut new_call = Mean::default();
    let mut old_loss = Mean::default();
    let mut new_loss = Mean::default();
    let mut gain = Mean::default();
    let mut realized = Mean::default();
    let mut residual = Mean::default();
    let mut tried = 0;
    while gain.n < samples {
        tried += 1;
        assert!(tried < samples * 100);
        let i = fixed.unwrap_or_else(|| rng.gen_range(0..hands.len()));
        let j = rng.gen_range(0..hands.len());
        if overlap(hands[i], hands[j]) {
            continue;
        }
        let h = root.sample_public(&[hands[i], hands[j]], &mut rng).unwrap();
        let coin = rng.gen();
        let mut old = PostflopRollout::responsive(coin, ALL);
        let d = h.decision(1).unwrap();
        assert_eq!((d.pot, d.stack, d.call), (320, 213, 0));
        // Select actual first-in BB jams, *not* check-then-jam lines.
        // Repeat the opening draw in finish, with the same counter seed.
        let slot = (board.len() - 3) * 9 + 1;
        if old.choose(&h, d, 1, slot, 0).unwrap() != JAM {
            continue;
        }
        let mut new = PostflopRollout::responsive(coin, ALL).with_closing(ALL);
        let [old_stack, new_stack] = [&mut old, &mut new].map(|policy| {
            let mut branch = h.clone();
            policy.finish(&mut branch).unwrap();
            assert_eq!(branch.actor(), None);
            let stack = branch.chips_at(0).unwrap();
            assert_eq!(stack + branch.chips_at(1).unwrap(), 746);
            assert!(matches!(stack, 0 | 213 | 373 | 746)); // lose, fold, tie, win
            stack
        });
        let a = f64::from(u8::from(old_stack != 213));
        let b = f64::from(u8::from(new_stack != 213));
        let ev = rows[i].ev;
        let delta = (b - a) * ev;
        let actual = (new_stack as f64 - old_stack as f64) / BB;
        old_call.add(a);
        new_call.add(b);
        old_loss.add(ev.max(0.) - a * ev);
        new_loss.add(ev.max(0.) - b * ev);
        gain.add(delta);
        realized.add(actual);
        residual.add(actual - delta);
    }
    eprintln!(
        "{}",
        json!({"board":board,"board_text":cards(board),"hero":hero,"seed":seed,"jams":samples,
        "oracle_old_call":exact_call,"oracle_old_loss_bb":exact_loss,
        "old_call":old_call.mean(),"new_call":new_call.mean(),
        "old_loss_bb":old_loss.mean(),"new_loss_bb":new_loss.mean(),
        "improvement_bb":gain.mean(),"paired_se_bb":gain.se(),
        "realized_bb":realized.mean(),"realized_paired_se_bb":realized.se()})
    );
    old_call.check(exact_call, exact_call);
    old_loss.check(
        exact_loss,
        exact(|r| {
            r.ev.powi(2)
                * if r.ev > 0. {
                    1. - r.old_call
                } else {
                    r.old_call
                }
        }),
    );
    assert!(residual.mean().abs() <= 6. * residual.se() + 1e-10);
    PairResult {
        board: cards(board),
        old_loss: old_loss.mean(),
        new_loss: new_loss.mean(),
        improvement: gain.mean(),
        se: gain.se(),
        realized: realized.mean(),
        realized_se: realized.se(),
    }
}

#[test]
#[ignore = "release calibration, exact turn enumeration plus paired strategy rollouts"]
fn turn_closing_calibration() {
    let (hands, rows) = oracle(&BOARD);
    for (hero, seed) in [(AQ, 240231), (KQ, 240232)] {
        let r = &rows[hands.iter().position(|&h| h == hero).unwrap()];
        eprintln!(
            "{}",
            json!({"hero":hero,"uniform_equity":r.uniform,
            "uniform_after_jam_ev_bb":r.ev,"premium_ev_bb":r.premium_ev,
            "premium_after_jam_ev_bb":r.premium_jam_ev,"old_call":r.old_call})
        );
        if hero == AQ {
            assert!((r.ev + 4.54738748).abs() < 1e-7);
            assert!((r.old_call - 0.56355961).abs() < 1e-7);
        } else {
            assert!((r.ev - 16.76859842).abs() < 1e-7);
            assert!((r.premium_ev + 2.03143939).abs() < 1e-7);
            assert!((r.premium_jam_ev + 2.96744721).abs() < 1e-7);
        }
        paired(&BOARD, &hands, &rows, Some(hero), seed, 2048);
    }
    paired(&BOARD, &hands, &rows, None, 240233, 12288);
}

// Keep the diagnostic board out of the holdout. Draw the first eight
// flops then eight turns from a separate deterministic stream. Weight
// each board equally regardless of BB's propensity to shove there.
#[test]
#[ignore = "release holdout, exhaustive flop and turn calibration"]
fn closing_holdout() {
    let mut boards = StdRng::seed_from_u64(0xc105_2026);
    let mut seen = vec![BOARD[..3].to_vec()];
    for n in [3, 4] {
        let mut rows = Vec::new();
        let mut effects = Mean::default();
        let mut returns = Mean::default();
        while rows.len() < 8 {
            let mut deck: Vec<u8> = (0..52).collect();
            deck.shuffle(&mut boards);
            let board = &deck[..n];
            if seen
                .iter()
                .any(|past| past.iter().all(|c| board[..3].contains(c)))
            {
                continue;
            }
            seen.push(board[..3].to_vec());
            let (hands, reference) = oracle(board);
            let seed = 0xc105_4000 + seen.len() as u64;
            let row = paired(board, &hands, &reference, None, seed, 2048);
            effects.add(row.improvement);
            returns.add(row.realized);
            rows.push(row);
        }
        let worst = rows
            .iter()
            .min_by(|x, y| x.improvement.total_cmp(&y.improvement))
            .unwrap();
        let best = rows
            .iter()
            .max_by(|x, y| x.improvement.total_cmp(&y.improvement))
            .unwrap();
        let count = rows.len() as f64;
        let average = |f: fn(&PairResult) -> f64| rows.iter().map(f).sum::<f64>() / count;
        let conditional_se = |f: fn(&PairResult) -> f64| {
            rows.iter().map(|r| f(r).powi(2)).sum::<f64>().sqrt() / count
        };
        eprintln!(
            "{}",
            json!({"street":if n==3 {"flop"} else {"turn"},"boards":rows.len(),
            "old_loss_bb":average(|r|r.old_loss),"new_loss_bb":average(|r|r.new_loss),
            "improvement_bb":effects.mean(),"across_boards_se_bb":effects.se(),
            "conditional_se_bb":conditional_se(|r|r.se),"realized_bb":returns.mean(),
            "realized_across_boards_se_bb":returns.se(),
            "realized_conditional_se_bb":conditional_se(|r|r.realized_se),
            "positive_boards":rows.iter().filter(|r|r.improvement>0.).count(),
            "worst_board":worst.board,"worst_improvement_bb":worst.improvement,
            "worst_loo_bb":(effects.sum-best.improvement)/(count-1.)})
        );
    }
}
