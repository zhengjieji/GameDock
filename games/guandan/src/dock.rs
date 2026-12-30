//! Internal GameDock room control and confirmed deal delivery.
use super::*;
use std::{
    collections::VecDeque,
    fs, io,
    path::PathBuf,
    sync::Mutex as SyncMutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::OwnedSemaphorePermit;

pub(super) const SERVICE: &str = "dock_service";
const CAPACITY: usize = 256;
const BATCH: usize = 8;

type Error = (StatusCode, Json<Value>);

fn require(s: &Server, headers: &HeaderMap) -> Result<(), Error> {
    let one = |key: &str| {
        let mut values = headers.get_all(key).iter();
        let value = values.next()?.to_str().ok()?;
        values.next().is_none().then_some(value)
    };
    if s.platform.is_some()
        && one("x-platform-key") == s.platform.as_deref()
        && one("x-platform-user") == Some(SERVICE)
        && (!headers.contains_key("x-platform-room") || one("x-platform-room") == Some(""))
        && origin_ok(headers)
    {
        Ok(())
    } else {
        Err((StatusCode::FORBIDDEN, Json(json!({"error":"仅限平台服务"}))))
    }
}

// Authenticate before parsing command bodies, even for malformed requests.
pub(super) struct Service(Server);
impl axum::extract::FromRequestParts<Server> for Service {
    type Rejection = Error;
    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        s: &Server,
    ) -> Result<Self, Self::Rejection> {
        require(s, &parts.headers)?;
        Ok(Self(s.clone()))
    }
}

struct Record {
    id: String,
    encoded: Arc<str>,
    _permit: OwnedSemaphorePermit,
}

#[derive(Clone)]
pub(super) struct Outbox {
    records: Arc<SyncMutex<VecDeque<Record>>>,
    slots: Arc<Semaphore>,
    dir: Option<PathBuf>,
    store: Option<Arc<store::Store>>,
}

fn valid_id(id: &str) -> bool {
    let Some((instance, round)) = id.strip_prefix("gd-").and_then(|s| s.split_once('-')) else {
        return false;
    };
    instance.len() == 32
        && instance.bytes().all(|b| b.is_ascii_hexdigit())
        && round.bytes().all(|b| b.is_ascii_digit())
        && round.parse::<u32>().is_ok_and(|n| n > 0)
}

impl Outbox {
    pub(super) fn load(dir: Option<PathBuf>) -> io::Result<Self> {
        let queue = Self {
            records: Default::default(),
            slots: Arc::new(Semaphore::new(CAPACITY)),
            dir,
            store: None,
        };
        if let Some(dir) = &queue.dir {
            fs::create_dir_all(dir)?;
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                let name = entry.file_name();
                let Some(id) = name
                    .to_str()
                    .and_then(|n| n.strip_suffix(".json"))
                    .filter(|id| valid_id(id))
                else {
                    continue;
                };
                if !entry.file_type()?.is_file() {
                    continue;
                }
                let text = fs::read_to_string(entry.path())?;
                let data: Value = serde_json::from_str(&text)?;
                if data["id"] != id || !data["players"].is_array() || !data["replay"].is_object() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "Invalid queued deal",
                    ));
                }
                let permit = queue
                    .slots
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| io::Error::other("Too many pending deals"))?;
                queue.records.lock().unwrap().push_back(Record {
                    id: id.into(),
                    encoded: text.into(),
                    _permit: permit,
                });
            }
        }
        Ok(queue)
    }
    pub(super) fn restore(&mut self, store: Arc<store::Store>) -> io::Result<()> {
        let mut records = self.records.lock().unwrap();
        for (id, encoded) in store.results()? {
            if !valid_id(&id) || records.iter().any(|r| r.id == id) {
                return Err(io::Error::other("Invalid or duplicate pending result"));
            }
            records.push_back(Record {
                id,
                encoded: encoded.into(),
                _permit: self
                    .slots
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| io::Error::other("Too many pending deals"))?,
            });
        }
        self.store = Some(store);
        Ok(())
    }
    fn save(&self, id: String, data: Value, permit: OwnedSemaphorePermit) {
        let encoded: Arc<str> = data.to_string().into();
        if let Some(dir) = &self.dir {
            let temp = dir.join(format!("{id}.tmp"));
            let path = dir.join(format!("{id}.json"));
            if let Err(e) =
                fs::write(&temp, encoded.as_bytes()).and_then(|_| fs::rename(temp, path))
            {
                eprintln!("Pending deal held in memory, disk write failed: {e}");
            }
        }
        self.records.lock().unwrap().push_back(Record {
            id,
            encoded,
            _permit: permit,
        });
    }
    fn batch(&self) -> String {
        let (pending, texts) = {
            let records = self.records.lock().unwrap();
            (
                records.len(),
                records
                    .iter()
                    .take(BATCH)
                    .map(|record| record.encoded.clone())
                    .collect::<Vec<_>>(),
            )
        };
        // Records are validated once when encoded or loaded. Avoid inflating
        // every replay back into a JSON tree each time the gateway retries.
        let mut page = format!(
            r#"{{"pending":{pending},"more":{},"results":["#,
            pending > texts.len()
        );
        page.reserve(texts.iter().map(|s| s.len() + 1).sum::<usize>() + 2);
        for (index, text) in texts.iter().enumerate() {
            if index > 0 {
                page.push(',');
            }
            page.push_str(text);
        }
        page.push_str("]}");
        page
    }
    fn acknowledge(&self, ids: &[String]) -> io::Result<usize> {
        let mut records = self.records.lock().unwrap();
        let mut removed = 0;
        for id in ids {
            let Some(at) = records.iter().position(|record| record.id == *id) else {
                continue;
            };
            // The gateway may still be draining legacy JSON files from
            // before encrypted room storage was enabled.
            if let Some(store) = &self.store {
                store.acknowledge(id)?;
            }
            if let Some(dir) = &self.dir {
                if let Err(e) = fs::remove_file(dir.join(format!("{id}.json"))) {
                    if e.kind() != io::ErrorKind::NotFound {
                        return Err(e);
                    }
                }
            }
            records.remove(at);
            removed += 1;
        }
        Ok(removed)
    }
}

#[derive(Serialize, Deserialize)]
struct Entrant {
    uid: String,
    name: String,
    bot: bool,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Reporter {
    #[serde(skip)]
    pub(super) queue: Option<Outbox>,
    #[serde(skip)]
    permit: Option<OwnedSemaphorePermit>,
    #[serde(skip)]
    pending: Option<Record>,
    entrants: Option<[Entrant; 4]>,
}

impl Reporter {
    pub(super) fn pending(&self) -> Option<(&str, &str)> {
        self.pending
            .as_ref()
            .map(|r| (r.id.as_str(), r.encoded.as_ref()))
    }

    pub(super) fn publish(&mut self) {
        if let Some(record) = self.pending.take() {
            self.queue
                .as_ref()
                .unwrap()
                .records
                .lock()
                .unwrap()
                .push_back(record);
        }
    }
}

impl Room {
    // Reserve space before a deal, never discard an unacknowledged result.
    pub(super) fn reserve_result(&mut self) -> Result<(), Error> {
        if let Some(queue) = &self.report.queue {
            if self.report.permit.is_none() {
                self.report.permit = Some(
                    queue
                        .slots
                        .clone()
                        .try_acquire_owned()
                        .map_err(|_| err("战绩正在同步，请稍后重试"))?,
                );
            }
        }
        Ok(())
    }
    pub(super) fn remember_entrants(&mut self) {
        if self.report.permit.is_some() {
            self.report.entrants = Some(std::array::from_fn(|i| {
                let p = self.players[i].as_ref();
                Entrant {
                    uid: p.and_then(|p| p.id.clone()).unwrap_or_default(),
                    name: p.map_or(self.bots[i], |p| p.name.as_str()).into(),
                    bot: p.is_none(),
                }
            }));
        }
    }
    pub(super) fn finish_deal(&mut self, levels_before: [u8; 2]) {
        let Some(permit) = self.report.permit.take() else {
            return;
        };
        let entrants = self
            .report
            .entrants
            .take()
            .expect("reserved deal participants");
        let g = self.game.as_ref().expect("completed deal");
        let winner = g.winner.expect("winning team");
        let gain = if g.finish.len() == 2 {
            3
        } else if g.finish[3] % 2 == winner {
            1
        } else {
            2
        };
        let id = format!("gd-{}-{}", self.instance, g.round);
        let ended = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        let players = std::array::from_fn::<_, 4, _>(|i| {
            let p = &entrants[i];
            let rank = g
                .finish
                .iter()
                .position(|&seat| seat == i)
                .map_or(4, |n| n + 1);
            let win = winner == i % 2;
            let playing_ace = g.level == 14 && g.level_team.is_none_or(|t| t == i % 2);
            json!({"uid":p.uid,"name":p.name,"bot":p.bot,"seat":i,"team":i%2,"rank":rank,
                "ace_try":if playing_ace { g.mountain[i%2] } else { 0 },
                "win":win,"delta":if win {gain}else{0},"actual_delta":i32::from(g.levels[i%2])-i32::from(levels_before[i%2]),
                "left":!p.bot && self.players[i].is_none()})
        });
        let views = std::array::from_fn::<_, 4, _>(
            |i| json!({"review":self.decisions[i],"advice":self.advice[i]}),
        );
        let replay = json!({"code":self.code,"round":g.round,"level":g.level,"levels":g.levels,"solo":self.solo,
            "mountain":g.mountain,"level_team":g.level_team,
            "phase":g.phase,"finish":g.finish,"winner":g.winner,"trick":self.trick,"events":g.events,
            "end_hands":g.hands,"end_groups":self.end_groups,"names":entrants.each_ref().map(|p|&p.name),
            "humans":entrants.each_ref().map(|p|!p.bot),"views":views});
        let data = json!({"id":id,"room":self.code,"room_id":self.instance,"round":g.round,"level":g.level,"levels":g.levels,
            "mountain":g.mountain,"level_team":g.level_team,
            "solo":self.solo,"ended":ended,"players":players,"replay":replay});
        if self.store.is_some() {
            // Make the result visible only after its settlement and the
            // encrypted outbox entry have committed together.
            self.report.pending = Some(Record {
                id,
                encoded: data.to_string().into(),
                _permit: permit,
            });
        } else {
            self.report.queue.as_ref().unwrap().save(id, data, permit);
        }
    }
    fn listing(&self) -> Value {
        let phase = match self.game.as_ref().map(|g| g.phase.as_str()) {
            None => "waiting",
            Some("round_end") => "between",
            Some("match_end") => "finished",
            _ => "playing",
        };
        let players = (0..4)
            .filter(|&i| self.game.is_some() || self.players[i].is_some())
            .map(|i| {
                let p = self.players[i].as_ref();
                json!({"uid":p.and_then(|p|p.id.as_deref()).unwrap_or_default(),
                "name":p.map_or(self.bots[i],|p|p.name.as_str()),"bot":p.is_none(),
                "online":p.is_some_and(|p|p.status==Status::Online),
                "autoplay":self.automatic(i),"seat":i,"host":self.owner==i,"team":i%2})
            })
            .collect::<Vec<_>>();
        json!({"code":self.code,"id":self.instance,"phase":phase,"capacity":4,
            "listed":self.listed,"blocked":self.banned,
            "solo":self.solo,"can_join":!self.solo && self.game.is_none() && players.len()<4,
            "round":self.game.as_ref().map_or(0,|g|g.round),"level":self.game.as_ref().map_or(self.level,|g|g.level),
            "seconds":self.seconds,"paused":self.paused(),"players":players})
    }
}

pub(super) async fn rooms(Service(s): Service) -> Reply {
    let live = s.rooms.lock().await.values().cloned().collect::<Vec<_>>();
    let mut list = Vec::new();
    for room in live {
        let mut r = room.lock().await;
        if r.maintain(Instant::now()) {
            list.push(r.listing());
        }
    }
    Ok(Json(json!({"rooms":list})))
}

#[derive(Deserialize)]
pub(super) struct Close {
    code: String,
    id: String,
}

pub(super) async fn close(Service(s): Service, Json(req): Json<Close>) -> Reply {
    let mut rooms = s.rooms.lock().await;
    let key = req.code.to_ascii_uppercase();
    let room = rooms
        .get(&key)
        .ok_or_else(|| err("房间不存在或已结束"))?
        .clone();
    let mut r = room.lock().await;
    if req.id != r.instance {
        return Err(conflict());
    }
    r.closed_by_admin = true;
    r.players = Default::default();
    r.clock = None;
    r.next_deal = None;
    r.broadcast();
    rooms.remove(&key);
    Ok(Json(json!({"closed":true,"id":req.id,"code":key})))
}

pub(super) async fn results(Service(s): Service) -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/json")],
        s.outbox.expect("platform queue").batch(),
    )
}

#[derive(Deserialize)]
pub(super) struct Receipt {
    ids: Vec<String>,
}
pub(super) async fn ack(Service(s): Service, Json(req): Json<Receipt>) -> Reply {
    if req.ids.len() > CAPACITY || req.ids.iter().any(|id| !valid_id(id)) {
        return Err(err("战绩编号无效"));
    }
    let deleted = s
        .outbox
        .expect("platform queue")
        .acknowledge(&req.ids)
        .map_err(|_| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error":"战绩确认失败"})),
            )
        })?;
    Ok(Json(json!({"acked":deleted})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_deals_retry_when_result_storage_is_full() {
        let mut r = crate::tests::settled(true);
        let queue = Outbox::load(None).unwrap();
        let full = queue
            .slots
            .clone()
            .try_acquire_many_owned(CAPACITY as u32)
            .unwrap();
        r.report.queue = Some(queue.clone());
        let end = r.deadline().unwrap();
        r.advance_due(end).unwrap();
        assert_eq!(r.game.as_ref().unwrap().round, 1);
        assert_eq!(r.deadline(), Some(end + Duration::from_secs(1)));
        drop(full);
        r.advance_due(r.deadline().unwrap()).unwrap();
        assert_eq!(r.game.as_ref().unwrap().round, 2);
        assert!(r.report.entrants.is_some());
        assert_eq!(queue.slots.available_permits(), CAPACITY - 1);
    }

    #[test]
    fn no_delivery_slot_is_lost_or_evicted_before_ack() {
        let queue = Outbox::load(None).unwrap();
        let mut room = Room::new(
            "ABCDEF".into(),
            &Command {
                level: 2,
                ..Command::default()
            },
            0,
        );
        room.report.queue = Some(queue.clone());
        let mut ids = vec![];
        for round in 1..=CAPACITY {
            let id = format!("gd-{}-{round}", room.instance);
            ids.push(id.clone());
            room.reserve_result().unwrap();
            room.reserve_result().unwrap();
            let permit = room.report.permit.take().unwrap();
            queue.save(
                id.clone(),
                json!({"id":id,"test":"quoted \"name\""}),
                permit,
            );
        }
        assert!(room.reserve_result().is_err());
        let first: Value = serde_json::from_str(&queue.batch()).unwrap();
        assert_eq!(first["results"].as_array().unwrap().len(), BATCH);
        assert_eq!(first["more"], true);
        assert_eq!(first["pending"], CAPACITY);
        assert_eq!(first["results"][0]["id"], ids[0]);
        assert_eq!(queue.acknowledge(&ids[..BATCH]).unwrap(), BATCH);
        assert_eq!(queue.acknowledge(&ids[..BATCH]).unwrap(), 0);
        room.reserve_result().unwrap();
        assert_eq!(queue.slots.available_permits(), BATCH - 1);
        drop(room);
        assert_eq!(queue.slots.available_permits(), BATCH);
        assert_eq!(queue.acknowledge(&ids).unwrap(), CAPACITY - BATCH);
        assert_eq!(queue.slots.available_permits(), CAPACITY);
    }

    #[test]
    fn replay_credit_follows_the_original_seat_and_ace_is_capped() {
        for (finish, gain) in [
            (vec![0, 1, 3, 2], 1),
            (vec![0, 1, 2, 3], 2),
            (vec![0, 2], 3),
        ] {
            let queue = Outbox::load(None).unwrap();
            let mut room = Room::new(
                "ABCDEF".into(),
                &Command {
                    level: 14,
                    ..Command::default()
                },
                0,
            );
            room.players[0].as_mut().unwrap().id = Some("u1".into());
            room.report.queue = Some(queue.clone());
            room.reserve_result().unwrap();
            room.start();
            let g = room.game.as_mut().unwrap();
            g.phase = if gain == 1 { "round_end" } else { "match_end" }.into();
            g.finish = finish;
            g.winner = Some(0);
            room.finish_deal([14, 14]);
            room.finish_deal([14, 14]);
            let page: Value = serde_json::from_str(&queue.batch()).unwrap();
            assert_eq!(page["pending"], 1);
            let first = &page["results"][0]["players"][0];
            assert_eq!(first["uid"], "u1");
            assert_eq!(first["delta"], gain);
            assert_eq!(first["actual_delta"], 0);
        }
    }
}
