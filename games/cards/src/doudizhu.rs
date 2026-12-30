//! Dou Dizhu. Generate rank patterns once, then bind them to physical cards.
//! A player's choice of suit never invalidates an otherwise identical pattern.
use crate::{selected, Result};
use rand::{seq::SliceRandom, Rng};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

fn rank(id: u8) -> usize {
    match id {
        52 => 16,
        53 => 17,
        0..=3 => 15,
        _ => usize::from(id / 4) + 2,
    }
}
type Counts = [u8; 18];
fn count(cards: &[u8]) -> Counts {
    let mut c = [0; 18];
    for &card in cards {
        c[rank(card)] += 1;
    }
    c
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
enum Kind {
    Single,
    Pair,
    Three,
    ThreeOne,
    ThreeTwo,
    Straight,
    Pairs,
    Plane,
    PlaneOne,
    PlaneTwo,
    FourTwo,
    FourPairs,
    Bomb,
    Rocket,
}
use Kind::*;
impl Kind {
    fn label(self) -> &'static str {
        match self {
            Single => "单张",
            Pair => "对子",
            Three => "三张",
            ThreeOne => "三带一",
            ThreeTwo => "三带二",
            Straight => "顺子",
            Pairs => "连对",
            Plane => "飞机",
            PlaneOne => "飞机带单",
            PlaneTwo => "飞机带对",
            FourTwo => "四带二",
            FourPairs => "四带两对",
            Bomb => "炸弹",
            Rocket => "王炸",
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Move {
    kind: Kind,
    high: usize,
    n: usize,
    take: Counts,
}
impl Move {
    fn beats(self, other: Self) -> bool {
        if self.kind == other.kind {
            return self.n == other.n && self.high > other.high;
        }
        self.kind == Rocket || (self.kind == Bomb && other.kind != Rocket)
    }
    fn cards(self, hand: &[u8]) -> Vec<u8> {
        let mut left = self.take;
        hand.iter()
            .copied()
            .filter(|&c| {
                let k = rank(c);
                if left[k] == 0 {
                    return false;
                }
                left[k] -= 1;
                true
            })
            .collect()
    }
    fn power(self) -> bool {
        matches!(self.kind, Bomb | Rocket)
    }
    fn in_body(self, r: usize) -> bool {
        let length = match self.kind {
            PlaneOne => self.n / 4,
            PlaneTwo => self.n / 5,
            ThreeOne | ThreeTwo | FourTwo | FourPairs => 1,
            _ => 0,
        };
        r <= self.high && r + length > self.high
    }
}
// Single wings can share a rank, but cannot come from the body of the
// plane. Pair wings must have distinct ranks, enforced by the next start.
fn attach(out: &mut Vec<Move>, available: &Counts, m: Move, start: usize, left: usize, pair: bool) {
    if left == 0 {
        out.push(m);
        return;
    }
    let n = if pair { 2 } else { 1 };
    for (i, &have) in available.iter().enumerate().skip(start) {
        if have < m.take[i] + n || m.in_body(i) {
            continue;
        }
        let mut next = m;
        next.take[i] += n;
        attach(out, available, next, i + usize::from(pair), left - 1, pair);
    }
}
fn patterns(c: Counts) -> Vec<Move> {
    let mut out = vec![];
    for copies in 1..=4 {
        for lo in 3..18 {
            let mut take = [0; 18];
            for hi in lo..18 {
                if c[hi] < copies || (hi > lo && (hi > 14 || copies == 4)) {
                    break;
                }
                take[hi] = copies;
                let span = hi - lo + 1;
                let kind = match (copies, span) {
                    (1, 1) => Single,
                    (2, 1) => Pair,
                    (3, 1) => Three,
                    (4, 1) => Bomb,
                    (1, 5..) => Straight,
                    (2, 3..) => Pairs,
                    (3, 2..) => Plane,
                    _ => continue,
                };
                let m = Move {
                    kind,
                    high: hi,
                    n: span * copies as usize,
                    take,
                };
                out.push(m);
                if copies >= 3 {
                    let (one, two, wings) = match kind {
                        Three => (ThreeOne, ThreeTwo, 1),
                        Plane => (PlaneOne, PlaneTwo, span),
                        _ => (FourTwo, FourPairs, 2),
                    };
                    let singles = Move {
                        kind: one,
                        n: m.n + wings,
                        ..m
                    };
                    let pairs = Move {
                        kind: two,
                        n: m.n + wings * 2,
                        ..m
                    };
                    attach(&mut out, &c, singles, 3, wings, false);
                    attach(&mut out, &c, pairs, 3, wings, true);
                }
            }
        }
    }
    if c[16] > 0 && c[17] > 0 {
        let mut take = [0; 18];
        take[16] = 1;
        take[17] = 1;
        out.push(Move {
            kind: Rocket,
            high: 17,
            n: 2,
            take,
        });
    }
    out
}
fn subtract(mut c: Counts, m: &Move) -> Option<Counts> {
    for (v, &n) in c.iter_mut().zip(&m.take) {
        *v = v.checked_sub(n)?;
    }
    Some(c)
}
// Each partition has some group containing the lowest outstanding card.
// Anchor on it to avoid exploring all permutations of a decomposition.
struct Plans<'a> {
    choices: [Vec<&'a Move>; 18],
    memo: HashMap<Counts, i32>,
    remaining: usize,
}

// With at most three cards the only possible one-play finishes are
// a single, pair, triple or rocket. Use the public bottom and played
// physical cards to constrain which of these can still be held.
#[derive(Default)]
struct ShortHand {
    n: usize,
    ranks: u32,
    rocket: bool,
}
impl ShortHand {
    fn possible(n: usize, unseen: u64, bottom: &[u8]) -> Self {
        let remains = |&card: &u8| unseen & (1 << card) != 0;
        let mut counts = [0u8; 18];
        for card in (0..54).filter(remains) {
            counts[rank(card)] += 1;
        }
        let known = bottom.iter().copied().filter(remains).map(rank);
        let mut ranks = 0;
        for (r, &copies) in counts.iter().enumerate() {
            if usize::from(copies) >= n && known.clone().all(|k| k == r) {
                ranks |= 1 << r;
            }
        }
        let rocket = n == 2 && counts[16] == 1 && counts[17] == 1 && known.clone().all(|k| k >= 16);
        Self { n, ranks, rocket }
    }
    fn replies(&self, m: Move) -> u32 {
        let higher = if self.n == m.n && !m.power() {
            (self.ranks >> (m.high + 1)).count_ones()
        } else {
            0
        };
        higher + u32::from(self.rocket && m.kind != Rocket)
    }
}
impl<'a> Plans<'a> {
    fn new(moves: &'a [Move]) -> Self {
        let choices = std::array::from_fn(|r| {
            let mut v: Vec<_> = moves.iter().filter(|m| m.take[r] > 0).collect();
            v.sort_by_key(|m| std::cmp::Reverse(m.n));
            v
        });
        Self {
            choices,
            memo: HashMap::new(),
            remaining: 30000,
        }
    }
    fn cost(&mut self, c: Counts) -> i32 {
        let Some(low) = c.iter().position(|&v| v > 0) else {
            return 0;
        };
        if let Some(&v) = self.memo.get(&c) {
            return v;
        }
        let mut best = 0;
        for (r, &n) in c.iter().enumerate() {
            if n != 0 {
                best += if n == 4 {
                    22
                } else if r >= 15 {
                    48
                } else {
                    100
                };
            }
        }
        if self.remaining == 0 {
            return best;
        }
        for i in 0..self.choices[low].len() {
            if self.remaining == 0 {
                break;
            }
            self.remaining -= 1;
            let m = self.choices[low][i];
            if let Some(next) = subtract(c, m) {
                let weight = if m.power() {
                    18
                } else if m.high >= 14 {
                    55
                } else {
                    92
                };
                best = best.min(weight + self.cost(next));
            }
        }
        self.memo.insert(c, best);
        best
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Deal {
    hands: [Vec<u8>; 3],
    bottom: Vec<u8>,
    actor: usize,
    lord: Option<usize>,
    top_bid: u8,
    bidder: usize,
    bids: usize,
    previous: Option<Move>,
    leader: usize,
    plays: [u8; 3],
    passes: u8,
    multiplier: i32,
    spring: bool,
    winner: Option<usize>,
    events: Vec<Value>,
    redeals: u32,
}
impl Deal {
    pub(crate) fn new(deck: &[u8], actor: usize) -> Self {
        let hands = std::array::from_fn(|i| {
            let mut hand = deck[i * 17..(i + 1) * 17].to_vec();
            hand.sort_by_key(|&v| std::cmp::Reverse(rank(v)));
            hand
        });
        Self {
            hands,
            bottom: deck[51..].to_vec(),
            actor,
            lord: None,
            top_bid: 0,
            bidder: actor,
            bids: 0,
            previous: None,
            leader: actor,
            plays: [0; 3],
            passes: 0,
            multiplier: 1,
            spring: false,
            winner: None,
            events: vec![],
            redeals: 0,
        }
    }
    pub(crate) fn pending(&self, s: usize) -> bool {
        self.actor == s && self.winner.is_none()
    }
    fn bid(&mut self, n: u64, rng: &mut impl Rng) -> Result<()> {
        if n > 3 || (n > 0 && n <= self.top_bid as u64) {
            return Err("叫分需要高于上家");
        }
        self.events.push(json!({"seat":self.actor,"bid":n}));
        if n > 0 {
            self.top_bid = n as u8;
            self.bidder = self.actor;
        }
        self.bids += 1;
        self.actor = (self.actor + 1) % 3;
        if self.bids == 3 || n == 3 {
            if self.top_bid == 0 {
                let mut deck: Vec<_> = (0..54).collect();
                deck.shuffle(rng);
                let resets = self.redeals.saturating_add(1);
                *self = Self::new(&deck, (self.actor + 1) % 3);
                self.redeals = resets;
            } else {
                self.actor = self.bidder;
                self.lord = Some(self.actor);
                self.leader = self.actor;
                let hand = &mut self.hands[self.actor];
                hand.extend(&self.bottom);
                hand.sort_by_key(|&v| std::cmp::Reverse(rank(v)));
            }
        }
        Ok(())
    }
    pub(crate) fn play(&mut self, action: &Value, rng: &mut impl Rng) -> Result<()> {
        if self.lord.is_none() {
            return self.bid(action["bid"].as_u64().ok_or("请叫分")?, rng);
        }
        let s = self.actor;
        if action["pass"] == true {
            if self.previous.is_none() {
                return Err("请先出牌");
            }
            self.events.push(json!({"seat":s,"pass":true}));
            self.passes += 1;
            if self.passes == 2 {
                self.previous = None;
                self.passes = 0;
            }
        } else {
            let mut cards: Vec<u8> =
                serde_json::from_value(action["cards"].clone()).map_err(|_| "请选牌")?;
            let hand = &mut self.hands[s];
            selected(hand, &cards)?;
            let c = count(&cards);
            let m = patterns(c)
                .into_iter()
                .filter(|m| m.take == c && self.previous.is_none_or(|p| m.beats(p)))
                .min_by_key(|m| (m.kind != Plane, std::cmp::Reverse(m.high)))
                .ok_or("牌型不符或不够大")?;
            cards.sort_by_key(|&v| (!m.in_body(rank(v)), std::cmp::Reverse(rank(v))));
            hand.retain(|v| !cards.contains(v));
            self.plays[s] += 1;
            self.previous = Some(m);
            self.passes = 0;
            self.leader = s;
            if m.power() {
                self.multiplier *= 2;
            }
            self.events
                .push(json!({"seat":s,"cards":cards,"kind":m.kind.label()}));
            if hand.is_empty() {
                self.winner = Some(s);
                self.spring = if Some(s) == self.lord {
                    self.plays
                        .iter()
                        .enumerate()
                        .all(|(i, &n)| i == s || n == 0)
                } else {
                    self.plays[self.bidder] == 1
                };
                if self.spring {
                    self.multiplier *= 2;
                }
                return Ok(());
            }
        }
        self.actor = (s + 1) % 3;
        Ok(())
    }
    pub(crate) fn scores(&self) -> Option<Vec<i32>> {
        let winner = self.winner?;
        let point =
            self.top_bid as i32 * self.multiplier * if winner == self.bidder { 1 } else { -1 };
        Some(
            (0..3)
                .map(|i| if i == self.bidder { 2 * point } else { -point })
                .collect(),
        )
    }
    pub(crate) fn view(&self, s: usize) -> Value {
        if s >= self.hands.len() {
            return Value::Null;
        }
        let actor = self.pending(self.actor).then_some(self.actor);
        let mut v = json!({"hand":self.hands[s],"counts":self.hands.each_ref().map(Vec::len),"actor":actor,
            "lord":self.lord,"bid":self.top_bid,"multiplier":self.multiplier,"redeals":self.redeals,
            "pass":actor.is_some() && self.previous.is_some(),"events":self.events,"winner":self.winner,"spring":self.spring});
        if self.lord.is_some() {
            v["bottom"] = json!(self.bottom);
        }
        if self.winner.is_some() {
            v["hands"] = json!(self.hands);
        }
        v
    }
    pub(crate) fn action(&self) -> Value {
        let me = self.actor;
        let hand = &self.hands[me];
        let c = count(hand);
        let Some(lord) = self.lord else {
            let strength = 3 * c[17]
                + 2 * c[16]
                + c[15]
                + c[14] / 2
                + 3 * c.iter().filter(|&&n| n == 4).count() as u8;
            let offer = match strength {
                0..=2 => 0,
                3..=4 => 1,
                5..=6 => 2,
                _ => 3,
            };
            return json!({"bid":if offer>self.top_bid{offer}else{0}});
        };
        // Never inspect another player's cards. The bottom is public after bidding.
        let ally = |i| me != lord && i != lord;
        let teammate_led = self.previous.is_some() && ally(self.leader);
        let enemy_left = (0..3)
            .filter(|&i| i != me && !ally(i))
            .map(|i| self.hands[i].len())
            .min()
            .unwrap();
        let next = (me + 1) % 3;
        let threat = if !ally(next) && self.hands[next].len() <= 3 {
            let mut unseen = (1u64 << 54) - 1;
            for &card in hand {
                unseen &= !(1u64 << card);
            }
            for event in &self.events {
                if let Some(ids) = event["cards"].as_array() {
                    for id in ids.iter().filter_map(Value::as_u64).filter(|&v| v < 54) {
                        unseen &= !(1u64 << id);
                    }
                }
            }
            let bottom = if next == lord {
                self.bottom.as_slice()
            } else {
                &[]
            };
            ShortHand::possible(self.hands[next].len(), unseen, bottom)
        } else {
            ShortHand::default()
        };
        let moves = patterns(c);
        let mut plans = Plans::new(&moves);
        let mut best = None;
        let passing_risk = self.previous.map_or(0, |p| threat.replies(p));
        let mut value = (true, true, i32::MAX);
        for m in moves
            .iter()
            .filter(|m| self.previous.is_none_or(|p| m.beats(p)))
        {
            if m.n == hand.len() {
                return json!({"cards":m.cards(hand)});
            }
            let rem = subtract(c, m).unwrap();
            let mut cost = plans.cost(rem) + m.high as i32 * 2;
            if m.power() {
                cost += if enemy_left <= 2 { 18 } else { 156 };
            }
            if !m.power() && (rem[16] + rem[17] == 1 && c[16] + c[17] == 2) {
                cost += 65;
            }
            if self.previous.is_none() {
                if m.n == enemy_left && enemy_left <= 3 {
                    cost += 160;
                }
                if ally(next) && self.hands[next].len() == m.n && m.n <= 2 && m.high < 11 {
                    cost -= 145;
                }
            }
            let replies = threat.replies(*m);
            if enemy_left == 1 && m.kind == Single && threat.n == 0 {
                cost -= m.high as i32 * 13;
            }
            // First look for a guaranteed stop. If none exists, cut down
            // the number of ranks that could finish over this play.
            let spend_bomb = teammate_led
                && passing_risk > 0
                && m.power()
                && !moves.iter().any(|tail| tail.take == rem);
            let key = (replies > 0, spend_bomb, cost + 14 * replies as i32);
            if key < value {
                best = Some(m);
                value = key;
            }
        }
        if let Some(m) = best {
            let rem = subtract(c, m).unwrap();
            let out_next = moves.iter().any(|tail| tail.take == rem);
            // Don't overtake a protected teammate. If the landlord is
            // next, cover their vulnerable lead even when they are short.
            let cover = passing_risk > threat.replies(*m);
            if (teammate_led && !cover && (!out_next || self.hands[self.leader].len() <= 2))
                || (self.previous.is_some()
                    && m.power()
                    && !out_next
                    && enemy_left > 4
                    && hand.len() > 7)
            {
                return json!({"pass":true});
            }
            return json!({"cards":m.cards(hand)});
        }
        json!({"pass":true})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn legal(ranks: &[usize], kind: Kind) -> bool {
        let mut c = [0; 18];
        for &r in ranks {
            c[r] += 1;
        }
        patterns(c).iter().any(|m| m.take == c && m.kind == kind)
    }
    #[test]
    fn wings_runs_and_power() {
        assert!(legal(&[3, 4, 5, 6, 7], Straight));
        assert!(!legal(&[11, 12, 13, 14, 15], Straight));
        assert!(legal(&[4, 4, 5, 5, 6, 6], Pairs));
        assert!(legal(&[4, 4, 4, 5, 5, 5, 9, 9], PlaneOne));
        assert!(!legal(&[4, 4, 4, 4, 5, 5, 5, 9], PlaneOne));
        assert!(legal(&[4, 4, 4, 5, 5, 5, 6, 6, 7, 7], PlaneTwo));
        assert!(legal(&[4, 4, 4, 4, 6, 6, 7, 7], FourPairs));
        assert!(legal(&[4, 4, 4, 4, 6, 6], FourTwo));
        assert!(legal(&[16, 17], Rocket));
        let all = patterns(count(&[4, 5, 6, 7, 52, 53]));
        let find = |kind| *all.iter().find(|m| m.kind == kind).unwrap();
        assert!(find(Rocket).beats(find(Bomb)));
        assert!(!find(FourTwo).beats(find(Bomb)));
        assert!(!legal(&[4, 4, 4, 5, 5, 5, 8, 8, 8, 8], PlaneTwo));
        assert!(legal(&[4, 4, 4, 5, 5, 5, 6, 6, 6, 9, 9, 9], PlaneOne));
        assert!(!legal(&[4, 4, 4, 4, 5, 5, 5, 6, 6, 6, 9, 9], PlaneOne));
    }
    fn following(previous: &[u8], mine: &[u8]) -> Deal {
        let mut d = Deal::new(&(0..54).collect::<Vec<_>>(), 2);
        d.lord = Some(1);
        d.bidder = 1;
        d.bottom.clear();
        d.hands[0] = mine.to_vec();
        d.hands[2] = previous.to_vec();
        d.hands[2].push(51);
        d.play(&json!({"cards":previous}), &mut rand::thread_rng())
            .unwrap();
        d
    }
    #[test]
    fn ambiguous_planes_match_the_lead_and_show_the_body_first() {
        let mut rng = rand::thread_rng();
        let four_triples = [16, 17, 18, 20, 21, 22, 24, 25, 26, 28, 29, 30];
        let low_wings = [4, 5, 6, 8, 9, 10, 12, 13, 14, 34, 38, 42];
        // The opening move is a pure plane. The same cards may instead
        // follow a three-section plane with single wings.
        let mut lead = following(&low_wings, &four_triples);
        lead.previous = None;
        lead.play(&json!({"cards":four_triples}), &mut rng).unwrap();
        assert_eq!(lead.previous.unwrap().kind, Plane);
        let mut d = following(&low_wings, &four_triples);
        d.play(&d.action(), &mut rng).unwrap();
        let m = d.previous.unwrap();
        assert_eq!((m.kind, m.high), (PlaneOne, 9));
        let high_wing = [16, 17, 18, 20, 21, 22, 24, 25, 26, 48, 49, 50];
        let mut d = following(&low_wings, &high_wing);
        d.play(&json!({"cards":high_wing}), &mut rng).unwrap();
        assert_eq!(d.previous.unwrap().high, 8);
        let shown: Vec<u8> =
            serde_json::from_value(d.events.last().unwrap()["cards"].clone()).unwrap();
        assert_eq!(&shown[9..], &[48, 49, 50]);
        let mut d = following(
            &low_wings,
            &[16, 17, 18, 20, 21, 22, 24, 25, 26, 28, 29, 32],
        );
        assert!(d
            .play(&json!({"cards":[16,17,18,20,21,22,24,25]}), &mut rng)
            .is_err());
    }
    #[test]
    fn farmer_covers_a_teammate_when_landlord_can_go_out() {
        let mut d = following(&[4], &[53, 12, 20, 32]);
        d.hands[1] = vec![52];
        d.hands[2] = vec![0];
        let first = d.action();
        assert_eq!(first["cards"], json!([53]));
        d.hands.swap(1, 2);
        assert_eq!(d.action(), first, "private card assignment must not matter");
        let mut d = following(&[4, 5], &[0, 1, 12, 13, 20, 32]);
        d.hands[1] = vec![48, 49];
        assert_eq!(d.action()["cards"], json!([0, 1]));
        let mut d = following(&[4, 5, 6], &[0, 1, 2, 12, 13, 14, 20, 32]);
        d.hands[1] = vec![48, 49, 50];
        assert_eq!(d.action()["cards"], json!([0, 1, 2]));
    }
    #[test]
    fn public_cards_can_protect_a_teammates_lead() {
        let mut d = following(&[20], &[12, 13, 14, 15, 36]);
        d.hands[1] = vec![8];
        d.bottom = vec![8];
        assert_eq!(d.action()["pass"], true);
        let mut d = following(&[52], &[12, 13, 14, 15, 36]);
        d.hands[1] = vec![0];
        d.events.insert(0, json!({"seat":1,"cards":[53]}));
        assert_eq!(d.action()["pass"], true);
        let mut d = following(&[4], &[52, 53, 12, 20, 32]);
        d.hands[1] = vec![48];
        d.bottom = vec![48];
        assert_eq!(d.action()["cards"], json!([52]));
    }
    #[test]
    fn final_play_closes_the_turn_for_all_seats_and_replay() {
        let mut rng = rand::thread_rng();
        for winner in [0, 1] {
            let mut r = crate::Round::Landlord(Deal::new(&(0..54).collect::<Vec<_>>(), 0));
            r.play(0, &json!({"bid":3}), &mut rng).unwrap();
            // Landlord opens with a 3. In the second deal the first farmer
            // beats it with a 6 and retains the lead for the rest of the hand.
            r.play(0, &json!({"cards":[4]}), &mut rng).unwrap();
            assert_eq!(r.view(1)["actor"], 1);
            assert_eq!(r.view(1)["pass"], true);
            if winner == 1 {
                r.play(1, &json!({"cards":[17]}), &mut rng).unwrap();
            }
            while r.scores().is_none() {
                for seat in [(winner + 1) % 3, (winner + 2) % 3] {
                    r.play(seat, &json!({"pass":true}), &mut rng).unwrap();
                }
                let v = r.view(winner);
                assert_eq!(v["actor"], winner);
                assert_eq!(v["pass"], false);
                r.play(winner, &json!({"cards":[v["hand"][0]]}), &mut rng)
                    .unwrap();
            }
            let factor = if winner == 0 { 1 } else { -1 };
            assert_eq!(
                r.scores(),
                Some(vec![12 * factor, -6 * factor, -6 * factor])
            );
            let replay = r.finished_view().unwrap();
            for v in (0..3).map(|s| r.view(s)).chain([replay]) {
                assert_eq!(v.get("actor"), Some(&Value::Null));
                assert_eq!(v["pass"], false);
                assert_eq!(v["winner"], winner);
                assert_eq!(v["spring"], true);
                assert_eq!(
                    v["events"].as_array().unwrap().last().unwrap()["seat"],
                    winner
                );
            }
            for s in 0..3 {
                assert!(!r.pending(s));
                assert!(r.play(s, &json!({"pass":true}), &mut rng).is_err());
            }
        }
    }
    #[test]
    fn bidding_redeal_and_trick() {
        let mut rng = rand::thread_rng();
        let mut d = Deal::new(&(0..54).collect::<Vec<_>>(), 0);
        for _ in 0..3 {
            d.bid(0, &mut rng).unwrap();
        }
        assert_eq!(d.redeals, 1);
        assert_eq!(d.actor, 1);
        assert!(d.view(1).get("bottom").is_none());
        d.bid(1, &mut rng).unwrap();
        assert!(d.bid(1, &mut rng).is_err());
        d.bid(3, &mut rng).unwrap();
        assert_eq!(d.hands[2].len(), 20);
        assert!(d.play(&json!({"pass":true}), &mut rng).is_err());
        let id = d.hands[2][0];
        assert!(d.play(&json!({"cards":[id,id]}), &mut rng).is_err());
        d.play(&json!({"cards":[id]}), &mut rng).unwrap();
        for _ in 0..2 {
            d.play(&json!({"pass":true}), &mut rng).unwrap();
        }
        assert!(d.previous.is_none());
        assert_eq!(d.actor, 2);
        d.hands[2] = vec![52, 53];
        d.play(&json!({"cards":[52,53]}), &mut rng).unwrap();
        assert_eq!(d.scores(), Some(vec![-12, -12, 24]));
    }
}
