//! A deterministic, seat-local partner. Scores below order actions only; they
//! are neither probabilities nor estimates of the value of a game.
use crate::cards::{beats, moves, rank, strength, wild, Play};
use serde::Serialize;
use std::collections::HashMap;

pub struct View<'a> {
    pub hand: &'a [u8],
    pub seat: usize,
    pub level: u8,
    pub counts: [usize; 4],
    pub top: Option<&'a Play>,
    pub leader: usize,
    pub played: &'a [u8],
}

#[derive(Clone, Debug, Serialize)]
pub struct Advice {
    pub play: Option<Play>,
    pub reason: String,
}

// Two bits per face store its multiplicity. A duplicate from the second
// deck can finish the hand even if the generator used the first copy.
fn faces(cards: &[u8]) -> u128 {
    cards.iter().map(|c| 1u128 << (2 * (c % 54))).sum()
}

fn power(p: &Play) -> bool {
    matches!(p.kind.as_str(), "bomb" | "flush" | "kings")
}

// Consume disjoint natural runs of one multiplicity. Bit 0 is rank 2 and
// bit 12 is the ace, which can also sit before the 2.
fn runs(mut mask: u16, length: usize) -> i32 {
    let low_ace = (1 << 12) | ((1 << (length - 1)) - 1);
    let mut n = 0;
    for run in std::iter::once(low_ace).chain((0..=13 - length).map(|i| ((1 << length) - 1) << i)) {
        if mask & run == run {
            mask &= !run;
            n += 1;
        }
    }
    n
}

#[derive(Clone, Copy, Default)]
struct Shape {
    burden: i32,
    bombs: i32,
    flushes: i32,
    loose: i32,
}

// Cheap approximation for long hands. Reserve natural bombs, find intact
// runs, then pair leftover triples with pairs. Track suited potential apart
// from the rank-only partition so a particular suit can be spared.
fn shape(mut key: u128, level: u8) -> Shape {
    let mut counts = [0usize; 17];
    let mut suits = [0u16; 4];
    let mut out = Shape::default();
    while key != 0 {
        let id = (key.trailing_zeros() / 2) as u8;
        let amount = (key >> (id * 2)) & 3;
        key &= !(3u128 << (id * 2));
        let r = rank(id);
        counts[r as usize] += amount as usize;
        if r <= 14 {
            suits[(id % 4) as usize] |= 1 << (r - 2);
        }
        if wild(id, level) {
            out.burden -= amount as i32 * 15;
        }
    }
    let mut masks = [0u16; 4];
    for (r, &amount) in counts.iter().enumerate().skip(2) {
        if amount == 0 {
            continue;
        }
        if amount >= 4 {
            out.bombs += 1;
            out.burden -= 12 + (amount as i32 - 4) * 3;
            continue;
        }
        let control = r >= 15 || r == level as usize;
        out.burden += if control {
            9
        } else if r >= 12 {
            16
        } else {
            24
        };
        if r <= 14 {
            masks[amount] |= 1 << (r - 2);
        }
        if amount == 1 && !control && r < 12 {
            out.loose += 1;
        }
    }
    if counts[15] + counts[16] == 4 {
        out.bombs += 1;
        out.burden -= 30;
    }
    let tubes = runs(masks[2], 3);
    let plates = runs(masks[3], 2);
    let full =
        (masks[2].count_ones() as i32 - tubes * 3).min(masks[3].count_ones() as i32 - plates * 2);
    out.flushes = suits.iter().map(|&suit| runs(suit, 5)).sum();
    out.burden -= 72 * runs(masks[1], 5) + 36 * tubes + 18 * plates + 14 * full;
    out.burden += out.loose * 5 - out.flushes * 26;
    out
}

struct Table {
    partner: usize,
    partner_leads: bool,
    partner_first: bool,
    block: bool,
    urgent: bool,
    highest_unseen: u8,
}

impl Table {
    fn new(v: &View<'_>) -> Self {
        let partner = (v.seat + 2) % 4;
        let partner_leads = v.top.is_some() && v.leader == partner;
        let partner_first = v.counts[(v.seat + 1) % 4] == 0;
        let mut seen = 0u128;
        for id in v
            .hand
            .iter()
            .chain(v.played)
            .chain(v.top.into_iter().flat_map(|p| &p.cards))
        {
            seen |= 1u128 << id;
        }
        // Each bound is computed from the union of unseen cards. Distinct
        // seats may hold the cards, so these are possibilities, not reads.
        let mut count = [0usize; 18];
        let mut wilds = 0;
        for id in 0..108 {
            if seen & (1u128 << id) == 0 {
                if wild(id, v.level) {
                    wilds += 1;
                } else {
                    count[strength(id, v.level) as usize] += 1;
                }
            }
        }
        let highest = |size: usize| {
            (2..=17)
                .rev()
                .find(|&r| {
                    let extra = if r <= 15 { wilds } else { 0 };
                    count[r] + extra >= size
                })
                .unwrap_or(0) as u8
        };
        let highest_unseen = highest(1);
        // A player who has already passed cannot go out on this trick if
        // we pass too. Look only as far as the current winning seat.
        let block = v.top.is_some_and(|top| {
            top.cards.len() <= 3
                && top.high < highest(top.cards.len())
                && (1..4)
                    .map(|offset| (v.seat + offset) % 4)
                    .take_while(|&seat| seat != v.leader)
                    .any(|seat| seat != partner && v.counts[seat] == top.cards.len())
        });
        let urgent = block || (v.top.is_some() && !partner_leads && v.counts[v.leader] <= 2);
        Self {
            partner,
            partner_leads,
            partner_first,
            block,
            urgent,
            highest_unseen,
        }
    }

    fn pass(&self, v: &View<'_>, has_beat: bool, bomb_only: bool) -> (i32, String) {
        if !has_beat {
            return (0, "没有能压过这一手的牌。".into());
        }
        let (score, reason) = if self.block {
            (-24, "后面有对手可能一手走完，过牌有风险。")
        } else if self.partner_leads {
            if v.counts[self.partner] == 0 {
                (400, "对家已出完，若无人再压就由你接风。")
            } else {
                (400, "对家暂时领先，留住大牌让对家争取再领。")
            }
        } else if self.urgent {
            (-24, "若让出牌权，对方可能很快收尾。")
        } else if bomb_only {
            (0, "只能动用炸弹或同花顺，先留住控场牌。")
        } else {
            (0, "保留手牌结构，等待下一次接牌。")
        };
        (score, reason.into())
    }
}

struct Choice {
    score: i32,
    play: Option<Play>,
    reason: String,
}

fn evaluate(
    v: &View<'_>,
    t: &Table,
    p: &Play,
    before: Shape,
    left: Shape,
    tail: bool,
) -> (i32, String) {
    let n = p.cards.len();
    if n == v.hand.len() {
        return (1000, "这一手能直接出完。".into());
    }
    let bomb = power(p);
    let split = !bomb && (left.bombs < before.bombs || left.flushes < before.flushes);
    let uses_wild = p.cards.iter().any(|&id| wild(id, v.level));
    let control_single = p.kind == "single" && p.high >= t.highest_unseen;
    let high = i32::from(p.high);
    let mut score = (before.burden - left.burden).clamp(-80, 72) + n as i32 * 2;
    if split {
        score -= 55;
    }
    if uses_wild {
        score -= 8;
    }
    if bomb {
        score -= 104 + n as i32 * 2 + high;
    } else if let Some(top) = v.top {
        score += 11 - (high - i32::from(top.high)) * 2;
    } else {
        score -= high;
    }
    if tail {
        // After winning the lead we need only one more uninterrupted turn.
        score += 74;
        if bomb {
            score += 110;
        }
        if control_single {
            score += 28;
        }
    }
    let mut feed = false;
    let mut avoid = false;
    if v.top.is_none() {
        let opponents = [v.counts[(v.seat + 1) % 4], v.counts[(v.seat + 3) % 4]];
        if !bomb && n <= 3 && opponents.contains(&n) && !control_single {
            score -= 103 - 3 * high;
            avoid = true;
        }
        if n <= 2 && n == v.counts[t.partner] && !avoid && high <= 11 && !split {
            score += if t.partner_first { 115 } else { 58 };
            feed = true;
        }
    } else if t.urgent {
        if bomb {
            score += if t.block { 188 } else { 162 };
        } else {
            score += 76;
            if t.block {
                score += high * 4;
                if control_single {
                    score += 80;
                }
            }
        }
    }
    let reason = if t.block {
        "后面有对手可能一手出完，抬高接牌门槛。".into()
    } else if feed && n == 1 {
        "对家只剩一张，领小单给对家接牌机会。".into()
    } else if feed {
        "对家剩两张，若是对子就有机会接走。".into()
    } else if tail {
        format!("余下 {} 张可组成一手，拿到牌权就能走。", v.hand.len() - n)
    } else if avoid {
        "有对手剩牌数正好相同，可能接走。".into()
    } else if t.urgent && v.counts[v.leader] == 0 {
        "争取截住这一手，避免对方接风。".into()
    } else if t.urgent {
        "领牌的对手只剩一两张，尽量抢回牌权。".into()
    } else if split {
        "要拆开炸弹或同花顺，留意之后的控场能力。".into()
    } else if bomb {
        "用强牌抢回主动，消耗一次控场机会。".into()
    } else if control_single {
        "按已知牌面，没有更大的单张。".into()
    } else if left.loose < before.loose {
        "减少小单张，收尾时更容易出完。".into()
    } else if v.top.is_some() {
        "用同型牌接手，争取下轮先出。".into()
    } else if n >= 3 {
        format!("一次带走 {n} 张，减少剩牌。")
    } else if high <= 11 {
        "先领出小牌，留大牌接手。".into()
    } else {
        "用高牌开局，争取连续领牌。".into()
    };
    (score, reason)
}

/// Best first, with up to three distinct declarations plus a legal pass.
/// Only one legal-action enumeration is needed for the whole comparison.
pub fn suggest(v: &View<'_>) -> Vec<Advice> {
    if v.hand.is_empty() {
        return vec![];
    }
    let table = Table::new(v);
    let all = faces(v.hand);
    let before = shape(all, v.level);
    let actions = moves(v.hand, v.level);
    let mut states = HashMap::<u128, (bool, Option<Shape>)>::new();
    // Even the largest legal action (eight equal cards and two wilds)
    // can remove at most ten cards.
    if v.hand.len() <= 20 {
        for p in &actions {
            states.insert(faces(&p.cards), (true, None));
        }
    }
    let mut choices = Vec::<Choice>::new();
    let mut bomb_only = true;
    for p in actions {
        if v.top.is_some_and(|top| !beats(&p, top)) {
            continue;
        }
        bomb_only &= power(&p);
        let rest = all - faces(&p.cards);
        let (tail, cached) = states.entry(rest).or_default();
        let left = *cached.get_or_insert_with(|| shape(rest, v.level));
        let (score, reason) = evaluate(v, &table, &p, before, left, *tail);
        let matches = |c: &Choice| {
            c.play.as_ref().is_some_and(|q| {
                p.kind == q.kind && p.high == q.high && p.cards.len() == q.cards.len()
            })
        };
        if let Some(i) = choices.iter().position(matches) {
            if choices[i].score >= score {
                continue;
            }
            choices.remove(i);
        }
        let i = choices.partition_point(|c| c.score >= score);
        if i < 3 {
            choices.insert(
                i,
                Choice {
                    score,
                    play: Some(p),
                    reason,
                },
            );
            choices.truncate(3);
        }
    }
    if v.top.is_some() {
        let (score, reason) = table.pass(v, !choices.is_empty(), bomb_only);
        let i = choices.partition_point(|c| c.score >= score);
        choices.insert(
            i,
            Choice {
                score,
                play: None,
                reason,
            },
        );
    }
    choices
        .into_iter()
        .map(|c| Advice {
            play: c.play,
            reason: c.reason,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cards::resolve;
    use crate::game::Game;
    use rand::{rngs::StdRng, seq::SliceRandom, SeedableRng};

    fn table(hand: &[u8]) -> View<'_> {
        View {
            hand,
            seat: 0,
            level: 2,
            counts: [hand.len(), 8, 8, 8],
            top: None,
            leader: 0,
            played: &[],
        }
    }

    #[test]
    fn guard_partner_lead_except_for_exit_or_immediate_threat() {
        let lead = resolve(&[4], 2).remove(0);
        let mut v = table(&[12, 36, 53]);
        v.top = Some(&lead);
        v.leader = 2;
        assert!(suggest(&v)[0].play.is_none());
        v.counts[2] = 0;
        assert!(suggest(&v)[0].reason.contains("接风"));
        v.counts[1] = 1;
        assert_eq!(suggest(&v)[0].play.as_ref().unwrap().high, 17);
        v.counts[1] = 8;
        v.hand = &[12];
        v.counts[0] = 1;
        assert_eq!(suggest(&v)[0].play.as_ref().unwrap().cards, [12]);
    }

    #[test]
    fn feed_a_partner_but_do_not_send_a_single_to_the_next_opponent() {
        let mut v = table(&[4, 24, 25, 44]);
        v.counts[2] = 1;
        assert_eq!(suggest(&v)[0].play.as_ref().unwrap().cards, [4]);
        v.counts[1] = 1;
        assert_eq!(suggest(&v)[0].play.as_ref().unwrap().kind, "pair");
    }

    #[test]
    fn do_not_overtake_a_safe_partner_pair() {
        let top = resolve(&[48, 49], 2).remove(0);
        let mut v = table(&[0, 1, 8, 13, 29]);
        v.top = Some(&top);
        v.leader = 2;
        v.counts[1] = 2;
        // Both wilds, all other level cards and one of each joker are gone.
        // Nobody else can hold a better pair than our partner's aces.
        v.played = &[2, 3, 54, 55, 56, 57, 52, 53];
        let a = suggest(&v);
        assert!(a[0].play.is_none());
        assert_eq!(a[1].play.as_ref().unwrap().high, 15);
    }

    #[test]
    fn spend_the_off_suit_seven_to_keep_a_straight_flush() {
        let top = resolve(&[17], 2).remove(0);
        let mut v = table(&[12, 16, 20, 24, 28, 21, 44, 40]);
        v.top = Some(&top);
        v.leader = 3;
        let a = suggest(&v);
        assert_eq!(a[0].play.as_ref().unwrap().cards, [21]);
    }

    #[test]
    fn save_bombs_unless_winning_control_matters() {
        let top = resolve(&[48, 49], 2).remove(0);
        let mut v = table(&[8, 9, 10, 11, 32, 40]);
        v.top = Some(&top);
        v.leader = 3;
        assert!(suggest(&v)[0].play.is_none());
        v.counts[3] = 1;
        assert_eq!(suggest(&v)[0].play.as_ref().unwrap().kind, "bomb");
        v.hand = &[4, 5, 20];
        let a = suggest(&v);
        assert_eq!(a.len(), 1);
        assert!(a[0].play.is_none());
    }

    #[test]
    fn a_wild_can_switch_groups_to_follow_three_tens() {
        let top = resolve(&[32, 33, 34], 2).remove(0);
        let mut v = table(&[15, 19, 23, 27, 31, 20, 21, 22, 40, 41, 43, 2]);
        v.top = Some(&top);
        v.leader = 3;
        let a = suggest(&v);
        let response = a[0].play.as_ref().unwrap();
        assert_eq!(response.kind, "triple");
        assert_eq!(response.high, 12);
        assert!(!response.cards.contains(&2));
    }

    #[test]
    fn exact_tail_with_identical_faces_and_seen_jokers() {
        let mut v = table(&[24, 78, 32, 33, 34, 35]);
        let top = resolve(&[48, 49], 2).remove(0);
        v.top = Some(&top);
        v.leader = 3;
        let a = suggest(&v);
        assert_eq!(a[0].play.as_ref().unwrap().kind, "bomb");
        assert!(a[0].reason.contains("余下 2 张"));
        let mut v = table(&[4, 52]);
        v.counts = [2, 1, 0, 1];
        v.played = &[53, 107];
        assert_eq!(suggest(&v)[0].play.as_ref().unwrap().cards, [52]);
    }

    #[test]
    fn recommendations_are_legal_from_all_four_seats() {
        let mut rng = StdRng::seed_from_u64(20261229);
        for level in [2, 7, 14] {
            let mut deck: Vec<_> = (0..108).collect();
            deck.shuffle(&mut rng);
            let mut g = Game::new(deck, level, 0);
            let mut played = vec![];
            for _ in 0..432 {
                if g.phase != "play" {
                    break;
                }
                let seat = g.turn;
                let v = View {
                    seat,
                    hand: &g.hands[seat],
                    level,
                    counts: std::array::from_fn(|i| g.hands[i].len()),
                    top: g.top.as_ref(),
                    leader: g.leader,
                    played: &played,
                };
                let options = suggest(&v);
                assert!(!options.is_empty() && options.len() <= 4);
                assert_eq!(options.iter().any(|a| a.play.is_none()), g.top.is_some());
                for option in &options {
                    assert!(!option.reason.is_empty());
                    if let Some(p) = &option.play {
                        assert!(p.cards.iter().all(|c| v.hand.contains(c)));
                        assert!(resolve(&p.cards, level).contains(p));
                        assert!(v.top.is_none_or(|t| beats(p, t)));
                    }
                }
                if let Some(p) = &options[0].play {
                    g.apply(seat, "play", &p.cards, &p.kind, p.high).unwrap();
                    played.extend_from_slice(&p.cards);
                } else {
                    g.apply(seat, "pass", &[], "", 0).unwrap();
                }
            }
            assert!(g.winner.is_some());
        }
    }
}
