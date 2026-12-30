//! A deterministic, seat-local partner. Scores below order actions only; they
//! are neither probabilities nor estimates of the value of a game.
use crate::cards::{beats, moves, wild, Play};
use serde::Serialize;
mod endgame;
mod exchange;
pub use exchange::{exchange, exchange_at};
mod plan;
mod table;
use plan::{Plan, Planner, Rack};
use table::Table;

pub struct View<'a> {
    pub hand: &'a [u8],
    pub seat: usize,
    pub level: u8,
    /// Team ranks at the start of this deal, indexed by seat parity.
    pub levels: [u8; 2],
    /// Only the team playing its own A can win the match or fall back to 2.
    pub ace_tries: [u8; 2],
    pub counts: [usize; 4],
    pub top: Option<&'a Play>,
    pub leader: usize,
    pub played: &'a [u8],
    pub history: &'a [crate::game::Event],
}

impl View<'_> {
    /// The same public reply bounds used to evaluate AI plays. The caller
    /// supplies the complete hand, including manually pinned groups.
    pub fn bounds(&self) -> crate::arrange::TableBounds {
        crate::arrange::TableBounds {
            level: self.level,
            replies: Table::new(self).threats,
        }
    }
}

#[derive(Clone, Debug, Serialize, serde::Deserialize)]
pub struct Advice {
    pub play: Option<Play>,
    pub reason: String,
    pub plan: Outlook,
}

/// One disjoint partition of the cards still held after the action.
/// Controls are estimated. Only secure groups rule out all opposing replies.
#[derive(Clone, Debug, Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct Outlook {
    pub role: std::borrow::Cow<'static, str>,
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
    // Compare improving our route to the exit with leaving the lead alone.
    // A small opening is an opportunity, not proof of the partner's intent.
    fn receive(
        &self,
        v: &View<'_>,
        p: &Play,
        before: Plan,
        left: Plan,
        free: &[u8],
    ) -> Option<(i32, String, &'static str)> {
        let top = v.top?;
        let mate = v.counts[self.partner];
        if !self.partner_leads
            || self.block
            || mate <= 2
            || power(top)
            || power(p)
            || self.ceiling(top)
            || left.bombs < before.bombs
            || left.over_flush < before.over_flush
            || left.turns >= before.turns
            || left.weak > before.weak
            || self.opponents.iter().any(|&s| self.danger(v, s, p))
        {
            return None;
        }
        let tail = left.turns == 1;
        let cover = self.recover(p, left);
        let regain = cover || left.bombs > 0;
        let cheap = top.high <= 10
            && p.high <= 12
            && left.controls >= before.controls
            && !p.cards.iter().any(|&id| wild(id, v.level))
            && (p.kind != "single" || rank_count(free, p) <= 1);
        let ahead = v.hand.len() < mate;
        let pressed = self
            .opponents
            .iter()
            .any(|&s| (1..=5).contains(&v.counts[s]));
        let offer = self.open_lead() && top.high <= 10;
        // A long partner opening low can help us shed a weak group
        // without spending a stopper. Leave plenty of room for a return.
        let relay_low = offer
            && cheap
            && mate > 10
            && p.high <= 10
            && p.high <= top.high + 4
            && left.turns + 1 == before.turns
            && (left.weak < before.weak || p.cards.len() > 1);
        if left.turns >= 4 && !ahead && (mate <= 10 || !pressed) && !relay_low {
            return None;
        }
        let running = left.turns <= left.controls + 1 && (regain || ahead);
        // Do not consume a teammate's finishing control or interfere with
        // a short partner's own run just to shed a few cards.
        // Count turns, not just cards. Six cards can be a five-card
        // response and one last single. Don't always yield to a longer
        // route simply because four or five physical cards remain there.
        let relay = tail && cheap && p.cards.len() >= 3 && mate >= 4 && offer;
        if mate <= 5 && !(tail && ahead && offer || relay) {
            return None;
        }
        let shed = cheap && (left.weak < before.weak || p.cards.len() >= 2);
        let chance = offer && (ahead || cover) && left.turns <= left.controls + 2;
        let reason = if tail && (cheap || (ahead && top.high <= 11 && self.ceiling(p))) {
            "接上对家这手牌，手里就只剩最后一手了。"
        } else if cheap && running {
            "趁现在出掉小牌，再用大牌争取先走。"
        } else if (chance || relay_low) && shed {
            if cover {
                "先接对家的小牌，手里还有更大的同类牌能接回来。"
            } else {
                "接对家这手小牌，能少打一手，还能留住大牌。"
            }
        } else {
            return None;
        };

        // Compare against the same pass alternative as the rest of the
        // policy. Prefer a short, controlled continuation and a cheap cover.
        let baseline = self.pass(v, before, true, false).0;
        let gain = (before.debt - left.debt).clamp(0, 60) + 10 * i32::from(left.controls)
            - 10 * i32::from(left.turns)
            - i32::from(p.high - top.high)
            + 14 * i32::from(cover)
            + 36 * i32::from(tail);
        Some((
            baseline + gain,
            reason.into(),
            if relay_low && !running && !tail {
                "develop"
            } else {
                "run"
            },
        ))
    }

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
            return (0, "这手压不住，只能过牌。".into());
        }
        let (score, reason) = if v.leader == self.opponents[1]
            && v.top
                .is_some_and(|p| self.known_exit(v, p) && !self.next_can_answer(v, p))
        {
            (870, "下家压不住，让对家接，一手就能走完。")
        } else if self.block {
            (-44, "这手一过，对手可能直接接上走完。")
        } else if self.yield_exit {
            (260, "先过，让对家试着接。接得上就能走完。")
        } else if self.partner_leads {
            match v.counts[self.partner] {
                0 => (400, "对家已出完，没人再压就由你接风。"),
                1..=2 => (300, "对家只剩一两张，先让对家走。"),
                _ if matches!(self.role(v, plan), Role::Run) && !bomb_only => {
                    (95, "对家这手还没人压，先把大牌留着。")
                }
                _ => (180, "别急着压对家。没人接，对家就能继续出。"),
            }
        } else if self.closing {
            (-15, "让对手再出一手，可能就走完了。")
        } else if self.urgent {
            (-44, "这手一过，对方就有机会先走。")
        } else if bomb_only {
            (0, "要接就得用炸弹或同花顺，先留一手。")
        } else {
            (0, "这轮先过，等下次有机会再接。")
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
        free: &[u8],
    ) -> (i32, String, &'static str) {
        if p.cards.len() == v.hand.len() {
            return (1000, "正好一手出完。".into(), "run");
        }
        let n = p.cards.len();
        let high = i32::from(p.high);
        let bomb = power(p);
        let split = !bomb && left.bombs < before.bombs;
        let weakens_trump = !bomb && left.over_flush < before.over_flush;
        let tail = left.turns == 1;
        let same_control = self.ceiling(p);
        let safe = self.secure(p);
        let mut score = (before.debt - left.debt).clamp(-100, 70) + n as i32 * 2;
        if split {
            score -= 46;
        } else if weakens_trump {
            // Six down to four still counts as one bomb, but we no
            // longer have a reply to a straight flush.
            score -= 23;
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
        if v.top.is_none() && self.known_exit(v, p) && !self.next_can_answer(v, p) {
            return (
                850 + score.clamp(-20, 20),
                "下家压不住，对家能接上这手牌，直接走完。".into(),
                "support",
            );
        }
        // Lead all provably unanswerable groups before the last exposed
        // group. With a partner already finishing, let them hold the lead.
        if safe && left.secure + 1 >= left.turns && (!self.partner_leads || mate > 2 || self.block)
        {
            let reason = if tail {
                format!("对手压不住这手，余下 {} 张可以一起出。", v.hand.len() - n)
            } else {
                "先连走几手对手压不住的牌，最后一手就不用怕被压了。".into()
            };
            return (
                // For equally short uninterrupted runs, show the larger
                // groups first. A lone big joker can still recover a trick
                // if our partner changes the planned continuation.
                600 - 12 * i32::from(left.turns) + score.clamp(-2, 2)
                    - 5 * i32::from(n == 1 && high == 17 && !tail),
                reason,
                "run",
            );
        }
        if let Some(reply) = self.receive(v, p, before, left, free) {
            return reply;
        }
        if tail {
            // A teammate who still holds a long hand need not keep the
            // trick for us. Cash in an intact control to put our last
            // combination on lead, even if a bigger bomb is still unseen.
            if self.partner_leads && mate > 10 && !self.block && !split && (bomb || same_control) {
                return (
                    220 + if same_control { 20 } else { 0 } + score.clamp(-8, 8),
                    format!(
                        "对家还有 {mate} 张。接过来，余下 {} 张就能一起出。",
                        v.hand.len() - n
                    ),
                    "run",
                );
            }
            score += 60 + if bomb { 133 } else { 0 } + if same_control { 44 } else { 0 };
        }
        // Raising reopens the trick for players who passed earlier,
        // including the last leader. Don't give them a cheap last play.
        let exposes_exit =
            v.top.is_some() && self.opponents.iter().any(|&s| self.direct_exit(v, s, p));
        if exposes_exit {
            score -= 52;
        }
        let mut reason = None;
        if v.top.is_none() {
            let support = role == "support";
            let first = self.opponents[0];
            let threat = self.opponents.iter().copied().find(|&s| {
                // A hidden counter-bomb could also beat a weaker lead.
                // With just one group behind, don't discourage cashing
                // our trump for that risk alone. Breaking it must not
                // make a low straight of the very same rank look safer.
                if tail && bomb && !self.known_hand(s) {
                    false
                } else if (before.bombs > 0 || left.bombs > 0) && left.turns <= 2 {
                    self.can_follow_out(v, s, p)
                } else {
                    self.danger(v, s, p)
                }
            });
            let mate_signal = self.affinity(self.partner, p);
            let opponents = self.opponents.map(|s| self.affinity(s, p));
            let pressure = opponents[0] + opponents[1];
            let reclaim = self.recover(p, left);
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
                reason = Some("下家已走，轮到对家先接。接得上这张就走完了。");
            } else if let Some(seat) = threat {
                score -= if self.earlier_chance(seat, p) {
                    30
                } else if seat == first {
                    132
                } else {
                    102
                };
                reason = Some("对手剩的张数刚好够接这手，当心对手接上就走。");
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
                        1 => "对家只剩一张，出张小的让对家接。",
                        2 => "对家只剩两张，如果是对子，接上就能走。",
                        _ => "对家剩的牌正好够一手，试试能不能让对家接上。",
                    });
                } else if n == 1 && mate == 2 && self.passed_pair() {
                    role = "support";
                    score += 54;
                    reason = Some("对家刚才没接小对，剩下的两张可能是散牌。先出小单。");
                }
                if mate >= n {
                    score += mate_signal * if support { 11 } else { 5 };
                    if support && mate > n && mate <= 10 {
                        let relay = self.relay_signal(p);
                        score += 18 * relay;
                        if relay > 0 && reason.is_none() {
                            reason = Some("对家接过你出的这种牌，再出一手小的试试。");
                        }
                    }
                    if reason.is_none() && support && mate_signal > 0 {
                        reason = Some("对家出过这种牌，先出一手小的让对家接。");
                    }
                }
                score -= pressure * if mate == 0 { 6 } else { 4 };
                if reclaim && !weakens_trump {
                    score += if support { 13 } else { 23 };
                    if reason.is_none() {
                        reason = Some("先出小的，手里还有更大的同类牌能接回来。");
                    }
                } else if reason.is_none() && pressure < 0 {
                    reason = Some("对手之前没接这种牌，再出一手小的试试。");
                }
            }

            if matches!(self.role(v, before), Role::Run) && left.controls + 1 >= left.turns {
                if !bomb && !split && (same_control || safe) && !(n == 1 && high == 17) {
                    score += 28;
                }
                if bomb && left.turns > 1 && left.bombs + 1 >= left.turns {
                    score += 114;
                }
            }
        } else if self.urgent {
            if bomb {
                score += if self.block { 186 } else { 158 };
            } else if self.block && n == 1 && !exposes_exit {
                // Known returns and exhausted ranks can make a middle
                // card enough. Save the joker for the following trick.
                score += 190 - 3 * high;
            } else {
                score += 72 + if self.block { high * 4 } else { high };
                if same_control {
                    score += if self.block { 80 } else { 24 };
                }
            }
            reason = Some(if exposes_exit {
                "这样出，对手还有机会接上走完。"
            } else if self.block && n == 1 {
                "从已出的牌看，这张就能压住对手最后一张。"
            } else if self.block {
                "对手可能接上就走。出大一点，争取拦住对手。"
            } else if self.closing {
                "对手可能只剩最后一手，先把出牌权抢回来。"
            } else if v.counts[v.leader] == 0 {
                "压住这手，别让对方接风。"
            } else {
                "出牌的对手只剩一两张，别让对手接着出。"
            });
        } else if (bomb || same_control)
            && !self.partner_leads
            && !tail
            && left.controls + 1 >= left.turns
        {
            score += if bomb { 124 } else { 155 };
            role = "run";
            reason = Some("先把出牌权拿回来，再争取连走几手大牌。");
        } else if bomb
            && !self.partner_leads
            && mate == 1
            && left.weak > 0
            && v.counts[self.opponents[0]] != 1
            && !tail
        {
            score += 134;
            role = "support";
            reason = Some("对家只剩一张。拿回出牌权后，出张小的让对家接。");
        }

        let reason = if let Some(text) = reason {
            text.into()
        } else if tail {
            role = "run";
            format!(
                "余下 {} 张刚好能凑成一手，轮到你先出就能走。",
                v.hand.len() - n
            )
        } else if split {
            "这样出会拆掉炸弹或同花顺，后面就少了一次抢回出牌权的机会。".into()
        } else if bomb {
            match (v.top.is_some(), self.partner_leads) {
                (_, true) => "这手会压住对家，还要用掉一手炸牌。",
                (true, _) => "用炸牌压住对手，争取下轮先出。",
                _ => "先出炸牌，争取再出一手。",
            }
            .into()
        } else if same_control {
            "同样的牌型，对手已经压不住这手了。".into()
        } else if p.kind == "single" && !wild(p.cards[0], v.level) && rank_count(free, p) == 2 {
            if left.turns < before.turns {
                "拆对出单张，剩下的牌重新组合后能少打一手。".into()
            } else {
                "拆对出单张，其他牌组可以留着。".into()
            }
        } else if weakens_trump {
            "这样出会拆掉一手能压同花顺的大炸弹。".into()
        } else if left.weak < before.weak {
            "这样出，剩下的小单张更少。".into()
        } else if v.top.is_some() {
            "跟着出，争取下一轮先出牌。".into()
        } else if n >= 3 {
            format!("一次出掉 {n} 张，剩下的牌可以分 {} 手出。", left.turns)
        } else if high <= 11 {
            "先出小牌，留着大牌等机会接回来。".into()
        } else {
            "先出大牌，争取接着出下一手。".into()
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

fn rank_count(free: &[u8], p: &Play) -> usize {
    if !free.contains(&p.cards[0]) {
        return 0;
    }
    let rank = crate::cards::rank(p.cards[0]);
    free.iter()
        .filter(|&&c| crate::cards::rank(c) == rank)
        .count()
}

impl Table {
    // Compare what happens *after* each reply. Passing leaves only the
    // players before the leader; any raise gives both opponents a new turn.
    // Apply these preferences before, never on top of, the endgame search.
    fn compare_routes(&self, v: &View<'_>, choices: &mut [Choice]) {
        if choices.len() < 2 {
            return;
        }
        let exposed = |c: &Choice| {
            if c.score >= 500 || c.left.turns == 0 {
                return false;
            }
            match &c.play {
                None => self.block || (self.closing && !self.yield_exit),
                Some(p) => self
                    .opponents
                    .iter()
                    .any(|&s| (self.urgent || self.known_hand(s)) && self.direct_exit(v, s, p)),
            }
        };
        // An intact stop is worth more than a theoretical saving in turns
        // if that saving requires another lead we might never get.
        if self.urgent || self.opponents.iter().any(|&s| self.known_hand(s)) {
            if let Some(stop) = choices
                .iter()
                .filter(|c| !exposed(c))
                .map(|c| c.score)
                .max()
            {
                for c in choices.iter_mut().filter(|c| exposed(c)) {
                    c.score = c.score.min(stop.min(500) - 100);
                    if c.play.is_some() {
                        c.reason = "这样出，对手有机会接上走完。".into();
                    }
                }
            }
        }

        if !v.hand.iter().any(|id| id % 54 >= 52) {
            return;
        }
        // Avoid cashing the highest single or burying two jokers as
        // kickers if an intact alternative keeps the same route to the
        // exit. A final control leading to a finish is a different case.
        let spends = |p: &Play| {
            (v.top.is_none() && p.kind == "single" && p.high == 17)
                || (p.kind == "full" && p.cards.iter().any(|id| id % 54 >= 52))
        };
        let mut caps = [None; 3];
        for i in 0..choices.len() {
            let c = &choices[i];
            let Some(p) = c.play.as_ref().filter(|p| spends(p)) else {
                continue;
            };
            let a = c.left;
            if a.turns < 2 || c.score >= 500 || a.secure + 1 >= a.turns {
                continue;
            }
            let index = if p.kind == "single" {
                0
            } else {
                1 + usize::from(p.cards.iter().any(|id| id % 54 == 53))
            };
            // Many declarations can share the same kicker. Cache only
            // equivalent continuations, never across different triples.
            let key = (
                p.high,
                a.turns,
                a.bombs,
                a.over_flush,
                a.controls,
                a.secure,
                a.weak,
            );
            let best = if let Some((_, best)) = caps[index].filter(|(k, _)| *k == key) {
                best
            } else {
                let best = choices
                    .iter()
                    .filter(|q| {
                        let Some(other) = &q.play else { return false };
                        let b = q.left;
                        !spends(other)
                            && (p.kind == "single"
                                || (other.kind == "full" && other.high == p.high))
                            && !other.cards.iter().any(|id| id % 54 >= 52)
                            && !power(other)
                            && b.turns <= a.turns
                            && b.bombs >= a.bombs
                            && b.over_flush >= a.over_flush
                            && b.controls >= a.controls
                            && b.secure >= a.secure
                            && b.weak <= a.weak
                            && !self
                                .opponents
                                .iter()
                                .any(|&s| self.can_follow_out(v, s, other))
                    })
                    .map(|q| q.score)
                    .max();
                caps[index] = Some((key, best));
                best
            };
            if let Some(best) = best {
                choices[i].score = c.score.min(best.min(500) - 1);
            }
        }
    }
}

// Taking a low single by splitting a pair can shorten a cover by one
// while also costing a stop. When there is no greater need to regain
// the lead, prefer the isolated card if it leaves fewer weak singles,
// more control and no loss of a bomb or straight-flush opportunity.
fn preserve_pair(v: &View<'_>, t: &Table, choices: &mut [Choice], free: &[u8]) {
    if t.urgent || t.partner_leads || t.yield_exit || v.top.is_none_or(|p| p.kind != "single") {
        return;
    }
    let Some(first) = choices.first().filter(|c| !c.endgame && c.left.weak > 0) else {
        return;
    };
    let Some(p) = &first.play else {
        return;
    };
    if p.kind != "single" || p.high > 11 || t.ceiling(p) || rank_count(free, p) != 2 {
        return;
    }
    let a = first.left;
    let Some(i) = choices.iter().position(|c| {
        let b = c.left;
        c.play
            .as_ref()
            .is_some_and(|q| q.kind == "single" && q.high <= 11 && rank_count(free, q) == 1)
            && b.weak < a.weak
            && b.controls > a.controls
            && b.secure >= a.secure
            && b.bombs >= a.bombs
            && c.flush_high >= first.flush_high
            && b.turns <= a.turns + 1
    }) else {
        return;
    };
    choices[..=i].rotate_right(1);
    choices[0].reason = "先出小单，保住对子，还能多留一手大牌。".into();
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
    fn outlook(self, role: impl Into<std::borrow::Cow<'static, str>>, endgame: bool) -> Outlook {
        Outlook {
            role: role.into(),
            turns: self.turns,
            controls: self.controls,
            secure: self.secure,
            weak: self.weak,
            bombs: self.bombs,
            endgame,
        }
    }
}

/// Recount a supplied legal cover of the residual hand. Opposing resources
/// are unchanged by our play, so use the same decision-time public view.
pub fn from_groups(plan: &mut Outlook, groups: &[Play], view: &View<'_>) {
    let t = Table::new(view);
    *plan = groups
        .iter()
        .fold(Plan::default(), |p, g| p.with(Plan::group(g, &t)))
        .outlook(plan.role.clone(), plan.endgame);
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
        levels: [level; 2],
        ace_tries: [u8::from(level == 14); 2],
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
    evaluate_with_groups(v, actual, None)
}

fn evaluate_with_groups(
    v: &View<'_>,
    actual: Option<&Play>,
    groups: Option<&mut Vec<Play>>,
) -> Vec<Choice> {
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
    let declarations = groups.as_ref().map(|_| actions.clone());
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
    planner.prepare_kickers(&actions);
    let candidates = actions.len();
    for p in actions {
        bomb_only &= power(&p);
        let rest = planner.all - planner.key(&p.cards);
        let prior = planner.continuation(rest, candidates);
        let left = if actual == Some(&p) && v.hand.len() > 12 {
            // Give the recorded play extra search time without discarding
            // a better continuation we already found during live play.
            let residual: Vec<_> = v
                .hand
                .iter()
                .copied()
                .filter(|id| !p.cards.contains(id))
                .collect();
            let mut fresh = Planner::new(&residual, v.level, &moves(&residual, v.level), &table);
            let extra = fresh.solve(fresh.all);
            if (extra.debt, extra.turns) < (prior.debt, prior.turns) {
                extra
            } else {
                prior
            }
        } else {
            prior
        };
        let (score, reason, role) = table.score(v, &p, before, left, role, v.hand);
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
    table.compare_routes(v, &mut choices);
    endgame::rank(v, &table.pool, &mut choices);
    choices.sort_by_key(|c| std::cmp::Reverse((c.score, c.flush_high)));
    preserve_pair(v, &table, &mut choices, v.hand);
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
                    best.reason = format!("带上这对，剩下的牌还能凑出 {high} 高同花顺。");
                }
            }
        }
    }
    if let (Some(out), Some(all), Some(play)) = (
        groups,
        declarations,
        choices.first().and_then(|c| c.play.as_ref()),
    ) {
        *out = planner.layout(v.hand, &all, &play.cards);
    }
    choices
}

/// Disjoint, declared groups for a newly delegated or freshly dealt hand.
pub fn seat_groups(v: &View<'_>) -> Vec<Play> {
    let actions = moves(v.hand, v.level);
    if actions.is_empty() {
        return Vec::new();
    }
    let table = Table::new(v);
    let mut planner = Planner::new(v.hand, v.level, &actions, &table);
    planner.solve(planner.all);
    planner.layout(v.hand, &actions, &[])
}

/// On a pass the hand is unchanged. On a play return the precise
/// continuation used to score that action, including its wild assignments.
pub fn delegated_play(v: &View<'_>) -> Option<(Play, Vec<Play>)> {
    let mut groups = Vec::new();
    let choice = evaluate_with_groups(v, None, Some(&mut groups))
        .into_iter()
        .next()?;
    choice.play.map(|play| (play, groups))
}

/// Best first, with up to three distinct declarations plus a legal pass.
pub fn suggest(v: &View<'_>) -> Vec<Advice> {
    suggest_with_pins(v, &[])
}

/// Resolve only complete, disjoint pins in this hand. Manual piles with
/// no legal declaration cannot be counted as a playable group.
pub fn locked_plays(hand: &[u8], level: u8, locked: &[Vec<u8>]) -> Vec<Play> {
    declared_locks(hand, level, locked, &[])
}

/// Missing declarations use the strongest legal interpretation. An
/// explicit but impossible interpretation cannot contribute a control.
pub fn declared_locks(
    hand: &[u8],
    level: u8,
    locked: &[Vec<u8>],
    declarations: &[Option<(String, u8)>],
) -> Vec<Play> {
    let mut taken = 0u128;
    locked
        .iter()
        .enumerate()
        .filter_map(|(i, ids)| {
            let mut legal = crate::cards::resolve(ids, level).into_iter();
            let play = match declarations.get(i) {
                Some(Some((kind, high))) => legal.find(|p| p.kind == *kind && p.high == *high)?,
                _ => legal.next()?,
            };
            let used = table::mask(ids);
            if taken & used != 0 || !ids.iter().all(|id| hand.contains(id)) {
                return None;
            }
            taken |= used;
            Some(play)
        })
        .collect()
}

fn plan_with_locks(v: &View<'_>, pins: &[Play], choices: &mut [Choice]) {
    if pins.is_empty() || choices.is_empty() {
        return;
    }
    // The opponents' pool excludes the whole hand, not only the free cards.
    let table = Table::new(v);
    let mut rack = Rack::new(v.hand, v.level, pins, &table);
    let n = choices.len();
    let (before, flush) = rack.after(None, n).unwrap();
    let role = match table.role(v, before) {
        _ if table.urgent => "block",
        Role::Run => "run",
        Role::Support => "support",
        Role::Develop => "develop",
    };
    let reorder = !table.urgent && !choices[0].endgame && choices[0].score < 500;
    let bomb_only = choices.iter().filter_map(|c| c.play.as_ref()).all(power);
    for c in &mut *choices {
        let Some(p) = c.play.as_ref() else {
            c.left = before;
            c.flush_high = flush;
            if !c.endgame {
                (c.score, c.reason) = table.pass(v, before, n > 1, bomb_only);
                c.role = if table.partner_leads || table.yield_exit {
                    "support"
                } else {
                    role
                };
            }
            continue;
        };
        let Some((left, high)) = rack.after(Some(p), n) else {
            c.reason = if c.endgame {
                "拆开锁定的牌，争取早点走完。"
            } else if table.urgent {
                "先拆开锁定的牌，拦住对手。"
            } else {
                "这样出要拆开锁定的牌。"
            }
            .into();
            continue;
        };
        let (score, reason, role) = table.score(v, p, before, left, role, &rack.free);
        if c.endgame {
            // The completed search may freely break a pin later.
            if c.left.returns != left.returns
                || c.left.secure != left.secure
                || c.left.turns != left.turns
            {
                c.reason = "这手先不拆，后面可能还要把锁定的牌拆开出。".into();
            }
        } else if c.score >= 500 && score < 500 {
            c.reason = "先拿回出牌权，再拆开锁定的牌，争取连走几手。".into();
        } else {
            c.score = score;
            c.reason = reason;
            c.role = role;
        }
        c.left = left;
        c.flush_high = high;
    }
    if reorder {
        table.compare_routes(v, choices);
        choices.sort_by_key(|c| std::cmp::Reverse((c.score, c.flush_high)));
        preserve_pair(v, &table, choices, &rack.free);
    }
}

/// Respect a player's pinned piles when the position allows it. A lock
/// cannot change the legal actions, a forced finish or a searched endgame.
pub fn suggest_with_locks(v: &View<'_>, locked: &[Vec<u8>]) -> Vec<Advice> {
    if locked.is_empty() {
        return suggest_with_pins(v, &[]);
    }
    suggest_with_pins(v, &locked_plays(v.hand, v.level, locked))
}

/// Use the legal, disjoint physical declarations from `declared_locks`.
pub fn suggest_with_pins(v: &View<'_>, pins: &[Play]) -> Vec<Advice> {
    let mut choices = evaluate(v, None);
    if !pins.is_empty() {
        let pinned = |id: u8| pins.iter().any(|g| g.cards.contains(&id));
        let partial = |g: &[u8], p: &Play| {
            g.iter().any(|id| p.cards.contains(id)) && !g.iter().all(|id| p.cards.contains(id))
        };
        for p in choices.iter_mut().filter_map(|c| c.play.as_mut()) {
            // The generator emits one canonical copy per face. First try
            // to keep the exact declaration with an unpinned duplicate.
            for g in pins {
                if !partial(&g.cards, p) {
                    continue;
                }
                // The reverse can happen as well: an intact pinned play
                // needs the upper copy in the rack instead of the lower.
                if p.kind == g.kind
                    && p.high == g.high
                    && p.wild_as == g.wild_as
                    && p.cards
                        .iter()
                        .map(|id| id % 54)
                        .eq(g.cards.iter().map(|id| id % 54))
                {
                    p.cards.clone_from(&g.cards);
                    break;
                }
                for &id in &g.cards {
                    let twin = if id >= 54 { id - 54 } else { id + 54 };
                    if pinned(twin) || !v.hand.contains(&twin) || p.cards.contains(&twin) {
                        continue;
                    }
                    if let Some(c) = p.cards.iter_mut().find(|c| **c == id) {
                        *c = twin
                    }
                }
            }
        }
        plan_with_locks(v, pins, &mut choices);
        // If the last pile can go out under its own declaration, keep
        // that declaration on a tie. A higher table play may require a
        // different interpretation of the same wild cards.
        if let [pin] = pins {
            if pin.cards.len() == v.hand.len() && choices.first().is_some_and(|c| !c.endgame) {
                if let Some(i) = choices.iter().position(|c| c.play.as_ref() == Some(pin)) {
                    choices[..=i].rotate_right(1);
                }
            }
        }
        let splits = |p: &Play| pins.iter().any(|g| partial(&g.cards, p));
        if let Some(first) = choices.first().filter(|c| {
            !c.endgame
                && c.score < 500
                && c.role != "block"
                && c.play
                    .as_ref()
                    .is_some_and(|p| splits(p) && p.cards.len() < v.hand.len())
        }) {
            // Prefer an intact play of the same type first. Do not promote
            // a costly bomb or a pass just to preserve a lock.
            let best = first.play.as_ref().unwrap();
            let alt = choices.iter().position(|c| {
                c.play.as_ref().is_some_and(|p| {
                    p.kind == best.kind
                        && p.cards.len() == best.cards.len()
                        && !splits(p)
                        && c.score >= first.score - if p.high == best.high { 80 } else { 36 }
                })
            });
            if let Some(i) = alt {
                choices[..=i].rotate_right(1);
                choices[0].reason = "这样出可以保留锁定的牌组。".into();
            }
        }
    }
    let mut picks = Vec::<Advice>::new();
    let mut plays = 0;
    for c in choices {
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
    assess_with_pins(v, play, &[])
}

/// Evaluate the physical cards actually played. Unlike a suggestion, a
/// replay must not silently replace one copy by another.
pub fn assess_with_locks(v: &View<'_>, play: Option<&Play>, locked: &[Vec<u8>]) -> Option<Advice> {
    if locked.is_empty() {
        return assess_with_pins(v, play, &[]);
    }
    assess_with_pins(v, play, &locked_plays(v.hand, v.level, locked))
}

/// Replay a legal action with the exact declarations in the original rack.
pub fn assess_with_pins(v: &View<'_>, play: Option<&Play>, pins: &[Play]) -> Option<Advice> {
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
    let mut choices = evaluate(v, play);
    if !pins.is_empty() {
        plan_with_locks(v, pins, &mut choices);
    }
    choices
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
            levels: [2; 2],
            ace_tries: [0; 2],
            counts: [hand.len(), 8, 8, 8],
            top: None,
            leader: 0,
            played: &[],
            history: &[],
        }
    }

    #[test]
    fn an_ordinary_straight_declared_with_a_wild_does_not_become_a_flush() {
        let hand = [4, 8, 12, 16, 2, 36, 53];
        let locked = [vec![4, 8, 12, 16, 2]];
        let default = locked_plays(&hand, 2, &locked);
        assert_eq!(default[0].kind, "flush");
        let pins = declared_locks(&hand, 2, &locked, &[Some(("straight".into(), 7))]);
        assert_eq!((pins[0].kind.as_str(), pins[0].high), ("straight", 7));
        assert!(declared_locks(&hand, 2, &locked, &[Some(("full".into(), 7))]).is_empty());
        let top = resolve(&[32], 2).remove(0);
        let mut v = table(&hand);
        v.top = Some(&top);
        v.leader = 3;
        let jack = resolve(&[36], 2).remove(0);
        let left = |pins: &[Play]| assess_with_pins(&v, Some(&jack), pins).unwrap().plan;
        assert_eq!(left(&default).bombs, 1);
        assert_eq!(left(&pins).bombs, 0);
        let replies = suggest_with_pins(&v, &pins);
        let pass = replies.iter().find(|a| a.play.is_none()).unwrap();
        assert_eq!((pass.plan.turns, pass.plan.bombs), (3, 0));
        let mut tail = table(&hand[..5]);
        let finish = suggest_with_pins(&tail, &pins);
        assert_eq!(finish[0].play.as_ref(), Some(&pins[0]));
        let bomb = resolve(&[20, 21, 22, 23], 2).remove(0);
        tail.top = Some(&bomb);
        tail.leader = 3;
        let forced = suggest_with_pins(&tail, &pins);
        assert_eq!(forced[0].play.as_ref().unwrap().kind, "flush");
    }

    #[test]
    fn an_intact_pinned_flush_can_use_the_upper_copy_to_reply() {
        let hand = [4, 8, 12, 16, 20, 58, 32, 43];
        let locked = [vec![58, 8, 12, 16, 20]];
        let mut v = table(&hand);
        let top = resolve(&[53], 9).remove(0);
        v.level = 9;
        v.levels = [9; 2];
        v.top = Some(&top);
        v.leader = 3;
        let options = suggest_with_locks(&v, &locked);
        let flush = options
            .iter()
            .find_map(|a| a.play.as_ref().filter(|p| p.kind == "flush"))
            .unwrap();
        assert_eq!(flush.cards, locked[0]);
    }

    #[test]
    fn a_pinned_diamond_jack_cannot_also_recover_a_straight() {
        let hand = [
            98, 107, 15, 88, 35, 13, 25, 12, 95, 19, 16, 1, 2, 37, 9, 33, 79, 96, 24, 83, 4, 76,
            61, 102, 28, 3, 49,
        ];
        let locked = [vec![25, 83, 33, 37, 95]];
        let mut v = table(&hand);
        v.level = 14;
        v.levels = [14; 2];
        v.ace_tries = [1; 2];
        v.counts = [27; 4];
        let straight = resolve(&[9, 12, 16, 76, 24], 14).remove(0);
        let line = assess_with_locks(&v, Some(&straight), &locked).unwrap();
        assert_eq!(line.plan.bombs, 1);
        assert!(!line.reason.contains("更大的同类牌能接回来"), "{line:?}");
        let options = suggest_with_locks(&v, &locked);
        let lead = options[0].play.as_ref().unwrap();
        assert!(
            lead.cards.iter().all(|c| !locked[0].contains(c)),
            "{options:?}"
        );
        for choice in &options {
            if choice.play.as_ref().is_some_and(|p| p.kind == "straight") {
                assert!(
                    !choice.reason.contains("更大的同类牌能接回来"),
                    "{options:?}"
                );
            }
        }

        // Later the J came from the right. The heart Q is a singleton,
        // since the other queen is still part of the diamond flush.
        let top = resolve(&[90], 14).remove(0);
        let left: Vec<_> = hand
            .iter()
            .copied()
            .filter(|id| !straight.cards.contains(id))
            .collect();
        v.hand = &left;
        v.top = Some(&top);
        v.leader = 3;
        v.counts = [22, 22, 11, 21];
        v.played = &[
            9, 12, 16, 76, 24, 26, 29, 89, 36, 40, 32, 92, 97, 46, 48, 0, 54, 56, 62, 65, 66, 68,
            69, 87, 104, 103, 51, 105, 30, 31, 70, 90,
        ];
        let replies = suggest_with_locks(&v, &locked);
        let reply = &replies[0];
        assert_eq!(reply.play.as_ref().unwrap().cards, [96], "{replies:?}");
        assert_eq!(reply.plan.bombs, 1);
        assert!(!reply.reason.contains("拆对"));
        let played = assess_with_locks(&v, reply.play.as_ref(), &locked).unwrap();
        assert!(!played.reason.contains("拆对"));
        let diamond = resolve(&[95], 14).remove(0);
        let split = assess_with_locks(&v, Some(&diamond), &locked).unwrap();
        assert!(split.reason.contains("拆开锁定"));
    }

    #[test]
    fn choose_the_unpinned_copy_but_record_the_actual_one() {
        let hand = [4, 8, 12, 16, 20, 58, 32, 43];
        let locked = [vec![4, 8, 12, 16, 20]];
        let mut v = table(&hand);
        let top = resolve(&[0], 9).remove(0);
        v.level = 9;
        v.levels = [9; 2];
        v.top = Some(&top);
        v.leader = 3;
        let choices = suggest_with_locks(&v, &locked);
        let three = choices
            .iter()
            .find_map(|c| {
                c.play
                    .as_ref()
                    .filter(|p| p.high == 3 && p.kind == "single")
            })
            .unwrap();
        assert_eq!(three.cards, [58]);
        let original = resolve(&[4], 9).remove(0);
        let actual = assess_with_locks(&v, Some(&original), &locked).unwrap();
        assert_eq!(actual.play, Some(original));
        assert!(actual.reason.contains("拆开锁定"));
    }

    #[test]
    fn a_lock_does_not_prevent_an_emergency_block() {
        let hand = [53, 107, 12, 20, 32];
        let mut v = table(&hand);
        let top = resolve(&[4], 2).remove(0);
        v.top = Some(&top);
        v.leader = 2;
        v.counts[1] = 1;
        let choices = suggest_with_locks(&v, &[vec![53, 107]]);
        let first = &choices[0];
        assert_eq!(first.play.as_ref().unwrap().high, 17);
        assert!(first.reason.contains("拆开锁定"));
    }

    #[test]
    fn only_reserve_complete_disjoint_legal_piles() {
        let hand = [4, 5, 7, 8, 9];
        let locked = [vec![4, 8], vec![4, 5], vec![4, 7], vec![12], vec![8, 9]];
        let pins = locked_plays(&hand, 2, &locked);
        assert_eq!(pins.len(), 2);
        assert_eq!(pins[0].cards, [4, 5]);
        assert_eq!(pins[1].cards, [8, 9]);
    }

    #[test]
    fn preserve_the_selected_diamond_run_when_the_other_six_can_play() {
        // 5D 6D 7D 7H(8D) 9D is the user's chosen straight flush.
        let hand = [
            13, 17, 21, 22, 29, 32, 34, 88, 35, 48, 49, 51, 46, 100, 16, 71, 19, 12, 15, 37, 38,
            39, 53, 23, 24, 6, 3,
        ];
        let mut v = table(&hand);
        v.level = 7;
        v.levels = [7; 2];
        v.counts = [27; 4];
        let keep = vec![13, 17, 21, 22, 29];
        let choices = suggest_with_locks(&v, std::slice::from_ref(&keep));
        let first = choices[0].play.as_ref().unwrap();
        assert!(
            first.cards.iter().all(|c| !keep.contains(c))
                || keep.iter().all(|c| first.cards.contains(c)),
            "{first:?}"
        );
        for p in choices.iter().filter_map(|c| c.play.as_ref()) {
            assert!(resolve(&p.cards, 7).contains(p));
        }
    }
    #[test]
    fn preserving_structure_in_the_exchange_can_change_the_suit_or_rank() {
        // Either ace is a legal tribute. The club is the end of a flush.
        let hand = [32, 36, 40, 44, 48, 49, 4, 7];
        assert_eq!(exchange(&hand, 2, &[48, 49]), 49);
        // The isolated eight is a better return than breaking the low run.
        let hand = [4, 8, 12, 16, 20, 26, 33, 34];
        assert_eq!(exchange(&hand, 2, &[4, 8, 12, 16, 20, 26]), 26);
        let hand: Vec<u8> = (0..28).collect();
        assert!([4, 8].contains(&exchange(&hand, 2, &[4, 8])));
    }

    #[test]
    fn a_rich_opening_and_off_list_actual_have_independent_covers() {
        let hand = [
            48, 49, 103, 50, 51, 16, 17, 20, 23, 24, 2, 44, 46, 47, 41, 43, 29, 83, 31, 0, 1, 12,
            13, 67, 4, 6, 33,
        ];
        let mut v = table(&hand);
        v.counts = [27; 4];
        let opening = &suggest(&v)[0];
        assert_eq!(opening.plan.bombs, 1);
        assert!(opening.plan.turns <= 5);
        let declared = resolve(&[1], 2).remove(0);
        let actual = assess(&v, Some(&declared)).unwrap();
        // AAAAA / 667788 / KKKQQ / 999 / 55533 / 2 / T
        assert!(actual.plan.turns <= 7, "{actual:?}");
        assert_eq!(actual.plan.bombs, 1);
        let groups = [
            vec![48, 49, 103, 50, 51],
            vec![16, 17, 20, 23, 24, 2],
            vec![44, 46, 47, 41, 43],
            vec![29, 83, 31],
            vec![12, 13, 67, 4, 6],
            vec![0],
            vec![33],
        ]
        .map(|ids| resolve(&ids, 2).remove(0));
        let mut plan = actual.plan.clone();
        from_groups(&mut plan, &groups, &v);
        assert_eq!((plan.turns, plan.bombs, plan.weak), (7, 1, 1));
        assert_eq!(plan.role, actual.plan.role);
    }

    #[test]
    fn keep_six_fives_over_a_flush_when_the_same_triple_can_carry_sixes() {
        let mut v = table(&[
            40, 67, 84, 42, 91, 44, 83, 22, 11, 93, 65, 48, 15, 1, 63, 0, 14, 81, 33, 3, 66, 76,
            73, 77, 13, 70, 12,
        ]);
        v.counts = [27; 4];
        let options = evaluate(&v, None);
        let index = |ids: &[u8]| {
            options
                .iter()
                .position(|c| c.play.as_ref().is_some_and(|p| p.cards == ids))
                .unwrap()
        };
        assert!(index(&[63, 11, 65, 70, 73]) < index(&[63, 11, 65, 12, 66]));
        let (_, layout) = delegated_play(&v).unwrap();
        assert!(layout
            .iter()
            .any(|g| g.kind == "bomb" && g.high == 5 && g.cards.len() == 6));
    }

    #[test]
    fn block_the_last_pair_even_when_the_other_opponent_has_five() {
        let mut v = table(&[
            56, 93, 75, 30, 8, 79, 16, 15, 59, 76, 20, 23, 88, 102, 48, 77,
        ]);
        let top = resolve(&[40, 94, 41, 96], 4).remove(0);
        v.level = 4;
        v.levels = [4; 2];
        v.seat = 2;
        v.leader = 3;
        v.top = Some(&top);
        v.counts = [15, 5, 16, 2];
        let stop = best(&v);
        assert_eq!((stop.kind.as_str(), stop.cards.len()), ("bomb", 5));
    }

    #[test]
    fn breaking_a_flush_cannot_make_the_same_low_straight_safer() {
        let mut v = table(&[48, 105, 10, 55, 65, 15, 3, 7, 34, 67]);
        v.level = 10;
        v.levels = [10; 2];
        v.counts = [10, 10, 21, 5];
        let (p, rest) = delegated_play(&v).unwrap();
        assert_eq!(p.kind, "flush");
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].kind, "straight");
    }

    #[test]
    fn cash_the_bomb_before_a_low_straight_against_five_cards() {
        let mut v = table(&[76, 11, 15, 70, 58, 37, 92, 39, 38]);
        v.level = 13;
        v.levels = [13; 2];
        v.counts = [9, 5, 6, 19];
        let p = best(&v);
        assert_eq!(p.kind, "bomb");
        assert_eq!(p.high, 11);
    }

    #[test]
    fn a_short_partner_cannot_cover_a_pair_or_a_trump() {
        let mut v = table(&[8, 9, 10, 11, 20, 36]);
        v.counts = [6, 8, 1, 3];
        v.leader = 3;
        let low = resolve(&[4, 5], 2).remove(0);
        v.top = Some(&low);
        assert_eq!(best(&v).kind, "bomb");
        let joker = resolve(&[53], 2).remove(0);
        v.top = Some(&joker);
        assert_eq!(best(&v).kind, "bomb");
    }

    #[test]
    fn last_defender_stops_three_cards_but_not_three_known_singles() {
        let top = resolve(&[4, 5], 2).remove(0);
        let hand = [8, 9, 10, 11, 20, 36];
        for us in 0..4 {
            let mut v = table(&hand);
            v.seat = us;
            v.top = Some(&top);
            v.leader = (us + 1) % 4;
            v.counts = [8; 4];
            v.counts[us] = hand.len();
            v.counts[v.leader] = 3;
            assert_eq!(best(&v).kind, "bomb");
            v.counts = [0; 4];
            v.counts[us] = hand.len();
            v.counts[v.leader] = 3;
            let played: Vec<_> = (0..108)
                .filter(|id| !hand.contains(id) && ![40, 44, 48].contains(id))
                .collect();
            v.played = &played;
            assert!(!Table::new(&v).closing);
            assert!(suggest(&v)[0].play.is_none());
            // When the jack is also secure, cashing the bomb instead
            // starts a forced run, even against three separate cards.
            let played: Vec<_> = (0..108)
                .filter(|id| !hand.contains(id) && ![24, 28, 32].contains(id))
                .collect();
            v.played = &played;
            assert_eq!(best(&v).kind, "bomb");
        }
    }

    #[test]
    fn a_public_joker_can_take_an_ace_after_the_trick_reopens() {
        let mut v = table(&[48, 20, 21, 22, 23, 8, 16, 32]);
        v.counts = [8, 1, 20, 20];
        let mut show = event(1, &[]);
        show.action = "resist".into();
        show.jokers = Some([1, 3]);
        let history = [show, event(1, &[44]), event(2, &[]), event(3, &[])];
        let played: Vec<_> = (0..108)
            .rev()
            .filter(|id| !v.hand.contains(id) && ![53, 107, 52, 49, 50, 51].contains(id))
            .take(59)
            .collect();
        v.history = &history;
        v.played = &played;
        v.leader = 1;
        v.top = history[1].play.as_ref();
        assert_eq!(best(&v).kind, "bomb");
        assert_eq!(delegated_play(&v).unwrap().0.kind, "bomb");
        assert_eq!(
            suggest_with_locks(&v, &[vec![20, 21, 22]])[0]
                .play
                .as_ref()
                .unwrap()
                .kind,
            "bomb"
        );
    }

    #[test]
    fn a_known_last_straight_trumps_history_and_the_partners_wind() {
        let mut v = table(&[20, 21, 22, 23, 4, 5, 12, 13, 25, 26, 28, 30, 8, 9]);
        v.counts = [14, 5, 0, 0];
        let played: Vec<_> = (0..108)
            .filter(|id| !v.hand.contains(id) && ![32, 37, 43, 47, 48].contains(id))
            .collect();
        let top = resolve(&[24, 29, 34, 39, 40], 2).remove(0);
        v.top = Some(&top);
        v.leader = 2;
        v.played = &played;
        assert_eq!(best(&v).kind, "bomb");
    }

    #[test]
    fn a_public_last_bomb_can_finish_over_an_unrelated_shape() {
        let mut v = table(&[40, 41, 42, 43, 8, 16, 24]);
        v.counts = [7, 4, 0, 0];
        let played: Vec<_> = (0..108)
            .filter(|id| !v.hand.contains(id) && ![20, 21, 22, 23].contains(id))
            .collect();
        v.played = &played;
        let t = Table::new(&v);
        assert!(t.danger(&v, 1, &resolve(&[8], 2)[0]));
        assert!(!t.danger(&v, 1, &resolve(&[40, 41, 42, 43], 2)[0]));
        assert_eq!(best(&v).kind, "bomb");
    }

    #[test]
    fn retain_a_joker_for_recapture_but_cash_it_before_a_last_group() {
        let mut v = table(&[
            74, 88, 85, 84, 39, 40, 3, 54, 46, 42, 63, 47, 56, 32, 103, 53, 21, 67, 7, 34, 77, 2,
            12, 11, 96, 58, 95,
        ]);
        v.counts = [27; 4];
        let p = best(&v);
        assert!(!p.cards.contains(&53));
        assert!(p.cards.len() > 1);
        v.hand = &[53, 4, 5];
        v.counts = [3, 3, 3, 3];
        assert_eq!(best(&v).cards, [53]);
    }

    #[test]
    fn read_a_strong_control_with_five_or_six_left_as_a_possible_last_lead() {
        let mut v = table(&[8, 9, 10, 11, 20, 36]);
        let high = resolve(&[48, 49], 2).remove(0);
        let low = resolve(&[4, 5], 2).remove(0);
        v.leader = 3;
        for left in [3, 5, 6] {
            v.counts[3] = left;
            v.top = Some(&low);
            assert!(suggest(&v)[0].play.is_none());
            v.top = Some(&high);
            let advice = &suggest(&v)[0];
            assert_eq!(advice.plan.role, "block");
            assert_eq!(advice.play.as_ref().unwrap().kind, "bomb");
        }
    }

    #[test]
    fn take_over_a_long_partner_hand_to_cash_the_last_plate() {
        // Played round, level five. Partner took our straight with a
        // ten-high straight and the next seat passed. A four-jack bomb
        // is not invincible, but leaves exactly QQQKKK.
        let hand = [101, 36, 40, 100, 92, 95, 99, 37, 41, 38];
        let top = resolve(&[70, 20, 26, 85, 86], 5).remove(0);
        let mut v = table(&hand);
        v.level = 5;
        v.levels = [5, 2];
        v.leader = 2;
        v.top = Some(&top);
        v.played = &[
            32, 33, 34, 54, 3, 48, 102, 50, 4, 7, 82, 83, 31, 88, 35, 89, 1, 55, 56, 57, 61, 11,
            66, 19, 23, 63, 13, 17, 22, 24, 70, 20, 26, 85, 86,
        ];
        v.counts = [10, 22, 22, 19];
        let pick = &suggest(&v)[0];
        assert_eq!(pick.play.as_ref().unwrap().cards, [36, 37, 38, 92]);
        assert_eq!((pick.plan.turns, pick.plan.role.as_ref()), (1, "run"));
        v.counts[2] = 2;
        assert!(suggest(&v)[0].play.is_none());
    }

    #[test]
    fn a_later_high_pass_does_not_hide_an_earlier_cheap_exit() {
        let mut v = table(&[12, 20, 21, 37]);
        v.counts[2] = 1;
        let history = [
            event(1, &[8]),
            event(2, &[]),
            event(3, &[44]),
            event(0, &[]),
            event(1, &[]),
            event(2, &[]),
        ];
        let test = resolve(&[12], 2).remove(0);
        v.history = &history;
        assert!(Table::new(&v).earlier_chance(2, &test));
        let mut changed = history.to_vec();
        changed.extend([
            event(3, &[4]),
            event(0, &[]),
            event(1, &[]),
            event(2, &[48]),
        ]);
        v.history = &changed;
        assert!(!Table::new(&v).earlier_chance(2, &test));
    }

    #[test]
    fn keep_a_pair_when_shortening_the_hand_would_also_lose_a_stop() {
        let hand = [
            92, 90, 50, 27, 100, 93, 99, 36, 14, 72, 81, 18, 26, 76, 80, 95, 78, 29, 94, 97, 51, 13,
        ];
        let top = resolve(&[8], 9).remove(0);
        let mut v = table(&hand);
        v.level = 9;
        v.levels = [9, 9];
        v.counts = [22, 21, 27, 27];
        v.played = &[86, 34, 35, 54, 1, 40, 42, 96, 7, 61, 8];
        v.top = Some(&top);
        v.leader = 1;
        let advice = suggest(&v);
        let best = &advice[0];
        assert_eq!(best.play.as_ref().unwrap().cards, [76]);
        assert_eq!(
            (best.plan.turns, best.plan.controls, best.plan.weak),
            (7, 4, 0)
        );
        let split = advice
            .iter()
            .find(|a| a.play.as_ref().is_some_and(|p| p.high == 5))
            .unwrap();
        assert_eq!(
            (split.plan.turns, split.plan.controls, split.plan.weak),
            (6, 3, 1)
        );
        assert!(split.reason.contains("拆对"));
    }

    #[test]
    fn block_a_known_last_card_as_cheaply_as_possible() {
        let mut gift = event(0, &[16]);
        gift.action = "return".into();
        gift.to = Some(1);
        let history = [gift];
        let top = resolve(&[4], 2).remove(0);
        let mut v = table(&[12, 24, 53, 29, 37]);
        v.top = Some(&top);
        v.leader = 2;
        v.counts[1] = 1;
        v.history = &history;
        // The six returned publicly is still held. The eight suffices.
        assert_eq!(best(&v).cards, [24]);
        v.history = &[];
        assert_eq!(best(&v).cards, [53]);
        v.hand = &[8, 9, 10, 11, 12, 20, 28];
        v.counts[0] = 7;
        assert_eq!(best(&v).kind, "bomb");
    }

    #[test]
    fn split_a_bomb_only_to_feed_a_publicly_known_last_card() {
        let mut v = table(&[4, 5, 6, 7, 40, 44]);
        v.counts = [6, 0, 1, 8];
        let mut gift = event(3, &[20]);
        gift.action = "return".into();
        gift.to = Some(2);
        let history = [gift];
        v.history = &history;
        let advice = &suggest(&v)[0];
        assert_eq!(advice.play.as_ref().unwrap().cards, [4]);
        assert_eq!(advice.plan.role, "support");
        let low = resolve(&[12], 2).remove(0);
        v.top = Some(&low);
        v.leader = 3;
        assert!(suggest(&v)[0].play.is_none());
        // An opposing single in between revokes the guaranteed feed.
        v.counts[1] = 1;
        // Neither Q nor K rules out an immediate exit. Four threes
        // beat the single even though their printed rank is lower.
        let stop = best(&v);
        assert_eq!(stop.kind, "bomb");
        assert!(beats(&stop, &low));
    }

    #[test]
    fn the_same_cards_can_call_for_a_different_line_when_defending_ace() {
        // Across all 30 legal allocations, the single scores 141 vs 114
        // on our A. The pair scores 54 vs 27 on theirs. The independent
        // rules oracle in endgame.rs verifies both comparisons.
        let ids = [76, 41, 104, 32, 87, 46, 34, 95];
        let played: Vec<_> = (0..108).filter(|c| !ids.contains(c)).collect();
        let mut v = table(&ids[..3]);
        v.played = &played;
        v.level = 14;
        v.counts = [3, 2, 2, 1];
        v.levels = [14, 10];
        v.ace_tries = [1, 0];
        let attack = &suggest(&v)[0];
        assert!(attack.plan.endgame);
        assert_eq!(attack.play.as_ref().unwrap().cards, [41]);
        v.levels = [10, 14];
        v.ace_tries = [0, 1];
        let defend = &suggest(&v)[0];
        assert!(defend.plan.endgame);
        assert_eq!(defend.play.as_ref().unwrap().kind, "pair");
        // A line selected by the endgame search must identify whose
        // attempt it is without implying that both teams can win now.
        assert!(
            attack.reason.contains("我方正在翻山") || defend.reason.contains("对方正在翻山"),
            "{attack:?} {defend:?}"
        );
        assert!(!attack.reason.contains("对方正在翻山"));
        assert!(!defend.reason.contains("我方正在翻山"));
    }

    #[test]
    fn accept_cheap_opening_offers_without_spending_a_control() {
        // The lowest single clears a weak turn but cannot win outright.
        // A partner who is about to run gets to keep the lead.
        let lead = resolve(&[4], 2).remove(0);
        let mut v = table(&[
            8, 17, 20, 29, 32, 42, 46, 52, 53, 12, 41, 34, 35, 47, 49, 50,
        ]);
        v.counts = [v.hand.len(), 21, 15, 19];
        v.top = Some(&lead);
        v.leader = 2;
        let history = [event(2, &[4])];
        v.history = &history;
        assert_eq!(best(&v).cards, [8]);
        v.counts[2] = 4;
        assert!(suggest(&v)[0].play.is_none());
    }

    #[test]
    fn take_a_low_single_with_control_but_protect_short_partners_and_wind() {
        let lead = resolve(&[4], 2).remove(0);
        let mut v = table(&[12, 36, 53]);
        v.top = Some(&lead);
        v.leader = 2;
        assert_eq!(best(&v).cards, [12]);
        v.counts[2] = 2;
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
            jokers: None,
            timeout: false,
            autoplay: false,
        }
    }

    fn best(v: &View<'_>) -> Play {
        let picks = suggest(v);
        picks[0].play.clone().unwrap_or_else(|| panic!("{picks:?}"))
    }

    #[test]
    fn a_single_exposed_joker_cannot_pair_with_the_other_seats_joker() {
        let mut v = table(&[52, 106, 4]);
        let mut reveal = event(1, &[]);
        reveal.action = "resist".into();
        reveal.jokers = Some([1, 3]);
        let rest = [53, 107, 8, 16, 24, 32, 40, 48, 12, 17, 21, 25, 29];
        let played: Vec<_> = (0..108)
            .filter(|id| !v.hand.contains(id) && !rest.contains(id))
            .collect();
        v.played = &played;
        v.counts = [3, 1, 9, 3];
        v.history = std::slice::from_ref(&reveal);
        let pair = resolve(&[52, 106], v.level).remove(0);
        let t = Table::new(&v);
        assert!(t.pool.complete);
        assert!(t.secure(&pair));
        assert_eq!(best(&v).kind, "pair");
        v.history = &[];
        assert!(!Table::new(&v).secure(&pair));
    }

    #[test]
    fn recovery_requires_an_intermediate_reply_not_just_a_higher_card() {
        let mut v = table(&[4, 52, 53]);
        let t = Table::new(&v);
        let single = |id| resolve(&[id], 2).remove(0);
        let reserve = Plan::group(&single(53), &t);
        assert!(t.recover(&single(4), reserve));
        assert!(!t.recover(&single(52), reserve));
        let played: Vec<_> = (0..108)
            .filter(|id| !v.hand.contains(id) && ![5, 6, 7, 107].contains(id))
            .collect();
        v.played = &played;
        v.counts = [3, 1, 2, 1];
        let t = Table::new(&v);
        assert!(!t.recover(&single(4), reserve));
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
        let high = [event(1, &[36, 39]), event(2, &[])];
        v.history = &high;
        assert_eq!(best(&v).kind, "pair");
    }

    #[test]
    fn take_a_five_card_offer_when_six_cards_are_actually_two_turns() {
        let history = [event(2, &[5, 9, 13, 18, 21]), event(3, &[])];
        let mut v = table(&[8, 12, 17, 20, 24, 36]);
        v.history = &history;
        v.leader = 2;
        v.top = history[0].play.as_ref();
        v.counts = [6, 10, 4, 10];
        let (play, rest) = delegated_play(&v).unwrap();
        assert_eq!(play.kind, "straight");
        assert_eq!(rest.len(), 1);
        assert_eq!(rest[0].cards, [36]);
        // A short partner can retain this trick to finish.
        v.counts[2] = 2;
        assert!(suggest(&v)[0].play.is_none());
    }

    #[test]
    fn keep_the_big_joker_when_the_pair_is_equally_secure() {
        let mut v = table(&[53, 8, 9, 4]);
        v.counts = [4, 1, 8, 1];
        let (play, rest) = delegated_play(&v).unwrap();
        assert_eq!(play.kind, "pair");
        assert!(rest.iter().any(|p| p.cards == [53]));
    }

    #[test]
    fn accept_a_partners_straight_when_two_runs_can_go_back_to_back() {
        let mut v = table(&[37, 35, 11, 23, 77, 18, 27, 85, 66, 26]);
        v.level = 12;
        v.levels = [12; 2];
        let history = [event(2, &[8, 12, 16, 21, 24]), event(3, &[])];
        v.history = &history;
        v.top = history[0].play.as_ref();
        v.leader = 2;
        v.counts = [10, 21, 11, 10];
        let (play, left) = delegated_play(&v).unwrap();
        assert_eq!((play.kind.as_str(), play.high), ("straight", 11));
        assert_eq!(left.len(), 1);
        assert_eq!((left[0].kind.as_str(), left[0].high), ("straight", 8));
        assert_eq!(suggest(&v)[0].plan.turns, 1);
    }

    #[test]
    fn every_private_group_uses_the_scored_declaration_and_a_distinct_physical_card() {
        let mut rng = StdRng::seed_from_u64(92414);
        for level in 2..=14 {
            let wild = (level - 2) * 4 + 2;
            for size in [4, 7, 10, 14, 22, 27] {
                let mut deck: Vec<u8> = (0..108)
                    .filter(|&id| id != wild && id != wild + 54)
                    .collect();
                deck.shuffle(&mut rng);
                deck.truncate(size - 2);
                deck.extend([wild, wild + 54]);
                let mut v = table(&deck);
                v.level = level;
                v.levels = [level; 2];
                v.ace_tries = [u8::from(level == 14); 2];
                let t = Table::new(&v);
                let check = |groups: &[Play], spent: &[u8]| {
                    let mut ids = spent.to_vec();
                    let mut plan = Plan::default();
                    for p in groups {
                        assert!(
                            resolve(&p.cards, level).iter().any(|q| q.kind == p.kind
                                && q.high == p.high
                                && q.wild_as == p.wild_as),
                            "{p:?} at {level}"
                        );
                        ids.extend(&p.cards);
                        plan = plan.with(Plan::group(p, &t));
                    }
                    let mut hand = deck.clone();
                    ids.sort_unstable();
                    hand.sort_unstable();
                    assert_eq!(ids, hand);
                    plan
                };
                check(&seat_groups(&v), &[]);
                let (play, groups) = delegated_play(&v).unwrap();
                let plan = check(&groups, &play.cards);
                let choice = &suggest(&v)[0];
                assert_eq!(choice.play.as_ref(), Some(&play));
                let best = &choice.plan;
                assert_eq!(
                    (
                        plan.turns,
                        plan.bombs,
                        plan.controls,
                        plan.secure,
                        plan.weak
                    ),
                    (
                        best.turns,
                        best.bombs,
                        best.controls,
                        best.secure,
                        best.weak
                    )
                );
            }
        }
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
                    levels: [level; 2],
                    ace_tries: [u8::from(level == 14); 2],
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
