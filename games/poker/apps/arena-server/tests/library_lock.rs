//! A reader may verify the last published index while a writer owns the lock.
use fs2::FileExt;
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::path::PathBuf;
use std::process::Command;

struct Workspace(PathBuf);

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn library_writer_lock_excludes_only_writers() {
    let dir = std::env::temp_dir().join(format!("pokerlab-lock-{}", rand::random::<u64>()));
    fs::create_dir(&dir).unwrap();
    let tmp = Workspace(dir);
    let manifest = tmp.0.join("positions.json");
    fs::write(&manifest, r#"[{"id":"open","name":"HU","request":{"players":2,"sb":1,"bb":2,"buy_in":20,"history":[]}}]"#).unwrap();
    let build = || {
        Command::new(env!("CARGO_BIN_EXE_pokerlab"))
            .current_dir(&tmp.0)
            .arg("--build-preflop-library")
            .arg(&manifest)
            .arg("--preflop-library")
            .arg(&tmp.0)
            .output()
            .unwrap()
    };
    let initial = build();
    assert!(initial.status.success(), "{initial:?}");
    let index = tmp.0.join("library.json");
    let before = fs::read(&index).unwrap();
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .open(tmp.0.join(".build.lock"))
        .unwrap();
    FileExt::try_lock_exclusive(&lock).unwrap();
    let blocked = build();
    assert_eq!(blocked.status.code(), Some(1));
    let reason = String::from_utf8(blocked.stderr).unwrap().to_lowercase();
    assert!(reason.contains("lock") || reason.contains('锁'));
    assert_eq!(fs::read(&index).unwrap(), before);
    let result = Command::new(env!("CARGO_BIN_EXE_pokerlab"))
        .current_dir(&tmp.0)
        .arg("--verify-preflop-library")
        .arg(&tmp.0)
        .output()
        .unwrap();
    assert!(result.status.success(), "{result:?}");
    let report: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(report["reused"], 1);
    drop(lock);
    let next = build();
    assert!(next.status.success(), "{next:?}");
    let resumed: Value = serde_json::from_slice(&next.stdout).unwrap();
    assert_eq!(resumed["reused"], 1);
}
