//! Optional single-writer room store. The private deck and hand history
//! are encrypted together. Never decode a partially written snapshot.
use super::*;
use chacha20poly1305::{
    aead::{Aead, Payload},
    KeyInit, XChaCha20Poly1305, XNonce,
};
use fs2::FileExt;
use rand::RngCore;
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
};

const MAX_BYTES: u64 = 32 * 1024 * 1024;

// A receipt is the public 24-byte nonce of the committed, authenticated
// ciphertext. It is checked against that ciphertext before any room is served.
// The v2 AAD also prevents a missing receipt from looking like an old v1 room.
#[derive(Default)]
struct Files {
    snapshot: bool,
    pending: bool,
    receipt: bool,
    staging: bool,
    retiring: bool,
}

struct Recovery {
    code: String,
    promote: bool,
    discard_pending: bool,
    discard_staging: bool,
    remove: bool,
}

pub struct Store {
    path: PathBuf,
    _lock: File,
    cipher: XChaCha20Poly1305,
    secured: bool,
    failed: AtomicBool,
}
fn damaged() -> io::Error {
    io::Error::other(
        "Unable to authenticate room snapshot. Check state key, account mode and storage.",
    )
}
fn private_file(path: &Path, new: bool) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true).write(true).create(true).create_new(new);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}
fn valid(code: &str) -> bool {
    code.len() == 6
        && code
            .bytes()
            .all(|b| b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains(&b))
}
impl Store {
    pub fn open(access: &auth::Access) -> io::Result<Option<Self>> {
        let path = env::var_os("POKERLAB_STATE");
        let key_file = env::var_os("POKERLAB_STATE_KEY_FILE");
        if key_file.is_none() && path.is_none() {
            return Ok(None);
        }
        let config = || {
            io::Error::other(
                "Set both POKERLAB_STATE and POKERLAB_STATE_KEY_FILE (64 hex characters)",
            )
        };
        let path = PathBuf::from(path.filter(|p| !p.is_empty()).ok_or_else(config)?);
        let key = fs::read_to_string(key_file.ok_or_else(config)?)?;
        let raw = auth::decode_hex(key.trim()).ok_or_else(config)?;
        if raw == [0; 32] {
            return Err(config());
        }
        if access.uses_login_key(key.trim()) {
            return Err(io::Error::other("Use a separate key for room storage"));
        }
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path)?;
        // Both generations of the store must take the same writer lock.
        let lock = private_file(&path.join(".riverroom.lock"), false)?;
        FileExt::try_lock_exclusive(&lock)
            .map_err(|_| io::Error::other("State directory already locked or unsupported"))?;
        Ok(Some(Self {
            path,
            _lock: lock,
            cipher: XChaCha20Poly1305::new((&raw).into()),
            secured: access.required(),
            failed: AtomicBool::new(false),
        }))
    }

    fn aad(&self, code: &str, version: u8) -> String {
        // This prefix is part of the authenticated on-disk format.
        format!("riverroom/room/v{version}/{}/{code}", self.secured)
    }
    fn file(&self, code: &str) -> PathBuf {
        self.path.join(format!("{code}.rr1"))
    }
    fn sync(&self) -> io::Result<()> {
        #[cfg(unix)]
        File::open(&self.path)?.sync_all()?;
        Ok(())
    }

    fn inventory(&self) -> io::Result<HashMap<String, Files>> {
        let mut entries = HashMap::<String, Files>::new();
        for entry in fs::read_dir(&self.path)? {
            let file = entry?;
            let name = file.file_name();
            let Some(name) = name.to_str() else { continue };
            let Some((code, suffix)) = name.split_once('.') else {
                continue;
            };
            let field = match suffix {
                "rr1" => &mut entries.entry(code.into()).or_default().snapshot,
                "rr1.pending" => &mut entries.entry(code.into()).or_default().pending,
                "rr1.head" => &mut entries.entry(code.into()).or_default().receipt,
                "rr1.head.pending" => &mut entries.entry(code.into()).or_default().staging,
                "rr1.retiring" => &mut entries.entry(code.into()).or_default().retiring,
                _ if name.ends_with(".rr1") => return Err(damaged()),
                _ => continue,
            };
            if !valid(code) || !file.file_type()?.is_file() || *field {
                return Err(damaged());
            }
            *field = true;
        }
        Ok(entries)
    }

    fn read_limited(path: &Path, max: u64) -> io::Result<Vec<u8>> {
        if fs::metadata(path)?.len() > max {
            return Err(damaged());
        }
        fs::read(path)
    }

    fn decode(&self, code: &str, version: u8, contents: &[u8]) -> io::Result<Room> {
        if contents.len() < 24 + 16 {
            return Err(damaged());
        }
        let (nonce, data) = contents.split_at(24);
        let msg = self
            .cipher
            .decrypt(
                XNonce::from_slice(nonce),
                Payload {
                    msg: data,
                    aad: self.aad(code, version).as_bytes(),
                },
            )
            .map_err(|_| damaged())?;
        let room: Room = serde_json::from_slice(&msg).map_err(|_| damaged())?;
        if room.code() != code {
            return Err(damaged());
        }
        Ok(room)
    }

    fn recover(&self, code: &str, files: &Files) -> io::Result<(Option<Room>, bool)> {
        let path = self.file(code);
        if files.retiring && (files.receipt || files.pending || files.staging) {
            return Err(damaged());
        }
        if !files.snapshot && !files.receipt {
            // Staging a new room or removing a room never exposes a partial hand.
            return Ok((None, false));
        }
        let contents = if files.snapshot {
            Self::read_limited(&path, MAX_BYTES)?
        } else {
            Vec::new()
        };
        if !files.receipt && !files.retiring {
            return Ok((Some(self.decode(code, 1, &contents)?), false));
        }
        let ext = if files.retiring {
            "rr1.retiring"
        } else {
            "rr1.head"
        };
        let expected = Self::read_limited(&path.with_extension(ext), 24)?;
        if expected.len() != 24 {
            return Err(damaged());
        }
        if contents.starts_with(&expected) {
            return Ok((Some(self.decode(code, 2, &contents)?), false));
        }
        if files.pending {
            let data = Self::read_limited(&path.with_extension("rr1.pending"), MAX_BYTES)?;
            if data.starts_with(&expected) {
                return Ok((Some(self.decode(code, 2, &data)?), true));
            }
        }
        Err(damaged())
    }

    pub fn restore(&self) -> io::Result<Vec<Room>> {
        let mut rooms = Vec::new();
        let mut plan = Vec::new();
        // Authenticate *all* rooms before cleaning up or promoting any files.
        // A failed startup with the wrong key or a mixed backup is read-only.
        for (code, files) in self.inventory()? {
            let (room, promote) = self.recover(&code, &files)?;
            let mut remove = files.retiring;
            if let Some(room) = room {
                remove |= room.expired() && !room.unacked();
                if !remove {
                    rooms.push(room);
                }
            }
            plan.push(Recovery {
                code,
                promote,
                discard_pending: files.pending && !promote,
                discard_staging: files.staging,
                remove,
            });
        }
        if rooms.len() > 256 {
            return Err(io::Error::other("Room count exceeds server limit"));
        }
        for item in plan {
            let path = self.file(&item.code);
            if item.promote {
                fs::rename(path.with_extension("rr1.pending"), &path)?;
                self.sync()?;
            } else if item.discard_pending {
                fs::remove_file(path.with_extension("rr1.pending"))?;
            }
            if item.discard_staging {
                fs::remove_file(path.with_extension("rr1.head.pending"))?;
            }
            if item.remove {
                self.retire(&path)?;
            }
        }
        self.sync()?;
        Ok(rooms)
    }

    fn retire(&self, path: &Path) -> io::Result<()> {
        // The rename commits removal. A restart must finish it, including
        // when the wall clock has moved back and the old hand looks recent.
        let retiring = path.with_extension("rr1.retiring");
        match fs::rename(path.with_extension("rr1.head"), &retiring) {
            Ok(()) => self.sync()?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
        for file in [path, &retiring] {
            match fs::remove_file(file) {
                Ok(()) => self.sync()?,
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }
    fn write(&self, room: &Room) -> io::Result<()> {
        let path = self.file(room.code());
        if room.expired() && !room.unacked() {
            return self.retire(&path);
        }
        let data = serde_json::to_vec(room)?;
        if data.len() + 40 > MAX_BYTES as usize {
            return Err(io::Error::other("Room snapshot over size limit"));
        }
        let mut nonce = [0; 24];
        OsRng.fill_bytes(&mut nonce);
        let sealed = self
            .cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &data,
                    aad: self.aad(room.code(), 2).as_bytes(),
                },
            )
            .map_err(|_| damaged())?;
        let tmp = path.with_extension("rr1.pending");
        let mut out = private_file(&tmp, true)?;
        out.write_all(&nonce)?;
        out.write_all(&sealed)?;
        out.sync_all()?;
        drop(out);
        // First make the new bytes durable, then atomically select their
        // generation, and only then replace the previous snapshot. A crash
        // after receipt publication is recoverable from the pending file.
        let staging = path.with_extension("rr1.head.pending");
        let mut head = private_file(&staging, true)?;
        head.write_all(&nonce)?;
        head.sync_all()?;
        drop(head);
        self.sync()?;
        fs::rename(staging, path.with_extension("rr1.head"))?;
        self.sync()?;
        fs::rename(tmp, path)?;
        self.sync()
    }
    pub fn ready(&self) -> Result<(), Failure> {
        if self.failed.load(Ordering::Acquire) {
            return Err(unavailable());
        }
        Ok(())
    }
    pub fn commit(&self, room: &Room) -> Result<(), Failure> {
        self.ready()?;
        if let Err(e) = self.write(room) {
            // Even a post-rename sync error is ambiguous. Stop accepting
            // mutations until restart instead of reverting and charging twice.
            self.failed.store(true, Ordering::Release);
            eprintln!(
                "Room persistence stopped ({:?}). Check storage and restart.",
                e.kind()
            );
            return Err(unavailable());
        }
        Ok(())
    }
}
