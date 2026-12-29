//! Exercises the compiled gateway over HTTP and WebSocket with isolated SQLite and game servers.
mod support;
use serde_json::{json, Value};
use support::*;

fn account(code: &Value, username: &str) -> Value {
    json!({"code":code,"username":username,"password":NEW_PASSWORD,"name":"青禾"})
}

#[tokio::test]
async fn exactly_one_registration_wins_and_name_conflicts_preserve_codes() {
    let f = Fixture::start().await;
    f.owner.login(OLD_PASSWORD).await.ok();
    let code = f.owner.code().await;
    let a = f.owner.new_device();
    let b = f.owner.new_device();
    let (first, second) = tokio::join!(
        a.post("register", account(&code, "Moon")),
        b.post("register", account(&code, "River"))
    );
    let (winner, loser) = if first.status == 200 {
        (first, second)
    } else {
        (second, first)
    };
    loser.error(400, "invalid_code");
    let result = winner.ok();
    let user = &result["user"];
    for field in ["owner", "guest", "legacy"] {
        assert_eq!(user[field], false);
    }
    assert_eq!(f.owner.get("codes").await.ok()["codes"], json!([]));
    let next = f.owner.code().await;
    let member = f.owner.new_device();
    member
        .post(
            "register",
            account(&next, &user["username"].as_str().unwrap().to_uppercase()),
        )
        .await
        .error(409, "username_taken");
    assert_eq!(f.owner.get("codes").await.ok()["codes"][0]["code"], next);
    let lower = json!(next.as_str().unwrap().to_lowercase());
    member.post("register", account(&lower, "Other")).await.ok();
    member
        .post("register", account(&next, "Another"))
        .await
        .error(400, "invalid_code");
    assert_eq!(member.get("me").await.ok()["user"]["username"], "other");
    member.get("codes").await.expect(403);
    member.post("codes", json!({})).await.expect(403);
    member.post("revoke", json!({"id":"any"})).await.expect(403);
}

#[tokio::test]
async fn revocation_and_registration_validation() {
    let f = Fixture::start().await;
    f.owner.login(OLD_PASSWORD).await.ok();
    let entry = f.owner.post("codes", json!({})).await.ok();
    assert_eq!(f.owner.get("codes").await.ok()["codes"], json!([entry]));
    f.owner.post("revoke", json!({"id":entry["id"]})).await.ok();
    let member = f.owner.new_device();
    member
        .post("register", account(&entry["code"], "revoked"))
        .await
        .error(400, "invalid_code");
    let code = f.owner.code().await;
    for (field, value) in [
        ("username", "1bad"),
        ("password", "tiny"),
        ("name", "AI 1"),
        ("name", "aaaaaaaaaaa"),
        ("name", "  "),
    ] {
        let mut body = account(&code, "User_1");
        body[field] = json!(value);
        member.post("register", body).await.expect(400);
    }
    member.post("register", account(&code, "User_1")).await.ok();
    let profile = member.post("profile", json!({"name":" 秋水 "})).await.ok();
    assert_eq!(profile["user"]["name"], "秋水");
    assert_eq!(member.get("me").await.ok()["user"]["name"], "秋水");
    assert_eq!(f.owner.get("codes").await.ok()["codes"], json!([]));
}

#[tokio::test]
async fn registration_profile_and_password_are_shared_across_origins() {
    let f = Fixture::start().await;
    f.owner.login(OLD_PASSWORD).await.ok();
    let code = f.owner.code().await;
    let plain = code.as_str().unwrap().to_lowercase();
    let formatted = format!(
        " {}-{}\n{}　{} ",
        &plain[..4],
        &plain[4..8],
        &plain[8..12],
        &plain[12..]
    );
    let member = f.owner.new_device();
    let game = member.game("gd");
    let mut registration = account(&json!(formatted), "  Garden_2 ");
    for (field, invalid, reason) in [
        ("username", "Admin", "username_reserved"),
        ("name", "Ｇuest ２", "name_reserved"),
        ("name", "\u{fe0f}", "invalid_name"),
        ("password", "            ", "invalid_password"),
    ] {
        let mut body = registration.clone();
        body[field] = json!(invalid);
        game.post("register", body).await.error(400, reason);
        assert!(game.cookie(SESSION).is_none());
        assert_eq!(f.owner.get("codes").await.ok()["codes"][0]["code"], code);
    }
    registration["name"] = json!(" 木兰 Ａ ");
    let created = game.post("register", registration).await.ok();
    assert_eq!(created["user"]["username"], "garden_2");
    assert_eq!(created["user"]["name"], "木兰 A");
    assert_eq!(f.owner.get("codes").await.ok()["codes"], json!([]));
    let old = game.frozen();
    member
        .post("profile", json!({"name":"guest 3"}))
        .await
        .error(400, "name_reserved");
    assert_eq!(old.get("me").await.ok()["user"], created["user"]);
    let profile = member
        .game("poker")
        .post("profile", json!({"name":" 北山 Ｂ "}))
        .await
        .ok();
    assert_eq!(profile["user"]["name"], "北山 B");
    for tab in [&member, &game, &old] {
        let got = tab.get("me").await.ok();
        assert_eq!(got["user"], profile["user"]);
        assert_eq!(got["revision"], created["revision"]);
    }
    game.post(
        "password",
        json!({"current":NEW_PASSWORD,"password":NEW_PASSWORD}),
    )
    .await
    .error(400, "password_reused");
    let fresh = member
        .post(
            "password",
            json!({"current":NEW_PASSWORD,"password":"next-password-42"}),
        )
        .await
        .ok();
    assert_eq!(fresh["user"], profile["user"]);
    assert_ne!(fresh["revision"], created["revision"]);
    assert!(old.get("me").await.ok()["user"].is_null());
    assert_eq!(game.get("me").await.ok()["revision"], fresh["revision"]);
    game.post("logout", json!({})).await.ok();
    assert!(member.get("me").await.ok()["user"].is_null());
    let login = |p: &str| json!({"username":"GARDEN_2","password":p});
    member.post("login", login(NEW_PASSWORD)).await.expect(401);
    assert_eq!(
        member.post("login", login("next-password-42")).await.ok()["user"],
        fresh["user"]
    );
}

#[tokio::test]
async fn rotation_retires_both_legacy_credentials() {
    let f = Fixture::start().await;
    let owner = &f.owner;
    assert_eq!(owner.login(OLD_KEY).await.ok()["user"]["legacy"], true);
    let previous = owner.frozen();
    owner
        .post(
            "password",
            json!({"current":"wrong","password":NEW_PASSWORD}),
        )
        .await
        .error(403, "current_password_incorrect");
    for (current, replacement) in [(OLD_PASSWORD, OLD_KEY), (OLD_KEY, OLD_PASSWORD)] {
        owner
            .post(
                "password",
                json!({"current":current,"password":replacement}),
            )
            .await
            .error(400, "password_reused");
        assert_eq!(owner.get("me").await.ok()["user"]["legacy"], true);
    }
    assert_eq!(previous.cookie(SESSION), owner.cookie(SESSION));
    let updated = owner
        .post(
            "password",
            json!({"current":OLD_PASSWORD,"password":NEW_PASSWORD}),
        )
        .await
        .ok();
    assert_eq!(updated["user"]["legacy"], false);
    assert_ne!(previous.cookie(SESSION), owner.cookie(SESSION));
    assert!(previous.get("me").await.ok()["user"].is_null());
    previous
        .post("profile", json!({"name":"不应保存"}))
        .await
        .expect(401);
    let retired = owner.frozen();
    owner.post("logout", json!({})).await.ok();
    assert!(owner.cookie(SESSION).is_none());
    assert_eq!(retired.get("me").await.ok()["reason"], "logout");
    for old in [OLD_KEY, OLD_PASSWORD] {
        owner.login(old).await.expect(401);
    }
    assert_eq!(
        owner.login(NEW_PASSWORD).await.ok()["user"]["legacy"],
        false
    );
}

#[tokio::test]
async fn websocket_close_codes_and_stale_page_protection() {
    let f = Fixture::start().await;
    let owner = f.owner.game("gd");
    let result = owner.login(OLD_PASSWORD).await.ok();
    let revision = result["revision"].as_str().unwrap();
    for (jar, old) in [(owner.new_device(), revision), (owner.clone(), "anonymous")] {
        jar.call("logout", Some(json!({})), &[("x-page-session", old)])
            .await
            .error(401, "replaced");
    }
    let state = owner.get("me").await.ok();
    assert_eq!(state["user"]["owner"], true);
    let mut idle = owner.socket().await;
    exchange(&mut idle, "expire-lobby").await;
    check_close(&mut idle, 4410).await;
    let other = owner.new_device();
    other.login(OLD_PASSWORD).await.error(409, "session_active");
    assert!(other.cookie(SESSION).is_none());
    assert_eq!(owner.get("me").await.ok(), state);
    let mut ws = owner.socket().await;
    exchange(&mut ws, "alive").await;
    assert_eq!(receive(&mut ws).await.to_text().unwrap(), "alive");
    other
        .post(
            "login",
            json!({"username":"owner","password":OLD_PASSWORD,"replace":true}),
        )
        .await
        .ok();
    check_close(&mut ws, 4001).await;
    assert_eq!(owner.get("me").await.ok()["reason"], "replaced");
    owner
        .post("/api/join", json!({"code":ROOM}))
        .await
        .error(401, "replaced");
    other
        .call(
            "profile",
            Some(json!({"name":"stale"})),
            &[("x-page-session", revision)],
        )
        .await
        .error(401, "replaced");
    assert_eq!(other.get("me").await.ok()["user"]["owner"], true);
}

#[tokio::test]
async fn guest_names_and_room_scope() {
    let f = Fixture::start().await;
    let owner = f.owner.game("gd");
    owner.login(OLD_PASSWORD).await.ok();
    let ticket = owner.invite(ROOM).await;
    let mut guests = Vec::new();
    let mut devices = std::collections::HashSet::new();
    for number in 1..=4 {
        let guest = owner.new_device();
        let info = guest.post("inspect", ticket.clone()).await.ok();
        assert_eq!(info["name"], format!("Guest {number}"));
        assert!(info["buyin"].is_null());
        let joined = guest.post("guest", ticket.clone()).await.ok();
        assert_eq!(joined["user"]["name"], info["name"]);
        assert_eq!(joined["user"]["guest"], true);
        assert_eq!(joined["user"]["room"], ROOM);
        assert!(devices.insert(guest.cookie(DEVICE).unwrap()));
        guests.push(guest);
    }
    let guest = &guests[0];
    let before = guest.frozen();
    let mut rename = ticket.clone();
    rename["name"] = json!("ｇＵＥＳＴ ２");
    let duplicate = owner
        .new_device()
        .post("guest", rename.clone())
        .await
        .error(409, "name_taken");
    assert_eq!(duplicate["name"], "Guest 5");
    rename["name"] = json!("微风");
    let changed = guest.post("guest", rename).await.ok();
    assert_eq!(changed["user"]["name"], "微风");
    assert_eq!(guest.cookie(DEVICE), before.cookie(DEVICE));
    assert!(before.get("me").await.ok()["user"].is_null());
    assert_eq!(
        owner
            .new_device()
            .post("inspect", ticket.clone())
            .await
            .ok()["name"],
        "Guest 1"
    );
    guest.get("codes").await.expect(403);
    for route in [
        "codes",
        "profile",
        "password",
        "invite",
        "/api/create",
        "/api/jobs",
        "/api/solve",
    ] {
        guest
            .post(route, json!({"name":"test","room":ROOM}))
            .await
            .expect(403);
    }
    owner.post("guest", ticket.clone()).await.expect(403);
    owner
        .new_device()
        .game("poker")
        .post("inspect", ticket)
        .await
        .error(410, "invite_expired");
    guest
        .game("poker")
        .post("/api/join", json!({"room":ROOM}))
        .await
        .expect(403);
    guest
        .call(
            "/api/join",
            Some(json!({"code":ROOM})),
            &[("x-platform-user", "owner"), ("x-platform-room", "NEXT42")],
        )
        .await
        .ok();
    let forwarded = f.gd.lock().unwrap().joined.clone();
    assert_eq!(
        forwarded["x-platform-user"],
        changed["user"]["id"].as_str().unwrap()
    );
    assert_eq!(forwarded["x-platform-room"], ROOM);
    assert!(!forwarded.contains_key("cookie"));
    guest
        .post("/api/join", json!({"code":"NEXT42"}))
        .await
        .expect(403);
}

#[tokio::test]
async fn kick_revokes_affected_room_only() {
    let f = Fixture::start().await;
    f.owner.login(OLD_PASSWORD).await.ok();
    let gd = f.owner.game("gd");
    let poker = f.owner.game("poker");
    let ticket = gd.invite(ROOM).await;
    let link = poker.invite(ROOM).await;
    let guest = gd.new_device();
    let other = poker.new_device();
    assert_eq!(
        other.post("inspect", link.clone()).await.ok()["buyin"],
        2400
    );
    let joined = guest.post("guest", ticket.clone()).await.ok();
    other.post("guest", link.clone()).await.ok();
    f.gd.lock().unwrap().removed = joined["user"]["id"].clone();
    let kicked = gd.post("/api/kick", json!({"seat":1})).await.ok();
    assert!(kicked.get("removed_user").is_none());
    assert_eq!(guest.get("me").await.ok()["reason"], "removed");
    guest
        .post("guest", ticket)
        .await
        .error(410, "invite_expired");
    guest
        .post("guest", gd.invite(ROOM).await)
        .await
        .error(403, "removed");
    let account = other.get("me").await.ok();
    assert_eq!(account["user"]["room"], ROOM);
    other.post("inspect", link.clone()).await.ok();
    f.gd.lock().unwrap().room["code"] = json!("NEXT42");
    let joined = guest.post("guest", gd.invite("NEXT42").await).await.ok();
    assert_eq!(joined["user"]["room"], "NEXT42");
    f.poker.lock().unwrap().removed = account["user"]["id"].clone();
    let result = poker
        .call(
            "/api/command",
            Some(json!({"action":"kick"})),
            &[("x-room", ROOM)],
        )
        .await
        .ok();
    assert!(result.get("removed_user").is_none());
    assert_eq!(other.get("me").await.ok()["reason"], "removed");
    other
        .post("inspect", link)
        .await
        .error(410, "invite_expired");
}

#[tokio::test]
async fn invite_requires_open_room_at_issue_and_join_time() {
    let f = Fixture::start().await;
    f.owner.login(OLD_PASSWORD).await.ok();
    f.owner
        .post("invite", json!({"room":ROOM}))
        .await
        .expect(400);
    let gd = f.owner.game("gd");
    gd.post("invite", json!({"room":"NEXT42"}))
        .await
        .error(410, "room_unavailable");
    let ticket = gd.invite(ROOM).await;
    for (field, value) in [("solo", true), ("active", false), ("can_join", false)] {
        f.gd.lock().unwrap().room[field] = json!(value);
        for route in ["inspect", "guest"] {
            gd.new_device()
                .post(route, ticket.clone())
                .await
                .error(410, "room_unavailable");
        }
        f.gd.lock().unwrap().room[field] = json!(!value);
    }
}

#[tokio::test]
async fn origin_host_and_content_requirements() {
    let f = Fixture::start().await;
    let owner = &f.owner;
    owner.get("codes").await.expect(403);
    owner.post("codes", json!({})).await.expect(403);
    owner
        .post("profile", json!({"name":"匿名"}))
        .await
        .expect(401);
    owner.login(OLD_PASSWORD).await.ok();
    owner
        .call("me", None, &[("host", "unknown.test")])
        .await
        .expect(404);
    owner
        .call("me", None, &[("origin", "https://unrelated.test")])
        .await
        .expect(403);
    for origin in ["", "null", "http://games.test", "https://gd.games.test"] {
        owner
            .call("logout", Some(json!({})), &[("origin", origin)])
            .await
            .expect(403);
    }
    assert_eq!(owner.get("me").await.ok()["user"]["owner"], true);
    owner
        .call("codes", Some(json!({})), &[("content-type", "text/plain")])
        .await
        .expect(415);
    owner.post("codes", json!([])).await.expect(400);
    owner
        .post("codes", json!({"unused":"x".repeat(8192)}))
        .await
        .expect(413);
    assert_eq!(owner.get("codes").await.ok()["codes"], json!([]));
}

#[tokio::test]
async fn admission_is_atomic_across_games_and_guards_recovery() {
    let f = Fixture::start().await;
    let owner = &f.owner;
    owner.login(OLD_PASSWORD).await.ok();
    let member = owner.new_device();
    member
        .post("register", account(&owner.code().await, "second"))
        .await
        .ok();
    owner
        .post("admin", json!({"action":"limits","rooms":1}))
        .await
        .ok();
    let gd = owner.game("gd");
    let poker = member.game("poker");
    let (a, b) = tokio::join!(
        gd.post("/api/create", json!({})),
        poker.post("/api/create", json!({}))
    );
    let (game, winner, outsider) = if a.status == 200 {
        b.expect(429);
        ("gd", gd, member.game("gd"))
    } else {
        a.expect(429);
        b.ok();
        ("poker", poker, owner.game("poker"))
    };
    let mine = winner.get("lobby").await.ok();
    let rooms = mine["rooms"].as_array().unwrap();
    assert_eq!(rooms.len(), 1);
    assert!(rooms[0].get("players").is_none());
    assert_eq!(outsider.get("lobby").await.ok()["rooms"], json!([]));
    owner
        .post(
            "admin",
            json!({"action":"limits","maintenance":true,"humans":1,"bots":0,"pause_solves":true}),
        )
        .await
        .ok();
    let join = json!({"code":ROOM,"room":ROOM});
    winner.post("/api/join", join.clone()).await.ok();
    outsider.post("/api/join", join).await.expect(429);
    outsider.post("/api/create", json!({})).await.expect(503);
    owner
        .game("poker")
        .post("/api/jobs", json!({}))
        .await
        .expect(503);
    winner
        .post("/api/start", json!({"code":ROOM}))
        .await
        .expect(if game == "gd" { 429 } else { 404 });
    winner
        .game("poker")
        .post("/api/command", json!({"action":"add_bot"}))
        .await
        .expect(429);
    let report = owner.get("admin").await.ok();
    assert_eq!(report["usage"]["rooms"], 1);
    assert_eq!(report["usage"]["humans"], 1);
    member.get("admin").await.expect(403);
    member
        .post("admin", json!({"action":"limits","rooms":7}))
        .await
        .expect(403);
    owner
        .post("admin", json!({"action":"limits","rooms":true}))
        .await
        .expect(400);
    owner
        .post("admin", json!({"action":"limits","bots":-1}))
        .await
        .expect(400);
    let mut close = json!({"action":"close","code":ROOM,"id":"old","game":game,"reason":"test"});
    owner.post("admin", close.clone()).await.expect(409);
    close["id"] = rooms[0]["id"].clone();
    owner.post("admin", close).await.ok();
    let report = owner.get("admin").await.ok();
    assert_eq!(report["rooms"], json!([]));
    assert_eq!(report["audit"][0]["action"], "close");
    assert!(!report.to_string().contains("token"));
}

#[tokio::test]
async fn disabled_account_and_private_endpoints() {
    let f = Fixture::start().await;
    let owner = &f.owner;
    owner.login(OLD_PASSWORD).await.ok();
    let member = owner.new_device();
    let account = member
        .post("register", account(&owner.code().await, "account2"))
        .await
        .ok();
    for route in ["rooms", "results", "ack", "close"] {
        for user in [owner, &member] {
            user.game("poker")
                .call(
                    &format!("/api/platform/{route}"),
                    None,
                    &[("x-platform-user", "dock_service")],
                )
                .await
                .expect(403);
        }
    }
    let mut action = json!({"action":"disable","uid":account["user"]["id"],"reason":"test"});
    let mut prohibited = action.clone();
    prohibited["uid"] = json!("owner");
    owner.post("admin", prohibited).await.expect(403);
    owner.post("admin", action.clone()).await.ok();
    assert!(member.get("me").await.ok()["user"].is_null());
    let login = json!({"username":"account2","password":NEW_PASSWORD});
    member
        .post("login", login.clone())
        .await
        .error(403, "disabled");
    action["action"] = json!("enable");
    owner.post("admin", action).await.ok();
    member.post("login", login).await.ok();
}
