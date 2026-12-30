//! Authenticated seat ownership and time-based transitions for a live table.
use super::*;
use percent_encoding::percent_decode_str;

const OFFLINE: Duration = Duration::from_secs(15);
const HANDOVER: Duration = Duration::from_secs(60);
const RELEASE: Duration = Duration::from_secs(5 * 60);
const LOBBY_IDLE: Duration = Duration::from_secs(30 * 60);
const WARN_AFTER: Duration = Duration::from_secs(28 * 60);

fn name_key(name: &str) -> String {
    name.chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| {
            if ('\u{ff01}'..='\u{ff5e}').contains(&c) {
                char::from_u32(c as u32 - 0xfee0).unwrap()
            } else {
                c
            }
        })
        .flat_map(char::to_lowercase)
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Status {
    Online,
    // Socket connections do not survive a process restart. Previously online
    // seats get the full grace period while they reconnect.
    Returning,
    Lost,
    Away,
}

impl Player {
    pub(super) fn new(name: String, id: Option<String>) -> Self {
        Self {
            name,
            token: secret(),
            id,
            rituals: Default::default(),
            release_choice: None,
            shared_layout: None,
            seen: Instant::now(),
            status: Status::Online,
            feeds: None,
        }
    }
}

pub(super) struct Peer {
    pub(super) id: Option<String>,
    scope: Option<String>,
    name: String,
}

impl Peer {
    pub(super) fn member(&self) -> bool {
        self.id.is_some() && self.scope.is_none()
    }
    pub(super) fn permits(&self, code: &str) -> bool {
        self.scope.as_deref().is_none_or(|s| s == code)
    }
    pub(super) fn player(
        &self,
        req: &Command,
        seats: &[Option<Player>],
    ) -> Result<Player, (StatusCode, Json<Value>)> {
        let name = if req.name.trim().is_empty() {
            self.name.trim()
        } else {
            req.name.trim()
        };
        let occupied = |key: &str| seats.iter().flatten().any(|p| name_key(&p.name) == key);
        let name = if name.is_empty() {
            ["玩家", "玩家 2", "玩家 3", "玩家 4"]
                .into_iter()
                .find(|s| !occupied(&name_key(s)))
                .unwrap()
                .to_string()
        } else {
            if name.chars().any(|c| c.is_control() || matches!(c,'\u{200b}'..='\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2060}'..='\u{206f}'|'\u{feff}')) {
                return Err(err("昵称含有不可见字符"));
            }
            clean(name)
        };
        let key = name_key(&name);
        let letters = key
            .chars()
            .filter(|c| c.is_alphanumeric())
            .collect::<String>();
        if letters
            .strip_prefix("bot")
            .is_some_and(|n| n.chars().all(char::is_numeric))
        {
            return Err(err("Bot 是电脑玩家的专用昵称，请换一个"));
        }
        if occupied(&key) {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({"error":"昵称已被占用，请换一个","code":"name_taken"})),
            ));
        }
        Ok(Player::new(name, self.id.clone()))
    }
}

fn invalid() -> (StatusCode, Json<Value>) {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({"error":"请重新登录"})),
    )
}

impl Server {
    pub(super) fn peer(&self, h: &HeaderMap) -> Result<Peer, (StatusCode, Json<Value>)> {
        let Some(key) = self.platform.as_deref() else {
            return Ok(Peer {
                id: None,
                scope: None,
                name: String::new(),
            });
        };
        let field = |k: &str| h.get(k).and_then(|s| s.to_str().ok()).unwrap_or("");
        let id = field("x-platform-user");
        if field("x-platform-key") != key
            || id.is_empty()
            || id == dock::SERVICE
            || id.len() > 64
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(invalid());
        }
        let room = field("x-platform-room");
        if id.starts_with('g') && room.is_empty()
            || !room.is_empty()
                && (room.len() != 6 || !room.bytes().all(|b| b.is_ascii_alphanumeric()))
        {
            return Err(invalid());
        }
        Ok(Peer {
            id: Some(id.to_owned()),
            scope: (!room.is_empty()).then(|| room.to_ascii_uppercase()),
            name: percent_decode_str(field("x-platform-name"))
                .decode_utf8_lossy()
                .into_owned(),
        })
    }

    pub(super) fn sweep(&self) {
        let rooms = Arc::downgrade(&self.rooms);
        let store = self.store.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(1));
            loop {
                tick.tick().await;
                let Some(rooms) = rooms.upgrade() else { return };
                let mut rooms = rooms.lock().await;
                rooms.retain(|_, r| {
                    r.try_lock()
                        .map(|mut r| r.maintain(Instant::now()))
                        .unwrap_or(true)
                });
                let active = !rooms.is_empty();
                drop(rooms);
                if let Some(store) = store.as_ref().filter(|_| active) {
                    store.tick();
                }
            }
        });
    }
}

pub(super) fn platform_key() -> std::io::Result<Option<Arc<str>>> {
    let Some(path) = std::env::var_os("GUANDANLAB_PLATFORM_KEY_FILE") else {
        return Ok(None);
    };
    let file = std::fs::read_to_string(path)?;
    let key = file.trim();
    if key.len() != 64 || !key.bytes().all(|v| v.is_ascii_hexdigit()) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Invalid platform key file",
        ));
    }
    Ok(Some(key.into()))
}

// The caller holds the directory lock until the seat has been assigned. Concurrent
// joins in two different rooms can therefore never both succeed.
pub(super) async fn occupied(
    rooms: &HashMap<String, Arc<Mutex<Room>>>,
    peer: &Peer,
) -> Option<String> {
    let id = peer.id.as_deref()?;
    for (key, room) in rooms {
        let mut r = room.lock().await;
        if r.by_id(id).is_some() {
            r.maintain(Instant::now());
            if r.by_id(id).is_some() {
                return Some(key.clone());
            }
        }
    }
    None
}

pub(super) async fn resume(State(s): State<Server>, headers: HeaderMap) -> Reply {
    if !origin_ok(&headers) {
        return Err(invalid());
    }
    let peer = s.peer(&headers)?;
    let rooms = s.rooms.lock().await;
    if let Some(code) = occupied(&rooms, &peer).await.filter(|c| peer.permits(c)) {
        let r = rooms[&code].lock().await;
        if let Some(i) = peer.id.as_deref().and_then(|id| r.by_id(id)) {
            return Ok(Json(
                json!({"active":true,"code":code,"token":r.players[i].as_ref().unwrap().token,
                "solo":r.solo,"host":r.owner==i,"can_join":!r.solo && r.game.is_none() && r.players.iter().any(Option::is_none)}),
            ));
        }
    }
    Ok(Json(json!({"active":false})))
}

impl Room {
    pub(super) fn idle_expired(&self, now: Instant) -> bool {
        self.game.is_none() && now.saturating_duration_since(self.touched) >= LOBBY_IDLE
    }
    pub(super) fn by_id(&self, id: &str) -> Option<usize> {
        self.players
            .iter()
            .position(|p| p.as_ref().and_then(|p| p.id.as_deref()) == Some(id))
    }
    pub(super) fn authenticate(&self, token: &str, peer: &Peer) -> Option<usize> {
        self.seat(token).filter(|&i| {
            self.players[i].as_ref().unwrap().id == peer.id && peer.permits(&self.code)
        })
    }
    pub(super) fn has_online(&self) -> bool {
        self.players
            .iter()
            .flatten()
            .any(|p| p.status == Status::Online)
    }
    pub(super) fn automatic(&self, i: usize) -> bool {
        self.autoplay[i]
            || self
                .game
                .as_ref()
                .is_some_and(|g| !g.phase.ends_with("_end"))
                && self.players[i]
                    .as_ref()
                    .is_some_and(|p| p.status == Status::Away)
    }
    pub(super) fn seen(&mut self, i: usize, now: Instant) {
        let Some(player) = self.players[i].as_mut() else {
            return;
        };
        if player.feeds == Some(0) {
            // An authenticated HTTP request is also a valid way to resume.
            player.feeds = None;
        }
        player.seen = now;
        if self.solo && player.status != Status::Online {
            player.status = Status::Online;
            self.sync_clock(now);
            self.broadcast();
            return;
        }
        if player.status == Status::Returning {
            player.status = Status::Lost;
        }
        if player.status != Status::Online {
            self.maintain(now);
        } else if self.sync_clock(now) {
            self.broadcast();
        }
    }
    pub(super) fn connected(&mut self, i: usize, now: Instant) {
        let p = self.players[i].as_mut().expect("authenticated seat");
        *p.feeds.get_or_insert(0) += 1;
        self.seen(i, now);
    }
    pub(super) fn disconnected(&mut self, i: usize, now: Instant) {
        let p = self.players[i].as_mut().expect("authenticated seat");
        if let Some(n) = &mut p.feeds {
            *n = n.saturating_sub(1);
        }
        if self.sync_clock(now) {
            self.broadcast();
        }
    }
    // The last closed feed stops play immediately. Keep the usual grace
    // periods for seat ownership and handover separate from this clock.
    pub(super) fn sync_clock(&mut self, now: Instant) -> bool {
        let between = self.next_deal.is_some();
        let Some(clock) = self.next_deal.as_mut().or(self.clock.as_mut()) else {
            return false;
        };
        let online = self.players.iter().flatten().any(|p| {
            p.status == Status::Online
                && p.feeds != Some(0)
                && now.saturating_duration_since(p.seen) < OFFLINE
        });
        let pause = !online
            || if between {
                self.review_paused
            } else {
                self.solo_paused
            };
        if pause == clock.since.is_none() {
            return false;
        }
        // After a long sleep or a lost heartbeat we may have missed the
        // instant the last player disappeared. A turn is charged through
        // the heartbeat timeout, a review only through the last contact.
        let cutoff = self
            .players
            .iter()
            .flatten()
            .map(|p| p.seen)
            .max()
            .filter(|seen| now.saturating_duration_since(*seen) >= OFFLINE)
            .map(|seen| if between { seen } else { seen + OFFLINE })
            .unwrap_or(now);
        clock.pause(pause, cutoff);
        true
    }

    pub(super) fn remove(&mut self, i: usize) {
        self.players[i] = None;
        if let Some(partner) = &mut self.players[(i + 2) % 4] {
            partner.shared_layout = None;
        }
        self.ready[i] = false;
        self.autoplay[i] = false;
        self.autoplay_groups[i].clear();
        if self.game.is_some() {
            self.fill_bots();
        }
        if self.intro.is_none() && self.game.as_ref().is_some_and(|g| g.turn == i) {
            self.begin_turn();
        }
    }

    pub(super) fn set_owner(&mut self, i: usize) {
        self.owner = i;
        // An invited guest can take the host seat but cannot advertise a table.
        if self.players[i]
            .as_ref()
            .and_then(|p| p.id.as_deref())
            .is_none_or(|id| id.starts_with('g'))
        {
            self.listed = false;
        }
    }

    fn elect(&mut self) {
        if self.players[self.owner]
            .as_ref()
            .is_some_and(|p| p.status != Status::Away)
        {
            return;
        }
        if let Some(i) = self
            .players
            .iter()
            .position(|p| p.as_ref().is_some_and(|p| p.status == Status::Online))
            .or_else(|| self.players.iter().position(Option::is_some))
        {
            self.set_owner(i);
        }
    }

    // Run before accepting a heartbeat or command, including when the service
    // has just woken from sleep and the periodic sweep has not run yet.
    pub(super) fn maintain(&mut self, now: Instant) -> bool {
        if self.store.as_ref().is_some_and(|s| s.failed()) {
            return false;
        }
        if self.players.iter().all(Option::is_none) {
            return false;
        }
        if self.solo {
            if self
                .players
                .iter()
                .flatten()
                .any(|p| now.saturating_duration_since(p.seen) < TTL)
            {
                let p = self.players[0].as_mut().expect("solo seat");
                let lost = p.status == Status::Online
                    && (p.feeds == Some(0) || now.saturating_duration_since(p.seen) >= OFFLINE);
                if lost {
                    p.status = Status::Lost;
                }
                if self.sync_clock(now) || lost {
                    self.broadcast();
                }
                return true;
            }
            self.players = Default::default();
            self.update();
            return false;
        }
        if self.idle_expired(now) {
            self.players = Default::default();
            self.broadcast();
            return false;
        }
        let mut changed = false;
        if self.game.is_none()
            && !self.lobby_expiring
            && now.saturating_duration_since(self.touched) >= WARN_AFTER
        {
            self.lobby_expiring = true;
            changed = true;
        }
        for i in 0..4 {
            let Some(p) = self.players[i].as_mut() else {
                continue;
            };
            let age = now.saturating_duration_since(p.seen);
            if age >= RELEASE {
                self.remove(i);
                changed = true;
                continue;
            }
            let status = if age >= HANDOVER {
                Status::Away
            } else if age >= OFFLINE {
                Status::Lost
            } else if p.status == Status::Returning {
                Status::Returning
            } else {
                Status::Online
            };
            if p.status != status {
                p.status = status;
                changed = true;
                if self.game.as_ref().is_some_and(|g| g.turn == i) && !self.autoplay[i] {
                    if let Some(clock) = self.clock.as_mut() {
                        clock.delegated = (status == Status::Away)
                            .then(|| (clock.elapsed(now), Duration::from_millis(self.pace)));
                    }
                }
            }
        }
        if changed {
            self.reconcile(now);
            self.broadcast();
        }
        self.players.iter().any(Option::is_some)
    }

    pub(super) fn reconcile(&mut self, now: Instant) {
        self.elect();
        self.sync_clock(now);
        if let Err(e) = self.deal_if_ready() {
            eprintln!("Could not start the next deal: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table() -> (Room, Instant) {
        let mut r = Room::new(
            "ABCDEF".into(),
            &Command {
                level: 2,
                ..Command::default()
            },
            0,
        );
        r.players[1] = Some(Player::new("B".into(), Some("u1".into())));
        r.game = Some(Game::new((0..108).collect(), 2, 0));
        r.begin_turn();
        let t = Instant::now();
        for p in r.players.iter_mut().flatten() {
            p.seen = t;
        }
        (r, t)
    }

    #[test]
    fn a_departure_never_renames_existing_bots() {
        let (mut r, _) = table();
        r.start();
        r.remove(1);
        assert_eq!(r.bots, ["", "Bot 3", "Bot 1", "Bot 2"]);
    }

    #[test]
    fn host_grace_then_transfer_and_return_without_refunding_time() {
        let (mut r, t) = table();
        r.players[1].as_mut().unwrap().seen = t + HANDOVER;
        assert!(r.maintain(t + OFFLINE));
        assert_eq!(r.owner, 0);
        assert_eq!(r.view(1)["online"], json!([false, true, false, false]));
        assert_eq!(r.deadline(), None);
        assert!(r.maintain(t + HANDOVER));
        assert_eq!(r.owner, 1);
        assert!(r.automatic(0));
        assert_eq!(
            r.deadline(),
            Some(t + HANDOVER + Duration::from_millis(r.pace))
        );
        let seq = r.seq;
        r.seen(0, t + HANDOVER);
        r.seen(0, t + HANDOVER);
        assert_eq!(r.seq, seq + 1);
        assert_eq!(r.owner, 1);
        assert!(!r.automatic(0));
        assert_eq!(r.deadline(), None);
        assert!(r.clock.unwrap().elapsed(t + HANDOVER) >= HANDOVER);
    }

    #[test]
    fn all_missing_freezes_and_room_expires_without_a_later_join() {
        let (mut r, t) = table();
        r.maintain(t + OFFLINE);
        assert!(r.paused());
        let budget = r.clock.as_ref().unwrap().elapsed(t + OFFLINE);
        r.maintain(t + HANDOVER);
        assert!(r.paused());
        assert_eq!(r.deadline(), None);
        assert_eq!(r.clock.as_ref().unwrap().elapsed(t + HANDOVER), budget);
        assert!(!r.maintain(t + RELEASE));
        assert!(r.players.iter().all(Option::is_none));
    }

    #[test]
    fn unlimited_clock_progresses_and_timed_out_seat_is_replaced() {
        let (mut r, t) = table();
        r.players[1].as_mut().unwrap().seen = t + HANDOVER;
        r.maintain(t + HANDOVER);
        r.advance_due(r.deadline().unwrap()).unwrap();
        assert!(r.game.as_ref().unwrap().events[0].autoplay);
        r.players[1].as_mut().unwrap().seen = t + RELEASE;
        r.maintain(t + RELEASE);
        assert!(r.players[0].is_none());
        assert_eq!(r.owner, 1);
        assert!(!r.paused());
        assert_eq!(r.view(1)["names"], json!(["Bot 1", "B", "Bot 2", "Bot 3"]));
    }

    #[test]
    fn between_deals_waits_for_grace_but_not_an_absent_player() {
        let (mut r, t) = table();
        let g = r.game.as_mut().unwrap();
        g.phase = "round_end".into();
        g.finish = vec![0, 1, 2, 3];
        r.clock = None;
        r.ready[1] = true;
        r.players[1].as_mut().unwrap().seen = t + HANDOVER;
        r.maintain(t + OFFLINE);
        assert_eq!(r.game.as_ref().unwrap().round, 1);
        r.maintain(t + HANDOVER);
        assert_eq!(r.game.as_ref().unwrap().round, 2);
        assert!(r.automatic(0));
    }

    #[test]
    fn only_the_last_feed_suspends_the_countdown_and_rejoining_preserves_the_balance() {
        let mut r = crate::tests::settled(false);
        let t = r.next_deal.as_ref().unwrap().since.unwrap();
        for i in 0..4 {
            r.connected(i, t);
        }
        // A replacement socket may authenticate before the old one closes.
        r.connected(1, t);
        for i in 0..4 {
            r.disconnected(i, t + Duration::from_secs(2));
        }
        assert_eq!(r.deadline(), Some(t + BETWEEN_DEALS));
        r.disconnected(1, t + Duration::from_secs(4));
        assert!(r.paused());
        assert_eq!(r.view(1)["next_in_ms"], 6000);
        let resume = t + HANDOVER;
        r.maintain(resume);
        r.advance_due(resume).unwrap();
        assert_eq!(r.game.as_ref().unwrap().round, 1);
        r.connected(1, resume);
        assert_eq!(r.deadline(), Some(resume + Duration::from_secs(6)));
        r.advance_due(r.deadline().unwrap()).unwrap();
        assert_eq!(r.game.as_ref().unwrap().round, 2);
        assert!(r.automatic(0));
    }

    #[test]
    fn missed_heartbeats_never_deal_while_everyone_is_offline() {
        for solo in [true, false] {
            let mut r = crate::tests::settled(solo);
            let t = r.next_deal.as_ref().unwrap().since.unwrap();
            r.seen(0, t + Duration::from_secs(2));
            let wake = t + HANDOVER;
            assert!(r.maintain(wake));
            assert_eq!(r.deadline(), None);
            r.advance_due(wake).unwrap();
            assert_eq!(r.game.as_ref().unwrap().round, 1);
            r.seen(0, wake);
            assert_eq!(r.deadline(), Some(wake + Duration::from_secs(8)));
        }
    }

    #[tokio::test]
    async fn only_an_authenticated_state_read_resumes_a_disconnected_table() {
        let mut r = crate::tests::settled(true);
        let token = r.players[0].as_ref().unwrap().token.clone();
        let key = r.code.clone();
        let start = r.next_deal.as_ref().unwrap().since.unwrap();
        r.connected(0, start);
        r.disconnected(0, start + Duration::from_secs(3));
        let room = Arc::new(Mutex::new(r));
        let s = Server {
            store: None,
            rooms: Default::default(),
            clients: Default::default(),
            workers: Arc::new(Semaphore::new(1)),
            platform: None,
            outbox: None,
            music: Default::default(),
        };
        s.rooms.lock().await.insert(key.clone(), room.clone());
        let state = |token| {
            api(
                State(s.clone()),
                Path("state".into()),
                HeaderMap::new(),
                Json(Command {
                    code: key.clone(),
                    token,
                    ..Default::default()
                }),
            )
        };
        assert!(state("wrong".into()).await.is_err());
        assert!(room.lock().await.paused());
        let view = state(token).await.unwrap();
        assert_eq!(view["paused"], false);
        assert!(view["next_in_ms"]
            .as_u64()
            .is_some_and(|n| (1..=7000).contains(&n)));
        let mut r = room.lock().await;
        let end = r.deadline().unwrap();
        r.advance_due(end).unwrap();
        assert_eq!(r.game.as_ref().unwrap().round, 2);
    }

    #[test]
    fn open_lobby_and_solo_have_separate_limits() {
        let (mut r, t) = table();
        r.game = None;
        r.players[0].as_mut().unwrap().seen = t + LOBBY_IDLE;
        assert!(!r.maintain(t + LOBBY_IDLE));
        let mut solo = Room::new(
            "ABCDEF".into(),
            &Command {
                level: 2,
                solo: true,
                ..Command::default()
            },
            0,
        );
        let start = solo.players[0].as_ref().unwrap().seen;
        assert!(solo.maintain(start + RELEASE));
        assert!(!solo.maintain(start + TTL));
    }

    #[tokio::test]
    async fn waiting_room_warns_occupants_and_allows_explicit_renewal() {
        let mut r = Room::new(
            "ABCDEF".into(),
            &Command {
                level: 2,
                ..Command::default()
            },
            0,
        );
        let start = r.touched;
        let mut feed = r.changed.subscribe();
        // Keep the socket alive without performing a room action.
        for i in 1..=336 {
            let at = start + Duration::from_secs(i * 5);
            r.maintain(at);
            r.seen(0, at);
        }
        assert_eq!(r.touched, start);
        assert!(feed.has_changed().unwrap());
        assert_eq!(r.view(0)["lobby_expiring"], true);
        let req = Command {
            code: r.code.clone(),
            token: r.players[0].as_ref().unwrap().token.clone(),
            seq: r.seq,
            ..Command::default()
        };
        let s = Server {
            store: None,
            rooms: Default::default(),
            clients: Default::default(),
            workers: Arc::new(Semaphore::new(1)),
            platform: None,
            outbox: None,
            music: Default::default(),
        };
        let room = Arc::new(Mutex::new(r));
        s.rooms.lock().await.insert(req.code.clone(), room.clone());
        let result = api(State(s), Path("extend".into()), HeaderMap::new(), Json(req))
            .await
            .unwrap();
        assert_eq!(result["lobby_expiring"], false);
        feed.borrow_and_update();
        let mut r = room.lock().await;
        let close = r.touched + LOBBY_IDLE;
        assert!(!r.maintain(close));
        assert!(feed.has_changed().unwrap());
        assert!(r.idle_expired(close));
        assert!(r.players.iter().all(Option::is_none));
    }
}
