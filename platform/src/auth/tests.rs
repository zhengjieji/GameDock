use super::*;
use crate::backup::snapshot;
use std::fs;
use tempfile::tempdir;

#[test]
fn ticket_shape_and_unicode_names() {
    assert!(valid_ticket(&new_ticket()));
    assert!(!valid_ticket(&"a".repeat(42)));
    assert!(!valid_ticket(&"+".repeat(43)));
    for forbidden in [
        "A I 1",
        " ｂｏｔ ９ ",
        "Bot-2",
        "Ｇｕｅｓｔ  ７",
        "guest2",
        "\u{0308}",
        "\u{3164}",
        "\u{2800}",
        "\u{FE0F}",
        "A\u{2028}B",
        "BoT",
        "abc\u{200d}",
        "abc\u{e000}",
        "abc\u{0000}",
        "a1234567890",
        "   ",
    ] {
        assert!(nickname(&json!({"name":forbidden})).is_err());
    }
    assert_eq!(nickname(&json!({"name":" 秋水 Ａ "})).unwrap(), "秋水 A");
    for ordinary in ["GuestBook", "Ai Ling", "Robot", "蓝莓🍒", "青\u{0308}"] {
        assert_eq!(nickname(&json!({"name":ordinary})).unwrap(), ordinary);
    }
}

#[tokio::test]
async fn failed_import_rolls_back_and_rotation_survives_restart() -> Result<()> {
    let dir = tempdir()?;
    let db = dir.path().join("accounts.db");
    let store = Store::open(&db)?;
    let key = "legacy-test-code-01";
    let password = "legacy-test-password";
    fs::write(
        dir.path().join("owner.txt"),
        format!("Username: owner\r\nKey: {key}\r\nPassword: {password}"),
    )?;
    let path = dir.path().join("player2.txt");
    fs::write(&path, "Username: player2\nKey: incomplete")?;
    assert!(store.bootstrap(dir.path()).is_err());
    assert!(!store.has_owner()?);
    fs::write(
        &path,
        format!("Username: player2\nKey: {key}\nPassword: {password}"),
    )?;
    store.bootstrap(dir.path())?;
    let old = store
        .login(&json!({"username":"PLAYER2","password":key}), "")
        .await?;
    let caller = store.session(&old)?.unwrap();
    assert!(caller.legacy);
    let raw = store
        .change_password(
            &caller,
            &json!({"current":password,"password":"new-credential-01"}),
        )
        .await?;
    drop(store);
    let store = Store::open(&db)?;
    store.bootstrap(dir.path())?;
    let current = store.session(&raw)?.unwrap();
    assert!(!current.legacy);
    assert_eq!(current.uid, "player2");
    assert_eq!(store.reason(&old)?, "replaced");
    assert!(store.session(&old)?.is_none());
    let retired: bool = store.db()?.query_row(
        "SELECT other IS NULL FROM accounts WHERE uid='player2'",
        [],
        |r| r.get(0),
    )?;
    assert!(retired);
    Ok(())
}

#[tokio::test]
async fn expired_tokens_stop_working_even_before_cleanup() -> Result<()> {
    let store = Store::open(Path::new(":memory:"))?;
    let invite = store.invite("owner", "gd", "TABLE1", None)?.0;
    let code = store.issue_code()?;
    let guest = store.guest(&invite, "gd", &json!({}), "g1", "")?;
    let hash = digest(&guest);
    assert!(store.active(&hash)?);
    assert_eq!(store.session(&guest)?.unwrap().name, "Guest 1");
    store.db()?.execute_batch(
        "UPDATE invites SET expires=0;UPDATE sessions SET expires=0;UPDATE codes SET expires=0;",
    )?;
    assert!(!store.active(&hash)?);
    assert!(store.session(&guest)?.is_none());
    assert_eq!(store.reason(&guest)?, "expired");
    assert!(store.lookup(&invite, "gd").is_err());
    assert!(store.guest(&invite, "gd", &json!({}), "g2", "").is_err());
    let registration =
        json!({"username":"user1","name":"New","password":"1234567890","code":code["code"]});
    assert_eq!(
        store.register(&registration, "").await.unwrap_err().data["code"],
        "invalid_code"
    );
    store.cleanup()?;
    for table in ["codes", "sessions", "invites"] {
        let n: i64 = store
            .db()?
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))?;
        assert_eq!(n, 0);
    }
    Ok(())
}

#[test]
fn invitation_switch_preserves_old_session_until_success() -> Result<()> {
    let store = Store::open(Path::new(":memory:"))?;
    let first = store.invite("owner", "gd", "ROOM01", None)?.0;
    let second = store.invite("owner", "poker", "ROOM02", Some(2400))?.0;
    let before = store.guest(&first, "gd", &json!({}), "g1", "")?;
    let taken = store.guest(&second, "poker", &json!({}), "g2", "")?;
    let mut body = json!({"switch_session":true, "name":"Guest 1"});
    assert_eq!(
        store
            .guest(&second, "poker", &body, "g1", &before)
            .unwrap_err()
            .data["code"],
        "name_taken"
    );
    assert_eq!(store.session(&before)?.unwrap().room, "ROOM01");
    body["name"] = json!("Guest 2");
    let after = store.guest(&second, "poker", &body, "g1", &before)?;
    assert!(store.session(&before)?.is_none());
    assert_eq!(store.session(&after)?.unwrap().room, "ROOM02");
    assert_eq!(
        store
            .guest(&first, "gd", &body, "g1", &before)
            .unwrap_err()
            .data["code"],
        "replaced"
    );
    assert!(store.session(&after)?.is_some() && store.session(&taken)?.is_some());
    Ok(())
}

#[test]
fn guest_rename_and_removal_are_room_scoped() -> Result<()> {
    let store = Store::open(Path::new(":memory:"))?;
    let invite = store.invite("owner", "gd", "ROOM01", None)?.0;
    let guest = store.guest(&invite, "gd", &json!({"name":"Straße"}), "g1", "")?;
    let two = store.guest(&invite, "gd", &json!({"name":"Ｇuest１"}), "g2", "")?;
    assert_eq!(store.session(&two)?.unwrap().name, "Guest1");
    assert_eq!(store.guest_name("gd", "ROOM01", "g3")?, "Guest 2");
    assert_eq!(
        store
            .guest(&invite, "gd", &json!({"name":" Guest  1 "}), "g3", "")
            .unwrap_err()
            .data["code"],
        "name_taken"
    );
    assert!(store
        .guest(&invite, "gd", &json!({"name":"STRASSE"}), "g2", "")
        .is_err());
    let second = store.invite("owner", "gd", "ROOM02", None)?.0;
    assert!(store
        .guest(&second, "gd", &json!({}), "g1", &guest)
        .is_err());
    assert!(store.session(&guest)?.is_some());
    store.kick("gd", "ROOM01", "g1")?;
    assert_eq!(store.reason(&guest)?, "removed");
    let fresh = store.invite("owner", "gd", "ROOM01", None)?.0;
    assert_eq!(
        store
            .guest(&fresh, "gd", &json!({}), "g1", "")
            .unwrap_err()
            .data["code"],
        "removed"
    );
    store.guest(&second, "gd", &json!({}), "g1", "")?;
    Ok(())
}

#[tokio::test]
async fn live_wal_snapshot_preserves_records_and_restore_retires_credentials() -> Result<()> {
    let folder = tempdir()?;
    let dir = folder.path().join("private");
    let db = dir.join("accounts.db");
    let copy = dir.join("snapshot.db");
    let restore = dir.join("restored.db");
    let pass = "temporary-credentials";
    init_owner(&dir, pass)?;
    let key = fs::read_to_string(dir.join("gateway.key"))?;
    assert_eq!(key.len(), 64);
    assert!(init_owner(&dir, "should-not-reset").is_err());
    assert_eq!(fs::read_to_string(dir.join("gateway.key"))?, key);
    let store = Store::open(&db)?;
    let token = store
        .login(&json!({"username":"owner","password":pass}), "")
        .await?;
    let invite = store.invite("owner", "poker", "ROOM42", Some(1200))?.0;
    store.issue_code()?;
    store.db()?.execute_batch(
        "CREATE TABLE scores(uid TEXT, delta INTEGER, film BLOB);
         INSERT INTO scores VALUES('owner',123,x'0201FF');",
    )?;
    snapshot(&db, &copy, false)?;
    snapshot(&copy, &restore, true)?;
    assert!(snapshot(&copy, &db, true).is_err());
    fs::write(dir.join("other.db-wal"), b"reserved")?;
    assert!(snapshot(&copy, &dir.join("other.db"), false).is_err());
    let saved = Store::open(&copy)?;
    assert!(saved.session(&token)?.is_some());
    assert_eq!(saved.lookup(&invite, "poker")?.buyin, Some(1200));
    let restored = Store::open(&restore)?;
    assert!(restored.has_owner()?);
    assert!(store.session(&token)?.is_some());
    assert!(restored.session(&token)?.is_none());
    assert!(restored.lookup(&invite, "poker").is_err());
    assert_eq!(restored.codes()?["codes"], json!([]));
    let score: (i64, Vec<u8>) =
        restored
            .db()?
            .query_row("SELECT delta,film FROM scores WHERE uid='owner'", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
    assert_eq!(score, (123, vec![2, 1, 255]));
    Ok(())
}
