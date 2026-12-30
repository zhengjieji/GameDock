//! Search only small endings. For each deal consistent with the public
//! cards, play out both sides with full information. Only the root move
//! is shared between deals, so this is an estimate under uncertainty.
use super::{patterns, strategy::Table, subtract, Counts, Move};
use std::{collections::HashMap, rc::Rc};

const MAX_CARDS: usize = 9;
const NODE_BUDGET: usize = 25_000;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct State {
    hands: [Counts; 3],
    turn: usize,
    leader: usize,
    previous: Option<Move>,
}

impl State {
    fn after(mut self, action: Option<Move>) -> Self {
        let next = (self.turn + 1) % 3;
        if let Some(m) = action {
            self.hands[self.turn] = subtract(self.hands[self.turn], &m).unwrap();
            self.previous = Some(m);
            self.leader = self.turn;
        } else if next == self.leader {
            self.previous = None;
        }
        self.turn = next;
        self
    }
}

struct Search {
    lord: usize,
    cache: HashMap<State, bool>,
    options: HashMap<Counts, Rc<[Move]>>,
}
impl Search {
    // Both farmers prefer the same outcome. A pass is a legal choice
    // even when a higher card is available.
    fn landlord_wins(&mut self, state: State) -> Option<bool> {
        if let Some(&won) = self.cache.get(&state) {
            return Some(won);
        }
        if self.cache.len() >= NODE_BUDGET {
            return None;
        }
        let hand = state.hands[state.turn];
        let wants = state.turn == self.lord;
        let moves = self
            .options
            .entry(hand)
            .or_insert_with(|| {
                let mut v = patterns(hand);
                v.sort_unstable_by_key(|m| std::cmp::Reverse(m.n));
                v.into()
            })
            .clone();
        let mut won = !wants;
        for &m in moves
            .iter()
            .filter(|m| state.previous.is_none_or(|p| m.beats(p)))
        {
            if hand == m.take || self.landlord_wins(state.after(Some(m)))? == wants {
                won = wants;
                break;
            }
        }
        if won != wants && state.previous.is_some() {
            won = self.landlord_wins(state.after(None))?;
        }
        self.cache.insert(state, won);
        Some(won)
    }
}

// At this size, the two other players hold at most eight cards between
// them. Enumerating physical subsets gives each rank split its true weight.
pub(super) fn refine(
    table: &Table,
    hand: Counts,
    moves: &[Move],
    fallback: Option<Move>,
) -> Option<Move> {
    let total = table.sizes.iter().sum::<usize>();
    if total > MAX_CARDS {
        return fallback;
    }
    let me = table.me;
    let mut root = State {
        hands: [[0; 18]; 3],
        turn: me,
        previous: table.previous,
        leader: table.leader,
    };
    root.hands[table.lord] = table.pool.exposed;
    root.hands[me] = hand;
    let left = (me + 1) % 3;
    let right = (me + 2) % 3;
    let Some(need) = table.sizes[left].checked_sub(root.hands[left].iter().sum::<u8>() as usize)
    else {
        return fallback;
    };
    let pool = &table.pool.unknown;
    let unknown = pool.iter().sum::<u8>() as usize;
    if need > unknown
        || table.sizes[right] != unknown - need + root.hands[right].iter().sum::<u8>() as usize
    {
        return fallback;
    }
    let mut alternatives = vec![(fallback, 0)];
    for &m in moves
        .iter()
        .filter(|m| table.previous.is_none_or(|p| m.beats(p)))
    {
        if fallback != Some(m) {
            alternatives.push((Some(m), 0));
        }
    }
    if table.previous.is_some() && fallback.is_some() {
        alternatives.push((None, 0));
    }
    if alternatives.len() == 1 {
        return fallback;
    }
    let ranks: Vec<_> = pool
        .iter()
        .enumerate()
        .flat_map(|(r, &n)| std::iter::repeat_n(r, n as usize))
        .collect();
    let mut search = Search {
        lord: table.lord,
        cache: HashMap::new(),
        options: HashMap::new(),
    };
    for mask in 0usize..(1 << unknown) {
        if mask.count_ones() as usize != need {
            continue;
        }
        let mut world = root;
        for (i, &r) in ranks.iter().enumerate() {
            world.hands[if mask & (1 << i) != 0 { left } else { right }][r] += 1;
        }
        for (action, wins) in &mut alternatives {
            // Never rank moves using only the first deals if search ran out.
            let Some(won) = search.landlord_wins(world.after(*action)) else {
                return fallback;
            };
            *wins += usize::from(won == (me == table.lord));
        }
    }
    // Prefer the tactical policy on ties, including known safe passes.
    alternatives
        .into_iter()
        .rev()
        .max_by_key(|&(_, wins)| wins)
        .unwrap()
        .0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doudizhu::{count, strategy::Pool, Kind};

    #[test]
    fn feed_the_partner_before_the_landlords_last_pair() {
        // Each farmer has the same information about the remaining cards.
        // If we lead our pair the landlord finishes. Leading our lowest
        // single wins even if the landlord has the highest possible pair.
        for ally in 2..12 {
            for pair in ally..12 {
                let hand = count(&[4, 4 * (pair + 1), 4 * (pair + 1) + 1]);
                let moves = patterns(hand);
                let wrong = moves.iter().copied().find(|m| m.kind == Kind::Pair);
                let table = Table {
                    me: 0,
                    lord: 2,
                    leader: 0,
                    previous: None,
                    sizes: [3, 1, 2],
                    pool: Pool {
                        unknown: count(&[4 * ally]),
                        exposed: count(&[0, 1]),
                    },
                };
                let choice = refine(&table, hand, &moves, wrong).unwrap();
                assert_eq!(choice.take, count(&[4]));
            }
        }
    }
}
