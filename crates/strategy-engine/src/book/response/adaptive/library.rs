//! Read-only library of independently trained public preflop policies.
//! The public manifest enumerates practice spots, never holes or EV answers.
//! Only the offline builder writes. Load an exact fit on first use, then let
//! the existing single-flight cache share it between hands and range views.
use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::OnceLock,
};

mod codec;
mod storage;
pub use storage::{build, verify};

const VERSION: u32 = 1;
// Change this identifier when a change affects the training rules, randomness,
// public game, postflop prior or adjustment. The portable format has its own version.
const MODEL: &str = "riverroom-nlhe-adaptive-v27-r2";
const TRAINING_SEED: u64 = 42;
const DEALS: usize = LANES * STEPS;
const MAX_SPOTS: usize = 16384;
const MAX_INDEX: usize = 48 << 20;
const MAX_BYTES: usize = (64 << 20) + 72;
const HEADER: &[u8; 8] = b"RRPF\0\0\0\x01";
static LIBRARY: OnceLock<Library> = OnceLock::new();

type Key = [u8; 32];

fn key(prefix: &[u8], options: &[Play], seed: u64) -> Key {
    let mut h = Sha256::new();
    h.update(HEADER);
    h.update(MODEL.as_bytes());
    h.update((DEALS as u64).to_le_bytes());
    h.update(seed.to_le_bytes());
    h.update((prefix.len() as u64).to_le_bytes());
    h.update(prefix);
    for p in options {
        match p {
            Play::Fold => h.update(b"f"),
            Play::Check => h.update(b"x"),
            Play::Call => h.update(b"c"),
            Play::Jam => h.update(b"j"),
            Play::Raise(to) => {
                h.update(b"r");
                h.update(to.to_le_bytes());
            }
        }
    }
    h.finalize().into()
}

fn hex(bytes: &Key) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(64);
    for b in bytes {
        write!(out, "{b:02x}").unwrap();
    }
    out
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
struct Spot {
    id: String,
    name: String,
    request: Value,
}

impl Spot {
    fn validate(&self) -> Result<(), String> {
        if self.id.is_empty()
            || self.id.len() > 64
            || !self
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            || self.name.trim().is_empty()
            || self.name.chars().count() > 80
            || self.name.chars().any(char::is_control)
        {
            return Err("Invalid public strategy name or id".into());
        }
        let fields = self
            .request
            .as_object()
            .ok_or("Expected a public preflop request")?;
        if fields.keys().any(|f| {
            !matches!(
                f.as_str(),
                "players" | "sb" | "bb" | "ante" | "buy_in" | "stacks" | "history" | "include_to"
            )
        }) {
            return Err(
                "Only public stakes, stacks, actions and a sizing belong in a preflop library"
                    .into(),
            );
        }
        Ok(())
    }

    fn position(&self) -> Result<Position, String> {
        use crate::book::{drill, prepare, Request};
        self.validate()?;
        let mut q = self.request.clone();
        // A synthetic holding lets us reuse the exact drill menu. Neither
        // the lookup identity nor counterfactual training uses this holding.
        q["hero"] = json!("AsKd");
        let info = drill::run(&q)?;
        q.as_object_mut().unwrap().remove("include_to");
        let request: Request = serde_json::from_value(q).map_err(|e| e.to_string())?;
        let prepared = prepare(&request)?;
        let actor = prepared.actor;
        let hand = drill::study_hand(request, &prepared)?;
        let choices = aliases::Aliases::new(
            &hand,
            actor,
            info["choices"].as_array().ok_or("Missing menu")?,
        )?
        .choices;
        let mut options: Vec<_> = choices.iter().map(Play::parse).collect::<Result<_, _>>()?;
        options.sort_unstable();
        let id = key(
            &hand.public_preflop_key().ok_or("Missing public line")?,
            &options,
            TRAINING_SEED,
        );
        Ok(Position {
            hand,
            actor,
            choices,
            id,
            actors: prepared.actors,
            pot: info["position"]["pot"].as_u64().ok_or("Missing pot")?,
        })
    }
}

struct Position {
    hand: Hand,
    actor: usize,
    actors: Vec<usize>,
    pot: u64,
    choices: Vec<Value>,
    id: Key,
}

impl Position {
    fn game(&self) -> Result<Game<'_>, String> {
        Game::new(&self.hand, self.actor, &self.choices)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    spot: Spot,
    key: String,
    bytes: usize,
    cells: usize,
    sha256: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Index {
    version: u32,
    model: String,
    training_seed: u64,
    train_samples: usize,
    entries: Vec<Entry>,
}

struct Library {
    records: HashMap<Key, Record>,
    catalog: Value,
}

pub(super) struct Record {
    path: PathBuf,
    key: Key,
    entry: Entry,
}

impl Record {
    pub(super) fn load(&self, game: &Game<'_>) -> Result<Fitted, String> {
        Ok(storage::read_policy(&self.path, self.key, game, Some(&self.entry))?.0)
    }
}

fn open(dir: &Path, deep: bool) -> Result<Library, String> {
    let index: Index =
        serde_json::from_slice(&storage::read(&dir.join("library.json"), MAX_INDEX)?)
            .map_err(|e| format!("Invalid preflop library index: {e}"))?;
    if index.version != VERSION
        || index.model != MODEL
        || index.training_seed != TRAINING_SEED
        || index.train_samples != DEALS
        || index.entries.is_empty()
        || index.entries.len() > MAX_SPOTS
    {
        return Err("Incompatible or empty preflop library".into());
    }
    let mut ids = HashSet::new();
    let mut records = HashMap::new();
    let mut entries = Vec::new();
    for entry in index.entries {
        let pos = entry.spot.position()?;
        let k = pos.id;
        if entry.key != hex(&k)
            || entry.cells > 1 << 20
            || entry.bytes < 79 + CLASSES * 44 + 2 * entry.cells
            || entry.bytes > MAX_BYTES
            || entry.sha256.len() != 64
            || !entry
                .sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || !ids.insert(entry.spot.id.clone())
            || records.contains_key(&k)
        {
            return Err(format!(
                "Invalid or duplicate library record: {}",
                entry.spot.id
            ));
        }
        let path = dir.join(format!("{}.rrpf", entry.key));
        let metadata =
            fs::symlink_metadata(&path).map_err(|e| format!("{}: {e}", entry.spot.id))?;
        if !metadata.is_file() || metadata.len() != entry.bytes as u64 {
            return Err(format!("Wrong library record size: {}", entry.spot.id));
        }
        let mut public = serde_json::to_value(&entry.spot).map_err(|e| e.to_string())?;
        public["actor"] = json!(pos.actor);
        public["actors"] = json!(pos.actors);
        public["pot"] = json!(pos.pot);
        entries.push(public);
        let record = Record {
            path,
            key: k,
            entry,
        };
        if deep {
            record.load(&pos.game()?)?;
        }
        records.insert(k, record);
    }
    Ok(Library {
        records,
        catalog: summary(&entries),
    })
}

fn summary(entries: &[Value]) -> Value {
    json!({"version":VERSION,"training_seed":TRAINING_SEED,"train_samples":DEALS,
         "count":entries.len(),"entries":entries})
}

/// Call once at startup, before executing any studies. The directory and the
/// manifest must come from a trusted offline build, never a browser upload.
pub fn configure(dir: &Path) -> Result<usize, String> {
    let library = open(dir, false)?;
    let count = library.records.len();
    LIBRARY
        .set(library)
        .map_err(|_| "Preflop library already configured")?;
    Ok(count)
}

pub(crate) fn catalog(input: &Value) -> Result<Value, String> {
    if input != &json!({}) {
        return Err("查询翻前策略库应提交空对象".into());
    }
    Ok(LIBRARY
        .get()
        .map_or_else(|| summary(&[]), |l| l.catalog.clone()))
}

pub(super) fn find(prefix: &[u8], options: &[Play], seed: u64) -> Option<&'static Record> {
    if seed != TRAINING_SEED {
        return None;
    }
    LIBRARY.get()?.records.get(&key(prefix, options, seed))
}
