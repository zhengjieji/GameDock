use crate::{
    auth::{self, now, text, Session},
    gateway::{cookie, DEVICE, SESSION},
    Error, Hub, Result,
};
use axum::{
    body::to_bytes,
    extract::Request,
    http::{header, HeaderValue, Method},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};

fn same_room(state: &Value, room: &str) -> bool {
    state["active"] == true
        && state
            .get("code")
            .or_else(|| state.get("room"))
            .and_then(Value::as_str)
            == Some(room)
}
fn check_room(state: &Value, room: &str) -> Result<()> {
    if same_room(state, room) && state["solo"] != true && state["can_join"] == true {
        return Ok(());
    }
    Err(Error::new(410, "暂时无法加入，房间可能已满、已开局或已关闭").code("room_unavailable"))
}
fn json_response(data: Value) -> Result<Response> {
    Ok(Json(data).into_response())
}

impl Hub {
    fn set_cookie(&self, r: &mut Response, key: &str, token: &str, age: i64) -> Result<()> {
        let domain = self.domain.split(':').next().unwrap_or_default();
        let v = format!(
            "{key}={token}; Domain={domain}; Max-Age={age}; Path=/; HttpOnly; Secure; SameSite=Lax"
        );
        r.headers_mut().append(
            header::SET_COOKIE,
            HeaderValue::from_str(&v).map_err(|_| Error::internal())?,
        );
        Ok(())
    }
    fn auth_reply(&self, token: String) -> Result<Response> {
        self.invalidate()?;
        let row = self.store.session(&token)?.ok_or_else(Error::expired)?;
        let mut r = json_response(json!({"user":row.info(),"revision":&row.token[..16]}))?;
        self.set_cookie(&mut r, SESSION, &token, row.expires - now())?;
        Ok(r)
    }
    pub async fn api(
        &self,
        req: Request,
        game: &str,
        session: Option<&Session>,
        raw: &str,
        route: &str,
    ) -> Result<Response> {
        let get = req.method() == Method::GET;
        if get && route == "me" {
            let reason = if session.is_none() {
                self.store.reason(raw)?
            } else {
                String::new()
            };
            return json_response(json!({
                "user":session.map(Session::info),"game":game,"home":self.catalog.home,"games":self.catalog.public,
                "revision":session.map_or("",|s|&s.token[..16]),"reason":reason,
                "release":crate::gateway::client_version(game)
            }));
        }
        if matches!(route, "catalog" | "lobby" | "admin" | "history" | "find")
            || route.starts_with("replay/")
        {
            let user = session.ok_or_else(Error::expired)?;
            if route == "admin" && user.uid != "owner" {
                return Err(Error::forbidden());
            }
            if get && route != "find" {
                let data = match route {
                    "admin" => {
                        let rooms_only = req.uri().query() == Some("view=rooms");
                        self.admin(rooms_only).await?
                    }
                    "catalog" => self.games().await?,
                    "lobby" => self.lobby(user).await?,
                    "history" => {
                        self.rate("history", &user.uid, 45)?;
                        self.sync_results().await;
                        let query =
                            serde_urlencoded::from_str(req.uri().query().unwrap_or_default())
                                .map_err(|_| Error::new(400, "请检查查询条件"))?;
                        self.personal(user, &query)?
                    }
                    _ => {
                        self.rate("review", &user.uid, 60)?;
                        self.replay(user, game, &route[7..])?
                    }
                };
                self.require_active(user)?;
                return json_response(data);
            }
        }
        if matches!(route, "codes" | "revoke") {
            if session.is_none_or(|s| s.uid != "owner") {
                return Err(Error::forbidden());
            }
            if get && route == "codes" {
                return json_response(self.store.codes()?);
            }
        }
        if req.method() != Method::POST {
            return Err(Error::new(405, "不支持此操作"));
        }
        if !req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| {
                s.split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            })
        {
            return Err(Error::new(415, "提交的内容格式不正确"));
        }
        let ip = req
            .headers()
            .get("cf-connecting-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.parse::<std::net::IpAddr>().ok())
            .map(|s| s.to_string())
            .unwrap_or_else(|| "loopback".to_string());
        let device = cookie(req.headers(), DEVICE).to_owned();
        let page_bound = req.headers().contains_key("x-page-session");
        let ip = ip.as_str();
        self.rate("form", ip, 150)?;
        let bytes = to_bytes(req.into_body(), 8192)
            .await
            .map_err(|_| Error::new(413, "提交的内容过大"))?;
        let body: Value = serde_json::from_slice(&bytes)?;
        if !body.is_object() {
            return Err(Error::new(400, "请检查填写的内容"));
        }
        if let Some(s) = session {
            self.require_active(s)?
        }
        match route {
            "login" => {
                self.rate("login", ip, 24)?;
                self.rate(
                    "login-name",
                    &format!(
                        "{ip}/{}",
                        text(&body, "username")?
                            .trim()
                            .chars()
                            .take(32)
                            .collect::<String>()
                            .to_lowercase()
                    ),
                    10,
                )?;
                return self.auth_reply(self.store.login(&body, raw).await?);
            }
            "register" => {
                self.rate("register", ip, 16)?;
                return self.auth_reply(self.store.register(&body, raw).await?);
            }
            "logout" => {
                if let Some(s) = session {
                    self.store.remove(&s.token, "logout")?;
                    self.invalidate()?;
                }
                let mut output = json_response(json!({}))?;
                self.set_cookie(&mut output, SESSION, "", 0)?;
                return Ok(output);
            }
            "inspect" | "guest" => {
                if game.is_empty() {
                    return Err(Error::new(400, "请使用该游戏的邀请链接"));
                }
                self.rate("invite-read", ip, 45)?;
                let ticket = text(&body, "ticket")?;
                let invite = self.store.lookup(ticket, game)?;
                let room = &invite.room;
                let device = if auth::valid_ticket(&device) {
                    device
                } else {
                    auth::new_ticket()
                };
                let uid = format!("g{}", &auth::digest(&device)[..20]);
                let switching = session.is_some_and(|s| s.game != game || &s.room != room);
                if route == "guest" && switching && (!page_bound || body["switch_session"] != true)
                {
                    return Err(Error::new(403, "请先确认是否切换身份"));
                }
                // A room-scoped cookie may have been issued before the player chose a seat.
                let seated = match session.filter(|s| s.game.is_empty() || !switching) {
                    Some(s) => same_room(&self.resume(game, &s.uid).await?, room),
                    None => false,
                };
                if !seated {
                    check_room(&self.resume(game, &invite.uid).await?, room)?;
                }
                self.store.lookup(ticket, game)?;
                if let Some(s) = session {
                    self.require_active(s)?
                }
                if route == "inspect" {
                    let label = self.store.guest_name(game, room, &uid)?;
                    return json_response(
                        json!({"game":game,"room":room,"buyin":invite.buyin,"name":label,"expires":invite.expires,"seated":seated}),
                    );
                }
                if switching && seated {
                    return Err(Error::new(403, "你已在此房间入座，请先离开房间"));
                }
                self.rate("guest", ip, 16)?;
                let token = self.store.guest(ticket, game, &body, &uid, raw)?;
                let mut response = self.auth_reply(token)?;
                self.set_cookie(&mut response, DEVICE, &device, 30 * 86400)?;
                return Ok(response);
            }
            _ => {}
        }
        let Some(s) = session else {
            return Err(Error::expired().code(&self.store.reason(raw)?));
        };
        if !s.game.is_empty() {
            return Err(Error::new(403, "请先用注册账号登录"));
        }
        let uid = s.uid.as_str();
        let result = match route {
            "admin" => self.update(s, &body).await?,
            "find" => {
                self.rate("find", uid, 15)?;
                self.find(uid, &body).await?
            }
            "password" => {
                self.rate("password", uid, 6)?;
                return self.auth_reply(self.store.change_password(s, &body).await?);
            }
            "profile" => {
                let name = auth::nickname(&body)?;
                let changed=self.store.db()?.execute("UPDATE accounts SET name=? WHERE uid=? AND EXISTS(SELECT 1 FROM sessions WHERE token=? AND uid=? AND expires>?)",rusqlite::params![name,uid,s.token,uid,now()])?;
                if changed != 1 {
                    return Err(Error::expired());
                }
                json!({"user":self.store.session(raw)?.ok_or_else(Error::expired)?.info()})
            }
            "codes" => {
                self.rate("codes", uid, 30)?;
                self.store.issue_code()?
            }
            "revoke" => {
                self.store.revoke(text(&body, "id")?)?;
                json!({})
            }
            "invite" => {
                if game.is_empty() {
                    return Err(Error::new(400, "请在牌桌上邀请好友"));
                }
                self.rate("issue", uid, 30)?;
                let room = text(&body, "room")?;
                if !crate::catalog::valid_code(room) {
                    return Err(Error::new(400, "请核对房间号"));
                }
                let state = self.resume(game, uid).await?;
                self.require_active(s)?;
                check_room(&state, room)?;
                let (ticket, expires) =
                    self.store
                        .invite(uid, game, room, state["buy_in"].as_i64())?;
                json!({"url":format!("https://{}/invite#invite={ticket}",self.catalog.hosts[game]),"expires":expires})
            }
            _ => return Err(Error::new(404, "页面不存在")),
        };
        json_response(result)
    }
}
