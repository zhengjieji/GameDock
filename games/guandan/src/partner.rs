//! The finished seat sees a private, read-only projection of its partner.
//! Layouts are never inputs to action validation, AI, history or scoring.
use super::*;
use guandanlab::cards::{rank, wild};

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Layout {
    piles: Vec<Vec<u8>>,
    groups: Option<Vec<Play>>,
}

impl Layout {
    fn new(req: Command, hand: &[u8], level: u8) -> Result<Self, (StatusCode, Json<Value>)> {
        let piles = req.layout;
        let labels = req.declarations;
        if piles.is_empty()
            || piles.len() > 27
            || piles.iter().any(|pile| !(1..=10).contains(&pile.len()))
            || !distinct_cards(piles.iter().flatten())
            || (!labels.is_empty() && labels.len() != piles.len())
        {
            return Err(err("手牌分组无效"));
        }
        if !matches_hand(&piles, hand) {
            return Err(conflict());
        }
        let groups = if labels.iter().any(Option::is_some) {
            let mut result = Vec::with_capacity(piles.len());
            for (cards, label) in piles.iter().zip(labels) {
                let Some((kind, high)) = label else {
                    let same = cards.iter().all(|&c| rank(c) == rank(cards[0]));
                    result.push(Play {
                        cards: cards.clone(),
                        kind: if same { "rank" } else { "manual" }.into(),
                        high: 0,
                        wild_as: vec![],
                    });
                    continue;
                };
                let mut group = resolve(cards, level)
                    .into_iter()
                    .find(|p| p.kind == kind && p.high == high)
                    .ok_or_else(|| err("牌型与手牌分组不符"))?;
                // resolve orders the cards by declaration. Keep each wildcard
                // attached to its physical card when restoring the rack order.
                let assignments = group
                    .cards
                    .iter()
                    .filter(|&&id| wild(id, level))
                    .zip(&group.wild_as);
                group.wild_as = cards
                    .iter()
                    .filter_map(|id| {
                        assignments
                            .clone()
                            .find(|(held, _)| *held == id)
                            .map(|(_, v)| v.clone())
                    })
                    .collect();
                group.cards.clone_from(cards);
                result.push(group);
            }
            Some(result)
        } else {
            None
        };
        Ok(Self { piles, groups })
    }
}

// IDs have already been checked for uniqueness and range.
fn matches_hand(piles: &[Vec<u8>], hand: &[u8]) -> bool {
    piles.iter().map(Vec::len).sum::<usize>() == hand.len()
        && piles.iter().flatten().all(|id| hand.contains(id))
}

impl Room {
    fn can_watch(&self, g: &Game, viewer: usize) -> bool {
        g.phase == "play"
            && self.intro.is_none()
            && self.players[viewer].is_some()
            && g.finish.contains(&viewer)
            && g.hands[viewer].is_empty()
            && !g.hands[(viewer + 2) % 4].is_empty()
    }

    pub(super) fn share_layout(&mut self, me: usize, req: Command) -> Reply {
        let viewer = (me + 2) % 4;
        let game = self.game.as_ref().ok_or_else(conflict)?;
        if req.round != Some(game.round)
            || !self.can_watch(game, viewer)
            || self.automatic(me)
            || self.players[viewer]
                .as_ref()
                .is_none_or(|p| p.status != Status::Online)
        {
            return Err(conflict());
        }
        let layout = Layout::new(req, &game.hands[me], game.level)?;
        let player = self.players[me].as_mut().ok_or_else(conflict)?;
        if player.shared_layout.as_ref() != Some(&layout) {
            player.shared_layout = Some(layout);
            if !self.persist() {
                return Err(store::unavailable());
            }
            // No room revision, timer wakeup or notification to another seat.
            self.partner_updates[viewer].send_modify(|revision| *revision += 1);
        }
        Ok(Json(json!({"ok":true})))
    }

    pub(super) fn partner_view(&self, g: &Game, me: usize) -> Option<Value> {
        if !self.can_watch(g, me) {
            return None;
        }
        let seat = (me + 2) % 4;
        let mut view = json!({"seat":seat, "hand":g.hands[seat]});
        if self.automatic(seat) || self.players[seat].is_none() {
            if covers_hand(&self.autoplay_groups[seat], &g.hands[seat]) {
                view["groups"] = json!(self.autoplay_groups[seat]);
            }
        } else if let Some(layout) = self.players[seat]
            .as_ref()
            .and_then(|p| p.shared_layout.as_ref())
            .filter(|layout| matches_hand(&layout.piles, &g.hands[seat]))
        {
            view["layout"] = json!(layout.piles);
            view["revision"] = json!(*self.partner_updates[me].borrow());
            if let Some(groups) = &layout.groups {
                view["groups"] = json!(groups);
            }
        }
        Some(view)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn watching() -> Room {
        let mut r = crate::tests::table();
        let g = r.game.as_mut().unwrap();
        g.hands = [
            vec![4],
            vec![8],
            vec![15, 19, 31, 2, 56, 36, 48],
            vec![12, 20],
        ];
        g.apply(0, "play", &[4], "", 0).unwrap();
        g.apply(1, "play", &[8], "", 0).unwrap();
        r.begin_turn();
        r
    }

    fn request() -> Command {
        Command {
            round: Some(1),
            layout: vec![vec![56, 15, 2, 31, 19], vec![36, 48]],
            declarations: vec![Some(("flush".into(), 9)), None],
            ..Default::default()
        }
    }

    #[test]
    fn only_the_finished_partner_gets_a_private_layout_notification() {
        let mut r = watching();
        let room_feed = r.changed.subscribe();
        let mut seats = r.partner_updates.each_ref().map(watch::Sender::subscribe);
        let before = (r.seq, r.deadline(), r.touched);
        assert_eq!(r.share_layout(2, request()).unwrap()["ok"], true);
        assert_eq!(before, (r.seq, r.deadline(), r.touched));
        assert!(!room_feed.has_changed().unwrap());
        for (i, seat) in seats.iter().enumerate() {
            assert_eq!(seat.has_changed().unwrap(), i == 0);
        }
        seats[0].borrow_and_update();
        let observed = r.joined(0)["state"]["partner_view"].clone();
        assert_eq!(observed["revision"], 1);
        assert_eq!(observed["layout"], json!(request().layout));
        assert_eq!(observed["groups"][0]["kind"], "flush");
        assert_eq!(observed["groups"][0]["cards"], observed["layout"][0]);
        assert_eq!(observed["groups"][0]["wild_as"], json!(["8S", "7S"]));
        assert_eq!(observed["groups"][1]["kind"], "manual");
        assert!(r.view(1)["partner_view"].get("layout").is_none());
        assert!(r.view(2).get("partner_view").is_none());
        assert!(r.view(3).get("partner_view").is_none());
        assert_eq!(r.share_layout(2, request()).unwrap()["ok"], true);
        assert!(!seats[0].has_changed().unwrap());
        let mut next = request();
        next.layout.reverse();
        next.declarations.clear();
        assert_eq!(r.share_layout(2, next).unwrap()["ok"], true);
        assert_eq!(r.view(0)["partner_view"]["revision"], 2);
        assert!(r.view(0)["partner_view"].get("groups").is_none());
        assert_eq!(before, (r.seq, r.deadline(), r.touched));
    }

    #[test]
    fn sharing_requires_a_valid_complete_layout_and_a_live_viewer() {
        let mut r = watching();
        let mut wrong = request();
        wrong.declarations[0] = Some(("flush".into(), 14));
        assert_eq!(
            r.share_layout(2, wrong).unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
        let mut wrong = request();
        wrong.declarations.pop();
        assert!(r.share_layout(2, wrong).is_err());
        for layout in [
            vec![],
            vec![vec![]],
            vec![(0..11).collect()],
            vec![vec![56, 15, 2, 31, 19], vec![36, 36]],
            vec![vec![56, 15, 2, 31, 19], vec![36, 108]],
            vec![vec![56, 15, 2, 31, 19], vec![36]],
            vec![vec![56, 15, 2, 31, 19], vec![36, 12]],
        ] {
            let req = Command {
                layout,
                declarations: vec![],
                ..request()
            };
            assert!(r.share_layout(2, req).is_err());
        }
        assert!(r
            .share_layout(
                2,
                Command {
                    round: Some(0),
                    ..request()
                }
            )
            .is_err());
        r.players[0].as_mut().unwrap().status = Status::Lost;
        assert!(r.share_layout(2, request()).is_err());
        r.players[0].as_mut().unwrap().status = Status::Online;
        r.game.as_mut().unwrap().finish.clear();
        assert!(r.share_layout(2, request()).is_err());
        assert!(r.view(0).get("partner_view").is_none());
        r.game.as_mut().unwrap().finish = vec![0, 1];
        r.game.as_mut().unwrap().hands[0].push(4);
        assert!(r.share_layout(2, request()).is_err());
        assert!(r.view(0).get("partner_view").is_none());
        assert_eq!(*r.partner_updates[0].borrow(), 0);
    }

    #[test]
    fn taking_over_or_leaving_a_seat_discards_its_layout() {
        let mut r = watching();
        assert!(r.share_layout(2, request()).is_ok());
        for enabled in [true, false] {
            let cmd = Command {
                seq: r.seq,
                round: Some(1),
                enabled: Some(enabled),
                ..Default::default()
            };
            assert!(r.set_autoplay(2, &cmd, Instant::now()).unwrap());
            r.update();
            assert!(r.view(0)["partner_view"].get("layout").is_none());
            if enabled {
                assert!(r.share_layout(2, request()).is_err());
            }
        }
        assert!(r.share_layout(2, request()).is_ok());
        r.remove(0);
        assert!(r.players[2].as_ref().unwrap().shared_layout.is_none());
        assert!(r.share_layout(2, request()).is_err());
    }
}
