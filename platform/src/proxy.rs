use crate::{auth::Session, catalog::valid_code, Error, Hub, Result};
use axum::{
    body::{to_bytes, Body, HttpBody},
    extract::Request,
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    response::Response,
};
use hyper_util::rt::TokioIo;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde_json::Value;
use std::time::Duration;
use tokio::{
    io::{copy_bidirectional, AsyncWriteExt},
    sync::{Semaphore, SemaphorePermit},
};

const MAX_UPLOAD: usize = 64 * 1024 * 1024;

// Reserve capacity before buffering a checkpoint. Ordinary room commands
// remain available when both large upload slots are occupied.
fn reserve_upload<'a>(slots: &'a Semaphore, body: &Body) -> Result<Option<SemaphorePermit<'a>>> {
    let size = body.size_hint();
    if size.lower() > MAX_UPLOAD as u64 {
        return Err(Error::new(413, "提交的内容过大"));
    }
    if size.upper().is_some_and(|n| n <= 1024 * 1024) {
        return Ok(None);
    }
    slots
        .try_acquire()
        .map(Some)
        .map_err(|_| Error::new(429, "上传服务繁忙，请稍后再试"))
}

fn unavailable() -> Error {
    Error::new(503, "暂时无法连接游戏，请稍后再试")
}
fn value(s: &str) -> Result<HeaderValue> {
    HeaderValue::from_str(s).map_err(|_| Error::new(400, "请检查填写的内容"))
}
impl Hub {
    pub fn headers(&self, game: &str, uid: &str, name: &str, room: &str) -> Result<HeaderMap> {
        let host = &self.catalog.hosts[game];
        let mut h = HeaderMap::new();
        h.insert(header::HOST, value(host)?);
        h.insert(header::ORIGIN, value(&format!("https://{host}"))?);
        h.insert("x-platform-user", value(uid)?);
        let mut key = value(&self.secret)?;
        key.set_sensitive(true);
        h.insert("x-platform-key", key);
        h.insert(
            "x-platform-role",
            value(if uid == "owner" { "member" } else { "player" })?,
        );
        h.insert(
            "x-platform-name",
            value(&utf8_percent_encode(name, NON_ALPHANUMERIC).to_string())?,
        );
        h.insert(
            header::ACCEPT_ENCODING,
            HeaderValue::from_static("identity"),
        );
        if !room.is_empty() {
            h.insert("x-platform-room", value(room)?);
        }
        Ok(h)
    }
    pub async fn resume(&self, game: &str, uid: &str) -> Result<Value> {
        let url = format!("{}/api/platform/resume", self.catalog.backends[game]);
        let r = self
            .client
            .get(url)
            .headers(self.headers(game, uid, "", "")?)
            .timeout(Duration::from_secs(6))
            .send()
            .await?;
        if r.status() != StatusCode::OK {
            return Err(unavailable());
        }
        Ok(r.json().await?)
    }

    // Pass the negotiated byte stream intact. The games need browser pong
    // frames (and their own close codes) to decide who still occupies a seat.
    async fn websocket(
        &self,
        mut req: Request,
        game: &str,
        row: &Session,
        mut headers: HeaderMap,
    ) -> Result<Response> {
        self.rate("websocket", &row.uid, 60)?;
        let bad = || Error::new(400, "无法连接游戏，请刷新页面后重试");
        if req.method() != Method::GET
            || !req
                .headers()
                .get(header::UPGRADE)
                .is_some_and(|h| h.as_bytes().eq_ignore_ascii_case(b"websocket"))
            || !req
                .headers()
                .get(header::CONNECTION)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|s| {
                    s.split(',')
                        .any(|part| part.trim().eq_ignore_ascii_case("upgrade"))
                })
            || req
                .headers()
                .get(header::SEC_WEBSOCKET_VERSION)
                .is_none_or(|v| v != "13")
        {
            return Err(bad());
        }
        headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
        headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        headers.insert(
            header::SEC_WEBSOCKET_VERSION,
            HeaderValue::from_static("13"),
        );
        headers.insert(
            header::SEC_WEBSOCKET_KEY,
            req.headers()
                .get(header::SEC_WEBSOCKET_KEY)
                .ok_or_else(bad)?
                .clone(),
        );
        let mut revoked = self.socket_watch(row)?;
        self.require_active(row)?;
        let url = format!("{}{}", self.catalog.backends[game], req.uri().path());
        let up = self
            .client
            .get(url)
            .headers(headers)
            .timeout(Duration::from_secs(6))
            .send()
            .await?;
        if up.status() != StatusCode::SWITCHING_PROTOCOLS {
            return Err(unavailable());
        }
        let accept = up
            .headers()
            .get(header::SEC_WEBSOCKET_ACCEPT)
            .ok_or_else(unavailable)?
            .clone();
        let mut game_socket = up.upgrade().await?;
        self.require_active(row)?;
        let browser = hyper::upgrade::on(&mut req);
        tokio::spawn(async move {
            let Ok(Ok(stream)) = tokio::time::timeout(Duration::from_secs(5), browser).await else {
                return;
            };
            let mut client = TokioIo::new(stream);
            tokio::select! {
                biased;
                _=revoked.changed()=>{
                    // A final unmasked server close with application code 4001.
                    let close=[0x88,0x02,0x0f,0xa1];
                    let _=tokio::time::timeout(Duration::from_secs(1),client.write_all(&close)).await;
                },
                _=copy_bidirectional(&mut client,&mut game_socket)=>{}
            }
        });
        Response::builder()
            .status(101)
            .header(header::UPGRADE, "websocket")
            .header(header::CONNECTION, "Upgrade")
            .header(header::SEC_WEBSOCKET_ACCEPT, accept)
            .body(Body::empty())
            .map_err(|_| Error::internal())
    }

    pub async fn forward(
        &self,
        req: Request,
        game: &str,
        row: &Session,
        socket: bool,
    ) -> Result<Response> {
        if !matches!(
            *req.method(),
            Method::GET | Method::POST | Method::DELETE | Method::HEAD | Method::PATCH
        ) {
            return Err(Error::new(405, "不支持此操作"));
        }
        if !row.game.is_empty() && row.game != game {
            return Err(Error::forbidden());
        }
        let path = req.uri().path();
        if path.starts_with("/api/platform/") && path != "/api/platform/resume" {
            return Err(Error::new(403, "你无权执行此操作"));
        }
        if path == "/api/auth/session" && !matches!(*req.method(), Method::GET | Method::HEAD) {
            return Err(Error::new(403, "请前往 GameDock 的账号设置"));
        }
        let mut headers = self.headers(game, &row.uid, &row.name, &row.room)?;
        for name in ["x-token", "x-room", "content-type", "accept"] {
            if let Some(val) = req.headers().get(name) {
                headers.insert(name, val.clone());
            }
        }
        if socket {
            return self.websocket(req, game, row, headers).await;
        }
        if !row.game.is_empty() && matches!(path, "/api/create" | "/api/jobs" | "/api/solve") {
            return Err(Error::new(403, "游客只能加入受邀房间"));
        }
        if matches!(path, "/api/create" | "/api/join") && req.method() == Method::POST {
            self.rate("seat", &row.uid, 30)?;
        }
        let (parts, body) = req.into_parts();
        let path = parts.uri.path();
        let _upload = reserve_upload(&self.uploads, &body)?;
        let raw = tokio::time::timeout(Duration::from_secs(90), to_bytes(body, MAX_UPLOAD))
            .await
            .map_err(|_| Error::new(408, "上传超时"))?
            .map_err(|_| Error::new(413, "提交的内容过大"))?;
        self.require_active(row)?;
        let _guard = self
            .admission(row, game, &parts.method, path, &headers, &raw)
            .await?;
        self.require_active(row)?;
        let url = format!("{}{}", self.catalog.backends[game], parts.uri);
        let kicked = !raw.is_empty() && matches!(path, "/api/command" | "/api/kick");
        let upstream = self
            .client
            .request(parts.method, url)
            .headers(headers.clone())
            .body(raw)
            .send()
            .await?;
        let status = upstream.status();
        let mut out = Response::builder().status(status);
        for k in [
            "content-type",
            "content-security-policy",
            "content-disposition",
            "retry-after",
            "content-language",
            "vary",
            "allow",
            "cross-origin-resource-policy",
        ] {
            if let Some(v) = upstream.headers().get(k) {
                out = out.header(k, v);
            }
        }
        let html = upstream
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|h| h.to_str().ok())
            .is_some_and(|v| v.starts_with("text/html"));
        if status != StatusCode::OK || !(html || kicked) {
            // Forward large solver responses under downstream backpressure.
            self.require_active(row)?;
            if let Some(length) = upstream.headers().get(header::CONTENT_LENGTH) {
                out = out.header(header::CONTENT_LENGTH, length);
            }
            let stream = futures_util::stream::try_unfold(upstream, |mut response| async move {
                let chunk = response.chunk().await?;
                Ok::<_, reqwest::Error>(chunk.map(|data| (data, response)))
            });
            return out
                .body(Body::from_stream(stream))
                .map_err(|_| Error::internal());
        }
        let mut body = upstream.bytes().await?;
        if status == StatusCode::OK && html {
            let page = std::str::from_utf8(&body).map_err(|_| Error::internal())?;
            body = page
                .replacen(
                    "<head>",
                    r#"<head><script src="/_hub/header.js"></script><script src="/_hub/client.js"></script>"#,
                    1,
                )
                .replacen("</head>", r#"<link rel="stylesheet" href="/_hub/header.css"></head>"#, 1)
                .into();
        }
        if status == StatusCode::OK && kicked {
            let mut data: Value = serde_json::from_slice(&body)?;
            if let Some(removed) = data.as_object_mut().and_then(|d| d.remove("removed_user")) {
                let room = if path == "/api/kick" {
                    data["code"].as_str()
                } else {
                    headers.get("x-room").and_then(|h| h.to_str().ok())
                }
                .unwrap_or("")
                .to_ascii_uppercase();
                if !valid_code(&room) {
                    return Err(Error::new(400, "房间号不正确"));
                }
                self.store
                    .kick(game, &room, removed.as_str().unwrap_or(""))?;
                self.invalidate()?;
                body = serde_json::to_vec(&data)?.into();
            }
        }
        self.require_active(row)?;
        out.body(Body::from(body)).map_err(|_| Error::internal())
    }
}

#[test]
fn large_uploads_do_not_block_seat_commands() {
    let slots = Semaphore::new(2);
    let body = Body::from(vec![0u8; 1024 * 1024 + 1]);
    let first = reserve_upload(&slots, &body).unwrap();
    let _second = reserve_upload(&slots, &body).unwrap();
    assert_eq!(reserve_upload(&slots, &body).unwrap_err().status, 429);
    assert!(reserve_upload(&slots, &Body::from("{}")).unwrap().is_none());
    drop(first);
    assert!(reserve_upload(&slots, &body).unwrap().is_some());
}
