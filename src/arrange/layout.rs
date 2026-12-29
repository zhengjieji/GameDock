//! A mode switch should not move cards between equivalent groups merely
//! because the searches found those groups in a different order.
use super::{rank, wild, Play};
use std::cmp::Reverse;

// Up to five flushes. Choose suits together so a flexible run cannot
// consume the only possible suit of a later run. Reserve natural faces
// only; the remaining hearts and natural ranks can be assigned in order.
fn suits(runs: &[&Play], level: u8, available: [u8; 52], out: &mut [u8]) -> bool {
    let Some((run, rest)) = runs.split_first() else {
        return true;
    };
    for suit in 0..4 {
        let mut next = available;
        let fits = run.cards.iter().filter(|&&id| !wild(id, level)).all(|&id| {
            let count = &mut next[(4 * (rank(id) - 2) + suit) as usize];
            if *count == 0 {
                return false;
            }
            *count -= 1;
            true
        });
        if fits && suits(rest, level, next, &mut out[1..]) {
            out[0] = suit;
            return true;
        }
    }
    false
}

// Swapping the pairs of different full houses does not change a
// comparison strength. Canonicalize these attachments so a second mode
// cannot appear to offer a different plan just by permuting the pairs.
// At most five full houses fit. A greedy assignment alone can leave the
// final pair on a triple of the same rank.
fn pair_order(triples: &[u8], sides: &mut [usize], highs: &[u8]) -> bool {
    let Some((first, rest)) = triples.split_first() else {
        return true;
    };
    for i in 0..sides.len() {
        if highs[sides[i]] == *first {
            continue;
        }
        sides[..=i].rotate_right(1);
        if pair_order(rest, &mut sides[1..], highs) {
            return true;
        }
        sides[..=i].rotate_left(1);
    }
    false
}

fn canonical_pairs(groups: &mut [Play], level: u8) {
    if groups.iter().filter(|p| p.kind == "full").count() < 2 {
        return;
    }
    let mut triples = Vec::new();
    let mut pairs = Vec::new();
    let mut highs = Vec::new();
    for g in groups.iter().filter(|p| p.kind == "full") {
        let side = &g.cards[3..];
        // A pair of two wilds needs no reassignment. Its exact named
        // declaration must remain attached to the original triple.
        if wild(side[0], level) {
            return;
        }
        let wilds = usize::from(wild(side[1], level));
        triples.push(g.high);
        highs.push(crate::cards::strength(side[0], level));
        pairs.push((
            [side[0], side[1]],
            g.wild_as[g.wild_as.len() - wilds..].to_vec(),
        ));
    }
    let mut order: Vec<_> = (0..pairs.len()).collect();
    order.sort_by_key(|&i| (Reverse(highs[i]), pairs[i].1.len()));
    if !pair_order(&triples, &mut order, &highs) {
        return;
    }
    for (g, i) in groups.iter_mut().filter(|p| p.kind == "full").zip(order) {
        g.wild_as
            .truncate(g.wild_as.len() - usize::from(wild(g.cards[4], level)));
        g.wild_as.append(&mut pairs[i].1);
        g.cards[3..].copy_from_slice(&pairs[i].0);
    }
}

pub(super) fn assign(hand: &[u8], groups: &mut [Play], level: u8) {
    let slot = |id| {
        if wild(id, level) {
            0
        } else {
            rank(id) as usize
        }
    };
    let mut ranks: [Vec<u8>; 17] = Default::default();
    let mut available = [0; 52];
    for &id in hand {
        ranks[slot(id)].push(id);
        if id % 54 < 52 && !wild(id, level) {
            available[(id % 54) as usize] += 1;
        }
    }
    for bucket in &mut ranks {
        bucket.sort_unstable_by_key(|id| Reverse((id % 54, *id)));
    }
    groups.sort_by_key(|p| {
        let power = match p.kind.as_str() {
            "kings" => 99,
            "flush" => 11,
            "bomb" => p.cards.len() * 2,
            _ => 0,
        };
        let mut shape = [0; 10];
        for (cell, &id) in shape.iter_mut().zip(&p.cards) {
            *cell = slot(id);
        }
        Reverse((power, p.cards.len(), p.high, shape))
    });
    canonical_pairs(groups, level);
    let runs: Vec<_> = groups.iter().filter(|p| p.kind == "flush").collect();
    let mut colors = [0; 5];
    assert!(suits(&runs, level, available, &mut colors));
    let mut colors = colors.into_iter();
    // Allocate the reserved suits first, including flushes below six-card
    // bombs in display order. All groups keep their original rank patterns.
    for flush in [true, false] {
        for p in groups.iter_mut().filter(|p| (p.kind == "flush") == flush) {
            let suit = if flush { colors.next().unwrap() } else { 0 };
            for id in &mut p.cards {
                let bucket = &mut ranks[slot(*id)];
                *id = if flush && !wild(*id, level) {
                    let pos = bucket.iter().rposition(|c| c % 54 % 4 == suit).unwrap();
                    bucket.remove(pos)
                } else {
                    bucket.pop().unwrap()
                };
            }
            if flush {
                for name in &mut p.wild_as {
                    name.truncate(1);
                    name.push(b"CDHS"[suit as usize] as char);
                }
            }
        }
    }
    // A natural straight dealt a single suit must be a flush. Each retry
    // adds at least one flush and there are at most five in the hand.
    let mut promoted = false;
    for p in groups
        .iter_mut()
        .filter(|p| p.kind == "straight" && p.wild_as.is_empty())
    {
        if p.cards.iter().all(|c| c % 54 % 4 == p.cards[0] % 54 % 4) {
            p.kind = "flush".into();
            promoted = true;
        }
    }
    if promoted {
        assign(hand, groups, level);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::resolve;

    #[test]
    fn interchangeable_pairs_do_not_create_another_plan() {
        let hand = [4, 5, 6, 8, 9, 10, 28, 29, 32, 2];
        let group = |cards: &[u8]| {
            resolve(cards, 2)
                .into_iter()
                .find(|p| p.kind == "full")
                .unwrap()
        };
        let mut a = [group(&[4, 5, 6, 28, 29]), group(&[8, 9, 10, 32, 2])];
        let mut b = [group(&[4, 5, 6, 32, 2]), group(&[8, 9, 10, 28, 29])];
        assign(&hand, &mut a, 2);
        assign(&hand, &mut b, 2);
        assert_eq!(a, b);
        assert_eq!(a[0].wild_as, ["T"]);
        for p in &a {
            assert!(resolve(&p.cards, 2).contains(p));
        }
    }

    #[test]
    fn assignment_backtracks_before_pairing_a_triple_with_its_own_rank() {
        let mut sides = [0, 1, 2];
        assert!(pair_order(&[9, 6, 3], &mut sides, &[12, 8, 3]));
        assert_eq!(sides, [0, 2, 1]);
    }
}
