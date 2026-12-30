//! Exact cash-game settlement after all unmatched bets have been returned.
//! Unobserved folded cards marginalize out, leaving uniformly random runouts.
use arena_core::{ShowdownBoard, ShowdownRank};
use serde::Deserialize;
use serde_json::{json, Value};
use std::cmp::{Ordering, Reverse};

const MAX: usize = 9;
const MAX_RAKE: u64 = 1_000_000_000;
const MAX_POT: u64 = (1 << 53) - 1;
// LCM(1..=9), so even a sequence of different split sizes sums exactly.
const UNITS: u64 = 2520;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    button: usize,
    seats: Vec<Seat>,
    board: Vec<String>,
    #[serde(default)]
    rake_bps: u64,
    #[serde(default)]
    rake_cap: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Seat {
    paid: u64,
    cards: Vec<String>,
}

struct Player {
    hole: [u8; 2],
    paid: u64,
    bit: u16,
}

#[derive(Clone, Copy, Default)]
struct Equity {
    wins: u64,
    ties: u64,
    units: u64,
    chips: u128,
}

pub(super) struct Pot {
    pub(super) gross: u64,
    pub(super) rake: u64,
    pub(super) eligible: Vec<usize>,
    equity: [Equity; MAX],
}

#[derive(Clone, Copy, Default)]
struct Conditional {
    boards: u64,
    chips: [u128; MAX],
}

// One deal fits the JSON-safe integer range. Across C(48,5) deals the
// numerator needs up to 74 bits. Divide before converting large integer
// parts to binary64 so even a very large constant payout stays exact.
fn average(chips: u128, boards: u64) -> f64 {
    let n = u128::from(boards);
    (chips / n) as f64 + (chips % n) as f64 / boards as f64
}

struct Plan {
    // A live player's bit position is their index in clockwise payout order.
    // The hand list itself is sorted from highest contribution to lowest.
    order: [usize; MAX],
    players: Vec<Player>,
    pots: Vec<Pot>,
    boards: u64,
    scoop: [u64; MAX],
    cash: [u64; MAX],
    next: [Conditional; 52],
}

/// Matched contributions and live flags in seat order, after refunds.
pub(super) fn layers(seats: &[(u64, bool)], bps: u64, cap: u64) -> Vec<Pot> {
    // Match arena-core settlement: dead chips add to each cumulative
    // gross, but only live contributions define pot boundaries. The fee
    // is rounded and capped once on the cumulative amount.
    let mut pots = Vec::new();
    let (mut total, mut fee, mut previous) = (0, 0, 0);
    let mut levels = seats
        .iter()
        .filter(|x| x.1)
        .map(|x| x.0)
        .collect::<Vec<_>>();
    levels.sort_unstable();
    for level in levels {
        if previous == level {
            continue;
        }
        let gross = seats.iter().map(|s| s.0.min(level)).sum::<u64>();
        let rake = ((u128::from(gross) * u128::from(bps) / 10_000) as u64).min(cap);
        let eligible = seats
            .iter()
            .enumerate()
            .filter(|(_, s)| s.1 && s.0 >= level)
            .map(|(i, _)| i)
            .collect();
        pots.push(Pot {
            gross: gross - total,
            rake: rake - fee,
            eligible,
            equity: [Equity::default(); MAX],
        });
        (total, fee, previous) = (gross, rake, level);
    }

    pots
}

impl Plan {
    fn prepare(
        q: &Request,
        take: &mut impl FnMut(&str) -> Result<u8, String>,
    ) -> Result<Self, String> {
        let n = q.seats.len();
        if q.button >= n || !matches!(q.board.len(), 0 | 3 | 4 | 5) {
            return Err("庄位必须在桌内，公共牌须为 0、3、4 或 5 张".into());
        }
        if q.rake_bps > 10_000 || q.rake_cap > MAX_RAKE || (q.rake_bps > 0 && q.rake_cap == 0) {
            return Err("抽水为 0–10000 个基点，上限不超过十亿，启用抽水时上限须为正".into());
        }
        let mut players = Vec::with_capacity(n);
        let mut order = [0; MAX];
        let mut capacity = MAX_POT;
        for offset in 1..=n {
            let i = (q.button + offset) % n;
            let seat = &q.seats[i];
            capacity = capacity
                .checked_sub(seat.paid)
                .ok_or("总投入不得超过 9007199254740991")?;
            if seat.paid == 0 && !seat.cards.is_empty() {
                return Err("每位未弃牌玩家的有效投入都须大于零".into());
            }
            if seat.cards.is_empty() {
                continue;
            }
            let [a, b] = seat.cards.as_slice() else {
                return Err("摊牌须提供两张底牌，弃牌请传空数组".into());
            };
            order[players.len()] = i;
            players.push(Player {
                hole: [take(a)?, take(b)?],
                paid: seat.paid,
                bit: 1 << players.len(),
            });
        }
        if players.len() < 2 {
            return Err("摊牌至少需要两位未弃牌的玩家".into());
        }
        players.sort_unstable_by_key(|p| Reverse(p.paid));
        let high = q.seats.iter().map(|s| s.paid).max().unwrap();
        if q.seats.iter().filter(|s| s.paid == high).count() < 2 {
            return Err("最高投入中有未跟注部分，请先退回后再计算".into());
        }
        if players[0].paid < high {
            return Err("最高一层底池没有未弃牌的玩家".into());
        }
        let seats = q
            .seats
            .iter()
            .map(|s| (s.paid, !s.cards.is_empty()))
            .collect::<Vec<_>>();
        let pots = layers(&seats, q.rake_bps, q.rake_cap);
        Ok(Self {
            order,
            players,
            pots,
            boards: 0,
            scoop: [0; MAX],
            cash: [0; MAX],
            next: [Conditional::default(); 52],
        })
    }

    fn deal(&mut self, cards: [u8; 5], known: usize) {
        let board = ShowdownBoard::new(cards).expect("distinct runout");
        self.boards += 1;
        let mut paid = [0; MAX];
        let mut overall = 0_u16;
        let mut best = ShowdownRank::default();
        let mut winners = 0_u16;
        let mut ranked = 0;
        // Starting at the last side pot, successively admit shorter stacks.
        // This evaluates each holding exactly once, regardless of pot count.
        for pot in self.pots.iter_mut().rev() {
            for p in &self.players[ranked..pot.eligible.len()] {
                let rank = board.rank(p.hole).expect("validated, disjoint hole cards");
                match rank.cmp(&best) {
                    Ordering::Greater => {
                        best = rank;
                        winners = p.bit;
                    }
                    Ordering::Equal => winners |= p.bit,
                    Ordering::Less => {}
                }
            }
            ranked = pot.eligible.len();
            let net = pot.gross - pot.rake;
            // A split is never a scoop, even if an odd chip leaves just one
            // seat with a positive award. Fully raked layers have no prize.
            if net > 0 {
                overall |= winners;
            }
            if winners.is_power_of_two() {
                let i = self.order[winners.trailing_zeros() as usize];
                let e = &mut pot.equity[i];
                e.wins += 1;
                e.units += UNITS;
                e.chips += u128::from(net);
                paid[i] += net;
                continue;
            }
            let count = u64::from(winners.count_ones());
            let mut odd = net % count;
            let mut mask = winners;
            while mask != 0 {
                let i = self.order[mask.trailing_zeros() as usize];
                mask &= mask - 1;
                let amount = net / count + u64::from(odd > 0);
                odd = odd.saturating_sub(1);
                let e = &mut pot.equity[i];
                e.ties += 1;
                e.units += UNITS / count;
                e.chips += u128::from(amount);
                paid[i] += amount;
            }
        }
        if overall.is_power_of_two() {
            self.scoop[self.order[overall.trailing_zeros() as usize]] += 1;
        }
        for &i in &self.order[..self.players.len()] {
            self.cash[i] += u64::from(paid[i] > 0);
        }
        // A flop runout {x,y} is counted once above and once under each of
        // "turn x" and "turn y". No order-specific decisions remain.
        if matches!(known, 3 | 4) {
            for &card in &cards[known..] {
                let row = &mut self.next[card as usize];
                row.boards += 1;
                for &i in &self.order[..self.players.len()] {
                    row.chips[i] += u128::from(paid[i]);
                }
            }
        }
    }

    fn enumerate(&mut self, board: &mut [u8; 5], known: usize, pos: usize, deck: &[u8]) {
        if pos == 5 {
            self.deal(*board, known);
            return;
        }
        for i in 0..=deck.len() - (5 - pos) {
            board[pos] = deck[i];
            self.enumerate(board, known, pos + 1, &deck[i + 1..]);
        }
    }

    fn report(self, q: &Request) -> Value {
        // Subtract exact integers before conversion so a fractional loss
        // against a near-limit stack is not rounded away.
        let mean = |n: u64| n as f64 / self.boards as f64;
        let seats: Vec<_> = q
            .seats
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let chips = self
                    .pots
                    .iter()
                    .map(|pot| pot.equity[i].chips)
                    .sum::<u128>();
                let net = chips as i128 - i128::from(s.paid) * i128::from(self.boards);
                json!({
                    "payout": average(chips, self.boards),
                    "net": net.signum() as f64 * average(net.unsigned_abs(), self.boards),
                    "cash": mean(self.cash[i]),
                    "scoop": mean(self.scoop[i]),
                })
            })
            .collect();
        let pots: Vec<_> = self
            .pots
            .iter()
            .map(|pot| {
                let row: Vec<_> = pot.equity[..q.seats.len()]
                    .iter()
                    .map(|e| {
                        json!({
                            "win": mean(e.wins),
                            "tie": mean(e.ties),
                            "share": e.units as f64 / (self.boards * UNITS) as f64,
                            "payout": average(e.chips, self.boards)
                        })
                    })
                    .collect();
                json!({"gross":pot.gross,"rake":pot.rake,"eligible":pot.eligible,"seats":row})
            })
            .collect();
        let next: Vec<_> = self
            .next
            .iter()
            .enumerate()
            .filter(|(_, c)| c.boards != 0)
            .map(|(i, c)| {
                let card = format!(
                    "{}{}",
                    b"23456789TJQKA"[i / 4] as char,
                    b"cdhs"[i % 4] as char
                );
                let payouts: Vec<_> = c.chips[..q.seats.len()]
                    .iter()
                    .map(|&v| average(v, c.boards))
                    .collect();
                json!({"card":card,"boards":c.boards,"payouts":payouts})
            })
            .collect();
        json!({"boards":self.boards,"pot":q.seats.iter().map(|s|s.paid).sum::<u64>(),
            "rake":self.pots.iter().map(|p|p.rake).sum::<u64>(),
            "seats":seats,"pots":pots,"next":next})
    }
}

pub(super) fn solve(input: &Value) -> Result<Value, String> {
    // Reject serde's positional struct syntax. The public API takes objects.
    let seats = input
        .get("seats")
        .and_then(Value::as_array)
        .ok_or("请提供各座位的投入和手牌")?;
    if !(2..=MAX).contains(&seats.len()) || !seats.iter().all(Value::is_object) {
        return Err("需要 2–9 个座位对象".into());
    }
    let q = Request::deserialize(input).map_err(|e| e.to_string())?;
    let mut used = 0_u64;
    let mut take = |s: &str| -> Result<u8, String> {
        let card = super::parse(s.as_bytes())?;
        if used & (1 << card) != 0 {
            return Err("不能重复使用同一张牌".into());
        }
        used |= 1 << card;
        Ok(card)
    };
    let mut plan = Plan::prepare(&q, &mut take)?;
    let mut board = [0; 5];
    for (out, card) in board.iter_mut().zip(&q.board) {
        *out = take(card)?;
    }
    let deck: Vec<_> = (0..52).filter(|&i| used & (1 << i) == 0).collect();
    plan.enumerate(&mut board, q.board.len(), q.board.len(), &deck);
    Ok(plan.report(&q))
}
