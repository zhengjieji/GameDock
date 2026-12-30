use super::{digest, hex_id, issue, nickname, now, private_file, text, Session, Store, DAY};
use crate::{Error, Result};
use argon2::{
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Algorithm, Argon2, Params, Version,
};
use rand::{rngs::OsRng, seq::SliceRandom};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::{fs, io::Write, path::Path};
use unicode_normalization::UnicodeNormalization;

fn valid_username(s: &str) -> bool {
    (3..=24).contains(&s.len())
        && s.as_bytes()[0].is_ascii_alphabetic()
        && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

fn password(s: &str) -> Result<()> {
    if !(10..=128).contains(&s.chars().count()) || s.trim().is_empty() {
        return Err(
            Error::new(400, "密码长度应为 10–128 个字符，不能全是空格").code("invalid_password")
        );
    }
    if s.contains(['\r', '\n']) {
        return Err(Error::new(400, "密码不能换行").code("invalid_password"));
    }
    Ok(())
}

pub(super) fn hash_password(password: &str) -> Result<String> {
    // Keep the deployed PHC parameters. Every credential gets a fresh salt.
    let params = Params::new(65536, 3, 2, None).expect("valid Argon2id settings");
    let hasher = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let salt = SaltString::generate(&mut OsRng);
    Ok(hasher
        .hash_password(password.as_bytes(), &salt)
        .map_err(|_| Error::new(500, "暂时无法保存密码"))?
        .to_string())
}

struct Credentials {
    uid: String,
    hash: String,
    other: Option<String>,
}

fn check(user: Option<&Credentials>, value: &str, dummy: &str) -> bool {
    // Always perform both password checks, including for unknown accounts.
    let first = user.map(|u| u.hash.as_str());
    let second = user.and_then(|u| u.other.as_deref());
    let mut accepted = false;
    for stored in [first, second] {
        let valid = PasswordHash::new(stored.unwrap_or(dummy)).is_ok_and(|hash| {
            Argon2::default()
                .verify_password(value.as_bytes(), &hash)
                .is_ok()
        });
        accepted |= valid && stored.is_some();
    }
    accepted
}

pub fn init_owner(dir: &Path, value: &str) -> Result<()> {
    password(value)?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)?;
    let key = dir.join("gateway.key");
    let path = dir.join("accounts.db");
    if key.try_exists()? || path.try_exists()? {
        return Err(Error::new(
            409,
            "Choose an unused private directory. Existing accounts cannot be reset here.",
        ));
    }
    let hash = hash_password(value)?;
    let mut key_file = private_file(&key)?;
    key_file.write_all(hex_id::<32>().as_bytes())?;
    key_file.sync_all()?;
    // Reserve before opening SQLite: another initializer must never win a race here.
    private_file(&path)?;
    let store = Store::open(&path)?;
    store.db()?.execute(
        "INSERT INTO accounts(uid,username,name,hash,created) VALUES('owner','owner','owner',?,?)",
        params![hash, now()],
    )?;
    Ok(())
}

impl Store {
    pub fn has_owner(&self) -> Result<bool> {
        Ok(self.db()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM accounts WHERE uid='owner')",
            [],
            |r| r.get(0),
        )?)
    }

    /// This operation is only for startup. Never re-enable a rotated key on restart.
    pub fn bootstrap(&self, players: &Path) -> Result<()> {
        self.transaction(|tx|{
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM accounts)",[],|r|r.get::<_,bool>(0))? {
                return Ok(());
            }
            for index in 0..=8 {
                let uid=if index==0 {"owner".to_string()} else { format!("player{index}") };
                let path=players.join(format!("{uid}.txt"));
                if index!=0 && !path.try_exists()? {continue;}
                let contents=fs::read_to_string(path)?;
                let fields:std::collections::HashMap<_,_>=contents.lines().filter_map(|line|line.split_once(": ")).collect();
                let invalid=||Error::new(400,"Invalid local account file");
                let secret=fields.get("Password").ok_or_else(invalid)?;
                let key=fields.get("Key").ok_or_else(invalid)?;
                if fields.get("Username")!=Some(&uid.as_str()) || secret.chars().count()<16 || key.chars().count()<16 {
                    return Err(invalid());
                }
                tx.execute("INSERT INTO accounts(uid,username,name,hash,other,legacy,created) VALUES(?1,?1,?1,?2,?3,1,?4)",
                    params![uid,hash_password(secret)?,hash_password(key)?,now()])?;
            }
            Ok(())
        })
    }

    fn credentials(&self, username: &str) -> Result<Option<Credentials>> {
        Ok(self
            .db()?
            .query_row(
                "SELECT uid,hash,other FROM accounts WHERE username=?",
                [username],
                |r| {
                    Ok(Credentials {
                        uid: r.get(0)?,
                        hash: r.get(1)?,
                        other: r.get(2)?,
                    })
                },
            )
            .optional()?)
    }

    async fn worker<T: Send + 'static>(
        &self,
        job: impl FnOnce(&str) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let failure = |_| Error::new(500, "账号服务暂时不可用");
        let permit = self
            .workers
            .clone()
            .acquire_owned()
            .await
            .map_err(failure)?;
        let dummy = self.dummy.clone();
        tokio::task::spawn_blocking(move || {
            // Hold the permit even if the client disconnects during hashing.
            let _permit = permit;
            job(&dummy)
        })
        .await
        .map_err(|_| Error::new(500, "账号服务暂时不可用"))?
    }

    pub async fn login(&self, body: &Value, current: &str) -> Result<String> {
        let username = text(body, "username")?.trim();
        let value = text(body, "password")?.to_owned();
        let invalid = || Error::new(401, "账号或密码不正确");
        if value.chars().count() > 128 || !valid_username(username) {
            return Err(invalid());
        }
        let user = self.credentials(username)?;
        let user = self
            .worker(move |dummy| {
                if !check(user.as_ref(), &value, dummy) {
                    return Err(invalid());
                }
                user.ok_or_else(invalid)
            })
            .await?;
        self.transaction(|tx| {
            let uid = &user.uid;
            if tx
                .prepare("SELECT 1 FROM disabled WHERE uid=?")?
                .exists([uid])?
            {
                return Err(Error::new(403, "账号已停用，请联系管理员").code("disabled"));
            }
            if !tx
                .prepare("SELECT 1 FROM accounts WHERE uid=? AND hash=?")?
                .exists(params![uid, user.hash])?
            {
                return Err(Error::new(401, "密码已修改，请重新登录"));
            }
            if body["replace"] != true
                && tx
                    .prepare("SELECT 1 FROM sessions WHERE uid=? AND expires>? AND token<>?")?
                    .exists(params![uid, now(), digest(current)])?
            {
                return Err(Error::new(409, "此账号已在其他设备登录").code("session_active"));
            }
            issue(tx, uid, current, None)
        })
    }

    pub async fn change_password(&self, caller: &Session, body: &Value) -> Result<String> {
        let old = text(body, "current")?.to_owned();
        let new = text(body, "password")?.to_owned();
        password(&new)?;
        if !(1..=128).contains(&old.chars().count()) {
            return Err(Error::new(400, "请输入当前密码").code("current_password_incorrect"));
        }
        let user = self.credentials(&caller.username)?;
        let encoded = self
            .worker(move |dummy| {
                if !check(user.as_ref(), &old, dummy) {
                    return Err(
                        Error::new(403, "当前密码不正确").code("current_password_incorrect")
                    );
                }
                // Imported accounts can sign in with either credential. Do not
                // silently preserve the other one as the replacement password.
                if old == new
                    || (user.as_ref().is_some_and(|u| u.other.is_some())
                        && check(user.as_ref(), &new, dummy))
                {
                    return Err(Error::new(400, "新密码不能与当前密码相同").code("password_reused"));
                }
                hash_password(&new)
            })
            .await?;
        self.transaction(|tx| {
            if !tx
                .prepare(
                    "SELECT 1 FROM sessions WHERE token=? AND expires>? AND uid=? AND game=''",
                )?
                .exists(params![caller.token, now(), caller.uid])?
            {
                return Err(Error::new(401, "请重新登录"));
            }
            tx.execute(
                "UPDATE accounts SET hash=?,other=NULL,legacy=0 WHERE uid=?",
                params![encoded, caller.uid],
            )?;
            issue(tx, &caller.uid, "", None)
        })
    }

    pub fn issue_code(&self) -> Result<Value> {
        const SYMBOLS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
        self.transaction(|tx| {
            let count: u32 =
                tx.query_row("SELECT COUNT(*) FROM codes WHERE expires>?", [now()], |r| {
                    r.get(0)
                })?;
            if count >= 50 {
                return Err(Error::new(
                    400,
                    "已有 50 个有效邀请码，请先撤销不用的邀请码",
                ));
            }
            let code: String = (0..16)
                .map(|_| char::from(*SYMBOLS.choose(&mut OsRng).expect("non-empty alphabet")))
                .collect();
            let id = hex_id::<10>();
            let expires = now() + DAY;
            tx.execute(
                "INSERT INTO codes(id,code,expires) VALUES(?,?,?)",
                params![id, code, expires],
            )?;
            Ok(json!({"id":id,"code":code,"expires":expires}))
        })
    }

    pub fn codes(&self) -> Result<Value> {
        let connection = self.db()?;
        let mut statement = connection
            .prepare("SELECT id,code,expires FROM codes WHERE expires>? ORDER BY rowid DESC")?;
        let codes=statement.query_map([now()],|r|Ok(json!({
            "id":r.get::<_,String>(0)?,"code":r.get::<_,String>(1)?,"expires":r.get::<_,i64>(2)?
        })))?.collect::<rusqlite::Result<Vec<Value>>>()?;
        Ok(json!({"codes":codes}))
    }

    pub fn revoke(&self, id: &str) -> Result<()> {
        self.db()?.execute("DELETE FROM codes WHERE id=?", [id])?;
        Ok(())
    }

    pub async fn register(&self, body: &Value, current: &str) -> Result<String> {
        let username = text(body, "username")?.trim().to_ascii_lowercase();
        let code: String = text(body, "code")?
            .nfkc()
            .filter(|c| !c.is_whitespace() && *c != '-')
            .map(|c| c.to_ascii_uppercase())
            .collect();
        if !valid_username(&username) {
            return Err(Error::new(
                400,
                "账号为 3–24 位，须以英文字母开头，只能包含英文字母、数字和下划线",
            )
            .code("username_invalid"));
        }
        if matches!(
            username.as_str(),
            "owner" | "admin" | "guest" | "bot" | "system"
        ) {
            return Err(Error::new(400, "此账号不可用，请换一个").code("username_reserved"));
        }
        let value = text(body, "password")?.to_owned();
        password(&value)?;
        let name = nickname(body)?;
        let invalid =
            || Error::new(400, "邀请码无效或已过期，请使用新的邀请码").code("invalid_code");
        if !self
            .db()?
            .prepare("SELECT 1 FROM codes WHERE code=? AND expires>?")?
            .exists(params![code, now()])?
        {
            return Err(invalid());
        }
        let encoded = self.worker(move |_| hash_password(&value)).await?;
        let uid = format!("u{}", hex_id::<10>());
        self.transaction(|tx| {
            if tx.execute(
                "DELETE FROM codes WHERE code=? AND expires>?",
                params![code, now()],
            )? != 1
            {
                return Err(invalid());
            }
            if tx
                .prepare("SELECT 1 FROM accounts WHERE username=?")?
                .exists([&username])?
            {
                return Err(Error::new(409, "此账号已注册，请换一个").code("username_taken"));
            }
            tx.execute(
                "INSERT INTO accounts(uid,username,name,hash,created) VALUES(?,?,?,?,?)",
                params![uid, username, name, encoded, now()],
            )?;
            issue(tx, &uid, current, None)
        })
    }
}
