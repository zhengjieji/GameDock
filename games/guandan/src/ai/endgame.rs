//! Small public-information endgames. Every candidate is evaluated against
//! the same deals. A deal gets perfect-information play *after* the root
//! decision, so the aggregate orders moves, not calibrated win probabilities.
use super::{
    table::{cards, mask, Pool},
    Choice, Play, View,
};
use crate::cards::{beats, moves};
use rand::{rngs::StdRng, seq::index::sample, SeedableRng};
use std::collections::HashMap;
use std::rc::Rc;

// Up to six unseen cards have at most 6! / (2! 2! 2!) = 90 allocations.
// A short seat or an exposed transfer can reduce a larger pool just as
// far. Count assignments, not cards. Only complete, preselected batches
// may contribute to a recommendation, even if search runs out of nodes.
const FIRST_BATCH: usize = 8;
const SECOND_BATCH: usize = 20;
const MAX_DEALS: usize = 32;
const EXACT_DEALS: usize = 90;
const NODE_LIMIT: usize = 45_000;
const RACE_PLAYS: usize = u64::BITS as usize;
type Hands = [u128; 4];
const MATCH_WIN: i32 = 8;
const SETBACK: i32 = 12;
const LIMIT: i32 = MATCH_WIN + SETBACK;

// Ownership is fixed within a deal. Its unplayed union and current trick
// determine the rest of the tree, including who receives a wind.
#[derive(PartialEq, Eq, Hash)]
struct Position {
    remaining: u128,
    first: u8,
    leader: u8,
    seat: u8,
    top: [u8; 3],
}
type Cache = HashMap<Position, (i32, i32)>;

// Assign one physical card at a time. The slots left at each seat fix
// both the next card and the number of ways to complete the assignment.
// Count these once, then select complete deals by index. Rejecting random
// shuffles after a low tribute could otherwise miss nearly all legal deals.
struct Allocations<'a> {
    pool: &'a Pool,
    cards: Vec<u8>,
    seats: [usize; 3],
    stride: [usize; 3],
    ways: Vec<Option<usize>>,
}

impl Allocations<'_> {
    fn count(&mut self, remaining: [usize; 3], index: usize) -> usize {
        if let Some(n) = self.ways[index] {
            return n;
        }
        let id = self.cards[remaining.iter().sum::<usize>() - 1];
        let mut total = 0;
        for i in 0..3 {
            if remaining[i] > 0 && self.pool.possible[self.seats[i]] & (1 << id) != 0 {
                let mut next = remaining;
                next[i] -= 1;
                total += self.count(next, index - self.stride[i]);
            }
        }
        self.ways[index] = Some(total);
        total
    }

    fn deal(&self, mut slots: [usize; 3], mut rank: usize) -> Hands {
        let mut hands = self.pool.held;
        let mut index = self.ways.len() - 1;
        for &id in self.cards.iter().rev() {
            for (i, &seat) in self.seats.iter().enumerate() {
                if slots[i] == 0 || self.pool.possible[seat] & (1 << id) == 0 {
                    continue;
                }
                let next = index - self.stride[i];
                let n = self.ways[next].expect("counted continuation");
                if rank < n {
                    hands[seat] |= 1 << id;
                    slots[i] -= 1;
                    index = next;
                    break;
                }
                rank -= n;
            }
        }
        debug_assert_eq!((rank, index), (0, 0));
        hands
    }
}

fn assignments(v: &View<'_>, pool: &Pool) -> Vec<Hands> {
    let seats = [1, 2, 3].map(|step| (v.seat + step) % 4);
    let slots = seats.map(|s| v.counts[s] - pool.held[s].count_ones() as usize);
    let size = pool.free.count_ones() as usize;
    if slots.iter().sum::<usize>() != size {
        return vec![];
    }
    if let Some(i) = slots.iter().position(|&n| n == size) {
        let seat = seats[i];
        if pool.free & !pool.possible[seat] != 0 {
            return vec![];
        }
        let mut h = pool.held;
        h[seat] |= pool.free;
        return vec![h];
    }
    // At most fourteen unknowns across three seats. The largest
    // allocation count is 14! / (5! 5! 4!) = 252,252.
    let mut states = 1;
    let stride = slots.map(|n| {
        let step = states;
        states *= n + 1;
        step
    });
    let mut tree = Allocations {
        pool,
        cards: cards(pool.free).collect(),
        seats,
        stride,
        ways: vec![None; states],
    };
    tree.ways[0] = Some(1);
    let total = tree.count(slots, states - 1);
    let n = if total <= EXACT_DEALS {
        total
    } else {
        total.min(MAX_DEALS)
    };
    let mut rng = StdRng::seed_from_u64(pool.free as u64 ^ (pool.free >> 64) as u64);
    sample(&mut rng, total, n)
        .into_iter()
        .map(|k| tree.deal(slots, k))
        .collect()
}

struct Action {
    play: Play,
    used: u128,
}

// Keep the lowest physical IDs of each equivalent set. These masks are
// private to the search. Root declarations keep their exact suit and copy.
fn canonical(hand: u128, group: u128) -> u128 {
    let mut higher = group;
    for _ in 0..(hand & group).count_ones() {
        higher &= higher - 1;
    }
    (hand | group) & !higher
}

struct Menu {
    options: Vec<Action>,
    interchangeable: Vec<u128>,
}

// A seat often has exactly the same hand across several public allocations.
// Reuse its legal plays for this decision only.
type Menus = HashMap<u128, Rc<Menu>>;

struct Search {
    menus: [Rc<Menu>; 4],
    us: usize,
    ace_tries: [u8; 2],
}

#[derive(Clone, Copy)]
struct State<'a> {
    hands: Hands,
    first: Option<usize>,
    leader: usize,
    seat: usize,
    top: Option<&'a Play>,
}

impl Menu {
    fn new(h: u128, level: u8) -> Self {
        let plays = moves(&cards(h).collect::<Vec<_>>(), level);
        // No subset can acquire a straight flush that was impossible
        // in the original hand. In that case suits are irrelevant, but
        // wild hearts are still distinct from natural level cards.
        let mut same = Vec::new();
        if plays.iter().any(|p| p.kind == "flush") {
            for id in cards(h & (h >> 54)) {
                same.push((1u128 << id) | (1u128 << (id + 54)));
            }
        } else {
            let mut ranks = [0u128; 18];
            for id in cards(h) {
                let r = if crate::cards::wild(id, level) {
                    17
                } else {
                    crate::cards::rank(id) as usize
                };
                ranks[r] |= 1u128 << id;
            }
            same.extend(ranks.into_iter().filter(|m| m.count_ones() > 1));
        }
        let mut options: Vec<_> = plays
            .into_iter()
            .map(|play| Action {
                used: mask(&play.cards),
                play,
            })
            .filter(|a| same.iter().all(|&m| canonical(a.used, m) == a.used))
            .collect();
        options.sort_by_key(|a| std::cmp::Reverse((a.play.cards.len(), a.play.high)));
        Self {
            options,
            interchangeable: same,
        }
    }

    fn normalize(&self, hand: u128) -> u128 {
        self.interchangeable
            .iter()
            .fold(hand, |bits, &group| canonical(bits, group))
    }
}

impl Search {
    #[cfg(test)]
    fn new(hands: Hands, v: &View<'_>) -> Self {
        Self::cached(hands, v, &mut Menus::new())
    }

    fn cached(hands: Hands, v: &View<'_>, menus: &mut Menus) -> Self {
        Self {
            menus: hands.map(|h| {
                Rc::clone(
                    menus
                        .entry(h)
                        .or_insert_with(|| Rc::new(Menu::new(h, v.level))),
                )
            }),
            us: v.seat % 2,
            ace_tries: v.ace_tries,
        }
    }

    fn value(&self, first: usize, gain: i32) -> i32 {
        // A one-three and a double both win the match. Rewarding a double
        // here would risk a certain win to chase a meaningless extra level.
        let team = first % 2;
        let result = if gain >= 2 && self.ace_tries[team] > 0 {
            MATCH_WIN
        } else if self.ace_tries[team] == 3 {
            gain - SETBACK
        } else if self.ace_tries[1 - team] == 3 {
            gain + SETBACK
        } else {
            gain
        };
        if team == self.us {
            result
        } else {
            -result
        }
    }

    fn weight(&self, pool: &Pool, hands: Hands) -> i32 {
        // A deliberate pass with the same cards makes a deal affording
        // an immediate exit less persuasive. It never rules one out.
        let mut weight = 8;
        for (s, declined) in pool.declined.iter().enumerate() {
            if let Some(top) = declined {
                if self.menus[s]
                    .options
                    .iter()
                    .any(|a| a.used == hands[s] && beats(&a.play, top))
                {
                    weight /= 2;
                }
            }
        }
        weight.max(1)
    }

    fn after<'a>(
        &self,
        mut state: State<'a>,
        action: Option<(&'a Play, u128)>,
    ) -> Result<State<'a>, i32> {
        let seat = state.seat;
        if let Some((play, used)) = action {
            let left = &mut state.hands[seat];
            self.remove(left, seat, used);
            state.top = Some(play);
            state.leader = seat;
            if *left == 0 {
                let first = *state.first.get_or_insert(seat);
                let mate_out = state.hands[(first + 2) % 4] == 0;
                let finished = state.hands.iter().filter(|&&h| h == 0).count();
                let gain = match (finished, mate_out) {
                    (2, true) => 3,
                    (3, true) => 2,
                    (3, false) => 1,
                    _ => 0,
                };
                if gain > 0 {
                    return Err(self.value(first, gain));
                }
            }
        }
        for offset in 1..=4 {
            let next = (seat + offset) % 4;
            if next == state.leader {
                state.top = None;
                if state.hands[next] == 0 {
                    state.leader = (next + 2) % 4;
                }
                state.seat = state.leader;
                break;
            }
            // Skip only forced passes. A teammate who can legally answer
            // still gets the choice to pass, and another raise reopens it.
            if state.hands[next] != 0
                && state.top.is_none_or(|top| {
                    self.menus[next]
                        .options
                        .iter()
                        .any(|a| a.used & state.hands[next] == a.used && beats(&a.play, top))
                })
            {
                state.seat = next;
                break;
            }
        }
        Ok(state)
    }

    // Seat parity defines the maximizing and minimizing teams. Successive
    // players can be allies once a seat goes out. A raise reopens all seats.
    fn solve(
        &self,
        state: Result<State<'_>, i32>,
        mut alpha: i32,
        mut beta: i32,
        budget: &mut usize,
        cache: &mut Cache,
    ) -> Option<i32> {
        *budget = budget.checked_sub(1)?;
        let state = match state {
            Err(score) => return Some(score),
            Ok(state) => state,
        };
        let key = Position {
            remaining: state.hands.into_iter().fold(0, |a, b| a | b),
            first: state.first.unwrap_or(4) as u8,
            leader: state.leader as u8,
            seat: state.seat as u8,
            top: state.top.map_or([0; 3], |p| {
                let kind = match p.kind.as_str() {
                    "bomb" => 7,
                    "flush" => 8,
                    "kings" => 9,
                    _ => super::table::kind(p).expect("legal declaration"),
                };
                [kind as u8, p.high, p.cards.len() as u8]
            }),
        };
        let (lo, hi) = if let Some(&bounds) = cache.get(&key) {
            bounds
        } else if let Some(first) = state.first {
            let max = if state.hands.iter().filter(|&&h| h == 0).count() == 2 {
                2
            } else {
                3
            };
            let a = self.value(first, max);
            let b = self.value(first, 1);
            (a.min(b), a.max(b))
        } else {
            (self.value(1 - self.us, 3), self.value(self.us, 3))
        };
        if lo == hi || lo >= beta {
            return Some(lo);
        }
        if hi <= alpha {
            return Some(hi);
        }
        let maximize = state.seat % 2 == self.us;
        let mut best = if maximize { -LIMIT - 1 } else { LIMIT + 1 };
        alpha = alpha.max(lo);
        beta = beta.min(hi);
        let initial = (alpha, beta);
        let legal = self.menus[state.seat]
            .options
            .iter()
            .filter(|a| {
                a.used & state.hands[state.seat] == a.used
                    && state.top.is_none_or(|p| beats(&a.play, p))
            })
            .map(|a| Some((&a.play, a.used)));
        for action in legal.chain(state.top.map(|_| None)) {
            let score = self.solve(self.after(state, action), alpha, beta, budget, cache)?;
            if maximize {
                best = best.max(score);
                alpha = alpha.max(best);
            } else {
                best = best.min(score);
                beta = beta.min(best);
            }
            if alpha >= beta {
                break;
            }
        }
        debug_assert!(best.abs() <= LIMIT);
        // Repeated positions can reuse a cut-off as a bound, never as
        // an exact result unless the two proven endpoints coincide.
        let bounds = if best <= initial.0 {
            (lo, best)
        } else if best >= initial.1 {
            (best, hi)
        } else {
            (best, best)
        };
        debug_assert!(bounds.0 <= bounds.1);
        cache.insert(key, bounds);
        Some(best)
    }
}

// With only two players remaining the unseen cards belong to the other
// player. Each legal non-pass action has the same continuation whether it
// opens or raises a trick. Remember which actions win for this hand pair.
struct RaceMoves {
    unknown: u64,
    winning: u64,
}
struct Race<'a> {
    search: &'a Search,
    seats: [usize; 2],
    replies: [Vec<u64>; 2],
    cache: HashMap<u128, RaceMoves>,
}

fn replies(actions: &[Action], top: &Play) -> u64 {
    actions.iter().enumerate().fold(0, |bits, (i, a)| {
        bits | (u64::from(beats(&a.play, top)) << i)
    })
}

impl Race<'_> {
    fn wins(
        &mut self,
        hands: Hands,
        turn: usize,
        allowed: u64,
        can_pass: bool,
        budget: &mut usize,
    ) -> Option<bool> {
        *budget = budget.checked_sub(1)?;
        if allowed == 0 && can_pass {
            return self
                .wins(hands, 1 - turn, u64::MAX, false, budget)
                .map(|win| !win);
        }
        let seat = self.seats[turn];
        let other = self.seats[1 - turn];
        // No transfer during play. The union fixes each hand, and the
        // first bit above the 108-card deck identifies the acting seat.
        let key = hands[seat] | hands[other] | ((turn as u128) << 108);
        let options = &self.search.menus[seat].options;
        let outcomes = self.cache.entry(key).or_insert_with(|| {
            let unknown = options.iter().enumerate().fold(0, |bits, (i, a)| {
                bits | (u64::from(a.used & hands[seat] == a.used) << i)
            });
            RaceMoves {
                unknown,
                winning: 0,
            }
        });
        if outcomes.winning & allowed != 0 {
            return Some(true);
        }
        let mut pending = outcomes.unknown & allowed;
        while pending != 0 {
            let index = pending.trailing_zeros() as usize;
            pending &= pending - 1;
            let mut next = hands;
            self.search
                .remove(&mut next[seat], seat, options[index].used);
            let win = next[seat] == 0
                || !self.wins(next, 1 - turn, self.replies[turn][index], true, budget)?;
            let outcomes = self.cache.get_mut(&key).unwrap();
            outcomes.unknown &= !(1 << index);
            if win {
                outcomes.winning |= 1 << index;
                return Some(true);
            }
        }
        if can_pass {
            Some(!self.wins(hands, 1 - turn, u64::MAX, false, budget)?)
        } else {
            Some(false)
        }
    }
}

impl Search {
    fn remove(&self, left: &mut u128, seat: usize, used: u128) {
        *left &= !used;
        for &group in &self.menus[seat].interchangeable {
            if used & group != 0 {
                *left = canonical(*left, group);
            }
        }
    }
    fn race(
        &self,
        state: State<'_>,
        choices: &[&Choice],
        totals: &mut [i32],
        budget: &mut usize,
    ) -> Option<()> {
        let us = state.seat;
        let them = (0..4).find(|&s| s != us && state.hands[s] != 0)?;
        let seats = [us, them];
        let mut race = Race {
            search: self,
            seats,
            cache: HashMap::new(),
            replies: std::array::from_fn(|i| {
                self.menus[seats[i]]
                    .options
                    .iter()
                    .map(|a| replies(&self.menus[seats[1 - i]].options, &a.play))
                    .collect()
            }),
        };
        let first = state.first?;
        for (c, total) in choices.iter().zip(totals) {
            let mut hands = state.hands;
            let win = if let Some(p) = &c.play {
                self.remove(&mut hands[us], us, mask(&p.cards));
                hands[us] == 0
                    || !race.wins(
                        hands,
                        1,
                        replies(&self.menus[them].options, p),
                        true,
                        budget,
                    )?
            } else {
                !race.wins(hands, 1, u64::MAX, false, budget)?
            };
            let gain = if win == (self.us == first % 2) { 2 } else { 1 };
            *total = self.value(first, gain);
        }
        Some(())
    }
}

fn first_out(v: &View<'_>) -> Option<usize> {
    let mut first = None;
    for seat in (0..4).filter(|&s| v.counts[s] == 0) {
        if let Some(other) = first {
            // The more recent of two completed hands was second.
            let last = v
                .history
                .iter()
                .rev()
                .find(|e| e.action == "play" && (e.seat == seat || e.seat == other))?;
            return Some(if seat == last.seat { other } else { seat });
        }
        first = Some(seat);
    }
    first
}

// Three ranks awarded at K still only advance a team by one level.
// Keep the nominal result as a tie-break (double tribute is valuable),
// but do not trade an extra chance of losing for levels above A.
fn progress(v: &View<'_>, score: i32) -> i32 {
    let team = (v.seat % 2) ^ usize::from(score < 0);
    let cap = i32::from(14u8.saturating_sub(v.levels[team])).max(1);
    let value = match score.abs() {
        gain @ 1..=3 => gain.min(cap),
        loss if loss == SETBACK - 1 => SETBACK,
        gain if gain > SETBACK => SETBACK + (gain - SETBACK).min(cap),
        other => other,
    };
    value * score.signum()
}

#[derive(Clone, Copy, Eq, Ord, PartialEq, PartialOrd)]
struct ResultOrder {
    progress: i32,
    floor: i32,
    nominal: i32,
}

// A hand shorter than a straight flush cannot care about suit. Keep the
// distinction between the level heart and a natural level card. The key
// is per seat, with a fixed card count, within one decision only.
fn deal_key(hands: Hands, level: u8) -> Hands {
    hands.map(|hand| {
        if hand.count_ones() >= 5 {
            return hand;
        }
        cards(hand).fold(0, |key, id| {
            let face = if crate::cards::wild(id, level) {
                17
            } else {
                crate::cards::rank(id)
            };
            key + (1u128 << (face * 3))
        })
    })
}

fn compare(
    v: &View<'_>,
    pool: &Pool,
    choices: &[Choice],
    first: Option<usize>,
    two_left: bool,
    budget: &mut usize,
) -> Option<Vec<ResultOrder>> {
    let mut menus = Menus::new();
    let mine = mask(v.hand);
    let menu = Menu::new(mine, v.level);
    // The UI may have selected another physical copy of a card. Equivalent
    // declarations share a search, but not the cards returned to the UI.
    let mut roots = Vec::new();
    // In a two-seat race there is only one allocation. Evaluate every
    // declaration that fits the reply mask, plus the optional pass. Two
    // wilds can produce dozens of declarations even in an eight-card hand.
    let root_limit = if two_left {
        RACE_PLAYS + usize::from(v.top.is_some())
    } else {
        32
    };
    let mut seen = HashMap::new();
    let mut indices = Vec::with_capacity(choices.len());
    for c in choices {
        let key = c
            .play
            .as_ref()
            .map(|p| (p.kind.as_str(), p.high, menu.normalize(mask(&p.cards))));
        let i = *seen.entry(key).or_insert_with(|| {
            roots.push(c);
            roots.len() - 1
        });
        if roots.len() > root_limit {
            return None;
        }
        indices.push(i);
    }
    menus.insert(mine, Rc::new(menu));
    let deals = assignments(v, pool);
    let mut totals = vec![
        ResultOrder {
            progress: 0,
            floor: LIMIT,
            nominal: 0
        };
        roots.len()
    ];
    let mut complete = None;
    let mut scores = HashMap::new();
    for (i, &hands) in deals.iter().enumerate() {
        let key = deal_key(hands, v.level);
        // Reuse the continuation for equivalent allocations, but count
        // each physical allocation exactly once in the totals.
        if let std::collections::hash_map::Entry::Vacant(entry) = scores.entry(key) {
            let search = Search::cached(hands, v, &mut menus);
            let state = State {
                hands,
                first,
                leader: v.leader,
                top: v.top,
                seat: v.seat,
            };
            let mut values = vec![0; roots.len()];
            if search
                .outcomes(state, &roots, &mut values, two_left, budget)
                .is_none()
            {
                break;
            }
            entry.insert((search.weight(pool, hands), values));
        }
        let (weight, values) = &scores[&key];
        for (total, &score) in totals.iter_mut().zip(values) {
            let actual = progress(v, score);
            total.progress += weight * actual;
            total.floor = total.floor.min(actual);
            total.nominal += weight * score;
        }
        // Never keep an easier subset chosen by the search cost of an
        // action. Only finish at a preselected shuffled batch boundary.
        if matches!(i + 1, FIRST_BATCH | SECOND_BATCH | MAX_DEALS) || i + 1 == deals.len() {
            complete = Some(totals.clone());
        }
    }
    let totals = complete?;
    Some(indices.into_iter().map(|i| totals[i]).collect())
}

impl Search {
    fn outcomes(
        &self,
        state: State<'_>,
        choices: &[&Choice],
        values: &mut [i32],
        two_left: bool,
        budget: &mut usize,
    ) -> Option<()> {
        // If a player just went out, passing can still give the wind
        // to their partner. Leave that transition to the full rules tree.
        if two_left
            && (state.top.is_none() || state.hands[state.leader] != 0)
            && self.menus.iter().all(|m| m.options.len() <= RACE_PLAYS)
        {
            return self.race(state, choices, values, budget);
        }
        let mut cache = Cache::new();
        for (c, value) in choices.iter().zip(values) {
            let action = c.play.as_ref().map(|p| (p, mask(&p.cards)));
            *value = self.solve(self.after(state, action), -LIMIT, LIMIT, budget, &mut cache)?;
        }
        Some(())
    }
}

pub(super) fn rank(v: &View<'_>, pool: &Pool, choices: &mut [Choice]) -> Option<()> {
    let n = v.counts.iter().sum::<usize>();
    let two_left = v.counts.iter().filter(|&&n| n > 0).count() == 2;
    let max_cards = if two_left { 24 } else { 15 };
    if !pool.complete || n > max_cards || choices.len() < 2 {
        return None;
    }
    let first = first_out(v);
    if v.counts.contains(&0) && first.is_none() {
        return None;
    }
    let mut budget = NODE_LIMIT;
    let totals = compare(v, pool, choices, first, two_left, &mut budget)?;
    let mut order = totals.clone();
    order.sort_unstable();
    order.dedup();
    let best_prior = choices.iter().map(|c| c.score).max()?;
    let best_total = totals.iter().max().copied()?;
    for (choice, total) in choices.iter_mut().zip(totals) {
        if total == best_total && choice.score < best_prior {
            let us = v.seat % 2;
            let climbing = v.ace_tries[us] > 0;
            let defending = v.ace_tries[1 - us] > 0;
            let partner = (v.seat + 2) % 4;
            choice.reason = match first {
                Some(seat) if seat == partner && climbing => {
                    "对家已经拿了头游，你只要不垫底就能翻山。"
                }
                Some(seat) if seat == partner && two_left && v.levels[us] >= 13 => {
                    "对家拿了头游。争取拿到三游，下一副就不用进贡。"
                }
                Some(seat) if seat == partner && two_left => {
                    "对家是头游。抢到三游，我方就能多升一级。"
                }
                Some(seat) if seat == partner && v.levels[us] >= 12 => {
                    "对家拿了头游。再抢下二游，争取让对方双贡。"
                }
                Some(seat) if seat == partner => "对家是头游。你再拿二游，我方就能升三级。",
                Some(_) if defending => "对方已拿头游。我方得拿二游和三游，才能挡住对方翻山。",
                Some(_) if two_left && v.levels[1 - us] >= 13 => {
                    "对家拿了二游。你再拿三游，下一副就不用进贡。"
                }
                Some(_) if two_left => "对家是二游。你抢到三游，对方就只能升一级。",
                Some(_) if v.levels[1 - us] >= 12 => "对方拿了头游，得抢二游，避免下副双贡。",
                Some(_) => "对方拿了头游，得抢二游，别让对方升三级。",
                None if climbing => "我方正在翻山，得拿头游，另一人也不能垫底。",
                None if defending => "对方正在翻山。我方拿到头游就能拦住对方。",
                None if v.top.is_some()
                    && v.leader != partner
                    && v.counts[v.leader] == 3
                    && choice.play.as_ref().is_some_and(super::power) =>
                {
                    "对手只剩三张。先炸，别让对手接着出。"
                }
                None if v.top.is_none()
                    && v.hand.iter().any(|id| crate::cards::rank(*id) == 16)
                    && choice
                        .play
                        .as_ref()
                        .is_some_and(|p| p.kind == "single" && p.high < 17) =>
                {
                    "先出小一点的单张，把大王留着接回来。"
                }
                None if choice.play.is_none() && v.leader == partner => {
                    "这轮让对家先走，别急着抢出牌权。"
                }
                None if choice.play.is_none() => "这轮先过，留着能接的牌，等机会争头游。",
                None if v.leader == partner && v.top.is_some() => "接过对家这手牌，争取先走。",
                None if v.top.is_some() => "先压住对手，争取拿到头游。",
                None => "先出这一手，我方更有机会拿头游。",
            }
            .into();
        }
        choice.endgame = true;
        choice.score += order.binary_search(&total).unwrap() as i32 * 4096;
    }
    Some(())
}

#[cfg(test)]
mod decisions;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::resolve;
    use crate::game::{Event, Game};

    // Independent oracle: let the rules engine regenerate legal moves
    // after each play. No card normalization, sampling or node limit.
    pub(super) fn oracle(g: &Game, team: usize) -> i32 {
        let (lo, hi) = match g.finish.first() {
            Some(first) if g.level != 14 && first % 2 == team => (1, 3),
            Some(_) if g.level != 14 => (-3, -1),
            _ => (-LIMIT, LIMIT),
        };
        oracle_range(g, team, lo, hi)
    }

    fn oracle_range(g: &Game, team: usize, mut lo: i32, mut hi: i32) -> i32 {
        if let Some(winner) = g.winner {
            let mate = (g.finish[0] + 2) % 4;
            let rank = g.finish.iter().position(|&s| s == mate).unwrap();
            let points = if g.phase == "match_end" {
                MATCH_WIN
            } else {
                4 - rank as i32
            };
            let setback = |s: usize| {
                if g.mountain[s] == 3 && g.levels[s] == 2 {
                    SETBACK
                } else {
                    0
                }
            };
            return (if winner == team { points } else { -points }) + setback(1 - team)
                - setback(team);
        }
        let maximize = g.turn % 2 == team;
        let mut best = if maximize { -LIMIT } else { LIMIT };
        let mut plays = moves(&g.hands[g.turn], g.level);
        plays.sort_by_key(|p| std::cmp::Reverse(p.cards.len()));
        let legal = plays
            .iter()
            .filter(|p| g.top.as_ref().is_none_or(|top| beats(p, top)))
            .map(Some)
            .chain(g.top.as_ref().map(|_| None));
        for play in legal {
            let mut next = g.clone();
            if let Some(p) = play {
                next.apply(g.turn, "play", &p.cards, &p.kind, p.high)
                    .unwrap();
            } else {
                next.apply(g.turn, "pass", &[], "", 0).unwrap();
            }
            let value = oracle_range(&next, team, lo, hi);
            if maximize {
                best = best.max(value);
                lo = lo.max(best);
            } else {
                best = best.min(value);
                hi = hi.min(best);
            }
            if lo >= hi {
                break;
            }
        }
        best
    }

    #[test]
    fn exact_deal_search_matches_real_play_for_all_openers() {
        for hands in [
            [vec![4, 58], vec![20], vec![12, 53], vec![40]],
            [vec![2, 20], vec![52, 53], vec![24], vec![28]],
            [vec![4, 5, 6, 7], vec![24], vec![32], vec![36]],
            [vec![2, 56], vec![12], vec![16], vec![53, 107]],
        ] {
            for seat in 0..4 {
                for (level, levels, owner) in [
                    (2, [2, 2], None),
                    (14, [14, 10], None),
                    (14, [10, 14], None),
                    (14, [14, 14], None),
                    (14, [14, 14], Some(0)),
                    (14, [14, 14], Some(1)),
                ] {
                    let mut g = Game::new((0..108).collect(), level, seat);
                    g.levels = levels;
                    if let Some(owner) = owner {
                        g.level_team = Some(owner);
                        g.mountain[owner] = 3;
                    }
                    g.hands.clone_from(&hands);
                    let cards = g.hands.each_ref().map(|h| mask(h));
                    let v = View {
                        seat,
                        level,
                        levels,
                        ace_tries: g.active_attempts(),
                        top: None,
                        leader: seat,
                        played: &[],
                        history: &[],
                        counts: hands.each_ref().map(|h| h.len()),
                        hand: &hands[seat],
                    };
                    let search = Search::new(cards, &v);
                    let state = State {
                        seat,
                        leader: seat,
                        hands: cards,
                        first: None,
                        top: None,
                    };
                    let mut budget = NODE_LIMIT;
                    assert_eq!(
                        search.solve(Ok(state), -LIMIT, LIMIT, &mut budget, &mut Cache::new()),
                        Some(oracle(&g, seat % 2)),
                        "{hands:?} seat {seat} levels {levels:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn third_place_matches_the_rules_for_leads_replies_and_unclaimed_winds() {
        let mut cases = 0;
        for hands in [
            [vec![5, 59, 44], vec![8, 14, 24], vec![], vec![]],
            [vec![50, 6, 7], vec![9, 10, 49], vec![], vec![]],
            [vec![4, 8, 12, 16, 20], vec![5, 53], vec![], vec![]],
        ] {
            for first in [2, 3] {
                for seat in 0..2 {
                    for owner in [None, Some(0), Some(1)] {
                        // A living opponent's lead can be passed directly
                        // back to them. A finished player's lead cannot.
                        for leader in [seat, 1 - seat, 5 - first] {
                            let mut g = Game::new((0..108).collect(), 14, seat);
                            g.hands.clone_from(&hands);
                            g.finish = vec![first, 5 - first];
                            g.level_team = owner;
                            if let Some(team) = owner {
                                g.mountain[team] = 3;
                            }
                            g.leader = leader;
                            if leader != seat {
                                g.top = Some(resolve(&[0], g.level).remove(0));
                            }
                            let played: Vec<_> = (0..108)
                                .filter(|id| !hands.iter().any(|h| h.contains(id)))
                                .collect();
                            let history = [first, 5 - first].map(|s| Event {
                                seat: s,
                                action: "play".into(),
                                play: Some(
                                    resolve(&[if s == first { 25 } else { 0 }], g.level).remove(0),
                                ),
                                to: None,
                                report: None,
                                jokers: None,
                                timeout: false,
                                autoplay: false,
                            });
                            let v = View {
                                hand: &hands[seat],
                                counts: hands.each_ref().map(|h| h.len()),
                                seat,
                                level: g.level,
                                levels: g.levels,
                                ace_tries: g.active_attempts(),
                                played: &played,
                                history: &history,
                                top: g.top.as_ref(),
                                leader,
                            };
                            let choices = super::super::evaluate(&v, None);
                            assert!(choices.len() > 1 && choices.iter().all(|c| c.endgame));
                            let mut prior = LIMIT;
                            for c in choices {
                                let mut next = g.clone();
                                if let Some(p) = c.play {
                                    next.apply(seat, "play", &p.cards, &p.kind, p.high).unwrap();
                                } else {
                                    next.apply(seat, "pass", &[], "", 0).unwrap();
                                }
                                let score = oracle(&next, seat % 2);
                                assert!(
                                    score <= prior,
                                    "hands={hands:?} seat={seat} leader={leader} owner={owner:?}"
                                );
                                prior = score;
                                cases += 1;
                            }
                        }
                    }
                }
            }
        }
        assert!(cases > 300);
    }

    #[test]
    fn a_low_opening_can_throw_away_third_place() {
        // Partner first, seat 3 second. Previously the search ran out of
        // nodes and opened the losing five instead of a seven through ten.
        let hand = [13, 57, 89, 35, 82, 74, 78];
        let remaining = [96, 95, 34, 64, 60, 70, 30];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !remaining.contains(id))
            .collect();
        let history = [2, 3].map(|s| Event {
            seat: s,
            action: "play".into(),
            play: Some(resolve(&[s as u8 + 2], 2).remove(0)),
            to: None,
            report: None,
            jokers: None,
            timeout: false,
            autoplay: false,
        });
        let v = View {
            hand: &hand,
            counts: [7, 7, 0, 0],
            seat: 0,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
            played: &played,
            history: &history,
            top: None,
            leader: 0,
        };
        let choice = &super::super::suggest(&v)[0];
        assert!(choice.plan.endgame);
        assert!((7..=10).contains(&choice.play.as_ref().unwrap().high));
    }

    #[test]
    fn two_live_hands_can_resolve_beyond_the_sampled_table_limit() {
        // Partner first, opponent second. Their partner led an ace.
        // Passing concedes third place to the remaining full house.
        // The low bomb guarantees we can lead our own final combination.
        let mut g = Game::new((0..108).collect(), 2, 0);
        g.hands = [
            vec![16, 17, 18, 19, 4, 5, 8, 9, 12, 13],
            vec![20, 21, 22, 44, 45],
            vec![],
            vec![],
        ];
        g.finish = vec![2, 3];
        g.top = Some(resolve(&[48], 2).remove(0));
        g.leader = 1;
        for (seat, id) in [(2, 30), (3, 31), (1, 48)] {
            g.events.push(Event {
                seat,
                action: "play".into(),
                play: Some(resolve(&[id], 2).remove(0)),
                timeout: false,
                autoplay: false,
                report: None,
                jokers: None,
                to: None,
            });
        }
        let played: Vec<_> = (0..108)
            .filter(|c| !g.hands.iter().any(|h| h.contains(c)))
            .collect();
        let v = View {
            seat: 0,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
            hand: &g.hands[0],
            counts: [10, 5, 0, 0],
            played: &played,
            history: &g.events,
            leader: 1,
            top: g.top.as_ref(),
        };
        let deals = assignments(&v, &Pool::new(&v));
        assert_eq!(deals, [g.hands.each_ref().map(|h| mask(h))]);
        let picks = super::super::suggest(&v);
        assert!(picks.iter().all(|a| a.plan.endgame));
        let p = picks[0].play.as_ref().unwrap();
        assert_eq!(p.kind, "bomb");
        g.apply(0, "play", &p.cards, &p.kind, p.high).unwrap();
        g.apply(1, "pass", &[], "", 0).unwrap();
        g.apply(0, "play", &[4, 5, 8, 9, 12, 13], "tube", 5)
            .unwrap();
        assert_eq!(g.finish[2], 0);
    }

    #[test]
    fn solve_a_twenty_two_card_race_with_a_six_card_bomb() {
        let hand = [16, 17, 18, 19, 70, 71, 4, 5, 8, 9, 12, 13];
        let unseen = [20, 21, 22, 44, 45, 32, 33, 34, 40, 41];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !unseen.contains(id))
            .collect();
        let history = [2, 3, 1].map(|seat| Event {
            seat,
            action: "play".into(),
            play: Some(resolve(&[if seat == 1 { 48 } else { seat as u8 + 28 }], 2).remove(0)),
            to: None,
            jokers: None,
            report: None,
            timeout: false,
            autoplay: false,
        });
        let v = View {
            seat: 0,
            hand: &hand,
            leader: 1,
            counts: [12, 10, 0, 0],
            top: history[2].play.as_ref(),
            history: &history,
            played: &played,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
        };
        let advice = &super::super::suggest(&v)[0];
        assert!(advice.plan.endgame);
        let play = advice.play.as_ref().unwrap();
        assert_eq!((play.kind.as_str(), play.cards.len()), ("bomb", 6));
        assert_eq!(advice.plan.turns, 1);
    }

    #[test]
    fn no_guessing_for_public_exchanges_or_short_tribute() {
        // Seat 1 gave up a jack, so the unknown big joker cannot be
        // there. Seat 2 must still have that jack. A returned card
        // and an unplayed wild are not restricted by the tribute cap.
        let hand = [4, 5];
        let unknown = [36, 53, 2, 16];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !unknown.contains(id))
            .collect();
        let gift = |seat, to, action: &str, id| Event {
            seat,
            to: Some(to),
            action: action.into(),
            play: Some(resolve(&[id], 2).remove(0)),
            report: None,
            jokers: None,
            timeout: false,
            autoplay: false,
        };
        let history = [gift(1, 2, "tribute", 36), gift(2, 1, "return", 16)];
        let v = View {
            hand: &hand,
            played: &played,
            counts: [2, 2, 1, 1],
            top: None,
            seat: 0,
            leader: 0,
            history: &history,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
        };
        let pool = Pool::new(&v);
        // The joker only fits seat 3. That leaves one spot for the
        // wild in seat 1, even before the search starts.
        assert_eq!(pool.held[3], mask(&[53]));
        assert_eq!(pool.possible[1], mask(&[16, 2]));
        let deals = assignments(&v, &pool);
        assert_eq!(
            deals,
            [[mask(&hand), mask(&[16, 2]), mask(&[36]), mask(&[53])]]
        );
    }

    #[test]
    fn defending_and_attacking_ace_match_the_rules_across_all_thirty_deals() {
        // Independent of assignment sampling, transpositions and equivalent
        // card reduction. Every allocation plays through Game::apply.
        let unseen = [32, 87, 46, 34, 95];
        let mut totals = [[0; 2]; 2];
        let mut count = 0;
        for a in 0u8..32 {
            if a.count_ones() != 2 {
                continue;
            }
            for b in 0u8..32 {
                if b.count_ones() != 2 || a & b != 0 {
                    continue;
                }
                count += 1;
                let take = |bits: u8| {
                    unseen
                        .iter()
                        .enumerate()
                        .filter_map(|(i, &id)| (bits & (1 << i) != 0).then_some(id))
                        .collect()
                };
                let mut g = Game::new((0..108).collect(), 14, 0);
                g.hands = [vec![76, 41, 104], take(a), take(b), take(!(a | b))];
                for (team, row) in totals.iter_mut().enumerate() {
                    g.level_team = Some(team);
                    g.levels = [10; 2];
                    g.levels[team] = 14;
                    for (i, ids) in [[41].as_slice(), &[41, 104]].iter().enumerate() {
                        let mut next = g.clone();
                        next.apply(0, "play", ids, "", 0).unwrap();
                        row[i] += oracle(&next, 0);
                    }
                }
            }
        }
        assert_eq!(count, 30);
        assert_eq!(totals, [[141, 114], [27, 54]]);
    }

    #[test]
    fn bomb_the_joker_when_passing_lets_three_tens_walk() {
        // The player on the right has just played a big joker and
        // reported three. Their cards are unknown, as are the other
        // two hands. Test all 6!/(1!2!3!) = 60 allocations, not one deal.
        let hand = [12, 13, 14, 15, 21, 39];
        let unknown = [32, 33, 34, 71, 23, 27];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !unknown.contains(id))
            .collect();
        let top = resolve(&[107], 2).remove(0);
        let v = View {
            seat: 0,
            hand: &hand,
            leader: 3,
            counts: [6, 1, 2, 3],
            top: Some(&top),
            history: &[],
            played: &played,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
        };
        let pool = Pool::new(&v);
        let choices = super::super::evaluate(&v, None);
        assert_eq!(choices.len(), 2);
        assert!(choices[0].endgame);
        assert_eq!(choices[0].play.as_ref().unwrap().kind, "bomb");
        assert!(choices[1].play.is_none());
        let mut budget = NODE_LIMIT;
        let scores = compare(&v, &pool, &choices, None, false, &mut budget).unwrap();
        assert_eq!(assignments(&v, &pool).len(), 60);
        // Every allocation has the same weight of 8. Bombing guarantees
        // first place, passing loses two grades in the worst allocation.
        assert_eq!((scores[0].nominal, scores[0].floor), (130 * 8, 1));
        assert_eq!((scores[1].nominal, scores[1].floor), (107 * 8, -2));
        assert!(budget > 0);
    }

    #[test]
    fn cover_a_partner_only_when_the_next_opponent_can_go_out() {
        // Partner led, the player on the right passed. All three seats
        // have one card left, and every unseen single is above a six.
        // A safe joker gives our partner the last lead. Over a five,
        // however, even our six would let the next opponent go out.
        let hand = [8, 9, 10, 11, 16];
        let unseen = [24, 28, 32];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !unseen.contains(id))
            .collect();
        let joker = resolve(&[53], 2).remove(0);
        let five = resolve(&[12], 2).remove(0);
        let mut v = View {
            seat: 0,
            hand: &hand,
            leader: 2,
            counts: [5, 1, 1, 1],
            top: Some(&joker),
            history: &[],
            played: &played,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
        };
        let let_through = super::super::evaluate(&v, None);
        assert!(let_through[0].endgame);
        assert!(let_through[0].play.is_none());
        v.top = Some(&five);
        let block = super::super::evaluate(&v, None);
        assert!(block[0].endgame);
        assert_eq!(block[0].play.as_ref().unwrap().kind, "bomb");
        let mut budget = NODE_LIMIT;
        let totals = compare(&v, &Pool::new(&v), &block, None, false, &mut budget).unwrap();
        assert!(totals[0].floor > 0);
        assert!(totals[1..].iter().all(|score| score.floor < 0));
    }

    #[test]
    fn a_big_joker_is_more_valuable_as_a_reply_than_as_an_opener() {
        let hand = [9, 43, 28, 25, 15, 53];
        let unknown = [100, 23, 68, 44, 93, 78];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !unknown.contains(id))
            .collect();
        let v = View {
            seat: 0,
            hand: &hand,
            leader: 0,
            counts: [6, 3, 2, 1],
            top: None,
            history: &[],
            played: &played,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
        };
        let choices = super::super::evaluate(&v, None);
        assert!(choices[0].endgame);
        assert_ne!(choices[0].play.as_ref().unwrap().cards, [53]);
        // Compare the decision under the production limit to the full
        // set of outcomes with an expanded budget in this test only.
        let mut budget = 500_000;
        let scores = compare(&v, &Pool::new(&v), &choices, None, false, &mut budget).unwrap();
        let joker = choices
            .iter()
            .position(|c| c.play.as_ref().unwrap().high == 17)
            .unwrap();
        assert_eq!(scores[joker].nominal, -27 * 8);
        assert!(scores[0].nominal > 0);
        assert!(scores[0].nominal > scores[joker].nominal);
    }

    #[test]
    fn advancement_stops_at_ace_and_a_third_failure_resets_the_grade() {
        let v = View {
            seat: 0,
            hand: &[4],
            leader: 0,
            counts: [1; 4],
            top: None,
            history: &[],
            played: &[],
            level: 13,
            levels: [13, 12],
            ace_tries: [0; 2],
        };
        assert_eq!((progress(&v, 3), progress(&v, -3)), (1, -2));
        assert_eq!((progress(&v, 1), progress(&v, -1)), (1, -1));
        assert_eq!(progress(&v, MATCH_WIN), MATCH_WIN);
        assert_eq!(progress(&v, 1 - SETBACK), -SETBACK);
        assert_eq!(progress(&v, 3 + SETBACK), 1 + SETBACK);
    }

    #[test]
    fn many_physical_choices_can_share_a_small_number_of_continuations() {
        let hand = [4, 5, 6, 7, 8, 9, 10, 11];
        let unknown = [12, 24, 39, 40];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !unknown.contains(id))
            .collect();
        let v = View {
            seat: 0,
            hand: &hand,
            leader: 0,
            top: None,
            counts: [8, 1, 2, 1],
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
            played: &played,
            history: &[],
        };
        let choices = super::super::evaluate(&v, None);
        assert!(choices.len() > 32 && choices.iter().all(|c| c.endgame));
        let mut budget = NODE_LIMIT;
        let scores = compare(&v, &Pool::new(&v), &choices, None, false, &mut budget).unwrap();
        let singles: Vec<_> = choices
            .iter()
            .zip(&scores)
            .filter_map(|(c, score)| {
                let p = c.play.as_ref()?;
                (p.kind == "single" && p.high == 3).then_some((p.cards[0], score))
            })
            .collect();
        assert_eq!(singles.len(), 4);
        assert!(singles.iter().all(|s| s.1 == singles[0].1));
        let mut ids = singles.iter().map(|s| s.0).collect::<Vec<_>>();
        ids.sort_unstable();
        assert_eq!(ids, [4, 5, 6, 7]);

        // Compression must not merge an ordinary level card with a wild
        // heart, or hide the possibility of a five-card straight flush.
        let key = |ids: &[u8]| deal_key([mask(ids), 0, 0, 0], 2);
        assert_eq!(key(&[4, 5]), key(&[6, 7]));
        assert_ne!(key(&[0, 1]), key(&[0, 2]));
        assert_ne!(key(&[4, 8, 12, 16, 20]), key(&[5, 8, 12, 16, 20]));
    }

    #[test]
    fn a_restricted_pool_still_yields_distinct_complete_deals() {
        // Five possible cards for the first seat, nine for the second.
        // There are just 5 * 5 valid splits out of 34,650. Shuffling
        // unrestricted hands and rejecting them rarely finds even one.
        let v = View {
            seat: 0,
            hand: &[0],
            counts: [1, 4, 4, 4],
            leader: 0,
            top: None,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
            played: &[],
            history: &[],
        };
        let range = |n: u8| ((1u128 << n) - 1) << 4;
        let mut pool = Pool {
            free: range(12),
            held: [1, 0, 0, 0],
            possible: [1, range(5), range(9), range(12)],
            complete: true,
            declined: Default::default(),
        };
        let deals = assignments(&v, &pool);
        assert_eq!(deals.len(), 5 * 5);
        assert_eq!(deals, assignments(&v, &pool));
        for (i, h) in deals.iter().enumerate() {
            assert!(!deals[..i].contains(h));
            assert_eq!(h.map(|m| m.count_ones() as usize), v.counts);
            assert!((0..4).all(|s| h[s] & !pool.possible[s] == 0));
            assert_eq!(h[1] | h[2] | h[3], pool.free);
        }
        // With a narrower cap there are exactly five ways to split.
        pool.possible[2] = range(8);
        let all = assignments(&v, &pool);
        assert_eq!(all.len(), 5);
        for rank in 4..9 {
            assert!(all.iter().any(|h| h[1] == range(5) ^ (1 << rank)));
        }
    }

    #[test]
    fn all_allocations_when_small_and_repeatable_sample_when_large() {
        let hand = [4, 5];
        for (counts, expected) in [
            ([2, 1, 1, 1], 6),
            ([2, 1, 6, 1], 56),
            ([2, 3, 3, 2], MAX_DEALS),
        ] {
            let played: Vec<_> = (0..108u8)
                .filter(|id| !hand.contains(id))
                .take(108 - counts.iter().sum::<usize>())
                .collect();
            let v = View {
                hand: &hand,
                played: &played,
                counts,
                top: None,
                seat: 0,
                leader: 0,
                history: &[],
                level: 2,
                levels: [2; 2],
                ace_tries: [0; 2],
            };
            let pool = Pool::new(&v);
            let deals = assignments(&v, &pool);
            assert_eq!(deals.len(), expected);
            assert_eq!(deals, assignments(&v, &pool));
            for hands in deals {
                assert_eq!(hands.map(|h| h.count_ones() as usize), counts);
                assert_eq!(
                    hands.iter().fold(mask(&played), |m, h| m | h),
                    (1 << 108) - 1
                );
            }
        }
    }
}
