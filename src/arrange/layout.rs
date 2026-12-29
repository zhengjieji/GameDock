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
