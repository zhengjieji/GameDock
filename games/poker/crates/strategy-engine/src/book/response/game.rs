//! Precompute the chip flows of each possible caller set once. During
//! training a single board rank per live seat prices many unilateral
//! deviations. The independent evaluation always settles via arena_core.
use super::{Holes, MAX};
use arena_core::hand_rank;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum State {
    Active,
    Folded,
    AllIn,
}

#[derive(Deserialize)]
struct Seat {
    state: State,
    bet: u64,
    stack: u64,
    paid: u64,
}

#[derive(Deserialize)]
struct Table {
    button: usize,
    seats: Vec<Seat>,
    rake_bps: u64,
    rake_cap: u64,
}

pub(super) struct Response {
    pub seat: usize,
    pub add: u64,
}

pub(super) struct Game {
    pub hero: usize,
    pub seats: usize,
    pub to: u64,
    pub responses: Vec<Response>,
    pub prior_all_in: bool,
    pub jam: Vec<Pot>,
    pub check: Option<Pot>,
    live: u16,
    earlier: [u16; MAX],
}

struct Layer {
    eligible: u16,
    amount: u64,
}

pub(super) struct Pot {
    layers: Vec<Layer>,
    // Gain from this decision starts negative by the incremental cost.
    delta: [i64; MAX],
}

pub(super) struct Strength {
    stronger: [u16; MAX],
    tied: [u16; MAX],
    earlier: [u16; MAX],
}

impl Game {
    // Only a spectator snapshot enters the training game.
    pub(super) fn new(public: &Value, hero: usize, check: bool) -> Result<Self, String> {
        let table = Table::deserialize(public).map_err(|e| e.to_string())?;
        let seats = table.seats.len();
        let me = &table.seats[hero];
        let to = me.bet + me.stack;
        let mut forced = 1 << hero;
        let mut live = forced;
        let mut responses = Vec::new();
        for d in 1..seats {
            let seat = (hero + d) % seats;
            let s = &table.seats[seat];
            match s.state {
                State::Active => responses.push(Response {
                    seat,
                    add: s.stack.min(to - s.bet),
                }),
                State::AllIn => forced |= 1 << seat,
                State::Folded => continue,
            }
            live |= 1 << seat;
        }
        let mut earlier = [0; MAX];
        let mut previous = 0;
        for d in 1..=seats {
            let i = (table.button + d) % seats;
            earlier[i] = previous;
            previous |= 1 << i;
        }
        let jam = (0..1usize << responses.len())
            .map(|mask| {
                let mut eligible = forced;
                let mut cost = [0; MAX];
                cost[hero] = me.stack;
                for (j, r) in responses.iter().enumerate() {
                    if mask & (1 << j) != 0 {
                        eligible |= 1 << r.seat;
                        cost[r.seat] = r.add;
                    }
                }
                table.pot(eligible, cost)
            })
            .collect();
        Ok(Self {
            hero,
            seats,
            to,
            responses,
            prior_all_in: forced.count_ones() > 1,
            jam,
            check: check.then(|| table.pot(live, [0; MAX])),
            live,
            earlier,
        })
    }

    pub(super) fn rank(&self, holes: &Holes, board: [u8; 5]) -> Strength {
        let mut strength = Strength {
            stronger: [0; MAX],
            tied: [0; MAX],
            earlier: self.earlier,
        };
        let mut seven = [0; 7];
        seven[..5].copy_from_slice(&board);
        let mut ranks = [[0; 6]; MAX];
        for i in 0..self.seats {
            if self.live & (1 << i) == 0 {
                continue;
            }
            seven[5..].copy_from_slice(&holes[i]);
            ranks[i] = hand_rank(&seven).expect("joint deal");
            strength.tied[i] = 1 << i;
            for j in 0..i {
                if self.live & (1 << j) == 0 {
                    continue;
                }
                match ranks[i].cmp(&ranks[j]) {
                    std::cmp::Ordering::Less => strength.stronger[i] |= 1 << j,
                    std::cmp::Ordering::Greater => strength.stronger[j] |= 1 << i,
                    std::cmp::Ordering::Equal => {
                        strength.tied[i] |= 1 << j;
                        strength.tied[j] |= 1 << i;
                    }
                }
            }
        }
        strength
    }
}

impl Table {
    fn pot(&self, live: u16, cost: [u64; MAX]) -> Pot {
        let mut delta = cost.map(|x| -(x as i64));
        let mut paid: Vec<_> = self
            .seats
            .iter()
            .zip(cost)
            .map(|(s, add)| s.paid + add)
            .collect();
        let i = (0..paid.len()).max_by_key(|&i| paid[i]).unwrap();
        let matched = (0..paid.len())
            .filter(|&j| j != i)
            .map(|j| paid[j])
            .max()
            .unwrap();
        delta[i] += (paid[i] - matched) as i64;
        paid[i] = matched;
        // Dead money counts towards gross but never splits an odd chip
        // into a separate layer. Rake is capped across the entire pot.
        let mut levels: Vec<_> = (0..paid.len())
            .filter(|&j| live & (1 << j) != 0)
            .map(|j| paid[j])
            .collect();
        levels.sort_unstable();
        levels.dedup();
        let mut layers = Vec::new();
        let (mut previous, mut cumulative, mut rake) = (0, 0, 0);
        for level in levels {
            let mut eligible = live;
            let mut amount = 0;
            for (j, &x) in paid.iter().enumerate() {
                amount += x.min(level) - x.min(previous);
                if x < level {
                    eligible &= !(1 << j);
                }
            }
            previous = level;
            if live.count_ones() > 1 {
                cumulative += amount;
                let fee = ((cumulative as u128 * self.rake_bps as u128 / 10_000) as u64)
                    .min(self.rake_cap);
                amount -= fee - rake;
                rake = fee;
            }
            layers.push(Layer { eligible, amount });
        }
        Pot { layers, delta }
    }
}

impl Pot {
    pub(super) fn even(&self) -> bool {
        self.layers
            .iter()
            .all(|p| p.eligible.count_ones() == 1 || p.amount % 2 == 0)
    }

    pub(super) fn heads_up(&self, seat: usize, equity: f64) -> f64 {
        let mut value = self.delta[seat] as f64;
        for layer in &self.layers {
            if layer.eligible & (1 << seat) != 0 {
                value += layer.amount as f64
                    * if layer.eligible.count_ones() == 1 {
                        1.
                    } else {
                        equity
                    };
            }
        }
        value
    }

    /// In heads-up, the seat after the button receives each odd chip.
    pub(super) fn heads_up_split(&self, seat: usize, equity: f64, tie: f64, button: usize) -> f64 {
        let odd = self
            .layers
            .iter()
            .filter(|l| l.eligible.count_ones() == 2 && l.amount % 2 == 1)
            .count();
        self.heads_up(seat, equity) + odd as f64 * tie * if seat == button { -0.5 } else { 0.5 }
    }

    pub(super) fn gain(&self, seat: usize, s: &Strength) -> f64 {
        let mut net = self.delta[seat];
        for &Layer { eligible, amount } in &self.layers {
            if eligible & (1 << seat) == 0 || eligible & s.stronger[seat] != 0 {
                continue;
            }
            let winners = eligible & s.tied[seat];
            let count = u64::from(winners.count_ones());
            let before = u64::from((winners & s.earlier[seat]).count_ones());
            net += (amount / count + u64::from(before < amount % count)) as i64;
        }
        net as f64
    }
}
