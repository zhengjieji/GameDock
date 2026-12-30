//! Only public cards, remaining hand sizes and the acting player's hand
//! enter the policy. We never use other players' actual card assignments.
use super::{count, endgame, patterns, patterns_up_to, rank, subtract, Counts, Move, Plans};
use serde_json::Value;
use std::sync::OnceLock;

pub(super) fn bid(hand: Counts) -> u8 {
    let moves = patterns(hand);
    let burden = Plans::new(&moves).cost(hand);
    let bombs = hand.iter().filter(|&&n| n == 4).count() as i32;
    let controls = i32::from(3 * hand[17] + 2 * hand[16] + hand[15] + hand[14] / 2) + 3 * bombs;
    // Two hands with the same high cards have different prospects if
    // one can shed the rest as a run and the other has to lead repeatedly.
    let shape = match burden {
        ..=240 => 3,
        241..=330 => 2,
        331..=415 => 1,
        416..=575 => 0,
        576..=685 => -1,
        _ => -2,
    };
    match controls + shape {
        ..=2 => 0,
        3..=4 => 1,
        5..=6 => 2,
        _ => 3,
    }
}

pub(super) struct Pool {
    pub(super) unknown: Counts,
    pub(super) exposed: Counts,
}

impl Pool {
    pub(super) fn new(mine: &[u8], bottom: &[u8], events: &[Value]) -> Self {
        let mut unseen = (1_u64 << 54) - 1;
        for &card in mine {
            unseen &= !(1 << card);
        }
        for cards in events.iter().filter_map(|e| e["cards"].as_array()) {
            for id in cards.iter().filter_map(Value::as_u64).filter(|&v| v < 54) {
                unseen &= !(1 << id);
            }
        }
        let mut exposed = [0; 18];
        for &card in bottom {
            if unseen & (1 << card) != 0 {
                exposed[rank(card)] += 1;
                unseen &= !(1 << card);
            }
        }
        let mut unknown = [0; 18];
        for card in 0..54 {
            if unseen & (1 << card) != 0 {
                unknown[rank(card)] += 1;
            }
        }
        Self { unknown, exposed }
    }
}

pub(super) struct Table {
    pub(super) me: usize,
    pub(super) lord: usize,
    pub(super) leader: usize,
    pub(super) previous: Option<Move>,
    pub(super) sizes: [usize; 3],
    pub(super) pool: Pool,
}

const SHORT: usize = 6;

fn endings(n: usize) -> &'static [Move] {
    static MOVES: OnceLock<[Vec<Move>; SHORT + 1]> = OnceLock::new();
    let by_size = MOVES.get_or_init(|| {
        let mut all: [Vec<Move>; SHORT + 1] = std::array::from_fn(|_| Vec::new());
        let deck: Vec<_> = (0..54).collect();
        for m in patterns_up_to(count(&deck), SHORT) {
            all[m.n].push(m);
        }
        all
    });
    &by_size[n]
}

fn choose(n: usize, k: usize) -> u32 {
    if k > n {
        return 0;
    }
    (0..k.min(n - k)).fold(1, |p, i| p * (n - i) as u32 / (i + 1) as u32)
}

// With at most six cards, every one-play finish has a unique rank
// pattern. Count physical hands, including unplayed public bottom cards.
#[derive(Default)]
struct Outs {
    total: u32,
    moves: Vec<(Move, u32)>,
}

impl Outs {
    fn new(pool: &Pool, n: usize, lord: bool) -> Self {
        if !(1..=SHORT).contains(&n) {
            return Self::default();
        }
        let must = if lord { pool.exposed } else { [0; 18] };
        let held = must.iter().sum::<u8>() as usize;
        let available = pool.unknown.iter().sum::<u8>() as usize;
        if held > n || available < n - held {
            return Self::default();
        }
        let mut moves = Vec::new();
        for &m in endings(n) {
            let mut ways = 1;
            for (r, &taken) in m.take.iter().enumerate().skip(3) {
                if taken < must[r] || taken - must[r] > pool.unknown[r] {
                    ways = 0;
                    break;
                }
                if taken > must[r] {
                    ways *= choose(pool.unknown[r] as usize, (taken - must[r]) as usize);
                }
            }
            if ways > 0 {
                moves.push((m, ways));
            }
        }
        Self {
            total: choose(available, n - held),
            moves,
        }
    }

    // Per thousand allocations, rounded up so a rare finish is still visible.
    fn over(&self, lead: Move) -> i32 {
        if self.total == 0 {
            return 0;
        }
        let wins: u32 = self
            .moves
            .iter()
            .filter(|(m, _)| m.beats(lead))
            .map(|(_, n)| *n)
            .sum();
        (1000_u64 * u64::from(wins)).div_ceil(u64::from(self.total)) as i32
    }
}

impl Table {
    // A two-play finish is certain if no opponent could hold a legal reply.
    // Check only necessary conditions for long sequences. A false positive
    // costs us an opportunity, never a false guarantee.
    fn could_answer(&self, seat: usize, lead: Move) -> bool {
        use super::Kind::*;
        let n = self.sizes[seat];
        let must = if seat == self.lord {
            self.pool.exposed
        } else {
            [0; 18]
        };
        let held = must.iter().sum::<u8>() as usize;
        let possible = |reply: &Move| {
            if reply.n > n || !reply.beats(lead) {
                return false;
            }
            let mut used = held;
            for (r, &need) in reply.take.iter().enumerate().skip(3) {
                let extra = need.saturating_sub(must[r]);
                if extra > self.pool.unknown[r] {
                    return false;
                }
                used += extra as usize;
            }
            used <= n
        };
        if endings(2).iter().any(|m| m.kind == Rocket && possible(m))
            || endings(4).iter().any(|m| m.kind == Bomb && possible(m))
        {
            return true;
        }
        if n < lead.n || lead.power() {
            return false;
        }
        if lead.n > SHORT {
            return lead.high < if lead.kind == FourPairs { 15 } else { 14 };
        }
        endings(lead.n).iter().any(possible)
    }

    pub(super) fn choose(&self, hand: Counts) -> Option<Move> {
        let moves = patterns(hand);
        let legal = |m: &&Move| self.previous.is_none_or(|p| m.beats(p));
        if let Some(&out) = moves.iter().filter(legal).find(|m| m.take == hand) {
            return Some(out);
        }
        let next = (self.me + 1) % 3;
        let last = (self.me + 2) % 3;
        let teammate = |s| self.me != self.lord && s != self.lord;
        let enemy_left = if self.me == self.lord {
            self.sizes[next].min(self.sizes[last])
        } else {
            self.sizes[self.lord]
        };
        let mate_led = self.previous.is_some() && teammate(self.leader);
        let next_out = Outs::new(&self.pool, self.sizes[next], next == self.lord);
        let last_out = Outs::new(&self.pool, self.sizes[last], last == self.lord);
        let pass_risk = match self.previous {
            Some(m) if !teammate(next) && self.leader != next => next_out.over(m),
            _ => 0,
        };
        let mut plans = Plans::new(&moves);
        let mut best = None;
        let mut value = (true, true, i32::MAX, i32::MAX);
        for &m in moves.iter().filter(legal) {
            let rem = subtract(hand, &m).unwrap();
            let out_next = moves.iter().any(|tail| tail.take == rem);
            let protected = mate_led && self.sizes[self.leader] <= 2 && pass_risk == 0;
            if out_next
                && !protected
                && [next, last]
                    .into_iter()
                    .all(|s| teammate(s) || !self.could_answer(s, m))
            {
                return Some(m);
            }
            let mut cost = plans.cost(rem) + m.high as i32 * 2;
            if m.power() {
                cost += if enemy_left <= 2 { 18 } else { 156 };
            }
            if !m.power() && rem[16] + rem[17] == 1 && hand[16] + hand[17] == 2 {
                cost += 65;
            }
            let first = next_out.over(m);
            let second = last_out.over(m);
            // A farmer acting after the landlord cannot be fed safely if
            // the landlord can go out first. Also account for the threat
            // behind the next player instead of relying on them to cover.
            let (immediate, delayed, support) = if teammate(next) {
                (0, second, first)
            } else if teammate(last) {
                (first, 0, second)
            } else {
                (first, second, 0)
            };
            if mate_led {
                let cover = pass_risk > immediate;
                if !cover && (!out_next || self.sizes[self.leader] <= 2) {
                    continue;
                }
                if m.power() && !out_next && enemy_left > 3 && pass_risk < 100 {
                    continue;
                }
            }
            if self.previous.is_some()
                && m.power()
                && !out_next
                && enemy_left > 4
                && self.sizes[self.me] > 7
                && pass_risk < 100
            {
                continue;
            }
            cost += immediate + delayed / 2;
            if self.previous.is_none() {
                let assist = if teammate(next) {
                    support
                } else {
                    support * (1000 - immediate) / 2000
                };
                cost -= assist / 3;
            }
            // Against a possible last single, pair or triple prefer a
            // guaranteed block. Preserve bombs when a plain cover suffices.
            let key = (
                self.sizes[next] <= 3 && immediate > 0,
                mate_led && m.power() && !out_next,
                if self.sizes[next] <= 3 { immediate } else { 0 },
                cost,
            );
            if key < value {
                best = Some(m);
                value = key;
            }
        }
        endgame::refine(self, hand, &moves, best)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashMap;

    #[test]
    fn physical_bottom_cards_only_remain_exposed_until_played() {
        let pool = Pool::new(
            &[5, 52],
            &[6, 7, 53],
            &[
                json!({"seat":0,"bid":1}),
                json!({"seat":0,"cards":[4,6]}),
                json!({"seat":1,"pass":true}),
            ],
        );
        assert_eq!(pool.exposed, count(&[7, 53]));
        assert_eq!(
            pool.unknown,
            count(&(0..52).filter(|c| !(4..=7).contains(c)).collect::<Vec<_>>())
        );
        let pool = Pool::new(&[7, 53], &[6, 7, 53], &[json!({"seat":0,"cards":[6]})]);
        assert_eq!(pool.exposed, [0; 18]);
    }

    #[test]
    fn weighted_finish_counts_match_physical_deals() {
        // Combinations of the same rank are separate allocations, but
        // the known landlord card is never available to a farmer.
        let unseen = [4, 5, 6, 7, 8, 9, 10, 12, 13, 16, 20, 52, 53];
        let pool = Pool {
            unknown: count(&unseen),
            exposed: count(&[14]),
        };
        for lord in [false, true] {
            for n in 1..=SHORT {
                let mut exact = HashMap::new();
                let mut total = 0;
                for mask in 0usize..1 << unseen.len() {
                    if mask.count_ones() as usize + usize::from(lord) != n {
                        continue;
                    }
                    total += 1;
                    let mut hand = if lord { pool.exposed } else { [0; 18] };
                    for (i, &c) in unseen.iter().enumerate() {
                        if mask & (1 << i) != 0 {
                            hand[rank(c)] += 1;
                        }
                    }
                    if let Some(m) = patterns(hand).into_iter().find(|m| m.take == hand) {
                        *exact.entry(m).or_insert(0) += 1;
                    }
                }
                let outs = Outs::new(&pool, n, lord);
                assert_eq!(outs.total, total);
                assert_eq!(outs.moves.into_iter().collect::<HashMap<_, _>>(), exact);
            }
        }
    }

    #[test]
    fn a_compact_hand_bids_more_with_the_same_controls() {
        let compact = count(&[
            4, 5, 8, 9, 12, 13, 16, 17, 20, 21, 24, 25, 28, 29, 32, 0, 53,
        ]);
        let broken = count(&[
            4, 5, 8, 12, 13, 20, 21, 24, 28, 29, 36, 37, 40, 44, 45, 0, 53,
        ]);
        assert!(bid(compact) > bid(broken));
    }

    #[test]
    fn a_safe_lead_closes_in_two_plays() {
        let table = Table {
            me: 0,
            lord: 0,
            leader: 0,
            previous: None,
            sizes: [3, 4, 5],
            pool: Pool {
                unknown: count(&[0, 1, 8, 9, 16, 20, 24, 28, 52]),
                exposed: [0; 18],
            },
        };
        // Only the high joker is unanswerable. Leading the low pair lets
        // either farmer take control if their unknown cards include a pair.
        assert_eq!(table.choose(count(&[4, 5, 53])).unwrap().take, count(&[53]));
    }
}
