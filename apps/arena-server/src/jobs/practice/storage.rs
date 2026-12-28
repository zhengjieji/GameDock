//! Single-writer practice archive in a dedicated, trusted local directory.
//!
//! practice.rri = MAGIC || SHA256(json) || compact UTF-8 JSON index.
//! Each <32 lower hex>.rrcp is the original, immutable checkpoint. An
//! optional <id>.flop stores its independently hashed flop projection and
//! <id>.seek can index branches of that same checkpoint. Only
//! entry IDs from a validated index become paths. Neither a line nor the
//! caller's ID is used as a file name. Digests detect corruption, not a
//! malicious administrator who can rewrite both files.
//!
//! The index rename is the commit point. Its optional garbage ID names
//! exactly one unreferenced entry: before commit, the new upload; after
//! commit, the replaced/deleted version. A standalone garbage_seek names
//! only a new index being added to a live legacy entry. Recovery can repeat the unlink
//! without scanning or deleting any unrelated checkpoint. Up to 1,024 live
//! entries and 64 GiB of data, subject to the solver's per-file high-memory
//! cap and the current device's load cap. A mutation may temporarily need
//! one additional checkpoint, a 64 MiB flop projection, a 112 MiB branch index and
//! one extra copy of the 8 MiB bounded index.
use super::Entry;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const MAGIC: &[u8; 8] = b"RRPI\x01\r\n\x1a";
const INDEX: &str = "practice.rri";
const PENDING: &str = "practice.rri.pending";
const LOCK: &str = ".practice.lock";
const INDEX_LIMIT: usize = 8 << 20;
const FILE_LIMIT: usize = postflop_solver::checkpoint::HIGH_MAX_BYTES;
const FLOP_LIMIT: usize = 64 << 20;
const SEEK_LIMIT: usize = 112 << 20;
const TOTAL_LIMIT: u64 = 64 << 30;
const COUNT_LIMIT: usize = 1024;

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Attachment {
    bytes: usize,
    sha256: [u8; 32],
}

impl Attachment {
    fn new(bytes: &[u8]) -> Self {
        Self {
            bytes: bytes.len(),
            sha256: Sha256::digest(bytes).into(),
        }
    }

    fn read(&self, path: &Path, name: &str) -> Result<Vec<u8>, String> {
        if regular(path)? != Some(self.bytes as u64) {
            return Err(format!("题库{name}缺失或长度异常"));
        }
        let bytes = read_exact(path, self.bytes)?;
        if Sha256::digest(&bytes)[..] != self.sha256 {
            return Err(format!("题库{name}校验失败"));
        }
        Ok(bytes)
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Record {
    info: Entry,
    sha256: [u8; 32],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    flop: Option<Attachment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seek: Option<Attachment>,
}

impl Record {
    fn bytes(&self) -> u64 {
        self.info.bytes as u64
            + self.flop.as_ref().map_or(0, |f| f.bytes as u64)
            + self.seek.as_ref().map_or(0, |s| s.bytes as u64)
    }
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Index {
    records: Vec<Record>,
    garbage: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    garbage_flop: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    garbage_seek: Option<String>,
}

pub(super) struct Store {
    dir: PathBuf,
    _lock: File,
    index: Index,
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn validate(info: &Entry) -> bool {
    let mut cards = HashSet::new();
    valid_id(&info.entry)
        && info.line.starts_with("b2-")
        && (4..=2048).contains(&info.line.len())
        && info.line.bytes().all(|b| b.is_ascii_graphic() || b == b' ')
        && info.board.len() == 3
        && info.board.iter().all(|card| {
            let code = card.as_bytes();
            code.len() == 2
                && b"23456789TJQKA".contains(&code[0])
                && b"cdhs".contains(&code[1])
                && cards.insert(card)
        })
        && (1..=1326).contains(&info.oop)
        && (1..=1326).contains(&info.ip)
        && info.pot > 0
        && info.stack > 0
        && (1..=20_000).contains(&info.iterations)
        && (1..=FILE_LIMIT).contains(&info.bytes)
        && info.mean_gap_pct.is_finite()
        && info.mean_gap_pct >= 0.
}

impl Index {
    fn check(&self) -> Result<(), String> {
        if self.records.len() > COUNT_LIMIT {
            return Err("本机题库最多保存 1,024 道题，请先移除一些题目".into());
        }
        let mut ids = HashSet::new();
        let mut lines = HashSet::new();
        let mut total = 0u64;
        for record in &self.records {
            let Record {
                info, flop, seek, ..
            } = record;
            if !validate(info) || !ids.insert(&info.entry) || !lines.insert(&info.line) {
                return Err("本机题库索引含有不合法或重复的条目".into());
            }
            if let Some(copy) = flop {
                if !(1..=FLOP_LIMIT).contains(&copy.bytes) {
                    return Err("题库翻牌副本长度无效".into());
                }
            }
            if seek
                .as_ref()
                .is_some_and(|s| flop.is_none() || !(1..=SEEK_LIMIT).contains(&s.bytes))
            {
                return Err("题库分支索引长度无效或缺少翻牌副本".into());
            }
            total += record.bytes();
            if total > TOTAL_LIMIT {
                return Err("本机题库容量上限为 64 GiB，请先移除一些题目".into());
            }
        }
        if (self.garbage_flop && self.garbage.is_none())
            || self
                .garbage
                .as_ref()
                .is_some_and(|v| !valid_id(v) || ids.contains(v))
        {
            return Err("本机题库索引中的回收标记无效".into());
        }
        if let Some(id) = &self.garbage_seek {
            // A live entry may be named only while adding its first index.
            // Never authorize cleanup of a seek file referenced by a record.
            let valid = match &self.garbage {
                Some(retired) => retired == id && self.garbage_flop,
                None => self
                    .records
                    .iter()
                    .any(|r| &r.info.entry == id && r.flop.is_some() && r.seek.is_none()),
            };
            if !valid {
                return Err("题库分支索引的回收标记无效".into());
            }
        }
        Ok(())
    }

    fn read(dir: &Path) -> Result<Self, String> {
        let path = dir.join(INDEX);
        let len = regular(&path)?.ok_or("本机题库缺少索引")?;
        if !(41..=INDEX_LIMIT as u64).contains(&len) {
            return Err("本机题库索引长度无效".into());
        }
        let data = read_exact(&path, len as usize)?;
        if &data[..8] != MAGIC || data[8..40] != Sha256::digest(&data[40..])[..] {
            return Err("本机题库索引版本或校验值错误，请恢复备份".into());
        }
        let catalog: Self =
            serde_json::from_slice(&data[40..]).map_err(|_| "本机题库索引格式无效")?;
        catalog.check()?;
        Ok(catalog)
    }

    fn publish(&self, dir: &Path) -> Result<(), String> {
        self.check()?;
        let body = serde_json::to_vec(self).map_err(|_| "本机题库索引不能编码")?;
        if body.len() + 40 > INDEX_LIMIT {
            return Err("本机题库索引过大".into());
        }
        let temp = dir.join(PENDING);
        let mut out = private(&temp, true).map_err(disk)?;
        let result = (|| -> io::Result<()> {
            out.write_all(MAGIC)?;
            out.write_all(&Sha256::digest(&body))?;
            out.write_all(&body)?;
            out.sync_all()?;
            drop(out);
            fs::rename(&temp, dir.join(INDEX))
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result.map_err(disk)
    }
}

fn disk(e: io::Error) -> String {
    format!("本机题库读写失败。{e}")
}

fn regular(path: &Path) -> Result<Option<u64>, String> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => Ok(Some(m.len())),
        Ok(_) => Err("题库只允许普通文件".into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(disk(e)),
    }
}

fn private(path: &Path, new: bool) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .create_new(new);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn read_exact(path: &Path, len: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(len)
        .map_err(|_| "内存不足，无法读取本机题库")?;
    let mut f = File::open(path).map_err(disk)?;
    (&mut f)
        .take(len as u64)
        .read_to_end(&mut bytes)
        .map_err(disk)?;
    if bytes.len() != len || f.read(&mut [0u8; 1]).map_err(disk)? != 0 {
        return Err("题库文件在读取期间发生变化".into());
    }
    Ok(bytes)
}

fn unlink(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(disk(e)),
    }
}

impl Store {
    pub(super) fn open(dir: &Path) -> Result<Self, String> {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(dir).map_err(disk)?;
        if !fs::symlink_metadata(dir).map_err(disk)?.is_dir() {
            return Err("题库目录不能是符号链接".into());
        }
        let dir = fs::canonicalize(dir).map_err(disk)?;
        let path = dir.join(LOCK);
        regular(&path)?;
        let lock = private(&path, false).map_err(disk)?;
        fs2::FileExt::try_lock_exclusive(&lock)
            .map_err(|_| "题库已由其他进程打开或不支持独占锁")?;
        let index = if regular(&dir.join(INDEX))?.is_some() {
            Index::read(&dir)?
        } else {
            // Never silently reset a store that lost its index.
            for item in fs::read_dir(&dir).map_err(disk)? {
                let name = item.map_err(disk)?.file_name();
                if name != LOCK && name != PENDING {
                    return Err("题库索引缺失，请恢复备份或指定空目录".into());
                }
            }
            Index::default()
        };
        if regular(&dir.join(PENDING))?.is_some() {
            unlink(&dir.join(PENDING))?;
        }
        let mut store = Self {
            dir,
            _lock: lock,
            index,
        };
        if regular(&store.dir.join(INDEX))?.is_none() {
            store.index.publish(&store.dir)?;
            store.sync_dir()?;
        }
        store.reclaim()?;
        Ok(store)
    }

    fn sync_dir(&self) -> Result<(), String> {
        #[cfg(unix)]
        File::open(&self.dir)
            .and_then(|f| f.sync_all())
            .map_err(disk)?;
        Ok(())
    }

    fn blob(&self, id: &str) -> PathBuf {
        debug_assert!(valid_id(id));
        self.dir.join(format!("{id}.rrcp"))
    }

    fn copy_path(&self, id: &str) -> PathBuf {
        self.blob(id).with_extension("flop")
    }

    fn seek_path(&self, id: &str) -> PathBuf {
        self.blob(id).with_extension("seek")
    }

    fn replace(&mut self, index: Index) -> Result<(), String> {
        index.publish(&self.dir)?;
        self.index = index;
        self.sync_dir()
    }

    fn reclaim(&mut self) -> Result<(), String> {
        if self.index.garbage.is_none() && self.index.garbage_seek.is_none() {
            return Ok(());
        }
        // Sync the commit before removing the old version, and sync
        // the unlink before forgetting which file was retired.
        self.sync_dir()?;
        if let Some(id) = &self.index.garbage_seek {
            unlink(&self.seek_path(id))?;
        }
        if let Some(id) = &self.index.garbage {
            if self.index.garbage_flop {
                unlink(&self.copy_path(id))?;
            }
            unlink(&self.blob(id))?;
        }
        self.sync_dir()?;
        self.replace(Index {
            records: self.index.records.clone(),
            ..Index::default()
        })
    }

    fn retire(&self, index: &mut Index, i: usize) -> Result<(), String> {
        // Do not commit a pending cleanup of a directory. Missing, truncated
        // and otherwise corrupt files can still be replaced or removed.
        let old = index.records.remove(i);
        let id = old.info.entry;
        regular(&self.blob(&id))?;
        if old.flop.is_some() {
            regular(&self.copy_path(&id))?;
        }
        if old.seek.is_some() {
            regular(&self.seek_path(&id))?;
            index.garbage_seek = Some(id.clone());
        }
        index.garbage_flop = old.flop.is_some();
        index.garbage = Some(id);
        Ok(())
    }

    fn verify_index(&self) -> Result<(), String> {
        if Index::read(&self.dir)? != self.index {
            return Err("题库索引已被其他程序修改，请重新打开".into());
        }
        Ok(())
    }

    fn prepare(&mut self) -> Result<(), String> {
        self.verify_index()?;
        self.reclaim()
    }

    pub(super) fn entries(&self) -> Vec<Entry> {
        self.index.records.iter().map(|r| r.info.clone()).collect()
    }

    // Publish the intent before creating any files. With no new checkpoint
    // this is an upgrade and the old entry must remain live throughout.
    fn commit_files(
        &mut self,
        id: &str,
        data: Option<&[u8]>,
        flop: Option<&[u8]>,
        seek: Option<&[u8]>,
        next: Index,
    ) -> Result<(), String> {
        next.check()?;
        self.replace(Index {
            records: self.index.records.clone(),
            garbage: data.map(|_| id.to_owned()),
            garbage_flop: flop.is_some(),
            garbage_seek: seek.map(|_| id.to_owned()),
        })?;
        // Record ownership only after create_new succeeds. A competing
        // creation in an administrator's directory must not be unlinked.
        let mut owned = Index {
            records: self.index.records.clone(),
            ..Index::default()
        };
        let written = (|| -> io::Result<()> {
            if let Some(bytes) = data {
                let mut out = private(&self.blob(id), true)?;
                owned.garbage = Some(id.to_owned());
                out.write_all(bytes)?;
                out.sync_all()?;
            }
            if let Some(bytes) = flop {
                let mut out = private(&self.copy_path(id), true)?;
                owned.garbage_flop = true;
                out.write_all(bytes)?;
                out.sync_all()?;
            }
            if let Some(bytes) = seek {
                let mut out = private(&self.seek_path(id), true)?;
                owned.garbage_seek = Some(id.to_owned());
                out.write_all(bytes)?;
                out.sync_all()?;
            }
            Ok(())
        })()
        .map_err(disk);
        if let Err(e) = written.and_then(|_| self.sync_dir()) {
            if owned != self.index {
                self.replace(owned)?;
            }
            let _ = self.reclaim();
            return Err(e);
        }
        self.replace(next)?;
        // After publication the new entry is visible. A failed cleanup is
        // retried before the next mutation or the next process opens it.
        let _ = self.reclaim();
        Ok(())
    }

    pub(super) fn save(
        &mut self,
        entry: Entry,
        data: &[u8],
        flop: Option<&[u8]>,
        seek: Option<&[u8]>,
    ) -> Result<(), String> {
        if !validate(&entry) || data.len() != entry.bytes {
            return Err("题库条目信息或检查点长度无效".into());
        }
        self.prepare()?;
        let id = entry.entry.clone();
        if regular(&self.blob(&id))?.is_some()
            || regular(&self.copy_path(&id))?.is_some()
            || regular(&self.seek_path(&id))?.is_some()
            || self.index.records.iter().any(|r| r.info.entry == id)
        {
            return Err("题库条目标识已存在，未覆盖".into());
        }
        let mut next = self.index.clone();
        if let Some(i) = next.records.iter().position(|r| r.info.line == entry.line) {
            self.retire(&mut next, i)?;
        }
        // Prioritize checkpoint, then flop, then the optional branch index.
        let used = entry.bytes as u64 + next.records.iter().map(Record::bytes).sum::<u64>();
        let flop = flop.filter(|b| {
            (1..=FLOP_LIMIT).contains(&b.len()) && used + b.len() as u64 <= TOTAL_LIMIT
        });
        let seek = seek.filter(|b| {
            (1..=SEEK_LIMIT).contains(&b.len())
                && flop.is_some_and(|f| used + f.len() as u64 + b.len() as u64 <= TOTAL_LIMIT)
        });
        next.records.push(Record {
            info: entry,
            sha256: Sha256::digest(data).into(),
            flop: flop.map(Attachment::new),
            seek: seek.map(Attachment::new),
        });
        self.commit_files(&id, Some(data), flop, seek, next)
    }

    fn readable(&self, id: &str, max_bytes: usize) -> Result<&Record, String> {
        let record = self
            .index
            .records
            .iter()
            .find(|r| r.info.entry == id)
            .ok_or("未找到题库条目")?;
        let len = record.info.bytes;
        if len > max_bytes {
            return Err("这份题库检查点超过当前设备的读取上限".into());
        }
        self.verify_index()?;
        let path = self.blob(&record.info.entry);
        if regular(&path)? != Some(len as u64) {
            return Err("题库存档缺失或长度异常，可移除该题后重建".into());
        }
        Ok(record)
    }

    // Resumed work can outlive the original job. Check the disk version
    // before retiring it, without loading a second multi-GiB archive.
    pub(super) fn verify_source(&self, id: &str, max_bytes: usize) -> Result<(), String> {
        let record = self.readable(id, max_bytes)?;
        let id = &record.info.entry;
        let mut buffer = vec![0u8; 1 << 20];
        let mut verify = |path: PathBuf, len: usize, digest: &[u8; 32]| {
            if regular(&path)? != Some(len as u64) {
                return Err("原题文件缺失或长度异常，未更新".to_owned());
            }
            let mut file = File::open(path).map_err(disk)?;
            let mut hash = Sha256::new();
            let mut remaining = len;
            while remaining > 0 {
                let n = remaining.min(buffer.len());
                file.read_exact(&mut buffer[..n]).map_err(disk)?;
                hash.update(&buffer[..n]);
                remaining -= n;
            }
            if file.read(&mut [0u8; 1]).map_err(disk)? != 0 || hash.finalize()[..] != digest[..] {
                return Err("原题文件在打开后发生变化，未更新".to_owned());
            }
            Ok(())
        };
        verify(self.blob(id), record.info.bytes, &record.sha256)?;
        if let Some(copy) = &record.flop {
            verify(self.copy_path(id), copy.bytes, &copy.sha256)?;
        }
        if let Some(index) = &record.seek {
            verify(self.seek_path(id), index.bytes, &index.sha256)?;
        }
        Ok(())
    }

    // Only the projection is read and hashed on this fast path. Check the
    // checkpoint's length and device budget here, and its digest on load().
    pub(super) fn archive_hash(&self, id: &str, max_bytes: usize) -> Result<[u8; 32], String> {
        Ok(self.readable(id, max_bytes)?.sha256)
    }

    pub(super) fn flop(&self, id: &str, max_bytes: usize) -> Result<Option<Vec<u8>>, String> {
        let record = self.readable(id, max_bytes)?;
        let Some(copy) = &record.flop else {
            return Ok(None);
        };
        copy.read(&self.copy_path(&record.info.entry), "翻牌副本")
            .map(Some)
    }

    // Hash only the branch index here. The solver verifies the selected
    // checkpoint blocks while reading from this particular file handle.
    pub(super) fn seek(
        &self,
        id: &str,
        max_bytes: usize,
    ) -> Result<Option<(Vec<u8>, File)>, String> {
        let record = self.readable(id, max_bytes)?;
        let Some(index) = &record.seek else {
            return Ok(None);
        };
        let id = &record.info.entry;
        let bytes = index.read(&self.seek_path(id), "分支索引")?;
        let checkpoint = File::open(self.blob(id)).map_err(disk)?;
        let metadata = checkpoint.metadata().map_err(disk)?;
        if !metadata.is_file() || metadata.len() != record.info.bytes as u64 {
            return Err("题库存档在读取期间发生变化".into());
        }
        Ok(Some((bytes, checkpoint)))
    }

    // The builder supplies the checkpoint it indexed. Verify the full digest
    // before attaching any bytes to an existing entry, even on local upgrades.
    pub(super) fn install_seek(
        &mut self,
        id: &str,
        rrcp: &[u8],
        seek: &[u8],
    ) -> Result<(), String> {
        if !(1..=SEEK_LIMIT).contains(&seek.len()) {
            return Err("题库分支索引长度无效".into());
        }
        self.prepare()?;
        let mut next = self.index.clone();
        let record = next
            .records
            .iter_mut()
            .find(|r| r.info.entry == id)
            .ok_or("未找到题库条目")?;
        let id = record.info.entry.clone();
        if record.seek.is_some() || regular(&self.seek_path(&id))?.is_some() {
            return Err("题库分支索引已存在，未覆盖".into());
        }
        if self.flop(&id, FILE_LIMIT)?.is_none() {
            return Err("该题尚无翻牌副本，不能添加分支索引".into());
        }
        if rrcp.len() != record.info.bytes || Sha256::digest(rrcp)[..] != record.sha256 {
            return Err("用于生成分支索引的检查点与原存档不一致".into());
        }
        record.seek = Some(Attachment::new(seek));
        // The job may have been opened well before the requested upgrade.
        // Confirm even same-length changes on disk without allocating another
        // multi-GiB checkpoint. The input above has already passed SHA-256.
        const CHUNK: usize = 1 << 20;
        let mut file = File::open(self.blob(&id)).map_err(disk)?;
        let mut buffer = vec![0u8; CHUNK.min(rrcp.len())];
        for expected in rrcp.chunks(CHUNK) {
            let actual = &mut buffer[..expected.len()];
            file.read_exact(actual).map_err(disk)?;
            if actual != expected {
                return Err("磁盘上的检查点在打开后发生变化，未添加分支索引".into());
            }
        }
        if file.read(&mut [0u8; 1]).map_err(disk)? != 0 {
            return Err("磁盘上的检查点在打开后发生变化，未添加分支索引".into());
        }
        self.commit_files(&id, None, None, Some(seek), next)
    }

    pub(super) fn load(&self, id: &str, max_bytes: usize) -> Result<Vec<u8>, String> {
        let record = self.readable(id, max_bytes)?;
        let bytes = read_exact(&self.blob(&record.info.entry), record.info.bytes)?;
        if Sha256::digest(&bytes)[..] != record.sha256 {
            return Err("题库存档校验失败，可移除该题后重建".into());
        }
        Ok(bytes)
    }

    pub(super) fn remove(&mut self, id: &str) -> Result<(), String> {
        self.prepare()?;
        let mut next = self.index.clone();
        let i = next
            .records
            .iter()
            .position(|r| r.info.entry == id)
            .ok_or("未找到题库条目")?;
        self.retire(&mut next, i)?;
        self.replace(next)?;
        let _ = self.reclaim();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("pokerlab-practice-{:032x}", rand::random::<u128>()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn open(&self) -> Store {
            Store::open(&self.0).unwrap()
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            if let Ok(files) = fs::read_dir(&self.0) {
                for file in files.flatten() {
                    let _ = fs::remove_file(file.path());
                }
            }
            let _ = fs::remove_dir(&self.0);
        }
    }

    fn row(n: usize) -> Entry {
        Entry {
            entry: format!("{n:032x}"),
            line: format!("b2-{n}"),
            board: vec!["As".into(), "Kd".into(), "2h".into()],
            oop: 50,
            ip: 15,
            pot: 100,
            stack: 500,
            iterations: 250,
            bytes: 4,
            mean_gap_pct: 0.1234567890123456,
        }
    }

    fn record(n: usize) -> Record {
        Record {
            info: row(n),
            sha256: Sha256::digest(b"data").into(),
            flop: None,
            seek: None,
        }
    }

    #[test]
    fn seek_returns_the_verified_index_and_open_checkpoint() {
        let dir = Scratch::new();
        let mut s = dir.open();
        let id = row(1).entry;
        let path = s.seek_path(&id);
        s.save(row(1), b"data", Some(b"view"), Some(b"map"))
            .unwrap();
        drop(s);
        let mut s = dir.open();
        let (index, mut file) = s.seek(&id, 4).unwrap().unwrap();
        assert_eq!(index, b"map");
        let mut body = Vec::new();
        file.read_to_end(&mut body).unwrap();
        assert_eq!(body, b"data");
        drop(file);
        assert!(s.seek(&id, 3).is_err());
        assert!(s.seek("../escape", 4).is_err());
        fs::write(&path, b"bad").unwrap();
        assert!(s.seek(&id, 4).is_err());
        assert_eq!(s.flop(&id, 4).unwrap().unwrap(), b"view");
        assert_eq!(s.load(&id, 4).unwrap(), b"data");
        fs::write(&path, b"map").unwrap();
        fs::write(s.blob(&id), b"cut").unwrap();
        assert!(s.seek(&id, 4).is_err());
        fs::write(s.blob(&id), b"data").unwrap();
        fs::remove_file(&path).unwrap();
        assert!(s.seek(&id, 4).is_err());
        assert!(s.install_seek(&id, b"data", b"new").is_err());
        s.remove(&id).unwrap();
        assert!(!s.blob(&id).exists() && !s.copy_path(&id).exists());
    }

    #[test]
    fn upgrade_requires_matching_checkpoint_and_flop_and_never_overwrites() {
        let dir = Scratch::new();
        let mut s = dir.open();
        s.save(row(1), b"data", None, Some(b"map")).unwrap();
        assert!(s.seek(&row(1).entry, 4).unwrap().is_none());
        assert!(!s.seek_path(&row(1).entry).exists());
        assert!(s.install_seek(&row(1).entry, b"data", b"map").is_err());
        let id = row(2).entry;
        s.save(row(2), b"data", Some(b"view"), None).unwrap();
        let raw = fs::read(dir.0.join(INDEX)).unwrap();
        let json: serde_json::Value = serde_json::from_slice(&raw[40..]).unwrap();
        assert!(json.get("garbage_seek").is_none());
        assert!(json["records"][1].get("seek").is_none());
        drop(s);
        let mut s = dir.open();
        let path = s.seek_path(&id);
        assert!(s.seek(&id, 4).unwrap().is_none());
        assert!(s.install_seek("../escape", b"data", b"map").is_err());
        assert!(s.install_seek(&id, b"edit", b"map").is_err());
        assert!(s.install_seek(&id, b"data", b"").is_err());
        fs::write(s.copy_path(&id), b"edit").unwrap();
        assert!(s.install_seek(&id, b"data", b"map").is_err());
        fs::write(s.copy_path(&id), b"view").unwrap();
        assert!(!path.exists());
        fs::write(&path, b"foreign").unwrap();
        assert!(s.install_seek(&id, b"data", b"map").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"foreign");
        fs::remove_file(&path).unwrap();
        s.install_seek(&id, b"data", b"map").unwrap();
        assert!(s.install_seek(&id, b"data", b"new").is_err());
        drop(s);
        let mut s = dir.open();
        assert_eq!(s.entries(), vec![row(1), row(2)]);
        assert_eq!(s.seek(&id, 4).unwrap().unwrap().0, b"map");
        assert_eq!(s.load(&id, 4).unwrap(), b"data");
        assert_eq!(s.flop(&id, 4).unwrap().unwrap(), b"view");
        s.remove(&id).unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn upgrade_rejects_same_length_disk_changes_after_open() {
        let dir = Scratch::new();
        let mut s = dir.open();
        let data = vec![1u8; (1 << 20) + 17];
        let entry = Entry {
            bytes: data.len(),
            ..row(1)
        };
        let id = entry.entry.clone();
        s.save(entry.clone(), &data, Some(b"view"), None).unwrap();
        let opened = s.load(&id, data.len()).unwrap();
        let mut changed = data.clone();
        *changed.last_mut().unwrap() ^= 1;
        fs::write(s.blob(&id), &changed).unwrap();
        assert!(s.install_seek(&id, &opened, b"map").is_err());
        assert!(!s.seek_path(&id).exists());
        assert_eq!(s.entries(), vec![entry]);
        assert_eq!(fs::read(s.blob(&id)).unwrap(), changed);
        assert_eq!(s.flop(&id, data.len()).unwrap().unwrap(), b"view");
        fs::write(s.blob(&id), &data).unwrap();
        s.install_seek(&id, &opened, b"map").unwrap();
        assert_eq!(s.seek(&id, data.len()).unwrap().unwrap().0, b"map");
    }

    #[test]
    fn interrupted_upgrade_reclaims_only_the_partial_index() {
        let dir = Scratch::new();
        let mut s = dir.open();
        let id = row(1).entry;
        s.save(row(1), b"data", Some(b"view"), None).unwrap();
        let path = s.seek_path(&id);
        s.replace(Index {
            garbage_seek: Some(id.clone()),
            ..s.index.clone()
        })
        .unwrap();
        fs::write(&path, b"partial").unwrap();
        fs::write(dir.0.join(PENDING), b"incomplete").unwrap();
        drop(s);
        let mut s = dir.open();
        assert!(!path.exists());
        assert!(s.seek(&id, 4).unwrap().is_none());
        assert_eq!(s.load(&id, 4).unwrap(), b"data");
        assert_eq!(s.flop(&id, 4).unwrap().unwrap(), b"view");
        s.install_seek(&id, b"data", b"map").unwrap();
        let mut invalid = s.index.clone();
        invalid.garbage_seek = Some(id.clone());
        assert!(invalid.check().is_err());
        let other = Entry {
            line: row(1).line,
            ..row(2)
        };
        s.save(other, b"next", Some(b"new"), Some(b"newmap"))
            .unwrap();
        assert!(!path.exists());
        assert_eq!(s.seek(&row(2).entry, 4).unwrap().unwrap().0, b"newmap");
    }

    #[test]
    fn seek_counts_towards_quota_and_cannot_exist_without_flop() {
        let mut index = Index {
            records: (0..64).map(record).collect(),
            ..Index::default()
        };
        for r in &mut index.records {
            r.info.bytes = 1 << 30;
        }
        index.records[0].info.bytes -= 2;
        index.records[0].seek = Some(Attachment::new(b"x"));
        assert!(index.check().is_err());
        index.records[0].flop = Some(Attachment::new(b"v"));
        index.check().unwrap();
        index.records[0].seek = Some(Attachment::new(b"xx"));
        assert!(index.check().is_err());
        index.records.truncate(1);
        for bytes in [0, SEEK_LIMIT + 1] {
            index.records[0].seek = Some(Attachment {
                bytes,
                sha256: [0; 32],
            });
            assert!(index.check().is_err());
        }
        index.records[0].seek = None;
        index.garbage_seek = Some("../escape".into());
        assert!(index.check().is_err());
        index.garbage_seek = Some(row(1).entry);
        assert!(index.check().is_err());
        index.garbage = Some(row(2).entry);
        index.garbage_flop = true;
        assert!(index.check().is_err());
    }

    #[test]
    fn flop_copy_is_an_independent_digest_and_checks_checkpoint_size() {
        let dir = Scratch::new();
        let mut s = dir.open();
        let id = row(1).entry;
        let path = s.copy_path(&id);
        let blob = s.blob(&id);
        s.save(row(1), b"data", Some(b"view"), None).unwrap();
        drop(s);
        let mut s = dir.open();
        assert_eq!(s.flop(&id, 4).unwrap().unwrap(), b"view");
        assert!(s.flop(&id, 3).is_err());
        assert!(s.flop("../escape", 4).is_err());
        fs::write(&path, b"edit").unwrap();
        assert!(s.flop(&id, 4).is_err());
        assert_eq!(s.load(&id, 4).unwrap(), b"data");
        fs::write(&path, b"view").unwrap();
        fs::write(&blob, b"cut").unwrap();
        assert!(s.flop(&id, 4).is_err());
        fs::remove_file(&blob).unwrap();
        assert!(s.flop(&id, 4).is_err());
        s.remove(&id).unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn old_indexes_survive_upgrade_and_replacement_retires_only_owned_files() {
        let dir = Scratch::new();
        let mut s = dir.open();
        s.save(row(1), b"data", None, None).unwrap();
        let raw = fs::read(dir.0.join(INDEX)).unwrap();
        let json: serde_json::Value = serde_json::from_slice(&raw[40..]).unwrap();
        assert!(json.get("garbage_flop").is_none());
        assert!(json["records"][0].get("flop").is_none());
        let other = s.copy_path(&row(1).entry);
        fs::write(&other, b"external").unwrap();
        drop(s);
        let mut s = dir.open();
        assert_eq!(s.flop(&row(1).entry, 4).unwrap(), None);
        let replace = |n| Entry {
            line: row(1).line,
            ..row(n)
        };
        s.save(replace(2), b"more", Some(b"view"), None).unwrap();
        assert_eq!(fs::read(&other).unwrap(), b"external");
        s.save(replace(3), b"last", Some(b"new"), None).unwrap();
        assert!(!s.copy_path(&row(2).entry).exists());
        assert!(!s.blob(&row(2).entry).exists());
        assert_eq!(s.flop(&row(3).entry, 4).unwrap().unwrap(), b"new");
        fs::remove_file(s.copy_path(&row(3).entry)).unwrap();
        assert!(s.flop(&row(3).entry, 4).is_err());
        s.remove(&row(3).entry).unwrap();
        let foreign = s.copy_path(&row(4).entry);
        fs::write(&foreign, b"old").unwrap();
        assert!(s.save(row(4), b"data", Some(b"new"), None).is_err());
        assert_eq!(fs::read(foreign).unwrap(), b"old");
    }

    #[test]
    fn exclusive_store_replaces_one_line_and_never_overwrites_ids() {
        let dir = Scratch::new();
        let mut s = dir.open();
        assert!(Store::open(&dir.0).is_err());
        let a = row(1);
        let b = row(2);
        let c = Entry {
            line: a.line.clone(),
            ..row(3)
        };
        s.save(a.clone(), b"orig", None, None).unwrap();
        assert!(s.save(a.clone(), b"edit", None, None).is_err());
        assert!(s.load(&a.entry, 3).is_err());
        assert_eq!(s.load(&a.entry, 4).unwrap(), b"orig");
        s.save(b.clone(), b"next", None, None).unwrap();
        s.save(c.clone(), b"best", None, None).unwrap();
        assert!(!s.blob(&a.entry).exists());
        assert!(s.remove(&a.entry).is_err());
        assert!(s.remove("../practice.rri").is_err());
        assert!(s.load("../practice.rri", 4).is_err());
        let other = s.blob(&row(4).entry);
        fs::write(&other, b"other").unwrap();
        assert!(s.save(row(4), b"data", None, None).is_err());
        drop(s);
        let mut s = dir.open();
        assert_eq!(s.entries(), vec![b.clone(), c.clone()]);
        assert_eq!(s.load(&c.entry, 4).unwrap(), b"best");
        s.remove(&c.entry).unwrap();
        assert!(!s.blob(&c.entry).exists());
        drop(s);
        assert_eq!(dir.open().entries(), vec![b]);
        assert_eq!(fs::read(other).unwrap(), b"other");
    }

    #[test]
    fn failed_replacement_does_not_publish_or_leak_a_checkpoint() {
        let dir = Scratch::new();
        let mut s = dir.open();
        s.save(row(1), b"orig", None, None).unwrap();
        let replacement = Entry {
            line: row(1).line,
            ..row(2)
        };
        assert!(s
            .save(replacement.clone(), b"wrong length", None, None)
            .is_err());
        let pending = dir.0.join(PENDING);
        fs::write(&pending, b"reserved").unwrap();
        assert!(s.save(replacement, b"new!", None, None).is_err());
        assert_eq!(fs::read(&pending).unwrap(), b"reserved");
        assert_eq!(s.load(&row(1).entry, 4).unwrap(), b"orig");
        assert!(!s.blob(&row(2).entry).exists());
        drop(s);
        assert_eq!(dir.open().entries(), vec![row(1)]);
        assert!(!pending.exists());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_cannot_substitute_an_external_checkpoint() {
        let dir = Scratch::new();
        let other = Scratch::new();
        let mut s = dir.open();
        s.save(row(1), b"data", None, None).unwrap();
        let foreign = other.0.join("original");
        fs::write(&foreign, b"data").unwrap();
        let path = s.blob(&row(1).entry);
        fs::remove_file(&path).unwrap();
        std::os::unix::fs::symlink(&foreign, path).unwrap();
        assert!(s.load(&row(1).entry, 4).is_err());
        assert!(s.remove(&row(1).entry).is_err());
        assert_eq!(fs::read(foreign).unwrap(), b"data");
    }

    #[test]
    fn damaged_checkpoints_can_be_deleted_or_rebuilt_independently() {
        let dir = Scratch::new();
        let mut s = dir.open();
        for n in 1..=4 {
            s.save(row(n), b"data", None, None).unwrap();
        }
        fs::write(s.blob(&row(1).entry), b"edit").unwrap();
        fs::write(s.blob(&row(2).entry), b"cut").unwrap();
        fs::remove_file(s.blob(&row(3).entry)).unwrap();
        drop(s);
        let mut s = dir.open();
        for n in 1..=3 {
            assert!(s.load(&row(n).entry, 4).is_err());
        }
        s.save(
            Entry {
                line: row(1).line,
                ..row(5)
            },
            b"good",
            None,
            None,
        )
        .unwrap();
        s.remove(&row(2).entry).unwrap();
        s.remove(&row(3).entry).unwrap();
        assert_eq!(s.load(&row(4).entry, 4).unwrap(), b"data");
        assert_eq!(s.load(&row(5).entry, 4).unwrap(), b"good");
    }

    #[test]
    fn restart_recovers_both_sides_of_index_commit() {
        let dir = Scratch::new();
        let mut s = dir.open();
        s.save(row(1), b"orig", Some(b"view"), Some(b"map"))
            .unwrap();
        let old = s.blob(&row(1).entry);
        let new = s.blob(&row(2).entry);
        let old_copy = s.copy_path(&row(1).entry);
        let new_copy = s.copy_path(&row(2).entry);
        let old_seek = s.seek_path(&row(1).entry);
        let new_seek = s.seek_path(&row(2).entry);
        let pending = dir.0.join(PENDING);
        // Interrupted upload plus an incomplete final index write.
        s.replace(Index {
            records: s.index.records.clone(),
            garbage: Some(row(2).entry),
            garbage_flop: true,
            garbage_seek: Some(row(2).entry),
        })
        .unwrap();
        fs::write(&new, b"par").unwrap();
        fs::write(&new_copy, b"cut").unwrap();
        fs::write(&new_seek, b"partial").unwrap();
        fs::write(&pending, b"partial").unwrap();
        drop(s);
        let mut s = dir.open();
        assert_eq!(s.load(&row(1).entry, 4).unwrap(), b"orig");
        assert_eq!(s.flop(&row(1).entry, 4).unwrap().unwrap(), b"view");
        assert_eq!(s.seek(&row(1).entry, 4).unwrap().unwrap().0, b"map");
        assert!(!new_seek.exists());
        assert!(!new.exists() && !pending.exists() && !new_copy.exists());
        // Published replacement whose old file has not yet been unlinked.
        fs::write(&new, b"data").unwrap();
        let mut replacement = record(2);
        replacement.info.line = row(1).line;
        s.replace(Index {
            records: vec![replacement],
            garbage: Some(row(1).entry),
            garbage_flop: true,
            garbage_seek: Some(row(1).entry),
        })
        .unwrap();
        drop(s);
        let s = dir.open();
        assert_eq!(s.load(&row(2).entry, 4).unwrap(), b"data");
        assert!(!old.exists() && !old_copy.exists() && !old_seek.exists());
        assert!(s.index.garbage.is_none());
    }

    #[test]
    fn corrupt_or_missing_index_cannot_mutate_or_silently_reset_library() {
        let dir = Scratch::new();
        let mut s = dir.open();
        s.save(row(1), b"data", None, None).unwrap();
        let path = dir.0.join(INDEX);
        let blob = s.blob(&row(1).entry);
        let original = fs::read(&path).unwrap();
        let mut invalid = original.clone();
        invalid[8] ^= 1;
        fs::write(&path, invalid).unwrap();
        assert!(s.load(&row(1).entry, 4).is_err());
        assert!(s.remove(&row(1).entry).is_err());
        drop(s);
        assert!(Store::open(&dir.0).is_err());
        let mut wrong_version = original.clone();
        wrong_version[4] = 2;
        fs::write(&path, wrong_version).unwrap();
        assert!(Store::open(&dir.0).is_err());
        // Even a valid digest must not authorize deleting a live ID.
        let malformed = Index {
            records: vec![record(1)],
            garbage: Some(row(1).entry),
            garbage_flop: false,
            garbage_seek: None,
        };
        let body = serde_json::to_vec(&malformed).unwrap();
        let mut bytes = MAGIC.to_vec();
        bytes.extend_from_slice(&Sha256::digest(&body));
        bytes.extend(body);
        fs::write(&path, bytes).unwrap();
        assert!(Store::open(&dir.0).is_err());
        fs::remove_file(&path).unwrap();
        assert!(Store::open(&dir.0).is_err());
        assert_eq!(fs::read(blob).unwrap(), b"data");
        fs::write(path, original).unwrap();
        assert_eq!(dir.open().load(&row(1).entry, 4).unwrap(), b"data");
    }

    #[test]
    fn index_rejects_unsafe_names_duplicate_keys_and_overflow_without_large_allocations() {
        let mut index = Index {
            records: vec![record(1), record(2)],
            garbage: Some("../escape".into()),
            garbage_flop: false,
            garbage_seek: None,
        };
        assert!(index.check().is_err());
        index.garbage = None;
        for invalid in [
            Entry {
                entry: "../escape".into(),
                ..row(2)
            },
            Entry {
                entry: "A".repeat(32),
                ..row(2)
            },
            Entry {
                entry: row(1).entry,
                ..row(2)
            },
            Entry {
                line: row(1).line,
                ..row(2)
            },
            Entry {
                line: "b2-x".repeat(513),
                ..row(2)
            },
            Entry {
                bytes: FILE_LIMIT + 1,
                ..row(2)
            },
            Entry {
                board: vec!["As".into(); 3],
                ..row(2)
            },
            Entry { ip: 1327, ..row(2) },
            Entry {
                mean_gap_pct: f64::NAN,
                ..row(2)
            },
        ] {
            index.records[1].info = invalid;
            assert!(index.check().is_err());
        }
        index.records = (0..COUNT_LIMIT).map(record).collect();
        index.check().unwrap();
        index.records.push(record(COUNT_LIMIT));
        assert!(index.check().is_err());
        index.records.truncate(64);
        for r in &mut index.records {
            r.info.bytes = 1 << 30;
        }
        index.check().unwrap();
        index.records[0].flop = Some(Attachment {
            bytes: 1,
            sha256: [0; 32],
        });
        assert!(index.check().is_err());
        index.records[0].flop = None;
        index.records.push(record(64));
        assert!(index.check().is_err());
        index.records.truncate(1);
        index.records[0].flop = Some(Attachment {
            bytes: FLOP_LIMIT + 1,
            sha256: [0; 32],
        });
        assert!(index.check().is_err());
    }
}
