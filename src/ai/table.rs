//! Public evidence for the next trick. No opponent hand is sampled or inspected.
use super::{power, Play, View};
use crate::cards::{rank, strength, wild};
use crate::game::Event;

const KINDS: [&str; 7] = [
    "single", "pair", "triple", "full", "straight", "tube", "plate",
];

pub(super) fn kind(p: &Play) -> Option<usize> {
    KINDS.iter().position(|&k| k == p.kind)
}

#[derive(Default)]
struct Reads {
    // Soft evidence of a playable shape, never proof that a seat is void.
    shape: [[i32; KINDS.len()]; 4],
}

impl Reads {
    fn from_events(events: &[Event]) -> Self {
        let mut reads = Self::default();
        let mut top: Option<(usize, &Play)> = None;
        for e in events.iter().rev().take(36).rev() {
            let signals = &mut reads.shape[e.seat];
            match (e.action.as_str(), &e.play) {
                ("play", Some(p)) => {
                    if let Some(i) = kind(p) {
                        // Older evidence weakens as cards leave this seat.
                        for s in &mut *signals {
                            *s -= s.signum();
                        }
                        if !e.timeout {
                            signals[i] = (signals[i] + 2).min(4);
                        }
                    }
                    top = Some((e.seat, p));
                }
                ("pass", _) if e.timeout => continue,
                ("pass", _) => {
                    if let Some((leader, p)) = top {
                        // A pass on a partner's winner or an expensive card
                        // says little about the player's preferred suit/run.
                        if e.seat % 2 != leader % 2 && p.high <= 11 {
                            if let Some(i) = kind(p) {
                                signals[i] = (signals[i] - 3).max(-5);
                            }
                        }
                    }
                }
                _ => top = None,
            }
        }
        reads
    }
}

pub(super) struct Table {
    pub partner: usize,
    pub partner_leads: bool,
    pub partner_first: bool,
    pub block: bool,
    pub urgent: bool,
    pub opponents: [usize; 2],
    reads: Reads,
    max_foe: usize,
    highest: [u8; KINDS.len()],
    bombs: [u8; 11],
    flush: u8,
    kings: bool,
}

// Straights use printed ranks, including the low ace. Missing spots must
// be paid for by different wild cards. The union is an upper bound only.
fn run_ceiling(ranks: &[u8; 17], wilds: u8, units: u8, copies: u8) -> u8 {
    (units..=14)
        .rev()
        .find(|&high| {
            (high + 1 - units..=high)
                .map(|r| copies.saturating_sub(ranks[if r == 1 { 14 } else { r as usize }]))
                .sum::<u8>()
                <= wilds
        })
        .unwrap_or_default()
}

impl Table {
    pub fn new(v: &View<'_>) -> Self {
        let partner = (v.seat + 2) % 4;
        let opponents = [(v.seat + 1) % 4, (v.seat + 3) % 4];
        let mut seen = 0u128;
        for id in v
            .hand
            .iter()
            .chain(v.played)
            .chain(v.top.into_iter().flat_map(|p| &p.cards))
        {
            seen |= 1u128 << id;
        }
        let mut count = [0u8; 18];
        let mut ranks = [0u8; 17];
        let mut suited = [[0u8; 17]; 4];
        let mut wilds = 0;
        for id in 0..108 {
            if seen & (1u128 << id) == 0 {
                if wild(id, v.level) {
                    wilds += 1;
                } else {
                    let r = rank(id) as usize;
                    count[strength(id, v.level) as usize] += 1;
                    ranks[r] += 1;
                    suited[(id % 54 % 4) as usize][r] += 1;
                }
            }
        }
        let same_rank = |size: u8, full: bool| {
            (2..=17)
                .rev()
                .find(|&r| {
                    let missing = size.saturating_sub(count[r]);
                    if missing > wilds || (r > 15 && missing > 0) || (count[r] == 0 && r != 15) {
                        return false;
                    }
                    !full
                        || (2..=17).any(|s| {
                            s != r && count[s] + if s <= 15 { wilds - missing } else { 0 } >= 2
                        })
                })
                .unwrap_or(0) as u8
        };
        let mut t = Self {
            partner,
            partner_leads: v.top.is_some() && v.leader == partner,
            partner_first: v.counts[opponents[0]] == 0,
            opponents,
            max_foe: v.counts[opponents[0]].max(v.counts[opponents[1]]),
            block: false,
            urgent: false,
            reads: Reads::from_events(v.history),
            highest: [
                same_rank(1, false),
                same_rank(2, false),
                same_rank(3, false),
                same_rank(3, true),
                run_ceiling(&ranks, wilds, 5, 1),
                run_ceiling(&ranks, wilds, 3, 2),
                run_ceiling(&ranks, wilds, 2, 3),
            ],
            bombs: std::array::from_fn(|n| same_rank(n as u8, false)),
            flush: suited
                .iter()
                .map(|s| run_ceiling(s, wilds, 5, 1))
                .max()
                .unwrap(),
            kings: count[16] + count[17] == 4,
        };
        if let Some(top) = v.top {
            // If we pass, only players *before* the leader can still act.
            t.block = (1..4)
                .map(|offset| (v.seat + offset) % 4)
                .take_while(|&seat| seat != v.leader)
                .any(|seat| seat != partner && t.danger(v, seat, top));
            t.urgent = t.block || (!t.partner_leads && v.counts[v.leader] <= 2);
        }
        t
    }

    pub fn secure(&self, p: &Play) -> bool {
        !self.can_beat(self.max_foe, p)
    }

    pub fn passed_pair(&self) -> bool {
        self.reads.shape[self.partner][1] < 0
    }

    pub fn affinity(&self, seat: usize, p: &Play) -> i32 {
        kind(p).map_or(0, |i| self.reads.shape[seat][i])
    }

    pub fn ceiling(&self, p: &Play) -> bool {
        kind(p).is_some_and(|i| self.highest[i] <= p.high)
    }

    /// Can the entire unseen pool produce a higher play for this seat?
    /// Failure proves safety. Success gives no guarantee of co-location.
    pub fn can_beat(&self, n: usize, p: &Play) -> bool {
        if n >= p.cards.len() && !power(p) && !self.ceiling(p) {
            return true;
        }
        if n < 4 || p.kind == "kings" {
            return false;
        }
        if self.kings {
            return true;
        }
        let size = if p.kind == "bomb" { p.cards.len() } else { 0 };
        if n >= 5 && size < 6 && self.flush > if p.kind == "flush" { p.high } else { 0 } {
            return true;
        }
        let min = if p.kind == "flush" { 6 } else { size.max(4) };
        (min..=n.min(10)).any(|k| self.bombs[k] > if k == size { p.high } else { 0 })
    }

    pub fn danger(&self, v: &View<'_>, seat: usize, p: &Play) -> bool {
        // A four-card bomb could beat a single, but the lead's shape
        // doesn't give it a special advantage. Guard exact shape exits.
        let n = v.counts[seat];
        n == p.cards.len()
            && if power(p) {
                self.can_beat(n, p)
            } else {
                !self.ceiling(p) && (n <= 3 || self.affinity(seat, p) > 0)
            }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::{beats, moves};
    use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

    #[test]
    fn no_secure_line_has_a_legal_opposing_reply() {
        let mut rng = StdRng::seed_from_u64(20412);
        let mut deck: Vec<u8> = (0..108).collect();
        let mut certified = 0;
        for level in 2..=14 {
            for n in 1..=12 {
                deck.shuffle(&mut rng);
                let (mine, rest) = deck.split_at(12);
                let (opponent, played) = rest.split_at(n);
                let table = Table::new(&View {
                    hand: mine,
                    seat: 0,
                    level,
                    counts: [mine.len(), n, 0, 0],
                    top: None,
                    leader: 0,
                    played,
                    history: &[],
                });
                let replies = moves(opponent, level);
                for lead in moves(mine, level) {
                    if table.secure(&lead) {
                        certified += 1;
                        assert!(
                            !replies.iter().any(|reply| beats(reply, &lead)),
                            "level {level}, lead {lead:?}, opponent {opponent:?}"
                        );
                    }
                }
            }
        }
        assert!(certified > 0);
    }
}
