//! Compare many holdings on the same five-card board. Table indices
//! are 13 rank bits, independent of the order suits were dealt in.

/// A validated final board in the same card encoding as [crate::hand_rank].
#[derive(Clone, Copy, Debug)]
pub struct ShowdownBoard(u64);

/// Ordinal for a seven-card showdown. Only ordering and equality are meaningful.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct ShowdownRank(u32);

const RANKS: u16 = 0x1fff;
const PRESENT: u64 = 0x1fff_1fff_1fff_1fff;
const CATEGORY: u32 = 1 << 26;

// Four 16-bit lanes, each containing the count and the set of ranks
// for one suit. Adding distinct cards cannot overflow a lane.
const CARDS: [u64; 52] = {
    let mut cards = [0; 52];
    let mut i = 0;
    while i < 52 {
        cards[i] = ((1 << 13) + (1 << (i / 4))) << (16 * (i % 4));
        i += 1;
    }
    cards
};

const fn top(bits: u16) -> u16 {
    1 << (15 - bits.leading_zeros())
}

const fn best(mut bits: u16, n: u32) -> u16 {
    while bits.count_ones() > n {
        bits &= bits - 1;
    }
    bits
}

#[derive(Clone, Copy)]
struct Masks {
    straight: u16,
    five: u16,
    three: u16,
    two: u16,
}

static MASKS: [Masks; 8192] = {
    let mut masks = [Masks {
        straight: 0,
        five: 0,
        three: 0,
        two: 0,
    }; 8192];
    let mut m = 0_u16;
    while m <= RANKS {
        let runs = m & (m << 1) & (m << 2) & (m << 3) & (m << 4);
        let straight = if runs != 0 {
            top(runs)
        } else if m & 0x100f == 0x100f {
            8 // Five-high wheel
        } else {
            0
        };
        masks[m as usize] = Masks {
            straight,
            five: best(m, 5),
            three: best(m, 3),
            two: best(m, 2),
        };
        m += 1;
    }
    masks
};

impl ShowdownBoard {
    /// Reject duplicates and out-of-deck values.
    #[inline]
    pub fn new(board: [u8; 5]) -> Option<Self> {
        let mut used = 0;
        for card in board {
            let bits = *CARDS.get(card as usize)?;
            if used & bits & PRESENT != 0 {
                return None;
            }
            used += bits;
        }
        Some(Self(used))
    }

    /// Reject a holding that contains any repeated or invalid card.
    #[inline]
    pub fn rank(self, [a, b]: [u8; 2]) -> Option<ShowdownRank> {
        let x = *CARDS.get(a as usize)?;
        let y = *CARDS.get(b as usize)?;
        if a == b || self.0 & (x | y) & PRESENT != 0 {
            return None;
        }
        Some(order(self.0 + x + y))
    }
}

// The high thirteen bits within each category hold the primary rank(s).
// For equal-length sets of kickers, unsigned mask order is lexicographic.
#[inline]
fn key(category: u32, primary: u16, rest: u16) -> ShowdownRank {
    ShowdownRank(category * CATEGORY + (u32::from(primary) << 13) + u32::from(rest))
}

#[inline]
fn order(x: u64) -> ShowdownRank {
    // 101, 110, 111 in the count field. Five suited cards leave
    // insufficient cards for a second flush, full house or quads.
    let flush = x & ((x << 1) | (x << 2)) & 0x8000_8000_8000_8000;
    if flush != 0 {
        let suit = (x >> (flush.trailing_zeros() - 15)) as u16 & RANKS;
        let m = &MASKS[suit as usize];
        return if m.straight != 0 {
            key(8, 0, m.straight)
        } else {
            key(5, 0, m.five)
        };
    }
    let a = x as u16 & RANKS;
    let b = (x >> 16) as u16 & RANKS;
    let c = (x >> 32) as u16 & RANKS;
    let d = (x >> 48) as u16 & RANKS;
    let (u, v, ab, cd) = (a | b, c | d, a & b, c & d);
    let ranks = u | v;
    let distinct = &MASKS[ranks as usize];
    // A straight needs five distinct ranks. Quads and full houses
    // leave at most four in a seven-card hand.
    if distinct.straight != 0 {
        return key(4, 0, distinct.straight);
    }
    let pairs = ab | cd | (u & v);
    if pairs == 0 {
        return key(0, 0, distinct.five);
    }
    let trips = (ab & v) | (cd & u);
    if trips != 0 {
        let high = top(trips);
        if ab & cd != 0 {
            let quads = ab & cd;
            return key(7, quads, top(ranks ^ quads));
        }
        if pairs != high {
            return key(6, high, top(pairs ^ high));
        }
        return key(3, high, MASKS[(ranks ^ high) as usize].two);
    }
    if pairs.is_power_of_two() {
        return key(1, pairs, MASKS[(ranks ^ pairs) as usize].three);
    }
    let two = MASKS[pairs as usize].two;
    key(2, two, top(ranks ^ two))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hand_rank;
    use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

    fn compare(cards: [u8; 7], board: ShowdownBoard) -> u8 {
        let [cat, a, b, c, d, e] = hand_rank(&cards).unwrap();
        let bit = |r: u8| 1_u16 << (r - 2);
        let (primary, rest) = match cat {
            0 | 5 => (0, bit(a) | bit(b) | bit(c) | bit(d) | bit(e)),
            1 => (bit(a), bit(b) | bit(c) | bit(d)),
            2 => (bit(a) | bit(b), bit(c)),
            3 => (bit(a), bit(b) | bit(c)),
            4 | 8 => (0, bit(a)),
            6 | 7 => (bit(a), bit(b)),
            _ => unreachable!(),
        };
        let rank = board.rank([cards[5], cards[6]]).unwrap();
        assert_eq!(rank, key(cat.into(), primary, rest), "{cards:?}");
        cat
    }

    #[test]
    fn validation_and_random_partitions() {
        assert!(ShowdownBoard::new([2, 3, 0, 1, 2]).is_none());
        assert!(ShowdownBoard::new([0, 1, 2, 3, 52]).is_none());
        let board = ShowdownBoard::new([0, 1, 2, 3, 4]).unwrap();
        for hole in [[1, 7], [7, 4], [6, 6], [255, 7], [7, 52]] {
            assert!(board.rank(hole).is_none());
        }
        let mut rng = StdRng::seed_from_u64(48);
        let mut deck: Vec<u8> = (0..52).collect();
        for _ in 0..10_000 {
            let (cards, _) = deck.partial_shuffle(&mut rng, 7);
            compare(
                cards.try_into().unwrap(),
                ShowdownBoard::new(cards[..5].try_into().unwrap()).unwrap(),
            );
        }
    }

    #[test]
    #[ignore = "enumerates every seven-card hand"]
    fn all_seven_card_showdowns() {
        let mut counts = [0_u64; 9];
        for a in 0..46 {
            for b in a + 1..47 {
                for c in b + 1..48 {
                    for d in c + 1..49 {
                        for e in d + 1..50 {
                            let board = ShowdownBoard::new([a, b, c, d, e]).unwrap();
                            for f in e + 1..51 {
                                for g in f + 1..52 {
                                    counts[compare([a, b, c, d, e, f, g], board) as usize] += 1;
                                }
                            }
                        }
                    }
                }
            }
        }
        assert_eq!(
            counts,
            [
                23_294_460, 58_627_800, 31_433_400, 6_461_620, 6_180_020, 4_047_644, 3_473_184,
                224_848, 41_584
            ]
        );
    }
}
