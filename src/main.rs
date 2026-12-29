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
    ai::{suggest, Advice, View},
    arrange::arrange,
    cards::{resolve, strength, Play},
    game::Game,
};
use rand::{seq::SliceRandom, Rng};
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
    level: u8,
    seat: usize,
    leader: usize,
    counts: [usize; 4],
    top: Option<Play>,
    played: Vec<u8>,
    actual: Option<Play>,
    index: usize,
}
impl Decision {
    fn current(game: &Game) -> Self {
        Self {
            hand: game.hands[game.turn].clone(),
            level: game.level,
            seat: game.turn,
            leader: game.leader,
            counts: counts(game),
            top: game.top.clone(),
            played: game
                .events
                .iter()
                .filter(|e| e.action == "play")
                .filter_map(|e| e.play.as_ref())
                .flat_map(|p| p.cards.iter().copied())
                .collect(),
            actual: None,
            index: game.events.len(),
        }
    }
    fn advice(&self) -> Vec<Advice> {
        suggest(&View {
            hand: &self.hand,
            seat: self.seat,
            level: self.level,
            leader: self.leader,
            counts: self.counts,
            top: self.top.as_ref(),
            played: &self.played,
        })
    }
}
fn counts(game: &Game) -> [usize; 4] {
    std::array::from_fn(|i| game.hands[i].len())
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
struct Room {
    code: String,
    owner: usize,
    players: [Option<Player>; 4],
    level: u8,
    game: Option<Game>,
    decisions: [Vec<Decision>; 4],
    advice: [Vec<Vec<Advice>>; 4],
    trick: usize,
    solo: bool,
    seq: u64,
    changed: watch::Sender<u64>,
    touched: Instant,
    pace: u64,
}
impl Room {
    fn seat(&self, token: &str) -> Option<usize> {
        self.players
            .iter()
            .position(|p| p.as_ref().is_some_and(|u| u.token == token))
    }
    fn new(code: String, req: &Command) -> Self {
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
        let mut v = json!({"code":self.code,"seq":self.seq,"owner":self.owner,"me":me,"names":names,
            "humans":humans,"level":self.level,"solo":self.solo,"phase":"lobby","pace":self.pace});
        if let Some(g) = &self.game {
            let end = g.phase.ends_with("_end");
            let opt = if g.turn == me && matches!(&*g.phase, "tribute" | "return") {
                g.exchange_options()
            } else {
                vec![]
            };
            let mut data = json!({"hand":g.hands[me],"counts":counts(g),"levels":g.levels,"level":g.level,
                "round":g.round,"phase":g.phase,"turn":g.turn,"top":g.top,"leader":g.leader,
                "finish":g.finish,"winner":g.winner,"events":g.events,"options":opt,"trick":self.trick});
            v.as_object_mut()
                .unwrap()
                .append(data.as_object_mut().unwrap());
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
    fn act(&mut self, me: usize, r: &Command) -> Result<(), String> {
        let g = self.game.as_mut().ok_or("尚未开局")?;
        if me != g.turn || g.phase.ends_with("_end") {
            return Err("还没轮到你".into());
        }
        let mut step =
            (g.phase == "play" && self.players[me].is_some()).then(|| Decision::current(g));
        let lead = g.phase == "play" && g.top.is_none();
        let start = g.events.len();
        g.apply(me, &r.action, &r.cards, &r.kind, r.high)?;
        if lead {
            self.trick = start;
        }
        if let Some(d) = step.as_mut() {
            d.actual = g.events.get(d.index).and_then(|e| e.play.clone());
        }
        if let Some(d) = step {
            self.advice[me].push(d.advice());
            self.decisions[me].push(d);
        }
        Ok(())
    }
    fn bot(&self) -> bool {
        self.game
            .as_ref()
            .is_some_and(|g| !g.phase.ends_with("_end") && self.players[g.turn].is_none())
            && self.players.iter().any(Option::is_some)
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
    kind: String,
    high: u8,
    pace: u64,
    mode: String,
}

fn bot_choice(g: &Game) -> Command {
    if g.phase != "play" {
        let options = g.exchange_options();
        let selected = options
            .iter()
            .min_by_key(|&&c| {
                let n = g.hands[g.turn]
                    .iter()
                    .filter(|&&x| guandanlab::cards::rank(x) == guandanlab::cards::rank(c))
                    .count();
                (n, strength(c, g.level))
            })
            .expect("exchange options");
        return Command {
            action: g.phase.clone(),
            cards: vec![*selected],
            ..Command::default()
        };
    }
    let choice = Decision::current(g)
        .advice()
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

fn run_bots(room: Arc<Mutex<Room>>, mut seq: u64) {
    tokio::spawn(async move {
        loop {
            let wait = {
                let r = room.lock().await;
                if seq != r.seq || !r.bot() {
                    return;
                }
                r.pace
            };
            tokio::time::sleep(Duration::from_millis(wait)).await;
            let mut r = room.lock().await;
            if seq != r.seq || !r.bot() {
                return;
            }
            let game = r.game.as_ref().unwrap();
            let seat = game.turn;
            let command = bot_choice(game);
            if let Err(e) = r.act(seat, &command) {
                eprintln!("Invalid bot choice {e}");
                return;
            }
            r.update();
            seq = r.seq;
        }
    });
}

fn valid_hand(cards: &[u8], level: u8) -> bool {
    let mut seen = 0u128;
    (2..=14).contains(&level)
        && !cards.is_empty()
        && cards.len() <= 27
        && cards.iter().all(|&id| {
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
    if path == "resolve" || path == "arrange" {
        if !valid_hand(&req.cards, req.level) {
            return Err(err("手牌或级牌无效"));
        }
        if path == "resolve" {
            if req.cards.len() > 10 {
                return Ok(Json(json!([])));
            }
            return Ok(Json(json!(resolve(&req.cards, req.level))));
        }
        let permit = s
            .workers
            .clone()
            .try_acquire_owned()
            .map_err(|_| err("正在理牌，稍后再试"))?;
        let res = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            arrange(&req.cards, req.level, &req.mode)
        })
        .await
        .map_err(|_| err("理牌失败"))?;
        return Ok(Json(json!(res)));
    }
    if path == "deal" {
        return Ok(Json(json!(&deck()[..27])));
    }
    if path == "create" {
        if !(2..=14).contains(&req.level) {
            return Err(err("级牌应为 2 到 A"));
        }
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
        let r = Room::new(key.clone(), &req);
        let res = r.joined(0);
        rooms.insert(key, Arc::new(Mutex::new(r)));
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
    if path == "state" {
        return Ok(Json(r.view(me)));
    }
    if path == "leave" {
        r.players[me] = None;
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
            }
            "pace" if r.owner == me => r.pace = delay(req.pace),
            "act" => {
                if req.cards.len() > 10 || req.cards.iter().any(|&id| id >= 108) {
                    return Err(err("牌张无效"));
                }
                r.act(me, &req).map_err(err)?
            }
            "hint" if r.solo => {
                let g = r
                    .game
                    .as_ref()
                    .filter(|g| g.turn == me && g.phase == "play")
                    .ok_or_else(|| err("等待出牌"))?;
                return Ok(Json(json!(Decision::current(g).advice())));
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
    if r.bot() {
        run_bots(room.clone(), r.seq)
    }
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
        .route("/app.js",get(||async {([("content-type","text/javascript; charset=utf-8")],include_str!("../web/app.js"))}))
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
