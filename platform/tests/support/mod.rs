//! Loopback protocol fixture for the compiled gateway. Secure cookies are
//! transported explicitly because TLS terminates outside the gateway.
use axum::{
    body::to_bytes,
    extract::{
        ws::{CloseFrame, Message, WebSocketUpgrade},
        Request, State,
    },
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use reqwest::{
    header::{HeaderMap, CONTENT_TYPE, COOKIE, HOST, ORIGIN, SET_COOKIE},
    Client, StatusCode,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    net::{TcpListener, TcpStream},
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message as Wire},
    MaybeTlsStream, WebSocketStream,
};

pub const DOMAIN: &str = "games.test";
pub const ROOM: &str = "TEST42";
pub const OLD_KEY: &str = "fake-poker-key-only";
pub const OLD_PASSWORD: &str = "fake-guandan-password";
pub const NEW_PASSWORD: &str = "test-new-password";
pub const SESSION: &str = "__Secure-games";
pub const DEVICE: &str = "__Secure-guest";
const KEY: &str = "0000000000000000000000000000000000000000000000000000000000000000";

#[derive(Default)]
pub struct Backend {
    pub room: Value,
    pub removed: Value,
    pub joined: HeaderMap,
    tables: Vec<Value>,
}
type Game = Arc<Mutex<Backend>>;

async fn websocket(headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    if headers["x-platform-key"] != KEY || headers.contains_key(COOKIE) {
        return StatusCode::FORBIDDEN.into_response();
    }
    upgrade.on_upgrade(|mut socket| async move {
        while let Some(Ok(Message::Text(data))) = socket.recv().await {
            let frame = if data == "expire-lobby" {
                Message::Close(Some(CloseFrame {
                    code: 4410,
                    reason: "idle".into(),
                }))
            } else {
                Message::Text(data)
            };
            if socket.send(frame).await.is_err() {
                break;
            }
        }
    })
}

async fn backend(State(game): State<Game>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let headers = parts.headers;
    if headers["x-platform-key"] != KEY || headers.contains_key(COOKIE) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let path = parts.uri.path();
    let data = to_bytes(body, 65536).await.unwrap();
    if path == "/api/create" {
        sleep(Duration::from_millis(50)).await;
    }
    let mut state = game.lock().unwrap();
    let result = match path {
        "/api/platform/rooms" => json!({"rooms":state.tables}),
        "/api/platform/results" => json!({"results":[]}),
        "/api/platform/resume" => state.room.clone(),
        "/api/platform/close" => {
            state.tables.clear();
            json!({"closed":true})
        }
        "/api/create" => {
            let uid = headers["x-platform-user"].to_str().unwrap();
            let host = headers[HOST].to_str().unwrap();
            state.tables.push(
                json!({"id":format!("room-{host}"),"code":ROOM,"phase":"waiting",
                "capacity":4,"can_join":true,"solo":false,"players":[
                    {"uid":uid,"bot":false,"host":true,"seat":0,"online":true,"name":"Test"}
                ]}),
            );
            json!({"code":ROOM})
        }
        "/api/command" | "/api/kick" => json!({"code":ROOM,"removed_user":state.removed}),
        "/api/join" => {
            let data: Value = serde_json::from_slice(&data).unwrap();
            if let Some(scope) = headers.get("x-platform-room") {
                if scope.to_str().unwrap() != data["code"].as_str().unwrap() {
                    return (StatusCode::FORBIDDEN, Json(json!({"error":"wrong room"})))
                        .into_response();
                }
            }
            state.joined = headers;
            json!({"ok":true})
        }
        _ => return (StatusCode::NOT_FOUND, Json(json!({"error":"not found"}))).into_response(),
    };
    Json(result).into_response()
}

async fn start_backend(room: Value) -> (Game, String) {
    let game = Arc::new(Mutex::new(Backend {
        room,
        ..Backend::default()
    }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port().to_string();
    let app = Router::new()
        .route("/ws", get(websocket))
        .route("/api/ws", get(websocket))
        .fallback(backend)
        .with_state(game.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (game, port)
}

pub struct Fixture {
    pub gd: Game,
    pub poker: Game,
    pub owner: Browser,
    child: Child,
    _private: TempDir,
}
impl Fixture {
    pub async fn start() -> Self {
        let private = tempfile::tempdir().unwrap();
        let dir = private.path();
        fs::write(dir.join("gateway.key"), KEY).unwrap();
        fs::write(
            dir.join("owner.txt"),
            format!("Username: owner\nKey: {OLD_KEY}\nPassword: {OLD_PASSWORD}\n"),
        )
        .unwrap();
        let (gd, g) = start_backend(json!({"active":true,"can_join":true,"code":ROOM})).await;
        let (poker, p) =
            start_backend(json!({"active":true,"can_join":true,"room":ROOM,"buy_in":2400})).await;
        let mut child = Command::new(env!("CARGO_BIN_EXE_gamedock"))
            .env("TOKIO_WORKER_THREADS", "2")
            .args([
                "--domain",
                DOMAIN,
                "--port",
                "0",
                "--gd",
                &g,
                "--poker",
                &p,
                "--private",
            ])
            .arg(dir)
            .arg("--import-players")
            .arg(dir)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut ready = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut ready)
            .unwrap();
        let addr = ready
            .trim()
            .strip_prefix("GameDock listening on ")
            .expect("gateway startup")
            .to_owned();
        let owner = Browser {
            addr,
            client: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(20))
                .build()
                .unwrap(),
            cookies: Default::default(),
            game: "",
        };
        Self {
            gd,
            poker,
            owner,
            child,
            _private: private,
        }
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Clone)]
pub struct Browser {
    addr: String,
    client: Client,
    cookies: Arc<Mutex<HashMap<String, String>>>,
    game: &'static str,
}

impl Browser {
    pub fn new_device(&self) -> Self {
        Self {
            cookies: Default::default(),
            ..self.clone()
        }
    }
    pub fn frozen(&self) -> Self {
        Self {
            cookies: Arc::new(Mutex::new(self.cookies.lock().unwrap().clone())),
            ..self.clone()
        }
    }
    pub fn game(&self, game: &'static str) -> Self {
        Self {
            game,
            ..self.clone()
        }
    }
    pub fn cookie(&self, key: &str) -> Option<String> {
        self.cookies.lock().unwrap().get(key).cloned()
    }
    fn cookie_header(&self) -> String {
        self.cookies
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("; ")
    }
    fn host(&self) -> String {
        if self.game.is_empty() {
            DOMAIN.to_string()
        } else {
            format!("{}.{DOMAIN}", self.game)
        }
    }
    pub async fn call(&self, route: &str, body: Option<Value>, headers: &[(&str, &str)]) -> Reply {
        let path = if route.starts_with('/') {
            route.to_owned()
        } else {
            format!("/_hub/{route}")
        };
        let url = format!("http://{}{}", self.addr, path);
        let host = self.host();
        let builder = if let Some(data) = body {
            self.client.post(url).json(&data)
        } else {
            self.client.get(url)
        };
        let mut request = builder
            .header(HOST, &host)
            .header(COOKIE, self.cookie_header())
            .build()
            .unwrap();
        if request.method() == "POST" {
            request
                .headers_mut()
                .insert(ORIGIN, format!("https://{host}").parse().unwrap());
        }
        for (key, val) in headers {
            let name = reqwest::header::HeaderName::from_bytes(key.as_bytes()).unwrap();
            if val.is_empty() {
                request.headers_mut().remove(name);
            } else {
                request.headers_mut().insert(name, val.parse().unwrap());
            }
        }
        let response = self.client.execute(request).await.unwrap();
        let status = response.status().as_u16();
        assert!(response.headers()["cache-control"]
            .to_str()
            .unwrap()
            .contains("no-store"));
        for set in response.headers().get_all(SET_COOKIE) {
            let header = set.to_str().unwrap();
            let (raw, options) = header.split_once(';').unwrap();
            let (key, value) = raw.split_once('=').unwrap();
            assert!(matches!(key, SESSION | DEVICE));
            for attr in [
                "secure",
                "httponly",
                "domain=games.test",
                "path=/",
                "samesite=lax",
            ] {
                assert!(
                    options
                        .split(';')
                        .any(|part| part.trim().eq_ignore_ascii_case(attr)),
                    "missing {attr}"
                );
            }
            let mut jar = self.cookies.lock().unwrap();
            if value.is_empty() {
                jar.remove(key);
            } else {
                jar.insert(key.to_string(), value.to_string());
            }
        }
        assert!(response.headers()[CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("application/json"));
        Reply {
            status,
            data: response.json().await.unwrap(),
            route: path,
        }
    }
    pub async fn get(&self, route: &str) -> Reply {
        self.call(route, None, &[]).await
    }
    pub async fn post(&self, route: &str, body: Value) -> Reply {
        self.call(route, Some(body), &[]).await
    }
    pub async fn login(&self, password: &str) -> Reply {
        self.post("login", json!({"username":"owner","password":password}))
            .await
    }
    pub async fn code(&self) -> Value {
        self.post("codes", json!({})).await.ok()["code"].clone()
    }
    pub async fn invite(&self, room: &str) -> Value {
        let body = self.post("invite", json!({"room":room})).await.ok();
        let prefix = format!("https://{}/invite#invite=", self.host());
        let ticket = body["url"]
            .as_str()
            .unwrap()
            .strip_prefix(&prefix)
            .expect("invitation URL");
        assert_eq!(ticket.len(), 43);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        assert!(body["expires"].as_u64().unwrap() > now);
        json!({"ticket":ticket})
    }
    pub async fn socket(&self) -> Socket {
        let mut request = format!("ws://{}/ws", self.addr)
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert(HOST, self.host().parse().unwrap());
        request
            .headers_mut()
            .insert(ORIGIN, format!("https://{}", self.host()).parse().unwrap());
        request
            .headers_mut()
            .insert(COOKIE, self.cookie_header().parse().unwrap());
        connect_async(request).await.unwrap().0
    }
}

pub struct Reply {
    pub status: u16,
    pub data: Value,
    route: String,
}

impl Reply {
    pub fn expect(self, status: u16) -> Value {
        assert_eq!(self.status, status, "{}: {}", self.route, self.data);
        self.data
    }
    pub fn ok(self) -> Value {
        self.expect(200)
    }
    pub fn error(self, status: u16, code: &str) -> Value {
        let body = self.expect(status);
        assert_eq!(body["code"], code);
        body
    }
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub async fn exchange(ws: &mut Socket, text: &'static str) {
    ws.send(Wire::Text(text.into())).await.unwrap();
}
pub async fn receive(ws: &mut Socket) -> Wire {
    timeout(Duration::from_secs(5), ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}
pub async fn check_close(ws: &mut Socket, code: u16) {
    match receive(ws).await {
        Wire::Close(Some(frame)) => assert_eq!(u16::from(frame.code), code),
        other => panic!("Expected websocket close {code}, got {other:?}"),
    }
}
