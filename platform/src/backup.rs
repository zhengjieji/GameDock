//! Online SQLite snapshot and restore. An interrupted copy is never published.
use crate::{Error, Result};
use rusqlite::{backup::Backup, Connection, OpenFlags};
use std::{fs, path::Path, time::Duration};

fn ensure_free(destination: &Path) -> Result<()> {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let mut name = destination.as_os_str().to_owned();
        name.push(suffix);
        match fs::symlink_metadata(name) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
            Ok(_) => {
                return Err(Error::new(
                    409,
                    "Choose a new destination without a database or sidecars",
                ))
            }
        }
    }
    Ok(())
}

pub fn snapshot(source: &Path, destination: &Path, restore: bool) -> Result<()> {
    copy(
        source,
        destination,
        if restore {
            Mode::Restore
        } else {
            Mode::Accounts
        },
    )
}

enum Mode {
    Accounts,
    Restore,
    Table,
}

pub fn table(source: &Path, destination: &Path) -> Result<()> {
    copy(source, destination, Mode::Table)
}

fn copy(source: &Path, destination: &Path, mode: Mode) -> Result<()> {
    ensure_free(destination)?;
    let src = Connection::open_with_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let directory = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let staging = tempfile::Builder::new()
        .prefix(".gamedock-")
        .tempfile_in(directory)?
        .into_temp_path();
    {
        let mut dest = Connection::open_with_flags(&staging, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        Backup::new(&src, &mut dest)?.run_to_completion(128, Duration::from_millis(5), None)?;
        if matches!(mode, Mode::Table) {
            for sql in [
                "SELECT code, body FROM tables_v1",
                "SELECT id, body FROM outbox",
                "SELECT id, at FROM clock",
            ] {
                dest.prepare(sql)
                    .map_err(|_| Error::new(400, "Expected a card table database"))?;
            }
        } else if !dest
            .prepare("SELECT 1 FROM accounts WHERE uid='owner'")?
            .exists([])?
        {
            return Err(Error::new(400, "Owner missing"));
        }
        if matches!(mode, Mode::Restore) {
            // Old credentials and invitations must not become valid again.
            dest.execute_batch(
                "PRAGMA secure_delete=ON;
                BEGIN IMMEDIATE;
                DELETE FROM sessions;
                DELETE FROM ended;
                DELETE FROM codes;
                DELETE FROM invites;
                COMMIT;",
            )?;
        }
        if dest.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? != "ok" {
            return Err(Error::new(400, "Backup failed integrity check"));
        }
        if dest.prepare("PRAGMA foreign_key_check")?.exists([])? {
            return Err(Error::new(400, "Broken references in backup"));
        }
        if dest.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
            r.get::<_, i32>(0)
        })? != 0
        {
            return Err(Error::new(409, "Snapshot still has pending writes"));
        }
        dest.close().map_err(|(_, err)| err)?;
    }
    ensure_free(destination)?;
    // Never replace files another process created during the copy.
    staging
        .persist_noclobber(destination)
        .map_err(|e| e.error)?;
    Ok(())
}
