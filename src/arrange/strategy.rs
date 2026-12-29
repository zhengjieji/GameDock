//! Structural preferences tie together plays in the same complete cover.
//! Unknown cards bound possible answers. They do not tell us which player
//! has them, or give a probability of taking a trick.
use super::GROUP_PRIORITY;
use crate::cards::{rank, resolve, strength, wild, Play};

const ORDINARY: usize = 7;
const POWER: usize = ORDINARY;
const FAMILY: [&str; ORDINARY] = [
    "single", "pair", "triple", "full", "straight", "tube", "plate",
];

#[derive(Clone, Copy)]
pub(super) struct Group {
    family: usize,
    high: usize,
}

impl Group {
    pub(super) fn new(p: &Play) -> Self {
        Self {
            family: FAMILY.iter().position(|&s| s == p.kind).unwrap_or(POWER),
            high: usize::from(p.high),
        }
    }

    pub(super) fn power(self) -> bool {
        self.family == POWER
    }
}

// Number of distinct comparison strengths that can still answer each lead.
// A full house needs a disjoint pair; a run can spend each outside wild once.
struct Replies {
    above: [[u8; 18]; ORDINARY],
}

impl Replies {
    fn new(known: u128, level: u8) -> Self {
        let mut ranks = [0_u8; 17];
        let mut suits = [0_u8; 17];
        let mut wilds = 0;
        for c in 0..108 {
            if known & (1_u128 << c) != 0 {
                continue;
            }
            if wild(c, level) {
                wilds += 1;
            } else {
                let r = usize::from(rank(c));
                ranks[r] += 1;
                suits[r] |= 1 << (c % 54 % 4);
            }
        }
        let mut possible = [[false; 18]; ORDINARY];
        for r in 2..=16 {
            let high = match r {
                15 | 16 => r + 1,
                _ if r == level as usize => 15,
                _ => r,
            };
            let extra = if r <= 14 { wilds } else { 0 };
            possible[0][high] = ranks[r] > 0 || (high == 15 && wilds > 0);
            possible[1][high] = ranks[r] + extra >= 2 && (ranks[r] > 0 || high == 15);
            possible[2][high] = ranks[r] + extra >= 3;
            let need = 3_u8.saturating_sub(ranks[r]);
            possible[3][high] = possible[2][high]
                && (2..=16)
                    .any(|k| k != r && ranks[k] + if k <= 14 { wilds - need } else { 0 } >= 2);
        }
        for (family, length, copies) in [(4, 5, 1_u8), (5, 3, 2), (6, 2, 3)] {
            for high in length..=14 {
                let mut need = 0;
                let mut colors = 0_u8;
                for i in high + 1 - length..=high {
                    let r = if i == 1 { 14 } else { i };
                    need += copies.saturating_sub(ranks[r]);
                    colors |= suits[r];
                }
                // Five cards forced into a single suit are a straight flush.
                possible[family][high] =
                    need <= wilds && (family != 4 || wilds > 0 || colors.count_ones() > 1);
            }
        }
        let mut above = [[0; 18]; ORDINARY];
        for (row, available) in above.iter_mut().zip(possible) {
            for h in (0..17).rev() {
                row[h] = row[h + 1] + u8::from(available[h + 1]);
            }
        }
        Self { above }
    }
}

pub(super) struct Strategy {
    pub(super) level: u8,
    pub(super) mode: &'static str,
    replies: Replies,
    locked: Vec<Group>,
}

impl Strategy {
    pub(super) fn new(
        hand: &[u8],
        level: u8,
        mode: &str,
        played: &[u8],
        locked: &[Vec<u8>],
    ) -> Self {
        let mut known = 0_u128;
        for &id in hand.iter().chain(played).chain(locked.iter().flatten()) {
            if id < 108 {
                known |= 1_u128 << id;
            }
        }
        let mode = match mode {
            "fewest" => "fewest",
            "control" => "control",
            _ => "balanced",
        };
        Self {
            level,
            mode,
            replies: Replies::new(known, level),
            // A custom pile can be a reminder rather than a legal play. Its
            // cards still count as seen, but it cannot cover another lead.
            locked: locked
                .iter()
                .filter_map(|cards| resolve(cards, level).first().map(Group::new))
                .collect(),
        }
    }

    pub(super) fn cost(&self, p: &Play) -> i32 {
        let group = Group::new(p);
        let high = i32::from(p.high);
        let n = p.cards.len() as i32;
        let wilds = p.wild_as.len() as i32;
        let burden = match p.kind.as_str() {
            "kings" => -340,
            "flush" => -154 - 2 * high + 12 * wilds,
            "bomb" => {
                // Six cards cross the straight-flush boundary. Keep a large
                // bomb together unless explicitly optimizing for more stops.
                -66 - 2 * high - 14 * (n - 4) - if n >= 6 { 84 } else { 0 } + 8 * wilds
            }
            _ => {
                let higher = i32::from(self.replies.above[group.family][group.high]);
                let pressure = 9 * higher.min(6) + 2 * higher;
                // Attaching kings or high pairs to a low triple consumes a
                // potential recapture. A low pair is cheaper to carry.
                let side = if p.kind == "full" {
                    let pair = strength(p.cards[3], self.level);
                    match pair {
                        16.. => 96,
                        15 => 56,
                        13..=14 => 26,
                        _ => 0,
                    }
                } else {
                    0
                };
                let loose = match p.kind.as_str() {
                    "single" => 18 + 8 * (12 - high).max(0) + if high <= 10 { 50 } else { 0 },
                    "pair" => 18 + 3 * (11 - high).max(0) + if high <= 10 { 44 } else { 0 },
                    _ => 0,
                };
                let wild_cost =
                    if matches!(p.kind.as_str(), "single" | "pair" | "triple") && high == 15 {
                        0
                    } else {
                        24 * wilds
                    };
                58 + pressure + loose + side + wild_cost
            }
        };
        // Per-card offsets are constant over any complete cover. They keep
        // edge weights nonnegative for the dynamic program's lower bounds.
        let priority = match self.mode {
            "fewest" => GROUP_PRIORITY,
            "control" => 75 * (n - 4 * i32::from(group.power())),
            _ => 0,
        };
        100 * n + burden + priority
    }

    // A high play can recover a lead only when an intervening same-type
    // answer is possible. Pair each stopper at most once. A bomb can
    // rescue any one remaining lead, regardless of its family.
    pub(super) fn uncovered(&self, groups: impl Iterator<Item = Group>) -> i32 {
        let mut ranks = [[0_u8; 27]; ORDINARY];
        let mut len = [0; ORDINARY];
        let mut powers = 0;
        for g in groups.chain(self.locked.iter().copied()) {
            if g.power() {
                powers += 1;
            } else if len[g.family] < 27 {
                ranks[g.family][len[g.family]] = g.high as u8;
                len[g.family] += 1;
            }
        }
        let mut penalty = 0;
        let mut weak = 0;
        for (f, row) in ranks.iter_mut().enumerate() {
            let mut end = len[f];
            if end == 0 {
                continue;
            }
            row[..end].sort_unstable();
            let higher = self.replies.above[f];
            let mut start = 0;
            while start < end {
                let low = usize::from(row[start]);
                start += 1;
                let risk = i32::from(higher[low]);
                if risk == 0 {
                    break;
                }
                let high = usize::from(row[end - 1]);
                let between = if high > low {
                    i32::from(higher[low] - higher[high - 1])
                } else {
                    0
                };
                if between * 2 >= risk {
                    penalty -= 40 * between / risk;
                    end -= 1;
                } else if risk >= 3 {
                    weak += 1;
                }
            }
        }
        let free = (weak - powers - 1).max(0);
        // The last group can simply go out. Multiple leads with no way
        // back are a liability even if the raw group count is small.
        penalty + 14 * free + 8 * (free - 2).max(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::moves;
    use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

    #[test]
    fn remaining_answer_ranges_match_direct_enumeration() {
        let mut rng = StdRng::seed_from_u64(54899);
        for level in 2..=14 {
            for n in [4, 5, 6, 9, 12, 16] {
                let mut rest: Vec<u8> = (0..108).filter(|&c| !wild(c, level)).collect();
                rest.shuffle(&mut rng);
                rest.truncate(n);
                for extra in 0..=2 {
                    if extra > 0 {
                        rest.push(4 * (level - 2) + 2 + (extra - 1) * 54);
                    }
                    let known = (0..108)
                        .filter(|c| !rest.contains(c))
                        .fold(0, |m, c| m | (1_u128 << c));
                    let replies = Replies::new(known, level);
                    let mut legal = [[false; 18]; ORDINARY];
                    for play in moves(&rest, level) {
                        let group = Group::new(&play);
                        if !group.power() {
                            legal[group.family][group.high] = true;
                        }
                    }
                    for (f, tops) in legal.iter().enumerate() {
                        for h in 2..=17 {
                            let count = tops[h + 1..].iter().filter(|&&x| x).count();
                            assert_eq!(
                                replies.above[f][h] as usize, count,
                                "{} over {h} at {level} in {rest:?}",
                                FAMILY[f]
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn recaptures_require_an_intermediate_rank_and_a_matching_type() {
        let cards = [4, 5, 8, 9, 48, 49];
        let gone: Vec<_> = (0..108).filter(|c| !cards.contains(c)).collect();
        let low = Group::new(&resolve(&[4, 5], 2)[0]);
        let high = Group::new(&resolve(&[48, 49], 2)[0]);
        let s = Strategy::new(&[4, 5, 48, 49], 2, "balanced", &gone, &[]);
        assert!(s.uncovered([low, high].into_iter()) < 0);
        let single = Group::new(&resolve(&[48], 2)[0]);
        assert_eq!(s.uncovered([low, single].into_iter()), 0);
        let pinned = Strategy::new(&[4, 5], 2, "balanced", &gone, &[vec![48, 49]]);
        assert_eq!(
            s.uncovered([low, high].into_iter()),
            pinned.uncovered([low].into_iter())
        );
        let no_answer = Strategy::new(&cards, 2, "balanced", &gone, &[]);
        assert_eq!(no_answer.uncovered([low, high].into_iter()), 0);
    }
}
