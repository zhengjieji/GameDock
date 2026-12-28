//! Direct reads from the stored members of an operator-installed ZIP64.
//! The ZIP comment points to streets.json. No paths are extracted. The
//! directory is checked against the compiled exercises, never a client key.
//! The indexed solver reader checks branch digests and the checkpoint header.
use super::*;
use std::{
    collections::HashMap,
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::Path as FilePath,
};

const MAGIC: &[u8; 8] = b"RRST\x01\r\n\x1a";
const FOOTER: usize = 56;
const INVALID: &str = "无效的多街训练包，请核对版本和文件完整性";
const MISSING: &str = "没有为这道内置题安装后续牌街";
static INSTALLED: OnceLock<Library> = OnceLock::new();

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Span {
    offset: u64,
    length: u64,
    sha256: String,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    entry: String,
    projection: String,
    seek: Span,
    rrcp: Span,
}

struct Library {
    file: Mutex<File>,
    entries: HashMap<String, Item>,
}

impl Library {
    fn open(path: &FilePath) -> Result<Self, String> {
        let mut file = File::open(path).map_err(|e| format!("无法打开多街训练包: {e}"))?;
        let meta = file.metadata().map_err(|_| INVALID)?;
        let size = meta.len();
        if !meta.is_file() || !(128..=(65_u64 << 30)).contains(&size) {
            return Err(INVALID.into());
        }
        let mut signature = [0u8; 4];
        let mut end = [0u8; FOOTER + 22];
        file.read_exact(&mut signature).map_err(|_| INVALID)?;
        file.seek(SeekFrom::End(-(end.len() as i64)))
            .and_then(|_| file.read_exact(&mut end))
            .map_err(|_| INVALID)?;
        if signature != *b"PK\x03\x04"
            || &end[..4] != b"PK\x05\x06"
            || &end[20..22] != (FOOTER as u16).to_le_bytes().as_slice()
            || &end[22..30] != MAGIC
        {
            return Err(INVALID.into());
        }
        let start = u64::from_le_bytes(end[30..38].try_into().unwrap());
        let len = u64::from_le_bytes(end[38..46].try_into().unwrap());
        if !(1..=256 * 1024).contains(&len)
            || start
                .checked_add(len)
                .is_none_or(|n| n > size - end.len() as u64)
        {
            return Err(INVALID.into());
        }
        let mut body = vec![0; len as usize];
        file.seek(SeekFrom::Start(start))
            .and_then(|_| file.read_exact(&mut body))
            .map_err(|_| INVALID)?;
        if Sha256::digest(&body)[..] != end[46..] {
            return Err(INVALID.into());
        }
        let items: Vec<Item> = serde_json::from_slice(&body).map_err(|_| INVALID)?;
        let known = catalog().map_err(|_| INVALID)?;
        if items.is_empty() || items.len() > known.len() {
            return Err(INVALID.into());
        }
        let mut entries = HashMap::new();
        let mut prior = 4;
        for item in items {
            let row = known
                .iter()
                .find(|r| r.info.entry == item.entry)
                .ok_or(INVALID)?;
            let vectors = row.vectors.as_ref().ok_or(INVALID)?;
            let hash: String = vectors.archive.iter().map(|b| format!("{b:02x}")).collect();
            if item.projection != row.sha256
                || item.rrcp.sha256 != hash
                || entries.contains_key(&item.entry)
            {
                return Err(INVALID.into());
            }
            for (span, limit) in [
                (&item.seek, 112 << 20),
                (
                    &item.rrcp,
                    postflop_solver::checkpoint::max_bytes_for(Profile::Workstation) as u64,
                ),
            ] {
                let stop = span.offset.checked_add(span.length).ok_or(INVALID)?;
                if span.offset < prior
                    || stop > start
                    || !(1..=limit).contains(&span.length)
                    || span.sha256.len() != 64
                    || !span.sha256.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    return Err(INVALID.into());
                }
                prior = stop;
            }
            entries.insert(item.entry.clone(), item);
        }
        Ok(Self {
            file: Mutex::new(file),
            entries,
        })
    }
}

// Cloned File handles can share their seek cursor. Lock each seek/read pair
// only, so independent deals may be decoded concurrently on all three OSes.
struct Member<'a> {
    file: &'a Mutex<File>,
    span: &'a Span,
    pos: u64,
}

impl<'a> Member<'a> {
    fn new(file: &'a Mutex<File>, span: &'a Span) -> Self {
        Self { file, span, pos: 0 }
    }
}

impl Read for Member<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = (self.span.length - self.pos).min(buf.len() as u64) as usize;
        if count == 0 {
            return Ok(0);
        }
        let mut file = self.file.lock().map_err(|_| io::Error::other(INVALID))?;
        file.seek(SeekFrom::Start(self.span.offset + self.pos))?;
        let n = file.read(&mut buf[..count])?;
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for Member<'_> {
    fn seek(&mut self, offset: SeekFrom) -> io::Result<u64> {
        let pos = match offset {
            SeekFrom::Start(n) => Some(n),
            SeekFrom::Current(n) => self.pos.checked_add_signed(n),
            SeekFrom::End(n) => self.span.length.checked_add_signed(n),
        };
        self.pos = pos
            .filter(|n| *n <= self.span.length)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, INVALID))?;
        Ok(self.pos)
    }
}

pub fn install_streets(path: &FilePath) -> Result<(), String> {
    if usize::BITS < 64 {
        return Err("多街训练包需要 64 位程序".into());
    }
    let library = Library::open(path)?;
    INSTALLED
        .set(library)
        .map_err(|_| "多街训练包已加载".to_owned())
}

pub(super) fn bytes(id: &str) -> Option<u64> {
    Some(INSTALLED.get()?.entries.get(id)?.rrcp.length)
}

pub async fn pack_view(Input(input): Input<Open>) -> Reply {
    pack_read(input, None).await
}

pub async fn pack_sweep(
    State(svc): State<Directory>,
    headers: HeaderMap,
    Input(input): Input<sweep::PracticeSweep>,
) -> Reply {
    let (input, report) = Open::report(input)?;
    let response = pack_read(input, Some(report)).await?;
    svc.auth.recheck(auth::session(&headers))?;
    Ok(response)
}

async fn pack_read(input: Open, report: Option<sweep::Report>) -> Reply {
    static QUEUE: Semaphore = Semaphore::const_new(12);
    static READERS: Semaphore = Semaphore::const_new(2);
    let Open::Saved {
        entry,
        line,
        runout,
    } = input
    else {
        return Err(bad("只接受题目编号、路线和后续公共牌"));
    };
    let row = catalog()?
        .iter()
        .find(|r| r.info.entry == entry)
        .ok_or_else(|| err(StatusCode::NOT_FOUND, MISSING))?;
    if row.info.line != line {
        return Err(invalid("题目和原行动路线不匹配".into()));
    }
    checkpoints::validate_line(&runout)?;
    if (runout.is_empty() && report.is_none())
        || runout
            .iter()
            .enumerate()
            .any(|(i, c)| row.info.board.contains(c) || runout[..i].contains(c))
    {
        return Err(bad("请选择一张或两张不重复的后续公共牌"));
    }
    let archive = INSTALLED
        .get()
        .ok_or_else(|| err(StatusCode::NOT_FOUND, MISSING))?;
    let item = archive
        .entries
        .get(&entry)
        .ok_or_else(|| err(StatusCode::NOT_FOUND, MISSING))?;
    let ticket = QUEUE
        .try_acquire()
        .map_err(|_| err(StatusCode::TOO_MANY_REQUESTS, "读取训练包的请求过多"))?;
    let reader = READERS.acquire().await.map_err(|_| unavailable())?;
    tokio::task::spawn_blocking(move || {
        let _held = (ticket, reader);
        let Json(mut original) = projection(row, row.data)?;
        let mut request = original["request"].take();
        request
            .as_object_mut()
            .ok_or_else(damaged)?
            .remove("save_checkpoint");
        let mut index = vec![0u8; item.seek.length as usize];
        Member::new(&archive.file, &item.seek)
            .read_exact(&mut index)
            .map_err(|_| damaged())?;
        if digest(&index) != item.seek.sha256 {
            return Err(damaged());
        }
        let indexed = Indexed {
            source: Source::Pack,
            index,
            bytes: item.rrcp.length,
            report,
        };
        indexed.read(
            Member::new(&archive.file, &item.rrcp),
            request,
            &original["result"],
            runout,
        )
    })
    .await
    .map_err(|_| unavailable())?
}
