mod dock;
mod music;
mod partner;
mod presence;
mod preview;
mod review;
mod ritual;
mod store;
mod updates;
use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket},
        DefaultBodyLimit, Path, State, WebSocketUpgrade,
    },
    http::{header, HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use guandanlab::{
    ai::{
        assess_with_pins, declared_locks, delegated_play, exchange_at, remaining, seat_groups,
        suggest, suggest_with_pins, Advice, View,
    },
    arrange::{arrange_declared, arrange_with_context},
    cards::{beats, moves, resolve, Play},
    game::{Event, Game},
};
use presence::{Peer, Status};
use rand::{seq::SliceRandom, Rng};
use review::Line;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{watch, Mutex, Semaphore};

type Rooms = Arc<Mutex<HashMap<String, Arc<Mutex<Room>>>>>;
type Reply = Result<Json<Value>, (StatusCode, Json<Value>)>;
const BOTS: [&str; 4] = ["Bot 1", "Bot 2", "Bot 3", "Bot 4"];
const TTL: Duration = Duration::from_secs(6 * 3600);
const BETWEEN_DEALS: Duration = Duration::from_secs(10);

#[derive(Clone)]
struct Server {
    store: Option<Arc<store::Store>>,
    clients: updates::Clients,
    music: music::Tracks,
    rooms: Rooms,
    workers: Arc<Semaphore>,
    platform: Option<Arc<str>>,
    outbox: Option<dock::Outbox>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Player {
    name: String,
    token: String,
    id: Option<String>,
    rituals: ritual::Requests,
    release_choice: Option<updates::Choice>,
    shared_layout: Option<partner::Layout>,
    #[serde(with = "store::age")]
    seen: Instant,
    status: Status,
    // HTTP-only seats use the heartbeat timeout. Once subscribed we also
    // know when the last tab closes, even before that timeout elapses.
    #[serde(skip)]
    feeds: Option<usize>,
}

#[derive(Serialize, Deserialize, Clone)]
struct Decision {
    hand: Vec<u8>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pins: Vec<Play>,
    level: u8,
    levels: [u8; 2],
    ace_tries: [u8; 2],
    seat: usize,
    leader: usize,
    counts: [Option<usize>; 4],
    reports: [Option<usize>; 4],
    // The strategy engine tracks every play. Never serialize its running tally.
    #[serde(skip)]
    tracked_counts: [usize; 4],
    top: Option<Play>,
    played: Vec<u8>,
    actual: Option<Play>,
    assessment: Option<Line>,
    trick: usize,
    index: usize,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    timeout: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    autoplay: bool,
}
impl Decision {
    fn current(game: &Game) -> Self {
        Self {
            hand: game.hands[game.turn].clone(),
            pins: Vec::new(),
            level: game.level,
            levels: game.levels,
            ace_tries: game.active_attempts(),
            seat: game.turn,
            leader: game.leader,
            counts: private_counts(game, game.turn),
            reports: game.reports,
            tracked_counts: public_tally(&game.events),
            top: game.top.clone(),
            played: played_cards(&game.events),
            actual: None,
            assessment: None,
            trick: 0,
            index: game.events.len(),
            timeout: false,
            autoplay: false,
        }
    }
    fn advice(&self, events: &[Event]) -> Vec<Advice> {
        suggest(&self.view(events))
    }
    fn grouped_advice(&self, events: &[Event], layout: &[Vec<u8>]) -> Vec<Line> {
        let view = self.view(events);
        let all = layout.iter().chain(self.pins.iter().map(|g| &g.cards));
        if all.clone().any(|g| g.is_empty() || g.len() > 10)
            || !distinct_cards(all.clone().flatten())
            || !all.flatten().all(|c| self.hand.contains(c))
        {
            return self
                .advice(events)
                .into_iter()
                .map(|a| Line::new(&view, a, &[]))
                .collect();
        }
        let advice = suggest_with_pins(&view, &self.pins);
        if layout.is_empty() && self.pins.is_empty() {
            return advice
                .into_iter()
                .map(|a| Line::new(&view, a, &self.pins))
                .collect();
        }
        advice
            .into_iter()
            .map(|a| Line::on_rack(&view, a, layout, &self.pins))
            .collect()
    }
    fn view<'a>(&'a self, events: &'a [Event]) -> View<'a> {
        View {
            hand: &self.hand,
            seat: self.seat,
            level: self.level,
            levels: self.levels,
            ace_tries: self.ace_tries,
            leader: self.leader,
            counts: self.tracked_counts,
            top: self.top.as_ref(),
            played: &self.played,
            history: &events[..self.index],
        }
    }
}
fn played_cards(events: &[Event]) -> Vec<u8> {
    events
        .iter()
        .filter(|e| e.action == "play")
        .filter_map(|e| e.play.as_ref())
        .flat_map(|p| p.cards.iter().copied())
        .collect()
}
// Everyone starts play with 27 cards after any exchanges. The AI only
// counts cards that have actually appeared on the table.
fn public_tally(events: &[Event]) -> [usize; 4] {
    let mut left = [27; 4];
    for e in events.iter().filter(|e| e.action == "play") {
        if let Some(play) = &e.play {
            left[e.seat] -= play.cards.len();
        }
    }
    left
}
fn private_counts(game: &Game, me: usize) -> [Option<usize>; 4] {
    let mut counts = [None; 4];
    counts[me] = Some(game.hands[me].len());
    counts
}
fn covers_hand(groups: &[Play], hand: &[u8]) -> bool {
    let mut held = hand.iter().fold(0u128, |mask, id| mask | (1u128 << id));
    for id in groups.iter().flat_map(|p| &p.cards) {
        let card = 1u128 << id;
        if held & card == 0 {
            return false;
        }
        held ^= card;
    }
    held == 0
}
fn deck() -> Vec<u8> {
    let mut cards: Vec<u8> = (0..108).collect();
    cards.shuffle(&mut rand::rng());
    cards
}
fn secret() -> String {
    format!("{:032x}", rand::random::<u128>())
}
fn code() -> String {
    const ABC: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    (0..6)
        .map(|_| ABC[rand::rng().random_range(0..ABC.len())] as char)
        .collect()
}
fn err(msg: impl Into<String>) -> (StatusCode, Json<Value>) {
    (StatusCode::BAD_REQUEST, Json(json!({"error":msg.into()})))
}
fn conflict() -> (StatusCode, Json<Value>) {
    (
        StatusCode::CONFLICT,
        Json(json!({"error":"牌局有变化，请重试"})),
    )
}
fn clean(s: &str) -> String {
    let name: String = s
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(10)
        .collect();
    if name.is_empty() {
        "玩家".into()
    } else {
        name
    }
}
/// One immutable start per turn, except for an explicit solo pause/resume.
/// Neither snapshot reads nor sequence changes can give a seat more time.
#[derive(Clone, Serialize, Deserialize)]
#[serde(from = "store::Timer", into = "store::Timer")]
struct TurnClock {
    since: Option<Instant>,
    spent: Duration,
    limit: Option<Duration>,
    // Measured from the same turn start, so taking back control never refunds time.
    delegated: Option<(Duration, Duration)>,
}
impl TurnClock {
    fn elapsed(&self, now: Instant) -> Duration {
        self.spent
            + self
                .since
                .map_or(Duration::ZERO, |t| now.saturating_duration_since(t))
    }
    fn deadline(&self) -> Option<Instant> {
        Some(self.since? + self.effective_limit()?.saturating_sub(self.spent))
    }
    fn effective_limit(&self) -> Option<Duration> {
        match self.delegated {
            Some((start, pace)) => Some(self.limit.unwrap_or(Duration::MAX).min(start + pace)),
            None => self.limit,
        }
    }
    fn reading(&self, now: Instant) -> (u128, Option<u128>) {
        let start = self.delegated.map_or(Duration::ZERO, |(start, _)| start);
        let elapsed = self.elapsed(now).saturating_sub(start);
        let limit = self.effective_limit().map(|v| v.saturating_sub(start));
        (elapsed.as_millis(), limit.map(|v| v.as_millis()))
    }
    fn pause(&mut self, paused: bool, now: Instant) {
        if paused && self.since.is_some() {
            self.spent = self.elapsed(now);
            self.since = None;
        } else if !paused && self.since.is_none() {
            self.since = Some(now);
        }
    }
}
fn human_limit(seconds: u64) -> Option<Duration> {
    (seconds > 0).then(|| Duration::from_secs(seconds))
}
fn valid_limit(seconds: u64) -> Result<u64, &'static str> {
    match seconds {
        0 | 5..=180 => Ok(seconds),
        _ => Err("请选择不限时，或设置 5 到 180 秒的倒计时"),
    }
}
#[derive(Serialize, Deserialize)]
struct Room {
    #[serde(skip)]
    store: Option<Arc<store::Store>>,
    client: updates::Client,
    #[serde(skip)]
    report_music: bool,
    #[serde(skip)]
    table_music: bool,
    code: String,
    instance: String,
    #[serde(skip)]
    closed_by_admin: bool,
    report: dock::Reporter,
    owner: usize,
    players: [Option<Player>; 4],
    #[serde(deserialize_with = "store::read_bots")]
    bots: [&'static str; 4],
    banned: HashSet<String>,
    level: u8,
    game: Option<Game>,
    decisions: [Vec<Decision>; 4],
    advice: [Vec<Vec<Line>>; 4],
    // Calculated on the last move. All seats and subsequent snapshots share it.
    end_groups: [Vec<Play>; 4],
    autoplay_groups: [Vec<Play>; 4],
    trick: usize,
    solo: bool,
    listed: bool,
    seq: u64,
    #[serde(skip, default = "store::channel")]
    changed: watch::Sender<u64>,
    #[serde(skip, default = "store::channels")]
    partner_updates: [watch::Sender<u64>; 4],
    #[serde(skip)]
    preview: preview::Preview,
    #[serde(with = "store::age")]
    touched: Instant,
    lobby_expiring: bool,
    pace: u64,
    seconds: u64,
    clock: Option<TurnClock>,
    next_deal: Option<TurnClock>,
    intro: Option<ritual::Intro>,
    // Reconnecting must not undo an explicit pause during solo review.
    review_paused: bool,
    solo_paused: bool,
    ready: [bool; 4],
    // First revision at which this deal's remaining cards were revealed.
    ready_since: u64,
    // Explicit delegation belongs to the occupied seat for the entire match.
    // Temporary handover while disconnected is derived from presence instead.
    autoplay: [bool; 4],
    // Unrelated plays can advance seq before a toggle arrives.
    control_revision: [u64; 4],
    // A first double-tribute choice is not public until the second one arrives.
    pending_timeout: [bool; 4],
    pending_autoplay: [bool; 4],
}
impl Room {
    fn seat(&self, token: &str) -> Option<usize> {
        self.players
            .iter()
            .position(|p| p.as_ref().is_some_and(|u| u.token == token))
    }
    fn new(code: String, req: &Command, seconds: u64) -> Self {
        let mut r = Self {
            store: None,
            code,
            instance: secret(),
            closed_by_admin: false,
            report: Default::default(),
            owner: 0,
            players: Default::default(),
            bots: [""; 4],
            banned: HashSet::new(),
            level: req.level,
            game: None,
            decisions: Default::default(),
            advice: Default::default(),
            end_groups: Default::default(),
            autoplay_groups: Default::default(),
            trick: 0,
            solo: req.solo,
            listed: false,
            seq: 1,
            changed: watch::channel(1).0,
            partner_updates: std::array::from_fn(|_| watch::channel(0).0),
            preview: Default::default(),
            touched: Instant::now(),
            lobby_expiring: false,
            pace: delay(req.pace),
            seconds,
            clock: None,
            next_deal: None,
            intro: None,
            review_paused: false,
            solo_paused: false,
            ready: [false; 4],
            ready_since: 0,
            client: updates::Client::new("bundled".into()),
            report_music: false,
            table_music: false,
            autoplay: [false; 4],
            control_revision: [1; 4],
            pending_timeout: [false; 4],
            pending_autoplay: [false; 4],
        };
        r.players[0] = Some(Player::new(clean(&req.name), None));
        if req.solo {
            r.start();
        }
        r
    }
    fn start(&mut self) {
        self.listed = false;
        self.fill_bots();
        self.remember_entrants();
        self.control_revision = [self.seq + u64::from(!self.solo); 4];
        self.game = Some(Game::new(
            deck(),
            self.level,
            if self.solo {
                0
            } else {
                rand::rng().random_range(0..4)
            },
        ));
        self.open_deal();
    }
    fn fill_bots(&mut self) {
        for i in 0..4 {
            if self.players[i].is_none() && self.bots[i].is_empty() {
                self.bots[i] = BOTS
                    .into_iter()
                    .find(|name| !self.bots.contains(name))
                    .expect("four bot names");
            }
        }
    }
    fn automatic_delay(&self) -> Duration {
        let revealing = self
            .game
            .as_ref()
            .is_some_and(|g| matches!(g.events.as_slice(), [e] if e.action == "resist"));
        Duration::from_millis(if revealing {
            self.pace.max(1200)
        } else {
            self.pace
        })
    }
    fn begin_turn(&mut self) {
        let delay = self.automatic_delay();
        self.clock = self
            .game
            .as_ref()
            .filter(|g| !g.phase.ends_with("_end"))
            .map(|g| TurnClock {
                since: Some(Instant::now()),
                spent: Duration::ZERO,
                limit: if self.players[g.turn].is_some() {
                    human_limit(self.seconds)
                } else {
                    Some(delay)
                },
                delegated: self.automatic(g.turn).then_some((Duration::ZERO, delay)),
            });
    }
    fn paused(&self) -> bool {
        self.clock
            .as_ref()
            .or(self.next_deal.as_ref())
            .is_some_and(|c| c.since.is_none())
    }
    fn countdown(&mut self, now: Instant, delay: Duration) {
        self.next_deal = Some(TurnClock {
            since: Some(now),
            spent: Duration::ZERO,
            limit: Some(delay),
            delegated: None,
        });
        self.sync_clock(now);
    }
    fn pause_solo(&mut self, req: &Command, now: Instant) -> Result<(), (StatusCode, Json<Value>)> {
        let paused = req.paused.ok_or_else(|| err("请选择暂停或继续"))?;
        if req
            .round
            .is_some_and(|n| self.game.as_ref().is_none_or(|g| g.round != n))
        {
            return Err(conflict());
        }
        if self.next_deal.is_some() {
            self.review_paused = paused;
            self.sync_clock(now);
        } else {
            self.clock
                .as_mut()
                .ok_or_else(|| err("当前没有进行中的牌局"))?
                .pause(paused, now);
            self.solo_paused = paused;
        }
        Ok(())
    }
    fn set_seconds(&mut self, seconds: u64, now: Instant) -> Result<(), &'static str> {
        let seconds = valid_limit(seconds)?;
        if let Some(clock) = &mut self.clock {
            let g = self.game.as_ref().expect("clock requires an active game");
            if self.players[g.turn].is_some() {
                let limit = human_limit(seconds);
                if clock.limit.is_none() && limit.is_some() {
                    // Starting a manual clock must not also restart an AI move.
                    if let Some((start, pace)) = clock.delegated {
                        let left = (start + pace).saturating_sub(clock.elapsed(now));
                        clock.delegated = Some((Duration::ZERO, left));
                    }
                    clock.spent = Duration::ZERO;
                    clock.since = clock.since.map(|_| now);
                } else if limit.is_some_and(|budget| clock.elapsed(now) >= budget) {
                    return Err("这次出牌用时已达到所选时限，请下次出牌时再设置");
                }
                clock.limit = limit;
            }
        }
        self.seconds = seconds;
        Ok(())
    }
    fn regroup_delegated(&mut self) {
        let Some(g) = self.game.as_ref() else { return };
        for (seat, groups) in self.autoplay_groups.iter_mut().enumerate() {
            if g.phase.ends_with("_end") || (!self.autoplay[seat] && self.players[seat].is_some()) {
                groups.clear();
                continue;
            }
            let hand = &g.hands[seat];
            if covers_hand(groups, hand) {
                continue;
            }
            if !self.autoplay[seat] {
                // A bot has no rack until its first actual decision.
                groups.clear();
                continue;
            }
            let played = played_cards(&g.events);
            let mut counts = public_tally(&g.events);
            counts[seat] = hand.len();
            let view = View {
                hand,
                seat,
                level: g.level,
                levels: g.levels,
                ace_tries: g.active_attempts(),
                counts,
                leader: g.leader,
                top: g.top.as_ref(),
                played: &played,
                history: &g.events,
            };
            if g.phase == "return" && hand.len() == 28 {
                let id = exchange_at(g, seat);
                let rest: Vec<_> = hand.iter().copied().filter(|&c| c != id).collect();
                let mut counts = counts;
                counts[seat] = rest.len();
                *groups = seat_groups(&View {
                    hand: &rest,
                    counts,
                    ..view
                });
                groups.extend(resolve(&[id], g.level));
                groups.sort_by_key(|p| {
                    (
                        p.cards.len() != 1,
                        if p.cards.len() == 1 { p.high } else { 0 },
                    )
                });
            } else {
                *groups = seat_groups(&view);
            }
        }
    }
    fn set_autoplay(
        &mut self,
        me: usize,
        req: &Command,
        now: Instant,
    ) -> Result<bool, (StatusCode, Json<Value>)> {
        let g = self.game.as_ref().ok_or_else(|| err("还没开局"))?;
        if !matches!(
            g.phase.as_str(),
            "play" | "tribute" | "return" | "round_end"
        ) {
            return Err(err("本局已结束"));
        }
        let enabled = req.enabled.ok_or_else(|| err("请选择开启或取消 AI 托管"))?;
        if req.round != Some(g.round)
            || req.seq == 0
            || req.seq > self.seq
            || (g.phase == "round_end" && req.seq < self.ready_since)
        {
            return Err(conflict());
        }
        if self.autoplay[me] == enabled {
            return Ok(false);
        }
        if req.seq < self.control_revision[me] {
            return Err(conflict());
        }
        self.autoplay[me] = enabled;
        if let Some(player) = &mut self.players[me] {
            player.shared_layout = None;
        }
        self.control_revision[me] = self.seq + 1;
        if self.intro.is_none() && g.phase != "round_end" && g.turn == me {
            let delay = self.automatic_delay();
            let clock = self.clock.as_mut().expect("active turn");
            clock.delegated = enabled.then(|| (clock.elapsed(now), delay));
        }
        if self.intro.is_none() {
            self.regroup_delegated();
        }
        Ok(true)
    }
    fn update(&mut self) {
        self.touched = Instant::now();
        self.lobby_expiring = false;
        self.broadcast();
    }
    fn broadcast(&mut self) {
        if self.preview.active() {
            self.preview.reconcile(self.owner, &self.players);
        }
        self.seq += 1;
        self.check_release();
        if self.persist() {
            self.changed.send_replace(self.seq);
        }
    }
    fn prepare(&mut self, me: usize, req: &Command) -> Result<bool, (StatusCode, Json<Value>)> {
        let game = self.game.as_ref().ok_or_else(|| err("还没开局"))?;
        if req.round.is_some_and(|n| n != game.round) {
            return Err(conflict());
        }
        if game.phase != "round_end" {
            return Err(err(if game.phase == "match_end" {
                "本局已结束"
            } else {
                "本副还没结束"
            }));
        }
        if self.paused() {
            return Err(err("牌局已暂停，请先继续"));
        }
        // Players can ready independently from the same final snapshot.
        // A request sent before the last play must never count as consent.
        if req.round.is_none() && !self.solo {
            return Err(err("请填写当前是第几副"));
        }
        if !(self.ready_since..=self.seq).contains(&req.seq)
            || (req.round.is_none() && req.seq != self.seq)
        {
            return Err(conflict());
        }
        if self.ready[me] {
            return Ok(false);
        }
        let round = game.round;
        self.reserve_result()?;
        self.client.skip_round(round);
        self.ready[me] = true;
        self.deal_if_ready().map_err(err)?;
        Ok(true)
    }
    fn deal_if_ready(&mut self) -> Result<(), String> {
        if self.paused()
            || !self.has_online()
            || self.players.iter().enumerate().any(|(i, p)| {
                p.as_ref().is_some_and(|p| p.status != Status::Away) && !self.ready[i]
            })
        {
            return Ok(());
        }
        self.deal_next()
    }
    fn deal_next(&mut self) -> Result<(), String> {
        let Some(g) = self.game.as_mut().filter(|g| g.phase == "round_end") else {
            return Ok(());
        };
        g.next_round(deck())?;
        self.next_deal = None;
        self.review_paused = false;
        self.remember_entrants();
        self.ready = [false; 4];
        self.ready_since = 0;
        self.control_revision = [self.seq + 1; 4];
        self.decisions = Default::default();
        self.advice = Default::default();
        self.end_groups = Default::default();
        self.pending_timeout = [false; 4];
        self.pending_autoplay = [false; 4];
        self.trick = 0;
        self.open_deal();
        Ok(())
    }
    fn view(&self, me: usize) -> Value {
        let names = std::array::from_fn::<_, 4, _>(|i| {
            self.players[i]
                .as_ref()
                .map_or(self.bots[i], |p| p.name.as_str())
        });
        let humans: Vec<_> = self.players.iter().map(Option::is_some).collect();
        let online = self
            .players
            .each_ref()
            .map(|p| p.as_ref().is_some_and(|p| p.status == Status::Online));
        let away = self
            .players
            .each_ref()
            .map(|p| p.as_ref().is_some_and(|p| p.status == Status::Away));
        let autoplay = std::array::from_fn::<_, 4, _>(|i| self.automatic(i));
        let now = Instant::now();
        let next_in_ms = self
            .next_deal
            .as_ref()
            .and_then(|c| Some(c.limit?.saturating_sub(c.elapsed(now)).as_millis()));
        let (elapsed_ms, turn_ms) = self.clock.as_ref().map_or((0, None), |c| c.reading(now));
        let mut v = json!({"code":self.code,"seq":self.seq,"owner":self.owner,"me":me,"names":names,"lobby_expiring":self.lobby_expiring,
            "seconds":self.seconds,"paused":self.paused(),"elapsed_ms":elapsed_ms,"next_in_ms":next_in_ms,
            "turn_ms":turn_ms,"remaining_ms":turn_ms.map(|ms|ms.saturating_sub(elapsed_ms)),
            "humans":humans,"online":online,"away":away,"autoplay":autoplay,"level":self.level,"solo":self.solo,"phase":"lobby","pace":self.pace});
        self.describe_release(&mut v);
        if self.report_music {
            v["report_music"] = json!(true);
        }
        if self.table_music {
            v["table_music"] = json!(true);
        }
        v["rituals"] = self.rituals(me);
        if self.game.is_none() {
            v["listed"] = json!(self.listed);
            v["selecting"] = json!(self.preview.counts());
            v["selection_seq"] = json!(self.preview.revision);
        }
        if let Some(g) = &self.game {
            v["round"] = json!(g.round);
            v["levels"] = json!(g.levels);
            v["level"] = json!(g.level);
            v["mountain"] = json!(g.mountain);
            v["level_team"] = json!(g.level_team);
            if let Some(intro) = &self.intro {
                // Only public scores and the animation are visible until
                // the deal opens. Even a resistance can reveal two jokers.
                v["phase"] = json!("ritual");
                v["intro"] = intro.view(now);
                v["hand"] = json!([]);
                v["options"] = json!([]);
                v["events"] = json!([]);
                v["turn"] = Value::Null;
                return v;
            }
            let end = matches!(g.phase.as_str(), "round_end" | "match_end");
            let opt = if g.turn == me && matches!(&*g.phase, "tribute" | "return") {
                g.exchange_options()
            } else {
                vec![]
            };
            let mut data = json!({"hand":g.hands[me],"counts":private_counts(g, me),"reports":g.reports,
                "phase":g.phase,"turn":g.turn,"top":g.top,"leader":g.leader,
                "finish":g.finish,"winner":g.winner,"events":g.events,"options":opt,"trick":self.trick});
            v.as_object_mut()
                .unwrap()
                .append(data.as_object_mut().unwrap());
            if self.autoplay[me] && !end {
                v["autoplay_groups"] = json!(self.autoplay_groups[me]);
            }
            if let Some(partner) = self.partner_view(g, me) {
                v["partner_view"] = partner;
            }
            if g.phase == "play" && g.turn == me {
                if let Some(top) = &g.top {
                    v["can_beat"] =
                        json!(moves(&g.hands[me], g.level).iter().any(|p| beats(p, top)));
                }
            }
            if end {
                v["end_hands"] = json!(g.hands);
                v["end_groups"] = json!(self.end_groups);
                if g.phase == "round_end" {
                    v["ready"] = json!(self.ready);
                }
                v["review"] = json!(self.decisions[me]);
                v["advice"] = json!(self.advice[me]);
            }
        }
        v
    }
    fn joined(&self, me: usize) -> Json<Value> {
        Json(json!({"token":self.players[me].as_ref().unwrap().token,"state":self.view(me)}))
    }
    fn act(&mut self, me: usize, r: &Command, timeout: bool) -> Result<(), String> {
        if self.intro.is_some() {
            return Err("请等发牌后再出牌".into());
        }
        if self.paused() {
            return Err("牌局已暂停，请先继续".into());
        }
        let delegated = self.automatic(me);
        let g = self.game.as_mut().ok_or("还没开局")?;
        if me != g.turn || g.phase.ends_with("_end") {
            return Err("还没轮到你".into());
        }
        let mut step =
            (g.phase == "play" && self.players[me].is_some()).then(|| Decision::current(g));
        let lead = g.phase == "play" && g.top.is_none();
        let exchanging = g.phase != "play";
        let start = g.events.len();
        let levels_before = g.levels;
        g.apply(me, &r.action, &r.cards, &r.kind, r.high)?;
        if r.action == "play" {
            if let Some(player) = &mut self.players[me] {
                player.shared_layout = None;
            }
        }
        if g.phase == "round_end" {
            self.ready_since = self.seq + 1;
        }
        self.pending_timeout[me] = timeout;
        self.pending_autoplay[me] = delegated;
        for e in &mut g.events[start..] {
            e.timeout = std::mem::take(&mut self.pending_timeout[e.seat]);
            e.autoplay = std::mem::take(&mut self.pending_autoplay[e.seat]);
        }
        if lead {
            self.trick = start;
        }
        if let Some(d) = step.as_mut() {
            d.actual = g.events.get(d.index).and_then(|e| e.play.clone());
            d.timeout = timeout;
            d.autoplay = delegated;
            d.trick = self.trick;
        }
        if let Some(mut d) = step {
            d.pins = declared_locks(&d.hand, d.level, &r.locked, &r.declarations);
            let advice = d.grouped_advice(&g.events, &r.layout);
            d.assessment = advice
                .iter()
                .find(|x| x.advice.play == d.actual)
                .cloned()
                .or_else(|| {
                    let v = d.view(&g.events);
                    assess_with_pins(&v, d.actual.as_ref(), &d.pins)
                        .map(|a| Line::new(&v, a, &d.pins))
                });
            self.advice[me].push(advice);
            self.decisions[me].push(d);
        }
        if g.phase.ends_with("_end") {
            for player in self.players.iter_mut().flatten() {
                player.shared_layout = None;
            }
            if g.phase == "match_end" {
                self.autoplay = [false; 4];
                for player in self.players.iter_mut().flatten() {
                    player.rituals.clear();
                }
            }
            let played = played_cards(&g.events);
            self.end_groups = g.hands.each_ref().map(|hand| {
                if hand.is_empty() {
                    Vec::new()
                } else {
                    arrange_with_context(hand, g.level, "balanced", &played, &[]).groups
                }
            });
            self.finish_deal(levels_before);
            self.regroup_delegated();
            if self.game.as_ref().is_some_and(|g| g.phase == "round_end") {
                self.countdown(Instant::now(), BETWEEN_DEALS);
            }
        } else if exchanging {
            // A transfer may change both seats, including a pair of
            // simultaneous tributes made public by the second selection.
            self.regroup_delegated();
        }
        self.begin_turn();
        Ok(())
    }
    fn deadline(&self) -> Option<Instant> {
        if let Some(intro) = &self.intro {
            return Some(intro.ends);
        }
        self.clock.as_ref().or(self.next_deal.as_ref())?.deadline()
    }
    // Called under the same room lock for the timer and all incoming commands.
    // An HTTP request arriving late cannot sneak in ahead of a delayed wake-up.
    fn advance_due(&mut self, now: Instant) -> Result<(), String> {
        if self.deadline().is_none_or(|deadline| now < deadline) {
            return Ok(());
        }
        if self.intro.take().is_some() {
            self.reveal_deal();
            self.update();
            return Ok(());
        }
        if self.next_deal.is_some() {
            if self.sync_clock(now) {
                self.broadcast();
            } else if self.reserve_result().is_err() {
                // The result outbox is full. Keep this settlement and retry
                // without spinning or losing the sole room timer.
                self.countdown(now, Duration::from_secs(1));
                self.broadcast();
            } else {
                self.deal_next()?;
                self.update();
            }
            return Ok(());
        }
        let g = self
            .game
            .as_ref()
            .expect("deadline requires an active game");
        let seat = g.turn;
        let timeout = self.players[seat].is_some() && !self.automatic(seat);
        let mut layout = None;
        let exchange_phase = g.phase != "play";
        // Retain the exact continuation of a bot with a human partner.
        // The partner may finish before the bot's next turn.
        let keep_layout = self.autoplay[seat]
            || (self.players[seat].is_none() && self.players[(seat + 2) % 4].is_some());
        let action = if keep_layout && !exchange_phase {
            let decision = Decision::current(g);
            let selected = delegated_play(&decision.view(&g.events)).map(|(play, groups)| {
                layout = Some(groups);
                play
            });
            play_command(selected)
        } else if timeout && g.phase == "play" && g.top.is_some() {
            Command {
                action: "pass".into(),
                ..Command::default()
            }
        } else {
            bot_choice(g)
        };
        self.act(seat, &action, timeout)?;
        if let Some(groups) =
            layout.filter(|_| !self.game.as_ref().unwrap().phase.ends_with("_end"))
        {
            self.autoplay_groups[seat] = groups;
        }
        self.update();
        Ok(())
    }
}
fn delay(ms: u64) -> u64 {
    match ms {
        0 => 850,
        _ => ms.clamp(120, 2400),
    }
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Command {
    version: String,
    code: String,
    token: String,
    seq: u64,
    round: Option<u32>,
    enabled: Option<bool>,
    name: String,
    solo: bool,
    listed: Option<bool>,
    listing: Option<String>,
    level: u8,
    seat: Option<usize>,
    offset: Option<usize>,
    preview_owner: Option<usize>,
    action: String,
    cards: Vec<u8>,
    played: Vec<u8>,
    locked: Vec<Vec<u8>>,
    kind: String,
    high: u8,
    pace: u64,
    mode: String,
    compare: bool,
    declarations: Vec<Option<(String, u8)>>,
    layout: Vec<Vec<u8>>,
    exchanges: Vec<(String, usize, usize, u8)>,
    jokers: Option<[usize; 2]>,
    counts: [usize; 4],
    seconds: Option<u64>,
    paused: Option<bool>,
}

fn bot_choice(g: &Game) -> Command {
    if g.phase != "play" {
        let selected = exchange_at(g, g.turn);
        return Command {
            action: g.phase.clone(),
            cards: vec![selected],
            ..Command::default()
        };
    }
    let choice = Decision::current(g)
        .advice(&g.events)
        .into_iter()
        .next()
        .expect("one legal move");
    play_command(choice.play)
}
fn play_command(play: Option<Play>) -> Command {
    match play {
        Some(p) => Command {
            action: "play".into(),
            cards: p.cards,
            kind: p.kind,
            high: p.high,
            ..Default::default()
        },
        None => Command {
            action: "pass".into(),
            ..Default::default()
        },
    }
}

// One waiter per room. A new snapshot, a speed change or a player leaving
// interrupts the wait, but it never starts the current deadline over.
fn run_clock(room: &Arc<Mutex<Room>>, mut changes: watch::Receiver<u64>) {
    let room = Arc::downgrade(room);
    tokio::spawn(async move {
        loop {
            let deadline = {
                let Some(room) = room.upgrade() else { return };
                let mut r = room.lock().await;
                let now = Instant::now();
                if !r.maintain(now) {
                    return;
                }
                if let Err(e) = r.advance_due(now) {
                    eprintln!("Invalid automatic action {e}");
                    return;
                }
                changes.borrow_and_update();
                r.deadline()
            };
            if let Some(at) = deadline {
                tokio::select! {
                    res = changes.changed() => if res.is_err() { return },
                    _ = tokio::time::sleep_until(at.into()) => {}
                }
            } else if changes.changed().await.is_err() {
                return;
            }
        }
    });
}

fn valid_arrangement(req: &Command, limit: usize) -> bool {
    if req.locked.len() > limit
        || req.played.len() > 108
        || req.locked.iter().any(|g| !(1..=10).contains(&g.len()))
        || req.cards.len() + req.locked.iter().map(Vec::len).sum::<usize>() > limit
    {
        return false;
    }
    distinct_cards(
        req.cards
            .iter()
            .chain(req.locked.iter().flatten())
            .chain(&req.played),
    )
}
// Rebuild only the publicly revealed transfers for a local replay.
fn exchange_history(req: &Command) -> Result<Vec<Event>, String> {
    if let Some(owners) = req.jokers {
        if owners.iter().any(|&s| s >= 4) || !req.exchanges.is_empty() {
            return Err("抗贡记录无效".into());
        }
        return Ok(vec![Event {
            seat: owners[0],
            action: "resist".into(),
            jokers: Some(owners),
            to: None,
            play: None,
            report: None,
            timeout: false,
            autoplay: false,
        }]);
    }
    if req.exchanges.len() > 4 {
        return Err("进贡和还贡记录过多".into());
    }
    req.exchanges
        .iter()
        .map(|(action, seat, to, id)| {
            if !matches!(action.as_str(), "tribute" | "return")
                || *seat >= 4
                || *to >= 4
                || seat == to
                || *id >= 108
            {
                return Err("进贡或还贡记录无效".into());
            }
            Ok(Event {
                seat: *seat,
                action: action.clone(),
                play: resolve(&[*id], req.level).into_iter().next(),
                to: Some(*to),
                jokers: None,
                report: None,
                timeout: false,
                autoplay: false,
            })
        })
        .collect()
}
fn valid_hand(cards: &[u8], level: u8, limit: usize) -> bool {
    (2..=14).contains(&level) && (1..=limit).contains(&cards.len()) && distinct_cards(cards.iter())
}
fn distinct_cards<'a>(mut cards: impl Iterator<Item = &'a u8>) -> bool {
    let mut seen = 0u128;
    cards.all(|&id| {
        if id >= 108 || seen & (1u128 << id) != 0 {
            return false;
        }
        seen |= 1u128 << id;
        true
    })
}
fn origin_ok(h: &HeaderMap) -> bool {
    match h.get(header::ORIGIN) {
        None => true,
        Some(o) => o
            .to_str()
            .ok()
            .and_then(|s| {
                s.strip_prefix("http://")
                    .or_else(|| s.strip_prefix("https://"))
            })
            .is_some_and(|s| h.get(header::HOST).is_some_and(|host| host == s)),
    }
}
async fn api(
    State(s): State<Server>,
    Path(path): Path<String>,
    headers: HeaderMap,
    Json(req): Json<Command>,
) -> Reply {
    if !origin_ok(&headers) {
        return Err(err("请回到牌桌页面操作"));
    }
    let peer = s.peer(&headers)?;
    if matches!(path.as_str(), "resolve" | "arrange" | "pick" | "remaining") {
        // A tribute recipient holds 28 cards until the return is confirmed.
        let limit = if path == "arrange" { 28 } else { 27 };
        if !(valid_hand(&req.cards, req.level, limit)
            || (path == "remaining" && req.cards.is_empty() && (2..=14).contains(&req.level)))
        {
            return Err(err("手牌或级牌无效"));
        }
        if path == "resolve" {
            if req.cards.len() > 10 {
                return Ok(Json(json!([])));
            }
            return Ok(Json(json!(resolve(&req.cards, req.level))));
        }
        if !valid_arrangement(&req, limit) {
            return Err(err("手牌、锁定的牌和已出的牌中有重复或无效的牌"));
        }
        if path == "pick"
            && !matches!(
                req.kind.as_str(),
                "single" | "pair" | "triple" | "full" | "straight" | "tube" | "plate"
            )
        {
            return Err(err("滑选跟牌只支持普通牌型"));
        }
        let seated = path == "arrange" && req.seat.is_some();
        if (path == "remaining" || seated)
            && (req.seat.is_none_or(|i| {
                i >= 4
                    || req.counts[i]
                        != req.cards.len() + req.locked.iter().map(Vec::len).sum::<usize>()
            }) || req.counts.iter().any(|&n| n > 27)
                || req.counts.iter().sum::<usize>() + req.played.len() != 108)
        {
            return Err(err("余牌张数与已出牌数不符"));
        }
        let permit = s
            .workers
            .clone()
            .try_acquire_owned()
            .map_err(|_| err("正在理牌，请稍后再试"))?;
        let res = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            match path.as_str() {
                "remaining" | "arrange" if req.seat.is_some() => {
                    let history = exchange_history(&req)?;
                    let mut hand = req.cards.clone();
                    hand.extend(req.locked.iter().flatten());
                    let seat = req.seat.unwrap();
                    let view = View {
                        hand: &hand,
                        level: req.level,
                        levels: [req.level; 2],
                        ace_tries: [u8::from(req.level == 14); 2],
                        seat,
                        leader: seat,
                        played: &req.played,
                        counts: req.counts,
                        top: None,
                        history: &history,
                    };
                    if seated {
                        return view.bounds().declared(
                            &req.cards,
                            &req.mode,
                            &req.locked,
                            &req.declarations,
                            req.compare,
                        );
                    }
                    let mut plan =
                        remaining(&hand, req.level, &req.played, seat, req.counts, &history);
                    let pins = declared_locks(&hand, req.level, &req.locked, &req.declarations);
                    if pins.len() != req.locked.len()
                        || (!req.declarations.is_empty() && req.declarations.len() != pins.len())
                    {
                        return Err("锁定的牌与所选牌型不符".to_owned());
                    }
                    let rest = review::cover(&view, None, &mut plan, &pins);
                    let mut result = json!(plan);
                    result["groups"] = json!(rest.groups);
                    result["exact"] = json!(rest.exact);
                    Ok(result)
                }
                "pick" => Ok(json!(moves(&req.cards, req.level)
                    .into_iter()
                    .filter(|p| p.kind == req.kind && p.high > req.high)
                    .collect::<Vec<_>>())),
                _ => arrange_declared(
                    &req.cards,
                    req.level,
                    &req.mode,
                    &req.played,
                    &req.locked,
                    &req.declarations,
                    req.compare,
                ),
            }
        })
        .await
        .map_err(|_| err("处理手牌失败，请重试"))?
        .map_err(err)?;
        return Ok(Json(res));
    }
    if path == "deal" {
        if !peer.permits("") {
            return Err(err("游客只能加入邀请链接中的房间"));
        }
        return Ok(Json(json!(&deck()[..27])));
    }
    if path == "create" {
        if !peer.permits("") {
            return Err(err("游客只能加入邀请链接中的房间"));
        }
        if !(2..=14).contains(&req.level) {
            return Err(err("级牌应为 2 到 A"));
        }
        let seconds =
            valid_limit(req.seconds.unwrap_or(if req.solo { 0 } else { 30 })).map_err(err)?;
        let mut rooms = s.rooms.lock().await;
        if presence::occupied(&rooms, &peer).await.is_some() {
            return Err(err("请先离开当前牌桌"));
        }
        if rooms.len() >= 512 {
            return Err(err("暂时没有空桌，请稍后再试"));
        }
        let mut key = code();
        while rooms.contains_key(&key) {
            key = code()
        }
        let mut r = Room::new(key.clone(), &req, seconds);
        r.client = updates::Client::new(s.clients.current());
        r.report_music = s.music.report.is_some();
        r.table_music = s.music.table.is_some();
        r.players[0] = Some(peer.player(&req, &[])?);
        r.listed = !r.solo && peer.member() && req.listed == Some(true);
        r.report.queue = s.outbox.clone();
        if r.solo {
            r.reserve_result()?;
            r.remember_entrants();
        }
        r.store = s.store.clone();
        if !r.persist() {
            return Err(store::unavailable());
        }
        let res = r.joined(0);
        let changes = r.changed.subscribe();
        let room = Arc::new(Mutex::new(r));
        run_clock(&room, changes);
        rooms.insert(key, room);
        return Ok(res);
    }
    let key = req.code.to_ascii_uppercase();
    if !peer.permits(&key) {
        return Err(err("游客只能加入邀请链接中的房间"));
    }
    let rooms = s.rooms.lock().await;
    if path == "join"
        && presence::occupied(&rooms, &peer)
            .await
            .is_some_and(|code| code != key)
    {
        return Err(err("请先离开当前牌桌"));
    }
    let room = rooms
        .get(&key)
        .cloned()
        .ok_or_else(|| err("房间不存在或已结束"))?;
    let creating_seat = (path == "join").then_some(rooms);
    let mut r = room.lock().await;
    let now = Instant::now();
    if !r.maintain(now) {
        if r.idle_expired(now) {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({"code":"room_idle","error":"房间已闲置 30 分钟，已自动关闭"})),
            ));
        }
        return Err(err("房间不存在或已结束"));
    }
    if peer.id.as_ref().is_some_and(|id| r.banned.contains(id)) {
        return Err(err("你已被房主移出房间"));
    }
    if path == "join" {
        if let Some(i) = peer.id.as_deref().and_then(|id| r.by_id(id)) {
            r.seen(i, now);
            return Ok(r.joined(i));
        }
        if r.solo || r.game.is_some() {
            return Err(err("牌局已经开始"));
        }
        r.check_listing(&peer, req.listing.as_deref())
            .map_err(err)?;
        if r.players.iter().all(Option::is_some) {
            return Err(err("房间已满"));
        }
        if req.offset.is_some() && req.preview_owner.is_some_and(|owner| owner != r.owner) {
            return Err(err("房主已变更，请重新选座"));
        }
        let index = req
            .seat
            .or_else(|| {
                req.offset.map(|d| {
                    if (1..=3).contains(&d) {
                        (r.owner + d) % 4
                    } else {
                        4
                    }
                })
            })
            .or_else(|| {
                let selecting = r.preview.counts();
                [2, 1, 3]
                    .into_iter()
                    .map(|d| (d + r.owner) % 4)
                    .filter(|&i| r.players[i].is_none())
                    .min_by_key(|&i| selecting[i])
            })
            .filter(|&i| i < 4 && r.players[i].is_none())
            .ok_or_else(|| err("座位已有人"))?;
        r.players[index] = Some(peer.player(&req, &r.players)?);
        r.reconcile(now);
        r.update();
        drop(creating_seat);
        return Ok(r.joined(index));
    }
    let me = r
        .authenticate(&req.token, &peer)
        .ok_or_else(|| err("座位已失效"))?;
    r.advance_due(now).map_err(err)?;
    r.seen(me, now);
    if path == "state" {
        return Ok(Json(r.view(me)));
    }
    if path == "ritual" {
        return r.set_ritual(me, &req);
    }
    if path == "partner-layout" {
        return r.share_layout(me, req);
    }
    let mut removed_user = None;
    if path == "leave" {
        r.remove(me);
        if r.players.iter().all(Option::is_none) {
            r.update();
            drop(r);
            s.rooms.lock().await.remove(&key);
            return Ok(Json(json!({})));
        }
        r.reconcile(now);
    } else if path == "autoplay" {
        if !r.set_autoplay(me, &req, now)? {
            return Ok(Json(r.view(me)));
        }
    } else if path == "upgrade" {
        r.vote(me, &req)?;
    } else if path == "next" {
        if !r.prepare(me, &req)? {
            return Ok(Json(r.view(me)));
        }
    } else {
        if req.seq != r.seq {
            return Err(conflict());
        }
        match path.as_str() {
            "extend" if r.game.is_none() && r.lobby_expiring => {}
            "listing" if me == r.owner && peer.member() && !r.solo && r.game.is_none() => {
                r.listed = req.listed.ok_or_else(|| err("请选择是否在大厅公开"))?;
            }
            "kick" | "transfer" if r.owner == me && !r.solo => {
                let seat = req
                    .seat
                    .filter(|&i| i < 4 && i != me && r.players[i].is_some())
                    .ok_or_else(|| err("请选择其他玩家"))?;
                let player = r.players[seat].as_ref().unwrap();
                if path == "transfer" {
                    if player.status != Status::Online {
                        return Err(err("只能将房主转让给在线玩家"));
                    }
                    r.set_owner(seat);
                } else {
                    if r.game.as_ref().is_some_and(|g| g.phase != "round_end") {
                        return Err(err("只能在开局前或两副之间移出玩家"));
                    }
                    removed_user = player.id.clone();
                    if let Some(id) = &removed_user {
                        r.banned.insert(id.clone());
                    }
                    r.remove(seat);
                    r.reconcile(now);
                }
            }
            "start" if r.owner == me && r.game.is_none() => {
                r.reserve_result()?;
                r.start();
            }
            "pace" if r.owner == me => r.pace = delay(req.pace),
            "clock" if r.owner == me && (r.solo || r.game.is_none()) => {
                let seconds = req.seconds.ok_or_else(|| err("请选择出牌时限"))?;
                r.set_seconds(seconds, now).map_err(err)?;
            }
            "pause" if r.solo => r.pause_solo(&req, now)?,
            "act" => {
                if r.autoplay[me] {
                    return Err(err("请先取消托管"));
                }
                if req.cards.len() > 10 || req.cards.iter().any(|&id| id >= 108) {
                    return Err(err("所选的牌无效，请重新选牌"));
                }
                r.act(me, &req, false).map_err(err)?
            }
            "hint" if r.intro.is_none() && !r.paused() && !r.autoplay[me] => {
                let g = r
                    .game
                    .as_ref()
                    .filter(|g| g.turn == me && g.phase == "play")
                    .ok_or_else(|| err("轮到你出牌时才能查看提示"))?;
                let mut d = Decision::current(g);
                d.pins = declared_locks(&d.hand, d.level, &req.locked, &req.declarations);
                let suggestions = d
                    .grouped_advice(&g.events, &req.layout)
                    .into_iter()
                    .map(|line| json!({"play":line.advice.play}))
                    .collect();
                return Ok(Json(Value::Array(suggestions)));
            }
            "review" => {
                if !r.game.as_ref().is_some_and(|g| g.phase.ends_with("_end")) {
                    return Err(err("本副结束后才能复盘"));
                }
                return Ok(Json(json!(r.advice[me])));
            }
            _ => return Err(err("当前无法执行此操作")),
        }
    }
    r.update();
    Ok(Json(if path == "leave" {
        json!({})
    } else {
        let mut view = r.view(me);
        if let Some(id) = removed_user {
            view["removed_user"] = json!(id);
        }
        view
    }))
}
async fn socket(ws: WebSocketUpgrade, headers: HeaderMap, State(s): State<Server>) -> Response {
    if !origin_ok(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(peer) = s.peer(&headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    ws.max_message_size(4096)
        .on_upgrade(move |sock| subscribe(sock, s, peer))
}
async fn subscribe(mut sock: WebSocket, s: Server, peer: Peer) {
    let Ok(Some(Ok(Message::Text(msg)))) =
        tokio::time::timeout(Duration::from_secs(5), sock.recv()).await
    else {
        return;
    };
    let Ok(auth) = serde_json::from_str::<Command>(&msg) else {
        return;
    };
    if auth.action == "preview" {
        preview::watch_lobby(sock, &s, peer, auth).await;
        return;
    }
    let Some(room) = s.rooms.lock().await.get(&auth.code).cloned() else {
        return;
    };
    let (changes, layouts) = {
        let mut r = room.lock().await;
        let now = Instant::now();
        if !r.maintain(now) {
            return;
        }
        let Some(i) = r.authenticate(&auth.token, &peer) else {
            return;
        };
        r.connected(i, now);
        (r.changed.subscribe(), r.partner_updates[i].subscribe())
    };
    stream_table(sock, &room, &peer, &auth.token, changes, layouts).await;
    let mut r = room.lock().await;
    if let Some(i) = r.authenticate(&auth.token, &peer) {
        r.disconnected(i, Instant::now());
    }
}

async fn stream_table(
    mut sock: WebSocket,
    room: &Mutex<Room>,
    peer: &Peer,
    token: &str,
    mut changes: watch::Receiver<u64>,
    mut layouts: watch::Receiver<u64>,
) {
    let mut ping = tokio::time::interval(Duration::from_secs(5));
    let mut pong = Instant::now();
    let mut publish = true;
    loop {
        if publish {
            let data = {
                let r = room.lock().await;
                if r.store.as_ref().is_some_and(|s| s.failed()) {
                    return;
                }
                if r.closed_by_admin || r.idle_expired(Instant::now()) {
                    let (code, reason) = if r.closed_by_admin {
                        (4411, "closed")
                    } else {
                        (4410, "idle")
                    };
                    drop(r);
                    let _ = sock
                        .send(Message::Close(Some(CloseFrame {
                            code,
                            reason: reason.into(),
                        })))
                        .await;
                    return;
                }
                let Some(i) = r.authenticate(token, peer) else {
                    return;
                };
                changes.borrow_and_update();
                layouts.borrow_and_update();
                r.view(i).to_string()
            };
            if sock.send(Message::Text(data.into())).await.is_err() {
                return;
            }
            publish = false;
        }
        tokio::select! {
            res=changes.changed()=>if res.is_err(){return}else{publish=true},
            res=layouts.changed()=>if res.is_err(){return}else{publish=true},
            m=sock.recv()=> {
                match m {
                    Some(Ok(Message::Pong(_)|Message::Ping(_)))=>{},
                    Some(Ok(Message::Text(t))) if t=="ping"=>{
                        if sock.send(Message::Text("pong".into())).await.is_err(){return}
                    },
                    _=>return,
                }
                let mut r=room.lock().await;
                pong=Instant::now();
                if !r.maintain(pong){publish=true;continue}
                let Some(i)=r.authenticate(token,peer) else {return};
                r.seen(i,pong);
            },
            _=ping.tick()=>{
                if pong.elapsed()>=Duration::from_secs(15){return}
                if sock.send(Message::Ping(vec![].into())).await.is_err(){return}
            }
        }
    }
}

fn routes(
    platform: Option<Arc<str>>,
    outbox: Option<dock::Outbox>,
    (clients, dir): (updates::Clients, Option<std::path::PathBuf>),
    music: music::Tracks,
) -> std::io::Result<Router> {
    let mut state = Server {
        store: store::Store::from_env(platform.as_deref())?,
        clients,
        music,
        rooms: Default::default(),
        workers: Arc::new(Semaphore::new(4)),
        platform,
        outbox,
    };
    state.recover(dir.as_deref())?;
    if let Some(path) = dir {
        state.clients.watch(path, state.rooms.clone());
    }
    state.sweep();
    let router = Router::new()
        .route("/", get(updates::index))
        .route("/{name}", get(updates::original))
        .route("/ui/{id}/{name}", get(updates::released))
        .route("/media/report.mp3", get(music::report))
        .route("/media/table.mp3", get(music::table))
        .route(
            "/api/health",
            get(|| async { Json(json!({"version":env!("CARGO_PKG_VERSION")})) }),
        )
        .route("/api/platform/resume", get(presence::resume))
        .route("/api/platform/rooms", get(dock::rooms))
        .route("/api/platform/close", post(dock::close))
        .route("/api/platform/results", get(dock::results))
        .route("/api/platform/ack", post(dock::ack))
        .route("/api/{route}", post(api))
        .route("/ws", get(socket))
        .layer(DefaultBodyLimit::max(16384));
    let router = match state.store.clone() {
        Some(store) => router.layer(axum::middleware::from_fn_with_state(store, store::guard)),
        None => router,
    };
    Ok(router.layer(axum::middleware::map_response(|mut res:Response| async move{
            let h=res.headers_mut();
            h.insert(header::CACHE_CONTROL,"no-store".parse().unwrap());
            h.insert(header::X_FRAME_OPTIONS,"DENY".parse().unwrap());
            h.insert(header::X_CONTENT_TYPE_OPTIONS,"nosniff".parse().unwrap());
            h.insert(header::CONTENT_SECURITY_POLICY,"default-src 'self'; script-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'".parse().unwrap());
            res
        }))
        .with_state(state))
}
#[tokio::main]
async fn main() -> std::io::Result<()> {
    let mut args = std::env::args().skip(1);
    let mut addr = "127.0.0.1:8877".to_owned();
    while let Some(a) = args.next() {
        match a.as_str() {
            "--bind" => addr = args.next().expect("--bind HOST:PORT"),
            "--stage-ui" => {
                let (Some(dir), Some(id), None) = (args.next(), args.next(), args.next()) else {
                    return Err(std::io::Error::other(
                        "Expected --stage-ui DIRECTORY RELEASE",
                    ));
                };
                return updates::stage(dir.into(), id);
            }
            "-V" | "--version" => {
                println!("GuanDanLab {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            _ => {
                println!("guandanlab [--bind 127.0.0.1:8877] | --stage-ui DIRECTORY RELEASE");
                return Ok(());
            }
        }
    }
    let platform = presence::platform_key()?;
    let music = music::Tracks::from_env()?;
    let outbox = if platform.is_some() {
        Some(dock::Outbox::load(
            std::env::var_os("GUANDANLAB_RESULTS_DIR").map(Into::into),
        )?)
    } else {
        None
    };
    let listener = tokio::net::TcpListener::bind(addr).await?;
    if platform.is_some() && !listener.local_addr()?.ip().is_loopback() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "A platform server requires loopback binding",
        ));
    }
    let clients = updates::Clients::start(platform.is_some())?;
    let app = routes(platform, outbox, clients, music)?;
    println!("GuanDanLab http://{}/", listener.local_addr()?);
    axum::serve(listener, app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nine_high_reply_keeps_the_sevens_in_the_full_house() {
        // Both diamond sevens could join a straight flush. The club seven
        // belongs to the tens full, not the 5-9 straight already on the rack.
        for (inside, outside) in [(21, 75), (75, 21)] {
            let layout = vec![
                vec![49, 1, 5, 9, 13],
                vec![32, 39, 40, 47, 48],
                vec![33, 34, 2, 20, inside],
                vec![12, 18, outside, 25, 31],
                vec![52],
                vec![102],
            ];
            let lead = [4, 8, 14, 16, 23];
            let reply = [11, 67, 17, 22, 79];
            let mine: Vec<_> = layout.iter().flatten().copied().chain(lead).collect();
            let mut rest = (0..108).filter(|id| !mine.contains(id) && !reply.contains(id));
            let mut deck = vec![];
            for (i, id) in mine.iter().enumerate() {
                deck.push(*id);
                deck.push(
                    reply
                        .get(i)
                        .copied()
                        .unwrap_or_else(|| rest.next().unwrap()),
                );
                deck.extend(rest.by_ref().take(2));
            }
            let mut g = Game::new(deck, 2, 0);
            g.apply(0, "play", &lead, "straight", 7).unwrap();
            g.apply(1, "play", &reply, "straight", 8).unwrap();
            for seat in [2, 3] {
                g.apply(seat, "pass", &[], "", 0).unwrap();
            }
            let options = Decision::current(&g).grouped_advice(&g.events, &layout);
            let line = options
                .iter()
                .find(|line| {
                    line.advice
                        .play
                        .as_ref()
                        .is_some_and(|p| p.kind == "straight" && p.high == 9)
                })
                .unwrap();
            let p = line.advice.play.as_ref().unwrap();
            assert_eq!(p.cards, layout[3]);

            // The same layout can be produced with the manual grouping tool.
            let mut pinned = Decision::current(&g);
            pinned.pins = declared_locks(&pinned.hand, g.level, &layout, &[]);
            assert_eq!(pinned.pins.len(), layout.len());
            let manual = pinned.grouped_advice(&g.events, &[]);
            assert!(manual
                .iter()
                .any(|line| line.advice.play.as_ref() == Some(p)));

            let mut room = table();
            room.game = Some(g);
            room.act(
                0,
                &Command {
                    action: "play".into(),
                    kind: p.kind.clone(),
                    high: p.high,
                    cards: p.cards.clone(),
                    layout: layout.clone(),
                    ..Command::default()
                },
                false,
            )
            .unwrap();
            assert!(layout[2]
                .iter()
                .all(|id| room.game.as_ref().unwrap().hands[0].contains(id)));
            let decision = &room.decisions[0][0];
            assert_eq!(decision.actual.as_ref(), Some(p));
            assert_eq!(json!(decision.assessment), json!(line));
            assert!(room.advice[0][0]
                .iter()
                .any(|saved| json!(saved) == json!(line)));
        }
    }

    pub(super) fn table() -> Room {
        let mut r = Room::new(
            "TEST".into(),
            &Command {
                level: 2,
                ..Command::default()
            },
            10,
        );
        for i in 1..4 {
            r.players[i] = Some(Player::new(i.to_string(), None));
        }
        r.game = Some(Game::new((0..108).collect(), 2, 0));
        r.begin_turn();
        r
    }

    pub(super) fn settled(solo: bool) -> Room {
        let mut r = table();
        if solo {
            r.solo = true;
            r.players[1..].fill(None);
            r.fill_bots();
        }
        let g = r.game.as_mut().unwrap();
        g.hands = [vec![53], vec![25, 2, 9, 13, 21], vec![], vec![19, 73]];
        g.finish = vec![2];
        r.act(
            0,
            &Command {
                action: "play".into(),
                cards: vec![53],
                ..Command::default()
            },
            false,
        )
        .unwrap();
        r.update();
        r
    }

    #[test]
    fn ten_seconds_between_deals_do_not_depend_on_the_host_or_turn_limit() {
        let mut lobby = Room::new(
            "TEST".into(),
            &Command {
                level: 2,
                ..Default::default()
            },
            0,
        );
        assert!(lobby.deadline().is_none());
        lobby.advance_due(Instant::now() + BETWEEN_DEALS).unwrap();
        assert!(lobby.game.is_none());
        for solo in [true, false] {
            let mut r = settled(solo);
            let start = r.next_deal.as_ref().unwrap().since.unwrap();
            let end = start + Duration::from_secs(10);
            let req = Command {
                round: Some(1),
                seq: r.seq,
                ..Default::default()
            };
            r.set_seconds(0, start).unwrap();
            if !solo {
                r.connected(0, start);
                r.disconnected(0, start);
                assert!(r.prepare(1, &req).unwrap());
                r.update();
            }
            assert_eq!(r.deadline(), Some(end));
            let v = r.view(0);
            assert_eq!(v["phase"], "round_end");
            assert!(v["next_in_ms"].as_u64().is_some_and(|n| n <= 10_000));
            assert!(v["turn_ms"].is_null() && v["remaining_ms"].is_null());
            r.advance_due(end - Duration::from_nanos(1)).unwrap();
            assert_eq!(r.game.as_ref().unwrap().round, 1);
            let rev = r.seq;
            r.advance_due(end).unwrap();
            assert_eq!(r.seq, rev + 1);
            assert!(r.prepare(0, &req).is_err());
            let v = r.view(0);
            assert_eq!(v["round"], 2);
            assert!(matches!(v["phase"].as_str(), Some("tribute" | "play")));
            assert!(v["next_in_ms"].is_null() && v.get("ready").is_none());
            assert!(v.get("review").is_none() && v.get("end_hands").is_none());
            assert_eq!(r.ready, [false; 4]);
        }
    }

    #[test]
    fn solo_review_survives_disconnect_until_explicit_resume_or_early_deal() {
        let mut r = settled(true);
        let t = r.next_deal.as_ref().unwrap().since.unwrap();
        let mut req = Command {
            round: Some(1),
            paused: Some(true),
            ..Default::default()
        };
        r.connected(0, t);
        r.pause_solo(&req, t + Duration::from_secs(3)).unwrap();
        r.update();
        r.disconnected(0, t + Duration::from_secs(4));
        let resume = t + Duration::from_secs(90);
        r.maintain(resume);
        r.connected(0, resume);
        assert_eq!(r.view(0)["next_in_ms"], 7000);
        assert!(r.paused());
        assert_eq!(r.deadline(), None);
        r.advance_due(resume).unwrap();
        req.seq = r.seq;
        assert!(r.prepare(0, &req).is_err());
        req.paused = Some(false);
        r.pause_solo(&req, resume).unwrap();
        assert_eq!(r.deadline(), Some(resume + Duration::from_secs(7)));
        assert!(r.prepare(0, &req).unwrap());
        assert_eq!(r.game.as_ref().unwrap().round, 2);
        assert!(r.pause_solo(&req, resume).is_err());
    }

    #[tokio::test]
    async fn next_deal_is_broadcast_once_without_a_state_request() {
        let mut r = settled(false);
        let seq = r.seq;
        let mut observed = r.changed.subscribe();
        r.next_deal.as_mut().unwrap().since = Some(Instant::now() - BETWEEN_DEALS);
        let room = Arc::new(Mutex::new(r));
        run_clock(&room, observed.clone());
        tokio::time::timeout(Duration::from_secs(3), observed.changed())
            .await
            .unwrap()
            .unwrap();
        let mut r = room.lock().await;
        r.advance_due(Instant::now()).unwrap();
        assert_eq!(r.seq, seq + 1);
        assert_eq!(r.game.as_ref().unwrap().round, 2);
    }

    fn expire(r: &mut Room) {
        let clock = r.clock.as_mut().unwrap();
        clock.since = Some(Instant::now() - clock.effective_limit().unwrap());
        r.advance_due(Instant::now()).unwrap();
    }

    fn delegate(r: &mut Room, me: usize, enabled: bool, at: Instant) {
        let cmd = Command {
            enabled: Some(enabled),
            seq: r.seq,
            round: Some(r.game.as_ref().unwrap().round),
            ..Default::default()
        };
        assert!(r.set_autoplay(me, &cmd, at).unwrap());
        r.update();
    }

    #[test]
    fn finished_seats_only_follow_their_own_partner_until_settlement() {
        let mut r = table();
        r.game.as_mut().unwrap().hands = [vec![4], vec![8], vec![12, 20], vec![16, 24]];
        let play = |room: &mut Room, seat, card| {
            let command = Command {
                action: "play".into(),
                cards: vec![card],
                ..Default::default()
            };
            room.act(seat, &command, false).unwrap();
            room.update();
        };
        assert!(r.view(0).get("partner_view").is_none());
        play(&mut r, 0, 4);
        let first = r.view(0);
        assert_eq!(first["me"], 0);
        assert_eq!(first["hand"], json!([]));
        assert_eq!(first["counts"], json!([0, null, null, null]));
        assert_eq!(first["partner_view"], json!({"seat":2,"hand":[12,20]}));
        for seat in 1..4 {
            assert!(r.view(seat).get("partner_view").is_none());
        }
        play(&mut r, 1, 8);
        assert_eq!(
            r.joined(1)["state"]["partner_view"],
            json!({"seat":3,"hand":[16,24]})
        );
        delegate(&mut r, 2, true, Instant::now());
        assert_eq!(
            r.view(0)["partner_view"]["groups"],
            r.view(2)["autoplay_groups"]
        );
        assert!(r.view(1)["partner_view"].get("groups").is_none());
        delegate(&mut r, 2, false, Instant::now());
        play(&mut r, 2, 12);
        play(&mut r, 3, 16);
        assert_eq!(r.view(0)["partner_view"], json!({"seat":2,"hand":[20]}));
        assert_eq!(r.view(1)["partner_view"], json!({"seat":3,"hand":[24]}));
        assert!(r.view(2).get("partner_view").is_none());
        assert!(r.view(3).get("partner_view").is_none());
        play(&mut r, 2, 20);
        assert_eq!(r.view(0)["phase"], "round_end");
        for seat in 0..4 {
            assert!(r.view(seat).get("partner_view").is_none());
        }
        r.deal_next().unwrap();
        assert_eq!(r.view(0)["round"], 2);
        assert!(r.view(0).get("partner_view").is_none());
    }

    #[tokio::test]
    async fn watching_does_not_grant_partner_actions_or_hints() {
        let mut r = table();
        let g = r.game.as_mut().unwrap();
        g.hands = [vec![4], vec![8], vec![12, 20], vec![16, 24]];
        g.apply(0, "play", &[4], "", 0).unwrap();
        g.apply(1, "play", &[8], "", 0).unwrap();
        assert_eq!(g.turn, 2);
        r.begin_turn();
        for (seat, player) in r.players.iter_mut().enumerate() {
            player.as_mut().unwrap().id = Some(format!("player{seat}"));
        }
        let code = r.code.clone();
        let seq = r.seq;
        let tokens = r
            .players
            .each_ref()
            .map(|p| p.as_ref().unwrap().token.clone());
        let server = Server {
            store: None,
            rooms: Default::default(),
            clients: Default::default(),
            workers: Arc::new(Semaphore::new(1)),
            platform: Some("local-test".into()),
            outbox: None,
            music: Default::default(),
        };
        server
            .rooms
            .lock()
            .await
            .insert(code.clone(), Arc::new(Mutex::new(r)));
        let request = |path: &str, seat: usize, token: usize| {
            let mut headers = HeaderMap::new();
            headers.insert("x-platform-key", "local-test".parse().unwrap());
            headers.insert("x-platform-user", format!("player{seat}").parse().unwrap());
            let req = Command {
                seq,
                code: code.clone(),
                token: tokens[token].clone(),
                seat: Some(2),
                round: Some(1),
                layout: vec![vec![12, 20]],
                action: "play".into(),
                cards: vec![12],
                ..Default::default()
            };
            api(State(server.clone()), Path(path.into()), headers, Json(req))
        };
        let view = request("state", 0, 0).await.unwrap();
        assert_eq!(view["partner_view"], json!({"seat":2,"hand":[12,20]}));
        assert!(view.get("can_beat").is_none());
        assert!(request("state", 3, 0).await.is_err());
        assert!(request("hint", 0, 0).await.is_err());
        assert!(request("act", 0, 0).await.is_err());
        assert!(request("act", 0, 2).await.is_err());
        assert!(request("partner-layout", 0, 2).await.is_err());
        assert!(request("partner-layout", 0, 0).await.is_err());
        assert_eq!(
            request("partner-layout", 2, 2).await.unwrap().0,
            json!({"ok":true})
        );
        let after = request("state", 0, 0).await.unwrap();
        assert_eq!(after["partner_view"]["layout"], json!([[12, 20]]));
        assert_eq!(after["seq"], seq);
        assert!(request("state", 1, 1).await.unwrap()["partner_view"]
            .get("layout")
            .is_none());
        let next = request("act", 2, 2).await.unwrap();
        assert_eq!(next["seq"], seq + 1);
        assert_eq!(next["hand"], json!([20]));
        assert!(next.get("partner_view").is_none());
        assert!(request("state", 0, 0).await.unwrap()["partner_view"]
            .get("layout")
            .is_none());
        assert_eq!(
            request("state", 0, 0).await.unwrap()["partner_view"]["hand"],
            json!([20])
        );
    }

    #[test]
    fn watching_a_bot_uses_only_its_complete_actual_continuation() {
        let mut r = table();
        r.remove(2);
        let g = r.game.as_mut().unwrap();
        g.hands = [vec![36], vec![8, 40], vec![4, 20], vec![16, 24]];
        g.turn = 2;
        g.leader = 2;
        let ordinary = bot_choice(g);
        let (_, groups) = delegated_play(&Decision::current(g).view(&g.events)).unwrap();
        r.begin_turn();
        expire(&mut r);
        let g = r.game.as_ref().unwrap();
        assert_eq!(g.events[0].play.as_ref().unwrap().cards, ordinary.cards);
        assert!(!groups.is_empty());
        assert!(r.view(0).get("partner_view").is_none());
        let pass = Command {
            action: "pass".into(),
            ..Default::default()
        };
        r.act(3, &pass, false).unwrap();
        let last = Command {
            action: "play".into(),
            cards: vec![36],
            ..Default::default()
        };
        r.act(0, &last, false).unwrap();
        assert_eq!(r.view(0)["partner_view"]["groups"], json!(groups));
        delegate(&mut r, 1, true, Instant::now());
        assert_eq!(r.view(0)["partner_view"]["groups"], json!(groups));
        r.autoplay_groups[2] = resolve(&[53], 2);
        assert!(r.view(0)["partner_view"].get("groups").is_none());
        r.autoplay_groups[2].clear();
        assert!(r.view(0)["partner_view"].get("groups").is_none());
    }

    #[test]
    fn only_an_automatic_opening_waits_for_the_public_jokers() {
        let mut r = table();
        r.pace = 150;
        let g = r.game.as_mut().unwrap();
        g.phase = "round_end".into();
        g.finish = vec![0, 2];
        g.next_round((0..108).collect()).unwrap();
        assert_eq!(g.events[0].jokers, Some([1, 3]));
        r.begin_turn();
        assert_eq!(
            r.clock.as_ref().unwrap().effective_limit(),
            Some(Duration::from_secs(10))
        );
        let start = r.clock.as_ref().unwrap().since.unwrap();
        delegate(&mut r, 0, true, start);
        assert_eq!(
            r.clock.as_ref().unwrap().effective_limit(),
            Some(Duration::from_millis(1200))
        );
        delegate(&mut r, 0, false, start);
        assert_eq!(
            r.clock.as_ref().unwrap().effective_limit(),
            Some(Duration::from_secs(10))
        );
        r.remove(0);
        r.begin_turn();
        assert_eq!(
            r.clock.as_ref().unwrap().effective_limit(),
            Some(Duration::from_millis(1200))
        );
        expire(&mut r);
        assert_eq!(r.game.as_ref().unwrap().events[1].action, "play");
        assert_eq!(r.automatic_delay(), Duration::from_millis(150));
    }

    #[test]
    fn taking_control_back_keeps_the_original_deadline() {
        let mut r = table();
        let start = r.clock.as_ref().unwrap().since.unwrap();
        let end = r.deadline().unwrap();
        let at = start + Duration::from_secs(8);
        delegate(&mut r, 0, true, at);
        assert_eq!(r.deadline(), Some(at + Duration::from_millis(r.pace)));
        delegate(&mut r, 0, false, at + Duration::from_millis(600));
        assert_eq!(r.deadline(), Some(end));
        delegate(&mut r, 0, true, end - Duration::from_millis(50));
        assert_eq!(r.deadline(), Some(end));
        r.advance_due(end).unwrap();
        let e = &r.game.as_ref().unwrap().events[0];
        assert!(e.autoplay && !e.timeout && e.action == "play");
        assert!(r.decisions[0][0].autoplay && !r.decisions[0][0].timeout);
    }

    #[test]
    fn delegated_response_can_win_and_reveals_the_actual_unplayed_cards() {
        for (level, phase) in [(2, "round_end"), (14, "match_end")] {
            let mut r = table();
            let mut g = Game::new((0..108).collect(), level, 0);
            g.hands = [vec![4, 48], vec![53], vec![19, 73], vec![]];
            g.finish = vec![3];
            g.apply(0, "play", &[4], "", 0).unwrap();
            r.game = Some(g);
            r.begin_turn();
            delegate(&mut r, 1, true, Instant::now());
            assert!(r.view(0).get("end_hands").is_none());
            assert!(r.view(0).get("end_groups").is_none());
            expire(&mut r);
            for me in 0..4 {
                let v = r.view(me);
                assert_eq!(v["phase"], phase);
                assert!(v.get("partner_view").is_none());
                assert_eq!(v["events"][1]["play"]["cards"], json!([53]));
                assert_eq!(v["events"][1]["autoplay"], true);
                assert!(v["events"][1].get("timeout").is_none());
                assert_eq!(v["end_hands"], json!([[48], [], [19, 73], []]));
                assert_eq!(v["end_groups"][0][0]["cards"], json!([48]));
                assert_eq!(v["end_groups"][1], json!([]));
                assert_eq!(v["end_groups"][2][0]["kind"], "pair");
                assert_eq!(v["end_groups"][3], json!([]));
                assert_eq!(
                    v["autoplay"],
                    json!([false, phase == "round_end", false, false])
                );
                assert_eq!(v.get("ready").is_some(), phase == "round_end");
            }
            assert_eq!(r.view(1)["review"][0]["autoplay"], true);
            assert_eq!(r.deadline().is_some(), phase == "round_end");
            assert_eq!(r.view(1)["next_in_ms"].is_null(), phase == "match_end");
        }
    }

    #[test]
    fn final_groups_retain_wild_declarations_and_survive_repeated_ready_requests() {
        let mut r = table();
        let mut g = Game::new((0..108).collect(), 2, 0);
        // The heart two fits between the five and seven of diamonds.
        g.hands = [vec![53], vec![25, 2, 9, 13, 21], vec![], vec![19, 73]];
        g.finish = vec![2];
        r.game = Some(g);
        r.act(
            0,
            &Command {
                action: "play".into(),
                cards: vec![53],
                ..Command::default()
            },
            false,
        )
        .unwrap();
        r.update();
        let result = r.view(1);
        assert_eq!(result["end_hands"][1], json!([25, 2, 9, 13, 21]));
        assert_eq!(
            result["end_groups"][1],
            json!([{"kind":"flush", "high":8, "cards":[9,13,2,21,25], "wild_as":["6D"]}])
        );
        let cache = r.end_groups[1].as_ptr();
        let req = Command {
            round: Some(1),
            seq: r.seq,
            ..Command::default()
        };
        for i in 0..3 {
            assert!(r.prepare(i, &req).unwrap());
            r.update();
            assert!(!r.prepare(i, &req).unwrap());
            assert_eq!(r.view(i)["end_groups"], result["end_groups"]);
            assert_eq!(r.end_groups[1].as_ptr(), cache);
        }
        assert!(r.prepare(3, &req).unwrap());
        assert!(r.end_groups.iter().all(Vec::is_empty));
        assert!(r.view(0).get("end_groups").is_none());
    }

    #[test]
    fn double_exchange_preserves_who_delegated_each_private_choice() {
        let mut r = table();
        let g = r.game.as_mut().unwrap();
        g.phase = "round_end".into();
        g.finish = vec![1, 3];
        g.next_round((0..108).collect()).unwrap();
        r.begin_turn();
        for (step, phase) in ["tribute", "return"].into_iter().enumerate() {
            let first = r.game.as_ref().unwrap().turn;
            delegate(&mut r, first, true, Instant::now());
            expire(&mut r);
            delegate(&mut r, first, false, Instant::now());
            for me in 0..4 {
                let v = r.view(me);
                assert_eq!(v["phase"], phase);
                assert_eq!(v["events"].as_array().unwrap().len(), 2 * step);
                assert!(v.get("end_hands").is_none());
                assert!(v.get("pending_autoplay").is_none());
            }
            let g = r.game.as_ref().unwrap();
            r.act(g.turn, &bot_choice(g), false).unwrap();
            let events = &r.game.as_ref().unwrap().events[2 * step..];
            assert!(events[0].autoplay && !events[1].autoplay);
            assert!(events.iter().all(|e| !e.timeout));
        }
        assert_eq!(r.game.as_ref().unwrap().phase, "play");
        assert_eq!(r.pending_autoplay, [false; 4]);
    }

    #[test]
    fn each_seat_sees_its_own_count_and_only_reports_available_at_the_time() {
        let mut r = table();
        r.game.as_mut().unwrap().hands[0].truncate(11);
        r.act(
            0,
            &Command {
                action: "play".into(),
                cards: vec![4],
                ..Command::default()
            },
            false,
        )
        .unwrap();
        let before = json!(r.decisions[0][0]);
        assert_eq!(before["counts"], json!([11, null, null, null]));
        assert_eq!(before["reports"], json!([null, null, null, null]));
        assert!(before.get("tracked_counts").is_none());

        for me in 0..4 {
            let view = r.view(me);
            assert_eq!(view["events"][0]["report"], 10);
            assert_eq!(view["reports"], json!([10, null, null, null]));
            for seat in 0..4 {
                if seat == me {
                    assert_eq!(view["counts"][seat], if me == 0 { 10 } else { 27 });
                } else {
                    assert!(view["counts"][seat].is_null());
                }
            }
        }
        expire(&mut r);
        let after = json!(r.decisions[1][0]);
        assert_eq!(after["counts"], json!([null, 27, null, null]));
        assert_eq!(after["reports"], json!([10, null, null, null]));
        assert!(r.view(1)["events"][1].get("report").is_none());
    }

    #[test]
    fn pause_preserves_exact_budget_and_no_op_updates_do_not_extend_it() {
        let mut r = table();
        let t = r.clock.as_ref().unwrap().since.unwrap();
        let deadline = r.deadline().unwrap();
        r.update();
        r.set_seconds(10, t + Duration::from_secs(4)).unwrap();
        assert!(r.set_seconds(5, t + Duration::from_secs(6)).is_err());
        assert_eq!(r.deadline(), Some(deadline));
        r.clock
            .as_mut()
            .unwrap()
            .pause(true, t + Duration::from_secs(7));
        assert!(r.deadline().is_none());
        let resume = t + Duration::from_secs(60);
        r.advance_due(resume).unwrap();
        assert!(r.game.as_ref().unwrap().events.is_empty());
        assert_eq!(r.view(0)["remaining_ms"], 3000);
        r.clock.as_mut().unwrap().pause(false, resume);
        assert_eq!(r.deadline(), Some(resume + Duration::from_secs(3)));
    }

    #[test]
    fn a_deadline_commits_once_and_never_raises_an_existing_play() {
        let mut r = table();
        r.advance_due(r.deadline().unwrap() - Duration::from_nanos(1))
            .unwrap();
        assert_eq!(r.seq, 1);
        expire(&mut r);
        // Rechecking the new clock cannot commit a second move.
        r.advance_due(Instant::now()).unwrap();
        assert_eq!(r.seq, 2);
        assert!(r.decisions[0][0].timeout && r.decisions[0][0].actual.is_some());
        assert!(r.game.as_ref().unwrap().events[0].timeout);
        expire(&mut r);
        let e = &r.game.as_ref().unwrap().events[1];
        assert_eq!(e.action, "pass");
        assert!(e.timeout && r.decisions[1][0].timeout && r.decisions[1][0].actual.is_none());
        assert!(r.view(1).get("review").is_none());
        r.act(
            2,
            &Command {
                action: "pass".into(),
                ..Command::default()
            },
            false,
        )
        .unwrap();
        assert!(!r.game.as_ref().unwrap().events[2].timeout);
    }

    #[test]
    fn tribute_timeouts_stay_private_until_the_second_player_selects() {
        let mut r = table();
        // Both big jokers land with winners 1 and 3, so no resistance.
        let g = r.game.as_mut().unwrap();
        g.phase = "round_end".into();
        g.finish = vec![1, 3];
        g.next_round((0..108).collect()).unwrap();
        r.begin_turn();
        for (step, phase) in ["tribute", "return"].into_iter().enumerate() {
            let count = 2 * step;
            let first = r.game.as_ref().unwrap().turn;
            expire(&mut r);
            for observer in 0..4 {
                let view = r.view(observer);
                assert_eq!(view["events"].as_array().unwrap().len(), count);
                assert_eq!(view["phase"], phase);
                assert!(view.get("pending_timeout").is_none());
            }
            let g = r.game.as_ref().unwrap();
            r.act(g.turn, &bot_choice(g), false).unwrap();
            let events = &r.game.as_ref().unwrap().events[count..];
            assert_eq!(events.len(), 2);
            assert_eq!(events[0].seat, first);
            assert!(events[0].timeout && !events[1].timeout);
        }
        assert_eq!(r.game.as_ref().unwrap().phase, "play");
        assert_eq!(r.pending_timeout, [false; 4]);
    }

    #[tokio::test]
    async fn offline_turn_advances_without_a_state_request() {
        let mut r = table();
        r.clock.as_mut().unwrap().limit = Some(Duration::from_millis(30));
        let mut observed = r.changed.subscribe();
        let room = Arc::new(Mutex::new(r));
        run_clock(&room, observed.clone());
        tokio::time::timeout(Duration::from_secs(3), observed.changed())
            .await
            .unwrap()
            .unwrap();
        let r = room.lock().await;
        assert_eq!(r.seq, 2);
        assert!(r.game.as_ref().unwrap().events[0].timeout);
    }
}
