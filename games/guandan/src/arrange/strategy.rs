//! Structural preferences tie together plays in the same complete cover.
//! Unknown cards bound possible answers. They do not tell us which player
//! has them, or give a probability of taking a trick.
use super::GROUP_PRIORITY;
use crate::cards::{rank, resolve, strength, wild, Play};

const RECOVERY: i32 = 40;
const LOOSE_COST: i32 = 48;
pub(super) const MAX_DISCOUNT: i32 = 13 * RECOVERY + 2 * LOOSE_COST;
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
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub(crate) struct Replies {
    above: [[u8; 18]; ORDINARY],
    power: (u8, u8),
    // Highest trump that spends the entire hand, not necessarily the
    // highest trump the player can play. Used only for a single seat.
    exit_power: (u8, u8),
}

impl Replies {
    fn new(known: u128, level: u8) -> Self {
        Self::for_seat(!known, 0, level, 10)
    }

    // A return, tribute or revealed joker occupies a slot until it is
    // played. A candidate must fit both the remaining deck and this
    // seat's free slots. Wilds can cover ordinary faces but never jokers.
    pub(crate) fn for_seat(range: u128, held: u128, level: u8, capacity: usize) -> Self {
        if capacity == 0 {
            return Self::default();
        }
        let slots = capacity.saturating_sub(held.count_ones() as usize).min(10) as u8;
        let mut ranks = [0_u8; 17];
        let mut fixed = [0_u8; 17];
        let mut suits = [0_u8; 17];
        let mut fixed_suits = [0_u8; 17];
        let mut wilds = 0;
        let mut held_wilds = 0;
        for c in 0..108 {
            let bit = 1_u128 << c;
            if range & bit == 0 {
                continue;
            }
            if wild(c, level) {
                wilds += 1;
                held_wilds += u8::from(held & bit != 0);
            } else {
                let r = usize::from(rank(c));
                ranks[r] += 1;
                suits[r] |= 1 << (c % 54 % 4);
                if held & bit != 0 {
                    fixed[r] += 1;
                    fixed_suits[r] |= 1 << (c % 54 % 4);
                }
            }
        }
        let mut power = if fixed[15] + fixed[16] + slots >= 4 && ranks[15] == 2 && ranks[16] == 2 {
            (u8::MAX, 17)
        } else {
            (0, 0)
        };
        let mut exit_power = if capacity == 4 { power } else { (0, 0) };
        let mut possible = [[false; 18]; ORDINARY];
        for r in 2..=16 {
            let high = match r {
                15 | 16 => r + 1,
                _ if r == level as usize => 15,
                _ => r,
            };
            let extra = if r <= 14 { wilds } else { 0 };
            let usable = fixed[r] + if r <= 14 { held_wilds } else { 0 };
            let size = (ranks[r] + extra).min(slots + usable);
            if size >= 4 {
                power = power.max((2 * size, high as u8));
                if size as usize == capacity {
                    exit_power = exit_power.max((2 * size, high as u8));
                }
            }
            let natural = high == 15 || (ranks[r] > 0 && slots + fixed[r] > 0);
            possible[0][high] = size >= 1 && natural;
            possible[1][high] = size >= 2 && natural;
            possible[2][high] = size >= 3;
            let need = 3_u8.saturating_sub(ranks[r]);
            possible[3][high] = capacity >= 5
                && possible[2][high]
                && (2..=16).any(|k| {
                    if k == r || ranks[k] + if k <= 14 { wilds - need } else { 0 } < 2 {
                        return false;
                    }
                    let triple = 3_u8.saturating_sub(fixed[r]);
                    let pair = 2_u8.saturating_sub(fixed[k]);
                    if k <= 14 {
                        triple + pair <= slots + held_wilds
                    } else {
                        triple.saturating_sub(held_wilds) + pair <= slots
                    }
                });
        }
        for (family, length, copies) in [(4, 5, 1_u8), (5, 3, 2), (6, 2, 3)] {
            if capacity < length * usize::from(copies) {
                continue;
            }
            for high in length..=14 {
                let mut need = 0;
                let mut missing = 0;
                let mut colors = 0_u8;
                let mut forced_colors = 0_u8;
                let mut faces = [0_u8; 4];
                let mut fixed_faces = [0_u8; 4];
                for i in high + 1 - length..=high {
                    let r = if i == 1 { 14 } else { i };
                    need += copies.saturating_sub(ranks[r]);
                    missing += copies.saturating_sub(fixed[r]);
                    if family == 4 {
                        colors |= suits[r];
                        forced_colors |= if fixed[r] > 0 {
                            fixed_suits[r]
                        } else {
                            suits[r]
                        };
                        for (suit, count) in faces.iter_mut().enumerate() {
                            *count += (suits[r] >> suit) & 1;
                            fixed_faces[suit] += (fixed_suits[r] >> suit) & 1;
                        }
                    }
                }
                if need > wilds || missing > slots + held_wilds {
                    continue;
                }
                if family == 4
                    && (0..4)
                        .any(|s| faces[s] + wilds >= 5 && fixed_faces[s] + slots + held_wilds >= 5)
                {
                    power = power.max((11, high as u8));
                    if capacity == 5 {
                        exit_power = exit_power.max((11, high as u8));
                    }
                }
                // With no spare slot we cannot swap a held card for a
                // different suit. A wild can declare either interpretation.
                let colors = if missing < slots {
                    colors
                } else {
                    forced_colors
                };
                possible[family][high] =
                    family != 4 || (wilds > 0 && slots + held_wilds > 0) || colors.count_ones() > 1;
            }
        }
        let mut above = [[0; 18]; ORDINARY];
        for (row, available) in above.iter_mut().zip(possible) {
            for h in (0..17).rev() {
                row[h] = row[h + 1] + u8::from(available[h + 1]);
            }
        }
        Self {
            above,
            power,
            exit_power,
        }
    }

    // Union the distinct answering ranks, never the cards. Two opponents
    // who can each play one joker cannot combine them into a pair.
    pub(crate) fn together(mut self, other: Self) -> Self {
        if self == other {
            return self;
        }
        for (row, rhs) in self.above.iter_mut().zip(other.above) {
            let lhs = *row;
            for i in (0..17).rev() {
                row[i] = row[i + 1] + u8::from(lhs[i] > lhs[i + 1] || rhs[i] > rhs[i + 1]);
            }
        }
        self.power = self.power.max(other.power);
        self.exit_power = self.exit_power.max(other.exit_power);
        self
    }

    pub(crate) fn exits_with_power(&self, lead: Option<&Play>) -> bool {
        self.exit_power.0 > 0 && lead.is_none_or(|p| self.exit_power > (p.tier(), p.high))
    }

    pub(crate) fn higher(&self, family: usize, high: u8) -> bool {
        self.above[family][usize::from(high)] != 0
    }

    pub(crate) fn recover(&self, family: usize, lead: u8, reply: u8) -> bool {
        // Match the rack's half-coverage rule. A rank tied with our
        // planned reply prevents recapture just like a higher one.
        let possible = self.above[family][usize::from(lead)];
        reply > lead && possible > 0 && possible >= 2 * self.above[family][usize::from(reply - 1)]
    }

    pub(crate) fn secure(&self, p: &Play) -> bool {
        if p.tier() == 0 {
            let group = Group::new(p);
            return self.power.0 == 0 && self.above[group.family][group.high] == 0;
        }
        (p.tier(), p.high) >= self.power
    }
}

pub(super) struct Strategy {
    pub(super) level: u8,
    pub(super) mode: &'static str,
    pub(super) replies: Replies,
    pub(super) locked: Vec<Play>,
    pub(super) unresolved: bool,
}

impl Strategy {
    pub(super) fn new(
        hand: &[u8],
        level: u8,
        mode: &str,
        played: &[u8],
        locked: &[Vec<u8>],
    ) -> Self {
        Self::declared(hand, level, mode, played, locked, &[])
            .expect("unlabelled piles need no declaration validation")
    }

    pub(super) fn declared(
        hand: &[u8],
        level: u8,
        mode: &str,
        played: &[u8],
        locked: &[Vec<u8>],
        declarations: &[Option<(String, u8)>],
    ) -> Result<Self, String> {
        if !declarations.is_empty() && declarations.len() != locked.len() {
            return Err("请为每组锁定的牌选择牌型".into());
        }
        let mut pinned = Vec::new();
        for (i, cards) in locked.iter().enumerate() {
            let mut choices = resolve(cards, level).into_iter();
            if let Some(Some((kind, high))) = declarations.get(i) {
                let play = choices
                    .find(|p| p.kind == *kind && p.high == *high)
                    .ok_or_else(|| format!("锁定的第 {} 组牌与所选牌型不符", i + 1))?;
                pinned.push(play);
            } else if let Some(default) = choices.next() {
                pinned.push(default);
            }
            // A manual pile with no legal declaration is still known,
            // but cannot contribute a stopper or a recovery.
        }
        let unresolved = pinned.len() != locked.len();
        Ok(Self::from_known(
            level,
            mode,
            hand.iter()
                .chain(played)
                .chain(locked.iter().flatten())
                .copied(),
            pinned,
            unresolved,
        ))
    }

    pub(super) fn from_known(
        level: u8,
        mode: &str,
        cards: impl Iterator<Item = u8>,
        locked: Vec<Play>,
        unresolved: bool,
    ) -> Self {
        let mut known = 0_u128;
        for id in cards {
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
            unresolved,
            locked,
        }
    }

    pub(super) fn secure(&self, p: &Play) -> bool {
        self.replies.secure(p)
    }

    pub(super) fn cost(&self, p: &Play) -> i32 {
        let group = Group::new(p);
        let high = i32::from(p.high);
        let n = p.cards.len() as i32;
        let wilds = p.wild_as.len() as i32;
        let burden = match p.kind.as_str() {
            "kings" => -340,
            "flush" => -265 - 2 * high + 16 * wilds,
            "bomb" => {
                // Six cards cross the straight-flush boundary. Keep a large
                // bomb together unless explicitly optimizing for more stops.
                -99 - 2 * high - 14 * (n - 4) - if n >= 6 { 130 } else { 0 } + 8 * wilds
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
                    "single" => 42 + 9 * (12 - high).max(0) + if high <= 10 { 72 } else { 0 },
                    "pair" => 20 + 3 * (11 - high).max(0) + if high <= 10 { 66 } else { 0 },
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
            "control" => {
                84 * (n - 4 * i32::from(group.power()))
                    - if p.kind == "flush" && wilds == 0 {
                        72
                    } else {
                        0
                    }
            }
            // A small bomb can justify one more ordinary group. Count a
            // six-card bomb as at least as valuable as a flush. A low loose
            // group or attaching an independent level/joker pair to a
            // triple costs another tempo. Re-evaluate this in the cover:
            // an extra small lead may not have a corresponding return.
            "balanced" => match p.kind.as_str() {
                "bomb" if n < 6 => -36,
                "flush" if wilds > 0 => -60,
                "flush" => -72,
                _ if group.power() => -96,
                "single" | "pair" if high <= 10 => 48 + LOOSE_COST,
                "full" if strength(p.cards[3], self.level) >= 15 => 96,
                _ => 48,
            },
            _ => 0,
        };
        125 * n + burden + priority
    }

    pub(super) fn uncovered(&self, groups: impl Iterator<Item = Group>) -> i32 {
        self.match_replies(groups, |_, _, _, _| {})
    }

    // The optimizer and the hand comparison must agree on the actual pairs.
    // Indices refer to the supplied groups followed by the legal pinned plays.
    pub(super) fn match_replies(
        &self,
        groups: impl Iterator<Item = Group>,
        mut record: impl FnMut(usize, usize, usize, usize),
    ) -> i32 {
        let mut ranks = [[(0_u8, 0_usize); 28]; ORDINARY];
        let mut len = [0; ORDINARY];
        let mut powers = 0;
        for (i, g) in groups.chain(self.locked.iter().map(Group::new)).enumerate() {
            if g.power() {
                powers += 1;
            } else if len[g.family] < 28 {
                ranks[g.family][len[g.family]] = (g.high as u8, i);
                len[g.family] += 1;
            }
        }
        let mut penalty = 0;
        let mut weak = 0;
        let mut loose = 0;
        for (f, row) in ranks.iter_mut().enumerate() {
            let n = len[f];
            if n == 0 {
                continue;
            }
            row[..n].sort_unstable();
            let higher = &self.replies.above[f];
            let risk = |i: usize| higher[usize::from(row[i].0)];
            // A tie with our planned reply also stops us from recovering.
            let missed = |i: usize| higher[usize::from(row[i].0) - 1];
            // Match the greatest number of disjoint pairs covering at least
            // half the possible answering ranks. For k pairs, lowering any lead
            // or raising any reply preserves eligibility. Hence it suffices to
            // test the k lowest against the k highest, in ascending order.
            // Spending the strongest reply on the lowest lead can strand a
            // second lead that only the strongest reply could cover.
            let pairs = (1..=n / 2)
                .rev()
                .find(|&k| (0..k).all(|i| risk(i) > 0 && risk(i) >= 2 * missed(n - k + i)))
                .unwrap_or(0);
            let mut best_return = 0;
            for i in 0..pairs {
                let j = n - pairs + i;
                let possible = risk(i);
                let covered = possible - missed(j);
                penalty -= RECOVERY * i32::from(covered) / i32::from(possible);
                // Refund at most one loose lead in each family. Repeated
                // leads in the same family expose the hand even when the
                // replies are disjoint. This measures ranks, not odds.
                if self.mode == "balanced"
                    && f <= 1
                    && row[i].0 <= 10
                    && 5 * covered >= 4 * possible
                {
                    best_return =
                        best_return.max(LOOSE_COST * i32::from(covered) / i32::from(possible));
                }
                record(row[i].1, row[j].1, covered as usize, possible as usize);
            }
            penalty -= best_return;
            if f <= 1 {
                loose += (pairs..n - pairs)
                    .filter(|&i| row[i].0 <= 10 && risk(i) >= 3)
                    .count() as i32;
            }
            weak += (pairs..n - pairs).filter(|&i| risk(i) >= 3).count() as i32;
        }
        let free = (weak - powers - 1).max(0);
        // The last group can simply go out. Multiple leads with no way
        // back are a liability even if the raw group count is small.
        if self.mode == "balanced" {
            penalty += LOOSE_COST * ((loose - 1).max(0) + (len[0] as i32 - 4).max(0));
        }
        penalty + 14 * free + 8 * (free - 2).max(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::moves;
    use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

    #[test]
    fn seat_bounds_match_every_subset_of_the_available_slots() {
        let mut rng = StdRng::seed_from_u64(67_004);
        let mut deck: Vec<u8> = (0..108).collect();
        let mask = |cards: &[u8]| cards.iter().fold(0, |m, c| m | (1u128 << c));
        let cases: &[&[u8]] = &[
            &[53, 107, 52, 106, 4, 5, 6, 7, 2, 56],
            &[0, 4, 8, 12, 16, 20, 24, 25, 14, 56],
            &[4, 5, 6, 8, 9, 10, 12, 13, 2, 56],
            &[4, 5, 6, 7, 58, 59, 60, 61, 2, 56],
        ];
        let mut checks = 0;
        for i in 0..72 {
            deck.shuffle(&mut rng);
            let level = if i < 40 { 2 } else { 2 + i % 13 };
            let mut pool = if i < 40 {
                cases[i as usize % cases.len()].to_vec()
            } else {
                deck[..10].to_vec()
            };
            pool.shuffle(&mut rng);
            for held in [0, 1, 2, 4, 6] {
                let free = pool.len() - held;
                let mut expected = [Replies::default(); 11];
                let mut ordinary = [[[false; 18]; ORDINARY]; 11];
                for set in 0..(1usize << free) {
                    let mut hand = pool[..held].to_vec();
                    hand.extend(
                        (0..free)
                            .filter(|&r| set & (1 << r) != 0)
                            .map(|r| pool[held + r]),
                    );
                    let size = hand.len();
                    for play in moves(&hand, level) {
                        if play.tier() != 0 {
                            let power = (play.tier(), play.high);
                            expected[size].power = expected[size].power.max(power);
                            if size == play.cards.len() {
                                expected[size].exit_power = expected[size].exit_power.max(power);
                            }
                        } else {
                            let g = Group::new(&play);
                            ordinary[size][g.family][g.high] = true;
                        }
                    }
                }
                for size in held..=pool.len() {
                    for (row, allowed) in expected[size].above.iter_mut().zip(ordinary[size]) {
                        for h in (0..17).rev() {
                            row[h] = row[h + 1] + u8::from(allowed[h + 1]);
                        }
                    }
                    let actual = Replies::for_seat(mask(&pool), mask(&pool[..held]), level, size);
                    assert_eq!(
                        actual, expected[size],
                        "level {level} pool {pool:?} held {held} size {size}"
                    );
                    checks += 1;
                }
            }
        }
        assert_eq!(checks, 3024);
    }

    #[test]
    fn security_matches_direct_enumeration_including_all_powers() {
        use crate::cards::beats;
        let mut rng = StdRng::seed_from_u64(39045);
        let mut deck: Vec<u8> = (0..108).collect();
        for level in 2..=14 {
            for outside in [0, 3, 5, 8, 12, 18, 26] {
                deck.shuffle(&mut rng);
                let known = deck[outside..].iter().fold(0, |m, c| m | (1_u128 << c));
                let replies = Replies::new(known, level);
                let answers = moves(&deck[..outside], level);
                for p in moves(&deck[outside..outside + 19], level) {
                    assert_eq!(
                        replies.secure(&p),
                        answers.iter().all(|a| !beats(a, &p)),
                        "lead {p:?} at {level} against {:?}",
                        &deck[..outside]
                    );
                }
            }
        }
        let cases: &[(&[u8], &[u8])] = &[
            // The wildcard fills a gap in a higher same-suit run.
            (&[4, 8, 12, 16, 20], &[9, 13, 17, 25, 2]),
            // An ace-low flush also beats an ordinary five-card bomb.
            (&[24, 25, 26, 27, 78], &[48, 0, 4, 8, 12]),
            // A six-card bomb beats a flush, even with a wildcard.
            (&[32, 36, 40, 44, 48], &[4, 5, 6, 7, 58, 2]),
            // Four jokers beat even the longest bomb.
            (&[4, 5, 6, 7, 58, 59, 60, 61, 2, 56], &[52, 53, 106, 107]),
            (&[53], &[12, 13, 14, 15]),
        ];
        for &(ours, outside) in cases {
            let known = (0..108)
                .filter(|c| !outside.contains(c))
                .fold(0, |m, c| m | (1_u128 << c));
            assert!(!Replies::new(known, 2).secure(&resolve(ours, 2)[0]));
        }
    }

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

    #[test]
    fn disjoint_pairs_match_exhaustive_search_in_every_family() {
        // Branch independently on leaving the first group unmatched or
        // pairing it with each unused group. No ordering assumption here.
        fn brute(row: &[u8; 18], cards: &[Group], mask: usize) -> usize {
            if mask == 0 {
                return 0;
            }
            let i = mask.trailing_zeros() as usize;
            let rest = mask ^ (1 << i);
            let mut best = brute(row, cards, rest);
            for j in i + 1..cards.len() {
                if rest & (1 << j) == 0 {
                    continue;
                }
                let low = cards[i].high.min(cards[j].high);
                let high = cards[i].high.max(cards[j].high);
                if low == high || row[low] == 0 {
                    continue;
                }
                let wins = (low + 1..high).filter(|&h| row[h - 1] > row[h]).count();
                if 2 * wins >= usize::from(row[low]) {
                    best = best.max(1 + brute(row, cards, rest ^ (1 << j)));
                }
            }
            best
        }
        let mut rng = StdRng::seed_from_u64(7218);
        let mut deck: Vec<_> = (0..108).collect();
        for seen in [0, 34, 64, 92, 104] {
            deck.shuffle(&mut rng);
            let strategy = Strategy::new(&[], 7, "balanced", &deck[..seen], &[]);
            for family in 0..ORDINARY {
                let row = &strategy.replies.above[family];
                for _ in 0..16 {
                    let mut ranks: Vec<_> = (2..=17).chain(2..=17).collect();
                    ranks.shuffle(&mut rng);
                    let cards: Vec<_> = ranks
                        .into_iter()
                        .take(8)
                        .map(|high| Group { family, high })
                        .collect();
                    let mut used = 0usize;
                    strategy.match_replies(cards.iter().copied(), |i, j, covered, possible| {
                        let pair = (1 << i) | (1 << j);
                        assert_eq!(used & pair, 0);
                        assert!(cards[i].high < cards[j].high);
                        assert!(covered > 0 && covered * 2 >= possible && covered <= possible);
                        used |= pair;
                    });
                    assert_eq!(used.count_ones() as usize / 2, brute(row, &cards, 0xff));
                }
            }
        }
    }
}
