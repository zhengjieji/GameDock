//! Optional file-provisioned accounts. Only high-entropy keys are supported,
//! never user-selected passwords. Session credentials are short-lived.
use super::*;
use axum::extract::FromRequest;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs, io,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use subtle::ConstantTimeEq;

const MAX_ACCOUNTS: usize = 1024;
const MAX_SESSIONS: usize = 12;
const SESSION_SECS: u64 = 12 * 3600;

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Role {
    Member,
    Player,
    Analyst,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Account {
    username: String,
    role: Role,
    key_hash: String,
}

pub fn digest(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

pub fn decode_hex(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, val) in out.iter_mut().enumerate() {
        *val = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

#[derive(Default, Clone)]
pub struct User {
    pub username: Option<String>,
    pub room: Option<String>,
    role: Option<Role>,
    expires_at: Option<u64>,
    // Local-only lifetime bound. A backward UTC adjustment must never extend
    // a session beyond the elapsed time it was originally granted.
    deadline: Option<Instant>,
}
impl User {
    fn active_at(&self, utc: u64, instant: Instant) -> bool {
        self.expires_at.is_some_and(|end| utc < end)
            && self.deadline.is_some_and(|end| instant < end)
    }
    pub fn table(&self) -> bool {
        self.role != Some(Role::Analyst)
    }
    pub(crate) fn study(&self) -> bool {
        self.role != Some(Role::Player)
    }
    fn status(&self, required: bool) -> Value {
        json!({"required":required,"authenticated":self.username.is_some(),
               "username":self.username,"role":self.role,"expires_at":self.expires_at})
    }
}

struct Bucket {
    since: Instant,
    requests: u32,
}
#[derive(Default)]
pub struct Access {
    platform_key: Option<[u8; 32]>,
    accounts: HashMap<String, (Role, [u8; 32])>,
    sessions: Mutex<HashMap<[u8; 32], User>>,
    limits: Mutex<HashMap<String, Bucket>>,
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn valid_name(s: &str) -> bool {
    (1..=48).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}
fn invalid_config() -> io::Error {
    io::Error::other("Invalid POKERLAB_ACCOUNTS file")
}

impl Access {
    #[cfg(test)]
    pub(super) fn with_test_account(key: &str) -> Self {
        let mut access = Self::default();
        access
            .accounts
            .insert("member".into(), (Role::Member, digest(key)));
        access
    }

    pub fn load() -> io::Result<Self> {
        let mut out = Self::default();
        if let Some(file) = env::var_os("POKERLAB_PLATFORM_KEY_FILE") {
            let config = || io::Error::other("Invalid POKERLAB_PLATFORM_KEY_FILE");
            let key = fs::read_to_string(file)?;
            let key = decode_hex(key.trim())
                .filter(|k| *k != [0; 32])
                .ok_or_else(config)?;
            out.platform_key = Some(key);
            return Ok(out);
        }
        let Some(file) = env::var_os("POKERLAB_ACCOUNTS") else {
            return Ok(out);
        };
        let list: Vec<Account> =
            serde_json::from_slice(&fs::read(file)?).map_err(|_| invalid_config())?;
        if !(1..=MAX_ACCOUNTS).contains(&list.len()) {
            return Err(invalid_config());
        }
        let mut seen = std::collections::HashSet::new();
        for a in list {
            let hash = decode_hex(&a.key_hash).ok_or_else(invalid_config)?;
            if !valid_name(&a.username)
                || !seen.insert(hash)
                || out.accounts.insert(a.username, (a.role, hash)).is_some()
            {
                return Err(invalid_config());
            }
        }
        Ok(out)
    }
    pub fn required(&self) -> bool {
        self.platform() || !self.accounts.is_empty()
    }
    pub fn platform(&self) -> bool {
        self.platform_key.is_some()
    }
    pub fn uses_login_key(&self, key: &str) -> bool {
        let hashes = [
            digest(key),
            digest(&key.to_ascii_lowercase()),
            digest(&key.to_ascii_uppercase()),
        ];
        self.platform_key
            .is_some_and(|k| Some(k) == decode_hex(key))
            || self.accounts.values().any(|(_, h)| hashes.contains(h))
    }
    pub fn recheck(&self, token: &str) -> Result<(), Failure> {
        if self.required() && self.identify(token).is_none() {
            return Err(err(StatusCode::UNAUTHORIZED, "请登录或重新登录"));
        }
        Ok(())
    }
    pub fn identify(&self, session: &str) -> Option<User> {
        // In gateway mode only the middleware can produce this request-local
        // identity. No user token, cookie or WS payload may supply it.
        if self.platform() {
            let mut fields = session.strip_prefix("hub:")?.split(':');
            let role = match fields.next()? {
                "member" => Role::Member,
                "player" => Role::Player,
                _ => return None,
            };
            let id = fields.next()?;
            let room = fields.next()?;
            if !valid_name(id)
                || (id.starts_with('g') == room.is_empty())
                || fields.next().is_some()
                || (!room.is_empty()
                    && (role != Role::Player
                        || room.len() != 6
                        || !room
                            .bytes()
                            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())))
            {
                return None;
            }
            return Some(User {
                username: Some(id.to_owned()),
                role: Some(role),
                room: (!room.is_empty()).then(|| room.to_owned()),
                ..User::default()
            });
        }
        if !self.required() {
            return Some(User::default());
        }
        if session.len() != 64 {
            return None;
        }
        let key = digest(session);
        let mut sessions = self.sessions.lock().ok()?;
        let user = sessions.get(&key)?;
        if user.active_at(now(), Instant::now()) {
            return Some(user.clone());
        }
        // Expiration is final even if a subsequent clock correction would
        // put UTC before the published expiration time again.
        sessions.remove(&key);
        None
    }
    // Small fixed windows. Use the transport peer for anonymous requests,
    // never a client-supplied forwarding header. Bound memory in all cases.
    fn allow(&self, key: String, max: u32, seconds: u64) -> bool {
        let Ok(mut limits) = self.limits.lock() else {
            return false;
        };
        if limits.len() >= 8192 {
            limits.retain(|_, b| b.since.elapsed() < Duration::from_secs(60));
            if limits.len() >= 8192 && !limits.contains_key(&key) {
                return false;
            }
        }
        let b = limits.entry(key).or_insert_with(|| Bucket {
            since: Instant::now(),
            requests: 0,
        });
        if b.since.elapsed() >= Duration::from_secs(seconds) {
            b.since = Instant::now();
            b.requests = 0;
        }
        if b.requests >= max {
            return false;
        }
        b.requests += 1;
        true
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Login {
    username: String,
    key: String,
}

pub fn session(h: &HeaderMap) -> &str {
    h.get("x-session")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

/// Middleware authorizes headers before the body arrives. A client can still
/// log out or expire while uploading. Check again before dispatching JSON.
pub struct Input<T>(pub T);
impl<T: serde::de::DeserializeOwned + Send> FromRequest<Directory> for Input<T> {
    type Rejection = Response;

    async fn from_request(req: Request, svc: &Directory) -> Result<Self, Response> {
        let token = session(req.headers()).to_owned();
        let Json(value) = Json::<T>::from_request(req, svc)
            .await
            .map_err(IntoResponse::into_response)?;
        svc.auth
            .recheck(&token)
            .map_err(IntoResponse::into_response)?;
        Ok(Self(value))
    }
}
fn limited() -> Failure {
    err(StatusCode::TOO_MANY_REQUESTS, "请求频率过高，请稍后再试")
}
pub async fn status(State(rooms): State<Directory>, headers: HeaderMap) -> Reply {
    let a = &rooms.auth;
    Ok(Json(
        a.identify(session(&headers))
            .unwrap_or_default()
            .status(a.required()),
    ))
}
pub async fn login(State(rooms): State<Directory>, Json(input): Json<Login>) -> Reply {
    let a = &rooms.auth;
    if !a.required() {
        return Err(invalid("服务未启用账户登录".into()));
    }
    let account = a.accounts.get(&input.username);
    let key = account.map(|_| input.username.as_str()).unwrap_or("");
    if !a.allow(format!("login:{key}"), 12, 60) {
        return Err(limited());
    }
    let hash = digest(&input.key);
    let expected = account.map(|(_, h)| *h).unwrap_or_default();
    if !bool::from(hash.ct_eq(&expected)) || account.is_none() || decode_hex(&input.key).is_none() {
        return Err(err(StatusCode::UNAUTHORIZED, "账户或访问密钥无效"));
    }
    let mut sessions = a.sessions.lock().map_err(|_| unavailable())?;
    let issued = Instant::now();
    let t = now();
    sessions.retain(|_, s| s.active_at(t, issued));
    let user = User {
        username: Some(input.username),
        room: None,
        role: Some(account.unwrap().0),
        expires_at: Some(t + SESSION_SECS),
        deadline: Some(issued + Duration::from_secs(SESSION_SECS)),
    };
    let other = sessions.iter().filter(|(_, s)| s.username == user.username);
    if other.clone().count() >= MAX_SESSIONS {
        if let Some(key) = other
            .min_by_key(|(_, u)| (u.expires_at, u.deadline))
            .map(|(k, _)| *k)
        {
            sessions.remove(&key);
        }
    }
    let token = format!("{:032x}{:032x}", OsRng.gen::<u128>(), OsRng.gen::<u128>());
    let mut result = user.status(true);
    result["session"] = json!(token);
    sessions.insert(digest(&token), user);
    Ok(Json(result))
}
pub async fn logout(State(rooms): State<Directory>, headers: HeaderMap) -> Reply {
    rooms
        .auth
        .sessions
        .lock()
        .map_err(|_| unavailable())?
        .remove(&digest(session(&headers)));
    Ok(Json(User::default().status(rooms.auth.required())))
}

/// These private gateway endpoints do not exist on standalone servers.
pub(super) fn platform_routes(access: &Access) -> Router<Directory> {
    let router = Router::new();
    if access.platform() {
        router
            .route("/api/platform/resume", get(super::resume))
            .route("/api/platform/rooms", get(platform::rooms))
            .route("/api/platform/close", post(platform::close))
            .route("/api/platform/results", get(platform::results))
            .route("/api/platform/ack", post(platform::ack))
    } else {
        router
    }
}

fn gateway(req: &mut Request, a: &Access, expected: &[u8; 32]) -> Result<(), Failure> {
    let reject = || err(StatusCode::UNAUTHORIZED, "需要平台登录");
    let value = |name: &str| {
        let mut values = req.headers().get_all(name).iter();
        let first = values
            .next()
            .map(|v| v.to_str().map_err(|_| reject()))
            .transpose()?;
        if values.next().is_some() {
            return Err(reject());
        }
        Ok(first.unwrap_or(""))
    };
    let key = decode_hex(value("x-platform-key")?).ok_or_else(reject)?;
    if !bool::from(key.ct_eq(expected)) {
        return Err(reject());
    }
    if req.uri().path() == "/api/health" {
        return Ok(());
    }
    let who = value("x-platform-user")?;
    let role = value("x-platform-role")?;
    let scope = value("x-platform-room")?;
    if !valid_name(who) || !matches!(role, "player" | "member") {
        return Err(reject());
    }
    let identity = format!("hub:{role}:{who}:{scope}");
    let user = a.identify(&identity).ok_or_else(reject)?;
    let control = matches!(
        req.uri().path(),
        "/api/platform/rooms"
            | "/api/platform/close"
            | "/api/platform/results"
            | "/api/platform/ack"
    );
    if control != (who == "dock_service") || (control && (role != "member" || !scope.is_empty())) {
        return Err(err(StatusCode::FORBIDDEN, "仅限平台服务"));
    }
    if user.room.is_some()
        && !matches!(
            req.uri().path(),
            "/api/auth/session"
                | "/api/platform/resume"
                | "/api/join"
                | "/api/state"
                | "/api/command"
                | "/api/ws"
                | "/api/buy-ins/check"
        )
    {
        return Err(err(StatusCode::FORBIDDEN, "访客仅可加入受邀房间"));
    }
    if req.uri().path() == "/api/auth/session" && req.method() != axum::http::Method::GET {
        return Err(err(StatusCode::FORBIDDEN, "请通过平台管理账号"));
    }
    req.headers_mut().remove("x-platform-key");
    req.headers_mut()
        .insert("x-session", identity.parse().map_err(|_| reject())?);
    Ok(())
}

pub fn check(req: &mut Request, a: &Access) -> Result<(), Failure> {
    if let Some(key) = &a.platform_key {
        if req.uri().path().starts_with("/api/") {
            gateway(req, a, key)?;
        }
    }
    let path = req.uri().path();
    if !path.starts_with("/api/") || matches!(path, "/api/health" | "/api/openapi.json") {
        return Ok(());
    }
    if a.required() {
        let peer = req
            .extensions()
            .get::<axum::extract::ConnectInfo<SocketAddr>>()
            .map(|c| c.0.ip().to_string())
            .unwrap_or_default();
        if !a.allow(format!("api:{peer}"), 600, 1) {
            return Err(limited());
        }
        if path == "/api/auth/session"
            && req.method() == axum::http::Method::POST
            && !a.allow(format!("login-peer:{peer}"), 120, 60)
        {
            return Err(limited());
        }
        if path == "/api/ws" && !a.allow(format!("ws:{peer}"), 120, 60) {
            return Err(limited());
        }
    }
    if path == "/api/auth/session" {
        return Ok(());
    }
    let token = session(req.headers());
    // Browsers can't set arbitrary headers on WebSocket upgrades. The
    // first text frame is checked before the stream can access a room.
    if path == "/api/ws" && token.is_empty() {
        return Ok(());
    }
    let user = a
        .identify(token)
        .ok_or_else(|| err(StatusCode::UNAUTHORIZED, "请登录或重新登录"))?;
    let study = path.starts_with("/api/jobs")
        || path.starts_with("/api/study/")
        || path.starts_with("/api/solve/");
    if (study && !user.study()) || (!study && !user.table()) {
        return Err(err(StatusCode::FORBIDDEN, "当前账户无此权限"));
    }
    if let Some(name) = &user.username {
        if !a.allow(format!("account:{name}"), 60, 1) {
            return Err(limited());
        }
        if req.method() == axum::http::Method::POST
            && (matches!(
                path,
                "/api/create"
                    | "/api/study/review"
                    | "/api/study/call-equity"
                    | "/api/study/range-equity"
                    | "/api/study/practice-pack/sweep"
                    | "/api/study/practice-library/sweep"
                    | "/api/jobs"
                    | "/api/jobs/estimate"
                    | "/api/jobs/resume"
                    | "/api/jobs/checkpoint-info"
                    | "/api/jobs/checkpoint-open"
                    | "/api/jobs/checkpoint-view"
            ) || (path.starts_with("/api/jobs/")
                && (path.ends_with("/view")
                    || path.ends_with("/resume")
                    || path.ends_with("/sweep"))))
            && !a.allow(format!("heavy:{name}"), 30, 60)
        {
            return Err(limited());
        }
        if let Some(suffix) = path.strip_prefix("/api/jobs/") {
            if !matches!(
                suffix,
                "resume" | "estimate" | "checkpoint-info" | "checkpoint-view" | "checkpoint-open"
            ) {
                let id = suffix.split('/').next().unwrap_or_default();
                if id.len() != 32
                    || !id.bytes().all(|c| c.is_ascii_hexdigit())
                    || !jobs::owns(id, Some(name))
                {
                    return Err(err(StatusCode::NOT_FOUND, "任务不存在或已过期"));
                }
            }
        }
    }
    req.extensions_mut().insert(user);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_session_boundaries_are_exclusive() {
        let issued = Instant::now();
        let deadline = issued + Duration::from_secs(SESSION_SECS);
        let user = User {
            expires_at: Some(SESSION_SECS),
            deadline: Some(deadline),
            ..User::default()
        };
        assert!(user.active_at(SESSION_SECS - 1, deadline - Duration::from_millis(1)));
        assert!(!user.active_at(SESSION_SECS, issued));
        assert!(!user.active_at(0, deadline));
        assert!(user.status(true).get("deadline").is_none());
    }

    #[test]
    fn first_observed_expiration_removes_only_that_session() {
        let mut access = Access::default();
        access
            .accounts
            .insert("member".into(), (Role::Member, [0; 32]));
        let valid = User {
            username: Some("member".into()),
            room: None,
            role: Some(Role::Member),
            expires_at: Some(now() + SESSION_SECS),
            deadline: Some(Instant::now() + Duration::from_secs(SESSION_SECS)),
        };
        let live = "a".repeat(64);
        access
            .sessions
            .lock()
            .unwrap()
            .insert(digest(&live), valid.clone());
        for (token, expired) in [
            (
                "b".repeat(64),
                User {
                    expires_at: Some(now()),
                    ..valid.clone()
                },
            ),
            (
                "c".repeat(64),
                User {
                    deadline: Some(Instant::now()),
                    ..valid.clone()
                },
            ),
        ] {
            let key = digest(&token);
            access.sessions.lock().unwrap().insert(key, expired);
            assert!(access.identify(&token).is_none());
            assert!(!access.sessions.lock().unwrap().contains_key(&key));
            assert!(access.identify(&live).is_some());
        }
    }
}
