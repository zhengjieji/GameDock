//! Rules for a four-seat, two-team match. Seat numbers advance in play order.
//! Only `events` is public history. Never send another seat's hand or an
//! uncommitted exchange choice to a player.
use crate::cards::{beats, rank, resolve, strength, wild, Play};
use serde::Serialize;

#[derive(Clone, Debug, Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct Event {
    pub seat: usize,
    pub action: String,
    pub play: Option<Play>,
    pub to: Option<usize>,
    /// Seats revealing the big jokers in deck order (53, 107). A reveal
    /// never removes a card from a hand or counts as a played card.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jokers: Option<[usize; 2]>,
    /// Current count on every play that leaves this seat with 1–10 cards.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<usize>,
    /// Set by the room when it had to act for an expired human seat.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub timeout: bool,
    /// The human seat explicitly delegated this action to the AI.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub autoplay: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
struct Transfer {
    from: usize,
    to: usize,
    selected: Option<u8>,
}

impl Transfer {
    fn new(from: usize, to: usize) -> Self {
        Self {
            from,
            to,
            selected: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct Game {
    pub hands: [Vec<u8>; 4],
    /// Rank in force throughout this deal, including the last play.
    pub level: u8,
    pub levels: [u8; 2],
    /// The opening deal has a shared level. Thereafter the previous
    /// first finisher's team owns the level, even when both are on A.
    pub level_team: Option<usize>,
    /// Attempts already started, including this deal. Kept through
    /// settlement so the replay still describes a failed third try.
    pub mountain: [u8; 2],
    pub turn: usize,
    pub leader: usize,
    pub top: Option<Play>,
    /// A double win ends after two exits. The losers have no artificial order.
    pub finish: Vec<usize>,
    pub phase: String,
    pub round: u32,
    pub events: Vec<Event>,
    /// Current public counts for active seats holding one to ten cards.
    pub reports: [Option<usize>; 4],
    /// Winning team of this deal, only present after settlement.
    pub winner: Option<usize>,
    exchange: Vec<Transfer>,
}

fn deal(deck: Vec<u8>) -> Result<[Vec<u8>; 4], String> {
    if deck.len() != 108 {
        return Err("牌堆需要完整的两副牌".into());
    }
    let mut seen = [false; 108];
    let mut hands = std::array::from_fn(|_| Vec::with_capacity(28));
    for (index, id) in deck.into_iter().enumerate() {
        if id >= 108 || seen[id as usize] {
            return Err("牌堆包含重复或无效的牌".into());
        }
        seen[id as usize] = true;
        hands[index % 4].push(id);
    }
    Ok(hands)
}

impl Game {
    /// Start a match with both teams at the same rank. The caller supplies a
    /// shuffled permutation of 0..108, a rank in 2..=14 and a seat in 0..4.
    pub fn new(deck: Vec<u8>, level: u8, first: usize) -> Self {
        assert!((2..=14).contains(&level) && first < 4);
        Self {
            hands: deal(deck).expect("a complete shuffled double deck"),
            level,
            levels: [level; 2],
            level_team: None,
            mountain: [u8::from(level == 14); 2],
            turn: first,
            leader: first,
            top: None,
            finish: Vec::new(),
            phase: "play".into(),
            round: 1,
            events: Vec::new(),
            reports: [None; 4],
            winner: None,
            exchange: Vec::new(),
        }
    }

    fn record(&mut self, seat: usize, action: &str, play: Option<Play>, to: Option<usize>) {
        let left = self.hands[seat].len();
        let report = if action == "play" {
            self.reports[seat] = (1..=10).contains(&left).then_some(left);
            self.reports[seat]
        } else {
            None
        };
        self.events.push(Event {
            jokers: None,
            seat,
            action: action.into(),
            play,
            to,
            report,
            timeout: false,
            autoplay: false,
        });
    }

    pub fn active_attempts(&self) -> [u8; 2] {
        std::array::from_fn(|team| {
            if self.level == 14
                && self.levels[team] == 14
                && self.level_team.is_none_or(|t| t == team)
            {
                self.mountain[team]
            } else {
                0
            }
        })
    }

    pub fn next_round(&mut self, deck: Vec<u8>) -> Result<(), String> {
        if self.phase != "round_end" {
            return Err("当前不能开始下一副".into());
        }
        let hands = deal(deck)?;
        let first = self.finish[0];
        let second = self.finish[1];
        let exchanges = if first % 2 == second % 2 {
            // On a tie, both tributes move clockwise. The stronger card
            // overrides this pairing only after both choices are committed.
            vec![
                Transfer::new((first + 1) % 4, first),
                Transfer::new((second + 1) % 4, second),
            ]
        } else {
            vec![Transfer::new(self.finish[3], first)]
        };
        let red_jokers = exchanges
            .iter()
            .flat_map(|gift| hands[gift.from].iter())
            .filter(|&&id| rank(id) == 16)
            .count();
        self.round = self.round.checked_add(1).ok_or("副数超限")?;
        self.level = self.levels[first % 2];
        self.level_team = Some(first % 2);
        for team in 0..2 {
            if self.levels[team] != 14 {
                self.mountain[team] = 0;
            } else if team == first % 2 {
                self.mountain[team] += 1;
            }
        }
        self.hands = hands;
        self.finish.clear();
        self.events.clear();
        self.reports = [None; 4];
        self.top = None;
        self.winner = None;
        self.leader = first;
        if red_jokers == 2 {
            self.phase = "play".into();
            self.turn = first;
            let holder = exchanges
                .iter()
                .find(|gift| self.hands[gift.from].iter().any(|&id| rank(id) == 16))
                .expect("both big jokers are on the paying side");
            self.record(holder.from, "resist", None, Some(first));
            self.events[0].jokers = Some([53, 107].map(|id| {
                self.hands
                    .iter()
                    .position(|hand| hand.contains(&id))
                    .expect("complete deck")
            }));
        } else {
            self.phase = "tribute".into();
            self.turn = exchanges[0].from;
            self.exchange = exchanges;
        }
        Ok(())
    }

    /// Only the seat whose turn it is may see these options.
    pub fn exchange_options(&self) -> Vec<u8> {
        self.exchange_choices(self.turn)
    }

    pub fn exchange_choices(&self, seat: usize) -> Vec<u8> {
        // The first return in a double tribute can already be committed
        // when that player turns delegation on.
        if let Some(id) = self
            .exchange
            .iter()
            .find(|gift| gift.from == seat)
            .and_then(|gift| gift.selected)
        {
            return vec![id];
        }
        let hand = &self.hands[seat];
        let value = |&id: &u8| strength(id, self.level);
        match self.phase.as_str() {
            "tribute" => {
                let eligible = hand.iter().copied().filter(|&id| !wild(id, self.level));
                let highest = eligible.clone().map(|id| value(&id)).max();
                eligible.filter(|id| Some(value(id)) == highest).collect()
            }
            "return" => {
                // A promoted rank outranks an ace even if its face is low.
                let limit = hand.iter().map(value).min().unwrap_or(0).max(10);
                hand.iter()
                    .copied()
                    .filter(|id| value(id) <= limit)
                    .collect()
            }
            _ => Vec::new(),
        }
    }

    fn exchange_card(&mut self, card: u8) {
        let pending = self
            .exchange
            .iter_mut()
            .find(|gift| gift.from == self.turn)
            .expect("active exchange seat");
        pending.selected = Some(card);
        if let Some(next) = self.exchange.iter().find(|gift| gift.selected.is_none()) {
            self.turn = next.from;
            return;
        }

        // Both choices are private until the pair is complete. In particular,
        // a second player cannot peek at the first player's chosen suit.
        let paying = self.phase == "tribute";
        let mut gifts = std::mem::take(&mut self.exchange);
        if paying {
            // Preserve command order for deterministic replay. Change only
            // the recipients when the second payer has the higher card.
            self.leader = gifts[0].from;
            if let [a, b] = gifts.as_mut_slice() {
                let value = |gift: &Transfer| {
                    strength(gift.selected.expect("complete tribute"), self.level)
                };
                if value(a) < value(b) {
                    std::mem::swap(&mut a.to, &mut b.to);
                    self.leader = b.from;
                }
            }
        }
        for gift in gifts {
            let from = gift.from;
            let id = gift.selected.expect("complete exchange");
            let play = resolve(&[id], self.level)
                .into_iter()
                .next()
                .expect("single");
            self.hands[from].retain(|&held| held != id);
            self.hands[gift.to].push(id);
            self.record(
                from,
                if paying { "tribute" } else { "return" },
                Some(play),
                Some(gift.to),
            );
            if paying {
                self.exchange.push(Transfer::new(gift.to, from));
            }
        }
        if paying {
            self.phase = "return".into();
            self.exchange.sort_by_key(|gift| gift.to != self.leader);
            self.turn = self.exchange[0].from;
        } else {
            self.phase = "play".into();
            self.turn = self.leader;
        }
    }

    /// Validate the entire command before changing any state. A caller can
    /// omit the declaration only when the current trick admits one meaning.
    pub fn apply(
        &mut self,
        seat: usize,
        action: &str,
        cards: &[u8],
        kind: &str,
        high: u8,
    ) -> Result<(), String> {
        if seat >= 4 || seat != self.turn {
            return Err("还没轮到你".into());
        }
        if self.phase == "tribute" || self.phase == "return" {
            if action != self.phase
                || cards.len() != 1
                || !self.exchange_options().contains(&cards[0])
            {
                return Err(if self.phase == "tribute" {
                    "请进贡手里最大的一张牌，红心级牌除外"
                } else {
                    "请还一张不超过 10 的非级牌。没有就还手里最小的牌"
                }
                .into());
            }
            self.exchange_card(cards[0]);
            return Ok(());
        }
        if self.phase != "play" {
            return Err("本副已结束".into());
        }
        match action {
            "pass" => {
                if self.top.is_none() {
                    return Err("这轮由你先出，不能过牌".into());
                }
                if !cards.is_empty() || !kind.is_empty() || high != 0 {
                    return Err("过牌时不能同时出牌".into());
                }
                self.record(seat, "pass", None, None);
            }
            "play" => {
                let chosen = self.declared_play(seat, cards, kind, high)?;
                self.hands[seat].retain(|c| !cards.contains(c));
                self.record(seat, "play", Some(chosen.clone()), None);
                self.top = Some(chosen);
                self.leader = seat;
                if self.hands[seat].is_empty() {
                    self.finish.push(seat);
                    if self.settle() {
                        return Ok(());
                    }
                }
            }
            _ => return Err("当前只能出牌或过牌".into()),
        }
        self.advance(seat);
        Ok(())
    }

    fn declared_play(
        &self,
        seat: usize,
        cards: &[u8],
        kind: &str,
        high: u8,
    ) -> Result<Play, String> {
        // The largest possible combination is eight natural cards and two wilds.
        if cards.is_empty()
            || cards.len() > 10
            || cards
                .iter()
                .enumerate()
                .any(|(i, id)| !self.hands[seat].contains(id) || cards[..i].contains(id))
        {
            return Err("所选的牌无效，请重新选牌".into());
        }
        let plays = resolve(cards, self.level)
            .into_iter()
            .filter(|p| (kind.is_empty() || p.kind == kind) && (high == 0 || p.high == high));
        let mut chosen: Option<Play> = None;
        let mut recognized = false;
        for p in plays {
            recognized = true;
            if self.top.as_ref().is_some_and(|top| !beats(&p, top)) {
                continue;
            }
            if let Some(old) = &chosen {
                if old.kind != p.kind || old.high != p.high {
                    return Err("请选择要出的牌型和点数".into());
                }
            } else {
                chosen = Some(p);
            }
        }
        chosen.ok_or_else(|| {
            if recognized {
                "选的牌压不住桌上这手牌".into()
            } else {
                "这些牌凑不成所选的牌型".into()
            }
        })
    }

    // A prior pass does not bind the player after somebody else raises.
    // Stop at the leader even if they just went out, to detect a wind.
    fn advance(&mut self, seat: usize) {
        for offset in 1..=4 {
            let next = (seat + offset) % 4;
            if next == self.leader {
                self.top = None;
                if self.hands[next].is_empty() {
                    let partner = (next + 2) % 4;
                    self.record(next, "wind", None, Some(partner));
                    self.leader = partner;
                }
                self.turn = self.leader;
                return;
            }
            if !self.hands[next].is_empty() {
                self.turn = next;
                return;
            }
        }
    }

    fn settle(&mut self) -> bool {
        let first = self.finish[0];
        let team = first % 2;
        let gain = match self.finish.len() {
            2 if self.finish[1] % 2 == team => 3,
            3 => {
                let last = (0..4).find(|s| !self.finish.contains(s)).unwrap();
                self.finish.push(last);
                if last % 2 == team {
                    1
                } else {
                    2
                }
            }
            _ => return false,
        };
        self.winner = Some(team);
        let attempts = self.active_attempts();
        let passed = attempts[team] > 0 && gain >= 2;
        self.levels[team] = (self.levels[team] + gain).min(14);
        for (i, count) in attempts.into_iter().enumerate() {
            if count == 3 && !(i == team && passed) {
                self.levels[i] = 2;
            }
        }
        self.phase = if passed { "match_end" } else { "round_end" }.into();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn deck() -> Vec<u8> {
        (0..108).collect()
    }

    fn settled(order: &[usize], level: u8) -> Game {
        let mut game = Game::new(deck(), level, 0);
        game.finish.extend(order);
        assert!(game.settle());
        game
    }

    fn play(game: &mut Game, id: u8) {
        game.apply(game.turn, "play", &[id], "", 0).unwrap();
    }

    fn pass(game: &mut Game) {
        game.apply(game.turn, "pass", &[], "", 0).unwrap();
    }

    fn give(game: &mut Game) -> u8 {
        let id = game.exchange_options()[0];
        let action = game.phase.clone();
        game.apply(game.turn, &action, &[id], "", 0).unwrap();
        id
    }

    fn assert_conserved(game: &Game) {
        let mut ids: Vec<_> = game.hands.iter().flatten().copied().collect();
        for event in &game.events {
            if event.action == "play" {
                ids.extend(&event.play.as_ref().unwrap().cards);
            }
        }
        ids.sort_unstable();
        assert_eq!(ids, deck());
    }

    fn replay(mut start: Game, played: &Game) {
        for e in &played.events {
            // The server derives these two events from the deal and actions.
            if matches!(e.action.as_str(), "wind" | "resist") {
                continue;
            }
            if let Some(p) = &e.play {
                start
                    .apply(e.seat, &e.action, &p.cards, &p.kind, p.high)
                    .unwrap();
            } else {
                start.apply(e.seat, &e.action, &[], "", 0).unwrap();
            }
        }
        assert_eq!(&start, played);
    }

    #[test]
    fn ten_card_report_tracks_each_valid_play_and_survives_passes() {
        let mut game = Game::new(deck(), 2, 0);
        game.hands[0].truncate(12);
        game.hands[1].truncate(8);
        let start = game.clone();
        for (id, report) in [(0, None), (4, Some(10)), (8, Some(9))] {
            let before = game.clone();
            assert!(game.apply(0, "play", &[id, id], "", 0).is_err());
            assert_eq!(game, before);
            play(&mut game, id);
            assert_eq!(game.events.last().unwrap().report, report);
            for _ in 0..3 {
                pass(&mut game);
                assert_eq!(game.events.last().unwrap().report, None);
            }
            assert_eq!(game.reports[0], report);
            assert_eq!(game.reports[1..], [None; 3]);
        }
        assert_eq!(game.hands[0].len(), 9);
        replay(start, &game);
    }

    #[test]
    fn triple_updates_a_ten_card_report_to_seven() {
        let mut game = Game::new(deck(), 2, 0);
        game.hands[0] = vec![12, 4, 5, 6, 8, 9, 10, 11, 62, 63, 64];
        play(&mut game, 12);
        assert_eq!(game.reports[0], Some(10));
        for _ in 0..3 {
            pass(&mut game);
        }
        game.apply(0, "play", &[4, 5, 6], "triple", 3).unwrap();
        assert_eq!(game.events[0].report, Some(10));
        assert_eq!(game.events.last().unwrap().report, Some(7));
        assert_eq!(game.reports[0], Some(7));
    }

    #[test]
    fn report_uses_the_actual_number_after_a_combination_and_resets_on_redeal() {
        let mut game = Game::new(deck(), 2, 0);
        game.hands = [
            vec![4, 5, 6, 8, 9, 10, 11, 62, 63, 64, 65],
            vec![12],
            vec![16],
            vec![20],
        ];
        game.apply(0, "play", &[4, 5, 6], "triple", 3).unwrap();
        assert_eq!(game.events[0].report, Some(8));
        for _ in 0..3 {
            pass(&mut game);
        }
        let last = game.hands[0].clone();
        game.apply(0, "play", &last, "bomb", 4).unwrap();
        assert_eq!(game.finish, [0]);
        assert_eq!(game.events.last().unwrap().report, None);
        for _ in 0..3 {
            pass(&mut game);
        }
        play(&mut game, 16);
        assert_eq!(game.finish, [0, 2]);
        assert_eq!(game.reports, [None; 4]);
        assert_eq!(game.events.iter().filter(|e| e.report.is_some()).count(), 1);
        game.next_round(deck()).unwrap();
        assert_eq!(game.reports, [None; 4]);
        assert!(game.events.iter().all(|e| e.report.is_none()));
    }

    #[test]
    fn illegal_actions_and_invalid_redeals_are_atomic() {
        let mut game = Game::new(deck(), 2, 0);
        for (actor, action, cards) in [
            (0, "pass", vec![]),
            (1, "play", vec![1]),
            (0, "play", vec![0, 0]),
            (0, "play", vec![1]),
            (0, "play", vec![108]),
            (0, "play", vec![]),
            (0, "play", vec![4, 8]),
            (4, "play", vec![4]),
            (0, "tribute", vec![4]),
        ] {
            let original = game.clone();
            assert!(game.apply(actor, action, &cards, "", 0).is_err());
            assert_eq!(game, original);
        }
        play(&mut game, 8);
        let original = game.clone();
        assert!(game.apply(1, "play", &[5], "", 0).is_err());
        assert!(game.apply(1, "play", &[13], "single", 14).is_err());
        assert!(game.apply(1, "pass", &[5], "", 0).is_err());
        assert!(game.next_round(deck()).is_err());
        assert_eq!(game, original);
        let mut ended = settled(&[0, 1, 2], 3);
        let before = ended.clone();
        let mut invalid = deck();
        invalid[0] = invalid[1];
        assert!(ended.next_round(invalid).is_err());
        assert_eq!(ended, before);
    }

    #[test]
    fn wild_declaration_survives_replay() {
        let mut game = Game::new(deck(), 7, 0);
        let cards = [12, 17, 20, 27, 22]; // 5, 6, 7, 8 and heart 7
        game.hands[0] = cards.to_vec();
        let original = game.clone();
        assert!(game.apply(0, "play", &cards, "straight", 0).is_err());
        assert_eq!(game, original);
        game.apply(0, "play", &cards, "straight", 8).unwrap();
        let declared = game.events[0].play.as_ref().unwrap();
        assert_eq!(declared.high, 8);
        assert_eq!(declared.cards.len(), 5);
        assert_eq!(declared.wild_as.len(), 1);
        assert!(declared.wild_as[0].contains('4'));
        assert_eq!(game.finish, [0]);
    }

    #[test]
    fn pass_is_not_permanent_and_only_unbeaten_exit_gives_wind() {
        let mut game = Game::new(deck(), 2, 0);
        game.hands = [vec![4], vec![16, 20], vec![8, 24], vec![12, 28]];
        play(&mut game, 4);
        pass(&mut game);
        play(&mut game, 8);
        pass(&mut game);
        assert_eq!(game.turn, 1);
        play(&mut game, 16);
        pass(&mut game);
        pass(&mut game);
        assert!(game.top.is_none());
        assert_eq!(game.turn, 1);
        assert!(!game.events.iter().any(|e| e.action == "wind"));

        let mut game = Game::new(deck(), 2, 3);
        game.hands = [vec![4], vec![8], vec![12], vec![16]];
        play(&mut game, 16);
        for _ in 0..3 {
            pass(&mut game);
        }
        assert_eq!(game.turn, 1);
        assert!(game.top.is_none());
        let last = game.events.last().unwrap();
        assert_eq!((&*last.action, last.seat, last.to), ("wind", 3, Some(1)));
        play(&mut game, 8);
        assert_eq!(game.finish, [3, 1]);
        assert_eq!(game.levels, [2, 5]);
        assert_eq!(game.phase, "round_end");
    }

    #[test]
    fn third_exit_partnership_matters_and_ace_needs_a_real_win() {
        let mut game = Game::new(deck(), 2, 1);
        game.hands = [vec![4], vec![8], vec![12], vec![16]];
        play(&mut game, 8);
        play(&mut game, 12);
        play(&mut game, 16);
        assert_eq!(game.finish, [1, 2, 3, 0]);
        assert_eq!(game.winner, Some(1));
        assert_eq!(game.levels, [2, 4]);
        assert_eq!(settled(&[0, 1, 3], 2).levels, [3, 2]);
        let mut newly_ace = settled(&[0, 2], 13);
        assert_eq!(newly_ace.levels, [14, 13]);
        assert_eq!(newly_ace.phase, "round_end");
        newly_ace.next_round(deck()).unwrap();
        assert_eq!(newly_ace.level, 14);
        let failed = settled(&[0, 1, 3], 14);
        assert_eq!(failed.phase, "round_end");
        assert_eq!(failed.levels, [14, 14]);
        let mut winner = settled(&[1, 2, 3], 14);
        assert_eq!(winner.phase, "match_end");
        assert!(winner.next_round(deck()).is_err());
        assert_eq!(settled(&[2, 0], 14).phase, "match_end");
        let mut behind = Game::new(deck(), 14, 0);
        behind.levels[1] = 13;
        behind.finish.extend([1, 3]);
        assert!(behind.settle());
        assert_eq!(behind.phase, "round_end");
    }

    #[test]
    fn promotion_is_not_an_attempt_and_only_the_level_owner_plays_for_the_match() {
        let mut g = settled(&[0, 2], 13);
        assert_eq!((g.level_team, g.mountain), (None, [0, 0]));
        g.next_round(deck()).unwrap();
        assert_eq!((g.level_team, g.active_attempts()), (Some(0), [1, 0]));
        g.finish = vec![1, 3];
        assert!(g.settle());
        assert_eq!((g.levels, g.mountain), ([14, 14], [1, 0]));
        g.next_round(deck()).unwrap();
        assert_eq!(g.active_attempts(), [0, 1]);
        assert_eq!(g.mountain, [1, 1]);
        g.finish = vec![2, 0]; // the other team can gain control but cannot win yet
        assert!(g.settle());
        assert_eq!(g.phase, "round_end");
        g.next_round(deck()).unwrap();
        assert_eq!((g.mountain, g.active_attempts()), ([2, 1], [2, 0]));
        g.finish = vec![0, 1, 2];
        assert!(g.settle());
        assert_eq!(g.phase, "match_end");
    }

    #[test]
    fn third_attempt_resets_only_the_playing_team_even_if_it_finished_first() {
        let mut g = settled(&[0, 1, 3], 14);
        assert_eq!(g.mountain, [1, 1]);
        g.next_round(deck()).unwrap();
        g.finish = vec![0, 3, 1];
        assert!(g.settle());
        g.next_round(deck()).unwrap();
        assert_eq!(g.mountain, [3, 1]);
        for (order, phase, levels) in [
            (vec![0, 1, 3], "round_end", [2, 14]),
            (vec![1, 3], "round_end", [2, 14]),
            (vec![0, 2], "match_end", [14, 14]),
            (vec![2, 1, 0], "match_end", [14, 14]),
        ] {
            let mut last = g.clone();
            last.finish = order;
            assert!(last.settle());
            assert_eq!(
                (last.phase.as_str(), last.levels, last.mountain),
                (phase, levels, [3, 1])
            );
            if phase == "round_end" {
                let won_deal = last.winner == Some(0);
                last.next_round(deck()).unwrap();
                assert_eq!(
                    (last.level, last.mountain),
                    if won_deal { (2, [0, 1]) } else { (14, [0, 2]) }
                );
            }
        }
    }

    #[test]
    fn single_tribute_and_return_use_public_face_strength() {
        let mut game = settled(&[0, 1, 2], 2);
        game.next_round(deck()).unwrap();
        assert_eq!((&*game.phase, game.turn, game.level), ("tribute", 3, 4));
        assert_eq!(game.exchange_options(), [107]);
        let before = game.clone();
        assert!(game.apply(3, "tribute", &[3], "", 0).is_err());
        assert_eq!(game, before);
        let big = give(&mut game);
        assert!(game.hands[0].contains(&big));
        assert_eq!(game.hands[0].len(), 28);
        assert_eq!(game.hands[3].len(), 26);
        assert_eq!((&*game.phase, game.turn), ("return", 0));
        assert!(!game.exchange_options().contains(&8)); // promoted four
        assert!(game.exchange_options().contains(&32)); // ten
        let before = game.clone();
        assert!(game.apply(0, "return", &[big], "", 0).is_err());
        assert_eq!(game, before);
        let returned = give(&mut game);
        assert_eq!((&*game.phase, game.turn), ("play", 3));
        assert!(game.hands[3].contains(&returned));
        assert!(game.hands.iter().all(|h| h.len() == 27));
        assert_eq!(game.events.len(), 2);
        assert_conserved(&game);
    }

    #[test]
    fn exclude_wild_from_tribute_and_offer_all_equal_choices() {
        let mut game = settled(&[0, 1, 2], 2);
        game.next_round(deck()).unwrap();
        game.hands[3] = vec![10, 64, 48, 49, 47]; // two heart 4s and two aces
        assert_eq!(game.exchange_options(), [48, 49]);
        game.apply(3, "tribute", &[49], "", 0).unwrap();
        assert_eq!(game.reports, [None; 4]);
        game.hands[0] = vec![48, 47, 43, 40, 10];
        assert_eq!(game.exchange_options(), [43, 40]);
    }

    #[test]
    fn double_tribute_commits_together_and_returns_to_actual_sender() {
        let mut game = settled(&[0, 2], 2);
        let mut next = deck();
        next.swap(53, 0); // only the second payer holds a big joker
        game.next_round(next).unwrap();
        let initial = game.clone();
        assert_eq!(game.turn, 1);
        let original = game.hands.clone();
        let small = give(&mut game);
        assert_eq!(game.hands, original);
        assert_eq!(game.turn, 3);
        assert!(game.events.is_empty());
        let big = give(&mut game);
        assert_eq!(big, 107);
        assert_eq!(game.turn, 0);
        assert!(game.hands[0].contains(&big));
        assert!(game.hands[2].contains(&small));
        let first = give(&mut game);
        assert_eq!(game.events.len(), 2);
        assert_eq!(game.turn, 2);
        let second = give(&mut game);
        assert!(game.hands[3].contains(&first));
        assert!(game.hands[1].contains(&second));
        assert_eq!(game.turn, 3);
        assert_eq!(game.events.len(), 4);
        assert_conserved(&game);
        replay(initial, &game);
    }

    #[test]
    fn double_tribute_tie_and_both_forms_of_resistance() {
        let mut tied = settled(&[1, 3], 2);
        tied.next_round(deck()).unwrap();
        assert_eq!(give(&mut tied), 106);
        assert_eq!(give(&mut tied), 52);
        assert!(tied.hands[1].contains(&106));
        assert!(tied.hands[3].contains(&52));
        give(&mut tied);
        give(&mut tied);
        assert_eq!(tied.turn, 2);
        assert_conserved(&tied);

        let mut split = settled(&[0, 2], 2);
        split.next_round(deck()).unwrap(); // red jokers at seats 1 and 3
        assert_eq!((&*split.phase, split.turn), ("play", 0));
        assert_eq!(split.events[0].action, "resist");
        assert_eq!(split.events[0].jokers, Some([1, 3]));
        let mut same = settled(&[0, 1, 2], 2);
        let mut next = deck();
        next.swap(53, 3);
        same.next_round(next).unwrap();
        assert_eq!((&*same.phase, same.turn), ("play", 0));
        assert_eq!(same.events[0].action, "resist");
        assert_eq!(same.events[0].jokers, Some([3, 3]));
        assert_conserved(&same);
    }

    #[test]
    fn entire_match_conserves_every_card() {
        let mut game = Game::new(deck(), 2, 0);
        for turn in 0..1500 {
            match game.phase.as_str() {
                "match_end" => {
                    assert_eq!(game.round, 5);
                    assert_eq!(game.winner, Some(0));
                    assert!(turn > 100);
                    return;
                }
                "round_end" => game.next_round(deck()).unwrap(),
                "play" if game.top.is_some() => pass(&mut game),
                "play" => {
                    let id = game.hands[game.turn][0];
                    play(&mut game, id);
                }
                _ => panic!("both big jokers are always on the paying side"),
            }
            assert_conserved(&game);
        }
        panic!("match never ended");
    }

    #[test]
    fn randomized_deals_replay_from_seat_actions_at_every_rank() {
        use crate::cards::moves;
        use rand::{rngs::StdRng, seq::SliceRandom, Rng, SeedableRng};
        let mut rng = StdRng::seed_from_u64(173);
        let mut shuffled = deck();
        for level in 2..=14 {
            shuffled.shuffle(&mut rng);
            let mut game = Game::new(shuffled.clone(), level, rng.random_range(0..4));
            for round in 1..=2 {
                if round > 1 {
                    if game.phase == "match_end" {
                        break;
                    }
                    shuffled.shuffle(&mut rng);
                    game.next_round(shuffled.clone()).unwrap();
                }
                let initial = game.clone();
                while !game.phase.ends_with("_end") {
                    // Each card play can be followed by at most three passes.
                    assert!(game.events.len() <= 108 * 4 + 8);
                    let hand = &game.hands[game.turn];
                    assert!(!hand.is_empty());
                    if game.phase != "play" {
                        give(&mut game);
                        continue;
                    }
                    let mut legal = moves(&hand[..hand.len().min(7)], game.level);
                    if let Some(top) = &game.top {
                        legal.retain(|p| beats(p, top));
                    }
                    if legal.is_empty() || game.top.is_some() && rng.random_bool(0.25) {
                        pass(&mut game);
                    } else {
                        let p = &legal[rng.random_range(0..legal.len())];
                        game.apply(game.turn, "play", &p.cards, &p.kind, p.high)
                            .unwrap();
                    }
                }
                assert_conserved(&game);
                replay(initial, &game);
            }
        }
    }
}
