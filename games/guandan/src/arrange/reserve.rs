//! Dense two-wild deals can have thousands of suit-specific plays. Bound
//! that cost by separating the suit-sensitive choice (the flushes) from
//! the rest of the hand. Every choice can reuse the same rank-count DP.
use super::{materialize, Group, Inventory, Play, Search, SearchKind, Strategy};

const RESERVATION_LIMIT: usize = 192;

#[derive(Clone, Default)]
struct Reservation {
    flushes: Vec<usize>,
    remaining: u128,
    ranks: u128,
    next_window: usize,
}

impl Reservation {
    fn add(&self, i: usize, suited: &Search, ranks: &Inventory) -> Option<Self> {
        let c = &suited.candidates[i];
        if ((self.remaining | suited.guards) - c.demand) & suited.guards != suited.guards {
            return None;
        }
        let mut result = self.clone();
        result.flushes.push(i);
        result.remaining -= c.demand;
        result.ranks -= ranks.demand(c.play);
        Some(result)
    }
}

// Repeating the same window is legal with two copies of each face.
fn reservations(suited: &Search, faces: &Inventory, ranks: &Inventory) -> Vec<Reservation> {
    let mut windows: Vec<_> = suited
        .candidates
        .iter()
        .enumerate()
        .filter_map(|(i, c)| (c.play.kind == "flush").then_some(i))
        .collect();
    windows.sort_by_key(|&i| suited.candidates[i].play.wild_as.len());
    let mut sets = vec![Reservation {
        remaining: faces.start,
        ranks: ranks.start,
        ..Reservation::default()
    }];
    let mut current = 0;
    while current < sets.len() {
        let start = sets[current].next_window;
        for (offset, &i) in windows.iter().enumerate().skip(start) {
            if let Some(mut set) = sets[current].add(i, suited, ranks) {
                set.next_window = offset;
                sets.push(set);
            }
            if sets.len() >= RESERVATION_LIMIT {
                break;
            }
        }
        current += 1;
        if sets.len() >= RESERVATION_LIMIT {
            break;
        }
    }
    if sets.len() == RESERVATION_LIMIT {
        // The breadth-first pass can fill up with one-flush plans on dense
        // two-suit hands. Also extend each early window to a maximal packing
        // before the shared rank budget is spent. Try natural windows first.
        let mut packed = Vec::new();
        for &first in windows.iter().take(32) {
            let mut set = sets[0].clone();
            for &i in std::iter::once(&first).chain(&windows) {
                if let Some(next) = set.add(i, suited, ranks) {
                    set = next;
                }
            }
            packed.push(set);
        }
        packed.sort_by_key(|s| std::cmp::Reverse(s.flushes.len()));
        sets.splice(0..0, packed);
    }
    sets
}

/// Search remaining ranks, then allocate the actual, disjoint physical
/// cards. Score only the declarations that the allocated cards can make.
/// Return whether a complete rank search certified the group's count.
pub(super) fn refine(
    hand: &[u8],
    strategy: &Strategy,
    all: &[Play],
    suited: &Search,
    faces: &Inventory,
    best: &mut Vec<Play>,
) -> bool {
    let mut ranks = Inventory::new(hand, strategy.level, &[]);
    let mut search = Search::new(&ranks, all, strategy, SearchKind::Ranks);
    let sets = reservations(suited, faces, &ranks);
    let score = |groups: &[Play]| {
        groups.iter().map(|p| strategy.cost(p)).sum::<i32>()
            + strategy.uncovered(groups.iter().map(Group::new))
    };
    let mut best_score = score(best);
    let mut proof = None;
    for set in sets {
        if search.budget == 0 && set.ranks != 0 && !search.plans.contains_key(&set.ranks) {
            continue;
        }
        search.solve(set.ranks, hand.len() - 5 * set.flushes.len());
        let mut plan = vec![];
        search.append_plan(set.ranks, &mut plan);
        if set.flushes.is_empty() && search.fewest && !search.exhausted {
            proof = Some(plan.len());
        }
        let mut groups = materialize(&set.flushes, suited, faces, strategy);
        // Push reserved ids to the end of each rank's bucket, out of reach
        // of the remaining plan. The packed layout stays unchanged.
        let mut used = 0u128;
        for id in groups.iter().flat_map(|p| &p.cards) {
            used |= 1_u128 << id;
        }
        for bucket in &mut ranks.buckets {
            bucket.sort_unstable_by_key(|id| (used & (1_u128 << id) != 0, id % 54, *id));
        }
        groups.extend(materialize(&plan, &search, &ranks, strategy));
        let cost = score(&groups);
        if cost < best_score {
            *best = groups;
            best_score = cost;
        }
    }
    proof == Some(best.len())
}
