//! A deterministic, seat-local partner. Scores below order actions only; they
//! are neither probabilities nor estimates of the value of a game.
use crate::cards::{beats, moves, wild, Play};
use serde::Serialize;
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

    fn score(&self, v: &View<'_>, p: &Play, before: Plan, left: Plan) -> (i32, String) {
        if p.cards.len() == v.hand.len() {
            return (1000, "这一手能直接出完。".into());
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
            let role = self.role(v, before);
            let support = matches!(role, Role::Support);
            let risk = self.opponents.iter().any(|&s| self.danger(v, s, p));
            let mate_signal = self.affinity(self.partner, p);
            let opponents = self.opponents.map(|s| self.affinity(s, p));
            let pressure = opponents[0] + opponents[1];
            let reclaim = left.recover(p);
            let cheap = high <= 11 && !bomb && !split && !same_control;

            if risk {
                score -= if self.danger(v, self.opponents[0], p) {
                    132
                } else {
                    102
                };
                reason = Some("对手可能同型接走，这手有送牌风险。");
            } else if cheap {
                // A partner with two cards may have either a pair or two
                // singles. A pass on a low opposing pair changes this lead.
                let fits = mate == n && (n <= 3 || mate_signal > 0);
                if fits && mate_signal >= 0 {
                    score += if self.partner_first { 105 } else { 72 };
                    reason = Some(match n {
                        1 => "对家只剩一张，领小单给对家接牌机会。",
                        2 => "对家剩两张，若是对子就有机会接走。",
                        _ => "对家剩牌数吻合，试送同型牌让对家收尾。",
                    });
                } else if n == 1 && mate == 2 && self.passed_pair() {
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

            if matches!(role, Role::Run) && left.controls + 1 >= left.turns {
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
        }

        let reason = if let Some(text) = reason {
            text.into()
        } else if tail {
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
        (score, reason)
    }
}

struct Choice {
    score: i32,
    play: Option<Play>,
    reason: String,
}
/// Best first, with up to three distinct declarations plus a legal pass.
/// Only one legal-action enumeration is needed for the whole comparison.
pub fn suggest(v: &View<'_>) -> Vec<Advice> {
    if v.hand.is_empty() {
        return vec![];
    }
    let actions = moves(v.hand, v.level);
    if actions.is_empty() {
        return vec![];
    }
    let table = Table::new(v);
    let mut planner = Planner::new(v.hand, v.level, &actions, &table);
    let before = planner.solve(planner.all);
    let mut choices = Vec::<Choice>::new();
    let mut bomb_only = true;
    for p in actions {
        if v.top.is_some_and(|top| !beats(&p, top)) {
            continue;
        }
        bomb_only &= power(&p);
        let rest = planner.all - planner.key(&p.cards);
        let left = planner.solve(rest);
        let (score, reason) = table.score(v, &p, before, left);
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
        let (score, reason) = table.pass(v, before, !choices.is_empty(), bomb_only);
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
