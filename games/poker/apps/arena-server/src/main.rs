mod auth;
mod decisions;
mod jobs;
mod platform;
mod review;
mod room;
mod store;
mod stream;
mod study_queue;

use auth::{Input, User};
use axum::Extension;
use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use rand::{rngs::OsRng, Rng};
use room::{Command, Create, Join, Room};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex},
};

struct Table {
    data: Mutex<Room>,
    updates: tokio::sync::Notify,
    advice: Arc<tokio::sync::Mutex<()>>,
}
type Shared = Arc<Table>;
struct Service {
    tables: Mutex<HashMap<String, Shared>>,
    auth: auth::Access,
    store: Option<store::Store>,
}
type Directory = Arc<Service>;
type Failure = (StatusCode, Json<Value>);
type Reply = Result<Json<Value>, (StatusCode, Json<Value>)>;
fn err(status: StatusCode, message: &str) -> (StatusCode, Json<Value>) {
    (status, Json(json!({"error":message})))
}
fn invalid(s: String) -> (StatusCode, Json<Value>) {
    err(StatusCode::CONFLICT, &s)
}
fn unavailable() -> (StatusCode, Json<Value>) {
    err(StatusCode::SERVICE_UNAVAILABLE, "暂时无法访问房间")
}

impl Service {
    fn load() -> std::io::Result<Directory> {
        let auth = auth::Access::load()?;
        let store = store::Store::open(&auth)?;
        let mut tables = HashMap::new();
        if let Some(store) = &store {
            for room in store.restore()? {
                if room.platform() == auth.platform() {
                    tables.insert(room.code().to_string(), Table::new(room));
                }
            }
        }
        Ok(Arc::new(Self {
            tables: Mutex::new(tables),
            auth,
            store,
        }))
    }
    fn save(&self, room: &Room) -> Result<(), Failure> {
        if let Some(store) = &self.store {
            store.commit(room)?
        }
        Ok(())
    }
    fn cleanup(&self, tables: &mut HashMap<String, Shared>) {
        tables.retain(|_, table| {
            if let Ok(room) = table.data.try_lock() {
                if room.expired() && !room.unacked() {
                    return self.save(&room).is_err();
                }
            }
            true
        });
    }

    // Run even when every browser has disconnected. Copy only Arc handles
    // under the directory lock. A busy table is retried on the next pass.
    fn maintain_tables(&self, cleanup: bool) -> Vec<Shared> {
        let mut bots = Vec::new();
        if self.store.as_ref().is_some_and(|s| s.ready().is_err()) {
            // The store stops all writes after an ambiguous commit. Restore
            // the durable generation on restart before retrying any turn.
            return bots;
        }
        let snapshot: Vec<_> = {
            let Ok(mut tables) = self.tables.try_lock() else {
                return bots;
            };
            if cleanup {
                self.cleanup(&mut tables);
            }
            tables.values().cloned().collect()
        };
        for table in snapshot {
            let Ok(mut room) = table.data.try_lock() else {
                continue;
            };
            if room.expired() {
                continue;
            }
            if room.presence_due() {
                let _ = table.update(self, &mut room, |r| {
                    r.maintain_presence();
                    Ok(())
                });
            }
            // Clock transitions use the same commit and notification path as
            // player commands, without touching any seat's last activity.
            if room.next_hand_due() {
                let _ = table.update(self, &mut room, |r| r.advance_next_hand().map_err(invalid));
            } else if room.automatic_timeout_due() {
                let _ = table.update(self, &mut room, |r| r.advance_timeout().map_err(invalid));
            } else if room.automatic_bot_due() {
                bots.push(table.clone());
            }
        }
        bots
    }
}

impl Table {
    fn new(room: Room) -> Shared {
        Arc::new(Self {
            data: Mutex::new(room),
            updates: tokio::sync::Notify::new(),
            advice: Default::default(),
        })
    }
    fn play_bot(&self, svc: &Service) {
        let turn = {
            let Ok(room) = self.data.try_lock() else {
                return;
            };
            if room.expired() || !room.automatic_bot_due() {
                return;
            }
            let Some(turn) = room.bot_turn() else {
                return;
            };
            turn
        };
        // A search can use its full time budget without holding up the
        // clock, observers, or commands on another table.
        let choice = turn.choose();
        if let Ok(mut room) = self.data.try_lock() {
            // A busy table, a change of owner or a newer turn invalidates
            // the work. The next scan can retry a still-pending decision.
            let _ = self.update(svc, &mut room, |r| r.apply_bot(choice).map_err(invalid));
        }
    }
    /// Caller owns the table mutex until the new sequence is durable. Readers
    /// and concurrent writers cannot observe an uncommitted action.
    fn update<T>(
        &self,
        svc: &Service,
        current: &mut Room,
        op: impl FnOnce(&mut Room) -> Result<T, Failure>,
    ) -> Result<T, Failure> {
        if current.expired() {
            return Err(err(StatusCode::GONE, "房间已关闭"));
        }
        let seq = current.version().0;
        let mut candidate = svc.store.as_ref().map(|_| current.clone());
        let next = candidate.as_mut().unwrap_or(current);
        let result = op(next);
        let changed = seq != next.version().0;
        if changed {
            next.advice = Default::default();
        }
        if result.is_ok() || changed {
            next.saved_at = std::time::SystemTime::now();
            svc.save(next)?;
            if let Some(room) = candidate {
                *current = room
            }
            if changed {
                self.updates.notify_waiters();
            }
        }
        result
    }
    fn poll(&self, svc: &Service, room: &mut Room, me: usize) -> Result<(), Failure> {
        if let Some(store) = &svc.store {
            store.ready()?;
        }
        if room.expired() {
            return Err(err(StatusCode::GONE, "房间已关闭"));
        }
        if room.heartbeat(me) {
            return Ok(());
        }
        self.update(svc, room, |r| {
            r.seen(me);
            r.tick().map_err(invalid)
        })
    }
}

// Creation and joining hold the directory lock through the seat reservation.
// Two concurrent browsers cannot both pass this check and sit down twice.
fn active_seat(tables: &HashMap<String, Shared>, user: &User) -> Result<Option<Value>, Failure> {
    let id = user.username.as_deref().ok_or_else(unavailable)?;
    for (code, table) in tables {
        if user.room.as_ref().is_some_and(|scope| scope != code) {
            continue;
        }
        if let Some(ticket) = table.data.lock().map_err(|_| unavailable())?.resume(id) {
            return Ok(Some(ticket));
        }
    }
    Ok(None)
}

async fn resume(State(svc): State<Directory>, Extension(user): Extension<User>) -> Reply {
    if !svc.auth.platform() {
        return Err(err(StatusCode::NOT_FOUND, "未启用平台登录"));
    }
    if let Some(store) = &svc.store {
        store.ready()?;
    }
    let tables = svc.tables.lock().map_err(|_| unavailable())?;
    Ok(Json(
        active_seat(&tables, &user)?.unwrap_or_else(|| json!({"active":false})),
    ))
}

async fn create(
    State(svc): State<Directory>,
    Extension(user): Extension<User>,
    headers: HeaderMap,
    Input(input): Input<Create>,
) -> Reply {
    let mut rooms = svc.tables.lock().map_err(|_| unavailable())?;
    svc.cleanup(&mut rooms);
    // A session may be revoked while queued behind a durable write.
    svc.auth.recheck(auth::session(&headers))?;
    if svc.auth.platform() && active_seat(&rooms, &user)?.is_some() {
        return Err(invalid("请先返回原牌桌并离座".into()));
    }
    if rooms.len() >= 256 {
        return Err(err(StatusCode::TOO_MANY_REQUESTS, "房间数量已达上限"));
    }
    let code = loop {
        let code: String = (0..6)
            .map(|_| b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[OsRng.gen_range(0..32)] as char)
            .collect();
        if !rooms.contains_key(&code) {
            break code;
        }
    };
    let (mut room, token) = Room::new(code.clone(), input).map_err(invalid)?;
    room.bind_creator(user.username);
    if svc.auth.platform() {
        room.enable_platform(&token).map_err(invalid)?;
    }
    svc.save(&room)?;
    rooms.insert(code.clone(), Table::new(room));
    Ok(Json(json!({"room":code,"token":token})))
}

fn find(rooms: &Directory, code: &str) -> Result<Shared, (StatusCode, Json<Value>)> {
    if let Some(store) = &rooms.store {
        store.ready()?;
    }
    let r = rooms
        .tables
        .lock()
        .map_err(|_| unavailable())?
        .get(code)
        .cloned()
        .ok_or_else(|| err(StatusCode::NOT_FOUND, "房间不存在"))?;
    {
        let room = r.data.lock().map_err(|_| unavailable())?;
        if room.expired() {
            return Err(err(StatusCode::GONE, "房间已关闭"));
        }
    }
    Ok(r)
}

async fn join(
    State(rooms): State<Directory>,
    Extension(user): Extension<User>,
    headers: HeaderMap,
    Input(input): Input<Join>,
) -> Reply {
    let code = input.room.trim().to_ascii_uppercase();
    if user.room.as_deref().is_some_and(|scope| scope != code) {
        return Err(err(StatusCode::FORBIDDEN, "游客只能加入受邀的房间"));
    }
    let tables;
    let room = if rooms.auth.platform() {
        if let Some(store) = &rooms.store {
            store.ready()?;
        }
        tables = rooms.tables.lock().map_err(|_| unavailable())?;
        if let Some(seat) = active_seat(&tables, &user)? {
            if seat["room"] == code {
                return Ok(Json(json!({"room":code, "token":seat["token"]})));
            }
            return Err(invalid("请先返回原牌桌并离座".into()));
        }
        tables
            .get(&code)
            .cloned()
            .ok_or_else(|| err(StatusCode::NOT_FOUND, "房间不存在"))?
    } else {
        find(&rooms, &code)?
    };
    let mut r = room.data.lock().map_err(|_| unavailable())?;
    rooms.auth.recheck(auth::session(&headers))?;
    if r.empty() {
        return Err(err(StatusCode::GONE, "房间已关闭"));
    }
    let token = room.update(&rooms, &mut r, |r| {
        // Directory selections identify one public table, even if a later
        // table reuses the same short code. Direct invitations stay separate.
        if input
            .listing
            .as_deref()
            .is_some_and(|id| user.room.is_some() || !r.listed() || id != r.instance())
        {
            return Err(err(
                StatusCode::FORBIDDEN,
                "房间已关闭或不再公开，请返回大厅重新选择",
            ));
        }
        r.join_as(&input.name, input.buy_in, user.username)
            .map_err(invalid)
    })?;
    Ok(Json(json!({"room":code,"token":token})))
}

fn access(rooms: &Directory, headers: &HeaderMap, user: &User, cmd: Option<Command>) -> Reply {
    let read = |name: &str| {
        headers
            .get(name)
            .and_then(|h| h.to_str().ok())
            .unwrap_or_default()
    };
    if user
        .room
        .as_deref()
        .is_some_and(|scope| scope != read("x-room"))
    {
        return Err(err(StatusCode::FORBIDDEN, "游客只能加入受邀的房间"));
    }
    let room = find(rooms, read("x-room"))?;
    let mut r = room.data.lock().map_err(|_| unavailable())?;
    rooms.auth.recheck(auth::session(headers))?;
    let token = read("x-token");
    let me = r
        .identify(token, user.username.as_deref())
        .ok_or_else(|| err(StatusCode::UNAUTHORIZED, "席位已失效"))?;
    let mut removed = None;
    if let Some(c) = cmd {
        let leaving = c.action == "leave";
        if rooms.auth.platform() && c.action == "kick" {
            removed = c.seat.and_then(|i| r.account(i)).map(str::to_owned);
        }
        room.update(rooms, &mut r, |r| {
            r.seen(me);
            r.command(me, c).map_err(invalid)
        })?;
        if leaving {
            return Ok(Json(json!({"left":true})));
        }
    } else {
        room.poll(rooms, &mut r, me)?;
    }
    let current = r
        .identify(token, user.username.as_deref())
        .ok_or_else(|| err(StatusCode::UNAUTHORIZED, "席位已失效"))?;
    let mut view = r.view(current);
    if let Some(id) = removed {
        // Read and stripped by the gateway, never sent in WS snapshots.
        view["removed_user"] = json!(id);
    }
    Ok(Json(view))
}
async fn state(
    State(rooms): State<Directory>,
    Extension(user): Extension<User>,
    headers: HeaderMap,
) -> Reply {
    access(&rooms, &headers, &user, None)
}
async fn command(
    State(rooms): State<Directory>,
    Extension(user): Extension<User>,
    headers: HeaderMap,
    Input(cmd): Input<Command>,
) -> Reply {
    access(&rooms, &headers, &user, Some(cmd))
}

// Manual study endpoint. No room, seat, or private deck is passed to the worker.
async fn solve_river(
    State(service): State<Directory>,
    headers: HeaderMap,
    Input(input): Input<Value>,
) -> Reply {
    static JOBS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    study_queue::checked_work(
        service,
        headers,
        JOBS.try_acquire().ok(),
        "求解任务繁忙，请稍后重试",
        move || river_solver::solve(&input),
    )
    .await
}

async fn protect(State(rooms): State<Directory>, mut req: Request, next: Next) -> Response {
    if let Some(origin) = req.headers().get(header::ORIGIN) {
        let host = req
            .headers()
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        let origin = origin.to_str().unwrap_or_default();
        if origin != format!("http://{host}") && origin != format!("https://{host}") {
            return err(StatusCode::FORBIDDEN, "来源和牌桌地址不匹配").into_response();
        }
    }
    let mut res = match auth::check(&mut req, &rooms.auth) {
        Ok(()) => next.run(req).await,
        Err(e) => {
            // Avoid a TCP reset masking the 401/403 on clients that send the
            // header and a small JSON body in separate packets. Do not accept
            // large uploads or emit 100 Continue for rejected requests.
            if !req.headers().contains_key(header::EXPECT)
                && req
                    .headers()
                    .get(header::CONTENT_LENGTH)
                    .and_then(|h| h.to_str().ok()?.parse::<usize>().ok())
                    .is_some_and(|n| (1..=8192).contains(&n))
            {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(250),
                    axum::body::to_bytes(req.into_body(), 8192),
                )
                .await;
            }
            e.into_response()
        }
    };
    let headers = res.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::CONTENT_SECURITY_POLICY,"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'".parse().unwrap());
    res
}

macro_rules! asset {
    ($name:literal,$mime:literal) => {
        get(|| async {
            (
                [(header::CONTENT_TYPE, concat!($mime, "; charset=utf-8"))],
                include_str!(concat!("../../web/", $name)),
            )
        })
    };
}

fn app(rooms: Directory) -> Router {
    Router::new()
        .route(
            "/",
            get(|| async { Html(include_str!("../../web/index.html")) }),
        )
        .route(
            "/app.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    include_str!("../../web/app.js"),
                )
            }),
        )
        .route(
            "/styles.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../../web/styles.css"),
                )
            }),
        )
        .route("/api/create", post(create))
        .merge(auth::platform_routes(&rooms.auth))
        .route(
            "/api/auth/session",
            get(auth::status).post(auth::login).delete(auth::logout),
        )
        .route("/api/join", post(join))
        .route("/api/state", get(state))
        .route("/api/command", post(command))
        .route("/api/decisions", post(decisions::suggest))
        .route("/api/decisions/studies", post(decisions::studies))
        .route("/api/decisions/apply", post(decisions::apply))
        .route("/api/buy-ins/check", post(decisions::buy_in))
        .route(
            "/api/openapi.json",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "application/json")],
                    include_str!("../openapi.json"),
                )
            }),
        )
        .route("/api/solve/river", post(solve_river))
        .route("/api/ws", get(stream::upgrade))
        .route(
            "/api/jobs",
            post(jobs::submit).layer(DefaultBodyLimit::max(192 * 1024)),
        )
        .route(
            "/api/jobs/estimate",
            post(jobs::estimate).layer(DefaultBodyLimit::max(192 * 1024)),
        )
        .route(
            "/api/jobs/{id}",
            get(jobs::get).delete(jobs::cancel).patch(jobs::pause),
        )
        .route("/api/jobs/{id}/nodes/{node}", get(jobs::node))
        .route("/api/jobs/{id}/strategy", post(jobs::strategy))
        .route("/api/jobs/{id}/checkpoint", get(jobs::download_checkpoint))
        .route(
            "/api/jobs/{id}/practice",
            post(jobs::practice::save).layer(DefaultBodyLimit::max(8 * 1024)),
        )
        .route(
            "/api/jobs/{id}/practice-index",
            post(jobs::practice::index).layer(DefaultBodyLimit::max(8 * 1024)),
        )
        .route("/api/study/practice-pack", get(jobs::practice::pack_list))
        .route(
            "/api/study/practice-pack/view",
            post(jobs::practice::pack_view).layer(DefaultBodyLimit::max(8 * 1024)),
        )
        .route(
            "/api/study/practice-pack/sweep",
            post(jobs::practice::pack_sweep),
        )
        .route(
            "/api/study/practice-pack/flop",
            post(jobs::practice::pack_flop).layer(DefaultBodyLimit::max(8 * 1024)),
        )
        .route("/api/study/practice-library", get(jobs::practice::list))
        .route(
            "/api/study/practice-library/view",
            post(jobs::practice::view).layer(DefaultBodyLimit::max(192 * 1024)),
        )
        .route(
            "/api/study/practice-library/sweep",
            post(jobs::practice::sweep),
        )
        .route(
            "/api/study/practice-library/open",
            post(jobs::practice::open).layer(DefaultBodyLimit::max(192 * 1024)),
        )
        .route(
            "/api/study/practice-library/flop",
            post(jobs::practice::flop).layer(DefaultBodyLimit::max(192 * 1024)),
        )
        .route(
            "/api/study/practice-library/{entry}",
            axum::routing::delete(jobs::practice::remove),
        )
        .route("/api/jobs/{id}/resume", post(jobs::resume_job))
        .route(
            "/api/jobs/resume",
            post(jobs::resume).layer(DefaultBodyLimit::max(jobs::checkpoint_limit())),
        )
        .route(
            "/api/jobs/checkpoint-info",
            post(jobs::checkpoint_info).layer(DefaultBodyLimit::max(jobs::checkpoint_limit())),
        )
        .route("/api/jobs/{id}/view", post(jobs::view_job))
        .route("/api/jobs/{id}/sweep", post(jobs::sweep_job))
        .route(
            "/api/jobs/checkpoint-open",
            post(jobs::open_checkpoint).layer(DefaultBodyLimit::max(jobs::checkpoint_limit())),
        )
        .route(
            "/api/jobs/checkpoint-view",
            post(jobs::view_checkpoint).layer(DefaultBodyLimit::max(jobs::checkpoint_limit())),
        )
        .route(
            "/api/study/review",
            post(review::review).layer(DefaultBodyLimit::max(32 * 1024)),
        )
        .route("/api/study/{kind}", post(jobs::study))
        .route(
            "/api/study/range-equity",
            post(review::range_equity).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route(
            "/api/study/call-equity",
            post(review::call_equity).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route(
            "/api/health",
            get(|State(rooms): State<Directory>| async move {
                if let Some(store) = &rooms.store {
                    store.ready()?;
                }
                let mut status = json!({"status":"ok","version":env!("CARGO_PKG_VERSION")});
                if jobs::workstation() {
                    status["workstation"] = json!(true);
                }
                if jobs::high_memory() {
                    status["high_memory"] = json!(true);
                }
                Ok::<_, Failure>(Json(status))
            }),
        )
        .route("/chips.js", asset!("chips.js", "text/javascript"))
        .route("/table.js", asset!("table.js", "text/javascript"))
        .route("/showdown.js", asset!("showdown.js", "text/javascript"))
        .route(
            "/call-equity.js",
            asset!("call-equity.js", "text/javascript"),
        )
        .route("/call-equity.css", asset!("call-equity.css", "text/css"))
        .route("/call-tools.js", asset!("call-tools.js", "text/javascript"))
        .route("/call-tools.css", asset!("call-tools.css", "text/css"))
        .route(
            "/showdown-tools.js",
            asset!("showdown-tools.js", "text/javascript"),
        )
        .route(
            "/showdown-tools.css",
            asset!("showdown-tools.css", "text/css"),
        )
        .route("/table.css", asset!("table.css", "text/css"))
        .route("/lobby.css", asset!("lobby.css", "text/css"))
        .route("/tools.css", asset!("tools.css", "text/css"))
        .route("/practice", asset!("practice.html", "text/html"))
        .route("/practice/calls", asset!("call-practice.html", "text/html"))
        .route(
            "/call-practice.js",
            asset!("call-practice.js", "text/javascript"),
        )
        .route(
            "/call-practice.css",
            asset!("call-practice.css", "text/css"),
        )
        .route("/practice/preflop", asset!("preflop.html", "text/html"))
        .route("/preflop.js", asset!("preflop.js", "text/javascript"))
        .route("/preflop.css", asset!("preflop.css", "text/css"))
        .route(
            "/flop-trainer.js",
            asset!("flop-trainer.js", "text/javascript"),
        )
        .route("/flop-trainer.css", asset!("flop-trainer.css", "text/css"))
        .route(
            "/flop-origins.js",
            asset!("flop-origins.js", "text/javascript"),
        )
        .route(
            "/decision-review.js",
            asset!("decision-review.js", "text/javascript"),
        )
        .route(
            "/decision-review.css",
            asset!("decision-review.css", "text/css"),
        )
        .route("/practice.js", asset!("practice.js", "text/javascript"))
        .route("/practice.css", asset!("practice.css", "text/css"))
        .route("/range-spec.js", asset!("range-spec.js", "text/javascript"))
        .route("/range-view.js", asset!("range-view.js", "text/javascript"))
        .route(
            "/street-report.js",
            asset!("street-report.js", "text/javascript"),
        )
        .route(
            "/street-report.css",
            asset!("street-report.css", "text/css"),
        )
        .route(
            "/range-equity.js",
            asset!("range-equity.js", "text/javascript"),
        )
        .route("/range-equity.css", asset!("range-equity.css", "text/css"))
        .route(
            "/flop-report.js",
            asset!("flop-report.js", "text/javascript"),
        )
        .route("/flop-report.css", asset!("flop-report.css", "text/css"))
        .route("/range-view.css", asset!("range-view.css", "text/css"))
        .route("/lab", asset!("lab.html", "text/html"))
        .route("/session.js", asset!("session.js", "text/javascript"))
        .route("/lab.js", asset!("lab.js", "text/javascript"))
        .route(
            "/examples/hj-btn.json",
            asset!("hj-btn.json", "application/json"),
        )
        .route("/lab.css", asset!("lab.css", "text/css"))
        .route(
            "/examples/BTN-BB-Js8h4c.json",
            get(|| async {
                (
                    [("content-type", "application/json")],
                    include_str!("../../../docs/examples/BTN-BB-Js8h4c.json"),
                )
            }),
        )
        .route(
            "/examples/BB-replay.json",
            get(|| async {
                (
                    [("content-type", "application/json")],
                    include_str!("../../../docs/examples/BB-replay.json"),
                )
            }),
        )
        .route(
            "/examples/multiway.json",
            get(|| async {
                (
                    [("content-type", "application/json")],
                    include_str!("../../../docs/examples/multiway.json"),
                )
            }),
        )
        .route(
            "/examples/river-response.json",
            get(|| async {
                (
                    [("content-type", "application/json")],
                    include_str!("../../../docs/examples/river-response.json"),
                )
            }),
        )
        .route(
            "/history-study.js",
            asset!("history-study.js", "text/javascript"),
        )
        .route("/review.js", asset!("review.js", "text/javascript"))
        .route(
            "/hand-review.js",
            asset!("hand-review.js", "text/javascript"),
        )
        .route("/hand-review.css", asset!("hand-review.css", "text/css"))
        .route("/review.css", asset!("review.css", "text/css"))
        .route(
            "/review-response.js",
            asset!("review-response.js", "text/javascript"),
        )
        .route(
            "/review-response.css",
            asset!("review-response.css", "text/css"),
        )
        .route(
            "/review-sizes.js",
            asset!("review-sizes.js", "text/javascript"),
        )
        .route("/review-sizes.css", asset!("review-sizes.css", "text/css"))
        .route(
            "/review-insight.js",
            asset!("review-insight.js", "text/javascript"),
        )
        .route(
            "/review-insight.css",
            asset!("review-insight.css", "text/css"),
        )
        .route("/replay.js", asset!("replay.js", "text/javascript"))
        .route("/hint.js", asset!("hint.js", "text/javascript"))
        .route("/transport.js", asset!("transport.js", "text/javascript"))
        .route("/tools", asset!("tools.html", "text/html"))
        .route("/tools.js", asset!("tools.js", "text/javascript"))
        .route("/compute.js", asset!("compute.js", "text/javascript"))
        .layer(DefaultBodyLimit::max(8192))
        .layer(middleware::from_fn_with_state(rooms.clone(), protect))
        .with_state(rooms)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    use std::path::Path;
    use strategy_engine::preflop_library;
    let mut args: Vec<_> = std::env::args().skip(1).collect();
    // Refuse to silently start an open or ephemeral server after an upgrade.
    for suffix in ["ACCOUNTS", "STATE", "STATE_KEY_FILE"] {
        if std::env::var_os(format!("RIVERROOM_{suffix}")).is_some() {
            return Err(format!("Rename RIVERROOM_{suffix} to POKERLAB_{suffix}").into());
        }
    }
    const USAGE: &str = "Usage: pokerlab [--bind IP:PORT] [--workstation] [--high-memory] [--preflop-library DIR | --no-preflop-library] [--practice-library DIR] [--street-pack FILE.zip]\n       pokerlab --build-preflop-library POSITIONS.json --preflop-library DIR\n       pokerlab --verify-preflop-library DIR";
    match args.as_slice() {
        [cmd, file, to, dir] if cmd == "--build-preflop-library" && to == "--preflop-library" => {
            let input = std::path::PathBuf::from(file);
            let output = std::path::PathBuf::from(dir);
            let report =
                tokio::task::spawn_blocking(move || preflop_library::build(&input, &output))
                    .await??;
            println!("{report}");
            return Ok(());
        }
        [cmd, dir] if cmd == "--verify-preflop-library" => {
            println!("{}", preflop_library::verify(Path::new(dir))?);
            return Ok(());
        }
        [flag] if flag == "--help" => {
            println!("{USAGE}");
            return Ok(());
        }
        _ => {}
    }
    let mut directory =
        |name: &str| -> Result<Option<std::path::PathBuf>, Box<dyn std::error::Error>> {
            if let Some(i) = args.iter().position(|a| a == name) {
                if args
                    .get(i + 1)
                    .is_none_or(|s| s.is_empty() || s.starts_with("--"))
                {
                    return Err(USAGE.into());
                }
                args.remove(i);
                Ok(Some(std::path::PathBuf::from(args.remove(i))))
            } else {
                Ok(None)
            }
        };
    let library = directory("--preflop-library")?;
    let practice_dir = directory("--practice-library")?;
    let street_pack = directory("--street-pack")?;
    let mut flag = |name: &str| {
        if let Some(i) = args.iter().position(|arg| arg == name) {
            args.remove(i);
            true
        } else {
            false
        }
    };
    let high_memory = flag("--high-memory");
    let workstation = flag("--workstation") || high_memory;
    let disable_library = flag("--no-preflop-library");
    if disable_library && library.is_some() {
        return Err(USAGE.into());
    }
    let addr: SocketAddr = match args.as_slice() {
        [] => "127.0.0.1:8787".parse()?,
        [flag, addr] if flag == "--bind" => addr.parse()?,
        _ => return Err(USAGE.into()),
    };
    let platform = std::env::var_os("POKERLAB_PLATFORM_KEY_FILE").is_some();
    if platform && !addr.ip().is_loopback() {
        return Err("Platform mode requires a loopback address".into());
    }
    if workstation && (!addr.ip().is_loopback() || usize::BITS < 64) {
        return Err(
            "--workstation and --high-memory require a 64-bit build bound to a loopback address"
                .into(),
        );
    }
    use postflop_solver::Profile;
    let _ = jobs::PROFILE.set(if high_memory {
        Profile::HighMemory
    } else if workstation {
        Profile::Workstation
    } else {
        Profile::Standard
    });
    if !disable_library {
        if let Some(dir) = library {
            preflop_library::configure(&dir)?;
        } else if let Ok(exe) = std::env::current_exe() {
            let dir = exe.with_file_name("preflop-library");
            if dir.join("library.json").try_exists()? {
                preflop_library::configure(&dir)?;
            }
        } else {
            // A minimal Linux chroot can deliberately omit /proc/self/exe.
            // Never search relative to an untrusted argv[0] or working directory.
            eprintln!("Cannot locate executable for preflop library discovery. Use --preflop-library DIR to load a library.");
        }
    }
    if let Some(file) = street_pack {
        jobs::practice::install_streets(&file)?;
    }
    if let Some(dir) = practice_dir {
        if !workstation || platform || std::env::var_os("POKERLAB_ACCOUNTS").is_some() {
            return Err("--practice-library requires --workstation or --high-memory without POKERLAB_ACCOUNTS".into());
        }
        jobs::practice::configure(&dir)?;
    }
    let rooms = Service::load()?;
    let _ = arena_bots::book::embedded();
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let service = rooms.clone();
    let (stop, mut stopped) = tokio::sync::oneshot::channel();
    let maintenance = tokio::spawn(async move {
        use std::time::{Duration, Instant};
        let mut last_cleanup = Instant::now();
        let workers = std::thread::available_parallelism().map_or(1, |n| n.get().min(4));
        let mut thinking = tokio::task::JoinSet::new();
        let mut clock = tokio::time::interval(Duration::from_millis(250));
        clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                biased;
                _ = &mut stopped => break,
                _ = clock.tick() => {}
            }
            let cleanup =
                last_cleanup.elapsed() >= Duration::from_secs(if platform { 5 } else { 60 });
            if cleanup {
                last_cleanup = Instant::now();
            }
            let rooms = service.clone();
            // Encrypted snapshots can require disk sync. Keep it off the
            // async workers, with at most one maintenance pass in flight.
            let Ok(ready) =
                tokio::task::spawn_blocking(move || rooms.maintain_tables(cleanup)).await
            else {
                eprintln!("Room maintenance interrupted, retrying.");
                continue;
            };
            while let Some(result) = thinking.try_join_next() {
                if result.is_err() {
                    eprintln!("Bot processing interrupted, retrying.");
                }
            }
            // Each pass partitions distinct tables into a bounded set of
            // workers. Don't queue another batch behind slow searches or
            // let them postpone the next human timeout scan.
            if !ready.is_empty() && thinking.is_empty() {
                for group in ready.chunks(ready.len().div_ceil(workers)) {
                    let tables = group.to_vec();
                    let svc = service.clone();
                    thinking.spawn_blocking(move || {
                        for table in tables {
                            table.play_bot(&svc);
                        }
                    });
                }
            }
        }
        while thinking.join_next().await.is_some() {}
    });
    println!(
        "PokerLab   http://{}   [Ctrl+C to stop]",
        listener.local_addr()?
    );
    if !addr.ip().is_loopback() {
        eprintln!("Serving plain HTTP. Use only on a trusted private network.")
    }
    let served = axum::serve(
        listener,
        app(rooms).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
        jobs::shutdown();
    })
    .await;
    // Finish any in-flight room commit before releasing the store lock.
    let _ = stop.send(());
    maintenance.await?;
    served?;
    Ok(())
}
