//! Platform-wide admission, membership, health, and backend coordination.
use crate::{
    auth::{self, now, text, Session, Store},
    catalog::{valid_code, Change},
    history, Error, Hub, Result,
};
use axum::http::{HeaderMap, Method};
use futures_util::future::join_all;
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use sysinfo::System;
use tokio::sync::{Mutex as AsyncMutex, MutexGuard};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS configuration(id INTEGER PRIMARY KEY CHECK(id=1), settings TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS activity(uid TEXT PRIMARY KEY, seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audit(at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
                                  target TEXT NOT NULL, reason TEXT NOT NULL);
";

static HEAVY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"^/api/(?:jobs(?:/(?:[^/]+/)?(?:estimate|resume|sweep|view|checkpoint-[a-z]+|strategy))?|solve(?:/.*)?|study/.*|decisions/studies)$"
).expect("computation routes")
});

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Limits {
    humans: u64,
    rooms: u64,
    bots: u64,
    solves: u64,
    maintenance: bool,
    pause_solves: bool,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            humans: 32,
            rooms: 8,
            bots: 16,
            solves: 1,
            maintenance: false,
            pause_solves: false,
        }
    }
}

impl Limits {
    fn amended(&self, body: &Value) -> Result<Self> {
        let settings = body
            .get("limits")
            .unwrap_or(body)
            .as_object()
            .ok_or_else(|| Error::new(400, "请填写人数和房间上限"))?;
        let mut next = *self;
        for (key, value) in settings {
            let number = |lo, hi| {
                value
                    .as_u64()
                    .filter(|n| (lo..=hi).contains(n))
                    .ok_or_else(|| Error::new(400, "设置的上限超出了允许范围"))
            };
            let invalid = || Error::new(400, "请检查服务设置");
            match key.as_str() {
                "action" | "reason" => (),
                "humans" => next.humans = number(1, 128)?,
                "rooms" => next.rooms = number(1, 64)?,
                "bots" => next.bots = number(0, 64)?,
                "solves" => next.solves = number(1, 1)?,
                "maintenance" => next.maintenance = value.as_bool().ok_or_else(invalid)?,
                "pause_solves" => next.pause_solves = value.as_bool().ok_or_else(invalid)?,
                _ => return Err(invalid()),
            }
        }
        Ok(next)
    }

    fn label(&self) -> String {
        let mut s = format!(
            "房间 {} 间 · 真人 {} 人 · 电脑玩家 {} 人",
            self.rooms, self.humans, self.bots
        );
        if self.maintenance {
            s.push_str(" · 暂停创建房间");
        }
        if self.pause_solves {
            s.push_str(" · 暂停求解");
        }
        s
    }
}

const GIB: u64 = 1 << 30;
fn gib(bytes: u64) -> f64 {
    (10.0 * bytes as f64 / GIB as f64).round() / 10.0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Pressure {
    Cpu,
    Memory,
    Disk,
}

impl Pressure {
    fn refuse(self, action: &str) -> Error {
        let why = match self {
            Self::Cpu => "服务器繁忙",
            Self::Memory => "服务器可用内存不足",
            Self::Disk => "服务器存储空间不足",
        };
        Error::new(503, format!("{why}，暂时无法{action}")).code("server_busy")
    }
}

#[derive(Default, Clone, Copy, Serialize)]
struct Reading {
    cpu: f32,
    free_memory: f64,
    free_disk: Option<f64>,
    pressure_reason: Option<Pressure>,
}

#[derive(Default)]
struct Load {
    high_since: Option<Instant>,
}

impl Load {
    fn read(
        &mut self,
        time: Instant,
        cpu: f32,
        memory: (u64, u64),
        disk: Option<(u64, u64)>,
    ) -> Reading {
        let busy = if cpu > 75.0 {
            time.duration_since(*self.high_since.get_or_insert(time)) >= Duration::from_secs(30)
        } else {
            self.high_since = None;
            false
        };
        let low = |(free, total): (u64, u64), pct: u64| free < (8 * GIB).min(total / 100 * pct);
        Reading {
            cpu: (10.0 * cpu).round() / 10.0,
            free_memory: gib(memory.0),
            free_disk: disk.map(|d| gib(d.0)),
            pressure_reason: if disk.is_some_and(|d| low(d, 4)) {
                Some(Pressure::Disk)
            } else if low(memory, 15) {
                Some(Pressure::Memory)
            } else {
                busy.then_some(Pressure::Cpu)
            },
        }
    }
}

struct Resources {
    system: System,
    path: PathBuf,
    load: Load,
    last: Option<(Instant, Reading)>,
}

impl Resources {
    fn sample(&mut self) -> Reading {
        let tick = Instant::now();
        if let Some((t, value)) = self.last {
            if tick.duration_since(t) < Duration::from_secs(2) {
                return value;
            }
        }
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        let disk = fs2::statvfs(&self.path)
            .ok()
            .map(|s| (s.available_space(), s.total_space()));
        let reading = self.load.read(
            tick,
            self.system.global_cpu_usage(),
            (self.system.available_memory(), self.system.total_memory()),
            disk,
        );
        self.last = Some((tick, reading));
        reading
    }
}

// Accept only public directory fields. Do not round-trip a backend's raw report.
#[derive(Deserialize, Serialize)]
struct Player {
    name: String,
    #[serde(default)]
    uid: String,
    seat: u64,
    online: bool,
    bot: bool,
    host: bool,
    #[serde(default)]
    autoplay: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    team: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct Room {
    #[serde(default, skip_deserializing)]
    game: String,
    code: String,
    id: String,
    phase: String,
    capacity: u64,
    solo: bool,
    can_join: bool,
    #[serde(default)]
    listed: bool,
    #[serde(default, skip_serializing)]
    blocked: HashSet<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    buy_in: Option<u64>,
    #[serde(skip_deserializing)]
    humans: u64,
    #[serde(skip_deserializing)]
    bots: u64,
    #[serde(skip_deserializing)]
    delegated: u64,
    players: Vec<Player>,
}

impl Room {
    fn initialize(&mut self, game: &str) -> Result<()> {
        if !valid_code(&self.code)
            || self.id.is_empty()
            || self.players.len() as u64 > self.capacity
        {
            return Err(Error::new(503, "暂时无法读取房间信息"));
        }
        self.game = game.into();
        self.bots = self.players.iter().filter(|p| p.bot).count() as u64;
        self.humans = self.players.len() as u64 - self.bots;
        self.delegated = self.players.iter().filter(|p| !p.bot && p.autoplay).count() as u64;
        Ok(())
    }
    fn player(&self, uid: &str) -> Option<&Player> {
        self.players.iter().find(|p| p.uid == uid)
    }

    // The public projection is deliberately narrower than either an owner's
    // room or the trusted directory. Older games must opt in to discovery.
    fn listing(&self, uid: &str) -> Option<Value> {
        if !self.listed
            || self.solo
            || !self.can_join
            || self.players.len() as u64 >= self.capacity
            || self.player(uid).is_some()
            || self.blocked.contains(uid)
        {
            return None;
        }
        let host = self.players.iter().find(|p| p.host && !p.bot && p.online)?;
        Some(json!({
            "game":self.game, "id":self.id, "code":self.code, "host":host.name,
            "humans":self.humans, "bots":self.bots, "capacity":self.capacity,
            "buy_in":self.buy_in
        }))
    }
}

#[derive(Deserialize)]
struct Report {
    rooms: Vec<Room>,
    #[serde(default)]
    solves: u64,
}

#[derive(Default)]
struct Directory {
    rooms: Vec<Room>,
    unavailable: Vec<String>,
    solves: u64,
}

impl Directory {
    fn humans(&self) -> u64 {
        self.rooms.iter().map(|r| r.humans).sum()
    }
    fn bots(&self) -> u64 {
        self.rooms.iter().map(|r| r.bots + r.delegated).sum()
    }

    fn check(
        &self,
        change: &Change,
        game: &str,
        uid: &str,
        limits: Limits,
        pressure: Option<Pressure>,
    ) -> Result<()> {
        if !self.unavailable.is_empty() {
            return Err(Error::new(503, "正在恢复房间，请稍后再试").code("directory_unavailable"));
        }
        let lookup = |code: &str| self.rooms.iter().find(|r| r.game == game && r.code == code);
        let extra = match change {
            Change::Create(bots) => {
                if limits.maintenance {
                    return Err(Error::new(503, "维护期间暂停创建房间，已有对局可以继续")
                        .code("maintenance"));
                }
                if let Some(reason) = pressure {
                    return Err(reason.refuse("创建房间"));
                }
                if self
                    .rooms
                    .iter()
                    .any(|r| r.player(uid).is_some_and(|p| p.host))
                {
                    return Err(Error::new(409, "你已有房间，请先返回原房间或转让房主")
                        .code("already_host"));
                }
                if self.rooms.len() as u64 >= limits.rooms {
                    return Err(Error::new(429, "房间数量已达上限，请稍后再试").code("rooms_full"));
                }
                *bots
            }
            Change::Join(code) => {
                if lookup(code).and_then(|r| r.player(uid)).is_some() {
                    return Ok(());
                }
                0
            }
            Change::Delegate(code) => {
                if lookup(code)
                    .and_then(|r| r.player(uid))
                    .is_some_and(|p| p.autoplay)
                {
                    return Ok(());
                }
                1
            }
            Change::Fill(code) => {
                let r = lookup(code)
                    .ok_or_else(|| Error::new(409, "房间已关闭或有变化，请刷新后重试"))?;
                r.capacity.saturating_sub(r.players.len() as u64)
            }
            Change::AddBot => 1,
        };
        if matches!(change, Change::Create(_) | Change::Join(_)) && self.humans() >= limits.humans {
            return Err(Error::new(429, "在线人数已达上限，请稍后再试").code("seats_full"));
        }
        // Pressure stops new rooms and solves. Existing tables can keep
        // playing, including delegation, within the configured seat cap.
        if extra > 0 && self.bots().saturating_add(extra) > limits.bots {
            let message = match change {
                Change::Delegate(_) => "全站电脑席位已满，暂时无法开启托管",
                Change::Fill(_) => "电脑席位不足，请邀请好友入座或稍后再试",
                _ => "全站电脑席位不足，请稍后再试",
            };
            return Err(Error::new(429, message).code("bots_full"));
        }
        Ok(())
    }
}

pub struct Operations {
    gate: AsyncMutex<()>,
    flushing: AsyncMutex<()>,
    resources: Mutex<Resources>,
    limits: Mutex<Limits>,
}

impl Operations {
    pub fn new(store: &Store) -> Result<Self> {
        let db = store.db()?;
        db.execute_batch(SCHEMA)?;
        history::initialize(&db)?;
        let file: String = db.query_row("PRAGMA database_list", [], |r| r.get(2))?;
        let mut path = PathBuf::from(file);
        if !path.pop() || path.as_os_str().is_empty() {
            path = std::env::current_dir()?;
        }
        let mut resources = Resources {
            path,
            load: Load::default(),
            last: None,
            system: System::new(),
        };
        resources.sample();
        let saved: Option<String> = db
            .query_row("SELECT settings FROM configuration WHERE id=1", [], |r| {
                r.get(0)
            })
            .optional()?;
        let limits = match saved {
            Some(saved) => Limits::default().amended(&serde_json::from_str(&saved)?)?,
            None => Limits::default(),
        };
        Ok(Self {
            gate: AsyncMutex::new(()),
            flushing: AsyncMutex::new(()),
            resources: Mutex::new(resources),
            limits: Mutex::new(limits),
        })
    }

    fn limits(&self) -> Result<Limits> {
        Ok(*self.limits.lock().map_err(|_| Error::internal())?)
    }
    fn sample(&self) -> Result<Reading> {
        Ok(self
            .resources
            .lock()
            .map_err(|_| Error::internal())?
            .sample())
    }
}

impl Hub {
    pub fn seen(&self, session: &Session) -> Result<()> {
        self.store.db()?.execute(
            "INSERT INTO activity VALUES(?,?)
          ON CONFLICT(uid) DO UPDATE SET seen=excluded.seen WHERE seen<=excluded.seen-10",
            params![session.uid, now()],
        )?;
        Ok(())
    }

    async fn call(&self, game: &str, op: &str, body: Option<Value>) -> Result<Value> {
        let base = self
            .catalog
            .backends
            .get(game)
            .ok_or_else(|| Error::new(400, "当前无法执行此操作"))?;
        if !matches!(op, "rooms" | "close" | "results" | "ack") {
            return Err(Error::new(400, "当前无法执行此操作"));
        }
        let mut headers = self.headers(game, "dock_service", "", "")?;
        headers.insert(
            "x-platform-role",
            axum::http::HeaderValue::from_static("member"),
        );
        let url = format!("{base}/api/platform/{op}");
        let req = match body {
            Some(v) => self.client.post(url).json(&v),
            None => self.client.get(url),
        };
        let response = req
            .headers(headers)
            .timeout(Duration::from_secs(4))
            .send()
            .await?;
        if response.status() != 200 {
            let status = match response.status().as_u16() {
                404 | 409 => 409,
                _ => 503,
            };
            return Err(Error::new(status, "房间有变化，请刷新后重试"));
        }
        Ok(response.json().await?)
    }

    async fn room_report(&self, game: &str) -> Result<Report> {
        let mut report: Report = serde_json::from_value(self.call(game, "rooms", None).await?)?;
        for room in &mut report.rooms {
            room.initialize(game)?;
        }
        Ok(report)
    }

    async fn directory(&self) -> Directory {
        let reports = join_all(
            self.catalog
                .supporting("rooms")
                .map(|key| async move { (key, self.room_report(key).await) }),
        )
        .await;
        let mut directory = Directory::default();
        for (key, report) in reports {
            match report {
                Ok(report) => {
                    directory.rooms.extend(report.rooms);
                    directory.solves = directory.solves.saturating_add(report.solves);
                }
                Err(_) => directory.unavailable.push(key.into()),
            }
        }
        directory
    }

    async fn poll(&self, game: &str) -> Result<()> {
        let mut data = self.call(game, "results", None).await?;
        let entries = data.get_mut("results").ok_or_else(Error::internal)?.take();
        if entries.as_array().is_some_and(Vec::is_empty) {
            return Ok(());
        }
        let batch = tokio::task::spawn_blocking(move || history::prepare(entries))
            .await
            .map_err(|_| Error::internal())??;
        let ids = history::accept(&mut *self.store.db()?, game, batch)?;
        self.call(game, "ack", Some(json!({"ids":ids}))).await?;
        Ok(())
    }

    pub async fn sync_results(&self) {
        let _guard = self.ops.flushing.lock().await;
        join_all(self.catalog.supporting("history").map(|game| async move {
            if let Err(error) = self.poll(game).await {
                if error.status != 503 {
                    eprintln!("Result import failed for {game} ({})", error.status);
                }
            }
        }))
        .await;
    }

    pub async fn ops_maintain(&self) {
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if self.ops.sample().is_err() {
                eprintln!("Host monitoring unavailable");
            }
            self.sync_results().await;
        }
    }

    // The proxy holds the guard through the backend write. Otherwise a simultaneous
    // create on another game could still observe the same free seat.
    pub async fn admission(
        &self,
        session: &Session,
        game: &str,
        method: &Method,
        path: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<Option<MutexGuard<'_, ()>>> {
        if method != Method::POST {
            return Ok(None);
        }
        if HEAVY.is_match(path) {
            if self.ops.limits()?.pause_solves {
                return Err(Error::new(503, "管理员已暂停新求解任务").code("solves_paused"));
            }
            if let Some(reason) = self.ops.sample()?.pressure_reason {
                return Err(reason.refuse("开始新的求解任务"));
            }
        }
        let Some(change) = self.catalog.admission(game, path, headers, body)? else {
            return Ok(None);
        };
        let gate = self.ops.gate.lock().await;
        let directory = self.directory().await;
        self.require_active(session)?;
        directory.check(
            &change,
            game,
            &session.uid,
            self.ops.limits()?,
            self.ops.sample()?.pressure_reason,
        )?;
        Ok(Some(gate))
    }

    pub async fn games(&self) -> Result<Value> {
        let directory = self.directory().await;
        Ok(json!({"games":self.catalog.public,
            "maintenance":self.ops.limits()?.maintenance,"unavailable":directory.unavailable}))
    }

    pub async fn lobby(&self, user: &Session) -> Result<Value> {
        let directory = self.directory().await;
        let mut mine = Vec::new();
        let mut public = Vec::new();
        for r in &directory.rooms {
            if !user.game.is_empty() && (user.game != r.game || user.room != r.code) {
                continue;
            }
            if let Some(p) = r.player(&user.uid) {
                let mut item = serde_json::to_value(r)?;
                item.as_object_mut()
                    .ok_or_else(Error::internal)?
                    .remove("players");
                item["host"] = json!(p.host);
                item["url"] = json!(self.catalog.room_link(&r.game, &r.code, r.buy_in));
                mine.push(item);
            } else if user.game.is_empty() {
                if let Some(item) = r.listing(&user.uid) {
                    public.push(item);
                }
            }
        }
        Ok(
            json!({"games":self.catalog.public,"rooms":mine,"publicRooms":public,
            "maintenance":self.ops.limits()?.maintenance,"unavailable":directory.unavailable}),
        )
    }

    pub async fn find(&self, uid: &str, body: &Value) -> Result<Value> {
        let code = text(body, "code")?.trim().to_ascii_uppercase();
        if !valid_code(&code) {
            return Err(Error::new(400, "请输入 6 位房间号"));
        }
        let directory = self.directory().await;
        if body.get("listing").is_some() || body.get("game").is_some() {
            let game = text(body, "game")?;
            let id = text(body, "listing")?;
            if directory.unavailable.iter().any(|key| key == game) {
                return Err(Error::new(503, "暂时无法查询房间，请稍后再试"));
            }
            let room = directory
                .rooms
                .iter()
                .find(|r| {
                    r.game == game && r.code == code && r.id == id && r.listing(uid).is_some()
                })
                .ok_or_else(|| Error::new(409, "该房间已不可加入，请选择其他房间"))?;
            let mut url = self.catalog.room_link(game, &code, room.buy_in);
            url.push('&');
            url.push_str(
                &serde_urlencoded::to_string([("listing", id)]).map_err(|_| Error::internal())?,
            );
            return Ok(json!({"matches":[{"game":game,"url":url}],"unavailable":[]}));
        }
        let matches: Vec<_> = directory
            .rooms
            .iter()
            .filter(|r| r.code == code && r.can_join && !r.solo && !r.blocked.contains(uid))
            .map(|r| json!({"game":r.game,"url":self.catalog.room_link(&r.game,&r.code,r.buy_in)}))
            .collect();
        Ok(json!({"matches":matches,"unavailable":directory.unavailable}))
    }

    pub async fn admin(&self, rooms_only: bool) -> Result<Value> {
        let directory = self.directory().await;
        let reading = self.ops.sample()?;
        let mut usage = serde_json::to_value(reading)?;
        usage["pressure"] = json!(reading.pressure_reason.is_some());
        usage["humans"] = json!(directory.humans());
        usage["bots"] = json!(directory.bots());
        usage["rooms"] = json!(directory.rooms.len());
        usage["delegated"] = json!(directory.rooms.iter().map(|r| r.delegated).sum::<u64>());
        usage["solves"] = json!(directory.solves);
        let mut report = json!({"usage":usage,"rooms":directory.rooms,
            "unavailable":directory.unavailable,"limits":self.ops.limits()?});
        if !rooms_only {
            let users = members(&*self.store.db()?, &directory)?;
            report["usage"]["online"] = json!(users.iter().filter(|u| u["online"] == true).count());
            report["users"] = json!(users);
            report["audit"] = json!(audit_log(&*self.store.db()?)?);
        }
        Ok(report)
    }

    pub async fn update(&self, user: &Session, body: &Value) -> Result<Value> {
        if user.uid != "owner" || !user.game.is_empty() {
            return Err(Error::forbidden());
        }
        let op = text(body, "action")?;
        let mut reason = text(body, "reason")?.trim().to_owned();
        if op != "limits" && !(1..=160).contains(&reason.chars().count()) {
            return Err(Error::new(400, "请填写操作原因，最多 160 字"));
        }
        let _guard = self.ops.gate.lock().await;
        self.require_active(user)?;
        let (game, code) = (text(body, "game")?, text(body, "code")?);
        if matches!(op, "close" | "revoke") {
            let id = text(body, "id")?;
            if !self
                .directory()
                .await
                .rooms
                .iter()
                .any(|r| r.game == game && r.id == id && r.code == code)
            {
                return Err(Error::new(409, "房间已关闭或有变化，请刷新后重试"));
            }
            self.require_active(user)?;
            if op == "close" {
                self.call(game, "close", Some(json!({"id":id,"code":code})))
                    .await?;
            }
        }

        // Persist changes and their audit record in the same SQLite transaction.
        {
            let mut db = self.store.db()?;
            let tx = db.transaction()?;
            let mut limits = self.ops.limits.lock().map_err(|_| Error::internal())?;
            let mut next = *limits;
            let target = match op {
                "limits" => {
                    next = limits.amended(body)?;
                    reason = next.label();
                    tx.execute(
                        "INSERT OR REPLACE INTO configuration VALUES(1,?)",
                        [serde_json::to_string(&next)?],
                    )?;
                    "全站".into()
                }
                "revoke" | "close" => {
                    tx.execute(
                        "DELETE FROM invites WHERE game=? AND room=?",
                        params![game, code],
                    )?;
                    format!("{game} · {code}")
                }
                "enable" | "disable" | "logout" => change_user(&tx, op, text(body, "uid")?)?,
                _ => return Err(Error::new(404, "操作不存在")),
            };
            tx.execute(
                "INSERT INTO audit VALUES(?,?,?,?,?)",
                params![now(), user.uid, op, target, reason],
            )?;
            tx.commit()?;
            *limits = next;
        }
        if matches!(op, "disable" | "logout") {
            self.invalidate()?;
        }
        Ok(json!({"ok":true}))
    }
}

fn members(db: &Connection, directory: &Directory) -> Result<Vec<Value>> {
    let online: HashSet<&str> = directory
        .rooms
        .iter()
        .flat_map(|r| &r.players)
        .filter(|p| p.online && !p.uid.is_empty())
        .map(|p| p.uid.as_str())
        .collect();
    let time = now();
    let mut stmt = db.prepare(
        "SELECT a.uid,username,name,0 guest,coalesce(t.seen,0) last_seen,
              d.uid IS NOT NULL disabled,s.uid IS NOT NULL live
         FROM accounts a LEFT JOIN activity t USING(uid) LEFT JOIN disabled d USING(uid)
         LEFT JOIN sessions s ON a.uid=s.uid AND s.expires>?1
         UNION ALL SELECT s.uid,'',s.guest_name,1,coalesce(t.seen,0),0,1
         FROM sessions s LEFT JOIN activity t USING(uid) WHERE game<>'' AND expires>?1
         ORDER BY last_seen DESC",
    )?;
    let mut rows = stmt.query([time])?;
    let mut users = vec![];
    while let Some(row) = rows.next()? {
        let uid = row.get::<_, String>(0)?;
        let last = row.get::<_, i64>(4)?;
        let here = row.get::<_, bool>(6)? && (last > time - 45 || online.contains(uid.as_str()));
        users.push(json!({"id":uid,"username":row.get::<_,String>(1)?,"name":row.get::<_,String>(2)?,
            "guest":row.get::<_,bool>(3)?,"last_seen":last,"disabled":row.get::<_,bool>(5)?,"online":here}));
    }
    Ok(users)
}

fn audit_log(db: &Connection) -> Result<Vec<Value>> {
    let mut stmt =
        db.prepare("SELECT at,actor,action,target,reason FROM audit ORDER BY rowid DESC LIMIT 50")?;
    let mut rows = stmt.query([])?;
    let mut entries = vec![];
    while let Some(r) = rows.next()? {
        entries.push(json!({"at":r.get::<_,i64>(0)?,"actor":r.get::<_,String>(1)?,
            "action":r.get::<_,String>(2)?,"target":r.get::<_,String>(3)?,"reason":r.get::<_,String>(4)?}));
    }
    Ok(entries)
}

fn change_user(tx: &Transaction<'_>, op: &str, uid: &str) -> Result<String> {
    if uid == "owner" {
        return Err(Error::new(403, "不能对自己的账号执行此操作"));
    }
    let member: Option<String> = tx
        .query_row("SELECT username FROM accounts WHERE uid=?", [uid], |r| {
            r.get(0)
        })
        .optional()?;
    let session: Option<(String, Option<String>)> = tx
        .query_row(
            "SELECT token,guest_name FROM sessions WHERE uid=?",
            [uid],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let name = member
        .or_else(|| {
            session
                .as_ref()
                .filter(|_| op == "logout")
                .and_then(|(_, name)| name.clone())
        })
        .ok_or_else(|| Error::new(404, "未找到该账号"))?;
    if op == "disable" {
        tx.execute("INSERT OR IGNORE INTO disabled VALUES(?)", [uid])?;
        tx.execute("DELETE FROM invites WHERE uid=?", [uid])?;
    }
    if op == "enable" {
        tx.execute("DELETE FROM disabled WHERE uid=?", [uid])?;
    } else if let Some((hash, _)) = session {
        auth::remove(tx, &hash, "logout")?;
    }
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn directory() -> Result<Directory> {
        let mut room: Room = serde_json::from_value(json!({
            "id":"instance","code":"ABCDEF","phase":"waiting","solo":false,"can_join":true,"capacity":4,
            "secret":"hidden","players":[{"uid":"owner","name":"Anna","seat":0,"bot":false,
                "host":true,"online":true,"hand":["As","Ah"]}]
        }))?;
        room.initialize("gd")?;
        let json = serde_json::to_string(&room)?;
        assert!(!json.contains("secret") && !json.contains("hand"));
        Ok(Directory {
            rooms: vec![room],
            ..Default::default()
        })
    }

    #[test]
    fn room_discovery_requires_an_open_seat_and_reveals_only_the_host() -> Result<()> {
        let mut d = directory()?;
        let r = &mut d.rooms[0];
        assert!(r.listing("guest").is_none());
        r.listed = true;
        r.blocked.insert("removed".into());
        assert_eq!(
            r.listing("other"),
            Some(json!({
                "id":"instance","code":"ABCDEF","game":"gd","capacity":4,
                "host":"Anna","humans":1,"bots":0,"buy_in":null
            }))
        );
        assert!(r.listing("owner").is_none());
        assert!(r.listing("removed").is_none());
        assert!(!serde_json::to_string(&r)?.contains("removed"));
        r.solo = true;
        assert!(r.listing("other").is_none());
        r.solo = false;
        r.can_join = false;
        assert!(r.listing("other").is_none());
        r.can_join = true;
        r.players[0].online = false;
        assert!(r.listing("other").is_none());
        r.players[0].online = true;
        r.capacity = 1;
        assert!(r.listing("other").is_none());
        Ok(())
    }

    #[test]
    fn protect_new_allocations_but_keep_existing_seats() -> Result<()> {
        let mut d = directory()?;
        let base = Limits::default();
        assert_eq!(
            d.check(&Change::Create(0), "poker", "owner", base, None)
                .unwrap_err()
                .data["code"],
            "already_host"
        );
        assert_eq!(
            d.check(
                &Change::Create(0),
                "poker",
                "another",
                Limits {
                    maintenance: true,
                    ..base
                },
                Some(Pressure::Disk)
            )
            .unwrap_err()
            .data["code"],
            "maintenance"
        );
        let limits = base.amended(&json!({"limits":{"humans":1,"bots":2}}))?;
        assert_eq!(
            d.check(&Change::Fill("ABCDEF".into()), "gd", "owner", limits, None)
                .unwrap_err()
                .data["code"],
            "bots_full"
        );
        d.check(
            &Change::Join("ABCDEF".into()),
            "gd",
            "owner",
            limits,
            Some(Pressure::Disk),
        )?;
        assert_eq!(
            d.check(
                &Change::Join("ABCDEF".into()),
                "gd",
                "another",
                limits,
                None
            )
            .unwrap_err()
            .data["code"],
            "seats_full"
        );
        assert!(d
            .check(
                &Change::Join("ABCDEF".into()),
                "poker",
                "owner",
                limits,
                None
            )
            .is_err());
        assert!(d
            .check(&Change::Create(u64::MAX), "poker", "another", base, None)
            .is_err());
        d.unavailable.push("poker".into());
        assert_eq!(
            d.check(&Change::Create(0), "gd", "another", base, None)
                .unwrap_err()
                .data["code"],
            "directory_unavailable"
        );
        Ok(())
    }

    #[test]
    fn limits_validate_types_and_count_delegated_seats() -> Result<()> {
        let mut d = directory()?;
        let base = Limits::default();
        for invalid in [
            json!({"rooms":0}),
            json!({"humans":true}),
            json!({"bots":1.2}),
            json!({"maintenance":0}),
            json!({"solves":2}),
            json!({"other":true}),
        ] {
            assert!(base.amended(&invalid).is_err());
        }
        d.rooms[0].players[0].autoplay = true;
        d.rooms[0].initialize("gd")?;
        assert_eq!((d.humans(), d.bots()), (1, 1));
        let capped = base.amended(&json!({"bots":0}))?;
        d.check(
            &Change::Delegate("ABCDEF".into()),
            "gd",
            "owner",
            capped,
            None,
        )?;
        assert!(d
            .check(&Change::AddBot, "poker", "another", capped, None)
            .is_err());
        assert!(d
            .check(
                &Change::Delegate("ABCDEF".into()),
                "gd",
                "another",
                capped,
                None
            )
            .is_err());
        Ok(())
    }

    #[test]
    fn pressure_blocks_new_rooms_but_not_existing_table_controls() -> Result<()> {
        let d = directory()?;
        let limits = Limits::default();
        for cause in [Pressure::Disk, Pressure::Memory, Pressure::Cpu] {
            let reason = Some(cause);
            let err = d
                .check(&Change::Create(0), "gd", "new", limits, reason)
                .unwrap_err();
            assert_eq!(err.status, 503);
            assert_eq!(err.data["code"], "server_busy");
            d.check(
                &Change::Delegate("ABCDEF".into()),
                "gd",
                "owner",
                limits,
                reason,
            )?;
            d.check(
                &Change::Fill("ABCDEF".into()),
                "gd",
                "owner",
                limits,
                reason,
            )?;
            d.check(&Change::AddBot, "poker", "owner", limits, reason)?;
            let full = Limits { bots: 0, ..limits };
            let err = d
                .check(
                    &Change::Delegate("ABCDEF".into()),
                    "gd",
                    "owner",
                    full,
                    reason,
                )
                .unwrap_err();
            assert_eq!(err.status, 429);
            assert_eq!(err.data["code"], "bots_full");
        }
        Ok(())
    }

    #[test]
    fn cpu_requires_sustained_load_but_memory_and_disk_respond_immediately() {
        let start = Instant::now();
        let mut load = Load::default();
        let enough = (16 * GIB, 64 * GIB);
        for (second, cpu, expected) in [
            (0, 81.0, None),
            (29, 81.0, None),
            (30, 81.0, Some(Pressure::Cpu)),
            (31, 73.0, None),
            (32, 90.0, None),
        ] {
            assert_eq!(
                load.read(
                    start + Duration::from_secs(second),
                    cpu,
                    enough,
                    Some(enough)
                )
                .pressure_reason,
                expected
            );
        }
        assert_eq!(
            load.read(start, 0.0, (GIB, 16 * GIB), Some(enough))
                .pressure_reason,
            Some(Pressure::Memory)
        );
        assert_eq!(
            load.read(start, 0.0, enough, Some((8 * GIB - 1, 512 * GIB)))
                .pressure_reason,
            Some(Pressure::Disk)
        );
        assert_eq!(
            load.read(start, 0.0, enough, Some((8 * GIB, 512 * GIB)))
                .pressure_reason,
            None
        );
        assert_eq!(
            load.read(start, 0.0, (GIB, 4 * GIB), Some((GIB, 16 * GIB)))
                .pressure_reason,
            None
        );
    }
}
