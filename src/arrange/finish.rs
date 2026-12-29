//! A hand with the lead can go out uninterrupted if every group except
//! the last is unbeatable even with all outside cards pooled. This is a
//! sufficient condition. Do not assume the seats actually hold those cards.
use super::{layout, materialize, Inventory, Plan, Play, Search, Strategy, GROUP_PRIORITY};
use std::collections::HashMap;

struct Route<'a> {
    search: &'a Search<'a>,
    secure: Vec<bool>,
    // The bit indicates whether we may still reserve one beatable group
    // for last. A vulnerable pinned group consumes this allowance too.
    memo: HashMap<(u128, bool), Option<Plan>>,
    budget: usize,
}

impl Route<'_> {
    fn solve(&mut self, remaining: u128, spare: bool) -> Option<i32> {
        if remaining == 0 {
            return Some(0);
        }
        if let Some(plan) = self.memo.get(&(remaining, spare)) {
            return plan.map(|p| p.cost);
        }
        let search = self.search;
        let (_, moves) = search
            .order
            .iter()
            .find(|(mask, _)| remaining & mask != 0)?;
        let mut best: Option<Plan> = None;
        for &i in moves {
            if self.budget == 0 {
                break;
            }
            self.budget -= 1;
            let c = &search.candidates[i];
            if (!spare && !self.secure[i])
                || ((remaining | search.guards) - c.demand) & search.guards != search.guards
            {
                continue;
            }
            let cost = GROUP_PRIORITY + c.cost;
            if best.is_some_and(|p| p.cost <= cost) {
                continue;
            }
            if let Some(tail) = self.solve(remaining - c.demand, spare && self.secure[i]) {
                if best.is_none_or(|p| cost + tail < p.cost) {
                    best = Some(Plan {
                        first: i,
                        cost: cost + tail,
                    });
                }
            }
        }
        self.memo.insert((remaining, spare), best);
        best.map(|p| p.cost)
    }
}

pub(super) fn refine(
    hand: &[u8],
    strategy: &Strategy,
    search: &Search,
    inventory: &Inventory,
    groups: &mut Vec<Play>,
) {
    if strategy.mode != "balanced" || strategy.unresolved {
        return;
    }
    let pinned = strategy
        .locked
        .iter()
        .filter(|p| !strategy.secure(p))
        .count();
    if pinned > 1 {
        return;
    }
    let safe = |plan: &[Play]| plan.iter().filter(|p| !strategy.secure(p)).count() + pinned <= 1;
    let already_safe = safe(groups);
    if already_safe && groups.len() <= 2 {
        return;
    }
    let secure: Vec<_> = search
        .candidates
        .iter()
        .map(|c| strategy.secure(c.play))
        .collect();
    if !secure.iter().any(|&ok| ok) {
        return;
    }
    let mut route = Route {
        search,
        secure,
        memo: HashMap::new(),
        budget: 45_000,
    };
    let mut state = inventory.start;
    let mut spare = pinned == 0;
    if route.solve(state, spare).is_none() {
        return;
    }
    let mut plan = vec![];
    while state != 0 {
        let step = route.memo[&(state, spare)].unwrap().first;
        plan.push(step);
        spare &= route.secure[step];
        state -= search.candidates[step].demand;
    }
    if already_safe && plan.len() >= groups.len() {
        return;
    }
    let mut candidate = materialize(&plan, search, inventory, strategy);
    layout::assign(hand, &mut candidate, strategy.level);
    if safe(&candidate) {
        *groups = candidate;
    }
}

// Independent small-hand oracle. Enumerate physical subsets, test every
// declaration against legal moves from the outside pool, then partition
// without any assumption about rank interchangeability or search order.
#[cfg(test)]
mod tests {
    use super::super::arrange_with_context;
    use crate::cards::{beats, moves, resolve, wild};
    use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

    #[test]
    fn uninterrupted_routes_match_physical_subsets() {
        let mut rng = StdRng::seed_from_u64(37033);
        let mut seen = 0;
        for level in 2..=14 {
            let mut deck: Vec<u8> = (0..108).filter(|&c| !wild(c, level)).collect();
            for i in 0..6 {
                deck.shuffle(&mut rng);
                let mut hand = deck[..7].to_vec();
                let heart = 4 * (level - 2) + 2;
                hand.extend([heart, heart + 54].into_iter().take(i % 3));
                let outside = &deck[7..(10 + i)];
                let played: Vec<_> = (0..108)
                    .filter(|id| !hand.contains(id) && !outside.contains(id))
                    .collect();
                let answers = moves(outside, level);
                let secure = |p: &crate::cards::Play| answers.iter().all(|a| !beats(a, p));
                let mut memo = vec![[99_usize; 2]; 1 << hand.len()];
                memo[0] = [0, 0];
                let mut subsets = vec![];
                for mask in 1..memo.len() {
                    let cards: Vec<_> = hand
                        .iter()
                        .enumerate()
                        .filter_map(|(i, &id)| (mask & (1 << i) != 0).then_some(id))
                        .collect();
                    let declarations = resolve(&cards, level);
                    if !declarations.is_empty() {
                        subsets.push((mask, usize::from(!declarations.iter().any(&secure))));
                    }
                    for &(group, cost) in &subsets {
                        if group & mask != group {
                            continue;
                        }
                        for spare in cost..=1 {
                            memo[mask][spare] =
                                memo[mask][spare].min(1 + memo[mask ^ group][spare - cost]);
                        }
                    }
                }
                let expected = memo.last().unwrap()[1];
                if expected == 99 {
                    continue;
                }
                seen += 1;
                let result = arrange_with_context(&hand, level, "balanced", &played, &[]);
                assert_eq!(
                    result.groups.len(),
                    expected,
                    "level={level} hand={hand:?} outside={outside:?}"
                );
                assert!(result.groups.iter().filter(|p| !secure(p)).count() <= 1);
            }
        }
        assert!(seen >= 10);
    }
}
