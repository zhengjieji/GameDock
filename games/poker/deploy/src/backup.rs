//! Authenticated manifests remain compatible with the existing v1 archives.
//! Only encrypted room files are copied. Keys and account data stay separate.
use crate::private::{self, require};
use clap::{Args, ValueEnum};
use fs2::FileExt;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
};

const FORMAT: &str = "riverroom-room-backup-v1";
const MANIFEST: &str = "manifest.json";
const LOCK: &str = ".riverroom.lock";
type Entries = BTreeMap<String, String>;

#[derive(Clone, Copy, ValueEnum)]
pub enum Action {
    Create,
    Verify,
    Restore,
}
impl Action {
    pub fn name(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Verify => "verify",
            Self::Restore => "restore",
        }
    }
}

#[derive(Args)]
pub struct Request {
    pub action: Action,
    pub archive: PathBuf,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    format: String,
    files: Entries,
    mac: String,
}

fn signature(key: &[u8; 32], entries: &Entries) -> io::Result<Hmac<Sha256>> {
    let mac = |key: &[u8]| {
        Hmac::<Sha256>::new_from_slice(key).map_err(|_| io::Error::other("Invalid state key"))
    };
    let mut subkey = mac(key)?;
    subkey.update(FORMAT.as_bytes());
    let mut signature = mac(&subkey.finalize().into_bytes())?;
    // A sorted map and compact JSON give v1's canonical encoding. Room file
    // names and checksums are restricted to ASCII.
    signature.update(&serde_json::to_vec(entries)?);
    Ok(signature)
}

fn size_limit(name: &str) -> io::Result<u64> {
    let invalid = || io::Error::other("Unrecognized file in state or backup");
    let (room, suffix) = name.split_once(".rr1").ok_or_else(invalid)?;
    if room.len() != 6
        || !room
            .bytes()
            .all(|b| b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains(&b))
    {
        return Err(invalid());
    }
    match suffix {
        "" | ".pending" => Ok(32 * 1024 * 1024),
        ".head" | ".head.pending" | ".retiring" => Ok(24),
        _ => Err(invalid()),
    }
}

fn files(source: &Path, dest: Option<&Path>, skip: &str) -> io::Result<Entries> {
    let mut entries = BTreeMap::new();
    for item in fs::read_dir(source)? {
        let item = item?;
        let name = item
            .file_name()
            .into_string()
            .map_err(|_| io::Error::other("Invalid file name"))?;
        if name == skip {
            continue;
        }
        let data = private::read(&item.path(), size_limit(&name)?)?;
        if let Some(dest) = dest {
            private::write_new(&dest.join(&name), &data)?;
        }
        entries.insert(name, hex::encode(Sha256::digest(&data)));
    }
    Ok(entries)
}

fn verify(source: &Path, key: &[u8; 32], dest: Option<&Path>) -> io::Result<usize> {
    private::check(source, true)?;
    let doc: Manifest =
        serde_json::from_slice(&private::read(&source.join(MANIFEST), 1024 * 1024)?)
            .map_err(|_| io::Error::other("Invalid backup manifest"))?;
    require(
        doc.format == FORMAT
            && doc.mac.len() == 64
            && doc
                .mac
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')),
        "Unsupported backup format",
    )?;
    let tag = hex::decode(&doc.mac).map_err(io::Error::other)?;
    signature(key, &doc.files)?
        .verify_slice(&tag)
        .map_err(|_| io::Error::other("Wrong state key or modified manifest"))?;
    require(
        files(source, dest, MANIFEST)? == doc.files,
        "Backup file set or content changed",
    )?;
    Ok(doc.files.len())
}

// Build and validate in a sibling directory. A failed copy must leave neither
// a partially restored state nor a backup that looks complete.
fn publish(target: &Path, build: impl FnOnce(&Path) -> io::Result<usize>) -> io::Result<usize> {
    require(
        !private::exists(target)?,
        "Destination already exists. Use a new directory",
    )?;
    let parent = target
        .parent()
        .ok_or_else(|| io::Error::other("No parent directory"))?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".pokerlab-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    let stage = builder.tempdir_in(parent)?;
    let count = build(stage.path())?;
    private::sync_dir(stage.path())?;
    require(!private::exists(target)?, "Destination changed during copy")?;
    fs::rename(stage.path(), target)?;
    let _ = stage.keep();
    private::sync_dir(parent)?;
    Ok(count)
}

pub fn run(root: &Path, action: Action, archive: &Path) -> io::Result<usize> {
    let archive = private::outside_app(archive)?;
    require(
        !archive.starts_with(root) && !root.starts_with(&archive),
        "Use separate private and backup directories",
    )?;
    private::check(root, true)?;
    let server = root.join("server");
    let state = root.join("state");
    private::check(&server, true)?;
    let key = private::state_key(&server.join("state.key"))?;
    match action {
        Action::Verify => verify(&archive, &key, None),
        Action::Create => {
            private::check(&state, true)?;
            let path = state.join(LOCK);
            private::check(&path, false)?;
            let lock = fs::OpenOptions::new().read(true).write(true).open(path)?;
            FileExt::try_lock_exclusive(&lock).map_err(|_| {
                io::Error::other("State is in use or cannot be locked. Stop PokerLab first")
            })?;
            publish(&archive, |target| {
                let entries = files(&state, Some(target), LOCK)?;
                let tag = signature(&key, &entries)?.finalize().into_bytes();
                let doc = Manifest {
                    format: FORMAT.into(),
                    files: entries,
                    mac: hex::encode(tag),
                };
                private::write_new(&target.join(MANIFEST), &serde_json::to_vec(&doc)?)?;
                verify(target, &key, None)
            })
        }
        Action::Restore => {
            private::check(&server.join("accounts.json"), false)?;
            publish(&state, |dest| verify(&archive, &key, Some(dest)))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup(tmp: &Path, key: &[u8]) -> io::Result<PathBuf> {
        let root = tmp.join("private");
        private::mkdir(&root.join("server"), false)?;
        private::write_new(&root.join("server/state.key"), hex::encode(key).as_bytes())?;
        private::write_new(&root.join("server/accounts.json"), b"[]")?;
        Ok(root.canonicalize()?)
    }

    #[test]
    fn restores_v1_manifest_and_rejects_invalid_archives() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = setup(tmp.path(), &[1; 32])?;
        let archive = tmp.path().join("backup");
        private::mkdir(&archive, true)?;
        let first = archive.join("ABCDE2.rr1");
        let head = archive.join("ABCDE2.rr1.head");
        private::write_new(&first, b"example")?;
        private::write_new(&head, b"1")?;
        private::write_new(&archive.join(MANIFEST),br#"{
           "files":{"ABCDE2.rr1":"50d858e0985ecc7f60418aaf0cc5ab587f42c2570a884095a9e8ccacd0f6545c",
                    "ABCDE2.rr1.head":"6b86b273ff34fce19d6b804eff5a3f5747ada4eaa22f1d49c01e52ddb7875b4b"},
           "format":"riverroom-room-backup-v1",
           "mac":"60879630cf0853d2f09b451b9e3584dd2a94419f60858828256331d77c757c2f"
        }"#)?;
        assert_eq!(run(&root, Action::Verify, &archive)?, 2);
        assert!(verify(&archive, &[2; 32], None).is_err());
        fs::write(&head, b"2")?;
        assert!(run(&root, Action::Restore, &archive).is_err());
        assert!(!root.join("state").exists());
        fs::write(&head, b"1")?;
        assert_eq!(run(&root, Action::Restore, &archive)?, 2);
        assert!(run(&root, Action::Restore, &archive).is_err());
        assert_eq!(fs::read(root.join("state/ABCDE2.rr1"))?, b"example");
        Ok(())
    }

    #[test]
    fn locks_match_server_and_copy_only_supported_files() -> io::Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = setup(tmp.path(), &[1; 32])?;
        let state = root.join("state");
        private::mkdir(&state, true)?;
        let archive = tmp.path().join("backup");
        private::write_new(&state.join(LOCK), b"")?;
        private::write_new(&state.join("ABCDEF.rr1.pending"), b"pending")?;
        let file = fs::File::open(state.join(LOCK))?;
        FileExt::try_lock_exclusive(&file)?;
        assert!(run(&root, Action::Create, &archive)
            .unwrap_err()
            .to_string()
            .contains("in use"));
        drop(file);
        assert_eq!(run(&root, Action::Create, &archive)?, 1);
        assert!(!archive.join(LOCK).exists());
        assert!(run(&root, Action::Create, &archive).is_err());
        assert!(run(&root, Action::Create, &root.join("subfolder")).is_err());
        private::write_new(&archive.join("ABCDEF.rr1.head"), b"unknown")?;
        assert!(run(&root, Action::Verify, &archive).is_err());
        assert!(size_limit("ABCDEFG.rr1").is_err() && size_limit("ABCDEF.rr1.key").is_err());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn permissions_and_links_fail_closed() -> io::Result<()> {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let tmp = tempfile::tempdir()?;
        let root = setup(tmp.path(), &[1; 32])?;
        let path = root.join("server/state.key");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644))?;
        assert!(private::state_key(&path).is_err());
        symlink(&path, root.join("link"))?;
        assert!(private::check(&root.join("link"), false).is_err());
        Ok(())
    }
}
