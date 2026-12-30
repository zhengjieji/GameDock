//! Private one-deal animation choices and the shared pre-deal timeline.
//! The rules engine receives exactly the same deck as an ordinary deal.
use super::*;

const WASH: Duration = Duration::from_millis(1550);
const CUT: Duration = Duration::from_millis(1450);

#[derive(Default, Clone, Serialize, Deserialize)]
pub(super) struct Requests {
    wash: bool,
    cut: bool,
    revision: u64,
}

impl Requests {
    pub(super) fn clear(&mut self) {
        if self.wash || self.cut {
            self.wash = false;
            self.cut = false;
            self.revision += 1;
        }
    }
}

impl Player {
    fn can_wash(&self) -> bool {
        // Only the identity supplied by GameDock grants this permission.
        self.id.as_deref() == Some("owner")
    }
}

#[derive(Serialize, Deserialize)]
pub(super) struct Intro {
    wash: Vec<usize>,
    cut: Vec<usize>,
    names: [Option<String>; 4],
    duration: Duration,
    #[serde(with = "store::deadline")]
    pub(super) ends: Instant,
}

impl Intro {
    pub(super) fn view(&self, now: Instant) -> Value {
        json!({
            "wash":self.wash, "cut":self.cut, "names":self.names,
            "duration_ms":self.duration.as_millis(),
            "remaining_ms":self.ends.saturating_duration_since(now).as_millis()
        })
    }
}

impl Room {
    pub(super) fn rituals(&self, me: usize) -> Value {
        let player = self.players[me].as_ref();
        let choices = player.map(|p| &p.rituals);
        json!({
            "can_wash":player.is_some_and(Player::can_wash),
            "wash":choices.is_some_and(|v| v.wash),
            "cut":choices.is_some_and(|v| v.cut),
            "revision":choices.map_or(0, |v| v.revision),
        })
    }

    pub(super) fn set_ritual(&mut self, me: usize, req: &Command) -> Reply {
        let round = self.game.as_ref().map_or(0, |g| g.round);
        if req.round != Some(round) {
            return Err(conflict());
        }
        if self.game.as_ref().is_some_and(|g| g.phase == "match_end") {
            return Err(err("本场已结束"));
        }
        let player = self.players[me].as_mut().ok_or_else(conflict)?;
        let enabled = req.enabled.ok_or_else(|| err("请选择开启或取消"))?;
        let selected = match req.action.as_str() {
            "wash" if !player.can_wash() => {
                return Err((
                    StatusCode::FORBIDDEN,
                    Json(json!({"error":"该账号暂未开放沐手功能"})),
                ));
            }
            "wash" => &mut player.rituals.wash,
            "cut" => &mut player.rituals.cut,
            _ => return Err(err("请选择切牌或沐手")),
        };
        // Changing a private choice must not invalidate a simultaneous play,
        // countdown or host command. Use a per-player revision, not room.seq.
        if *selected != enabled {
            *selected = enabled;
            player.rituals.revision += 1;
            if !self.persist() {
                return Err(store::unavailable());
            }
        }
        Ok(Json(json!({"round":round,"rituals":self.rituals(me)})))
    }

    pub(super) fn open_deal(&mut self) {
        let mut wash = Vec::new();
        let mut cut = Vec::new();
        for (seat, player) in self.players.iter_mut().enumerate() {
            let Some(p) = player else { continue };
            if p.rituals.wash && p.can_wash() {
                wash.push(seat);
            }
            if p.rituals.cut {
                cut.push(seat);
            }
            p.rituals.clear();
        }
        if wash.is_empty() && cut.is_empty() {
            self.reveal_deal();
            return;
        }
        // All cuts run in parallel. Requests arriving during this window
        // are for the following deal and never change the active timeline.
        let duration = match (wash.is_empty(), cut.is_empty()) {
            (false, false) => WASH + CUT,
            (false, _) => WASH,
            _ => CUT,
        };
        self.intro = Some(Intro {
            wash,
            cut,
            // A departing player can be replaced by a bot mid-animation.
            names: self
                .players
                .each_ref()
                .map(|p| p.as_ref().map(|p| p.name.clone())),
            duration,
            ends: Instant::now() + duration,
        });
    }

    pub(super) fn reveal_deal(&mut self) {
        self.regroup_delegated();
        self.begin_turn();
        self.sync_clock(Instant::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lobby() -> Room {
        let mut r = Room::new(
            "ABCDEF".into(),
            &Command {
                level: 5,
                ..Default::default()
            },
            10,
        );
        r.players = ["member", "owner", "guest", "other"]
            .map(|id| Some(Player::new(id.to_string(), Some(id.into()))));
        r
    }

    fn choose(round: u32, action: &str, enabled: bool) -> Command {
        Command {
            round: Some(round),
            action: action.to_string(),
            enabled: Some(enabled),
            ..Default::default()
        }
    }

    fn set(r: &mut Room, seat: usize, round: u32, action: &str, enabled: bool) {
        let response = r.set_ritual(seat, &choose(round, action, enabled)).unwrap();
        assert_eq!(response["round"], round);
        assert_eq!(response["rituals"][action], enabled);
    }

    #[test]
    fn washing_follows_the_verified_account_and_choices_leave_with_the_seat() {
        let mut r = lobby();
        let wash = choose(0, "wash", true);
        r.players[0].as_mut().unwrap().name = "owner".into();
        for i in [0, 2, 3] {
            assert_eq!(r.view(i)["rituals"]["can_wash"], false);
            assert_eq!(r.set_ritual(i, &wash).unwrap_err().0, StatusCode::FORBIDDEN);
        }
        assert_eq!(r.owner, 0);
        assert_eq!(r.set_ritual(1, &wash).unwrap()["rituals"]["wash"], true);
        assert_eq!(r.view(0)["rituals"]["wash"], false);
        r.owner = 3;
        assert_eq!(r.view(1)["rituals"]["wash"], true);
        r.remove(1);
        r.players[1] = Some(Player::new("owner".into(), None));
        assert_eq!(r.set_ritual(1, &wash).unwrap_err().0, StatusCode::FORBIDDEN);
        let cut = choose(0, "cut", true);
        let first = r.set_ritual(1, &cut).unwrap();
        assert_eq!(first.0, r.set_ritual(1, &cut).unwrap().0);
        set(&mut r, 1, 0, "cut", false);
        r.start();
        assert!(r.intro.is_none());
        assert_eq!(r.view(1)["hand"].as_array().unwrap().len(), 27);
    }

    #[test]
    fn four_cuts_share_one_window_and_a_new_request_cannot_extend_it() {
        let mut r = lobby();
        let before = r.seq;
        set(&mut r, 1, 0, "wash", true);
        for i in 0..4 {
            set(&mut r, i, 0, "cut", true);
        }
        assert_eq!(r.seq, before);
        r.start();
        r.update();
        let end = r.deadline().unwrap();
        let turn = r.game.as_ref().unwrap().turn;
        let hands = r.game.as_ref().unwrap().hands.clone();
        for i in 0..4 {
            let v = r.view(i);
            assert_eq!(v["phase"], "ritual");
            assert_eq!(v["round"], 1);
            assert_eq!(v["level"], 5);
            assert_eq!(v["intro"]["duration_ms"], 3000);
            assert_eq!(v["intro"]["wash"], json!([1]));
            assert_eq!(v["intro"]["cut"], json!([0, 1, 2, 3]));
            assert_eq!(v["rituals"]["cut"], false);
            assert_eq!(v["rituals"]["wash"], false);
            assert_eq!(v["hand"], json!([]));
            assert!(v["turn"].is_null() && v["turn_ms"].is_null());
        }
        let stale = r.set_ritual(1, &choose(0, "wash", true));
        assert_eq!(stale.unwrap_err().0, StatusCode::CONFLICT);
        set(&mut r, 3, 1, "cut", true);
        let legal = Command {
            action: "play".into(),
            cards: vec![hands[turn][0]],
            ..Default::default()
        };
        assert!(r.act(turn, &legal, false).is_err());
        r.advance_due(end - Duration::from_micros(1)).unwrap();
        assert!(r.clock.is_none());
        assert_eq!(r.deadline(), Some(end));
        let seq = r.seq;
        r.advance_due(end).unwrap();
        assert_eq!(r.seq, seq + 1);
        assert_eq!(r.game.as_ref().unwrap().hands, hands);
        assert_eq!(r.view(turn)["turn_ms"], 10000);
        assert_eq!(r.view(3)["rituals"]["cut"], true);
        r.act(turn, &legal, false).unwrap();
    }

    #[test]
    fn automatic_and_early_deals_consume_choices_before_the_exchange() {
        for early in [false, true] {
            let mut r = crate::tests::settled(true);
            let end = r.deadline().unwrap();
            let seq = r.seq;
            r.autoplay[0] = true;
            set(&mut r, 0, 1, "cut", true);
            assert_eq!(r.deadline(), Some(end));
            assert_eq!(r.seq, seq);
            if early {
                r.prepare(
                    0,
                    &Command {
                        seq,
                        round: Some(1),
                        ..Default::default()
                    },
                )
                .unwrap();
            } else {
                r.advance_due(end).unwrap();
            }
            let v = r.view(0);
            assert_eq!(v["round"], 2);
            assert_eq!(v["intro"]["duration_ms"], 1450);
            assert_eq!(v["events"], json!([]));
            assert_eq!(v["options"], json!([]));
            assert!(v.get("autoplay_groups").is_none());
            assert!(r.next_deal.is_none() && r.clock.is_none());
            r.advance_due(r.deadline().unwrap()).unwrap();
            let v = r.view(0);
            assert!(v.get("intro").is_none());
            assert!(v["autoplay_groups"].is_array());
            assert!(matches!(v["phase"].as_str(), Some("tribute" | "play")));
            assert_eq!(v["rituals"]["cut"], false);
            assert_eq!(v["autoplay"][0], true);
        }
    }

    #[test]
    fn resistance_and_tribute_options_both_stay_hidden_until_reveal() {
        for resist in [false, true] {
            let mut r = crate::tests::settled(false);
            r.pace = 150;
            r.autoplay = [true; 4];
            set(&mut r, 2, 1, "cut", true);
            let g = r.game.as_mut().unwrap();
            assert_eq!(&g.finish[..2], &[2, 0]);
            let mut deck: Vec<_> = (0..108).collect();
            if !resist {
                deck.swap(53, 0);
            }
            g.next_round(deck).unwrap();
            let seat = g.turn;
            r.next_deal = None;
            r.open_deal();
            let before = r.view(seat);
            assert_eq!(before["events"], json!([]));
            assert_eq!(before["options"], json!([]));
            assert!(before.get("autoplay_groups").is_none());
            assert!(before.get("leader").is_none());
            r.advance_due(r.deadline().unwrap()).unwrap();
            let after = r.view(seat);
            if resist {
                assert_eq!(after["events"][0]["action"], "resist");
                assert_eq!(after["events"][0]["jokers"], json!([1, 3]));
                assert_eq!(after["turn_ms"], 1200);
            } else {
                assert_eq!(after["phase"], "tribute");
                assert!(!after["options"].as_array().unwrap().is_empty());
                assert_eq!(after["turn_ms"], 150);
            }
        }
    }

    #[tokio::test]
    async fn room_timer_reveals_once_even_if_the_opening_seat_leaves() {
        let mut r = lobby();
        set(&mut r, 1, 0, "wash", true);
        r.start();
        let opening = r.game.as_ref().unwrap().turn;
        let name = r.players[opening].as_ref().unwrap().name.clone();
        r.remove(opening);
        assert_eq!(r.view((opening + 1) % 4)["intro"]["names"][opening], name);
        assert!(r.clock.is_none());
        let intro = r.intro.as_mut().unwrap();
        assert_eq!(intro.duration, WASH);
        intro.ends = Instant::now();
        let mut observed = r.changed.subscribe();
        let seq = r.seq;
        let room = Arc::new(Mutex::new(r));
        run_clock(&room, observed.clone());
        tokio::time::timeout(Duration::from_secs(3), observed.changed())
            .await
            .unwrap()
            .unwrap();
        let r = room.lock().await;
        assert_eq!(r.seq, seq + 1);
        assert!(r.intro.is_none());
        assert_eq!(r.clock.as_ref().unwrap().limit, Some(r.automatic_delay()));
        assert!(r.game.as_ref().unwrap().events.is_empty());
    }
}
