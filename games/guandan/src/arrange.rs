//! Arrange the remaining cards after the caller has removed locked groups.
//! Every search path covers each physical card exactly once.
use crate::cards::{moves, rank, resolve, wild, Play};
use serde::Serialize;
use std::collections::HashMap;
mod finish;
mod layout;
mod options;
mod reserve;
mod strategy;
pub use options::{
    arrange_declared, arrange_options, straight_flushes, ArrangementOption, ArrangementOptions,
    Recovery,
};
pub(crate) use strategy::Replies;
use strategy::{Group, Strategy};

/// Possible replies from either opponent, inferred before the next action.
/// All subsequent partitions must be subsets of the original hand.
pub struct TableBounds {
    pub(crate) level: u8,
    pub(crate) replies: Replies,
}

impl TableBounds {
    /// Keep the same public information for every alternative continuation.
    pub fn with_pins(&self, hand: &[u8], mode: &str, pins: &[Play]) -> Arrangement {
        let mut strategy =
            Strategy::from_known(self.level, mode, std::iter::empty(), pins.to_vec(), false);
        strategy.replies = self.replies;
        plan_for(hand, &strategy, &moves(hand, self.level))
    }
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct Arrangement {
    pub groups: Vec<Play>,
    /// True only when the minimum number of groups is proved.
    pub exact: bool,
}

// In fewest mode one group outweighs all structural tie-breaks combined.
const GROUP_PRIORITY: i32 = 100_000;

/// Cards of the same rank are interchangeable unless their suit can
/// participate in a straight flush, or they are hearts of the level.
/// Each bucket has its own packed count plus one guard bit. This allows
/// a single subtraction to test availability of an entire combination.
struct Inventory {
    buckets: Vec<Vec<u8>>,
    slot: [usize; 108],
    unit: Vec<u128>,
    guards: u128,
    start: u128,
}

impl Inventory {
    fn new(hand: &[u8], level: u8, all: &[Play]) -> Self {
        let mut suited = [false; 54];
        for p in all.iter().filter(|p| p.kind == "flush") {
            for id in &p.cards {
                suited[(id % 54) as usize] = true;
            }
        }
        let mut sorted = hand.to_vec();
        sorted.sort_unstable_by_key(|id| (id % 54, *id));
        let mut buckets: Vec<Vec<u8>> = vec![];
        let mut index = [None; 71];
        let mut slot = [0; 108];
        for id in sorted {
            let face = (id % 54) as usize;
            let key = if suited[face] || wild(id, level) {
                face
            } else {
                54 + rank(id) as usize
            };
            let i = *index[key].get_or_insert_with(|| {
                buckets.push(vec![]);
                buckets.len() - 1
            });
            slot[id as usize] = i;
            buckets[i].push(id);
        }
        let mut start = 0;
        let mut guards = 0;
        let mut unit = Vec::new();
        let mut offset = 0;
        for bucket in &buckets {
            unit.push(1_u128 << offset);
            start |= (bucket.len() as u128) << offset;
            offset += bucket.len().ilog2() + 1;
            guards |= 1_u128 << offset;
            offset += 1;
        }
        Self {
            buckets,
            slot,
            unit,
            guards,
            start,
        }
    }

    fn demand(&self, p: &Play) -> u128 {
        p.cards
            .iter()
            .map(|id| self.unit[self.slot[*id as usize]])
            .sum()
    }
}

struct Candidate<'a> {
    demand: u128,
    play: &'a Play,
    group: Group,
    cost: i32,
}

#[derive(Copy, Clone)]
struct Plan {
    cost: i32,
    first: usize,
}

struct Search<'a> {
    guards: u128,
    candidates: Vec<Candidate<'a>>,
    // Bucket mask and all plays covering that bucket, rarest first.
    order: Vec<(u128, Vec<usize>)>,
    plans: HashMap<u128, Plan>,
    budget: usize,
    exhausted: bool,
    max_len: usize,
    fewest: bool,
    count_only: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum SearchKind {
    Suited,
    Ranks,
    Proof,
}

impl<'a> Search<'a> {
    fn new(inventory: &Inventory, all: &'a [Play], strategy: &Strategy, kind: SearchKind) -> Self {
        let count_only = kind == SearchKind::Proof;
        let mut candidates: Vec<Candidate> = vec![];
        let mut index: HashMap<u128, usize> = HashMap::new();
        for play in all {
            let demand = inventory.demand(play);
            // Once reserved flushes have been set aside, suit-blind
            // planning may count a run only as an ordinary straight.
            let straight;
            let evaluated = if kind == SearchKind::Ranks && play.kind == "flush" {
                straight = Play {
                    kind: "straight".into(),
                    ..play.clone()
                };
                &straight
            } else {
                play
            };
            let group = Group::new(evaluated);
            let cost = if count_only {
                GROUP_PRIORITY
            } else {
                strategy.cost(evaluated)
            };
            if let Some(&i) = index.get(&demand) {
                if cost < candidates[i].cost {
                    candidates[i] = Candidate {
                        demand,
                        play,
                        group,
                        cost,
                    };
                }
            } else {
                index.insert(demand, candidates.len());
                candidates.push(Candidate {
                    demand,
                    play,
                    group,
                    cost,
                });
            }
        }
        candidates.sort_by_key(|c| c.cost / c.play.cards.len() as i32);
        let max_len = candidates
            .iter()
            .map(|c| c.play.cards.len())
            .max()
            .unwrap_or(1);
        let mut order: Vec<_> = inventory
            .unit
            .iter()
            .zip(&inventory.buckets)
            .map(|(&unit, bucket)| {
                let mask = (unit << (bucket.len().ilog2() + 1)) - unit;
                let indices: Vec<_> = candidates
                    .iter()
                    .enumerate()
                    .filter_map(|(i, c)| (c.demand & mask != 0).then_some(i))
                    .collect();
                (mask, indices)
            })
            .collect();
        order.sort_by_key(|(_, indices)| indices.len());
        let fewest = strategy.mode == "fewest";
        Self {
            guards: inventory.guards,
            candidates,
            order,
            plans: HashMap::new(),
            budget: match kind {
                SearchKind::Proof => 2_000_000,
                SearchKind::Ranks => 950_000,
                SearchKind::Suited if fewest => 800_000,
                SearchKind::Suited => 520_000,
            },
            exhausted: false,
            max_len,
            fewest,
            count_only,
        }
    }

    fn solve(&mut self, remaining: u128, n: usize) -> i32 {
        if remaining == 0 {
            return 0;
        }
        if let Some(plan) = self.plans.get(&remaining) {
            return plan.cost;
        }
        // Every cover must consume the first nonempty bucket somewhere.
        // Taking such a move now avoids enumerating all orderings of a cover.
        let pivot = self
            .order
            .iter()
            .position(|(mask, _)| remaining & mask != 0)
            .unwrap();
        let mut best = Plan {
            cost: i32::MAX,
            first: 0,
        };
        for k in 0..self.order[pivot].1.len() {
            if self.budget == 0 && best.cost != i32::MAX {
                self.exhausted = true;
                break;
            }
            self.budget = self.budget.saturating_sub(1);
            let i = self.order[pivot].1[k];
            let c = &self.candidates[i];
            if ((remaining | self.guards) - c.demand) & self.guards != self.guards {
                continue;
            }
            // In the rank-only proof, if any cards from the pivot are to
            // join other ranks, that mixed play can always be taken first.
            // Otherwise the whole rank goes out at once (including a pair
            // of wilds at face value). Splitting it never saves a group.
            if self.count_only {
                let mask = self.order[pivot].0;
                if c.demand & !mask == 0 && c.demand != remaining & mask {
                    continue;
                }
            }
            let left = n - c.play.cards.len();
            let bound = if self.fewest {
                GROUP_PRIORITY * left.div_ceil(self.max_len) as i32
            } else {
                0
            };
            if c.cost + bound >= best.cost {
                continue;
            }
            let cost = c.cost + self.solve(remaining - c.demand, left);
            if cost < best.cost {
                best = Plan { cost, first: i };
                if self.count_only && cost == GROUP_PRIORITY * n.div_ceil(self.max_len) as i32 {
                    break;
                }
            }
        }
        self.plans.insert(remaining, best);
        best.cost
    }

    fn append_plan(&self, mut remaining: u128, out: &mut Vec<usize>) {
        while remaining != 0 {
            let i = self.plans[&remaining].first;
            out.push(i);
            remaining -= self.candidates[i].demand;
        }
    }

    fn score(&self, plan: &[usize], strategy: &Strategy) -> i32 {
        let groups = plan.iter().map(|&i| self.candidates[i].group);
        strategy.uncovered(groups) + plan.iter().map(|&i| self.candidates[i].cost).sum::<i32>()
    }

    // Card-for-card costs alone miss interactions between groups. Rebuild
    // complete covers after each alternative, including the optimal cached
    // suffix. A lead and its recovery can sit on opposite sides of a split.
    fn select(&mut self, start: u128, size: usize, strategy: &Strategy) -> Vec<usize> {
        let mut best = Vec::with_capacity(size);
        self.append_plan(start, &mut best);
        if self.count_only || best.len() == 1 {
            return best;
        }
        let mut score = self.score(&best, strategy);
        let mut trial = Vec::with_capacity(size);
        if self.exhausted {
            // In dense two-wild hands the first pivot may spend a key suit
            // before another branch gets time. Reserve competing flushes
            // and bombs in turn and search the rest under separate budgets.
            let mut powers: Vec<_> = self
                .candidates
                .iter()
                .enumerate()
                .filter_map(|(i, c)| c.group.power().then_some(i))
                .collect();
            powers.sort_by_key(|&i| {
                let p = &self.candidates[i].play;
                (
                    p.kind == "bomb",
                    p.wild_as.len(),
                    std::cmp::Reverse(p.cards.len()),
                )
            });
            for i in powers.into_iter().take(24) {
                let c = &self.candidates[i];
                let tail = start - c.demand;
                self.budget = 5_000;
                self.solve(tail, size - c.play.cards.len());
                trial.clear();
                trial.push(i);
                self.append_plan(tail, &mut trial);
                let value = self.score(&trial, strategy);
                if value < score {
                    score = value;
                    std::mem::swap(&mut best, &mut trial);
                }
            }
        }
        let mut probes = 24_000;
        let mut covers = 384;
        for _ in 0..3 {
            let current = best.clone();
            let mut state = start;
            let old = score;
            let mut prefix_cost = 0;
            for (k, &step) in current.iter().enumerate() {
                let (_, options) = self
                    .order
                    .iter()
                    .find(|(mask, _)| state & mask != 0)
                    .unwrap();
                for &i in options {
                    if probes == 0 || covers == 0 {
                        return best;
                    }
                    probes -= 1;
                    let c = &self.candidates[i];
                    if i == step || ((state | self.guards) - c.demand) & self.guards != self.guards
                    {
                        continue;
                    }
                    let tail = state - c.demand;
                    let rest = if tail == 0 {
                        0
                    } else if let Some(plan) = self.plans.get(&tail) {
                        plan.cost
                    } else {
                        continue;
                    };
                    // At most thirteen disjoint recoveries and one loose
                    // lead discount per family (singles and pairs).
                    if prefix_cost + c.cost + rest - strategy::MAX_DISCOUNT >= score {
                        continue;
                    }
                    trial.clear();
                    trial.extend_from_slice(&current[..k]);
                    trial.push(i);
                    self.append_plan(tail, &mut trial);
                    covers -= 1;
                    let value = self.score(&trial, strategy);
                    if value < score {
                        score = value;
                        std::mem::swap(&mut best, &mut trial);
                    }
                }
                prefix_cost += self.candidates[step].cost;
                state -= self.candidates[step].demand;
            }
            if score == old {
                break;
            }
        }
        best
    }
}

fn materialize(
    plan: &[usize],
    search: &Search,
    inventory: &Inventory,
    strategy: &Strategy,
) -> Vec<Play> {
    let mut used = vec![0; inventory.buckets.len()];
    let mut groups = vec![];
    for &i in plan {
        let c = &search.candidates[i];
        let mut play = c.play.clone();
        for id in &mut play.cards {
            let slot = inventory.slot[*id as usize];
            *id = inventory.buckets[slot][used[slot]];
            used[slot] += 1;
        }
        // A change of suit can turn a flush into a straight or vice versa.
        // Bind the declaration to the actual cards selected from each bucket.
        if search.count_only || play.cards != c.play.cards {
            play = resolve(&play.cards, strategy.level)
                .into_iter()
                .min_by_key(|p| strategy.cost(p))
                .expect("rank-equivalent cards always form a legal group");
        }
        groups.push(play);
    }
    groups
}

fn cover(hand: &[u8], strategy: &Strategy, all: &[Play], count_only: bool) -> Arrangement {
    let level = strategy.level;
    let inventory = Inventory::new(hand, level, if count_only { &[] } else { all });
    let kind = if count_only {
        SearchKind::Proof
    } else {
        SearchKind::Suited
    };
    let mut search = Search::new(&inventory, all, strategy, kind);
    search.solve(inventory.start, hand.len());
    let plan = search.select(inventory.start, hand.len(), strategy);
    let mut groups = materialize(&plan, &search, &inventory, strategy);
    let mut exact = search.fewest && !search.exhausted;
    if !count_only && search.exhausted {
        exact = reserve::refine(hand, strategy, all, &search, &inventory, &mut groups);
    }
    layout::assign(hand, &mut groups, level);
    finish::refine(hand, strategy, &search, &inventory, &mut groups);
    exact |= groups.len() == hand.len().div_ceil(search.max_len);
    Arrangement { groups, exact }
}

pub fn arrange(hand: &[u8], level: u8, mode: &str) -> Arrangement {
    arrange_with_context(hand, level, mode, &[], &[])
}

/// Cover only the unlocked hand. Cards in previous plays and pinned groups
/// are unavailable to opponents. Pinned groups are never changed or returned.
pub fn arrange_with_context(
    hand: &[u8],
    level: u8,
    mode: &str,
    played: &[u8],
    locked: &[Vec<u8>],
) -> Arrangement {
    let all = moves(hand, level);
    let strategy = Strategy::new(hand, level, mode, played, locked);
    plan_for(hand, &strategy, &all)
}

/// As in arrange_with_context, but preserve the chosen wildcard declarations
/// of previously resolved groups when evaluating control and return leads.
pub fn arrange_with_pins(
    hand: &[u8],
    level: u8,
    mode: &str,
    played: &[u8],
    pins: &[Play],
) -> Arrangement {
    let known = hand
        .iter()
        .chain(played)
        .chain(pins.iter().flat_map(|p| &p.cards))
        .copied();
    let strategy = Strategy::from_known(level, mode, known, pins.to_vec(), false);
    plan_for(hand, &strategy, &moves(hand, level))
}

fn plan_for(hand: &[u8], strategy: &Strategy, all: &[Play]) -> Arrangement {
    if all.is_empty() {
        return Arrangement {
            groups: vec![],
            exact: hand.is_empty(),
        };
    }
    // When the entire hand can go out, there is no later lead to recover.
    // Control mode may explicitly prefer two stops to one large bomb.
    if strategy.locked.is_empty() && strategy.mode != "control" && hand.len() <= 10 {
        if let Some(last) = resolve(hand, strategy.level).into_iter().next() {
            return Arrangement {
                groups: vec![last],
                exact: true,
            };
        }
    }
    let mut plan = cover(hand, strategy, all, false);
    if strategy.mode == "fewest" && !plan.exact {
        // A flush and a mixed-suit straight each cost one group. Discard
        // suit distinctions for this second, smaller minimum-count proof.
        let proof = cover(hand, strategy, all, true);
        if proof.groups.len() < plan.groups.len() {
            return proof;
        }
        plan.exact = proof.exact && plan.groups.len() == proof.groups.len();
    }
    plan
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

    fn verify(hand: &[u8], level: u8, result: &Arrangement) {
        let mut actual = vec![];
        for play in &result.groups {
            assert!(
                resolve(&play.cards, level).contains(play),
                "undeclarable group {play:?} from {hand:?}"
            );
            actual.extend_from_slice(&play.cards);
        }
        let mut expected = hand.to_vec();
        expected.sort_unstable();
        actual.sort_unstable();
        assert_eq!(actual, expected);
    }

    // Exhaustive small-hand oracle: substitute every possible non-joker rank,
    // classify by multiplicity and adjacency, and cover physical subsets.
    // It never calls the production play generator or its packed-count search.
    fn valid(counts: &mut [u8; 17], jokers: usize, wilds: usize, n: usize) -> bool {
        if wilds > 0 {
            for r in 2..=14 {
                counts[r] += 1;
                let ok = valid(counts, jokers, wilds - 1, n);
                counts[r] -= 1;
                if ok {
                    return true;
                }
            }
            return false;
        }
        let ranks: Vec<_> = (2..=16).filter(|&r| counts[r] > 0).collect();
        if ranks.len() == 1 || jokers == 4 && n == 4 {
            return true;
        }
        let mut sizes: Vec<_> = ranks.iter().map(|&r| counts[r]).collect();
        sizes.sort_unstable();
        if sizes == [2, 3] {
            return true;
        }
        if jokers > 0 || !(sizes == [1; 5] || sizes == [2; 3] || sizes == [3; 2]) {
            return false;
        }
        let k = ranks.len();
        ranks[k - 1] - ranks[0] + 1 == k || (ranks[k - 1] == 14 && ranks[k - 2] == k)
    }

    fn brute(hand: &[u8], level: u8) -> usize {
        let mut groups = vec![Vec::<usize>::new(); hand.len()];
        let mut memo = vec![0usize; 1 << hand.len()];
        for mask in 1..memo.len() {
            let mut counts = [0_u8; 17];
            let mut wilds = 0;
            for (i, &id) in hand.iter().enumerate() {
                if mask & (1 << i) == 0 {
                    continue;
                }
                if wild(id, level) {
                    wilds += 1
                } else {
                    counts[rank(id) as usize] += 1;
                }
            }
            let anchor = mask.trailing_zeros() as usize;
            let kings = usize::from(counts[15] + counts[16]);
            let legal = valid(&mut counts, kings, wilds, mask.count_ones() as usize);
            let subset: Vec<_> = hand
                .iter()
                .enumerate()
                .filter_map(|(i, &id)| (mask & (1 << i) != 0).then_some(id))
                .collect();
            assert_eq!(
                legal,
                !resolve(&subset, level).is_empty(),
                "{subset:?} at level {level}"
            );
            if legal {
                groups[anchor].push(mask);
                memo[mask] = 1;
            } else {
                memo[mask] = 1 + groups[anchor]
                    .iter()
                    .copied()
                    .filter(|&g| g & mask == g)
                    .map(|g| memo[mask ^ g])
                    .min()
                    .unwrap();
            }
        }
        memo[memo.len() - 1]
    }

    #[test]
    fn illustrated_hand_and_after_following_queens() {
        let hand = [15, 19, 23, 27, 31, 20, 21, 22, 2, 40, 41, 43];
        for (cards, want) in [(&hand[..], 3), (&hand[..9], 2)] {
            let result = arrange(cards, 2, "fewest");
            verify(cards, 2, &result);
            assert!(result.exact);
            assert_eq!(result.groups.len(), want);
            assert_eq!(brute(cards, 2), want);
            assert!(result.groups.iter().any(|p| p.kind == "flush"));
            assert!(result.groups.iter().any(|p| p.kind == "bomb"));
        }
    }

    #[test]
    fn minimum_matches_exhaustive_physical_subsets() {
        let mut rng = StdRng::seed_from_u64(834);
        for level in 2..=14 {
            let mut deck: Vec<_> = (0..108).filter(|&id| !wild(id, level)).collect();
            deck.shuffle(&mut rng);
            let mut hand = deck[..8].to_vec();
            let heart = 4 * (level - 2) + 2;
            hand.extend([heart, heart + 54]);
            let result = arrange(&hand, level, "fewest");
            verify(&hand, level, &result);
            assert!(result.exact);
            let minimum = brute(&hand, level);
            assert_eq!(result.groups.len(), minimum, "{hand:?}");
            let policy = Strategy::new(&hand, level, "fewest", &[], &[]);
            let proof = cover(&hand, &policy, &moves(&hand, level), true);
            verify(&hand, level, &proof);
            assert!(proof.exact);
            assert_eq!(proof.groups.len(), minimum);
        }
    }

    #[test]
    fn dense_duplicate_faces_preserve_every_card() {
        let mut hand: Vec<u8> = (12..=23).chain(66..=77).chain([2, 56, 90]).collect();
        assert_eq!(hand.len(), 27);
        for mode in ["balanced", "fewest", "control"] {
            let result = arrange(&hand, 2, mode);
            verify(&hand, 2, &result);
            hand.reverse();
            assert_eq!(result.groups, arrange(&hand, 2, mode).groups);
        }
    }

    #[test]
    fn filling_a_straight_instead_of_a_second_flush_saves_a_bomb() {
        // One natural club run, a pair of straights, and a four-card bomb
        // that would be consumed by the overlapping diamond run.
        let hand = [
            79, 15, 13, 70, 84, 67, 14, 89, 105, 32, 87, 48, 98, 94, 21, 64, 104, 71, 28, 10, 76,
            90, 47, 49, 77, 0, 107,
        ];
        let p = arrange(&hand, 7, "balanced");
        verify(&hand, 7, &p);
        assert!(p.groups.len() <= 8);
        assert!(p.groups.iter().any(|g| g.kind == "bomb" && g.high == 5));
        assert!(p.groups.iter().any(|g| g.kind == "flush" && g.high == 14));
        assert!(
            p.groups
                .iter()
                .filter(|g| g.kind == "single" && g.high <= 10)
                .count()
                <= 1
        );
    }

    #[test]
    fn forced_two_wilds_keep_complete_plans_and_certified_counts() {
        let mut rng = StdRng::seed_from_u64(87152);
        for level in 2..=14 {
            let mut deck: Vec<_> = (0..108).filter(|&id| !wild(id, level)).collect();
            for _ in 0..5 {
                deck.shuffle(&mut rng);
                let mut hand = deck[..25].to_vec();
                let heart = 4 * (level - 2) + 2;
                hand.extend([heart, heart + 54]);
                let p = arrange(&hand, level, "fewest");
                verify(&hand, level, &p);
                assert!(p.exact, "{level} {hand:?}");
            }
        }
    }

    #[test]
    fn two_suits_with_hundreds_of_windows_keep_five_stops() {
        for gap in [2, 3, 4, 7, 8, 9, 12, 13, 14] {
            let hand: Vec<u8> = (0..52)
                .filter(|&c| c % 4 <= 1 && c != 4 * (gap - 2) + 1)
                .chain([2, 56])
                .collect();
            let result = arrange(&hand, 2, "control");
            verify(&hand, 2, &result);
            let powers: Vec<_> = result
                .groups
                .iter()
                .filter(|p| Group::new(p).power())
                .collect();
            assert!(powers.len() >= 5, "{gap} {result:?}");
            assert!(
                powers.iter().filter(|p| p.kind == "flush").count() >= 4,
                "{gap} {result:?}"
            );
        }
    }

    #[test]
    fn same_suit_windows_preserve_the_high_card_and_allocate_wilds_once() {
        // Holding 3–8 of clubs, keep 8 rather than 3 as the remaining single.
        let six = [4, 8, 12, 16, 20, 24];
        let plan = arrange(&six, 2, "balanced");
        verify(&six, 2, &plan);
        assert_eq!(plan.groups.len(), 2);
        assert_eq!(plan.groups[0].kind, "flush");
        assert_eq!(plan.groups[0].high, 7);
        assert_eq!(plan.groups[1].cards, [24]);

        // Two suits need a different rank each. Spending both hearts on a
        // single run would leave the other suit short.
        let hand = [4, 8, 16, 20, 25, 29, 37, 41, 2, 56];
        for mode in ["balanced", "fewest", "control"] {
            let result = arrange(&hand, 2, mode);
            verify(&hand, 2, &result);
            assert_eq!(result.groups.len(), 2);
            assert!(result
                .groups
                .iter()
                .all(|p| p.kind == "flush" && p.wild_as.len() == 1));
        }
    }

    #[test]
    fn avoid_spending_a_bomb_on_a_run_when_a_wild_fills_the_gap() {
        let hand = [4, 8, 16, 20, 12, 13, 14, 15, 2, 53, 52, 106, 107];
        for mode in ["balanced", "control"] {
            let result = arrange(&hand, 2, mode);
            verify(&hand, 2, &result);
            let kinds: Vec<_> = result.groups.iter().map(|p| p.kind.as_str()).collect();
            assert_eq!(kinds, ["kings", "flush", "bomb"]);
            assert_eq!(result.groups[2].cards.len(), 4);
        }
    }

    #[test]
    fn pinned_cards_are_counted_for_control_but_never_moved() {
        let unlocked = [4, 5, 6, 12, 13, 48, 49];
        let pins = vec![vec![52, 106], vec![16, 21]];
        let result = arrange_with_context(&unlocked, 2, "balanced", &[53, 107], &pins);
        verify(&unlocked, 2, &result);
        let full = result.groups.iter().find(|p| p.kind == "full").unwrap();
        assert_eq!(full.cards[3..], [12, 13]);
        assert!(result
            .groups
            .iter()
            .any(|p| p.kind == "pair" && p.high == 14));
    }

    #[test]
    fn visible_cards_change_which_straight_is_worth_keeping() {
        let cards = [48, 49, 44, 22, 83, 61, 16, 68, 72];
        let early = arrange(&cards, 6, "balanced");
        // All sixes, including both wilds, have now been accounted for.
        // Runs to 8, 9 and 10 can no longer answer our straight to 7.
        let late = arrange_with_context(&cards, 6, "balanced", &[73, 71, 19, 70, 17, 18], &[]);
        verify(&cards, 6, &late);
        assert_eq!(early.groups[0].high, 9);
        assert_eq!(late.groups[0].high, 7);
        assert!(late
            .groups
            .iter()
            .any(|p| p.kind == "single" && p.high == 9));
        assert_eq!(early.groups.len(), late.groups.len());
    }

    #[test]
    fn an_immediate_finish_beats_saving_a_joker_pair() {
        let hand = [4, 5, 6, 53, 107];
        let result = arrange(&hand, 2, "balanced");
        assert_eq!(result.groups.len(), 1);
        assert_eq!(result.groups[0].kind, "full");
        assert!(result.exact);
    }

    #[test]
    fn control_can_keep_two_bombs_instead_of_one() {
        let hand = [12, 13, 14, 15, 66, 67, 68, 69];
        let short = arrange(&hand, 2, "fewest");
        assert_eq!(short.groups.len(), 1);
        assert!(short.exact);
        let control = arrange(&hand, 2, "control");
        assert_eq!(control.groups.len(), 2);
        assert!(!control.exact);
        assert!(control.groups.iter().all(|p| p.kind == "bomb"));
        verify(&hand, 2, &control);
    }

    #[test]
    fn broad_deal_coverage() {
        use std::time::Instant;
        let mut rng = StdRng::seed_from_u64(83481);
        let mut deck: Vec<u8> = (0..108).collect();
        let mut hands = vec![];
        for i in 0..48 {
            deck.shuffle(&mut rng);
            hands.push((deck[..27].to_vec(), 2 + i % 13));
        }
        for mode in ["balanced", "control", "fewest"] {
            let mut timings = vec![];
            let mut proven = 0;
            for (hand, level) in &hands {
                let now = Instant::now();
                let result = arrange(hand, *level, mode);
                timings.push(now.elapsed());
                verify(hand, *level, &result);
                proven += usize::from(result.exact);
            }
            timings.sort();
            eprintln!(
                "{mode} ({} full deals): median {:?}, p95 {:?}, max {:?}, {proven} proven minima",
                hands.len(),
                timings[24],
                timings[45],
                timings[47]
            );
        }
    }
}
