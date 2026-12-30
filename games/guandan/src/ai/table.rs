//! Public evidence for the next trick and the feasible pool for each seat.
use super::{power, Play, View};
use crate::cards::{beats, rank, resolve, strength, wild};
use crate::game::Event;

pub(super) fn mask(ids: &[u8]) -> u128 {
    ids.iter().fold(0, |m, &id| m | (1u128 << id))
}

pub(super) fn cards(mut bits: u128) -> impl Iterator<Item = u8> {
    std::iter::from_fn(move || {
        if bits == 0 {
            return None;
        }
        let id = bits.trailing_zeros() as u8;
        bits &= bits - 1;
        Some(id)
    })
}

pub(super) struct Pool {
    pub free: u128,
    pub held: [u128; 4],
    pub possible: [u128; 4],
    pub complete: bool,
    // What each seat declined while holding its current cards. Evidence
    // is directional and soft: anyone may deliberately pass a winner.
    pub declined: [Option<Play>; 4],
}

impl Pool {
    // Can the seat go out on a single, pair or triple? Every outstanding
    // transfer must fit. Wilds do not stand for jokers or form an arbitrary
    // rank without a natural card.
    fn exit_high(&self, v: &View<'_>, s: usize) -> u8 {
        let n = v.counts[s] as u8;
        if !(1..=3).contains(&n) {
            return 0;
        }
        let mut count = [0; 18];
        let mut wilds = 0;
        let mut fixed_wild = false;
        let mut required = 0;
        for id in cards(self.possible[s]) {
            let high = strength(id, v.level);
            if wild(id, v.level) {
                wilds += 1;
                fixed_wild |= self.held[s] & (1 << id) != 0;
            } else {
                count[high as usize] += 1;
                if self.held[s] & (1 << id) != 0 {
                    if required != 0 && required != high {
                        return 0;
                    }
                    required = high;
                }
            }
        }
        for high in (2..=17).rev() {
            if (required != 0 && required != high) || (fixed_wild && high > 15) {
                continue;
            }
            let natural = count[high as usize];
            let available = if high <= 15 { wilds } else { 0 };
            if natural + available >= n && (natural > 0 || high == 15) {
                return high;
            }
        }
        0
    }

    pub fn new(v: &View<'_>) -> Self {
        let mine = mask(v.hand);
        let public = mask(v.played) | v.top.map_or(0, |p| mask(&p.cards));
        let mut free = ((1u128 << 108) - 1) & !(mine | public);
        let mut held = [0; 4];
        let mut cap = [17; 4];
        let mut declined: [Option<Play>; 4] = Default::default();
        let mut top: Option<(usize, &Play)> = None;
        for e in v.history {
            match (&*e.action, &e.play, e.to) {
                ("resist", _, _) => {
                    if let Some(owners) = e.jokers {
                        for (owner, id) in owners.into_iter().zip([53, 107]) {
                            held[owner] |= (1u128 << id) & free;
                        }
                    }
                }
                ("tribute" | "return", Some(p), Some(to)) => {
                    let gift = mask(&p.cards) & free;
                    held[e.seat] &= !gift;
                    held[to] |= gift;
                    if e.action == "tribute" {
                        cap[e.seat] = p.high;
                    }
                }
                ("play", Some(p), _) => {
                    declined[e.seat] = None;
                    top = Some((e.seat, p));
                }
                ("pass", _, _) if !e.timeout => {
                    if let Some((leader, p)) = top {
                        if leader % 2 != e.seat % 2 && p.cards.len() == v.counts[e.seat] {
                            // A later pass on a dearer play doesn't erase
                            // an earlier chance to finish over a cheap one.
                            if declined[e.seat]
                                .as_ref()
                                .is_none_or(|old| old.kind != p.kind || old.high > p.high)
                            {
                                declined[e.seat] = Some(p.clone());
                            }
                        }
                    }
                }
                ("wind", _, _) => top = None,
                _ => {}
            }
        }
        held[v.seat] = mine;
        free &= !held.iter().fold(0, |all, hand| all | hand);
        let mut complete = public & mine == 0
            && v.counts[v.seat] == v.hand.len()
            && free.count_ones() as usize
                + held.iter().map(|h| h.count_ones() as usize).sum::<usize>()
                == v.counts.iter().sum::<usize>()
            && (0..4).all(|s| held[s].count_ones() as usize <= v.counts[s]);
        let mut possible = std::array::from_fn(|s| {
            let mut range = held[s];
            if v.counts[s] > held[s].count_ones() as usize {
                range |= free;
                if cap[s] < 17 {
                    // A tribute must be the highest non-wild before the
                    // exchange. The returned card was not subject to it.
                    for id in cards(free) {
                        if !wild(id, v.level) && strength(id, v.level) > cap[s] {
                            range &= !(1u128 << id);
                        }
                    }
                }
            }
            range
        });
        // A low tribute can force all stronger cards into the other seats.
        // Once a seat is full, those cards cannot form a reply elsewhere.
        if complete && cap.iter().any(|&high| high < 17) {
            while free != 0 {
                let before = free;
                for s in 0..4 {
                    let slots = v.counts[s] - held[s].count_ones() as usize;
                    let available = possible[s] & free;
                    let mut forced = available;
                    if available.count_ones() as usize > slots {
                        for (other, &range) in possible.iter().enumerate() {
                            if other != s {
                                forced &= !range;
                            }
                        }
                    }
                    if (available.count_ones() as usize) < slots
                        || forced.count_ones() as usize > slots
                    {
                        complete = false;
                        break;
                    }
                    if forced == 0 {
                        continue;
                    }
                    held[s] |= forced;
                    free &= !forced;
                    for (other, range) in possible.iter_mut().enumerate() {
                        if other != s {
                            *range &= !forced;
                        } else if held[s].count_ones() as usize == v.counts[s] {
                            *range = held[s];
                        }
                    }
                }
                if !complete || free == before {
                    break;
                }
            }
        }
        Self {
            free,
            held,
            possible,
            complete,
            declined,
        }
    }
}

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
    // A partner voluntarily taking our low lead is a reason to try that
    // shape again. An ordinary follow or a forced timeout isn't the same.
    relay: [[i8; KINDS.len()]; 4],
    opening: bool,
}

impl Reads {
    fn from_events(events: &[Event]) -> Self {
        let mut reads = Self::default();
        let mut top: Option<(usize, &Play)> = None;
        for e in events.iter().rev().take(36).rev() {
            let signals = &mut reads.shape[e.seat];
            match (e.action.as_str(), &e.play) {
                ("play", Some(p)) => {
                    let opening = top.is_none_or(|(last, _)| last == e.seat);
                    if let Some(i) = kind(p) {
                        // Older evidence weakens as cards leave this seat.
                        for s in &mut *signals {
                            *s -= s.signum();
                        }
                        if !e.timeout {
                            signals[i] = (signals[i] + 2).min(4);
                            if let Some((leader, lead)) = top {
                                if reads.opening
                                    && (leader + 2) % 4 == e.seat
                                    && lead.kind == p.kind
                                    && lead.high <= 10
                                {
                                    reads.relay[e.seat][i] = 1;
                                }
                            }
                        }
                    }
                    reads.opening = opening && !e.timeout;
                    top = Some((e.seat, p));
                }
                ("pass", _) if e.timeout => continue,
                ("pass", _) => {
                    if let Some((leader, p)) = top {
                        // A pass on a partner's winner or an expensive card
                        // says little about the player's preferred suit/run.
                        if e.seat % 2 != leader % 2
                            && p.high <= 11
                            && (p.kind != "pair" || p.high <= 6)
                        {
                            if let Some(i) = kind(p) {
                                signals[i] = (signals[i] - 3).max(-5);
                                reads.relay[e.seat][i] = 0;
                            }
                        } else if reads.opening && p.high <= 9 && (leader + 2) % 4 == e.seat {
                            if let Some(i) = kind(p) {
                                reads.relay[e.seat][i] = -1;
                            }
                        }
                    }
                }
                _ => {
                    top = None;
                    reads.opening = false;
                }
            }
        }
        reads
    }
}

pub(super) struct Table {
    pub pool: Pool,
    pub partner: usize,
    pub partner_leads: bool,
    pub partner_first: bool,
    pub block: bool,
    pub urgent: bool,
    pub closing: bool,
    pub yield_exit: bool,
    pub opponents: [usize; 2],
    reads: Reads,
    exit_high: [u8; 4],
    // Exact last plays inferred from exposed transfers and exhausted cards.
    // Some(empty) means we know the hand cannot go out in one play.
    finishes: [Option<Vec<Play>>; 4],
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
        let pool = Pool::new(v);
        let foe_pool = pool.possible[opponents[0]] | pool.possible[opponents[1]];
        let mut count = [0u8; 18];
        let mut ranks = [0u8; 17];
        let mut suited = [[0u8; 17]; 4];
        let mut wilds = 0;
        for id in cards(foe_pool) {
            if wild(id, v.level) {
                wilds += 1;
            } else {
                let r = rank(id) as usize;
                count[strength(id, v.level) as usize] += 1;
                ranks[r] += 1;
                suited[(id % 54 % 4) as usize][r] += 1;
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
            exit_high: std::array::from_fn(|s| pool.exit_high(v, s)),
            finishes: std::array::from_fn(|s| {
                let n = v.counts[s];
                let range = pool.possible[s];
                (s != v.seat && (1..=10).contains(&n) && range.count_ones() as usize == n)
                    .then(|| resolve(&cards(range).collect::<Vec<_>>(), v.level))
            }),
            yield_exit: false,
            pool,
            partner,
            partner_leads: v.top.is_some() && v.leader == partner,
            partner_first: v.counts[opponents[0]] == 0,
            opponents,
            max_foe: v.counts[opponents[0]].max(v.counts[opponents[1]]),
            block: false,
            urgent: false,
            closing: false,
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
        // When beating this shape would empty an opponent's hand, each
        // opponent must form it alone. In particular two big jokers shown
        // by different seats at resistance can never make a pair.
        if (1..=3).contains(&t.max_foe) {
            t.highest[t.max_foe - 1] = opponents
                .iter()
                .filter(|&&s| v.counts[s] == t.max_foe)
                .map(|&s| t.exit_high[s])
                .max()
                .unwrap_or_default();
        }
        if let Some(top) = v.top {
            // If we pass, only players *before* the leader can still act.
            t.block = (1..4)
                .map(|offset| (v.seat + offset) % 4)
                .take_while(|&seat| seat != v.leader)
                .any(|seat| seat != partner && t.danger(v, seat, top));
            // Three cards can be a triple, five a straight or full house,
            // six a tube or a plate. A player cashing in a trump or high
            // control with that exact count is often clearing a last lead.
            let left = v.counts[v.leader];
            t.closing = !t.partner_leads
                && (matches!(left, 1 | 2)
                    || t.finishes[v.leader].is_some()
                    || (left == 3
                        && (v.leader == opponents[0]
                            || top.cards.len() >= 3
                            || v.counts[opponents[0]] == 1
                            || !t.partner_can_cover(v, top)))
                    || (matches!(left, 3 | 5 | 6)
                        && (power(top) || top.high >= 13 || t.ceiling(top))))
                && t.finish_shape(v, v.leader);
            t.urgent = t.block || t.closing || (!t.partner_leads && left <= 2);
            // Only the previous seat's lead still allows our partner to
            // answer. If the next seat had led, passing closes the trick.
            t.yield_exit = v.leader == opponents[1]
                && !t.block
                && v.counts[partner] == top.cards.len()
                && t.can_exit(v, partner, top)
                && !t.earlier_chance(partner, top)
                && ((top.kind == "single" && top.high <= 10)
                    || (top.kind == "pair" && top.high <= 9 && t.affinity(partner, top) > 0));
        }
        t
    }

    pub fn secure(&self, p: &Play) -> bool {
        !self.can_beat(self.max_foe, p)
    }

    fn finish_shape(&self, v: &View<'_>, seat: usize) -> bool {
        let n = v.counts[seat];
        if let Some(plays) = &self.finishes[seat] {
            return !plays.is_empty();
        }
        match n {
            1..=3 => self.exit_high[seat] > 0,
            5 => self.highest[3] > 0 || self.highest[4] > 0,
            6 => self.highest[5] > 0 || self.highest[6] > 0,
            _ => false,
        }
    }

    // Use the public return/tribute and exhausted ranks. Only say a
    // teammate has a guaranteed answer when every feasible hand wins.
    pub fn known_exit(&self, v: &View<'_>, p: &Play) -> bool {
        let n = v.counts[self.partner];
        if let Some(plays) = &self.finishes[self.partner] {
            return plays.iter().any(|q| beats(q, p));
        }
        if n != 1 || p.cards.len() != 1 {
            return false;
        }
        let range = self.pool.possible[self.partner];
        range != 0 && cards(range).all(|id| strength(id, v.level) > p.high)
    }

    pub fn next_can_answer(&self, v: &View<'_>, p: &Play) -> bool {
        let seat = self.opponents[0];
        if v.counts[seat] <= 3 && v.counts[seat] == p.cards.len() {
            return self.can_exit(v, seat, p);
        }
        self.can_beat(v.counts[seat], p)
    }

    pub fn passed_pair(&self) -> bool {
        self.pool.declined[self.partner]
            .as_ref()
            .is_some_and(|p| p.kind == "pair" && p.high <= 6)
    }

    pub fn affinity(&self, seat: usize, p: &Play) -> i32 {
        kind(p).map_or(0, |i| self.reads.shape[seat][i])
    }

    pub fn relay_signal(&self, p: &Play) -> i32 {
        kind(p).map_or(0, |i| self.reads.relay[self.partner][i].into())
    }

    pub fn open_lead(&self) -> bool {
        self.reads.opening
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
        if let Some(plays) = &self.finishes[seat] {
            return plays.iter().any(|q| beats(q, p));
        }
        // A four-card bomb could beat a single, but the lead's shape
        // doesn't give it a special advantage. Guard exact shape exits.
        let n = v.counts[seat];
        n == p.cards.len()
            && self.can_exit(v, seat, p)
            && if power(p) {
                self.can_beat(n, p)
            } else {
                !self.ceiling(p) && (n <= 3 || self.affinity(seat, p) > 0)
            }
    }

    // A four- or five-card counter-bomb is only a possibility in the
    // pooled cards. Don't let that speculative risk veto a stop against
    // a player with one card or a plausible last pair or triple.
    pub fn direct_exit(&self, v: &View<'_>, s: usize, p: &Play) -> bool {
        if power(p) && self.closing && v.counts[v.leader] <= 3 && !self.known_hand(s) {
            return false;
        }
        self.danger(v, s, p)
    }

    // A bomb saved for recapture is useless if the opponent can finish
    // by following the lead. Check whole straights, tubes and plates
    // even when this opponent hasn't shown that shape yet.
    pub fn can_follow_out(&self, v: &View<'_>, s: usize, p: &Play) -> bool {
        self.danger(v, s, p)
            || (matches!(p.kind.as_str(), "straight" | "tube" | "plate")
                && v.counts[s] == p.cards.len()
                && !self.ceiling(p)
                && !self.earlier_chance(s, p)
                && self.can_exit(v, s, p))
    }

    pub fn can_exit(&self, v: &View<'_>, seat: usize, p: &Play) -> bool {
        if v.counts[seat] <= 3 {
            return v.counts[seat] == p.cards.len() && self.exit_high[seat] > p.high;
        }
        if let Some(plays) = &self.finishes[seat] {
            return plays.iter().any(|q| beats(q, p));
        }
        true
    }

    pub fn known_hand(&self, seat: usize) -> bool {
        self.finishes[seat].is_some()
    }

    // A seat still in rotation is not necessarily a second defender.
    // Do not count on a short partner to cover a longer play or a trump.
    fn partner_can_cover(&self, v: &View<'_>, top: &Play) -> bool {
        let n = v.counts[self.partner];
        if self.known_hand(self.partner) {
            let hand = cards(self.pool.possible[self.partner]).collect::<Vec<_>>();
            return crate::cards::moves(&hand, v.level)
                .iter()
                .any(|q| beats(q, top));
        }
        if n >= 4 {
            return top.kind != "kings";
        }
        if power(top) || n < top.cards.len() || top.high == 17 {
            return false;
        }
        n > top.cards.len() || self.can_exit(v, self.partner, top)
    }

    pub fn earlier_chance(&self, seat: usize, p: &Play) -> bool {
        self.pool.declined[seat]
            .as_ref()
            .is_some_and(|q| q.kind == p.kind && q.high <= p.high && q.cards.len() == p.cards.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::{beats, moves};
    use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

    #[test]
    fn revealed_jokers_stay_in_their_owners_hands_until_played() {
        let mut e = Event {
            seat: 1,
            action: "resist".into(),
            play: None,
            to: Some(0),
            jokers: Some([1, 3]),
            report: None,
            timeout: false,
            autoplay: false,
        };
        let check = |event: &Event, played: &[u8]| {
            let mut counts = [27; 4];
            counts[1] -= played.len();
            let hand: Vec<_> = (0..27).collect();
            let v = View {
                seat: 0,
                hand: &hand,
                leader: 0,
                counts,
                level: 2,
                levels: [2; 2],
                ace_tries: [0; 2],
                top: None,
                played,
                history: std::slice::from_ref(event),
            };
            let p = Pool::new(&v);
            assert!(p.complete);
            assert_eq!(p.free & mask(&[53, 107]), 0);
            assert_eq!(p.possible[2] & mask(&[53, 107]), 0);
            p.held
        };
        assert_eq!(check(&e, &[])[1], mask(&[53]));
        assert_eq!(check(&e, &[])[3], mask(&[107]));
        assert_eq!(check(&e, &[53])[1], 0);
        e.jokers = Some([1, 1]);
        assert_eq!(check(&e, &[])[1], mask(&[53, 107]));
    }

    #[test]
    fn split_resistance_cannot_stop_a_small_pair() {
        let mut e = Event {
            seat: 1,
            action: "resist".into(),
            play: None,
            to: Some(0),
            jokers: Some([1, 3]),
            report: None,
            timeout: false,
            autoplay: false,
        };
        let hand = [4, 5, 12];
        let rest = [53, 107, 8, 16, 17, 25, 26, 30, 31, 36, 37, 38, 39];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !rest.contains(id))
            .collect();
        let pair = resolve(&hand[..2], 2).remove(0);
        let check = |event: &Event| {
            let v = View {
                hand: &hand,
                seat: 0,
                level: 2,
                levels: [2; 2],
                ace_tries: [0; 2],
                counts: [3, 2, 9, 2],
                top: None,
                leader: 0,
                played: &played,
                history: std::slice::from_ref(event),
            };
            let t = Table::new(&v);
            (t.secure(&pair), t.next_can_answer(&v, &pair))
        };
        assert_eq!(check(&e), (true, false));
        e.jokers = Some([1, 1]);
        assert_eq!(check(&e), (false, true));
        e.jokers = None;
        assert_eq!(check(&e), (false, true));
    }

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
                    levels: [level; 2],
                    ace_tries: [u8::from(level == 14); 2],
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
