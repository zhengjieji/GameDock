//! Physical cards and declared plays. Each deck occupies 54 consecutive ids.
//! Ranks 2..=14 have suits CDHS, followed by the small and big jokers.
use serde::Serialize;

pub fn rank(id: u8) -> u8 {
    match id % 54 {
        52 => 15,
        53 => 16,
        face => face / 4 + 2,
    }
}

pub fn wild(id: u8, level: u8) -> bool {
    rank(id) == level && suit(id) == 2
}

fn suit(id: u8) -> u8 {
    id % 54 % 4
}

fn value(r: u8, level: u8) -> u8 {
    match r {
        15 | 16 => r + 1,
        _ if r == level => 15,
        _ => r,
    }
}

pub fn strength(id: u8, level: u8) -> u8 {
    value(rank(id), level)
}

/// `high` is the comparison strength, not the rank printed on a level card.
/// In a run, the level is its ordinary rank and a low ace counts as 1.
/// Each entry in `wild_as` corresponds to the next wild in `cards`.
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct Play {
    pub cards: Vec<u8>,
    pub kind: String,
    pub high: u8,
    pub wild_as: Vec<String>,
}

impl Play {
    pub(crate) fn tier(&self) -> u8 {
        match self.kind.as_str() {
            "kings" => u8::MAX,
            "flush" => 11,
            "bomb" => self.cards.len() as u8 * 2,
            _ => 0,
        }
    }
}

pub fn beats(p: &Play, top: &Play) -> bool {
    if p.tier() != top.tier() {
        return p.tier() > top.tier();
    }
    p.kind == top.kind && p.cards.len() == top.cards.len() && p.high > top.high
}

/// All declarations that use exactly these physical ids. The strongest
/// declaration comes first, so a legal default is deterministic.
pub fn resolve(selected: &[u8], level: u8) -> Vec<Play> {
    if selected.len() > 10 {
        return vec![];
    }
    let mut out = generate(selected, level, true);
    out.sort_by_key(|p| std::cmp::Reverse((p.tier(), p.high)));
    out
}

/// All distinct legal plays, choosing a canonical copy of identical faces.
/// Different suits must stay distinct: spending one can break a straight flush.
pub fn moves(hand: &[u8], level: u8) -> Vec<Play> {
    generate(hand, level, false)
}

/// A candidate block of one rank. A run or full house uses several blocks.
#[derive(Default, Clone, Copy)]
struct Block {
    rank: u8,
    ids: [u8; 8],
    len: usize,
    missing: usize,
}

impl Block {
    fn ids(&self) -> &[u8] {
        &self.ids[..self.len]
    }
}

struct Generator {
    wilds: Vec<u8>,
    plays: Vec<Play>,
}

impl Generator {
    fn emit(&mut self, kind: &str, high: u8, blocks: &[Block], flush: Option<u8>) {
        let mut cards = Vec::with_capacity(blocks.iter().map(|b| b.len + b.missing).sum());
        let mut wild_as = Vec::new();
        for b in blocks {
            cards.extend_from_slice(b.ids());
            for _ in 0..b.missing {
                cards.push(self.wilds[wild_as.len()]);
                let mut name = (b"23456789TJQKA"[usize::from(b.rank - 2)] as char).to_string();
                if let Some(s) = flush {
                    name.push(b"CDHS"[s as usize] as char);
                }
                wild_as.push(name);
            }
        }
        self.plays.push(Play {
            cards,
            kind: kind.into(),
            high,
            wild_as,
        });
    }

    fn run(
        &mut self,
        kind: &str,
        high: u8,
        rows: &[&[Block]],
        chosen: &mut [Block],
        remaining: usize,
    ) {
        let idx = chosen.len() - rows.len();
        if let Some((first, rest)) = rows.split_first() {
            for block in *first {
                if block.missing <= remaining {
                    chosen[idx] = *block;
                    self.run(kind, high, rest, chosen, remaining - block.missing);
                }
            }
            return;
        }
        if kind == "straight" {
            let mut suits = chosen.iter().flat_map(Block::ids).copied().map(suit);
            // A run has five cards, at most two of which are wild.
            let first = suits.next().unwrap();
            if suits.all(|s| s == first) {
                self.emit("flush", high, chosen, Some(first));
                // A wild can also explicitly represent a different suit.
                if self.wilds.len() == remaining {
                    return;
                }
            }
        }
        self.emit(kind, high, chosen, None);
    }
}

type Choices = [[Vec<Block>; 4]; 17];

fn generate(hand: &[u8], level: u8, exact: bool) -> Vec<Play> {
    if !(2..=14).contains(&level) || hand.len() > 28 || hand.is_empty() {
        return Vec::new();
    }
    let want = |n| {
        if exact {
            hand.len() == n
        } else {
            hand.len() >= n
        }
    };
    let mut by_rank: [Vec<u8>; 17] = Default::default();
    let mut seen = 0_u128;
    let mut gen = Generator {
        wilds: vec![],
        plays: vec![],
    };
    for &id in hand {
        if id >= 108 || seen & (1_u128 << id) != 0 {
            return Vec::new();
        }
        seen |= 1_u128 << id;
        if wild(id, level) {
            gen.wilds.push(id);
        } else {
            by_rank[rank(id) as usize].push(id);
        }
    }
    gen.wilds.sort_unstable();
    let count = gen.wilds.len();
    if want(1) && count > 0 {
        gen.emit(
            "single",
            15,
            &[Block {
                rank: level,
                missing: 1,
                ..Default::default()
            }],
            None,
        );
    }
    let mut choices: Choices = Default::default();
    for r in 2..=16_u8 {
        let ids = &mut by_rank[r as usize];
        ids.sort_unstable_by_key(|id| (*id % 54, *id));
        // At most eight natural copies of any rank. When copies of one
        // face occur twice, choose the lower id first to avoid permutations.
        let duplicates = ids
            .windows(2)
            .enumerate()
            .filter(|(_, w)| w[0] % 54 == w[1] % 54)
            .fold(0, |mask, (i, _)| mask | (2 << i));
        for subset in 0_usize..(1 << ids.len()) {
            if subset & duplicates & !(subset << 1) != 0 {
                continue;
            }
            let mut block = Block {
                rank: r,
                ..Default::default()
            };
            for (i, &id) in ids.iter().enumerate() {
                if subset & (1 << i) != 0 {
                    block.ids[block.len] = id;
                    block.len += 1;
                }
            }
            for missing in 0..=if r <= 14 { count } else { 0 } {
                let n = block.len + missing;
                if n == 0 || n > hand.len() {
                    continue;
                }
                block.missing = missing;
                if n <= 3 {
                    choices[r as usize][n].push(block);
                }
                // Unaccompanied hearts of the level play at their own rank.
                if !want(n) || (block.len == 0 && (r != level || n == 1)) {
                    continue;
                }
                let kind = match n {
                    1 => "single",
                    2 => "pair",
                    3 => "triple",
                    _ => "bomb",
                };
                gen.emit(kind, value(r, level), &[block], None);
            }
        }
    }
    if want(4) && by_rank[15].len() == 2 && by_rank[16].len() == 2 {
        gen.plays.push(Play {
            cards: by_rank[15..].concat(),
            kind: "kings".into(),
            high: 17,
            wild_as: vec![],
        });
    }
    if want(5) {
        for triples in &choices[2..=14] {
            for triple in &triples[3] {
                for pairs in &choices[2..=16] {
                    for pair in &pairs[2] {
                        if triple.rank != pair.rank && triple.missing + pair.missing <= count {
                            gen.emit("full", value(triple.rank, level), &[*triple, *pair], None);
                        }
                    }
                }
            }
        }
    }
    for (kind, units, each) in [("straight", 5, 1), ("tube", 3, 2), ("plate", 2, 3)] {
        if !want(units * each) {
            continue;
        }
        for high in units..=14 {
            let mut rows: [&[Block]; 5] = [&[]; 5];
            for (i, row) in rows[..units].iter_mut().enumerate() {
                let r = high + 1 - units + i;
                *row = &choices[if r == 1 { 14 } else { r }][each];
            }
            if rows[..units].iter().all(|row| !row.is_empty()) {
                gen.run(
                    kind,
                    high as u8,
                    &rows[..units],
                    &mut [Block::default(); 5][..units],
                    count,
                );
            }
        }
    }
    gen.plays
}

#[cfg(test)]
mod tests {
    use super::*;

    fn play(ids: &[u8], level: u8, kind: &str) -> Play {
        resolve(ids, level)
            .into_iter()
            .find(|p| p.kind == kind)
            .unwrap_or_else(|| panic!("{ids:?} should be {kind}"))
    }

    #[test]
    fn physical_identity_and_rank_order() {
        for id in 0..54 {
            assert_eq!(rank(id), rank(id + 54));
            for level in 2..=14 {
                assert_eq!(strength(id, level), strength(id + 54, level));
                assert_eq!(wild(id, level), id == (level - 2) * 4 + 2);
            }
        }
        let ids = [12, 66];
        let all = moves(&ids, 2);
        assert_eq!(all.len(), 2);
        assert_eq!(play(&ids, 2, "pair").high, 5);
        assert_eq!(play(&[66], 2, "single").cards, [66]);
        assert_eq!(strength(20, 7), 15);
        assert_eq!(strength(48, 7), 14);
        assert_eq!(strength(52, 7), 16);
        assert_eq!(strength(107, 7), 17);
        assert!(resolve(&[12, 12], 2).is_empty());
        assert!(resolve(&[108], 2).is_empty());
        assert!(moves(&[0], 1).is_empty());
    }

    #[test]
    fn declarations_use_the_selected_copy_and_keep_both_ends() {
        // 5 6 7 8 and a heart 7 can be 4..8 or 5..9.
        let ids = [12, 17, 20, 27, 76];
        let plays = resolve(&ids, 7);
        assert_eq!(plays.len(), 2);
        assert_eq!((plays[0].kind.as_str(), plays[0].high), ("straight", 9));
        assert_eq!(plays[0].wild_as, ["9"]);
        assert_eq!(plays[1].wild_as, ["4"]);
        assert_eq!(plays[1].cards, [76, 12, 17, 20, 27]);
        assert_eq!(play(&[2, 56], 2, "pair").high, 15);
        assert_eq!(play(&[2], 2, "single").high, 15);
        assert!(resolve(&[52, 2], 2).is_empty());
        assert!(resolve(&[52, 53], 2).is_empty());
        assert_eq!(play(&[52, 106], 2, "pair").high, 16);
        assert_eq!(play(&[20, 21, 23, 53, 107], 2, "full").high, 7);
        let full = resolve(&[40, 41, 44, 45, 2], 2);
        assert_eq!(
            full.iter()
                .filter(|p| p.kind == "full")
                .map(|p| p.high)
                .collect::<Vec<_>>(),
            [13, 12]
        );
    }

    #[test]
    fn runs_use_natural_order_with_low_or_high_ace() {
        assert_eq!(play(&[48, 1, 4, 9, 14], 5, "straight").high, 5);
        assert_eq!(play(&[32, 37, 40, 45, 51], 7, "straight").high, 14);
        assert!(resolve(&[36, 40, 44, 48, 0], 2).is_empty());
        assert_eq!(play(&[48, 49, 0, 1, 4, 5], 3, "tube").high, 3);
        assert_eq!(play(&[48, 49, 51, 0, 1, 3], 7, "plate").high, 2);
        assert!(resolve(&[44, 45, 48, 49, 0, 1], 3).is_empty());
        assert!(resolve(&[44, 45, 48, 49], 3).is_empty());
        let declarations = resolve(&[15, 19, 31, 2, 56], 2);
        assert_eq!(declarations[0].kind, "flush");
        assert_eq!(declarations[0].wild_as, ["7S", "8S"]);
        assert_eq!(declarations[1].kind, "straight");
        assert_eq!(play(&[20, 21, 25, 29, 22, 76], 7, "tube").high, 9);
    }

    #[test]
    fn only_bombs_override_the_matching_pattern() {
        let pair = play(&[53, 107], 2, "pair");
        let single = play(&[0], 2, "single");
        assert!(!beats(&pair, &single));
        assert!(!beats(&single, &pair));
        let hierarchy = [
            pair,
            play(&[48, 49, 50, 51], 2, "bomb"),
            play(&[0, 1, 2, 3], 2, "bomb"),
            play(&[4, 5, 6, 7, 58], 2, "bomb"),
            play(&[15, 19, 23, 27, 31], 2, "flush"),
            play(&[4, 5, 6, 7, 58, 59], 2, "bomb"),
            play(&[4, 5, 6, 7, 58, 59, 60, 61, 2, 56], 2, "bomb"),
            play(&[52, 53, 106, 107], 2, "kings"),
        ];
        for (i, p) in hierarchy.iter().enumerate() {
            for (j, q) in hierarchy.iter().enumerate() {
                assert_eq!(beats(p, q), i > j, "{p:?} vs {q:?}");
            }
        }
    }

    #[test]
    fn generated_plays_round_trip_and_are_permutation_invariant() {
        let mut hand = [
            2, 56, 15, 16, 19, 23, 27, 31, 20, 21, 22, 40, 41, 42, 52, 53, 106, 107, 69,
        ];
        let all = moves(&hand, 2);
        hand.reverse();
        assert_eq!(moves(&hand, 2), all);
        let mut keys = std::collections::HashSet::new();
        for p in all {
            assert!(resolve(&p.cards, 2).contains(&p), "{p:?}");
            let mut faces = p.cards.iter().map(|id| id % 54).collect::<Vec<_>>();
            faces.sort_unstable();
            assert!(keys.insert((faces, p.kind, p.high, p.wild_as)));
        }
    }
}
