//! An optional single-writer store. Each room and its just-completed deal
//! enter the same SQLite transaction, before any player or gateway sees them.
use super::*;
use chacha20poly1305::{
    aead::{Aead, Payload},
    KeyInit, XChaCha20Poly1305, XNonce,
};
use rusqlite::{params, Connection};
use std::{
    env, fs, io,
    path::Path as FilePath,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex as DbMutex,
    },
};

// Keep monotonic time across process lifetimes, excluding server downtime.
// One small, shared clock record per second avoids rewriting every replay.
pub(super) struct Store {
    db: DbMutex<Connection>,
    cipher: XChaCha20Poly1305,
    platform: bool,
    offset: Duration,
    started: Instant,
    failed: AtomicBool,
}

fn damaged() -> io::Error {
    io::Error::other("Cannot authenticate GuanDan data. Check storage, key and account mode.")
}

pub(super) fn unavailable() -> (StatusCode, Json<Value>) {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        Json(json!({"error":"暂时无法保存牌局，请稍后重试"})),
    )
}

pub(super) async fn guard(
    State(store): State<Arc<Store>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    if !store.failed() {
        let response = next.run(req).await;
        if !store.failed() {
            return response;
        }
    }
    unavailable().into_response()
}

impl Store {
    pub(super) fn from_env(platform: Option<&str>) -> io::Result<Option<Arc<Self>>> {
        let path = env::var_os("GUANDANLAB_STATE");
        let key = env::var_os("GUANDANLAB_STATE_KEY_FILE");
        if path.is_none() && key.is_none() {
            return Ok(None);
        }
        let invalid = || {
            io::Error::other(
                "Set GUANDANLAB_STATE and GUANDANLAB_STATE_KEY_FILE (a separate 64-digit hex key)",
            )
        };
        let file = path
            .filter(|v| !v.is_empty() && v != ":memory:")
            .ok_or_else(invalid)?;
        let text = fs::read_to_string(key.ok_or_else(invalid)?)?;
        let hex = text.trim();
        if hex.len() != 64
            || !hex.bytes().all(|b| b.is_ascii_hexdigit())
            || platform.is_some_and(|k| k.eq_ignore_ascii_case(hex))
        {
            return Err(invalid());
        }
        let raw: [u8; 32] =
            std::array::from_fn(|i| u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).unwrap());
        if raw == [0; 32] {
            return Err(invalid());
        }
        Ok(Some(Arc::new(Self::open(
            FilePath::new(&file),
            raw,
            platform.is_some(),
        )?)))
    }

    fn open(path: &FilePath, raw: [u8; 32], platform: bool) -> io::Result<Self> {
        use rusqlite::OpenFlags as Flags;
        let mut db = Connection::open_with_flags(
            path,
            Flags::SQLITE_OPEN_READ_WRITE | Flags::SQLITE_OPEN_CREATE,
        )
        .map_err(io::Error::other)?;
        db.busy_timeout(Duration::ZERO).map_err(io::Error::other)?;
        db.execute_batch(
            "PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL;
                          PRAGMA temp_store=MEMORY;",
        )
        .map_err(io::Error::other)?;
        let cipher = XChaCha20Poly1305::new((&raw).into());
        let tx = db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Exclusive)
            .map_err(io::Error::other)?;
        let empty: bool = tx
            .query_row("SELECT count(*)=0 FROM sqlite_master", [], |r| r.get(0))
            .map_err(io::Error::other)?;
        let offset = if empty {
            tx.execute_batch(
                "CREATE TABLE clock (id INTEGER PRIMARY KEY CHECK(id=1), body BLOB NOT NULL);
                 CREATE TABLE rooms (id TEXT PRIMARY KEY, body BLOB NOT NULL);
                 CREATE TABLE results (id TEXT PRIMARY KEY, body BLOB NOT NULL);",
            )
            .map_err(io::Error::other)?;
            let blob = seal(
                &cipher,
                platform,
                "clock",
                &serde_json::to_vec(&Duration::ZERO)?,
            )?;
            tx.execute("INSERT INTO clock VALUES (1, ?)", [blob])
                .map_err(io::Error::other)?;
            Duration::ZERO
        } else {
            let blob: Vec<u8> = tx
                .query_row("SELECT body FROM clock WHERE id=1", [], |r| r.get(0))
                .map_err(io::Error::other)?;
            serde_json::from_slice(&unseal(&cipher, platform, "clock", &blob)?)?
        };
        tx.commit().map_err(io::Error::other)?;
        Ok(Self {
            db: DbMutex::new(db),
            cipher,
            platform,
            offset,
            started: Instant::now(),
            failed: AtomicBool::new(false),
        })
    }

    fn elapsed(&self) -> Duration {
        self.offset + self.started.elapsed()
    }

    fn read(&self, kind: &str) -> io::Result<Vec<(String, Vec<u8>)>> {
        let sql = match kind {
            "rooms" => "SELECT id, body FROM rooms ORDER BY rowid",
            "results" => "SELECT id, body FROM results ORDER BY rowid",
            _ => unreachable!(),
        };
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare(sql).map_err(io::Error::other)?;
        let mut rows = stmt.query([]).map_err(io::Error::other)?;
        let mut data = Vec::new();
        while let Some(row) = rows.next().map_err(io::Error::other)? {
            let id: String = row.get(0).map_err(io::Error::other)?;
            let bytes = row
                .get_ref(1)
                .map_err(io::Error::other)?
                .as_blob()
                .map_err(io::Error::other)?;
            data.push((
                id.clone(),
                unseal(&self.cipher, self.platform, &format!("{kind}/{id}"), bytes)?,
            ));
        }
        Ok(data)
    }

    pub(super) fn results(&self) -> io::Result<Vec<(String, String)>> {
        self.read("results")?
            .into_iter()
            .map(|(id, data)| {
                let text = String::from_utf8(data).map_err(|_| damaged())?;
                Ok((id, text))
            })
            .collect()
    }

    pub(super) fn acknowledge(&self, id: &str) -> io::Result<()> {
        self.db
            .lock()
            .unwrap()
            .execute("DELETE FROM results WHERE id=?", [id])
            .map_err(io::Error::other)?;
        Ok(())
    }

    fn commit(&self, room: &Room) -> io::Result<()> {
        let id = &room.instance;
        let bytes = if room.players.iter().any(Option::is_some) {
            let data = serde_json::to_vec(&(self.elapsed(), room))?;
            Some(seal(
                &self.cipher,
                self.platform,
                &format!("rooms/{id}"),
                &data,
            )?)
        } else {
            None
        };
        let mut db = self.db.lock().unwrap();
        if self.failed() {
            return Err(io::Error::other("GuanDan storage unavailable"));
        }
        let tx = db.transaction().map_err(io::Error::other)?;
        if let Some(bytes) = bytes {
            tx.execute(
                "INSERT INTO rooms VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
                params![id, bytes],
            )
            .map_err(io::Error::other)?;
        } else {
            tx.execute("DELETE FROM rooms WHERE id=?", [id])
                .map_err(io::Error::other)?;
        }
        if let Some((result, text)) = room.report.pending() {
            let body = seal(
                &self.cipher,
                self.platform,
                &format!("results/{result}"),
                text.as_bytes(),
            )?;
            tx.execute("INSERT INTO results VALUES (?, ?)", params![result, body])
                .map_err(io::Error::other)?;
        }
        tx.commit().map_err(io::Error::other)
    }

    fn stop(&self, e: io::Error) {
        if !self.failed.swap(true, Ordering::SeqCst) {
            eprintln!("GuanDan storage error. Restore the database and restart the service: {e}");
        }
    }

    pub(super) fn failed(&self) -> bool {
        self.failed.load(Ordering::SeqCst)
    }

    pub(super) fn tick(&self) {
        if self.failed() {
            return;
        }
        let write = || -> io::Result<()> {
            let blob = seal(
                &self.cipher,
                self.platform,
                "clock",
                &serde_json::to_vec(&self.elapsed())?,
            )?;
            self.db
                .lock()
                .unwrap()
                .execute("UPDATE clock SET body=? WHERE id=1", [blob])
                .map_err(io::Error::other)?;
            Ok(())
        };
        if let Err(e) = write() {
            self.stop(e);
        }
    }
}

fn seal(
    cipher: &XChaCha20Poly1305,
    platform: bool,
    label: &str,
    data: &[u8],
) -> io::Result<Vec<u8>> {
    let nonce = rand::random::<[u8; 24]>();
    let context = format!("guandanlab/v1/{platform}/{label}");
    let encrypted = cipher
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: data,
                aad: context.as_bytes(),
            },
        )
        .map_err(|_| damaged())?;
    Ok([nonce.as_slice(), &encrypted].concat())
}

fn unseal(
    cipher: &XChaCha20Poly1305,
    platform: bool,
    label: &str,
    blob: &[u8],
) -> io::Result<Vec<u8>> {
    let (nonce, data) = blob.split_at_checked(24).ok_or_else(damaged)?;
    let context = format!("guandanlab/v1/{platform}/{label}");
    cipher
        .decrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: data,
                aad: context.as_bytes(),
            },
        )
        .map_err(|_| damaged())
}

impl Server {
    pub(super) fn recover(&mut self, dir: Option<&FilePath>) -> io::Result<()> {
        let Some(store) = &self.store else {
            return Ok(());
        };
        if let Some(outbox) = &mut self.outbox {
            outbox.restore(store.clone())?;
        }
        let mut users = HashSet::new();
        let mut rooms = HashMap::new();
        for (id, bytes) in store.read("rooms")? {
            let (at, mut room): (Duration, Room) = serde_json::from_slice(&bytes)?;
            if room.instance != id
                || room.players.iter().all(Option::is_none)
                || rooms.contains_key(&room.code)
                || rooms.len() >= 512
            {
                return Err(damaged());
            }
            let elapsed = store.offset.saturating_sub(at);
            room.touched = room.touched.checked_sub(elapsed).unwrap_or(room.touched);
            for p in room.players.iter_mut().flatten() {
                if p.id.is_some() != store.platform
                    || p.id.as_ref().is_some_and(|id| !users.insert(id.clone()))
                {
                    return Err(damaged());
                }
                if p.status == Status::Online {
                    p.status = Status::Returning;
                    p.seen = Instant::now();
                } else {
                    p.seen = p.seen.checked_sub(elapsed).unwrap_or(p.seen);
                }
            }
            for c in [&mut room.clock, &mut room.next_deal].into_iter().flatten() {
                if c.since.take().is_some() {
                    c.spent += elapsed;
                }
            }
            if let Some(game) = &room.game {
                // These derived counts are omitted from all serialized
                // decisions, including the private recovery snapshots.
                for decision in room.decisions.iter_mut().flatten() {
                    let events = game.events.get(..decision.index).ok_or_else(damaged)?;
                    decision.tracked_counts = public_tally(events);
                }
            }
            room.store = self.store.clone();
            room.report.queue = self.outbox.clone();
            if room
                .game
                .as_ref()
                .is_some_and(|g| !g.phase.ends_with("_end"))
                || room.ready.contains(&true)
            {
                room.reserve_result()
                    .map_err(|_| io::Error::other("Missing result queue capacity"))?;
            }
            room.rebind_release(&self.clients, dir);
            room.report_music = self.music.report.is_some();
            room.table_music = self.music.table.is_some();
            room.seq += 1;
            room.check_release();
            room.changed.send_replace(room.seq);
            rooms.insert(room.code.clone(), room);
        }

        // No timers or clients until every row, identity and key is verified.
        for room in rooms.values() {
            store.commit(room)?;
        }
        let map = Arc::get_mut(&mut self.rooms)
            .expect("before launch")
            .get_mut();
        for (code, room) in rooms {
            let changes = room.changed.subscribe();
            let room = Arc::new(Mutex::new(room));
            run_clock(&room, changes);
            map.insert(code, room);
        }
        Ok(())
    }
}

impl Room {
    pub(super) fn persist(&mut self) -> bool {
        if let Some(store) = &self.store {
            if let Err(e) = store.commit(self) {
                store.stop(e);
                return false;
            }
            self.report.publish();
        }
        true
    }
}

pub(super) fn channel() -> watch::Sender<u64> {
    watch::channel(0).0
}

pub(super) fn channels() -> [watch::Sender<u64>; 4] {
    std::array::from_fn(|_| channel())
}

pub(super) fn read_bots<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<[&'static str; 4], D::Error> {
    let names = <[String; 4]>::deserialize(d)?;
    let mut bots = [""; 4];
    for (slot, name) in bots.iter_mut().zip(names) {
        if !name.is_empty() {
            *slot = BOTS
                .into_iter()
                .find(|&bot| bot == name)
                .ok_or_else(|| serde::de::Error::custom("Unknown bot"))?;
        }
    }
    Ok(bots)
}

#[derive(Serialize, Deserialize)]
pub(super) struct Timer {
    running: bool,
    spent: Duration,
    limit: Option<Duration>,
    delegated: Option<(Duration, Duration)>,
}
impl From<TurnClock> for Timer {
    fn from(clock: TurnClock) -> Self {
        Self {
            running: clock.since.is_some(),
            spent: clock.elapsed(Instant::now()),
            limit: clock.limit,
            delegated: clock.delegated,
        }
    }
}
impl From<Timer> for TurnClock {
    fn from(timer: Timer) -> Self {
        Self {
            since: timer.running.then(Instant::now),
            spent: timer.spent,
            limit: timer.limit,
            delegated: timer.delegated,
        }
    }
}

pub(super) mod age {
    use super::*;
    pub(crate) fn serialize<S: serde::Serializer>(at: &Instant, s: S) -> Result<S::Ok, S::Error> {
        at.elapsed().serialize(s)
    }
    pub(crate) fn deserialize<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Instant, D::Error> {
        let age = Duration::deserialize(d)?;
        let now = Instant::now();
        Ok(now.checked_sub(age).unwrap_or(now))
    }
}

pub(super) mod deadline {
    use super::*;
    pub(crate) fn serialize<S: serde::Serializer>(at: &Instant, s: S) -> Result<S::Ok, S::Error> {
        at.saturating_duration_since(Instant::now()).serialize(s)
    }
    pub(crate) fn deserialize<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Instant, D::Error> {
        Ok(Instant::now() + Duration::deserialize(d)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn memory(platform: bool) -> Arc<Store> {
        Arc::new(Store::open(FilePath::new(":memory:"), [35; 32], platform).unwrap())
    }

    fn restore(store: &Arc<Store>) -> io::Result<Room> {
        let mut server = Server {
            store: Some(store.clone()),
            rooms: Default::default(),
            clients: Default::default(),
            workers: Arc::new(Semaphore::new(1)),
            platform: store.platform.then(|| "test".into()),
            outbox: store.platform.then(|| dock::Outbox::load(None).unwrap()),
            music: Default::default(),
        };
        server.recover(None)?;
        let mut rooms = server.rooms.try_lock().unwrap();
        assert_eq!(rooms.len(), 1);
        let room = rooms.drain().next().unwrap().1;
        Ok(Arc::try_unwrap(room).ok().unwrap().into_inner())
    }

    #[tokio::test]
    async fn paired_exchange_survives_each_hidden_choice_in_both_directions() {
        let db = memory(false);
        let mut r = crate::tests::settled(false);
        let mut deck: Vec<u8> = (0..108).collect();
        deck.swap(53, 0); // split the two big jokers between teams
        r.game.as_mut().unwrap().next_round(deck).unwrap();
        r.next_deal = None;
        r.begin_turn();
        r.store = Some(db.clone());
        for (step, phase) in ["tribute", "tribute", "return", "return"]
            .into_iter()
            .enumerate()
        {
            let g = r.game.as_ref().unwrap();
            assert_eq!(g.phase, phase);
            let i = g.turn;
            r.act(
                i,
                &Command {
                    action: phase.into(),
                    cards: vec![g.exchange_options()[0]],
                    ..Command::default()
                },
                step % 2 == 0,
            )
            .unwrap();
            r.update();
            let mut restored = restore(&db).unwrap();
            assert_eq!(r.game, restored.game);
            assert_eq!(r.pending_timeout, restored.pending_timeout);
            assert_eq!(restored.deadline(), None);
            let expected = [(27, 0), (28, 2), (28, 2), (27, 4)][step];
            let g = restored.game.as_ref().unwrap();
            assert_eq!(
                (g.hands.iter().map(Vec::len).max().unwrap(), g.events.len()),
                expected
            );
            for seat in 0..4 {
                assert_eq!(restored.view(seat)["options"], r.view(seat)["options"]);
                if seat != g.turn {
                    assert_eq!(restored.view(seat)["options"], json!([]));
                }
            }
            restored.seen(0, Instant::now());
            assert!(restored.deadline().is_some());
            r = restored;
        }
        let g = r.game.unwrap();
        assert_eq!(g.phase, "play");
        assert_eq!(
            g.events.iter().map(|e| e.timeout).collect::<Vec<_>>(),
            [true, false, true, false]
        );
    }

    #[tokio::test]
    async fn stopped_connections_never_charge_or_play_a_timed_turn() {
        for solo in [false, true] {
            let db = memory(false);
            let mut r = crate::tests::table();
            if solo {
                r.solo = true;
                r.players[1..].fill(None);
                r.fill_bots();
            }
            r.store = Some(db.clone());
            let t = r.clock.as_ref().unwrap().since.unwrap();
            for i in 0..if solo { 1 } else { 4 } {
                r.connected(i, t);
                r.disconnected(i, t + Duration::from_secs(3));
            }
            assert!(r.paused());
            let mut r = restore(&db).unwrap();
            let late = t + Duration::from_secs(38);
            r.maintain(late);
            r.advance_due(late).unwrap();
            assert_eq!(r.deadline(), None);
            assert_eq!(r.view(0)["remaining_ms"], 7000);
            r.connected(0, late);
            assert_eq!(r.deadline(), Some(late + Duration::from_secs(7)));
            assert!(r.game.as_ref().unwrap().events.is_empty());
        }
    }

    #[tokio::test]
    async fn a_failed_settlement_does_not_publish_the_move_or_the_result() {
        let db = memory(true);
        let mut r = crate::tests::table();
        for (i, seat) in r.players.iter_mut().enumerate() {
            seat.as_mut().unwrap().id = Some(format!("player{i}"));
        }
        r.store = Some(db.clone());
        r.report.queue = Some(dock::Outbox::load(None).unwrap());
        r.reserve_result().unwrap();
        r.remember_entrants();
        let g = r.game.as_mut().unwrap();
        g.hands = [vec![53], vec![25, 2, 9, 13, 21], vec![], vec![19, 73]];
        g.finish = vec![2];
        r.update();
        let before = db.read("rooms").unwrap();
        let seq = r.seq;
        db.db.lock().unwrap().execute_batch(
            "CREATE TRIGGER unavailable BEFORE INSERT ON results BEGIN SELECT RAISE(FAIL,'full'); END;"
        ).unwrap();
        r.act(
            0,
            &Command {
                action: "play".into(),
                cards: vec![53],
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert!(r.report.pending().is_some());
        r.update();
        assert!(db.failed());
        assert_eq!(*r.changed.borrow(), seq);
        assert_eq!(before, db.read("rooms").unwrap());
        assert!(db.results().unwrap().is_empty());
    }

    #[tokio::test]
    async fn invalid_ciphertext_prevents_startup() {
        let db = memory(false);
        let mut r = crate::tests::table();
        r.store = Some(db.clone());
        r.update();
        db.db
            .lock()
            .unwrap()
            .execute("UPDATE rooms SET body=zeroblob(length(body))", [])
            .unwrap();
        assert!(restore(&db).is_err());
    }
}
