//! Built-in games use the same authenticated adapter, quota gate and result
//! delivery as external games. The two listeners are loopback-only and ephemeral.
mod room;
mod vault;
use crate::{catalog::Catalog, gateway::response, Error, Result};
use axum::{
    body::to_bytes,
    extract::{Request, State},
    http::Method,
    response::{IntoResponse, Response},
    Json, Router,
};
use dock_cards::Game;
use percent_encoding::percent_decode_str;
use rand::{distributions::Alphanumeric, Rng};
use room::Room;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn token(n: usize) -> String {
    rand::thread_rng()
        .sample_iter(&Alphanumeric)
        .take(n)
        .map(char::from)
        .collect()
}
fn changed() -> Error {
    Error::new(409, "牌局有变化，请重新操作")
}
fn number(v: &Value) -> Result<usize> {
    v.as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(|| Error::new(400, "请检查输入"))
}
#[derive(Clone)]
struct Service {
    secret: Arc<str>,
    game: Game,
    store: Arc<Mutex<Store>>,
}
struct Store {
    db: Connection,
    vault: vault::Vault,
    checkpoint: u64,
    rooms: BTreeMap<String, Room>,
}
struct User {
    uid: String,
    name: String,
    invite: String,
}

impl Store {
    fn open(path: &Path, game: Game) -> Result<Self> {
        let vault = vault::Vault::open(path)?;
        let db = Connection::open(path)?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS clock(id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS tables_v1(code TEXT PRIMARY KEY, body BLOB NOT NULL);
            CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, body BLOB NOT NULL);",
        )?;
        let mut rooms = BTreeMap::new();
        let time = now();
        let saved: u64 = db.query_row("SELECT coalesce(max(at),0) FROM clock", [], |r| r.get(0))?;
        {
            let mut read = db.prepare("SELECT code,body FROM tables_v1")?;
            for data in read.query_map([], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
            })? {
                let (code, data) = data?;
                let mut room: Room = vault.read(&code, &data)?;
                if room.game != game || room.code != code {
                    return Err(Error::internal());
                }
                room.restore(time, saved);
                rooms.insert(room.code.clone(), room);
            }
        }
        let mut store = Self {
            db,
            rooms,
            vault,
            checkpoint: time,
        };
        // Save the suspended clock before the new process writes checkpoints.
        for r in store.rooms.values().cloned().collect::<Vec<_>>() {
            store.save(r)?;
        }
        Ok(store)
    }
    // Publish in-memory changes only after the seat state and any corresponding
    // score have been committed together. Duplicate deliveries are harmless.
    fn save(&mut self, room: Room) -> Result<()> {
        let tx = self.db.transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO tables_v1 VALUES(?,?)",
            params![room.code, self.vault.seal(&room.code, &room)?],
        )?;
        if let Some(report) = room.report() {
            let id = report["id"].as_str().ok_or_else(Error::internal)?;
            tx.execute(
                "INSERT OR IGNORE INTO outbox VALUES(?,?)",
                params![id, self.vault.seal(id, report)?],
            )?;
        }
        tx.commit()?;
        self.rooms.insert(room.code.clone(), room);
        Ok(())
    }
    fn close(&mut self, code: &str) -> Result<()> {
        self.db
            .execute("DELETE FROM tables_v1 WHERE code=?", [code])?;
        self.rooms.remove(code);
        Ok(())
    }
    fn tick(&mut self, time: u64) -> Result<()> {
        // Record one timestamp per game, regardless of the number of tables.
        // Waiting rooms, suspended tables and untimed turns need no writes.
        if time >= self.checkpoint + 1_000 && self.rooms.values().any(Room::running_clock) {
            self.db
                .execute("INSERT OR REPLACE INTO clock VALUES(1,?)", [time])?;
            self.checkpoint = time;
        }
        for code in self.rooms.keys().cloned().collect::<Vec<_>>() {
            if !self.rooms[&code].due(time) {
                continue;
            }
            let mut room = self.rooms[&code].clone();
            if room.advance(time)? {
                if room.empty() {
                    self.close(&code)?;
                } else {
                    self.save(room)?;
                }
            }
        }
        Ok(())
    }
    fn control(&mut self, path: &str, v: &Value, time: u64) -> Result<Value> {
        match path {
            "/api/platform/rooms" => Ok(
                json!({"rooms":self.rooms.values().map(|r|r.directory(time)).collect::<Vec<_>>()}),
            ),
            "/api/platform/results" => {
                let mut read = self
                    .db
                    .prepare("SELECT id,body FROM outbox ORDER BY rowid LIMIT 16")?;
                let mut batch = vec![];
                for data in read.query_map([], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
                })? {
                    let (id, blob) = data?;
                    batch.push(self.vault.read::<Value>(&id, &blob)?);
                }
                Ok(json!({"results":batch}))
            }
            "/api/platform/ack" => {
                let tx = self.db.transaction()?;
                for id in v["ids"].as_array().ok_or_else(changed)? {
                    tx.execute(
                        "DELETE FROM outbox WHERE id=?",
                        [id.as_str().ok_or_else(changed)?],
                    )?;
                }
                tx.commit()?;
                Ok(json!({"ok":true}))
            }
            "/api/platform/close" => {
                let code = v["code"].as_str().ok_or_else(changed)?;
                if !self.rooms.get(code).is_some_and(|r| v["id"] == r.id) {
                    return Err(changed());
                }
                self.close(code)?;
                Ok(json!({"ok":true}))
            }
            _ => Err(Error::forbidden()),
        }
    }
    fn route(&mut self, game: Game, user: User, path: &str, v: Value, time: u64) -> Result<Value> {
        // The timer and client requests share this lock. Apply expired turns
        // before looking up a seat or accepting a heartbeat.
        self.tick(time)?;
        if path.starts_with("/api/platform/") && path != "/api/platform/resume" {
            return self.control(path, &v, time);
        }
        if user.uid == "dock_service"
            || (user.uid.starts_with('g')
                && user.invite.is_empty()
                && path != "/api/platform/resume")
        {
            return Err(Error::forbidden());
        }
        let active = self.rooms.values().find(|r| r.seat(&user.uid).is_some());
        let code = v["code"].as_str().unwrap_or("").trim().to_ascii_uppercase();
        if !user.invite.is_empty()
            && (path == "/api/create"
                || active.is_some_and(|r| r.code != user.invite)
                || (!code.is_empty() && code != user.invite))
        {
            return Err(Error::forbidden());
        }
        if path == "/api/platform/resume" {
            return Ok(active.map_or_else(|| json!({"active":false}), |r| r.resume(&user.uid)));
        }
        if path == "/api/create" {
            if active.is_some() {
                return Err(changed());
            }
            let mut code = token(6).to_ascii_uppercase();
            while self.rooms.contains_key(&code) {
                code = token(6).to_ascii_uppercase();
            }
            let room = Room::create(game, code, &user, &v, time)?;
            let view = room.view(0, time);
            self.save(room)?;
            return Ok(view);
        }
        if path == "/api/join" && active.is_some_and(|r| r.code != code) {
            return Err(Error::new(409, "请先离开当前房间"));
        }
        let r = self
            .rooms
            .get_mut(&code)
            .ok_or_else(|| Error::new(404, "房间已关闭"))?;
        if let Some(s) = r.seat(&user.uid) {
            if path == "/api/state" || path == "/api/join" {
                if r.paused() {
                    let mut resumed = r.clone();
                    resumed.heartbeat(s, time);
                    let view = resumed.view(s, time);
                    self.save(resumed)?;
                    return Ok(view);
                }
                r.heartbeat(s, time);
                return Ok(r.view(s, time));
            }
            if path == "/api/hint" {
                return r.checked_hint(s, &v);
            }
        }
        let mut room = r.clone();
        let mut removed = None;
        let seat = if path == "/api/join" {
            room.join(&user, &v, time)?
        } else {
            let s = room.seat(&user.uid).ok_or_else(Error::forbidden)?;
            if v["id"] != room.id {
                return Err(changed());
            }
            room.heartbeat(s, time);
            room.command(s, path, &v, time, &mut removed)?;
            if path == "/api/leave" {
                if room.empty() {
                    self.close(&code)?;
                } else {
                    self.save(room)?;
                }
                return Ok(json!({"active":false}));
            }
            room.seat(&user.uid).ok_or_else(changed)?
        };
        let mut view = room.view(seat, time);
        if let Some(uid) = removed {
            view["removed_user"] = json!(uid);
        }
        self.save(room)?;
        Ok(view)
    }
}

async fn handle(State(s): State<Service>, req: Request) -> Result<Response> {
    let (req, body) = req.into_parts();
    let field = |k: &str| {
        req.headers
            .get(k)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
    };
    let user = User {
        uid: field("x-platform-user").into(),
        name: percent_decode_str(field("x-platform-name"))
            .decode_utf8_lossy()
            .into_owned(),
        invite: field("x-platform-room").into(),
    };
    if field("x-platform-key") != s.secret.as_ref() || user.uid.is_empty() {
        return Err(Error::forbidden());
    }
    let path = req.uri.path().to_owned();
    let get = req.method == Method::GET;
    if get {
        match path.as_str() {
            "/" => {
                return Ok(response(
                    200,
                    "text/html; charset=utf-8",
                    include_str!("../../games/cards/web/index.html")
                        .replace("GAME_ID", s.game.id()),
                ))
            }
            "/table.js" => {
                return Ok(response(
                    200,
                    "text/javascript; charset=utf-8",
                    include_str!("../../games/cards/web/table.js"),
                ))
            }
            "/table.css" => {
                return Ok(response(
                    200,
                    "text/css; charset=utf-8",
                    include_str!("../../games/cards/web/table.css"),
                ))
            }
            _ => (),
        }
    }
    if path.starts_with("/api/platform/")
        && path != "/api/platform/resume"
        && (user.uid != "dock_service"
            || !user.invite.is_empty()
            || field("x-platform-role") != "member")
    {
        return Err(Error::forbidden());
    }
    if !path.starts_with("/api/")
        || get
            != matches!(
                path.as_str(),
                "/api/platform/rooms" | "/api/platform/results" | "/api/platform/resume"
            )
        || (!get && req.method != Method::POST)
    {
        return Err(Error::new(404, "未找到操作"));
    }
    let v = if get {
        Value::Null
    } else {
        let bytes = to_bytes(body, 8192)
            .await
            .map_err(|_| Error::new(400, "请检查输入"))?;
        serde_json::from_slice(&bytes)?
    };
    let value = tokio::task::spawn_blocking(move || {
        s.store
            .lock()
            .map_err(|_| Error::internal())?
            .route(s.game, user, &path, v, now())
    })
    .await
    .map_err(|_| Error::internal())??;
    Ok(Json(value).into_response())
}

pub async fn mount(catalog: &mut Catalog, private: &Path, key: &str) -> Result<()> {
    for game in [Game::Landlord, Game::Thirteen] {
        if !catalog.built_in(game.id()) {
            continue;
        }
        let store = Arc::new(Mutex::new(Store::open(
            &private.join(format!("{}.db", game.id())),
            game,
        )?));
        let state = Service {
            game,
            secret: key.into(),
            store: store.clone(),
        };
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        catalog.backends.insert(
            game.id().into(),
            format!("http://{}", listener.local_addr()?),
        );
        tokio::spawn(async move {
            let app = Router::new().fallback(handle).with_state(state);
            if let Err(e) = axum::serve(listener, app).await {
                eprintln!("Card table service stopped: {e}");
            }
        });
        tokio::spawn(async move {
            let mut clock = tokio::time::interval(Duration::from_millis(250));
            clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                clock.tick().await;
                let db = store.clone();
                if !matches!(
                    tokio::task::spawn_blocking(move || db
                        .lock()
                        .map_err(|_| Error::internal())?
                        .tick(now()))
                    .await,
                    Ok(Ok(()))
                ) {
                    eprintln!("Card table tick failed");
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests;
