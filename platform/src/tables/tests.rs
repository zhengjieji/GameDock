//! Drive the built-in adapters against real private stores. A synthetic clock
//! makes the last millisecond of a timeout reproducible without sleeping.
use super::*;
use crate::history;
use axum::body::Body;

const USERS: [&str; 4] = ["owner", "player1", "player2", "player3"];

fn player(id: &str) -> User {
    User {
        uid: id.into(),
        name: format!("nick-{id}"),
        invite: String::new(),
    }
}
fn guest(code: &str) -> User {
    User {
        invite: code.into(),
        ..player("g231")
    }
}
fn request(view: &Value, mut fields: Value) -> Value {
    for k in ["id", "code", "number", "step"] {
        fields[k] = view[k].clone();
    }
    fields
}
fn command(db: &mut Store, game: Game, uid: &str, op: &str, body: Value, at: u64) -> Result<Value> {
    db.route(game, player(uid), &format!("/api/{op}"), body, at)
}
fn start(db: &mut Store, game: Game, capacity: usize, seconds: u64, at: u64) -> Result<Value> {
    let table = command(
        db,
        game,
        USERS[0],
        "create",
        json!({"capacity":capacity,"seconds":seconds}),
        at,
    )?;
    for uid in &USERS[1..capacity] {
        command(
            db,
            game,
            uid,
            "join",
            json!({"code":table["code"],"listing":table["id"]}),
            at,
        )?;
    }
    command(db, game, USERS[0], "start", request(&table, json!({})), at)
}
fn results(db: &mut Store) -> Result<Value> {
    Ok(db.control("/api/platform/results", &Value::Null, now())?["results"].take())
}

#[tokio::test]
async fn control_endpoints_require_the_unscoped_gateway_identity() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let game = Game::Landlord;
    let service = Service {
        secret: "test-only".into(),
        game,
        store: Arc::new(Mutex::new(Store::open(&dir.path().join("ddz.db"), game)?)),
    };
    let call = |path: &str, post: bool, uid: &str, role: &str, scope: &str, key: &str| {
        let req = Request::builder()
            .uri(format!("/api/{path}"))
            .method(if post { Method::POST } else { Method::GET })
            .header("x-platform-user", uid)
            .header("x-platform-role", role)
            .header("x-platform-room", scope)
            .header("x-platform-key", key)
            .body(Body::from(r#"{"capacity":3,"ids":[]}"#))
            .unwrap();
        handle(State(service.clone()), req)
    };
    for (path, post) in [
        ("platform/rooms", false),
        ("platform/results", false),
        ("platform/ack", true),
        ("platform/close", true),
    ] {
        for (uid, role, scope, key) in [
            ("owner", "member", "", "test-only"),
            ("dock_service", "player", "", "test-only"),
            ("dock_service", "member", "ZZZZZZ", "test-only"),
            ("dock_service", "member", "", "incorrect"),
        ] {
            assert_eq!(
                call(path, post, uid, role, scope, key)
                    .await
                    .unwrap_err()
                    .status,
                403
            );
        }
    }
    assert!(call(
        "platform/rooms",
        false,
        "dock_service",
        "member",
        "",
        "test-only"
    )
    .await
    .is_ok());
    assert_eq!(
        call(
            "platform/rooms",
            true,
            "dock_service",
            "member",
            "",
            "test-only"
        )
        .await
        .unwrap_err()
        .status,
        404
    );
    assert!(call("create", true, "player1", "player", "", "invalid")
        .await
        .is_err());
    for uid in ["dock_service", "g231"] {
        assert_eq!(
            call("create", true, uid, "member", "", "test-only")
                .await
                .unwrap_err()
                .status,
            403
        );
    }
    assert!(
        call("create", true, "g231", "player", "ABCDEF", "test-only")
            .await
            .is_err()
    );
    Ok(())
}

#[test]
fn public_listing_is_checked_at_seating_and_guests_remain_scoped() -> Result<()> {
    for game in [Game::Landlord, Game::Thirteen] {
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("cards.db"), game)?;
        let at = now();
        let table = command(&mut db, game, "owner", "create", json!({"capacity":3}), at)?;
        let code = table["code"].as_str().unwrap();
        assert_eq!(table["listed"], true);
        assert_eq!(
            command(
                &mut db,
                game,
                "player1",
                "join",
                json!({"code":code,"listing":"stale"}),
                at
            )
            .unwrap_err()
            .status,
            409
        );
        assert!(db
            .route(
                game,
                guest(code),
                "/api/join",
                json!({"code":code,"listing":table["id"]}),
                at
            )
            .is_err());
        let listed = json!({"code":code,"listing":table["id"]});
        command(
            &mut db,
            game,
            "owner",
            "listed",
            request(&table, json!({"enabled":false})),
            at,
        )?;
        assert!(command(&mut db, game, "player1", "join", listed, at).is_err());
        assert!(db
            .route(game, guest("OTHER"), "/api/join", json!({"code":code}), at)
            .is_err());
        let joined = db.route(game, guest(code), "/api/join", json!({"code":code}), at)?;
        assert_eq!(joined["me"], 1);
        assert!(db
            .route(
                game,
                guest("OTHER"),
                "/api/platform/resume",
                Value::Null,
                at
            )
            .is_err());
        assert!(db
            .route(game, guest(code), "/api/create", json!({"capacity":3}), at)
            .is_err());
        assert!(db
            .route(
                game,
                guest(code),
                "/api/start",
                request(&table, json!({})),
                at
            )
            .is_err());
        assert!(command(&mut db, game, "outsider", "state", json!({"code":code}), at).is_err());
        command(
            &mut db,
            game,
            "owner",
            "leave",
            request(&table, json!({})),
            at,
        )?;
        let view = db.route(game, guest(code), "/api/state", json!({"code":code}), at)?;
        assert_eq!(view["players"][0]["host"], true);
        assert_eq!(view["listed"], false);
        assert!(db
            .route(
                game,
                guest(code),
                "/api/listed",
                request(&view, json!({"enabled":true})),
                at
            )
            .is_err());
        assert!(db
            .control(
                "/api/platform/close",
                &json!({"code":code,"id":"stale"}),
                at
            )
            .is_err());
        db.control("/api/platform/close", &table, at)?;
        assert!(db.rooms.is_empty());
    }
    Ok(())
}

#[test]
fn seat_reuse_requires_a_new_kick_confirmation_and_bans_survive_restart() -> Result<()> {
    let game = Game::Landlord;
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("ddz.db");
    let mut db = Store::open(&path, game)?;
    let t = now();
    let host = command(&mut db, game, "owner", "create", json!({"capacity":3}), t)?;
    let join = json!({"code":host["code"]});
    let first = command(&mut db, game, "player1", "join", join.clone(), t)?;
    assert!(command(&mut db, game, "player1", "create", json!({"capacity":3}), t).is_err());
    let replacement = || User {
        name: "nick-player1".into(),
        ..player("player2")
    };
    assert!(db
        .route(game, replacement(), "/api/join", join.clone(), t)
        .is_err());
    command(
        &mut db,
        game,
        "player1",
        "leave",
        request(&first, json!({})),
        t,
    )?;
    let second = db.route(game, replacement(), "/api/join", join.clone(), t)?;
    let kick = |v: &Value| {
        request(
            &host,
            json!({"seat":1,"name":v["players"][1]["name"],"player":v["players"][1]["player"]}),
        )
    };
    assert!(command(&mut db, game, "owner", "kick", kick(&first), t).is_err());
    let removed = command(&mut db, game, "owner", "kick", kick(&second), t)?;
    assert_eq!(removed["removed_user"], "player2");
    drop(db);
    let mut db = Store::open(&path, game)?;
    let view = command(&mut db, game, "owner", "state", join.clone(), now())?;
    assert_eq!(view["players"].as_array().unwrap().len(), 1);
    assert!(view.get("removed_user").is_none());
    assert!(command(&mut db, game, "player2", "join", join, now()).is_err());
    Ok(())
}

#[test]
fn repeated_or_unrelated_autoplay_commands_cannot_delay_a_pending_bid() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let game = Game::Landlord;
    let mut db = Store::open(&dir.path().join("ddz.db"), game)?;
    let at = now();
    let table = start(&mut db, game, 3, 0, at)?;
    let actor = number(&table["round"]["actor"])?;
    let enable = request(&table, json!({"enabled":true}));
    for (seat, elapsed) in [(actor, 0), (actor, 700), ((actor + 1) % 3, 800)] {
        let view = command(
            &mut db,
            game,
            USERS[seat],
            "autoplay",
            enable.clone(),
            at + elapsed,
        )?;
        assert_eq!(view["step"], 0);
    }
    let view = command(
        &mut db,
        game,
        USERS[actor],
        "state",
        json!({"code":table["code"]}),
        at + 900,
    )?;
    assert_eq!(view["step"], 1);
    Ok(())
}

#[test]
fn a_late_bid_cannot_beat_the_clock_and_a_duplicate_cannot_advance_twice() -> Result<()> {
    let game = Game::Landlord;
    let dir = tempfile::tempdir()?;
    let mut db = Store::open(&dir.path().join("ddz.db"), game)?;
    let t = now();
    let table = start(&mut db, game, 3, 15, t)?;
    let actor = number(&table["round"]["actor"])?;
    let uid = USERS[actor];
    let query = json!({"code":table["code"]});
    command(&mut db, game, uid, "state", query.clone(), t + 14_999)?;
    let late = request(&table, json!({"bid":3}));
    for _ in 0..2 {
        assert_eq!(
            command(&mut db, game, uid, "play", late.clone(), t + 15_000)
                .unwrap_err()
                .status,
            409
        );
    }
    let view = command(&mut db, game, uid, "state", query, t + 15_001)?;
    assert_eq!(view["step"], 1);
    assert_eq!(view["round"]["events"].as_array().unwrap().len(), 1);
    Ok(())
}

#[test]
fn landlord_hides_bottom_and_other_hands_until_the_correct_stage() -> Result<()> {
    let game = Game::Landlord;
    let dir = tempfile::tempdir()?;
    let mut db = Store::open(&dir.path().join("ddz.db"), game)?;
    let t = now();
    let mut table = start(&mut db, game, 3, 0, t)?;
    let query = json!({"code":table["code"]});
    let actor = number(&table["round"]["actor"])?;
    let mut seen = std::collections::HashSet::new();
    for (index, uid) in USERS[..3].iter().enumerate() {
        let view = command(&mut db, game, uid, "state", query.clone(), t)?;
        assert!(view["round"].get("bottom").is_none() && view["round"].get("hands").is_none());
        assert!(view["players"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p.get("uid").is_none()));
        let hand = view["round"]["hand"].as_array().unwrap();
        assert_eq!(hand.len(), 17);
        for card in hand {
            assert!(seen.insert(number(card)?));
        }
        if index != actor {
            assert!(command(&mut db, game, uid, "hint", query.clone(), t).is_err());
            assert!(command(
                &mut db,
                game,
                uid,
                "play",
                request(&table, json!({"bid":3})),
                t
            )
            .is_err());
        }
    }
    let bid = request(&table, json!({"bid":3}));
    table = command(&mut db, game, USERS[actor], "play", bid.clone(), t)?;
    assert!(command(&mut db, game, USERS[actor], "play", bid, t).is_err());
    assert_eq!(table["round"]["lord"], actor);
    assert_eq!(table["round"]["hand"].as_array().unwrap().len(), 20);
    for card in table["round"]["bottom"].as_array().unwrap() {
        assert!(seen.insert(number(card)?));
    }
    assert_eq!(seen.len(), 54);
    assert!(command(
        &mut db,
        game,
        USERS[actor],
        "play",
        request(&table, json!({"pass":true})),
        t
    )
    .is_err());
    for _ in 0..60 {
        if !table["score"].is_null() {
            break;
        }
        let current = number(&table["round"]["actor"])?;
        let action = if current == actor {
            command(&mut db, game, USERS[current], "hint", query.clone(), t)?
        } else {
            json!({"pass":true})
        };
        table = command(
            &mut db,
            game,
            USERS[current],
            "play",
            request(&table, action),
            t,
        )?;
    }
    assert_eq!(table["round"]["winner"], actor);
    assert_eq!(table["round"]["spring"], true);
    assert_eq!(table["round"]["hands"].as_array().unwrap().len(), 3);
    let report = results(&mut db)?;
    assert_eq!(report.as_array().unwrap().len(), 1);
    assert!(report[0]["replay"]["round"].get("hand").is_none());
    assert_eq!(
        report[0]["replay"]["round"]["events"],
        table["round"]["events"]
    );
    assert_eq!(history::prepare(report)?.len(), 1);
    Ok(())
}

#[test]
fn submissions_are_private_atomic_and_accepted_once_across_restarts() -> Result<()> {
    let game = Game::Thirteen;
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("sss.db");
    let mut db = Store::open(&path, game)?;
    let t = now();
    let table = start(&mut db, game, 3, 90, t)?;
    let query = json!({"code": table["code"]});
    let mut actions = vec![];
    for uid in &USERS[..3] {
        actions.push(request(
            &table,
            command(&mut db, game, uid, "hint", query.clone(), t)?,
        ));
    }
    let first = command(&mut db, game, USERS[0], "play", actions[0].clone(), t)?;
    assert!(command(&mut db, game, USERS[0], "play", actions[0].clone(), t).is_err());
    let second = command(&mut db, game, USERS[1], "state", query.clone(), t)?;
    assert_eq!(second["round"]["submitted"], json!([true, false, false]));
    assert!(second["round"]["mine"].is_null() && second["round"].get("layouts").is_none());
    assert!(first["round"]["mine"].is_array());
    drop(db);

    let mut db = Store::open(&path, game)?;
    let t = now();
    let view = command(&mut db, game, USERS[0], "state", query.clone(), t)?;
    assert_eq!(view["round"], first["round"]);
    command(&mut db, game, USERS[1], "play", actions[1].clone(), t)?;
    db.db.execute_batch("CREATE TRIGGER reject_result BEFORE INSERT ON outbox BEGIN SELECT RAISE(FAIL,'full'); END;")?;
    assert!(command(&mut db, game, USERS[2], "play", actions[2].clone(), t).is_err());
    assert_eq!(
        command(&mut db, game, USERS[2], "state", query.clone(), t)?["round"]["submitted"],
        json!([true, true, false])
    );
    assert_eq!(results(&mut db)?, json!([]));
    db.db.execute_batch("DROP TRIGGER reject_result;")?;
    let settled = command(&mut db, game, USERS[2], "play", actions[2].clone(), t)?;
    assert_eq!(
        settled["score"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_i64().unwrap())
            .sum::<i64>(),
        0
    );
    let delivery = results(&mut db)?;
    assert_eq!(delivery.as_array().unwrap().len(), 1);
    assert_eq!(
        delivery[0]["replay"]["round"]["layouts"],
        settled["round"]["layouts"]
    );
    assert_eq!(
        delivery[0]["replay"]["round"]["matches"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    drop(db);

    let mut db = Store::open(&path, game)?;
    let t = now();
    assert_eq!(results(&mut db)?, delivery);
    let mut history = Connection::open_in_memory()?;
    history::initialize(&history)?;
    for _ in 0..2 {
        let ids = history::accept(&mut history, game.id(), history::prepare(delivery.clone())?)?;
        db.control("/api/platform/ack", &json!({"ids":ids}), t)?;
    }
    for sql in ["SELECT count(*) FROM scores", "SELECT count(*) FROM films"] {
        assert_eq!(history.query_row(sql, [], |r| r.get::<_, i64>(0))?, 3);
    }
    assert_eq!(results(&mut db)?, json!([]));
    let resumed = command(&mut db, game, USERS[0], "state", query.clone(), t)?;
    assert_eq!(resumed["score"], settled["score"]);
    let next = command(&mut db, game, USERS[0], "state", query.clone(), t + 12_001)?;
    assert_eq!(next["number"], 2);
    assert_eq!(next["totals"], settled["score"]);
    assert!(command(
        &mut db,
        game,
        USERS[0],
        "play",
        actions[0].clone(),
        t + 12_001
    )
    .is_err());
    assert!(command(
        &mut db,
        game,
        USERS[0],
        "autoplay",
        request(&table, json!({"enabled":true})),
        t + 12_001
    )
    .is_err());
    drop(db);
    let mut db = Store::open(&path, game)?;
    assert_eq!(results(&mut db)?, json!([]));
    Ok(())
}

#[test]
fn idle_table_expiry_is_per_seat_even_when_everyone_is_offline() -> Result<()> {
    let game = Game::Landlord;
    let dir = tempfile::tempdir()?;
    let mut db = Store::open(&dir.path().join("ddz.db"), game)?;
    let t = now();
    let lobby = command(&mut db, game, USERS[0], "create", json!({"capacity":3}), t)?;
    let body = json!({"code":lobby["code"]});
    command(&mut db, game, USERS[1], "join", body.clone(), t)?;
    db.tick(t + 15_001)?;
    command(&mut db, game, USERS[1], "state", body.clone(), t + 100_000)?;
    db.tick(t + 115_001)?;
    let expired = command(
        &mut db,
        game,
        USERS[0],
        "platform/resume",
        Value::Null,
        t + 300_001,
    )?;
    assert_eq!(expired["active"], false);
    assert!(command(&mut db, game, USERS[0], "state", body, t + 300_001).is_err());
    let active = command(
        &mut db,
        game,
        USERS[1],
        "platform/resume",
        Value::Null,
        t + 300_001,
    )?;
    assert_eq!(active["host"], true);
    // Looking up the seat in the hub is not a heartbeat.
    db.tick(t + 400_001)?;
    assert!(db.rooms.is_empty());
    Ok(())
}

#[test]
fn silent_handovers_end_on_return_but_promotion_and_manual_delegation_persist() -> Result<()> {
    let game = Game::Thirteen;
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("sss.db");
    let mut db = Store::open(&path, game)?;
    let at = now();
    let table = start(&mut db, game, 2, 0, at)?;
    let body = json!({"code":table["code"]});
    for i in 1..=5 {
        command(
            &mut db,
            game,
            USERS[1],
            "state",
            body.clone(),
            at + i * 10_000,
        )?;
    }
    let away = command(&mut db, game, USERS[1], "state", body.clone(), at + 60_001)?;
    assert_eq!(away["players"][1]["host"], true);
    assert_eq!(away["players"][0]["autoplay"], true);
    assert_eq!(away["round"]["submitted"], json!([true, false]));
    let back = command(&mut db, game, USERS[0], "state", body.clone(), at + 60_002)?;
    assert_eq!(back["players"][0]["autoplay"], false);
    assert_eq!(back["players"][0]["host"], false);
    command(
        &mut db,
        game,
        USERS[1],
        "autoplay",
        request(&table, json!({"enabled":true})),
        at + 60_002,
    )?;
    drop(db);
    let mut db = Store::open(&path, game)?;
    let restarted = now();
    db.tick(restarted + 20_000)?;
    assert_eq!(results(&mut db)?, json!([]));
    let active = command(
        &mut db,
        game,
        USERS[1],
        "state",
        body.clone(),
        restarted + 20_000,
    )?;
    assert_eq!(active["players"][1]["autoplay"], true);
    assert_eq!(active["players"][1]["host"], true);
    assert_eq!(active["round"]["submitted"], json!([true, false]));
    let ended = command(
        &mut db,
        game,
        USERS[1],
        "state",
        body.clone(),
        restarted + 20_900,
    )?;
    assert!(ended["score"].is_array());
    let next = command(&mut db, game, USERS[1], "state", body, restarted + 32_901)?;
    assert_eq!(next["number"], 2);
    assert_eq!(next["players"][1]["autoplay"], true);
    Ok(())
}

#[test]
fn only_running_countdowns_write_a_shared_second_tick() -> Result<()> {
    for (game, seats) in [(Game::Thirteen, 2), (Game::Landlord, 3)] {
        let dir = tempfile::tempdir()?;
        let mut db = Store::open(&dir.path().join("table.db"), game)?;
        let t = db.checkpoint;
        let table = start(&mut db, game, seats, 30, t)?;
        db.tick(t + 999)?;
        assert_eq!(db.checkpoint, t);
        db.tick(t + 1_000)?;
        let saved: u64 = db.db.query_row("SELECT at FROM clock", [], |r| r.get(0))?;
        assert_eq!(saved, t + 1_000);
        let key = table["code"].as_str().unwrap();
        db.rooms.get_mut(key).unwrap().restore(t + 10_000, saved);
        db.tick(t + 12_000)?;
        assert_eq!(db.checkpoint, saved);
        let room = db.rooms.get_mut(key).unwrap();
        room.heartbeat(0, t + 12_000);
        assert_eq!(room.view(0, t + 12_000)["remaining"], 29_000);
        db.tick(t + 13_000)?;
        assert_eq!(db.checkpoint, t + 13_000);
    }
    Ok(())
}

#[test]
fn waiting_or_suspended_rooms_do_not_spend_idle_bot_slots() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let game = Game::Landlord;
    let mut db = Store::open(&dir.path().join("ddz.db"), game)?;
    let at = now();
    let host = command(&mut db, game, USERS[0], "create", json!({"capacity":3}), at)?;
    let query = json!({"code":host["code"]});
    command(&mut db, game, USERS[1], "join", query.clone(), at)?;
    let waiting = command(&mut db, game, USERS[1], "state", query, at + 61_000)?;
    assert_eq!(waiting["players"][0]["online"], false);
    assert_eq!(waiting["players"][0]["autoplay"], false);
    db.tick(at + 82_000)?;
    let rooms = db.control("/api/platform/rooms", &Value::Null, at + 82_000)?;
    assert_eq!(rooms["rooms"][0]["phase"], "paused");
    assert_eq!(rooms["rooms"][0]["players"][0]["autoplay"], false);
    Ok(())
}

#[test]
fn stale_hints_never_reach_the_next_turn() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let game = Game::Landlord;
    let mut db = Store::open(&dir.path().join("ddz.db"), game)?;
    let at = now();
    let table = start(&mut db, game, 3, 30, at)?;
    let actor = USERS[number(&table["round"]["actor"])?];
    for key in ["id", "number", "step"] {
        let mut query = request(&table, json!({}));
        query[key] = json!("stale");
        let error = command(&mut db, game, actor, "hint", query, at).unwrap_err();
        assert_eq!(error.status, 409);
    }
    assert!(
        command(&mut db, game, actor, "hint", request(&table, json!({})), at)?
            .get("bid")
            .is_some()
    );
    Ok(())
}

#[test]
fn live_snapshot_restores_the_same_deal_with_its_separate_key() -> Result<()> {
    for (game, seats) in [(Game::Landlord, 3), (Game::Thirteen, 4)] {
        let dir = tempfile::tempdir()?;
        let from = dir.path().join("game.db");
        let to = dir.path().join("saved.db");
        let mut db = Store::open(&from, game)?;
        let before = start(&mut db, game, seats, 30, now())?;
        crate::backup::table(&from, &to)?;
        assert!(crate::backup::table(&from, &to).is_err());
        assert!(!to.with_extension("db.key").exists());
        assert!(Store::open(&to, game).is_err());
        std::fs::copy(from.with_extension("db.key"), to.with_extension("db.key"))?;
        let mut restored = Store::open(&to, game)?;
        let after = command(
            &mut restored,
            game,
            USERS[0],
            "state",
            json!({"code":before["code"]}),
            now(),
        )?;
        for k in ["id", "code", "me", "round", "number", "totals", "step"] {
            assert_eq!(after[k], before[k], "{k}");
        }
        assert_eq!(db.rooms.len(), 1);
    }
    Ok(())
}

#[test]
fn restoration_charges_only_time_spent_playing() -> Result<()> {
    let game = Game::Landlord;
    let dir = tempfile::tempdir()?;
    let mut db = Store::open(&dir.path().join("ddz.db"), game)?;
    let t = now();
    let table = start(&mut db, game, 3, 30, t)?;
    let room = db.rooms.get_mut(table["code"].as_str().unwrap()).unwrap();
    // The process ran for 5 seconds. Neither server downtime nor the wait
    // for a new socket should eat into the remaining 25 seconds.
    room.restore(t + 30_000, t + 5_000);
    assert!(room.paused());
    assert_eq!(room.directory(t + 30_000)["phase"], "paused");
    room.heartbeat(0, t + 45_000);
    assert_eq!(room.directory(t + 45_000)["phase"], "playing");
    assert_eq!(room.view(0, t + 45_000)["remaining"], 25_000);
    assert_eq!(room.view(0, t + 50_000)["remaining"], 20_000);
    Ok(())
}

#[test]
fn a_departed_player_receives_credit_only_for_the_deal_they_started() -> Result<()> {
    let game = Game::Thirteen;
    let dir = tempfile::tempdir()?;
    let mut db = Store::open(&dir.path().join("sss.db"), game)?;
    let at = now();
    let table = start(&mut db, game, 2, 0, at)?;
    let body = json!({"code":table["code"]});
    command(
        &mut db,
        game,
        USERS[0],
        "leave",
        request(&table, json!({})),
        at,
    )?;
    assert!(command(&mut db, game, USERS[0], "state", body.clone(), at).is_err());
    let hint = command(&mut db, game, USERS[1], "hint", body.clone(), at + 1_000)?;
    let settled = command(
        &mut db,
        game,
        USERS[1],
        "play",
        request(&table, hint),
        at + 1_000,
    )?;
    assert_eq!(settled["players"][0]["bot"], true);
    let report = results(&mut db)?;
    assert_eq!(report[0]["players"][0]["uid"], USERS[0]);
    assert_eq!(report[0]["players"][0]["bot"], false);
    let lobby = command(&mut db, game, USERS[1], "state", body.clone(), at + 13_001)?;
    assert!(lobby["round"].is_null());
    assert_eq!(lobby["players"].as_array().unwrap().len(), 1);
    assert_eq!(lobby["players"][0]["host"], true);
    let next = command(
        &mut db,
        game,
        USERS[1],
        "start",
        request(&lobby, json!({})),
        at + 13_001,
    )?;
    let hint = command(&mut db, game, USERS[1], "hint", body, at + 14_000)?;
    command(
        &mut db,
        game,
        USERS[1],
        "play",
        request(&next, hint),
        at + 14_000,
    )?;
    let both = results(&mut db)?;
    assert_eq!(both.as_array().unwrap().len(), 2);
    assert_eq!(both[1]["players"][0]["uid"], USERS[1]);
    assert_eq!(both[1]["players"][1]["bot"], true);
    Ok(())
}

#[test]
fn solo_seats_hide_from_discovery_and_the_timer_can_finish_a_partial_submission() -> Result<()> {
    let game = Game::Thirteen;
    let dir = tempfile::tempdir()?;
    let mut db = Store::open(&dir.path().join("sss.db"), game)?;
    let t = now();
    let table = command(
        &mut db,
        game,
        USERS[0],
        "create",
        json!({"capacity":4,"bots":3,"seconds":15,"special":false,"shooting":false}),
        t,
    )?;
    let body = json!({"code":table["code"]});
    let directory = db.control("/api/platform/rooms", &Value::Null, t)?;
    let entry = &directory["rooms"][0];
    assert_eq!(entry["listed"], false);
    assert_eq!(entry["can_join"], false);
    assert_eq!(entry["solo"], true);
    for field in ["round", "hand", "layouts", "choices", "score"] {
        assert!(entry.get(field).is_none());
    }
    assert!(command(&mut db, game, USERS[1], "join", body.clone(), t).is_err());
    let partial = command(&mut db, game, USERS[0], "state", body.clone(), t + 14_999)?;
    assert_eq!(
        partial["round"]["submitted"],
        json!([false, true, true, true])
    );
    assert!(partial["round"].get("layouts").is_none());
    let ended = command(&mut db, game, USERS[0], "state", body, t + 15_000)?;
    assert!(ended["score"].is_array());
    assert_eq!(ended["round"]["matches"].as_array().unwrap().len(), 6);
    assert_eq!(ended["rules"], json!({"shooting":false,"special":false}));
    Ok(())
}
