//! Estimate payouts from private cards and public table rules only. The
//! simulated players use the inexpensive row model, so sampling never recurses.
use super::{
    group, natural, rating, subset, tally, Entry, Group, Options, Rows, Rules, Special, Strength,
};
use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};
use std::sync::OnceLock;

const ALL: usize = (1 << 13) - 1;
type Masks = [usize; 3];

struct Partitions {
    groups: Vec<usize>,
    backs: Vec<(usize, [u16; 56])>,
}

fn partitions() -> &'static Partitions {
    static PARTITIONS: OnceLock<Partitions> = OnceLock::new();
    PARTITIONS.get_or_init(|| {
        let groups: Vec<_> = (0..=ALL)
            .filter(|mask| matches!(mask.count_ones(), 3 | 5))
            .collect();
        let mut backs = Vec::with_capacity(1287);
        // Each back row leaves 8 choose 3 = 56 possible front rows.
        for &back in groups.iter().filter(|m| m.count_ones() == 5) {
            let rest = ALL ^ back;
            let mut fronts = [0; 56];
            let mut i = 0;
            let mut bits = rest;
            while bits != 0 {
                bits = (bits - 1) & rest;
                if bits.count_ones() == 3 {
                    fronts[i] = bits as u16;
                    i += 1;
                }
            }
            backs.push((back, fronts));
        }
        Partitions { groups, backs }
    })
}

fn split(hand: &[u8], masks: Masks) -> Rows {
    masks.map(|mask| subset(hand, mask))
}

// The declaration witness and ordinary candidates must agree on all row
// rules. Every distinct 3- or 5-card group is evaluated exactly once per hand.
fn visit(
    hand: &[u8],
    specials: bool,
    mut ordinary: impl FnMut([Strength; 3], Masks) -> bool,
) -> (Option<Special>, Option<Masks>) {
    let p = partitions();
    let mut groups = vec![Group::default(); ALL + 1];
    for &mask in &p.groups {
        let mut rack = [0; 5];
        let mut bits = mask;
        let mut n = 0;
        while bits != 0 {
            rack[n] = hand[bits.trailing_zeros() as usize];
            bits &= bits - 1;
            n += 1;
        }
        groups[mask] = group(&rack[..n]);
    }
    let mut special = specials.then(|| natural(hand)).flatten();
    let mut witness = None;
    // All three-row specials require at least a straight in back.
    // A visitor with a proven upper bound can skip the weak pass.
    let mut skip_weak = false;
    for strong in [true, false] {
        if !strong && skip_weak {
            break;
        }
        for (back, fronts) in &p.backs {
            let tail = groups[*back];
            if (tail.value.0 >= 2) != strong {
                continue;
            }
            let rest = ALL ^ back;
            for &f in fronts {
                let front = usize::from(f);
                let mid = rest ^ front;
                let middle = groups[mid];
                if middle.value > tail.value {
                    continue;
                }
                let head = groups[front];
                if specials && (tail.straight || tail.flush) {
                    let found = match (
                        head.straight && middle.straight && tail.straight,
                        head.flush && middle.flush && tail.flush,
                    ) {
                        (true, true) => Some(Special::StraightFlushes),
                        (true, false) => Some(Special::ThreeStraight),
                        (false, true) => Some(Special::ThreeFlush),
                        _ => None,
                    };
                    if found > special {
                        special = found;
                        witness = Some([front, mid, *back]);
                    }
                }
                if head.value <= middle.value {
                    skip_weak |=
                        ordinary([head.value, middle.value, tail.value], [front, mid, *back]);
                }
            }
        }
    }
    (special, witness)
}

pub(super) fn special_rows(hand: &[u8]) -> Option<Rows> {
    visit(hand, true, |_, _| true).1.map(|m| split(hand, m))
}

// If the back is a pair or worse, all rows must be pairs or worse.
// The best possible pair in front is at most the third highest pair
// in the hand. The middle can reach at most the second highest pair.
// The ordinary rating is monotone on these categories, including sweeps.
fn weak_bound(hand: &[u8], shooting: bool) -> f64 {
    let mut freq = [0; 13];
    for &id in hand {
        freq[(id / 4) as usize] += 1;
    }
    let mut rows = [Strength(0, [14, 13, 12, 11, 9]); 3];
    let mut i = 0;
    for (r, n) in freq.into_iter().enumerate().rev() {
        for _ in 0..n / 2 {
            rows[2 - i] = Strength(1, [r as u8 + 2, 14, 13, 12, 0]);
            i += 1;
            if i == 3 {
                return rating(rows, shooting);
            }
        }
    }
    rating(rows, shooting)
}

fn opponent(hand: &[u8], rules: Rules) -> Entry {
    let mut best = f64::NEG_INFINITY;
    let mut entry = Entry::default();
    let bound = weak_bound(hand, rules.shooting);
    let (special, _) = visit(hand, rules.special, |v, _| {
        let score = rating(v, rules.shooting);
        if score > best {
            best = score;
            entry.rows = v;
        }
        best >= bound
    });
    entry.special = special.filter(|v| f64::from(v.value()) >= best);
    entry
}

// A reference population steadies the estimate when a particular kicker
// or premium hand is rare in our sample. Calibrate once per rule set.
// These are synthetic row strengths. No live cards or history are retained.
fn reference(rules: Rules) -> &'static [Entry] {
    static REFERENCE: [OnceLock<Vec<Entry>>; 4] = [const { OnceLock::new() }; 4];
    let index = usize::from(rules.shooting) * 2 + usize::from(rules.special);
    REFERENCE[index].get_or_init(|| {
        let mut rng = StdRng::seed_from_u64(0x13_13_13);
        let mut deck: Vec<u8> = (0..52).collect();
        let mut cases = Vec::new();
        for _ in 0..192 {
            deck.shuffle(&mut rng);
            cases.extend(deck.chunks_exact(13).take(3).map(|h| opponent(h, rules)));
        }
        cases
    })
}

pub(super) struct Model {
    prior: &'static [Entry],
    opponents: Vec<Entry>,
    seats: usize,
    shooting: bool,
}

impl Model {
    pub(super) fn new(hand: &[u8], rules: Rules, seats: usize) -> Self {
        // Each simulated table is dealt without replacement. Keep all three
        // opponents together at four seats to count both directions of sweeps.
        let seed = hand.iter().fold(0_u64, |mask, &c| mask | 1 << c);
        let mut rng = StdRng::seed_from_u64(seed);
        let mut unseen: Vec<u8> = (0..52).filter(|&c| seed & (1 << c) == 0).collect();
        let mut opponents = vec![];
        for _ in 0..24 / (seats - 1) {
            unseen.shuffle(&mut rng);
            opponents.extend(
                unseen
                    .chunks_exact(13)
                    .take(seats - 1)
                    .map(|h| opponent(h, rules)),
            );
        }
        Self {
            prior: reference(rules),
            opponents,
            seats,
            shooting: rules.shooting,
        }
    }

    pub(super) fn score(&self, rows: [Strength; 3], special: Option<Special>) -> f64 {
        let payout = |entries: &[Entry]| {
            let mut table = [Entry::default(); 4];
            table[0] = Entry { rows, special };
            let mut sum = 0;
            for others in entries.chunks_exact(self.seats - 1) {
                table[1..self.seats].copy_from_slice(others);
                sum += tally(&table[..self.seats], self.shooting, |_| {})[0];
            }
            sum
        };
        // Weight the less noisy reference mean four to one. Divide only
        // once to preserve exact ties between a declaration and a split.
        let a = self.prior.len() as i32;
        let b = self.opponents.len() as i32;
        f64::from(4 * b * payout(self.prior) + a * payout(&self.opponents)) / f64::from(5 * a * b)
    }
}

pub(super) fn analyse(hand: &[u8], rules: Rules, seats: usize) -> Options {
    let mut frontier = Vec::<([Strength; 3], Masks)>::new();
    let covers =
        |a: &[Strength; 3], b: &[Strength; 3]| a[0] >= b[0] && a[1] >= b[1] && a[2] >= b[2];
    let (special, witness) = visit(hand, rules.special, |v, masks| {
        if !frontier.iter().any(|(other, _)| covers(other, &v)) {
            frontier.retain(|(other, _)| !covers(&v, other));
            frontier.push((v, masks));
        }
        false
    });
    let model = Model::new(hand, rules, seats);
    let mut ranked: Vec<_> = frontier
        .into_iter()
        .map(|(v, m)| (model.score(v, None), v, m))
        .collect();
    ranked.sort_by(|a, b| {
        b.0.total_cmp(&a.0)
            .then_with(|| rating(b.1, rules.shooting).total_cmp(&rating(a.1, rules.shooting)))
    });
    let (best, base, _) = ranked[0];
    let recommend_special = special.map(|s| model.score(base, Some(s)) >= best);
    // Show trade-offs across rows before filling spare slots with small
    // variations on the same plan.
    let mut improved = [false; 3];
    let mut chosen = vec![0];
    for (i, (score, v, _)) in ranked.iter().enumerate().skip(1) {
        if best - score > 1. {
            break;
        }
        if (0..3).any(|r| !improved[r] && v[r] > base[r]) {
            chosen.push(i);
            for r in 0..3 {
                improved[r] |= v[r] > base[r];
            }
        }
    }
    for i in 1..ranked.len() {
        if chosen.len() == 4 {
            break;
        }
        if !chosen.contains(&i) {
            chosen.push(i)
        }
    }
    chosen.sort_unstable();
    Options {
        choices: chosen
            .into_iter()
            .map(|i| split(hand, ranked[i].2))
            .collect(),
        special,
        special_rows: witness.map(|m| split(hand, m)),
        recommend_special,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simulated_players_match_unpruned_enumeration() {
        let mut deck: Vec<u8> = (0..52).collect();
        let mut rng = StdRng::seed_from_u64(473);
        assert_eq!(partitions().backs.len() * 56, 72_072);
        for i in 0..24 {
            deck.shuffle(&mut rng);
            let hand = &deck[..13];
            let rules = Rules {
                special: i % 2 == 0,
                shooting: i % 4 < 2,
            };
            let bound = weak_bound(hand, rules.shooting);
            let mut best = f64::NEG_INFINITY;
            let (special, _) = visit(hand, rules.special, |v, _| {
                let score = rating(v, rules.shooting);
                if v[2].0 < 2 {
                    assert!(score <= bound);
                }
                best = best.max(score);
                false
            });
            let entry = opponent(hand, rules);
            assert_eq!(rating(entry.rows, rules.shooting), best);
            assert_eq!(
                entry.special,
                special.filter(|v| f64::from(v.value()) >= best)
            );
        }
    }

    #[test]
    fn advice_counts_both_directions_of_a_table_sweep() {
        const WEAK: Entry = Entry {
            rows: [
                Strength(1, [2, 4, 0, 0, 0]),
                Strength(1, [3, 8, 6, 4, 0]),
                Strength(6, [8, 9, 0, 0, 0]),
            ],
            special: None,
        };
        const STRONG: Entry = Entry {
            rows: [
                Strength(3, [14, 0, 0, 0, 0]),
                Strength(6, [12, 10, 0, 0, 0]),
                Strength(8, [7, 0, 0, 0, 0]),
            ],
            special: None,
        };
        let mut model = Model {
            prior: &[WEAK; 3],
            opponents: vec![WEAK; 3],
            seats: 4,
            shooting: true,
        };
        assert_eq!(model.score(STRONG.rows, None), 40.);
        assert_eq!(model.score(STRONG.rows, Some(Special::ThreeStraight)), 3.);
        model.shooting = false;
        assert_eq!(model.score(STRONG.rows, None), 10.);
        model.shooting = true;
        model.prior = &[STRONG, WEAK, WEAK];
        model.opponents[0] = STRONG;
        assert!((model.score(WEAK.rows, None) + 40. / 3.).abs() < 1e-9);
        // A special stops the sweep. The other two ordinary layouts tie.
        model.prior = &[
            STRONG,
            WEAK,
            Entry {
                special: Some(Special::ThreeFlush),
                ..WEAK
            },
        ];
        model.opponents[2] = model.prior[2];
        assert!((model.score(WEAK.rows, None) + 23. / 3.).abs() < 1e-9);
    }
}
