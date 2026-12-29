mod review;
use axum::{
    extract::{
        ws::{Message, WebSocket},
        DefaultBodyLimit, Path, State, WebSocketUpgrade,
    },
    http::{header, HeaderMap, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use guandanlab::{
    ai::{
        assess_with_pins, declared_locks, exchange, remaining, suggest, suggest_with_pins, Advice,
        View,
    },
    arrange::arrange_declared,
    cards::{beats, moves, resolve, Play},
    game::{Event, Game},
};
use rand::{seq::SliceRandom, Rng};
use review::Line;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::{watch, Mutex, Semaphore};

type Rooms = Arc<Mutex<HashMap<String, Arc<Mutex<Room>>>>>;
type Reply = Result<Json<Value>, (StatusCode, Json<Value>)>;
const BOTS: [&str; 4] = ["松子", "小满", "青禾", "阿澈"];
const TTL: Duration = Duration::from_secs(6 * 3600);

#[derive(Clone)]
struct Server {
    rooms: Rooms,
    workers: Arc<Semaphore>,
}

#[derive(Clone)]
struct Player {
    name: String,
    token: String,
}

#[derive(Serialize, Clone)]
struct Decision {
    hand: Vec<u8>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pins: Vec<Play>,
    level: u8,
    levels: [u8; 2],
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
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    timeout: bool,
}
impl Decision {
    fn current(game: &Game) -> Self {
        Self {
            hand: game.hands[game.turn].clone(),
            pins: Vec::new(),
            level: game.level,
            levels: game.levels,
            seat: game.turn,
            leader: game.leader,
            counts: private_counts(game, game.turn),
            reports: game.reports,
            tracked_counts: public_tally(&game.events),
            top: game.top.clone(),
            played: game
                .events
                .iter()
                .filter(|e| e.action == "play")
                .filter_map(|e| e.play.as_ref())
                .flat_map(|p| p.cards.iter().copied())
                .collect(),
            actual: None,
            assessment: None,
            trick: 0,
            index: game.events.len(),
            timeout: false,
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
            leader: self.leader,
            counts: self.tracked_counts,
            top: self.top.as_ref(),
            played: &self.played,
            history: &events[..self.index],
        }
    }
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
struct TurnClock {
    since: Option<Instant>,
    spent: Duration,
    limit: Option<Duration>,
}
impl TurnClock {
    fn elapsed(&self, now: Instant) -> Duration {
        self.spent
            + self
                .since
                .map_or(Duration::ZERO, |t| now.saturating_duration_since(t))
    }
    fn deadline(&self) -> Option<Instant> {
        Some(self.since? + self.limit?.saturating_sub(self.spent))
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
        _ => Err("请选择不限时或 5 到 180 秒"),
    }
}
struct Room {
    code: String,
    owner: usize,
    players: [Option<Player>; 4],
    level: u8,
    game: Option<Game>,
    decisions: [Vec<Decision>; 4],
    advice: [Vec<Vec<Line>>; 4],
    trick: usize,
    solo: bool,
    seq: u64,
    changed: watch::Sender<u64>,
    touched: Instant,
    pace: u64,
    seconds: u64,
    clock: Option<TurnClock>,
    // A first double-tribute choice is not public until the second one arrives.
    pending_timeout: [bool; 4],
}
impl Room {
    fn seat(&self, token: &str) -> Option<usize> {
        self.players
            .iter()
            .position(|p| p.as_ref().is_some_and(|u| u.token == token))
    }
    fn new(code: String, req: &Command, seconds: u64) -> Self {
        let mut r = Self {
            code,
            owner: 0,
            players: Default::default(),
            level: req.level,
            game: None,
            decisions: Default::default(),
            advice: Default::default(),
            trick: 0,
            solo: req.solo,
            seq: 1,
            changed: watch::channel(1).0,
            touched: Instant::now(),
            pace: delay(req.pace),
            seconds,
            clock: None,
            pending_timeout: [false; 4],
        };
        r.players[0] = Some(Player {
            name: clean(&req.name),
            token: secret(),
        });
        if req.solo {
            r.start();
        }
        r
    }
    fn start(&mut self) {
        self.game = Some(Game::new(
            deck(),
            self.level,
            if self.solo {
                0
            } else {
                rand::rng().random_range(0..4)
            },
        ));
        self.begin_turn();
    }
    fn begin_turn(&mut self) {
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
                    Some(Duration::from_millis(self.pace))
                },
            });
    }
    fn paused(&self) -> bool {
        self.clock.as_ref().is_some_and(|c| c.since.is_none())
    }
    fn set_seconds(&mut self, seconds: u64, now: Instant) -> Result<(), &'static str> {
        let seconds = valid_limit(seconds)?;
        if let Some(clock) = &mut self.clock {
            let g = self.game.as_ref().expect("clock requires an active game");
            if self.players[g.turn].is_some() {
                let limit = human_limit(seconds);
                if clock.limit.is_none() && limit.is_some() {
                    clock.spent = Duration::ZERO;
                    clock.since = clock.since.map(|_| now);
                } else if limit.is_some_and(|budget| clock.elapsed(now) >= budget) {
                    return Err("本轮已超过所选时限，请下一轮再设置");
                }
                clock.limit = limit;
            }
        }
        self.seconds = seconds;
        Ok(())
    }
    fn update(&mut self) {
        self.seq += 1;
        self.touched = Instant::now();
        self.changed.send_replace(self.seq);
    }
    fn view(&self, me: usize) -> Value {
        let names: Vec<_> = self
            .players
            .iter()
            .enumerate()
            .map(|(i, p)| {
                p.as_ref()
                    .map(|u| u.name.as_str())
                    .unwrap_or(if self.game.is_some() { BOTS[i] } else { "" })
            })
            .collect();
        let humans: Vec<_> = self.players.iter().map(Option::is_some).collect();
        let elapsed_ms = self
            .clock
            .as_ref()
            .map_or(0, |c| c.elapsed(Instant::now()).as_millis());
        let turn_ms = self
            .clock
            .as_ref()
            .and_then(|c| c.limit)
            .map(|d| d.as_millis());
        let mut v = json!({"code":self.code,"seq":self.seq,"owner":self.owner,"me":me,"names":names,
            "seconds":self.seconds,"paused":self.paused(),"elapsed_ms":elapsed_ms,
            "turn_ms":turn_ms,"remaining_ms":turn_ms.map(|ms|ms.saturating_sub(elapsed_ms)),
            "humans":humans,"level":self.level,"solo":self.solo,"phase":"lobby","pace":self.pace});
        if let Some(g) = &self.game {
            let end = g.phase.ends_with("_end");
            let opt = if g.turn == me && matches!(&*g.phase, "tribute" | "return") {
                g.exchange_options()
            } else {
                vec![]
            };
            let mut data = json!({"hand":g.hands[me],"counts":private_counts(g, me),"reports":g.reports,
                "levels":g.levels,"level":g.level,
                "round":g.round,"phase":g.phase,"turn":g.turn,"top":g.top,"leader":g.leader,
                "finish":g.finish,"winner":g.winner,"events":g.events,"options":opt,"trick":self.trick});
            v.as_object_mut()
                .unwrap()
                .append(data.as_object_mut().unwrap());
            if g.phase == "play" && g.turn == me {
                if let Some(top) = &g.top {
                    v["can_beat"] =
                        json!(moves(&g.hands[me], g.level).iter().any(|p| beats(p, top)));
                }
            }
            if end {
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
        if self.paused() {
            return Err("请先继续牌局".into());
        }
        let g = self.game.as_mut().ok_or("尚未开局")?;
        if me != g.turn || g.phase.ends_with("_end") {
            return Err("还没轮到你".into());
        }
        let mut step =
            (g.phase == "play" && self.players[me].is_some()).then(|| Decision::current(g));
        let lead = g.phase == "play" && g.top.is_none();
        let start = g.events.len();
        g.apply(me, &r.action, &r.cards, &r.kind, r.high)?;
        self.pending_timeout[me] = timeout;
        for e in &mut g.events[start..] {
            e.timeout = std::mem::take(&mut self.pending_timeout[e.seat]);
        }
        if lead {
            self.trick = start;
        }
        if let Some(d) = step.as_mut() {
            d.actual = g.events.get(d.index).and_then(|e| e.play.clone());
            d.timeout = timeout;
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
        self.begin_turn();
        Ok(())
    }
    fn deadline(&self) -> Option<Instant> {
        self.clock.as_ref()?.deadline()
    }
    // Called under the same room lock for the timer and all incoming commands.
    // An HTTP request arriving late cannot sneak in ahead of a delayed wake-up.
    fn advance_due(&mut self, now: Instant) -> Result<(), String> {
        if self.deadline().is_none_or(|deadline| now < deadline) {
            return Ok(());
        }
        let g = self
            .game
            .as_ref()
            .expect("deadline requires an active game");
        let seat = g.turn;
        let timeout = self.players[seat].is_some();
        let action = if timeout && g.phase == "play" && g.top.is_some() {
            Command {
                action: "pass".into(),
                ..Command::default()
            }
        } else {
            bot_choice(g)
        };
        self.act(seat, &action, timeout)?;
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
    code: String,
    token: String,
    seq: u64,
    name: String,
    solo: bool,
    level: u8,
    seat: Option<usize>,
    offset: Option<usize>,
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
    counts: [usize; 4],
    seconds: Option<u64>,
    paused: Option<bool>,
}

fn bot_choice(g: &Game) -> Command {
    if g.phase != "play" {
        let options = g.exchange_options();
        let selected = exchange(&g.hands[g.turn], g.level, &options);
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
    match choice.play {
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
                if r.players.iter().all(Option::is_none) {
                    return;
                }
                if let Err(e) = r.advance_due(Instant::now()) {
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

fn valid_arrangement(req: &Command) -> bool {
    if req.locked.len() > 27
        || req.played.len() > 108
        || req.locked.iter().any(|g| !(1..=10).contains(&g.len()))
        || req.cards.len() + req.locked.iter().map(Vec::len).sum::<usize>() > 27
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
    if req.exchanges.len() > 4 {
        return Err("进还贡记录过多".into());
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
                return Err("进还贡记录无效".into());
            }
            Ok(Event {
                seat: *seat,
                action: action.clone(),
                play: resolve(&[*id], req.level).into_iter().next(),
                to: Some(*to),
                report: None,
                timeout: false,
            })
        })
        .collect()
}
fn valid_hand(cards: &[u8], level: u8) -> bool {
    (2..=14).contains(&level) && (1..=27).contains(&cards.len()) && distinct_cards(cards.iter())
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
        return Err(err("请从牌桌所在的网址操作"));
    }
    if matches!(path.as_str(), "resolve" | "arrange" | "pick" | "remaining") {
        if !(valid_hand(&req.cards, req.level)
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
        if !valid_arrangement(&req) {
            return Err(err("手牌、锁定组和已出牌有重复或无效的牌"));
        }
        if path == "pick"
            && !matches!(
                req.kind.as_str(),
                "single" | "pair" | "triple" | "full" | "straight" | "tube" | "plate"
            )
        {
            return Err(err("请选择普通跟牌牌型"));
        }
        if path == "remaining"
            && (req.seat.is_none_or(|i| {
                i >= 4
                    || req.counts[i]
                        != req.cards.len() + req.locked.iter().map(Vec::len).sum::<usize>()
            }) || req.counts.iter().any(|&n| n > 27)
                || req.counts.iter().sum::<usize>() + req.played.len() != 108)
        {
            return Err(err("余牌张数与已出牌不符"));
        }
        let permit = s
            .workers
            .clone()
            .try_acquire_owned()
            .map_err(|_| err("正在理牌，稍后再试"))?;
        let res = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            match path.as_str() {
                "remaining" => {
                    let history = exchange_history(&req)?;
                    let mut hand = req.cards;
                    hand.extend(req.locked.iter().flatten());
                    let mut plan = remaining(
                        &hand,
                        req.level,
                        &req.played,
                        req.seat.unwrap(),
                        req.counts,
                        &history,
                    );
                    let seat = req.seat.unwrap();
                    let view = View {
                        hand: &hand,
                        level: req.level,
                        levels: [req.level; 2],
                        seat,
                        leader: seat,
                        played: &req.played,
                        counts: req.counts,
                        top: None,
                        history: &history,
                    };
                    let pins = declared_locks(&hand, req.level, &req.locked, &req.declarations);
                    if pins.len() != req.locked.len()
                        || (!req.declarations.is_empty() && req.declarations.len() != pins.len())
                    {
                        return Err("锁定牌组与牌型不符".to_owned());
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
        .map_err(|_| err("计算失败"))?
        .map_err(err)?;
        return Ok(Json(res));
    }
    if path == "deal" {
        return Ok(Json(json!(&deck()[..27])));
    }
    if path == "create" {
        if !(2..=14).contains(&req.level) {
            return Err(err("级牌应为 2 到 A"));
        }
        let seconds =
            valid_limit(req.seconds.unwrap_or(if req.solo { 0 } else { 30 })).map_err(err)?;
        let mut rooms = s.rooms.lock().await;
        rooms.retain(|_, room| {
            room.try_lock()
                .map(|r| r.touched.elapsed() < TTL)
                .unwrap_or(true)
        });
        if rooms.len() >= 512 {
            return Err(err("暂时没有空桌"));
        }
        let mut key = code();
        while rooms.contains_key(&key) {
            key = code()
        }
        let r = Room::new(key.clone(), &req, seconds);
        let res = r.joined(0);
        let changes = r.changed.subscribe();
        let room = Arc::new(Mutex::new(r));
        run_clock(&room, changes);
        rooms.insert(key, room);
        return Ok(res);
    }
    let key = req.code.to_ascii_uppercase();
    let room = s
        .rooms
        .lock()
        .await
        .get(&key)
        .cloned()
        .ok_or_else(|| err("房间不存在或已结束"))?;
    let mut r = room.lock().await;
    if path == "join" {
        if r.solo || r.game.is_some() {
            return Err(err("牌局已经开始"));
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
                [2, 1, 3]
                    .into_iter()
                    .map(|d| (d + r.owner) % 4)
                    .find(|&i| r.players[i].is_none())
            })
            .filter(|&i| i < 4 && r.players[i].is_none())
            .ok_or_else(|| err("座位已有人"))?;
        r.players[index] = Some(Player {
            name: clean(&req.name),
            token: secret(),
        });
        r.update();
        return Ok(r.joined(index));
    }
    let me = r.seat(&req.token).ok_or_else(|| err("座位已失效"))?;
    let now = Instant::now();
    r.advance_due(now).map_err(err)?;
    if path == "state" {
        return Ok(Json(r.view(me)));
    }
    if path == "leave" {
        r.players[me] = None;
        if r.game.as_ref().is_some_and(|g| g.turn == me) {
            r.begin_turn();
        }
        if r.owner == me {
            if let Some(i) = r.players.iter().position(Option::is_some) {
                r.owner = i
            } else {
                r.update();
                drop(r);
                s.rooms.lock().await.remove(&key);
                return Ok(Json(json!({})));
            }
        }
    } else {
        if req.seq != r.seq {
            return Err((
                StatusCode::CONFLICT,
                Json(json!({"error":"牌局已更新，请再次选择"})),
            ));
        }
        match path.as_str() {
            "start" if r.owner == me && r.game.is_none() => r.start(),
            "next" if r.owner == me => {
                let g = r.game.as_mut().ok_or_else(|| err("尚未开局"))?;
                if g.phase != "round_end" {
                    return Err(err("本副尚未结束或比赛已完成"));
                }
                g.next_round(deck()).map_err(err)?;
                r.decisions = Default::default();
                r.advice = Default::default();
                r.trick = 0;
                r.begin_turn();
            }
            "pace" if r.owner == me => r.pace = delay(req.pace),
            "clock" if r.owner == me && (r.solo || r.game.is_none()) => {
                let seconds = req.seconds.ok_or_else(|| err("请选择出牌时限"))?;
                r.set_seconds(seconds, now).map_err(err)?;
            }
            "pause" if r.solo => {
                let paused = req.paused.ok_or_else(|| err("请选择暂停或继续"))?;
                r.clock
                    .as_mut()
                    .ok_or_else(|| err("当前没有进行中的牌局"))?
                    .pause(paused, now);
            }
            "act" => {
                if req.cards.len() > 10 || req.cards.iter().any(|&id| id >= 108) {
                    return Err(err("牌张无效"));
                }
                r.act(me, &req, false).map_err(err)?
            }
            "hint" if r.solo && !r.paused() => {
                let g = r
                    .game
                    .as_ref()
                    .filter(|g| g.turn == me && g.phase == "play")
                    .ok_or_else(|| err("等待出牌"))?;
                let mut d = Decision::current(g);
                d.pins = declared_locks(&d.hand, d.level, &req.locked, &req.declarations);
                return Ok(Json(json!(d.grouped_advice(&g.events, &req.layout))));
            }
            "review" => {
                if !r.game.as_ref().is_some_and(|g| g.phase.ends_with("_end")) {
                    return Err(err("本副尚未结束"));
                }
                return Ok(Json(json!(r.advice[me])));
            }
            _ => return Err(err("当前不能这样操作")),
        }
    }
    r.update();
    Ok(Json(if path == "leave" {
        json!({})
    } else {
        r.view(me)
    }))
}
async fn socket(ws: WebSocketUpgrade, headers: HeaderMap, State(s): State<Server>) -> Response {
    if !origin_ok(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(4096)
        .on_upgrade(move |sock| subscribe(sock, s))
}
async fn subscribe(mut sock: WebSocket, s: Server) {
    let Ok(Some(Ok(Message::Text(msg)))) =
        tokio::time::timeout(Duration::from_secs(5), sock.recv()).await
    else {
        return;
    };
    let Ok(auth) = serde_json::from_str::<Command>(&msg) else {
        return;
    };
    let Some(room) = s.rooms.lock().await.get(&auth.code).cloned() else {
        return;
    };
    let mut changes = room.lock().await.changed.subscribe();
    loop {
        let data = {
            let r = room.lock().await;
            let Some(i) = r.seat(&auth.token) else { return };
            r.view(i).to_string()
        };
        if sock.send(Message::Text(data.into())).await.is_err() {
            return;
        }
        tokio::select! {
            res=changes.changed()=>if res.is_err(){return},
            m=sock.recv()=>if !matches!(m,Some(Ok(Message::Pong(_)|Message::Ping(_)))){return},
            _=tokio::time::sleep(Duration::from_secs(40))=>{
                if sock.send(Message::Ping(vec![].into())).await.is_err(){return}
            }
        }
    }
}

fn routes() -> Router {
    let state = Server {
        rooms: Default::default(),
        workers: Arc::new(Semaphore::new(4)),
    };
    Router::new()
        .route("/",get(||async {Html(include_str!("../web/index.html"))}))
        .route("/art.js",get(||async {([("content-type","text/javascript; charset=utf-8")],include_str!("../web/art.js"))}))
        .route("/hand.js",get(||async {([("content-type","text/javascript; charset=utf-8")],include_str!("../web/hand.js"))}))
        .route("/clock.js",get(||async {([("content-type","text/javascript; charset=utf-8")],include_str!("../web/clock.js"))}))
        .route("/app.js",get(||async {([("content-type","text/javascript; charset=utf-8")],include_str!("../web/app.js"))}))
        .route("/strategy.js",get(||async {([("content-type","text/javascript; charset=utf-8")],include_str!("../web/strategy.js"))}))
        .route("/style.css",get(||async {([("content-type","text/css; charset=utf-8")],include_str!("../web/style.css"))}))
        .route("/api/health",get(||async{Json(json!({"version":env!("CARGO_PKG_VERSION")}))}))
        .route("/api/{route}",post(api))
        .route("/ws",get(socket))
        .layer(DefaultBodyLimit::max(16384))
        .layer(axum::middleware::map_response(|mut res:Response| async move{
            let h=res.headers_mut();
            h.insert(header::CACHE_CONTROL,"no-store".parse().unwrap());
            h.insert(header::X_FRAME_OPTIONS,"DENY".parse().unwrap());
            h.insert(header::X_CONTENT_TYPE_OPTIONS,"nosniff".parse().unwrap());
            h.insert(header::CONTENT_SECURITY_POLICY,"default-src 'self'; script-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'".parse().unwrap());
            res
        }))
        .with_state(state)
}
#[tokio::main]
async fn main() -> std::io::Result<()> {
    let mut args = std::env::args().skip(1);
    let mut addr = "127.0.0.1:8877".to_owned();
    while let Some(a) = args.next() {
        match a.as_str() {
            "--bind" => addr = args.next().expect("--bind HOST:PORT"),
            "-V" | "--version" => {
                println!("GuanDanLab {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            _ => {
                println!("guandanlab [--bind 127.0.0.1:8877]");
                return Ok(());
            }
        }
    }
    let listener = tokio::net::TcpListener::bind(addr).await?;
    println!("GuanDanLab http://{}/", listener.local_addr()?);
    axum::serve(listener, routes()).await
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

    fn table() -> Room {
        let mut r = Room::new(
            "TEST".into(),
            &Command {
                level: 2,
                ..Command::default()
            },
            10,
        );
        for i in 1..4 {
            r.players[i] = Some(Player {
                name: i.to_string(),
                token: secret(),
            });
        }
        r.game = Some(Game::new((0..108).collect(), 2, 0));
        r.begin_turn();
        r
    }

    fn expire(r: &mut Room) {
        let clock = r.clock.as_mut().unwrap();
        clock.since = Some(Instant::now() - clock.limit.unwrap());
        r.advance_due(Instant::now()).unwrap();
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
