//! Immutable, protocol-compatible web releases. Only a local operator can
//! publish a bundle. A room pins its assets until a vote between deals.
use super::*;
use axum::extract::Query;
use std::{collections::BTreeMap, fs, io, path::PathBuf, sync::RwLock};

const BASE: &str = "bundled";
const PROTOCOL: u32 = 1;
const MAX_BYTES: u64 = 4 * 1024 * 1024;
const ASSETS: &[(&str, &str)] = &[
    ("index.html", include_str!("../web/index.html")),
    ("art.js", include_str!("../web/art.js")),
    ("app.js", include_str!("../web/app.js")),
    ("ritual.js", include_str!("../web/ritual.js")),
    ("ritual.css", include_str!("../web/ritual.css")),
    ("strategy.js", include_str!("../web/strategy.js")),
    ("hand.js", include_str!("../web/hand.js")),
    ("flush.js", include_str!("../web/flush.js")),
    ("flush.css", include_str!("../web/flush.css")),
    ("clock.js", include_str!("../web/clock.js")),
    ("updates.js", include_str!("../web/updates.js")),
    ("style.css", include_str!("../web/style.css")),
    ("replay.css", include_str!("../web/replay.css")),
];

#[derive(Serialize, Deserialize)]
struct Bundle {
    protocol: u32,
    files: BTreeMap<String, String>,
}
fn valid(id: &str) -> bool {
    (1..=48).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}
fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Invalid or incompatible GuanDan client release",
    )
}
fn read(dir: &std::path::Path, id: &str) -> io::Result<Bundle> {
    if !valid(id) || id == BASE {
        return Err(invalid());
    }
    let path = dir.join(format!("ui-{id}.json"));
    if fs::metadata(&path)?.len() > MAX_BYTES {
        return Err(invalid());
    }
    let b: Bundle = serde_json::from_slice(&fs::read(path)?)?;
    if b.protocol != PROTOCOL
        || b.files.len() != ASSETS.len()
        || ASSETS
            .iter()
            .any(|(k, _)| b.files.get(*k).is_none_or(String::is_empty))
        || !b.files["index.html"].contains("name=\"gd-build\" content=\"bundled\"")
    {
        return Err(invalid());
    }
    Ok(b)
}
pub(super) fn stage(dir: PathBuf, id: String) -> io::Result<()> {
    use std::io::Write;
    if !valid(&id) || id == BASE {
        return Err(invalid());
    }
    let b = Bundle {
        protocol: PROTOCOL,
        files: ASSETS
            .iter()
            .map(|&(k, v)| (k.to_owned(), v.to_owned()))
            .collect(),
    };
    let bytes = serde_json::to_vec(&b)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(invalid());
    }
    fs::create_dir_all(&dir)?;
    let mut out = fs::File::create_new(dir.join(format!("ui-{id}.json")))?;
    out.write_all(&bytes)?;
    out.sync_all()?;
    drop(out);
    read(&dir, &id)?;
    let ptr = dir.join(format!(".{id}.tmp"));
    fs::write(&ptr, id)?;
    fs::rename(ptr, dir.join("CURRENT"))
}

#[derive(Default)]
struct Catalog {
    latest: Option<String>,
    releases: HashMap<String, Arc<Bundle>>,
}
#[derive(Clone, Default)]
pub(super) struct Clients(Arc<RwLock<Catalog>>);
impl Clients {
    pub fn current(&self) -> String {
        self.0
            .read()
            .unwrap()
            .latest
            .clone()
            .unwrap_or_else(|| BASE.into())
    }
    fn load(&self, dir: &std::path::Path) -> io::Result<bool> {
        let path = dir.join("CURRENT");
        if !path.try_exists()? {
            return Ok(false);
        }
        if fs::metadata(&path)?.len() > 64 {
            return Err(invalid());
        }
        let id = fs::read_to_string(path)?.trim().to_owned();
        if self.current() == id {
            return Ok(false);
        }
        let bundle = if id == BASE {
            None
        } else {
            Some(Arc::new(read(dir, &id)?))
        };
        let mut cat = self.0.write().unwrap();
        if let Some(bundle) = bundle {
            cat.releases.entry(id.clone()).or_insert(bundle);
        }
        cat.latest = Some(id);
        Ok(true)
    }
    pub fn watch(&self, dir: PathBuf, rooms: Rooms) {
        let clients = self.clone();
        tokio::spawn(async move {
            let mut failed = false;
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let target = dir.clone();
                let store = clients.clone();
                match tokio::task::spawn_blocking(move || store.load(&target)).await {
                    Ok(Ok(changed)) => {
                        failed = false;
                        if !changed {
                            continue;
                        }
                        let latest = clients.current();
                        let tables: Vec<_> = rooms.lock().await.values().cloned().collect();
                        let mut pinned = HashSet::from([latest.clone()]);
                        for table in tables {
                            let mut r = table.lock().await;
                            pinned.insert(r.client.build.clone());
                            r.offer_release(&latest);
                            if r.game.as_ref().is_some_and(|g| g.phase.ends_with("_end")) {
                                r.broadcast();
                            }
                        }
                        clients
                            .0
                            .write()
                            .unwrap()
                            .releases
                            .retain(|id, _| pinned.contains(id));
                    }
                    _ => {
                        if !failed {
                            eprintln!(
                                "Cannot activate the staged client. Keeping the current release."
                            );
                        }
                        failed = true;
                    }
                }
            }
        });
    }
    pub fn start(platform: bool) -> io::Result<(Self, Option<PathBuf>)> {
        let dir = match std::env::var_os("GUANDANLAB_UPDATES") {
            Some(path) if !path.is_empty() => Some(PathBuf::from(path)),
            None if platform => std::env::current_exe()?
                .parent()
                .map(|p| p.join("gd-clients")),
            _ => None,
        };
        let clients = Self::default();
        if let Some(path) = &dir {
            clients.load(path)?;
        }
        Ok((clients, dir))
    }
    fn file(&self, id: &str, name: &str) -> Option<String> {
        if id == BASE {
            ASSETS
                .iter()
                .find(|(k, _)| *k == name)
                .map(|(_, s)| (*s).to_owned())
        } else {
            self.0
                .read()
                .unwrap()
                .releases
                .get(id)?
                .files
                .get(name)
                .cloned()
        }
    }
}

#[derive(Deserialize)]
pub(super) struct Page {
    build: Option<String>,
}
pub(super) async fn index(State(s): State<Server>, Query(page): Query<Page>) -> Html<String> {
    let (id, mut html) = page
        .build
        .and_then(|id| s.clients.file(&id, "index.html").map(|h| (id, h)))
        .unwrap_or_else(|| {
            let id = s.clients.current();
            match s.clients.file(&id, "index.html") {
                Some(h) => (id, h),
                None => (BASE.to_owned(), ASSETS[0].1.to_owned()),
            }
        });
    if id != BASE {
        html = html.replace(
            "name=\"gd-build\" content=\"bundled\"",
            &format!("name=\"gd-build\" content=\"{id}\""),
        );
        for &(name, _) in &ASSETS[1..] {
            html = html.replace(&format!("\"/{name}\""), &format!("\"/ui/{id}/{name}\""));
        }
    }
    Html(html)
}
fn asset(s: Server, id: &str, name: &str) -> Response {
    let mime = if name.ends_with(".js") {
        "text/javascript; charset=utf-8"
    } else if name.ends_with(".css") {
        "text/css; charset=utf-8"
    } else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match s.clients.file(id, name) {
        Some(data) => ([("content-type", mime)], data).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}
pub(super) async fn original(State(s): State<Server>, Path(name): Path<String>) -> Response {
    asset(s, BASE, &name)
}
pub(super) async fn released(
    State(s): State<Server>,
    Path((id, name)): Path<(String, String)>,
) -> Response {
    asset(s, &id, &name)
}

// A choice belongs to the seated player, so reconnecting retains it and
// replacing the player (even at the same seat) cannot transfer consent.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Choice {
    Confirm,
    Later,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Client {
    build: String,
    target: String,
    skipped: Option<u32>,
    // Only the input window is scoped to a single settlement.
    since: Option<u64>,
}
impl Client {
    pub fn new(build: String) -> Self {
        Self {
            target: build.clone(),
            build,
            skipped: None,
            since: None,
        }
    }
    pub fn skip_round(&mut self, round: u32) {
        self.skipped = Some(round);
        self.since = None;
    }
}
impl Room {
    pub(super) fn rebind_release(&mut self, clients: &Clients, dir: Option<&std::path::Path>) {
        let id = self.client.build.clone();
        let current = clients.current();
        if id != BASE && id != current && clients.file(&id, "index.html").is_none() {
            if let Some(bundle) = dir.and_then(|dir| read(dir, &id).ok()) {
                clients
                    .0
                    .write()
                    .unwrap()
                    .releases
                    .insert(id, Arc::new(bundle));
            } else {
                // An operator may have retired the previous client directory.
                self.client = Client::new(current.clone());
                for p in self.players.iter_mut().flatten() {
                    p.release_choice = None;
                }
            }
        }
        self.offer_release(&current);
    }

    fn offer_release(&mut self, target: &str) {
        if self.client.target == target {
            return;
        }
        self.client.target = target.to_owned();
        self.client.since = None;
        for player in self.players.iter_mut().flatten() {
            player.release_choice = None;
        }
    }

    pub(super) fn describe_release(&self, v: &mut Value) {
        v["build"] = json!(self.client.build);
        if self.client.since.is_some() {
            let choices = self
                .players
                .each_ref()
                .map(|p| p.as_ref().and_then(|p| p.release_choice));
            v["update"] = json!({
                "version":self.client.target,
                "confirmed":choices.map(|choice| choice == Some(Choice::Confirm)),
                "deferred":choices.map(|choice| choice == Some(Choice::Later))
            });
        }
    }

    pub(super) fn check_release(&mut self) {
        let Some(game) = self.game.as_ref().filter(|g| g.phase.ends_with("_end")) else {
            self.client.since = None;
            return;
        };
        let online = self.has_online();
        let c = &mut self.client;
        if c.build == c.target || c.skipped == Some(game.round) || self.ready.contains(&true) {
            c.since = None;
            return;
        }
        c.since.get_or_insert(self.seq);
        // Lost connections keep a vote through the reconnect grace period.
        // Never commit a new build on a completely unattended table.
        if online
            && self
                .players
                .iter()
                .flatten()
                .all(|p| p.status == Status::Away || p.release_choice == Some(Choice::Confirm))
        {
            c.build = c.target.clone();
            c.since = None;
            self.ready_since = self.seq;
            // Only a committed switch grants a fresh window for the reload.
            // A pending offer never delays the next deal.
            if game.phase == "round_end" {
                self.countdown(Instant::now(), BETWEEN_DEALS);
            }
        }
    }
    pub(super) fn vote(
        &mut self,
        me: usize,
        req: &Command,
    ) -> Result<(), (StatusCode, Json<Value>)> {
        let g = self.game.as_ref().ok_or_else(conflict)?;
        let since = self.client.since.ok_or_else(conflict)?;
        if Some(g.round) != req.round
            || !g.phase.ends_with("_end")
            || req.version != self.client.target
            || !(since..=self.seq).contains(&req.seq)
        {
            return Err(conflict());
        }
        let player = self.players[me].as_mut().ok_or_else(conflict)?;
        player.release_choice = Some(match req.action.as_str() {
            "confirm" => Choice::Confirm,
            "later" => Choice::Later,
            _ => return Err(err("请选择「更新并继续」或「稍后」")),
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staging_preserves_the_last_good_release() {
        let dir = std::env::temp_dir().join(format!("gd-release-{}", rand::random::<u64>()));
        let clients = Clients::default();
        for bad in ["", BASE, "../test", "x/y", "x?test", "test.js"] {
            assert!(stage(dir.clone(), bad.into()).is_err());
        }
        stage(dir.clone(), "v1".into()).unwrap();
        assert!(clients.load(&dir).unwrap());
        assert!(stage(dir.clone(), "v1".into()).is_err());
        fs::write(dir.join("ui-v2.json"), br#"{"protocol":2,"files":{}}"#).unwrap();
        fs::write(dir.join("CURRENT"), "v2").unwrap();
        assert!(clients.load(&dir).is_err());
        assert_eq!(clients.current(), "v1");
        assert_eq!(
            clients.file("v1", "updates.js"),
            clients.file(BASE, "updates.js")
        );
        assert!(clients.file("v1", "../CURRENT").is_none());
        fs::remove_dir_all(dir).unwrap();
    }

    fn offer(r: &mut Room) -> Command {
        r.offer_release("v1");
        r.broadcast();
        Command {
            round: Some(1),
            seq: r.seq,
            action: "confirm".into(),
            version: "v1".into(),
            ..Default::default()
        }
    }

    #[test]
    fn decisions_survive_deals_but_old_requests_do_not() {
        let mut r = crate::tests::settled(false);
        let end = r.deadline().unwrap();
        let mut req = offer(&mut r);
        r.vote(0, &req).unwrap();
        r.broadcast();
        r.vote(1, &req).unwrap();
        r.broadcast();
        req.action = "later".into();
        req.seq = r.seq;
        r.vote(1, &req).unwrap();
        r.broadcast();
        let expected = json!({
            "version":"v1","confirmed":[true,false,false,false],
            "deferred":[false,true,false,false]
        });
        assert_eq!(r.view(0)["update"], expected);
        assert_eq!(r.deadline(), Some(end));
        r.advance_due(end).unwrap();
        assert_eq!(r.game.as_ref().unwrap().round, 2);
        assert_eq!(r.client.build, BASE);
        assert!(r.view(0).get("update").is_none());
        req.seq = r.seq;
        req.round = Some(2);
        assert!(r.vote(0, &req).is_err());
        r.game.as_mut().unwrap().phase = "round_end".into();
        r.broadcast();
        assert_eq!(r.view(1)["update"], expected);
        assert!(r.vote(0, &req).is_err());
        req.seq = r.seq;
        req.round = Some(1);
        assert!(r.vote(1, &req).is_err());
        req.round = Some(2);
        req.action = "confirm".into();
        r.vote(1, &req).unwrap();
        r.broadcast();
        assert_eq!(
            r.view(0)["update"]["deferred"],
            json!([false, false, false, false])
        );
        for i in [2, 3] {
            r.vote(i, &req).unwrap();
            r.broadcast();
        }
        assert_eq!(r.client.build, "v1");
    }

    #[test]
    fn ready_hides_only_this_offer_and_replacements_never_inherit_consent() {
        let mut r = crate::tests::settled(false);
        let end = r.deadline().unwrap();
        let mut req = offer(&mut r);
        for i in [0, 1] {
            r.vote(i, &req).unwrap();
            r.broadcast();
        }
        req.action = "later".into();
        r.vote(2, &req).unwrap();
        r.broadcast();
        assert!(r.prepare(3, &req).unwrap());
        r.broadcast();
        assert!(r.vote(0, &req).is_err());
        r.remove(3);
        r.broadcast();
        assert!(r.view(0).get("update").is_none());
        assert_eq!(r.deadline(), Some(end));
        r.advance_due(end).unwrap();
        r.remove(1);
        r.players[1] = Some(Player::new("New".into(), None));
        r.remove(2);
        r.broadcast();
        assert_eq!(r.client.build, BASE);
        r.game.as_mut().unwrap().phase = "round_end".into();
        r.broadcast();
        assert_eq!(
            r.view(0)["update"],
            json!({
                "version":"v1","confirmed":[true,false,false,false],
                "deferred":[false,false,false,false]
            })
        );
    }

    #[test]
    fn disconnect_grace_preserves_votes_then_away_unblocks_one_reload() {
        let mut r = crate::tests::settled(false);
        let now = Instant::now();
        r.next_deal.as_mut().unwrap().spent = Duration::from_secs(6);
        let original = r.deadline();
        let req = offer(&mut r);
        for i in 0..3 {
            r.vote(i, &req).unwrap();
            r.broadcast();
        }
        r.players[3].as_mut().unwrap().seen = now - Duration::from_secs(20);
        assert!(r.maintain(now));
        assert_eq!(r.players[3].as_ref().unwrap().status, Status::Lost);
        assert_eq!(r.deadline(), original);
        assert_eq!(r.client.build, BASE);
        r.seen(3, now);
        assert_eq!(
            r.view(3)["update"]["confirmed"],
            json!([true, true, true, false])
        );
        r.players[3].as_mut().unwrap().seen = now - Duration::from_secs(61);
        assert!(r.maintain(now));
        assert_eq!(r.client.build, "v1");
        let reload = r.deadline();
        assert!(reload > original);
        r.seen(3, now);
        r.broadcast();
        assert_eq!(r.deadline(), reload);
        assert!(r.view(3).get("update").is_none());
        assert!(r.vote(3, &req).is_err());
    }

    #[test]
    fn only_a_committed_update_grants_one_fresh_reload_window() {
        let mut r = crate::tests::settled(false);
        r.next_deal.as_mut().unwrap().spent = Duration::from_secs(9);
        let original = r.deadline();
        let req = offer(&mut r);
        for i in 0..4 {
            assert_eq!(r.deadline(), original);
            r.vote(i, &req).unwrap();
            r.broadcast();
        }
        assert_eq!(r.client.build, "v1");
        let reload = r.next_deal.as_ref().unwrap().since.unwrap();
        r.broadcast();
        assert_eq!(r.deadline(), Some(reload + BETWEEN_DEALS));
        assert!(r.prepare(0, &req).is_err());
    }

    #[test]
    fn votes_are_scoped_to_the_offer_and_shared_final_revision() {
        let mut room = Room::new(
            "TEST".into(),
            &Command {
                solo: true,
                level: 2,
                ..Default::default()
            },
            30,
        );
        room.players[1] = Some(Player::new("Two".into(), None));
        room.offer_release("v1");
        room.broadcast();
        assert!(room.client.since.is_none());
        room.game.as_mut().unwrap().phase = "round_end".into();
        room.broadcast();
        let mut req = Command {
            round: Some(1),
            seq: room.seq - 1,
            version: "v1".into(),
            action: "confirm".into(),
            ..Default::default()
        };
        assert!(room.vote(0, &req).is_err());
        req.seq = room.seq;
        room.vote(0, &req).unwrap();
        room.broadcast();
        req.action = "later".into();
        room.vote(1, &req).unwrap();
        room.broadcast();
        room.offer_release("v2");
        room.broadcast();
        assert_eq!(
            room.view(1)["update"],
            json!({
                "version":"v2","confirmed":[false,false,false,false],
                "deferred":[false,false,false,false]
            })
        );
        assert!(room.vote(1, &req).is_err());
        req.seq = room.seq;
        req.version = "v2".into();
        req.action = "confirm".into();
        room.vote(1, &req).unwrap();
        room.broadcast();
        assert_eq!(room.client.build, BASE);
        room.vote(0, &req).unwrap();
        room.broadcast();
        assert_eq!(room.client.build, "v2");
        assert!(room.client.since.is_none());
        assert!(room.vote(1, &req).is_err());
    }
}
