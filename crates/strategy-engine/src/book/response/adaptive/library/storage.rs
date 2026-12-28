//! Immutable public records. Publish a complete index last. A stopped build
//! can reuse only individually decoded records with the correct identity.
use super::*;
use std::time::Instant;

pub(super) struct Meta {
    pub(super) bytes: usize,
    pub(super) cells: usize,
    pub(super) sha256: String,
}

pub(super) fn read(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > limit as u64 {
        return Err("Unexpected strategy file or length".into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    File::open(path)
        .and_then(|f| f.take(limit as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    if bytes.len() != meta.len() as usize {
        return Err("Strategy file changed during read".into());
    }
    Ok(bytes)
}

fn publish(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension(format!(
        "{}.{}.tmp",
        std::process::id(),
        rand::random::<u64>()
    ));
    let mut file = File::create_new(&tmp).map_err(|e| e.to_string())?;
    let r = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(e) = r.and_then(|_| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(())
}

fn pack(id: Key, policy: &Fitted) -> Result<Vec<u8>, String> {
    let payload = codec::encode(policy)?;
    if payload.len() > MAX_BYTES - 72 {
        return Err("Preflop policy exceeds record limit".into());
    }
    let mut bytes = Vec::with_capacity(72 + payload.len());
    bytes.extend_from_slice(HEADER);
    bytes.extend_from_slice(&id);
    bytes.extend_from_slice(&Sha256::digest(&payload));
    bytes.extend_from_slice(&payload);
    Ok(bytes)
}

fn unpack(
    bytes: &[u8],
    id: Key,
    game: &Game<'_>,
    expected: Option<&Entry>,
) -> Result<(Fitted, Meta), String> {
    if bytes.len() <= 72
        || bytes.len() > MAX_BYTES
        || &bytes[..8] != HEADER
        || bytes[8..40] != id
        || bytes[40..72] != Sha256::digest(&bytes[72..])[..]
    {
        return Err("策略文件版本、局面或校验值错误".into());
    }
    let digest: Key = Sha256::digest(bytes).into();
    let sha256 = hex(&digest);
    if let Some(entry) = expected {
        if bytes.len() != entry.bytes
            || entry.sha256 != sha256
            || bytes.get(75..79) != Some(&(entry.cells as u32).to_le_bytes()[..])
        {
            return Err(format!("策略库数据与索引不符 · {}", entry.spot.id));
        }
    }
    let fit = codec::decode(&bytes[72..], game)?;
    let meta = Meta {
        bytes: bytes.len(),
        cells: fit.cells.len(),
        sha256,
    };
    Ok((fit, meta))
}

pub(super) fn read_policy(
    path: &Path,
    id: Key,
    game: &Game<'_>,
    expected: Option<&Entry>,
) -> Result<(Fitted, Meta), String> {
    unpack(
        &read(path, expected.map_or(MAX_BYTES, |e| e.bytes))?,
        id,
        game,
        expected,
    )
}

fn write_spot(dir: &Path, spot: Spot, pos: &Position) -> Result<(Entry, bool), String> {
    let id = pos.id;
    let game = pos.game()?;
    let key = hex(&id);
    let path = dir.join(format!("{key}.rrpf"));
    let reuse = path.try_exists().map_err(|e| e.to_string())?;
    let meta = if reuse {
        read_policy(&path, id, &game, None)?.1
    } else {
        let trained = game.train(TRAINING_SEED, STEPS)?;
        let bytes = pack(id, &trained)?;
        let (decoded, meta) = unpack(&bytes, id, &game, None)?;
        if codec::encode(&decoded)? != bytes[72..] {
            return Err("Policy round trip mismatch".into());
        }
        publish(&path, &bytes)?;
        meta
    };
    Ok((
        Entry {
            spot,
            key,
            bytes: meta.bytes,
            cells: meta.cells,
            sha256: meta.sha256,
        },
        reuse,
    ))
}

fn stats(entries: &[Entry], reused: usize, start: Instant) -> Value {
    let mut players = [0usize; 10];
    for e in entries {
        players[e.spot.request["players"].as_u64().unwrap() as usize] += 1;
    }
    json!({"version":VERSION,"model":MODEL,"count":entries.len(),
           "classes":entries.len()*CLASSES,"by_players_2_to_9":players[2..].to_vec(),
           "train_samples":DEALS,"training_seed":TRAINING_SEED,
           "response_cells":entries.iter().map(|e| e.cells as u64).sum::<u64>(),
           "bytes":entries.iter().map(|e| e.bytes as u64).sum::<u64>(),
           "reused":reused,"elapsed_ms":start.elapsed().as_millis()})
}

/// Build from a JSON array of public positions. Existing valid records are
/// read back instead of refit. An index may be extended, never truncated.
pub fn build(manifest: &Path, dir: &Path) -> Result<Value, String> {
    // MinGW resets x87 precision on the process entry thread. Train in
    // the same floating-point environment as the HTTP worker threads.
    std::thread::scope(|s| {
        std::thread::Builder::new()
            .spawn_scoped(s, || build_inner(manifest, dir))
            .map_err(|e| e.to_string())?
            .join()
            .map_err(|_| "Library worker stopped")?
    })
}

fn build_inner(manifest: &Path, dir: &Path) -> Result<Value, String> {
    let start = Instant::now();
    let spots: Vec<Spot> =
        serde_json::from_slice(&read(manifest, MAX_INDEX)?).map_err(|e| e.to_string())?;
    if spots.is_empty() || spots.len() > MAX_SPOTS {
        return Err("Invalid library size".into());
    }
    let mut ids = HashSet::new();
    let mut keys = HashSet::new();
    for spot in &spots {
        let pos = spot.position().map_err(|e| format!("{}: {e}", spot.id))?;
        if !ids.insert(spot.id.clone()) || !keys.insert(pos.id) {
            return Err(format!("Duplicate id or public menu: {}", spot.id));
        }
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(".build.lock"))
        .map_err(|e| e.to_string())?;
    fs2::FileExt::try_lock_exclusive(&lock)
        .map_err(|_| "Preflop library is already being built or locking is unsupported")?;
    let dest = dir.join("library.json");
    let existing = if dest.try_exists().map_err(|e| e.to_string())? {
        let active = open(dir, false)?;
        for (id, r) in &active.records {
            if !keys.contains(id)
                || !spots
                    .iter()
                    .any(|s| s.id == r.entry.spot.id && s.request == r.entry.spot.request)
            {
                return Err(
                    "Refusing to replace existing library positions. Choose a new directory".into(),
                );
            }
        }
        active.records
    } else {
        HashMap::new()
    };
    let count = spots.len();
    let mut entries = Vec::with_capacity(count);
    let mut reused = 0;
    for spot in spots {
        let now = Instant::now();
        let pos = spot.position()?;
        let tag = spot.id.clone();
        let (e, reuse) = write_spot(dir, spot, &pos).map_err(|msg| format!("{tag}: {msg}"))?;
        if existing
            .get(&pos.id)
            .is_some_and(|r| r.entry.sha256 != e.sha256 || r.entry.cells != e.cells)
        {
            return Err(format!("Record disagrees with published index: {tag}"));
        }
        reused += usize::from(reuse);
        eprintln!(
            "[{}/{}] {} {} cells={} bytes={} {} ms",
            entries.len() + 1,
            count,
            tag,
            if reuse { "reused" } else { "trained" },
            e.cells,
            e.bytes,
            now.elapsed().as_millis()
        );
        entries.push(e);
    }
    let idx = Index {
        version: VERSION,
        model: MODEL.to_owned(),
        training_seed: TRAINING_SEED,
        train_samples: DEALS,
        entries,
    };
    let bytes = serde_json::to_vec(&idx).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_INDEX {
        return Err("Index too large".into());
    }
    #[cfg(unix)]
    let folder = File::open(dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    folder.sync_all().map_err(|e| e.to_string())?;
    publish(&dest, &bytes)?;
    #[cfg(unix)]
    folder.sync_all().map_err(|e| e.to_string())?;
    Ok(stats(&idx.entries, reused, start))
}

/// Validate every menu, header, digest, response path and policy cell
/// without loading the entire policy corpus into memory.
pub fn verify(dir: &Path) -> Result<Value, String> {
    let start = Instant::now();
    let records = open(dir, true)?.records;
    let entries: Vec<_> = records.into_values().map(|r| r.entry).collect();
    Ok(stats(&entries, entries.len(), start))
}
