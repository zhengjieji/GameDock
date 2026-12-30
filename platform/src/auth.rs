//! The same SQLite file holds accounts, sessions, invitations and game records.
//! Public cookie values never appear in the database.
use crate::{Error, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::OpenOptions,
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::Semaphore;
use unicode_general_category::{get_general_category, GeneralCategory};
use unicode_normalization::UnicodeNormalization;

mod accounts;
mod invitations;
#[cfg(test)]
mod tests;
pub use accounts::init_owner;

const HOUR: i64 = 3600;
pub const DAY: i64 = 24 * HOUR;

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

pub fn digest(raw: &str) -> String {
    format!("{:x}", Sha256::digest(raw.as_bytes()))
}

pub fn new_ticket() -> String {
    let mut bytes = [0; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn hex_id<const N: usize>() -> String {
    use std::fmt::Write;
    let mut bytes = [0; N];
    OsRng.fill_bytes(&mut bytes);
    let mut encoded = String::with_capacity(2 * N);
    for byte in bytes {
        write!(&mut encoded, "{byte:02x}").expect("writing to a string");
    }
    encoded
}

pub fn valid_ticket(raw: &str) -> bool {
    raw.len() == 43
        && raw
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

pub fn text<'a>(body: &'a Value, field: &str) -> Result<&'a str> {
    match body.get(field) {
        None => Ok(""),
        Some(value) => value
            .as_str()
            .ok_or_else(|| Error::new(400, "请检查填写的内容")),
    }
}

fn display_name(body: &Value) -> Result<String> {
    use GeneralCategory::*;
    let normalized: String = text(body, "name")?.nfkc().collect();
    let name = normalized.trim();
    if !(1..=10).contains(&name.chars().count())
        || name.chars().any(|c| {
            matches!(
                get_general_category(c),
                Control
                    | Format
                    | Unassigned
                    | PrivateUse
                    | Surrogate
                    | LineSeparator
                    | ParagraphSeparator
            )
        })
        || !name.chars().any(|c| {
            !matches!(
                get_general_category(c),
                NonspacingMark | SpacingMark | EnclosingMark | SpaceSeparator
            ) && !matches!(c, '\u{115f}' | '\u{1160}' | '\u{2800}')
        })
    {
        return Err(Error::new(400, "昵称须包含 1–10 个可见字符").code("invalid_name"));
    }
    // A name accepted by the lobby must be usable at either game's table.
    let compact = name_key(name);
    let letters: String = compact.chars().filter(|c| c.is_alphanumeric()).collect();
    if letters
        .strip_prefix("bot")
        .is_some_and(|rest| rest.chars().all(char::is_numeric))
        || compact
            .strip_prefix("ai")
            .is_some_and(|rest| rest.chars().all(char::is_numeric))
    {
        return Err(Error::new(400, "此昵称仅供电脑玩家使用，请换一个").code("name_reserved"));
    }
    Ok(name.to_owned())
}

fn name_key(name: &str) -> String {
    use unicode_casefold::UnicodeCaseFold;
    name.nfkc()
        .filter(|c| !c.is_whitespace())
        .case_fold()
        .collect()
}

pub fn nickname(body: &Value) -> Result<String> {
    let name = display_name(body)?;
    if name_key(&name)
        .strip_prefix("guest")
        .is_some_and(|suffix| !suffix.is_empty() && suffix.chars().all(|c| c.is_ascii_digit()))
    {
        return Err(Error::new(400, "此昵称仅供游客使用，请换一个").code("name_reserved"));
    }
    Ok(name)
}

pub(crate) fn private_file(path: &Path) -> Result<std::fs::File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    Ok(options.open(path)?)
}

#[derive(Clone)]
pub struct Session {
    /// SHA-256 of the cookie value.
    pub token: String,
    pub uid: String,
    pub username: String,
    pub name: String,
    pub game: String,
    pub room: String,
    pub expires: i64,
    pub legacy: bool,
}

impl Session {
    pub fn info(&self) -> Value {
        json!({"id":self.uid,"username":self.username,"name":self.name,"owner":self.uid=="owner",
            "guest":!self.game.is_empty(),"legacy":self.legacy,"game":self.game,"room":self.room})
    }
}

#[derive(Clone)]
pub struct Store {
    db: Arc<Mutex<Connection>>,
    workers: Arc<Semaphore>,
    dummy: Arc<str>,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if path != Path::new(":memory:") && !path.try_exists()? {
            private_file(path)?;
        }
        let db = Connection::open(path)?;
        db.execute_batch(include_str!("auth/schema.sql"))?;
        let store = Self {
            db: Arc::new(Mutex::new(db)),
            workers: Arc::new(Semaphore::new(3)),
            dummy: accounts::hash_password(&new_ticket())?.into(),
        };
        store.cleanup()?;
        Ok(store)
    }

    pub fn db(&self) -> Result<MutexGuard<'_, Connection>> {
        self.db
            .lock()
            .map_err(|_| Error::new(500, "账号服务暂时不可用"))
    }

    fn transaction<T>(&self, operation: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut connection = self.db()?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let output = operation(&tx)?;
        tx.commit()?;
        Ok(output)
    }

    pub fn cleanup(&self) -> Result<()> {
        self.transaction(|tx| {
            let time = now();
            for table in ["sessions", "ended", "codes", "invites", "banned"] {
                tx.execute(&format!("DELETE FROM {table} WHERE expires<=?"), [time])?;
            }
            Ok(())
        })
    }

    pub fn session(&self, raw: &str) -> Result<Option<Session>> {
        if !valid_ticket(raw) {
            return Ok(None);
        }
        let session = self
            .db()?
            .query_row(
                "SELECT s.token,s.uid,s.game,s.room,s.expires,COALESCE(a.username,''),
                    COALESCE(a.name,s.guest_name),COALESCE(a.legacy,0)
             FROM sessions s LEFT JOIN accounts a ON a.uid=s.uid
             WHERE s.token=? AND s.expires>? AND NOT EXISTS
                 (SELECT 1 FROM disabled WHERE uid=s.uid)",
                params![digest(raw), now()],
                |r| {
                    Ok(Session {
                        token: r.get(0)?,
                        uid: r.get(1)?,
                        game: r.get(2)?,
                        room: r.get(3)?,
                        expires: r.get(4)?,
                        username: r.get(5)?,
                        name: r.get(6)?,
                        legacy: r.get(7)?,
                    })
                },
            )
            .optional()?;
        Ok(session)
    }

    pub fn active(&self, hash: &str) -> Result<bool> {
        Ok(self.db()?.query_row(
            "SELECT EXISTS(
            SELECT 1 FROM sessions s WHERE token=? AND expires>?
            AND NOT EXISTS(SELECT 1 FROM disabled WHERE uid=s.uid))",
            params![hash, now()],
            |r| r.get(0),
        )?)
    }

    pub fn reason(&self, raw: &str) -> Result<String> {
        if raw.is_empty() {
            return Ok("login".into());
        }
        Ok(self
            .db()?
            .query_row(
                "SELECT reason FROM ended WHERE token=? AND expires>?",
                params![digest(raw), now()],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or_else(|| "expired".into()))
    }

    pub fn remove(&self, hash: &str, reason: &str) -> Result<()> {
        self.transaction(|tx| remove(tx, hash, reason))
    }
}

pub(crate) fn remove(tx: &Transaction<'_>, hash: &str, reason: &str) -> Result<()> {
    if tx.execute("DELETE FROM sessions WHERE token=?", [hash])? != 0 {
        tx.execute(
            "INSERT OR REPLACE INTO ended VALUES(?,?,?)",
            params![hash, reason, now() + DAY],
        )?;
    }
    Ok(())
}

fn issue(
    tx: &Transaction<'_>,
    uid: &str,
    current: &str,
    guest: Option<(&str, &str, &str)>,
) -> Result<String> {
    if valid_ticket(current) {
        remove(tx, &digest(current), "logout")?;
    }
    let previous: Option<String> = tx
        .query_row("SELECT token FROM sessions WHERE uid=?", [uid], |r| {
            r.get(0)
        })
        .optional()?;
    if let Some(hash) = previous {
        remove(tx, &hash, "replaced")?;
    }
    let token = new_ticket();
    let (game, room, name, age) = match guest {
        Some((game, room, name)) => (game, room, Some(name), 6 * HOUR),
        None => ("", "", None, DAY),
    };
    tx.execute(
        "INSERT INTO sessions(token,uid,guest_name,game,room,expires) VALUES(?,?,?,?,?,?)",
        params![digest(&token), uid, name, game, room, now() + age],
    )?;
    Ok(token)
}
