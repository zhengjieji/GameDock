//! Small public-information endgames. Every candidate is evaluated against
//! the same deals. A deal gets perfect-information play *after* the root
//! decision, so the aggregate orders moves, not calibrated win probabilities.
use super::{
    table::{cards, mask, Pool},
    Choice, Play, View,
};
use crate::cards::{beats, moves};
use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};
use std::collections::HashMap;

const MAX_DEALS: usize = 20;
const NODE_LIMIT: usize = 45_000;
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
type Cache = HashMap<Position, i32>;

fn assignments(v: &View<'_>, pool: &Pool) -> Vec<Hands> {
    // Enumerate small spaces exactly. In larger ones, draw without
    // replacement from a stable seed determined only by public evidence.
    let mut seats = vec![];
    for step in 1..=3 {
        let s = (v.seat + step) % 4;
        seats.extend(std::iter::repeat_n(
            s,
            v.counts[s] - pool.held[s].count_ones() as usize,
        ));
    }
    let mut ids: Vec<_> = cards(pool.free).collect();
    if seats.len() != ids.len() {
        return vec![];
    }
    // With only one other live hand the complement is known. No need
    // to enumerate subsets in order to discover this single allocation.
    if let Some(&s) = seats.first() {
        if seats.last() == Some(&s) {
            if pool.free & !pool.possible[s] != 0 {
                return vec![];
            }
            let mut h = pool.held;
            h[s] |= pool.free;
            return vec![h];
        }
    }
    let mut deals = vec![];
    fn visit(
        slots: &[usize],
        lo: u8,
        remaining: u128,
        hands: Hands,
        pool: &Pool,
        deals: &mut Vec<Hands>,
    ) {
        let Some((&s, rest)) = slots.split_first() else {
            deals.push(hands);
            return;
        };
        for id in cards(remaining & pool.possible[s] & (!0u128 << lo)) {
            let mut next = hands;
            next[s] |= 1u128 << id;
            let floor = if rest.first() == Some(&s) { id + 1 } else { 0 };
            visit(rest, floor, remaining ^ (1u128 << id), next, pool, deals);
            if deals.len() > MAX_DEALS {
                break;
            }
        }
    }
    visit(&seats, 0, pool.free, pool.held, pool, &mut deals);
    if deals.len() > MAX_DEALS {
        deals.clear();
        let mut rng = StdRng::seed_from_u64(pool.free as u64 ^ (pool.free >> 64) as u64);
        for _ in 0..(MAX_DEALS * 8) {
            ids.shuffle(&mut rng);
            let mut h = pool.held;
            for (&id, &s) in ids.iter().zip(&seats) {
                h[s] |= 1u128 << id;
            }
            if (0..4).all(|s| h[s] & !pool.possible[s] == 0) && !deals.contains(&h) {
                deals.push(h);
                if deals.len() == MAX_DEALS {
                    break;
                }
            }
        }
    }
    deals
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

struct Search {
    options: [Vec<Action>; 4],
    interchangeable: [Vec<u128>; 4],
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

impl Search {
    fn new(hands: Hands, v: &View<'_>) -> Self {
        let mut interchangeable = [const { Vec::new() }; 4];
        let options = std::array::from_fn(|seat| {
            let h = hands[seat];
            let plays = moves(&cards(h).collect::<Vec<_>>(), v.level);
            // No subset can acquire a straight flush that was impossible
            // in the original hand. In that case suits are irrelevant, but
            // wild hearts are still distinct from natural level cards.
            let same = &mut interchangeable[seat];
            if plays.iter().any(|p| p.kind == "flush") {
                for id in cards(h & (h >> 54)) {
                    same.push((1u128 << id) | (1u128 << (id + 54)));
                }
            } else {
                let mut ranks = [0u128; 18];
                for id in cards(h) {
                    let r = if crate::cards::wild(id, v.level) {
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
            options
        });
        Self {
            options,
            interchangeable,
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
                if self.options[s]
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
            if state.hands[next] != 0 {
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
        if let Some(&score) = cache.get(&key) {
            return Some(score);
        }
        let (lo, hi) = if let Some(first) = state.first {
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
        if lo >= beta {
            return Some(lo);
        }
        if hi <= alpha {
            return Some(hi);
        }
        let maximize = state.seat % 2 == self.us;
        let mut best = if maximize { -LIMIT - 1 } else { LIMIT + 1 };
        let initial = (alpha, beta);
        alpha = alpha.max(lo);
        beta = beta.min(hi);
        let legal = self.options[state.seat]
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
        // A cut-off is exact when it also hits the proven outcome bound.
        // In a race for third place these are the only two possible scores.
        if (initial.0 < best || best == lo) && (best < initial.1 || best == hi) {
            cache.insert(key, best);
        }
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
        let options = &self.search.options[seat];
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
        for &group in &self.interchangeable[seat] {
            if used & group != 0 {
                *left = canonical(*left, group);
            }
        }
    }
    fn race(
        &self,
        state: State<'_>,
        choices: &[Choice],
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
                self.options[seats[i]]
                    .iter()
                    .map(|a| replies(&self.options[seats[1 - i]], &a.play))
                    .collect()
            }),
        };
        let first = state.first?;
        for (c, total) in choices.iter().zip(totals) {
            let mut hands = state.hands;
            let win = if let Some(p) = &c.play {
                self.remove(&mut hands[us], us, mask(&p.cards));
                hands[us] == 0
                    || !race.wins(hands, 1, replies(&self.options[them], p), true, budget)?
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

pub(super) fn rank(v: &View<'_>, pool: &Pool, choices: &mut [Choice]) -> Option<()> {
    let n = v.counts.iter().sum::<usize>();
    let two_left = v.counts.iter().filter(|&&n| n > 0).count() == 2;
    let max_cards = if two_left { 18 } else { 12 };
    if !pool.complete || n > max_cards || choices.len() < 2 || choices.len() > 32 {
        return None;
    }
    let first = first_out(v);
    if v.counts.contains(&0) && first.is_none() {
        return None;
    }
    let deals = assignments(v, pool);
    if deals.is_empty() {
        return None;
    }
    let mut budget = NODE_LIMIT;
    let mut totals = vec![0; choices.len()];
    for hands in deals {
        let mut cache = Cache::new();
        let search = Search::new(hands, v);
        let weight = search.weight(pool, hands);
        let state = State {
            hands,
            first,
            leader: v.leader,
            top: v.top,
            seat: v.seat,
        };
        // If a player just went out, passing can still give the wind
        // to their partner. Leave that transition to the full rules tree.
        if two_left
            && (state.top.is_none() || hands[state.leader] != 0)
            && search.options.iter().all(|options| options.len() <= 64)
        {
            search.race(state, choices, &mut totals, &mut budget)?;
            continue;
        }
        for (c, total) in choices.iter().zip(&mut totals) {
            let action = c.play.as_ref().map(|p| (p, mask(&p.cards)));
            *total += weight
                * search.solve(
                    search.after(state, action),
                    -LIMIT,
                    LIMIT,
                    &mut budget,
                    &mut cache,
                )?;
        }
    }
    // Apply only after completing every deal, never a biased partial result.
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
                Some(seat) if seat == partner && two_left => {
                    "对家是头游。抢到三游，我方就能多升一级。"
                }
                Some(seat) if seat == partner => "对家是头游。你再拿二游，我方就能升三级。",
                Some(_) if defending => "对方已拿头游。我方得拿二游和三游，才能挡住对方翻山。",
                Some(_) if two_left => "对家是二游。你抢到三游，对方就只能升一级。",
                Some(_) => "对方拿了头游，得抢二游，别让对方升三级。",
                None if climbing => "我方正在翻山，得拿头游，另一人也不能垫底。",
                None if defending => "对方正在翻山。我方拿到头游就能拦住对方。",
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
        choice.score += total * 4096;
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::resolve;
    use crate::game::{Event, Game};

    // Independent oracle: let the actual rules engine enumerate every
    // continuation, regenerating its legal moves after each play.
    fn oracle(g: &Game, team: usize) -> i32 {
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
        let plays = moves(&g.hands[g.turn], g.level);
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
            let value = oracle(&next, team);
            best = if maximize {
                best.max(value)
            } else {
                best.min(value)
            };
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
    fn all_allocations_when_small_and_repeatable_sample_when_large() {
        let hand = [4, 5];
        for (counts, expected) in [([2, 1, 1, 1], 6), ([2, 3, 3, 2], MAX_DEALS)] {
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
