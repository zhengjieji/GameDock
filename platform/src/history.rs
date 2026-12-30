//! Result delivery is idempotent. A summary never contains a private replay or account ID.
use crate::{
    auth::{now, Session, DAY},
    catalog::{valid_code, Catalog},
    Error, Hub, Result,
};
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    io::Read,
};

const MAX_FILMS: i64 = 2 * 1024 * 1024 * 1024;
const MAX_VIEW: u64 = 128 * 1024 * 1024;
const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS results(
 game TEXT NOT NULL, match TEXT NOT NULL, room TEXT NOT NULL, ended INTEGER NOT NULL,
 mode TEXT NOT NULL, lineup TEXT NOT NULL, PRIMARY KEY(game,match)
);
CREATE TABLE IF NOT EXISTS scores(
 game TEXT NOT NULL, match TEXT NOT NULL, uid TEXT NOT NULL, seat INTEGER NOT NULL,
 win INTEGER NOT NULL, place INTEGER, delta INTEGER NOT NULL, bb INTEGER,
 PRIMARY KEY(game,match,uid), FOREIGN KEY(game,match) REFERENCES results(game,match)
);
CREATE INDEX IF NOT EXISTS scores_player ON scores(uid,game);
CREATE INDEX IF NOT EXISTS results_time ON results(ended);
CREATE TABLE IF NOT EXISTS films(
 game TEXT NOT NULL, match TEXT NOT NULL, uid TEXT NOT NULL, expires INTEGER NOT NULL,
 body BLOB NOT NULL, PRIMARY KEY(game,match,uid),
 FOREIGN KEY(game,match,uid) REFERENCES scores(game,match,uid)
);
CREATE INDEX IF NOT EXISTS expiry ON films(expires);
";

pub(crate) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(SCHEMA)?;
    cleanup(db, MAX_FILMS)
}

fn cleanup(db: &Connection, limit: i64) -> Result<()> {
    db.execute("DELETE FROM films WHERE expires<=?", [now()])?;
    let mut size: i64 = db.query_row(
        "SELECT coalesce(sum(length(body)),0) FROM films",
        [],
        |row| row.get(0),
    )?;
    while size > limit {
        let deleted: i64 = db.query_row(
            "DELETE FROM films WHERE rowid=(
             SELECT rowid FROM films ORDER BY expires,rowid LIMIT 1) RETURNING length(body)",
            [],
            |row| row.get(0),
        )?;
        size -= deleted;
    }
    Ok(())
}

#[derive(Deserialize)]
struct Report {
    id: String,
    room: String,
    ended: i64,
    players: Vec<Value>,
    #[serde(default)]
    replays: HashMap<String, Value>,
    replay: Option<Value>,
}

#[derive(Deserialize)]
struct Participant {
    #[serde(default)]
    uid: String,
    seat: usize,
    bot: bool,
    win: bool,
    delta: i64,
    rank: Option<i64>,
    bb: Option<i64>,
}

pub(crate) struct Packed {
    id: String,
    room: String,
    ended: i64,
    mode: &'static str,
    lineup: String,
    scores: Vec<(Participant, Option<Vec<u8>>)>,
}

fn invalid() -> Error {
    Error::new(503, "暂时无法读取战绩")
}

// Completed Guandan deals contain a shared timeline and an array of seat-specific
// notes. Poker exports a fully redacted, separate replay for each participant.
fn view(report: &mut Report, player: &Participant) -> Result<Option<Vec<u8>>> {
    let replay = if let Some(view) = report.replays.remove(&player.uid) {
        view
    } else if let Some(shared) = &mut report.replay {
        let mut visible = shared
            .as_object()
            .ok_or_else(invalid)?
            .iter()
            .filter(|(k, _)| *k != "views")
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect::<serde_json::Map<_, _>>();
        let personal = shared
            .get_mut("views")
            .and_then(|v| v.get_mut(player.seat))
            .and_then(Value::as_object_mut)
            .ok_or_else(invalid)?;
        visible.append(personal);
        visible.insert("me".into(), json!(player.seat));
        Value::Object(visible)
    } else {
        return Ok(None);
    };
    let mut compressed = ZlibEncoder::new(Vec::new(), Compression::new(3));
    serde_json::to_writer(&mut compressed, &replay)?;
    Ok(Some(compressed.finish()?))
}

fn pack(mut report: Report) -> Result<Packed> {
    const PUBLIC: [&str; 11] = [
        "name",
        "bot",
        "seat",
        "rank",
        "win",
        "team",
        "delta",
        "bb",
        "left",
        "actual_delta",
        "ace_try",
    ];
    if !(1..=96).contains(&report.id.len())
        || !report
            .id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
        || !valid_code(&report.room)
        || !(1..=64).contains(&report.players.len())
        || report.ended < 0
        || report.ended.checked_add(30 * DAY).is_none()
    {
        return Err(invalid());
    }
    let mut scores = vec![];
    let mut seats = HashSet::new();
    let mut lineup = std::mem::take(&mut report.players);
    let mut humans = 0;
    for row in &mut lineup {
        let participant: Participant = serde_json::from_value(row.clone())?;
        if !seats.insert(participant.seat) {
            return Err(invalid());
        }
        row.as_object_mut()
            .ok_or_else(invalid)?
            .retain(|k, _| PUBLIC.contains(&k.as_str()));
        if !participant.bot {
            humans += 1;
            if !participant.uid.is_empty() {
                let movie = view(&mut report, &participant)?;
                scores.push((participant, movie));
            }
        }
    }
    let mode = if humans == 1 {
        "solo"
    } else if humans == lineup.len() {
        "human"
    } else {
        "mixed"
    };
    Ok(Packed {
        id: report.id,
        room: report.room,
        ended: report.ended,
        mode,
        lineup: serde_json::to_string(&lineup)?,
        scores,
    })
}

pub(crate) fn prepare(data: Value) -> Result<Vec<Packed>> {
    serde_json::from_value::<Vec<Report>>(data)?
        .into_iter()
        .map(pack)
        .collect()
}

// A producer may retry the entire batch if its acknowledgement was lost.
pub(crate) fn accept(db: &mut Connection, game: &str, batch: Vec<Packed>) -> Result<Vec<String>> {
    let tx = db.transaction()?;
    let mut ids = vec![];
    for r in batch {
        let created = tx.execute(
            "INSERT INTO results VALUES(?,?,?,?,?,?) ON CONFLICT(game,match) DO NOTHING",
            params![game, r.id, r.room, r.ended, r.mode, r.lineup],
        )?;
        if created != 0 {
            for (p, movie) in r.scores {
                tx.execute(
                    "INSERT INTO scores VALUES(?,?,?,?,?,?,?,?)",
                    params![game, r.id, p.uid, p.seat, p.win, p.rank, p.delta, p.bb],
                )?;
                if let Some(movie) = movie {
                    tx.execute(
                        "INSERT INTO films VALUES(?,?,?,?,?)",
                        params![game, r.id, p.uid, r.ended + 30 * DAY, movie],
                    )?;
                }
            }
        }
        ids.push(r.id);
    }
    cleanup(&tx, MAX_FILMS)?;
    tx.commit()?;
    Ok(ids)
}

fn personal(
    db: &Connection,
    catalog: &Catalog,
    user: &Session,
    query: &HashMap<String, String>,
) -> Result<Value> {
    let page = |key: &str, default: i64| -> Result<i64> {
        query
            .get(key)
            .map(|v| v.parse().map_err(|_| Error::new(400, "页码不正确")))
            .unwrap_or(Ok(default))
    };
    let limit = page("limit", 20)?.clamp(1, 50);
    let offset = page("offset", 0)?.clamp(0, 10_000_000);
    let filter = |key: &str| {
        query
            .get(key)
            .map(String::as_str)
            .filter(|s| *s != "all")
            .unwrap_or("")
    };
    let game = filter("game");
    let mode = filter("mode");
    let from = " FROM scores s JOIN results r USING(game,match)
        WHERE s.uid=?1 AND (?2='' OR r.game=?2) AND (?3='' OR r.mode=?3)
        AND (?4='' OR (r.game=?4 AND r.room=?5))";
    let mut stmt = db.prepare(&format!(
        "SELECT s.game,count(*),sum(win),sum(coalesce(place=1,0)),
                   sum(CASE WHEN bb>0 THEN delta ELSE 0 END),
                   round(sum(CASE WHEN bb>0 THEN delta*1.0/bb ELSE 0 END),3),
                   sum(CASE WHEN bb IS NULL THEN delta ELSE 0 END)
                   {from} GROUP BY s.game"
    ))?;
    let mut rows = stmt.query(params![user.uid, game, mode, user.game, user.room])?;
    let mut summary = Vec::new();
    let mut total = 0i64;
    while let Some(r) = rows.next()? {
        let played = r.get::<_, i64>(1)?;
        total += played;
        summary.push(json!({
            "game":r.get::<_,String>(0)?,"played":played,"wins":r.get::<_,i64>(2)?,
            "first":r.get::<_,i64>(3)?,"net":r.get::<_,i64>(4)?,"bb":r.get::<_,f64>(5)?,
            "upgrades":r.get::<_,i64>(6)?,
        }));
    }
    let mut stmt = db.prepare(&format!(
        "SELECT s.game,s.match,s.seat,s.win,s.place,s.delta,s.bb,
        r.room,r.ended,r.mode,r.lineup,EXISTS(SELECT 1 FROM films f
            WHERE f.game=s.game AND f.match=s.match AND f.uid=s.uid AND f.expires>?6)
        {from} ORDER BY r.ended DESC,r.rowid DESC LIMIT ?7 OFFSET ?8"
    ))?;
    let mut rows = stmt.query(params![
        user.uid,
        game,
        mode,
        user.game,
        user.room,
        now(),
        limit,
        offset
    ])?;
    let mut items = Vec::new();
    while let Some(r) = rows.next()? {
        let game = r.get::<_, String>(0)?;
        let id = r.get::<_, String>(1)?;
        let seat = r.get::<_, i64>(2)?;
        let mut players: Vec<Value> = serde_json::from_str(&r.get::<_, String>(10)?)?;
        for p in &mut players {
            let me = p["seat"] == seat;
            p.as_object_mut()
                .ok_or_else(invalid)?
                .insert("me".into(), json!(me));
        }
        let mut item = json!({"game":game,"id":id,"seat":seat,"win":r.get::<_,bool>(3)?,
            "rank":r.get::<_,Option<i64>>(4)?,"delta":r.get::<_,i64>(5)?,"bb":r.get::<_,Option<i64>>(6)?,
            "room":r.get::<_,String>(7)?,"ended":r.get::<_,i64>(8)?,"mode":r.get::<_,String>(9)?,"players":players});
        if r.get::<_, bool>(11)? && catalog.hosts.contains_key(&game) {
            item["replay_url"] = json!(format!("{}#replay={id}", catalog.url(&game)));
        }
        items.push(item);
    }
    Ok(json!({"items":items,"summary":summary,"total":total}))
}

fn movie(db: &Connection, user: &Session, game: &str, id: &str) -> Result<Vec<u8>> {
    db.query_row("SELECT f.body FROM films f JOIN results r USING(game,match)
         WHERE f.uid=? AND f.game=? AND f.match=? AND f.expires>? AND (?='' OR (f.game=? AND r.room=?))",
         params![user.uid,game,id,now(),user.game,user.game,user.room],|r|r.get(0))
        .optional()?.ok_or_else(||Error::new(404,"回放已过期或不存在"))
}

fn decode(data: &[u8]) -> Result<Value> {
    let view: Value = serde_json::from_reader(ZlibDecoder::new(data).take(MAX_VIEW))?;
    Ok(json!({"replay":view}))
}

impl Hub {
    pub fn personal(&self, user: &Session, query: &HashMap<String, String>) -> Result<Value> {
        personal(&*self.store.db()?, &self.catalog, user, query)
    }

    pub fn replay(&self, user: &Session, game: &str, id: &str) -> Result<Value> {
        let data = movie(&*self.store.db()?, user, game, id)?;
        decode(&data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> Result<(Connection, Catalog)> {
        let db = Connection::open_in_memory()?;
        initialize(&db)?;
        Ok((db, Catalog::load("games.test:9443", None, None, None)?))
    }
    fn user(uid: &str) -> Session {
        Session {
            token: String::new(),
            uid: uid.into(),
            username: uid.into(),
            name: uid.into(),
            game: String::new(),
            room: String::new(),
            expires: now() + 3600,
            legacy: false,
        }
    }
    fn result(id: &str, ended: i64) -> Value {
        json!({"id":id,"room":"ABCDEF","ended":ended,"players":[
            {"name":"Anna","uid":"owner","bot":false,"seat":0,"win":true,"delta":20,"bb":10,"private":"secret"},
            {"name":"Ben","uid":"u123","bot":false,"seat":1,"win":false,"delta":-20,"bb":10}],
            "replays":{"owner":{"hole":["As","Ah"]},"u123":{"hole":["Kc","Qc"]}}})
    }

    #[test]
    fn deduplication_privacy_and_retention() -> Result<()> {
        let (mut db, c) = setup()?;
        let r = result("table-7", now());
        accept(&mut db, "poker", prepare(json!([r, r]))?)?;
        accept(&mut db, "poker", prepare(json!([r]))?)?;
        let owner = user("owner");
        let query = HashMap::from([
            ("mode".into(), "human".into()),
            ("game".into(), "poker".into()),
        ]);
        let page = personal(&db, &c, &owner, &query)?;
        assert_eq!(page["total"], 1);
        assert_eq!(page["summary"][0]["bb"], 2.);
        assert_eq!(page["items"][0]["players"][0]["me"], true);
        let text = page.to_string();
        assert!(!text.contains("uid") && !text.contains("hole") && !text.contains("secret"));
        assert_eq!(
            decode(&movie(&db, &user("u123"), "poker", "table-7")?)?["replay"]["hole"],
            json!(["Kc", "Qc"])
        );
        assert!(movie(&db, &user("outsider"), "poker", "table-7").is_err());
        assert!(movie(&db, &owner, "gd", "table-7").is_err());
        let mut guest = owner.clone();
        guest.game = "poker".into();
        guest.room = "ZZZZZZ".into();
        assert!(movie(&db, &guest, "poker", "table-7").is_err());
        assert_eq!(personal(&db, &c, &guest, &query)?["total"], 0);
        accept(
            &mut db,
            "poker",
            prepare(json!([result("old", now() - 31 * DAY)]))?,
        )?;
        assert_eq!(
            personal(
                &db,
                &c,
                &owner,
                &HashMap::from([("offset".into(), "1".into())])
            )?["items"][0]["id"],
            "old"
        );
        assert!(movie(&db, &owner, "poker", "old").is_err());
        cleanup(&db, 0)?;
        let page = personal(&db, &c, &owner, &query)?;
        assert_eq!(page["total"], 2);
        assert!(page["items"][0].get("replay_url").is_none());
        Ok(())
    }

    #[test]
    fn guandan_scopes_advice_and_solo_upgrades() -> Result<()> {
        let (mut db, c) = setup()?;
        let r = json!({"id":"first","room":"ABCDEF","ended":now(),
            "players":[{"seat":0,"uid":"owner","bot":false,"rank":1,"delta":2,"win":true,"actual_delta":0,"ace_try":2},
                {"seat":1,"bot":true,"rank":2,"delta":0,"win":false}],
            "replay":{"events":[1],"views":[{"advice":"mine"},{"advice":"other"}]}});
        accept(&mut db, "gd", prepare(json!([r]))?)?;
        let owner = user("owner");
        let page = personal(&db, &c, &owner, &HashMap::new())?;
        assert_eq!(page["items"][0]["players"][0]["ace_try"], 2);
        assert_eq!(page["items"][0]["players"][0]["actual_delta"], 0);
        assert_eq!(
            decode(&movie(&db, &owner, "gd", "first")?)?["replay"],
            json!({"events":[1],"advice":"mine","me":0})
        );
        assert_eq!(
            personal(
                &db,
                &c,
                &owner,
                &HashMap::from([("mode".into(), "human".into())])
            )?["total"],
            0
        );
        assert_eq!(
            personal(&db, &c, &owner, &Default::default())?["summary"][0]["upgrades"],
            2
        );
        Ok(())
    }

    #[test]
    fn bad_score_rolls_back_the_entire_delivery() -> Result<()> {
        let (mut db, c) = setup()?;
        let mut bad = result("bad", now());
        bad["players"][1]["uid"] = json!("owner");
        assert!(accept(
            &mut db,
            "poker",
            prepare(json!([result("good", now()), bad]))?
        )
        .is_err());
        assert_eq!(
            personal(&db, &c, &user("owner"), &Default::default())?["total"],
            0
        );
        Ok(())
    }
}
