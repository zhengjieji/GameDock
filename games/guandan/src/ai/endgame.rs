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
const MATCH_BONUS: i32 = 5;
const SETBACK: i32 = 12;
const LIMIT: i32 = 3 + MATCH_BONUS + SETBACK;

// Ownership is fixed within a deal. Its unplayed union and current trick
// determine the rest of the tree, including who receives a wind.
#[derive(PartialEq, Eq, Hash)]
struct Position {
    remaining: u128,
    first: Option<usize>,
    leader: usize,
    seat: usize,
    top: Option<(usize, u8, u8)>,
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

struct Search {
    options: [Vec<Action>; 4],
    duplicate: u128,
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
        let mut duplicate = 0;
        let options = hands.map(|h| {
            // moves() picks the lower id of two identical faces first.
            duplicate |= (h >> 54) & h;
            let mut options: Vec<_> = moves(&cards(h).collect::<Vec<_>>(), v.level)
                .into_iter()
                .map(|play| Action {
                    used: mask(&play.cards),
                    play,
                })
                .collect();
            options.sort_by_key(|a| std::cmp::Reverse((a.play.cards.len(), a.play.high)));
            options
        });
        Self {
            options,
            duplicate,
            us: v.seat % 2,
            ace_tries: v.ace_tries,
        }
    }

    fn value(&self, first: usize, gain: i32) -> i32 {
        // Finishing first alone cannot pass A. Second or third with
        // partner on A wins the match, irrespective of remaining levels.
        let team = first % 2;
        let bonus = if gain >= 2 && self.ace_tries[team] > 0 {
            MATCH_BONUS
        } else if self.ace_tries[team] == 3 {
            -SETBACK
        } else if self.ace_tries[1 - team] == 3 {
            SETBACK
        } else {
            0
        };
        if first % 2 == self.us {
            gain + bonus
        } else {
            -gain - bonus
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
            *left &= !used;
            // Renumber a lone surviving upper copy to preserve the
            // canonical enumeration of future plays from the same hand.
            let shift = (*left >> 54) & !*left & self.duplicate;
            *left ^= shift | (shift << 54);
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
            first: state.first,
            leader: state.leader,
            seat: state.seat,
            top: state.top.map(|p| {
                let kind = match p.kind.as_str() {
                    "bomb" => 7,
                    "flush" => 8,
                    "kings" => 9,
                    _ => super::table::kind(p).expect("legal declaration"),
                };
                (kind, p.high, p.cards.len() as u8)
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
        // Do not reuse a cut-off bound as an exact score.
        if initial.0 < best && best < initial.1 {
            cache.insert(key, best);
        }
        Some(best)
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
            choice.reason = match first {
                _ if v.ace_tries[v.seat % 2] > 0 && first.is_none_or(|s| s % 2 == v.seat % 2) => {
                    "翻山要拿头游、对家至少第三，争取两人都走。"
                }
                _ if v.ace_tries[1 - v.seat % 2] > 0
                    && first.is_none_or(|s| s % 2 != v.seat % 2) =>
                {
                    "对方正在翻山，优先拦住对方。"
                }
                Some(seat) if seat % 2 == v.seat % 2 => {
                    "对家已拿头游，推演余牌后这样更利于争取高名次。"
                }
                Some(_) => "对手已拿头游，推演余牌后这样更利于少丢分。",
                None if choice.play.is_none() => "推演剩余牌局，先过比现在抢牌权更利于本方收尾。",
                None => "按未见牌推演到收官，这样更利于本方争取名次。",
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
            let points = 4 - rank as i32
                + if g.phase == "match_end" {
                    MATCH_BONUS
                } else {
                    0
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
