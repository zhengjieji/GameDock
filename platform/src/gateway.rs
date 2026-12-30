use crate::{
    auth::{Session, Store},
    catalog::Catalog,
    operations::Operations,
    Error, Result,
};
use axum::{
    body::Body,
    extract::{Request, State},
    http::{header, HeaderMap, HeaderValue, Method},
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::watch;

pub const SESSION: &str = "__Secure-games";
pub const DEVICE: &str = "__Secure-guest";
const CSP:&str="default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'";

type Attempts = HashMap<(&'static str, String), VecDeque<Instant>>;
#[derive(Clone)]
pub struct Hub {
    pub store: Store,
    pub client: reqwest::Client,
    pub catalog: Arc<Catalog>,
    pub ops: Arc<Operations>,
    pub domain: Arc<str>,
    pub secret: Arc<str>,
    pub uploads: Arc<tokio::sync::Semaphore>,
    attempts: Arc<Mutex<Attempts>>,
    sockets: Arc<Mutex<HashMap<String, watch::Sender<()>>>>,
}

pub fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(';'))
        .filter_map(|s| s.trim().split_once('='))
        .find_map(|(key, value)| (key == name).then_some(value))
        .unwrap_or_default()
}
pub fn response(status: u16, kind: &'static str, body: impl Into<Body>) -> Response {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, kind)
        .body(body.into())
        .expect("static response")
}
fn asset(name: &str) -> Option<&'static str> {
    Some(match name {
        "header.js" => include_str!("../web/header.js"),
        "header.css" => include_str!("../web/header.css"),
        "auth.js" => include_str!("../web/auth.js"),
        "auth.css" => include_str!("../web/auth.css"),
        "admin.js" => include_str!("../web/admin.js"),
        "dock.css" => include_str!("../web/dock.css"),
        "history.js" => include_str!("../web/history.js"),
        "catalog.js" => include_str!("../web/catalog.js"),
        "ui.js" => include_str!("../web/ui.js"),
        _ => return None,
    })
}
fn safe_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.contains("//")
        && !path.contains(['%', '\\'])
        && !path.split('/').any(|s| matches!(s, "." | ".."))
}
pub async fn handle(State(hub): State<Hub>, req: Request) -> Response {
    let mut output = hub
        .dispatch(req)
        .await
        .unwrap_or_else(|e| e.into_response());
    for (name, value) in [
        ("cache-control", "private, no-store"),
        ("referrer-policy", "same-origin"),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("cross-origin-resource-policy", "same-origin"),
    ] {
        output
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    output
}

pub(crate) fn client_version(game: &str) -> &'static str {
    match game {
        "gd" => env!("DOCK_GD_CLIENT"),
        "poker" => env!("DOCK_POKER_CLIENT"),
        "ddz" | "sss" => env!("DOCK_CARDS_CLIENT"),
        _ => "",
    }
}

impl Hub {
    pub fn new(store: Store, catalog: Catalog, domain: String, secret: String) -> Result<Self> {
        if !regex::Regex::new(r"^[a-z0-9.-]+(:[0-9]{1,5})?$")
            .unwrap()
            .is_match(&domain)
        {
            return Err(Error::new(400, "Invalid hub domain"));
        }
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(180))
            .http1_only()
            .build()?;
        let ops = Arc::new(Operations::new(&store)?);
        Ok(Self {
            store,
            ops,
            catalog: Arc::new(catalog),
            client,
            domain: domain.into(),
            secret: secret.into(),
            uploads: Arc::new(tokio::sync::Semaphore::new(2)),
            sockets: Default::default(),
            attempts: Default::default(),
        })
    }
    pub fn start_tasks(&self) {
        let ops = self.clone();
        tokio::spawn(async move {
            ops.ops_maintain().await;
        });
        let worker = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                if worker.invalidate().is_err() || worker.store.cleanup().is_err() {
                    eprintln!("Session maintenance failed");
                }
                if let Ok(mut rates) = worker.attempts.lock() {
                    rates.retain(|_, q| {
                        q.back()
                            .is_some_and(|t| t.elapsed() < Duration::from_secs(60))
                    });
                }
            }
        });
    }
    pub fn rate(&self, scope: &'static str, id: &str, burst: usize) -> Result<()> {
        let now = Instant::now();
        let mut rates = self.attempts.lock().map_err(|_| Error::internal())?;
        let key = (scope, id.to_string());
        let limited = || Error::new(429, "操作过于频繁，请在一分钟后重试").code("rate_limit");
        if rates.len() >= 32768 && !rates.contains_key(&key) {
            return Err(limited());
        }
        let q = rates.entry(key).or_default();
        while q
            .front()
            .is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(60))
        {
            q.pop_front();
        }
        if q.len() >= burst {
            return Err(limited());
        }
        q.push_back(now);
        Ok(())
    }
    pub fn still_active(&self, row: &Session) -> Result<bool> {
        self.store.active(&row.token)
    }
    pub fn require_active(&self, row: &Session) -> Result<()> {
        if !self.still_active(row)? {
            return Err(Error::expired());
        }
        Ok(())
    }
    pub fn invalidate(&self) -> Result<()> {
        // Dropping the sender wakes every tunnel owned by this login.
        let tokens: Vec<_> = self
            .sockets
            .lock()
            .map_err(|_| Error::internal())?
            .keys()
            .cloned()
            .collect();
        for key in tokens {
            let valid = self.store.active(&key)?;
            let mut pool = self.sockets.lock().map_err(|_| Error::internal())?;
            if !valid || pool.get(&key).is_some_and(|s| s.receiver_count() == 0) {
                pool.remove(&key);
            }
        }
        Ok(())
    }
    pub fn socket_watch(&self, row: &Session) -> Result<watch::Receiver<()>> {
        let mut pool = self.sockets.lock().map_err(|_| Error::internal())?;
        let tx = pool
            .entry(row.token.clone())
            .or_insert_with(|| watch::channel(()).0);
        if tx.receiver_count() >= 12 {
            return Err(Error::new(429, "打开的牌桌太多，请先关闭其他牌桌"));
        }
        Ok(tx.subscribe())
    }
    async fn dispatch(&self, req: Request) -> Result<Response> {
        let headers = req.headers();
        let host = headers
            .get(header::HOST)
            .and_then(|s| s.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let game = if host == self.domain.as_ref() {
            ""
        } else {
            self.catalog
                .hosts
                .iter()
                .find_map(|(g, h)| (h == &host).then_some(g.as_str()))
                .ok_or_else(|| Error::new(404, "页面不存在"))?
        };
        let path = req.uri().path().to_string();
        if req.uri().authority().is_some() || !safe_path(&path) {
            return Err(Error::new(400, "链接有误"));
        }
        let socket = self
            .catalog
            .specs
            .get(game)
            .is_some_and(|s| s.socket == path);
        if !matches!(*req.method(), Method::GET | Method::HEAD)
            || headers.contains_key(header::UPGRADE)
            || socket
            || headers.contains_key(header::ORIGIN)
            || matches!(path.as_str(), "/ws" | "/api/ws")
        {
            let origin = format!("https://{host}");
            let mut origins = headers.get_all(header::ORIGIN).iter();
            if origins.next().and_then(|v| v.to_str().ok()) != Some(origin.as_str())
                || origins.next().is_some()
            {
                return Err(Error::new(403, "请在游戏页面操作"));
            }
        }
        let raw = cookie(headers, SESSION).to_owned();
        let row = self.store.session(&raw)?;
        if let Some(s) = row.as_ref() {
            self.seen(s)?;
        }
        let revision = row.as_ref().map_or("anonymous", |r| &r.token[..16]);
        if headers.get("x-page-session").is_some_and(|h| h != revision) {
            return Err(Error::new(401, "登录账号已更换，请重新登录").code("replaced"));
        }
        if let Some(route) = path.strip_prefix("/_hub/") {
            if let Some(data) = asset(route) {
                let mime = if route.ends_with(".css") {
                    "text/css; charset=utf-8"
                } else {
                    "text/javascript; charset=utf-8"
                };
                return Ok(response(200, mime, data));
            }
            if route == "client.js" {
                let profile = row.map(|r| {
                    let mut user = r.info();
                    user["game"] = json!(game);
                    user["release"] = json!(client_version(game));
                    user["revision"] = json!(&r.token[..16]);
                    user["homeUrl"] = json!(self.catalog.home);
                    user["storagePrefixes"] = json!(self
                        .catalog
                        .specs
                        .get(game)
                        .map(|s| s.storage_prefixes.as_slice())
                        .unwrap_or_default());
                    user
                });
                return Ok(response(
                    200,
                    "text/javascript; charset=utf-8",
                    include_str!("../web/client.js").replacen(
                        "/*SESSION*/null",
                        &serde_json::to_string(&profile)?,
                        1,
                    ),
                ));
            }
            return self.api(req, game, row.as_ref(), &raw, route).await;
        }
        let api = path.starts_with("/api/") || socket;
        if api && row.is_none() {
            return Err(Error::expired().code(&self.store.reason(&raw)?));
        }
        if !api || game.is_empty() {
            if !matches!(*req.method(), Method::GET | Method::HEAD) {
                return Err(Error::new(404, "页面不存在"));
            }
            let shared = matches!(
                path.as_str(),
                "/account" | "/invite" | "/rooms" | "/history" | "/admin"
            );
            if game.is_empty()
                || shared
                || row
                    .as_ref()
                    .is_none_or(|r| !r.game.is_empty() && r.game != game)
            {
                if !shared && path != "/" && (game.is_empty() || path.contains('.')) {
                    return Err(Error::new(404, "页面不存在"));
                }
                let mut page = response(
                    200,
                    "text/html; charset=utf-8",
                    include_str!("../web/index.html"),
                );
                page.headers_mut().insert(
                    header::CONTENT_SECURITY_POLICY,
                    HeaderValue::from_static(CSP),
                );
                return Ok(page);
            }
        }
        self.forward(req, game, row.as_ref().ok_or_else(Error::expired)?, socket)
            .await
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn canonical_api_paths() {
        for p in ["//api", "/a/../api", "/api/%2f", "/api\\internal", "/./x"] {
            assert!(!safe_path(p));
        }
        assert!(safe_path("/api/platform/resume"));
    }
}
