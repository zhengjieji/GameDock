//! Rank and suit masks for a single hold'em showdown. No lookup tables or heap.

pub(crate) fn notation(id: u8) -> String {
    let rank = b"23456789TJQKA"[usize::from(id / 4)];
    let suit = b"cdhs"[usize::from(id % 4)];
    format!("{}{}", char::from(rank), char::from(suit))
}

fn high(mask: u16) -> u8 {
    debug_assert_ne!(mask, 0);
    15 - mask.leading_zeros() as u8
}

fn straight(mask: u16) -> Option<u8> {
    // Map aces to both the low and high ends for a wheel.
    let m = mask | ((mask >> 13) & 2);
    let runs = m & (m << 1) & (m << 2) & (m << 3) & (m << 4);
    (runs != 0).then(|| high(runs))
}

fn kickers(mut mask: u16, out: &mut [u8]) {
    for slot in out {
        *slot = high(mask);
        mask &= !(1 << *slot);
    }
}

/// Return the best five-card rank as a lexicographically comparable array.
///
/// Encode cards as rank * 4 + suit, using ranks 23456789TJQKA and suits cdhs.
/// The first byte ranks high card (0) through straight flush (8), then come
/// tiebreakers from 2 to 14 and zero padding. Invalid hands return None.
pub fn hand_rank(cards: &[u8]) -> Option<[u8; 6]> {
    if !(5..=7).contains(&cards.len()) {
        return None;
    }
    let mut suits = [0_u16; 4];
    let (mut ranks, mut pairs, mut trips, mut quads) = (0, 0, 0, 0);
    for &card in cards {
        if card >= 52 {
            return None;
        }
        let suit = &mut suits[usize::from(card % 4)];
        let bit = 1_u16 << (card / 4 + 2);
        if *suit & bit != 0 {
            return None;
        }
        *suit |= bit;
        quads |= trips & bit;
        trips |= pairs & bit;
        pairs |= ranks & bit;
        ranks |= bit;
    }

    // At most one suit can contain five or more of the seven cards.
    let flush = suits.into_iter().find(|s| s.count_ones() >= 5);
    if let Some(h) = flush.and_then(straight) {
        return Some([8, h, 0, 0, 0, 0]);
    }
    if quads != 0 {
        return Some([7, high(quads), high(ranks ^ quads), 0, 0, 0]);
    }
    if trips != 0 {
        let top = high(trips);
        let rest = pairs & !(1 << top);
        if rest != 0 {
            return Some([6, top, high(rest), 0, 0, 0]);
        }
    }
    let mut out = [0; 6];
    if let Some(s) = flush {
        out[0] = 5;
        kickers(s, &mut out[1..]);
    } else if let Some(h) = straight(ranks) {
        out = [4, h, 0, 0, 0, 0];
    } else if trips != 0 {
        out = [3, high(trips), 0, 0, 0, 0];
        kickers(ranks ^ trips, &mut out[2..4]);
    } else if pairs.count_ones() >= 2 {
        let top = high(pairs);
        let second = high(pairs ^ (1 << top));
        let other = ranks ^ (1 << top) ^ (1 << second);
        out = [2, top, second, high(other), 0, 0];
    } else if pairs != 0 {
        out[0] = 1;
        out[1] = high(pairs);
        kickers(ranks ^ pairs, &mut out[2..5]);
    } else {
        kickers(ranks, &mut out[1..]);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

    fn rank(text: &str) -> [u8; 6] {
        let cards: Vec<_> = text
            .split_whitespace()
            .map(|s| (0..52).find(|&c| notation(c) == s).unwrap())
            .collect();
        hand_rank(&cards).unwrap()
    }

    #[test]
    fn cards_and_tiebreaks() {
        assert_eq!(notation(51), "As");
        assert_eq!(notation(0), "2c");
        assert_eq!(hand_rank(&[1, 2, 3, 4, 4]), None);
        assert_eq!(hand_rank(&[1, 2, 3, 4, 52]), None);
        assert_eq!(hand_rank(&[1, 2, 3, 4]), None);
        assert_eq!(rank("As 2s 3s 4s 5s 6d 7c"), [8, 5, 0, 0, 0, 0]);
        assert_eq!(rank("7c 7d 7h 7s As 8c Ah"), [7, 7, 14, 0, 0, 0]);
        assert_eq!(rank("Kc Kd Kh Ac Ad Ah 2c"), [6, 14, 13, 0, 0, 0]);
        assert_eq!(rank("As 2s 4s 6s 8s Ks Ah"), [5, 14, 13, 8, 6, 4]);
        assert_eq!(rank("Ah 2c 3s 4s 5d"), [4, 5, 0, 0, 0, 0]);
        assert_eq!(rank("Ts Th Tc 6s 4c Qh Ac"), [3, 10, 14, 12, 0, 0]);
        assert_eq!(rank("As Ad Qs Qd Ts Td 3h"), [2, 14, 12, 10, 0, 0]);
        assert_eq!(rank("2s 2h 4s 8c Kd Ah 5h"), [1, 2, 14, 13, 8, 0]);
        assert_eq!(rank("2s 3h 4s 8c Kd 7h 5h"), [0, 13, 8, 7, 5, 4]);
    }

    #[test]
    fn direct_evaluation_matches_best_of_21_subsets() {
        let mut rng = StdRng::seed_from_u64(42);
        let mut deck: Vec<u8> = (0..52).collect();
        for _ in 0..2500 {
            deck.shuffle(&mut rng);
            let mut best = None;
            for a in 0..6 {
                for b in (a + 1)..7 {
                    let mut five = [0; 5];
                    let mut i = 0;
                    for (j, &c) in deck[..7].iter().enumerate() {
                        if j != a && j != b {
                            five[i] = c;
                            i += 1;
                        }
                    }
                    best = best.max(hand_rank(&five));
                }
            }
            assert_eq!(hand_rank(&deck[..7]), best);
        }
    }

    #[test]
    fn all_five_card_category_counts() {
        let mut counts = [0_u32; 9];
        for a in 0..48 {
            for b in a + 1..49 {
                for c in b + 1..50 {
                    for d in c + 1..51 {
                        for e in d + 1..52 {
                            let category = hand_rank(&[a, b, c, d, e]).unwrap()[0];
                            counts[usize::from(category)] += 1;
                        }
                    }
                }
            }
        }
        assert_eq!(
            counts,
            [1_302_540, 1_098_240, 123_552, 54_912, 10_200, 5_108, 3_744, 624, 40]
        );
    }
}
