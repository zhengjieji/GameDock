use super::{
    digest, display_name, issue, name_key, new_ticket, now, remove, valid_ticket, Store, DAY, HOUR,
};
use crate::{Error, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashSet;

pub struct Invitation {
    pub uid: String,
    pub room: String,
    pub buyin: Option<i64>,
    pub expires: i64,
}

fn lookup(db: &Connection, ticket: &str, game: &str) -> Result<Invitation> {
    let expired = || Error::new(410, "邀请已失效，请让房主重新发送邀请链接").code("invite_expired");
    if !valid_ticket(ticket) {
        return Err(expired());
    }
    db.query_row(
        "SELECT uid,room,buyin,expires FROM invites WHERE token=? AND game=? AND expires>?",
        params![digest(ticket), game, now()],
        |r| {
            Ok(Invitation {
                uid: r.get(0)?,
                room: r.get(1)?,
                buyin: r.get(2)?,
                expires: r.get(3)?,
            })
        },
    )
    .optional()?
    .ok_or_else(expired)
}

fn names(db: &Connection, game: &str, room: &str, uid: &str) -> Result<(HashSet<String>, String)> {
    let mut statement = db.prepare(
        "SELECT guest_name FROM sessions WHERE game=? AND room=? AND uid<>? AND expires>?",
    )?;
    let used = statement
        .query_map(params![game, room, uid, now()], |r| {
            Ok(name_key(&r.get::<_, String>(0)?))
        })?
        .collect::<rusqlite::Result<HashSet<_>>>()?;
    let mut index = 1;
    while used.contains(&format!("guest{index}")) {
        index += 1;
    }
    Ok((used, format!("Guest {index}")))
}

impl Store {
    pub fn invite(
        &self,
        uid: &str,
        game: &str,
        room: &str,
        buyin: Option<i64>,
    ) -> Result<(String, i64)> {
        let ticket = new_ticket();
        let expires = now() + 2 * HOUR;
        self.db()?.execute(
            "INSERT INTO invites(token,uid,game,room,buyin,expires) VALUES(?,?,?,?,?,?)",
            params![digest(&ticket), uid, game, room, buyin, expires],
        )?;
        Ok((ticket, expires))
    }

    pub fn lookup(&self, raw: &str, game: &str) -> Result<Invitation> {
        let db = self.db()?;
        lookup(&db, raw, game)
    }

    pub fn guest_name(&self, game: &str, room: &str, uid: &str) -> Result<String> {
        let db = self.db()?;
        Ok(names(&db, game, room, uid)?.1)
    }

    pub fn guest(
        &self,
        ticket: &str,
        game: &str,
        body: &Value,
        uid: &str,
        current: &str,
    ) -> Result<String> {
        self.transaction(|tx| {
            let link=lookup(tx,ticket,game)?;
            let room=&link.room;
            if body["switch_session"] == true {
                if !tx.prepare("SELECT 1 FROM sessions WHERE token=? AND expires>?")?
                    .exists(params![digest(current),now()])? {
                    return Err(Error::expired().code("replaced"));
                }
            } else if tx.prepare("SELECT 1 FROM sessions WHERE token=? AND expires>? AND (game<>? OR room<>? OR uid<>?)")?
                .exists(params![digest(current),now(),game,room,uid])? {
                return Err(Error::new(403,"请先确认是否切换身份"));
            }
            if tx.prepare("SELECT 1 FROM banned WHERE game=? AND room=? AND uid=? AND expires>?")?
                .exists(params![game,room,uid,now()])? {
                return Err(Error::new(403,"你已被移出房间").code("removed"));
            }
            let (used,default)=names(tx,game,room,uid)?;
            let name=if body["name"].is_null() || body["name"]=="" {default.clone()} else {display_name(body)?};
            if used.contains(&name_key(&name)) {
                return Err(Error::new(409,"此昵称已有人使用，请换一个").code("name_taken").extra("name",json!(default)));
            }
            issue(tx,uid,current,Some((game,room,&name)))
        })
    }

    pub fn kick(&self, game: &str, room: &str, target: &str) -> Result<()> {
        self.transaction(|tx| {
            tx.execute(
                "DELETE FROM invites WHERE game=? AND room=?",
                params![game, room],
            )?;
            if !target.is_empty() {
                tx.execute(
                    "INSERT OR REPLACE INTO banned(game,room,uid,expires) VALUES(?,?,?,?)",
                    params![game, room, target, now() + DAY],
                )?;
                let hash: Option<String> = tx
                    .query_row(
                        "SELECT token FROM sessions WHERE uid=? AND game=? AND room=?",
                        params![target, game, room],
                        |r| r.get(0),
                    )
                    .optional()?;
                if let Some(hash) = hash {
                    remove(tx, &hash, "removed")?;
                }
            }
            Ok(())
        })
    }
}
