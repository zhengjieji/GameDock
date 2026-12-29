//! A deterministic, seat-local partner. Scores below order actions only; they
//! are neither probabilities nor estimates of the value of a game.
use crate::cards::{beats, moves, wild, Play};
use serde::Serialize;
mod endgame;
mod plan;
mod table;
use plan::{Plan, Planner};
use table::Table;

pub struct View<'a> {
    pub hand: &'a [u8],
    pub seat: usize,
    pub level: u8,
    pub counts: [usize; 4],
    pub top: Option<&'a Play>,
    pub leader: usize,
    pub played: &'a [u8],
    pub history: &'a [crate::game::Event],
}

#[derive(Clone, Debug, Serialize)]
pub struct Advice {
    pub play: Option<Play>,
    pub reason: String,
    pub plan: Outlook,
}

/// One disjoint partition of the cards still held after the action.
/// Controls are estimated. Only secure groups rule out all opposing replies.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct Outlook {
    pub role: &'static str,
    pub turns: u8,
    pub controls: u8,
    pub secure: u8,
    pub weak: u8,
    pub bombs: u8,
    pub endgame: bool,
}

fn power(p: &Play) -> bool {
    matches!(p.kind.as_str(), "bomb" | "flush" | "kings")
}

// A player can be the runner at the start and become the supporting
// hand as their partner sheds cards. Re-evaluate the role every turn.
enum Role {
    Run,
    Support,
    Develop,
}

impl Table {
    fn role(&self, v: &View<'_>, plan: Plan) -> Role {
        let mate = v.counts[self.partner];
        let losses = plan.turns - plan.controls;
        if mate == 0 || losses <= 1 || (losses <= 2 && plan.controls >= 2 && mate > 4) {
            Role::Run
        } else if mate <= 6 || (losses >= 4 && (mate < v.hand.len() || plan.controls <= 1)) {
            Role::Support
        } else {
            Role::Develop
        }
    }

    fn pass(&self, v: &View<'_>, plan: Plan, has_beat: bool, bomb_only: bool) -> (i32, String) {
        if !has_beat {
            return (0, "没有能压过这一手的牌。".into());
        }
        let (score, reason) = if self.block {
            (-44, "后面有对手可能一手走完，过牌有风险。")
        } else if self.yield_exit {
            (260, "对家还没跟牌，留这手小牌给对家试着接走。")
        } else if self.partner_leads {
            match v.counts[self.partner] {
                0 => (400, "对家已出完，若无人再压就由你接风。"),
                1..=2 => (300, "对家只剩一两张，让对家先收尾。"),
                _ if matches!(self.role(v, plan), Role::Run) && !bomb_only => {
                    (95, "对家在控牌，除非接手能很快走完，否则先让。")
                }
                _ => (180, "对家暂时领先，留住大牌让对家争取再领。"),
            }
        } else if self.urgent {
            (-44, "若让出牌权，对方可能很快收尾。")
        } else if bomb_only {
            (0, "只能动用炸弹或同花顺，先留住控场牌。")
        } else {
            (0, "保留手牌结构，等待下一次接牌。")
        };
        (score, reason.into())
    }

    fn score(
        &self,
        v: &View<'_>,
        p: &Play,
        before: Plan,
        left: Plan,
        mut role: &'static str,
    ) -> (i32, String, &'static str) {
        if p.cards.len() == v.hand.len() {
            return (1000, "这一手能直接出完。".into(), "run");
        }
        let n = p.cards.len();
        let high = i32::from(p.high);
        let bomb = power(p);
        let split = !bomb && left.bombs < before.bombs;
        let tail = left.turns == 1;
        let same_control = self.ceiling(p);
        let safe = self.secure(p);
        let mut score = (before.debt - left.debt).clamp(-100, 70) + n as i32 * 2;
        if split {
            score -= 46;
        }
        if p.cards.iter().any(|&id| wild(id, v.level)) {
            score -= 7;
        }
        if bomb {
            score -= 105 + n as i32 * 2 + high;
        } else if let Some(top) = v.top {
            score += 10 - (high - i32::from(top.high)) * 2;
        } else {
            score -= high;
        }

        let mate = v.counts[self.partner];
        // Lead all provably unanswerable groups before the last exposed
        // group. With a partner already finishing, let them hold the lead.
        if safe && left.secure + 1 >= left.turns && (!self.partner_leads || mate > 2 || self.block)
        {
            let reason = if tail {
                format!("对手压不住，余下 {} 张可一手走完。", v.hand.len() - n)
            } else {
                format!("先连走控牌，再出最后一手，还剩 {} 手。", left.turns)
            };
            return (
                600 - 10 * i32::from(left.turns) + score.clamp(-4, 4),
                reason,
                "run",
            );
        }
        if tail {
            score += 60 + if bomb { 133 } else { 0 } + if same_control { 44 } else { 0 };
        }
        // Raising reopens the trick for players who passed earlier,
        // including the last leader. Don't give them a cheap last play.
        if v.top.is_some() && !bomb && self.opponents.iter().any(|&s| self.danger(v, s, p)) {
            score -= 52;
        }
        let mut reason = None;
        if v.top.is_none() {
            let support = role == "support";
            let first = self.opponents[0];
            let threat = self
                .opponents
                .iter()
                .copied()
                .find(|&s| self.danger(v, s, p));
            let mate_signal = self.affinity(self.partner, p);
            let opponents = self.opponents.map(|s| self.affinity(s, p));
            let pressure = opponents[0] + opponents[1];
            let reclaim = left.recover(p);
            let cheap = high <= 11 && !bomb && !split && !same_control;

            if self.partner_first
                && mate == 1
                && n == 1
                && self.can_exit(v, self.partner, p)
                && !self.earlier_chance(self.partner, p)
                && !split
            {
                score += 112;
                role = "support";
                reason = Some("下家已走，对家先接这张单牌，有机会直接出完。");
            } else if let Some(seat) = threat {
                score -= if self.earlier_chance(seat, p) {
                    30
                } else if seat == first {
                    132
                } else {
                    102
                };
                reason = Some("对手可能同型接走，这手有送牌风险。");
            } else if cheap {
                // A partner with two cards may have either a pair or two
                // singles. A pass on a low opposing pair changes this lead.
                let fits = mate == n
                    && (n <= 3 || mate_signal > 0)
                    && self.can_exit(v, self.partner, p)
                    && !self.earlier_chance(self.partner, p);
                if fits && mate_signal >= 0 {
                    role = "support";
                    score += if self.partner_first { 105 } else { 72 };
                    reason = Some(match n {
                        1 => "对家只剩一张，领小单给对家接牌机会。",
                        2 => "对家剩两张，若是对子就有机会接走。",
                        _ => "对家剩牌数吻合，试送同型牌让对家收尾。",
                    });
                } else if n == 1 && mate == 2 && self.passed_pair() {
                    role = "support";
                    score += 54;
                    reason = Some("对家让过小对，可能剩两张散牌，先送小单。");
                }
                if mate > 0 {
                    score += mate_signal * if support { 11 } else { 5 };
                    if reason.is_none() && support && mate_signal > 0 {
                        reason = Some("对家出过同型牌，领小牌给对家上手。");
                    }
                }
                score -= pressure * if mate == 0 { 6 } else { 4 };
                if reclaim {
                    score += if support { 13 } else { 23 };
                    if reason.is_none() {
                        reason = Some("先走小牌，留同型大牌接回牌权。");
                    }
                } else if reason.is_none() && pressure < 0 {
                    reason = Some("对手让过这类小牌，再试一次同型。");
                }
            }

            if matches!(self.role(v, before), Role::Run) && left.controls + 1 >= left.turns {
                if !bomb && !split && (same_control || safe) {
                    score += 28;
                }
                if bomb && left.turns > 1 && left.bombs + 1 >= left.turns {
                    score += 114;
                }
            }
        } else if self.urgent {
            if bomb {
                score += if self.block { 186 } else { 158 };
            } else {
                score += 72 + if self.block { high * 4 } else { high };
                if same_control {
                    score += if self.block { 80 } else { 24 };
                }
            }
            reason = Some(if self.block {
                "后面有对手可能一手出完，抬高接牌门槛。"
            } else if v.counts[v.leader] == 0 {
                "争取截住这一手，避免对方接风。"
            } else {
                "领牌的对手只剩一两张，尽量抢回牌权。"
            });
        } else if (bomb || same_control)
            && !self.partner_leads
            && !tail
            && left.controls + 1 >= left.turns
        {
            score += if bomb { 124 } else { 155 };
            role = "run";
            reason = Some("余牌最多只一手缺少控制，争取连续领出。");
        } else if bomb
            && !self.partner_leads
            && mate == 1
            && left.weak > 0
            && v.counts[self.opponents[0]] != 1
            && !tail
        {
            score += 134;
            role = "support";
            reason = Some("抢回牌权后领小单，争取送走只剩一张的对家。");
        }

        let reason = if let Some(text) = reason {
            text.into()
        } else if tail {
            role = "run";
            format!("余下 {} 张可组成一手，拿到牌权就能走。", v.hand.len() - n)
        } else if split {
            "要拆开炸弹或同花顺，留意之后的控场能力。".into()
        } else if bomb {
            "用强牌抢回主动，消耗一次控场机会。".into()
        } else if same_control {
            "按已知牌面，没有更大的同型牌。".into()
        } else if left.weak < before.weak {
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
        (score, reason, role)
    }
}

struct Choice {
    score: i32,
    flush_high: u8,
    play: Option<Play>,
    reason: String,
    left: Plan,
    role: &'static str,
    endgame: bool,
}

impl Choice {
    fn advice(self) -> Advice {
        Advice {
            play: self.play,
            reason: self.reason,
            plan: self.left.outlook(self.role, self.endgame),
        }
    }
}

impl Plan {
    fn outlook(self, role: &'static str, endgame: bool) -> Outlook {
        Outlook {
            role,
            turns: self.turns,
            controls: self.controls,
            secure: self.secure,
            weak: self.weak,
            bombs: self.bombs,
            endgame,
        }
    }
}

/// Evaluate the cards remaining after a declaration in a replay.
pub fn remaining(
    hand: &[u8],
    level: u8,
    played: &[u8],
    seat: usize,
    counts: [usize; 4],
    history: &[crate::game::Event],
) -> Outlook {
    let actions = moves(hand, level);
    if actions.is_empty()
        || seat >= 4
        || counts.iter().any(|&n| n > 27)
        || played.len() > 108
        || played.iter().any(|&id| id >= 108)
        || history.iter().any(|event| {
            event.seat >= 4
                || event.to.is_some_and(|s| s >= 4)
                || event
                    .play
                    .as_ref()
                    .is_some_and(|p| p.cards.iter().any(|&id| id >= 108))
        })
    {
        return Plan::default().outlook("develop", false);
    }
    let table = Table::new(&View {
        hand,
        seat,
        level,
        counts,
        played,
        leader: seat,
        top: None,
        history,
    });
    let mut planner = Planner::new(hand, level, &actions, &table);
    planner.solve(planner.all).outlook("develop", false)
}

fn evaluate(v: &View<'_>, actual: Option<&Play>) -> Vec<Choice> {
    if v.hand.is_empty() {
        return vec![];
    }
    let mut actions = moves(v.hand, v.level);
    if actions.is_empty() {
        return vec![];
    }
    let table = Table::new(v);
    let mut planner = Planner::new(v.hand, v.level, &actions, &table);
    let before = planner.solve(planner.all);
    // A human can pick the other physical copy of a face.
    if let Some(p) = actual.filter(|p| !actions.contains(p)) {
        actions.push(p.clone());
    }
    let role = match table.role(v, before) {
        _ if table.urgent => "block",
        Role::Run => "run",
        Role::Support => "support",
        Role::Develop => "develop",
    };
    let mut choices = Vec::<Choice>::new();
    let mut bomb_only = true;
    if let Some(top) = v.top {
        actions.retain(|p| beats(p, top));
    }
    let candidates = actions.len();
    for p in actions {
        bomb_only &= power(&p);
        let rest = planner.all - planner.key(&p.cards);
        let left = planner.continuation(rest, candidates);
        let (score, reason, role) = table.score(v, &p, before, left, role);
        choices.push(Choice {
            score,
            flush_high: planner.flush_high(rest),
            play: Some(p),
            reason,
            left,
            role,
            endgame: false,
        });
    }
    if v.top.is_some() {
        let (score, reason) = table.pass(v, before, !choices.is_empty(), bomb_only);
        choices.push(Choice {
            score,
            flush_high: planner.flush_high(planner.all),
            play: None,
            reason,
            left: before,
            role: if table.partner_leads || table.yield_exit {
                "support"
            } else {
                role
            },
            endgame: false,
        });
    }
    endgame::rank(v, &table.pool, &mut choices);
    choices.sort_by_key(|c| std::cmp::Reverse((c.score, c.flush_high)));
    if let Some((best, others)) = choices.split_first_mut() {
        if !best.endgame && !table.urgent && best.flush_high > 0 {
            if let Some(p) = best.play.as_ref().filter(|p| p.kind == "full") {
                if others.iter().any(|c| {
                    c.flush_high < best.flush_high
                        && c.play
                            .as_ref()
                            .is_some_and(|q| q.kind == p.kind && q.high == p.high)
                }) {
                    let high = match best.flush_high {
                        11 => "J".into(),
                        12 => "Q".into(),
                        13 => "K".into(),
                        14 => "A".into(),
                        h => h.to_string(),
                    };
                    best.reason = format!("带这对，余牌还可重组成 {high} 高同花顺。");
                }
            }
        }
    }
    choices
}

/// Best first, with up to three distinct declarations plus a legal pass.
pub fn suggest(v: &View<'_>) -> Vec<Advice> {
    let mut picks = Vec::<Advice>::new();
    let mut plays = 0;
    for c in evaluate(v, None) {
        if let Some(p) = &c.play {
            if plays == 3
                || picks.iter().any(|a| {
                    a.play.as_ref().is_some_and(|q| {
                        p.kind == q.kind && p.high == q.high && p.cards.len() == q.cards.len()
                    })
                })
            {
                continue;
            }
            plays += 1;
        }
        picks.push(c.advice());
    }
    picks
}

/// Assess a legal declaration or pass from that seat's pre-action view.
pub fn assess(v: &View<'_>, play: Option<&Play>) -> Option<Advice> {
    if let Some(p) = play {
        if !p.cards.iter().all(|id| v.hand.contains(id))
            || v.top.is_some_and(|top| !beats(p, top))
            || !crate::cards::resolve(&p.cards, v.level).contains(p)
        {
            return None;
        }
    } else if v.top.is_none() {
        return None;
    }
    evaluate(v, play)
        .into_iter()
        .find(|c| c.play.as_ref() == play)
        .map(Choice::advice)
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
            history: &[],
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

    fn event(seat: usize, cards: &[u8]) -> crate::game::Event {
        let play = if cards.is_empty() {
            None
        } else {
            Some(resolve(cards, 2).remove(0))
        };
        crate::game::Event {
            seat,
            action: if play.is_some() { "play" } else { "pass" }.into(),
            play,
            to: None,
            report: None,
            timeout: false,
        }
    }

    fn best(v: &View<'_>) -> Play {
        let picks = suggest(v);
        picks[0].play.clone().unwrap_or_else(|| panic!("{picks:?}"))
    }

    #[test]
    fn only_yield_a_possible_finish_if_partner_still_has_a_turn() {
        let mut v = table(&[16, 28, 40, 53]);
        let top = resolve(&[4], 2).remove(0);
        v.top = Some(&top);
        v.leader = 3;
        v.counts[2] = 1;
        let give_way = suggest(&v);
        assert!(give_way[0].play.is_none());
        assert_eq!(give_way[0].plan.role, "support");
        // Our pass would now close the trick.
        v.leader = 1;
        assert!(suggest(&v)[0].play.is_some());
        // Don't leave a cheap exit for the intervening opponent.
        v.leader = 3;
        v.counts[1] = 1;
        assert_eq!(best(&v).high, 17);
    }

    #[test]
    fn preserve_a_bomb_or_start_a_control_run_based_on_the_actual_tail() {
        let top = resolve(&[48, 49], 2).remove(0);
        let mut v = table(&[8, 9, 10, 11, 20, 53]);
        v.leader = 3;
        v.top = Some(&top);
        let run = suggest(&v);
        assert_eq!(run[0].play.as_ref().unwrap().kind, "bomb");
        assert_eq!(run[0].plan.role, "run");
        assert_eq!(
            (run[0].plan.turns, run[0].plan.controls, run[0].plan.weak),
            (2, 1, 1)
        );
        v.hand = &[8, 9, 10, 11, 20, 36];
        assert!(suggest(&v)[0].play.is_none());
        v.counts[2] = 1;
        let feed = suggest(&v);
        assert_eq!(feed[0].play.as_ref().unwrap().kind, "bomb");
        assert_eq!(feed[0].plan.role, "support");
        v.counts[1] = 1;
        assert!(suggest(&v)[0].play.is_none());
    }

    #[test]
    fn exact_replay_metrics_follow_the_chosen_copy_and_declared_cards() {
        let mut v = table(&[4, 58, 8, 12, 16, 20, 53]);
        let extra = resolve(&[58], 2).remove(0);
        assert!(assess(&v, None).is_none());
        assert!(assess(&v, Some(&resolve(&[59], 2)[0])).is_none());
        let actual = assess(&v, Some(&extra)).unwrap();
        assert_eq!(actual.play, Some(extra.clone()));
        assert_eq!(actual.plan.bombs, 1);
        assert_eq!(actual.plan.turns, 2);
        let top = resolve(&[9], 2).remove(0);
        v.top = Some(&top);
        v.leader = 3;
        assert!(assess(&v, Some(&extra)).is_none());
        let pass = assess(&v, None).unwrap();
        assert_eq!(
            pass.plan,
            suggest(&v)
                .into_iter()
                .find(|a| a.play.is_none())
                .unwrap()
                .plan
        );
        let out = remaining(&[], 2, v.hand, 0, [0, 3, 4, 5], &[]);
        assert_eq!(
            (out.turns, out.weak, out.bombs, out.controls, out.secure),
            (0, 0, 0, 0, 0)
        );
    }

    #[test]
    fn a_small_pair_is_a_control_when_both_opponents_hold_one() {
        let plan = remaining(&[4, 5], 2, &[], 0, [2, 1, 8, 1], &[]);
        assert_eq!((plan.turns, plan.secure, plan.controls), (1, 1, 1));
    }

    #[test]
    fn choose_a_full_house_kicker_without_weakening_a_straight_flush() {
        let mut v = table(&[
            12, 16, 20, 24, 28, 32, 86, 36, 38, 40, 94, 46, 47, 101, 8, 62, 31, 26, 23, 19, 1, 3,
            66, 13, 52, 48,
        ]);
        let top = resolve(&[90, 37, 92, 33, 34], 2).remove(0);
        v.top = Some(&top);
        v.leader = 3;
        v.counts = [26, 26, 21, 21];
        let table = Table::new(&v);
        let actions = moves(v.hand, v.level);
        let planner = Planner::new(v.hand, v.level, &actions, &table);
        // Both kickers leave a legal flush, but taking the nines costs
        // the Q-high one. The fives and sixes can still make a full house.
        let fours = [46, 47, 101, 8, 62];
        let nines = [46, 47, 101, 28, 31];
        assert_eq!(planner.flush_high(planner.all - planner.key(&fours)), 12);
        assert_eq!(planner.flush_high(planner.all - planner.key(&nines)), 8);
        assert_eq!(best(&v).cards, fours);
        assert!(suggest(&v)[0].reason.contains("Q 高同花顺"));
        let plan = &suggest(&v)[0].plan;
        assert_eq!((plan.turns, plan.weak), (6, 0));
    }

    #[test]
    fn remaining_handles_full_and_empty_hands_and_every_seat() {
        let mut deck: Vec<u8> = (0..108).collect();
        let mut rng = StdRng::seed_from_u64(380791);
        for n in 0..=27 {
            deck.shuffle(&mut rng);
            for seat in 0..4 {
                let mut counts = [27; 4];
                counts[seat] = n;
                let plan = remaining(
                    &deck[..n],
                    ((n + seat) % 13 + 2) as u8,
                    &deck[n..27],
                    seat,
                    counts,
                    &[],
                );
                assert_eq!(plan.turns == 0, n == 0);
                assert!(plan.secure <= plan.controls && plan.controls <= plan.turns);
                assert!(usize::from(plan.turns) <= n);
            }
        }
        // Library callers can bypass HTTP validation.
        assert_eq!(remaining(&[53], 2, &[255], 0, [1, 2, 3, 4], &[]).turns, 0);
        assert_eq!(remaining(&[53], 2, &[], 0, [usize::MAX; 4], &[]).turns, 0);
        assert_eq!(remaining(&[53], 2, &[], 4, [1, 2, 3, 4], &[]).turns, 0);
    }

    #[test]
    fn replay_counts_a_known_joker_in_the_right_hand() {
        let played: Vec<_> = (0..108)
            .filter(|id| ![52, 53, 8, 12].contains(id))
            .collect();
        let evaluate =
            |history: &[crate::game::Event]| remaining(&[52], 2, &played, 0, [1; 4], history);
        let mut tribute = event(1, &[53]);
        tribute.action = "tribute".into();
        tribute.to = Some(2);
        assert_eq!(evaluate(&[]).secure, 0);
        assert_eq!(evaluate(std::slice::from_ref(&tribute)).secure, 1);
        let mut invalid = tribute.clone();
        invalid.to = Some(4);
        assert_eq!(evaluate(&[invalid]).turns, 0);
        let mut invalid = tribute.clone();
        invalid.seat = usize::MAX;
        assert_eq!(evaluate(&[invalid]).turns, 0);
        tribute.play.as_mut().unwrap().cards[0] = 255;
        assert_eq!(evaluate(&[tribute]).turns, 0);
    }

    #[test]
    fn completed_endgame_search_uses_only_the_view_and_is_reproducible() {
        let mut v = table(&[8, 9, 53]);
        let public: Vec<_> = (0..108)
            .filter(|id| ![8, 9, 53, 32, 44, 45, 46].contains(id))
            .collect();
        v.played = &public;
        v.counts = [3, 2, 1, 1];
        let a = suggest(&v);
        assert!(a.iter().all(|p| p.plan.endgame));
        let mut reversed = public.clone();
        reversed.reverse();
        v.played = &reversed;
        assert_eq!(
            serde_json::to_value(&a).unwrap(),
            serde_json::to_value(suggest(&v)).unwrap()
        );
        // An incomplete public tally cannot justify a hidden deal.
        v.played = &reversed[1..];
        assert!(suggest(&v).iter().all(|p| !p.plan.endgame));
    }

    #[test]
    fn a_low_pair_pass_changes_the_feed_but_a_timeout_does_not() {
        let mut v = table(&[4, 8, 9, 17, 25, 37, 48]);
        v.counts[2] = 2;
        assert_eq!(best(&v).kind, "pair");
        let history = [event(1, &[12, 13]), event(2, &[])];
        v.history = &history;
        assert_eq!(best(&v).kind, "single");
        let mut auto = history.clone();
        auto[1].timeout = true;
        v.history = &auto;
        assert_eq!(best(&v).kind, "pair");
        let mut partner = history.clone();
        partner[0].seat = 0;
        v.history = &partner;
        assert_eq!(best(&v).kind, "pair");
    }

    #[test]
    fn choose_between_two_six_card_feeds_by_public_play() {
        let mut v = table(&[4, 5, 8, 9, 12, 13, 20, 21, 22, 24, 25, 26, 36, 45]);
        v.counts[2] = 6;
        let pairs = [event(2, &[28, 29, 32, 33, 36 + 54, 37])];
        let triples = [event(2, &[28, 29, 30, 32, 33, 34])];
        v.history = &pairs;
        assert_eq!(best(&v).kind, "tube");
        v.history = &triples;
        assert_eq!(best(&v).kind, "plate");
        // The next opponent also showed that pattern and has exactly
        // six left. Give neither opponent a cheap ride to first place.
        let risk = [pairs[0].clone(), event(1, &[40, 41, 44, 45 + 54, 48, 49])];
        v.history = &risk;
        v.counts[1] = 6;
        assert_ne!(best(&v).kind, "tube");
    }

    #[test]
    fn lead_a_small_pair_when_a_control_pair_can_take_it_back() {
        let v = table(&[4, 5, 0, 1, 24, 34, 43]);
        let p = best(&v);
        assert_eq!(p.cards, [4, 5], "{:?}", suggest(&v));
        assert!(suggest(&v)[0].reason.contains("接回"));
    }

    #[test]
    fn run_first_with_a_secure_exit_instead_of_sending_a_single() {
        let mut v = table(&[4, 8, 9, 10, 11]);
        v.counts = [5, 3, 1, 2];
        assert_eq!(best(&v).kind, "bomb");
        // No need to force a shot when the teammate is already winning.
        let top = resolve(&[44], 2).remove(0);
        v.leader = 2;
        v.top = Some(&top);
        assert!(suggest(&v)[0].play.is_none());
    }

    #[test]
    fn take_over_a_partner_lead_for_a_forced_run_but_yield_to_a_partner_at_the_exit() {
        let top = resolve(&[48, 49], 2).remove(0);
        let mut v = table(&[4, 8, 9, 10, 11, 24, 25, 26, 27]);
        v.top = Some(&top);
        v.leader = 2;
        v.counts = [9, 3, 7, 3];
        // Neither opponent can break either bomb. We can finish in three plays.
        assert_eq!(best(&v).kind, "bomb");
        v.counts[2] = 1;
        assert!(suggest(&v)[0].play.is_none());
    }

    #[test]
    fn chain_unanswerable_plays_then_shed_the_small_single() {
        let mut v = table(&[4, 8, 9, 10, 11, 24, 25, 26, 27]);
        v.counts = [9, 3, 1, 2];
        let opening = best(&v);
        assert_eq!(opening.kind, "bomb");
        assert!(suggest(&v)[0].reason.contains("连走"));
        let rest: Vec<_> = v
            .hand
            .iter()
            .copied()
            .filter(|c| !opening.cards.contains(c))
            .collect();
        v.hand = &rest;
        v.counts[0] = rest.len();
        assert_eq!(best(&v).kind, "bomb");
    }

    #[test]
    fn deny_the_leader_a_last_single_when_raising_reopens_the_trick() {
        let top = resolve(&[4], 2).remove(0);
        let mut v = table(&[8, 20, 21, 40, 53]);
        v.leader = 3;
        v.top = Some(&top);
        v.counts[3] = 1;
        assert_eq!(best(&v).high, 17);
    }

    #[test]
    fn a_small_control_can_cut_off_an_opposing_wind() {
        let top = resolve(&[36, 37], 2).remove(0);
        let mut v = table(&[40, 41, 20, 32, 53]);
        v.top = Some(&top);
        v.leader = 3;
        v.counts[3] = 0;
        assert_eq!(best(&v).cards, [40, 41]);
        assert!(suggest(&v)[0].reason.contains("接风"));
    }

    #[test]
    fn disjoint_future_controls_respect_wild_and_suit_ownership() {
        // The wild can fill either bomb individually, never both at once.
        let v = table(&[4, 5, 6, 24, 25, 26, 2, 53]);
        let t = Table::new(&v);
        let mut planner = Planner::new(v.hand, v.level, &moves(v.hand, v.level), &t);
        let plan = planner.solve(planner.all);
        assert_eq!(plan.bombs, 1, "{plan:?}");
        assert_eq!(plan.turns, 3);
        let left = planner.solve(planner.all - planner.key(&[2, 4, 5, 6]));
        assert_eq!(left.bombs, 0);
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
                    history: &g.events,
                };
                let options = suggest(&v);
                assert!(!options.is_empty() && options.len() <= 4);
                assert_eq!(options.iter().any(|a| a.play.is_none()), g.top.is_some());
                for option in &options {
                    assert!(!option.reason.is_empty());
                    let plan = &option.plan;
                    assert!(plan.secure <= plan.controls && plan.controls <= plan.turns);
                    assert!(plan.bombs <= plan.controls && plan.weak <= plan.turns - plan.controls);
                    assert_eq!(
                        plan.turns == 0,
                        option
                            .play
                            .as_ref()
                            .is_some_and(|p| p.cards.len() == v.hand.len())
                    );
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
