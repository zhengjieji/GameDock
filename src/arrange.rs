//! Arrange the remaining cards after the caller has removed locked groups.
//! Every search path covers each physical card exactly once.
use crate::cards::{moves, rank, resolve, wild, Play};
use serde::Serialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize)]
pub struct Arrangement {
    pub groups: Vec<Play>,
    /// True only when the minimum number of groups is proved.
    pub exact: bool,
}

// At most 27 groups, each with structural cost well below 1,000. One
// additional group always outweighs all tie-breaks in the fewest mode.
const GROUP_PRIORITY: i32 = 100_000;

fn cost(p: &Play, mode: &str) -> i32 {
    let high = i32::from(p.high);
    let control = mode == "control";
    let n = p.cards.len() as i32;
    // Low singletons cost the most to shed. Runs absorb more cards, while
    // bombs retain initiative. These are structural preferences, not EVs.
    let burden = match p.kind.as_str() {
        "kings" => -200,
        "flush" => -if control { 145 } else { 42 } - high,
        "bomb" => -if control { 105 } else { 15 } - 13 * (n - 4) - high,
        "single" => 172 - 8 * high,
        "pair" => 132 - 5 * high,
        "triple" => 110 - 4 * high,
        "full" => 98 - 3 * high,
        _ => 90 - 2 * high,
    };
    // An offset per card is constant across complete covers and keeps
    // costs non-negative for pruning partial paths.
    burden + n * 60 + if mode == "fewest" { GROUP_PRIORITY } else { 0 }
}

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

struct Candidate {
    demand: u128,
    play: Play,
    cost: i32,
}

#[derive(Copy, Clone)]
struct Plan {
    cost: i32,
    first: usize,
}

struct Search {
    guards: u128,
    candidates: Vec<Candidate>,
    // Bucket mask and all plays covering that bucket, rarest first.
    order: Vec<(u128, Vec<usize>)>,
    plans: HashMap<u128, Plan>,
    budget: usize,
    exhausted: bool,
    max_len: usize,
    fewest: bool,
    count_only: bool,
}

impl Search {
    fn new(inventory: &Inventory, all: Vec<Play>, mode: &str, count_only: bool) -> Self {
        let mut candidates: Vec<Candidate> = vec![];
        let mut index: HashMap<u128, usize> = HashMap::new();
        for play in all {
            let demand = inventory.demand(&play);
            let cost = if count_only {
                GROUP_PRIORITY
            } else {
                cost(&play, mode)
            };
            if let Some(&i) = index.get(&demand) {
                if cost < candidates[i].cost {
                    candidates[i] = Candidate { demand, play, cost };
                }
            } else {
                index.insert(demand, candidates.len());
                candidates.push(Candidate { demand, play, cost });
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
        let fewest = mode == "fewest";
        Self {
            guards: inventory.guards,
            candidates,
            order,
            plans: HashMap::new(),
            budget: if count_only {
                2_000_000
            } else if fewest {
                800_000
            } else {
                240_000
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
}

fn cover(hand: &[u8], level: u8, mode: &str, all: Vec<Play>, count_only: bool) -> Arrangement {
    let inventory = Inventory::new(hand, level, if count_only { &[] } else { &all });
    let mut search = Search::new(&inventory, all, mode, count_only);
    let mut state = inventory.start;
    search.solve(state, hand.len());
    let mut used = vec![0; inventory.buckets.len()];
    let mut groups = vec![];
    while state != 0 {
        let c = &search.candidates[search.plans[&state].first];
        let mut play = c.play.clone();
        for id in &mut play.cards {
            let slot = inventory.slot[*id as usize];
            *id = inventory.buckets[slot][used[slot]];
            used[slot] += 1;
        }
        // A change of suit can turn a flush into a straight or vice versa.
        // Bind the declaration to the actual cards selected from each bucket.
        if count_only || play.cards != c.play.cards {
            play = resolve(&play.cards, level)
                .into_iter()
                .min_by_key(|p| cost(p, mode))
                .expect("rank-equivalent cards always form a legal group");
        }
        groups.push(play);
        state -= c.demand;
    }
    groups.sort_by_key(|p| {
        std::cmp::Reverse((
            match p.kind.as_str() {
                "kings" => 99,
                "flush" => 11,
                "bomb" => p.cards.len() * 2,
                _ => 0,
            },
            p.cards.len(),
            p.high,
        ))
    });
    let exact =
        search.fewest && !search.exhausted || groups.len() == hand.len().div_ceil(search.max_len);
    Arrangement { groups, exact }
}

pub fn arrange(hand: &[u8], level: u8, mode: &str) -> Arrangement {
    let all = moves(hand, level);
    if all.is_empty() {
        return Arrangement {
            groups: vec![],
            exact: hand.is_empty(),
        };
    }
    let mut plan = cover(hand, level, mode, all, false);
    if mode == "fewest" && !plan.exact {
        // A flush and a mixed-suit straight each cost one group. Discard
        // suit distinctions for this second, smaller minimum-count proof.
        let proof = cover(hand, level, mode, moves(hand, level), true);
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
            let proof = cover(&hand, level, "fewest", moves(&hand, level), true);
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
