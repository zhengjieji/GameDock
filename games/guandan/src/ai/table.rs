//! Public evidence for the next trick and the feasible pool for each seat.
use super::{power, Play, View};
use crate::arrange::Replies;
use crate::cards::{beats, resolve, strength, wild};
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
    // Strongest possible single, pair or triple. A short hand may have
    // room for fewer unknown cards than the size of the reply. Count
    // exposed cards separately, including returns above a tribute cap.
    fn group_high(&self, v: &View<'_>, s: usize, n: usize) -> u8 {
        if !(1..=3).contains(&n) || n > v.counts[s] {
            return 0;
        }
        let slots = v.counts[s].saturating_sub(self.held[s].count_ones() as usize);
        let mut fixed = [0usize; 18];
        let mut unknown = [0usize; 18];
        for id in cards(self.possible[s]) {
            let high = if wild(id, v.level) {
                0
            } else {
                strength(id, v.level) as usize
            };
            if self.held[s] & (1 << id) != 0 {
                fixed[high] += 1;
            } else {
                unknown[high] += 1;
            }
        }
        // Wilds cannot imitate jokers or form an arbitrary rank alone.
        for high in (2..=17).rev() {
            if high != 15 && fixed[high] + unknown[high].min(slots) == 0 {
                continue;
            }
            let count = |ranks: &[usize; 18]| ranks[high] + if high <= 15 { ranks[0] } else { 0 };
            if count(&fixed) + count(&unknown).min(slots) >= n {
                return high as u8;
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
    replies: [Replies; 2],
}

impl Table {
    pub fn new(v: &View<'_>) -> Self {
        let partner = (v.seat + 2) % 4;
        let opponents = [(v.seat + 1) % 4, (v.seat + 3) % 4];
        let pool = Pool::new(v);
        let exit_high = std::array::from_fn(|s| pool.group_high(v, s, v.counts[s]));
        // A reply must fit one seat. Pooling two seats can fabricate a
        // joker pair, a straight flush or a counter-bomb neither can hold.
        let key = |s: usize| (pool.possible[s], v.counts[s].min(10), exit_high[s]);
        let ranges = opponents.map(key);
        let answers = |(range, capacity, cap): (u128, usize, u8)| {
            Replies::limited(!range, v.level, capacity, cap)
        };
        let first = answers(ranges[0]);
        let second = if ranges[0] == ranges[1] {
            first
        } else {
            answers(ranges[1])
        };
        let mut t = Self {
            exit_high,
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
            replies: [first, second],
            block: false,
            urgent: false,
            closing: false,
            reads: Reads::from_events(v.history),
        };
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
            t.closing = opponents.contains(&v.leader)
                && (matches!(left, 1 | 2)
                    || t.finishes[v.leader].is_some()
                    || (left == 3
                        && (v.leader == opponents[0]
                            || top.cards.len() >= 3
                            || (top.kind == "pair"
                                && v.counts[partner] > 2
                                && t.controls_pair(v, top))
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
        self.replies.iter().all(|r| r.secure(p))
    }

    fn finish_shape(&self, v: &View<'_>, seat: usize) -> bool {
        let n = v.counts[seat];
        if let Some(plays) = &self.finishes[seat] {
            return !plays.is_empty();
        }
        match n {
            1..=3 => self.exit_high[seat] > 0,
            5 | 6 => {
                let replies = self.foe(seat);
                let i = if n == 5 { 3 } else { 5 };
                replies.higher(i, 0) || replies.higher(i + 1, 0)
            }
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
        !self.foe(seat).secure(p)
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
        kind(p).is_some_and(|i| self.replies.iter().all(|r| !r.higher(i, p.high)))
    }

    fn foe(&self, seat: usize) -> &Replies {
        debug_assert!(self.opponents.contains(&seat));
        &self.replies[usize::from(self.opponents[1] == seat)]
    }

    pub fn recover(&self, p: &Play, plan: super::Plan) -> bool {
        kind(p).is_some_and(|i| {
            self.replies
                .iter()
                .any(|r| r.recover(i, p.high, plan.returns[i]))
        })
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
                !self.foe(seat).secure(p)
            } else {
                kind(p).is_some_and(|i| self.foe(seat).higher(i, p.high))
                    && (n <= 3 || self.affinity(seat, p) > 0)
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
            || (matches!(p.kind.as_str(), "straight" | "full" | "tube" | "plate")
                && v.counts[s] == p.cards.len()
                && self.foe(s).higher(kind(p).unwrap(), p.high)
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

    // A low pair can be the leader's penultimate group before a triple.
    // If we can shut out all other pairs, don't leave it to a partner
    // who may be unable to help. A possible triple alone does not justify
    // spending a bomb against every small pair.
    fn controls_pair(&self, v: &View<'_>, top: &Play) -> bool {
        let high = self.pool.group_high(v, v.seat, 2);
        high > top.high && self.replies.iter().all(|r| !r.higher(1, high))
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
            return !Replies::limited(!self.pool.possible[self.partner], v.level, n, 17)
                .secure(top);
        }
        if power(top) || n < top.cards.len() || top.high == 17 {
            return false;
        }
        if n == top.cards.len() {
            self.can_exit(v, self.partner, top)
        } else {
            self.pool.group_high(v, self.partner, top.cards.len()) > top.high
        }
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

    fn gift(seat: usize, to: usize, action: &str, id: u8) -> Event {
        Event {
            seat,
            to: Some(to),
            action: action.into(),
            play: Some(resolve(&[id], 2).remove(0)),
            report: None,
            jokers: None,
            timeout: false,
            autoplay: false,
        }
    }

    #[test]
    fn tribute_ceiling_can_rule_out_a_short_partners_cover() {
        // Our partner paid an eight, received a six and has two cards.
        // Both wild hearts are out. The one unseen queen must be with
        // an opponent. Passing this jack can let the leader run out 888.
        let hand = [4, 5, 6, 7, 8, 9, 12, 13];
        let rest = [24, 25, 26, 40, 20, 30, 32, 16, 17];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !rest.contains(id))
            .collect();
        let top = resolve(&[36], 2).remove(0);
        let history = [gift(2, 3, "tribute", 24), gift(3, 2, "return", 16)];
        let v = View {
            hand: &hand,
            seat: 0,
            level: 2,
            levels: [2; 2],
            ace_tries: [0; 2],
            counts: [8, 4, 2, 3],
            leader: 3,
            top: Some(&top),
            played: &played,
            history: &history,
        };
        let t = Table::new(&v);
        assert!(t.pool.complete);
        assert_eq!(t.pool.possible[2] & (1u128 << 40), 0);
        assert!(!t.known_exit(&v, &top));
        let pick = crate::ai::suggest(&v).remove(0);
        assert_eq!(
            pick.play.as_ref().map(|p| p.kind.as_str()),
            Some("bomb"),
            "{pick:?}"
        );
        assert_eq!(crate::ai::delegated_play(&v).unwrap().0.cards, [4, 5, 6, 7]);
        assert!(!t.partner_can_cover(&v, &top));
        assert!(t.closing);
        // Once our partner is out the returned six is public too. There
        // is no longer a second defender in the rotation.
        let mut played_after = played.clone();
        played_after.push(16);
        let alone = View {
            counts: [8, 5, 0, 3],
            played: &played_after,
            ..v
        };
        let t = Table::new(&alone);
        assert!(t.pool.complete && t.closing);
        assert!(!t.partner_can_cover(&alone, &top) && !t.known_exit(&alone, &top));
        assert_eq!(crate::ai::delegated_play(&alone).unwrap().0.kind, "bomb");
    }

    #[test]
    fn short_partner_cover_respects_a_return_and_wild_hearts() {
        // An eight paid and a ten received. The ten is still there even
        // though every *original* non-wild card was at most an eight.
        let history = [gift(2, 3, "tribute", 24), gift(3, 2, "return", 32)];
        let nine = resolve(&[28], 2).remove(0);
        let pair = resolve(&[28, 29], 2).remove(0);
        let jack = resolve(&[36], 2).remove(0);
        let hand = [4, 5, 6, 7, 8, 9];
        for n in 1..=3 {
            for wilds in 0..=2 {
                let rest = [24, 25, 26, 40, 32, 16, 17, 2, 56];
                let rest = &rest[..7 + wilds];
                let played: Vec<_> = (0..108)
                    .filter(|id| !hand.contains(id) && !rest.contains(id))
                    .collect();
                let v = View {
                    hand: &hand,
                    seat: 0,
                    level: 2,
                    levels: [2; 2],
                    ace_tries: [0; 2],
                    counts: [6, rest.len() - n - 3, n, 3],
                    leader: 3,
                    top: Some(&nine),
                    played: &played,
                    history: &history,
                };
                let t = Table::new(&v);
                assert!(t.pool.complete);
                assert!(t.partner_can_cover(&v, &nine));
                assert_eq!(t.known_exit(&v, &nine), n == 1);
                assert_eq!(t.partner_can_cover(&v, &pair), n > 1 && wilds > 0);
                assert_eq!(t.partner_can_cover(&v, &jack), n > 1 && wilds > 0);
                assert!(!t.known_exit(&v, &pair));
            }
        }
    }

    #[test]
    fn do_not_leave_a_last_triple_to_a_possible_partner_pair() {
        // Seat one has led sixes. The unseen pool allows three kings
        // there. Our pair of level cards keeps the five sevens intact.
        let hand = [
            21, 57, 11, 93, 76, 78, 75, 27, 25, 104, 1, 74, 22, 67, 58, 4,
        ];
        let unseen = [
            0, 2, 6, 7, 14, 15, 16, 19, 32, 34, 35, 43, 44, 45, 59, 60, 63, 65, 68, 69, 70, 79, 82,
            83, 84, 85, 90, 99, 100, 101, 106, 107,
        ];
        let played: Vec<_> = (0..108)
            .filter(|id| !hand.contains(id) && !unseen.contains(id))
            .collect();
        let top = resolve(&[71, 72], 8).remove(0);
        let v = View {
            hand: &hand,
            seat: 2,
            level: 8,
            levels: [5, 8],
            ace_tries: [0; 2],
            counts: [12, 3, 16, 17],
            leader: 1,
            top: Some(&top),
            played: &played,
            history: &[],
        };
        let t = Table::new(&v);
        assert!(t.pool.complete && t.finish_shape(&v, 1));
        let pick = crate::ai::suggest(&v).remove(0);
        assert_eq!(
            pick.play.as_ref().map(|p| (p.kind.as_str(), p.high)),
            Some(("pair", 15)),
            "{pick:?}"
        );
        assert_eq!(crate::ai::delegated_play(&v).unwrap().0, pick.play.unwrap());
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
