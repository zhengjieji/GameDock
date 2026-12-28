//! Portable, versioned, lossless snapshots of the strategy accumulators.
//! No process addresses, GPU buffers, paths or platform-sized integers occur
//! in the binary payload. See docs/SOLVER.md for checkpoint usage.
use super::{
    cuda::Trainer,
    tree::{Cell, Node},
    Algorithm, Config, Profile,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

mod columns;
mod index;
use columns::Columns;
pub use index::Index;
use index::Recording;

// Even a completely incompressible tree can be written with v1 at
// 17 bytes per cell, plus a 14-byte record for each decision.
pub const MAX_BYTES: usize = 100 * 1024 * 1024;
const MAX_META: usize = 512 * 1024;
const _: () = assert!(17 * super::tree::MAX_CELLS + 14 * 110_000 + MAX_META + 16 <= MAX_BYTES);
pub const LARGE_MAX_BYTES: usize = 3456 * 1024 * 1024;
#[cfg(target_pointer_width = "64")]
pub const HIGH_MAX_BYTES: usize = 10 * 1024 * 1024 * 1024;
#[cfg(not(target_pointer_width = "64"))]
pub const HIGH_MAX_BYTES: usize = LARGE_MAX_BYTES;
const _: () = assert!(
    17 * super::tree::HIGH_MAX_CELLS + 14 * super::tree::max_nodes(true) + MAX_META + 16
        <= HIGH_MAX_BYTES
);
const _: () = assert!(
    17 * super::tree::LARGE_MAX_CELLS + 14 * super::tree::max_nodes(true) + MAX_META + 16
        <= LARGE_MAX_BYTES
);
pub const fn max_bytes(large: bool) -> usize {
    if large {
        LARGE_MAX_BYTES
    } else {
        MAX_BYTES
    }
}
pub const fn max_bytes_for(profile: Profile) -> usize {
    match profile {
        Profile::Standard => MAX_BYTES,
        Profile::Workstation => LARGE_MAX_BYTES,
        Profile::HighMemory => HIGH_MAX_BYTES,
    }
}
const COMPACT: &[u8; 8] = b"RRCP\x02\r\n\x1a";
const MAGIC: &[u8; 8] = b"RRCP\x01\r\n\x1a";
const INVALID: &str = "Invalid or damaged checkpoint";
const MISMATCH: &str = "Checkpoint configuration or tree does not match";
const TOO_LARGE: &str = "Checkpoint exceeds configured capacity or metadata exceeds 512 KiB";
type Result<T> = std::result::Result<T, String>;

// IEEE CRC-32 guards against accidental corruption, not hostile modification.
const CRC_TABLE: [u32; 256] = {
    let mut table = [0; 256];
    let mut i = 0;
    while i < 256 {
        let mut v = i as u32;
        let mut bit = 0;
        while bit < 8 {
            v = if v & 1 == 1 {
                0xedb88320 ^ (v >> 1)
            } else {
                v >> 1
            };
            bit += 1;
        }
        table[i] = v;
        i += 1;
    }
    table
};
// Eight independent table reads per word. This is the same IEEE CRC-32
// used by v1, but avoids a serial dependency for each byte of large trees.
const SLICES: [[u32; 256]; 8] = {
    let mut tables = [CRC_TABLE; 8];
    let mut n = 1;
    while n < 8 {
        let mut i = 0;
        while i < 256 {
            let word = tables[n - 1][i];
            tables[n][i] = CRC_TABLE[word as u8 as usize] ^ (word >> 8);
            i += 1;
        }
        n += 1;
    }
    tables
};
fn checksum(bytes: &[u8]) -> u32 {
    let mut crc = !0u32;
    let mut words = bytes.chunks_exact(8);
    for word in words.by_ref() {
        let b = (u64::from_le_bytes(word.try_into().unwrap()) ^ crc as u64).to_le_bytes();
        crc = SLICES[7][b[0] as usize]
            ^ SLICES[6][b[1] as usize]
            ^ SLICES[5][b[2] as usize]
            ^ SLICES[4][b[3] as usize]
            ^ SLICES[3][b[4] as usize]
            ^ SLICES[2][b[5] as usize]
            ^ SLICES[1][b[6] as usize]
            ^ SLICES[0][b[7] as usize];
    }
    for &b in words.remainder() {
        crc = CRC_TABLE[(crc as u8 ^ b) as usize] ^ (crc >> 8);
    }
    !crc
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Metadata {
    input: Value,
    request: Option<Value>,
    iterations: usize,
    nodes: usize,
    goal_met: bool,
    // Exact IEEE bits avoid decimal round-off in historical measurements.
    samples: Vec<(usize, u64)>,
}

/// A temporary view of a fully completed iteration. Only encoding incurs a
/// host transfer on GPU iterations that did not already evaluate the gap.
pub struct Frame<'a> {
    pub(super) browsing: Option<super::view::Encoded>,
    pub(super) profile: Profile,
    pub(super) cell_count: usize,
    pub(super) input: &'a Value,
    pub(super) root: &'a mut Node,
    pub(super) gpu: Option<&'a mut Trainer>,
    pub(super) iterations: usize,
    pub(super) node_count: usize,
    pub(super) curve: &'a [Value],
    pub(super) goal_met: bool,
    pub(super) scheduled: bool,
    pub finished: bool,
}

impl Frame<'_> {
    pub fn encode(&mut self) -> Result<Vec<u8>> {
        self.encode_request(self.input)
    }
    /// Attach the pre-canonicalization request for clients that rename suits.
    /// The effective solver input is saved separately and checked on restore.
    pub fn encode_request(&mut self, request: &Value) -> Result<Vec<u8>> {
        self.encode_inner(request, false).map(|(data, _)| data)
    }

    pub(crate) fn encode_indexed(&mut self, request: &Value) -> Result<(Vec<u8>, Option<Index>)> {
        self.encode_inner(request, true)
    }

    fn encode_inner(&mut self, request: &Value, indexed: bool) -> Result<(Vec<u8>, Option<Index>)> {
        if let Some(gpu) = self.gpu.as_mut() {
            gpu.sync(self.root)?;
        }
        let mut samples = Vec::new();
        for sample in self.curve {
            let n = sample["iterations"].as_u64().ok_or(INVALID)? as usize;
            // A terminal-only sample would not occur in an uninterrupted run.
            if self.scheduled || n != self.iterations {
                samples.push((n, sample["gap"].as_f64().ok_or(INVALID)?.to_bits()));
            }
        }
        let meta = serde_json::to_vec(&Metadata {
            input: self.input.clone(),
            request: (self.input != request).then(|| request.clone()),
            iterations: self.iterations,
            nodes: self.node_count,
            goal_met: self.goal_met,
            samples,
        })
        .map_err(|e| e.to_string())?;
        if meta.len() > MAX_META {
            return Err(TOO_LARGE.into());
        }
        let capacity = max_bytes_for(self.profile);
        // Avoid geometric growth across the 4/8 GiB boundaries. V2 stores
        // at most two tagged f64s per cell. Its bound also covers the v1
        // fallback. Leave room for one last oversized row before fallback.
        let mut out = Vec::new();
        let bytes = if self.cell_count > 6_000_000 {
            (self.cell_count as u64 * 18 + self.node_count as u64 * 14 + meta.len() as u64 + 16)
                .min(capacity as u64 + 18 * 11 * 1326 + 16) as usize
        } else {
            meta.len() + 4096
        };
        out.try_reserve_exact(bytes)
            .map_err(|_| "Insufficient host memory for checkpoint")?;
        out.extend(COMPACT);
        out.extend((meta.len() as u32).to_le_bytes());
        out.extend(meta);
        let start = out.len();
        let mut columns = Columns::new();
        let config = indexed
            .then(|| Config::deserialize(self.input).ok())
            .flatten();
        let mut recording = config
            .as_ref()
            .and_then(|cfg| Recording::new(self.root, cfg, self.iterations, self.profile));
        let compact = self.root.walk_mut(&mut |node| {
            Recording::before(&mut recording, node, out.len(), Some(&mut columns));
            columns.encode(node, &mut out);
            if out.len() + 4 > capacity {
                return Err(TOO_LARGE.to_string());
            }
            Ok(())
        });
        if compact.is_err() {
            // A long run of identical (regret,sum) pairs can be smaller in
            // RRCP v1. Do not lose the ability to save such a tree.
            out.truncate(start);
            out[..8].copy_from_slice(MAGIC);
            drop(recording);
            recording = config
                .as_ref()
                .and_then(|cfg| Recording::new(self.root, cfg, self.iterations, self.profile));
            self.root.walk_mut(&mut |node| {
                Recording::before(&mut recording, node, out.len(), None);
                write_node(node, &mut out, capacity)
            })?;
        }
        out.extend(checksum(&out).to_le_bytes());
        out.shrink_to_fit();
        let index = recording.and_then(|r| r.finish(&out, compact.is_ok().then_some(&mut columns)));
        Ok((out, index))
    }
}

fn fields(c: &Cell) -> (u64, u64) {
    (c.regret.to_bits(), c.sum.to_bits())
}
fn write_node(node: &Node, out: &mut Vec<u8>, capacity: usize) -> Result<()> {
    for n in [node.id, node.board, node.cells.len()] {
        out.extend((n as u32).to_le_bytes());
    }
    out.push(node.actor as u8);
    out.push(node.actions.len() as u8);
    let mut cells = node.cells.as_slice();
    while let Some(first) = cells.first() {
        let pair = fields(first);
        let count = cells
            .iter()
            .take(64)
            .take_while(|c| fields(c) == pair)
            .count();
        let tag = (count as u8 - 1) | (u8::from(pair.0 != 0) << 6) | (u8::from(pair.1 != 0) << 7);
        out.push(tag);
        for word in [pair.0, pair.1] {
            if word != 0 {
                out.extend(word.to_le_bytes());
            }
        }
        cells = &cells[count..];
    }
    if out.len() + 4 > capacity {
        return Err(TOO_LARGE.into());
    }
    Ok(())
}

struct Reader<'a> {
    bytes: &'a [u8],
    cells: usize,
    max_cells: usize,
    compact: Option<Columns>,
    hands: [usize; 2],
}
impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (head, rest) = self.bytes.split_at_checked(n).ok_or(INVALID)?;
        self.bytes = rest;
        Ok(head)
    }
    fn integer(&mut self) -> Result<usize> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()) as usize)
    }
    fn number(&mut self, stored: bool) -> Result<f64> {
        if !stored {
            return Ok(0.0);
        }
        let value = f64::from_le_bytes(self.take(8)?.try_into().unwrap());
        if !value.is_finite() {
            return Err(INVALID.into());
        }
        Ok(value)
    }
    fn read_node(&mut self, id: usize, mut node: Option<&mut Node>, limits: &Limits) -> Result<()> {
        let (board, count, actor, k) = if self.compact.is_some() {
            let header = self.take(3)?;
            let board = u16::from_le_bytes([header[0], header[1]]) as usize;
            let actor = (header[2] >> 7) as usize;
            let k = (header[2] & 127) as usize;
            (board, self.hands[actor] * k, actor, k)
        } else {
            if self.integer()? != id {
                return Err(INVALID.into());
            }
            (
                self.integer()?,
                self.integer()?,
                self.take(1)?[0] as usize,
                self.take(1)?[0] as usize,
            )
        };
        if actor > 1
            || board >= 2402
            || !(1..=11).contains(&k)
            || count != self.hands[actor] * k
            || count == 0
            || count > 1326 * k
            || !count.is_multiple_of(k)
        {
            return Err(INVALID.into());
        }
        self.cells += count;
        if self.cells > self.max_cells {
            return Err(INVALID.into());
        }
        if let Some(n) = &node {
            if id != n.id
                || board != n.board
                || count != n.cells.len()
                || actor != n.actor
                || k != n.actions.len()
            {
                return Err(MISMATCH.into());
            }
        }
        if let Some(compact) = self.compact.as_mut() {
            let decoded = compact.decode(&mut self.bytes, count)?;
            for (i, c) in decoded.iter().enumerate() {
                if c.regret < limits.min_regret
                    || c.regret > limits.max_regret
                    || c.sum < 0.
                    || c.sum > limits.max_sum
                {
                    return Err(INVALID.into());
                }
                if let Some(n) = node.as_deref_mut() {
                    if n.locked.get(i / k) == Some(&true) && (c.regret != 0.0 || c.sum != 0.0) {
                        return Err(MISMATCH.into());
                    }
                    n.cells[i] = c.clone();
                }
            }
            return Ok(());
        }
        let mut pos = 0;
        while pos < count {
            let tag = self.take(1)?[0];
            let end = pos + 1 + usize::from(tag & 63);
            let regret = self.number(tag & 64 != 0)?;
            let sum = self.number(tag & 128 != 0)?;
            if end > count
                || regret < limits.min_regret
                || regret > limits.max_regret
                || sum < 0.0
                || sum > limits.max_sum
            {
                return Err(INVALID.into());
            }
            if let Some(n) = node.as_deref_mut() {
                for i in pos..end {
                    if n.locked.get(i / k) == Some(&true) && (regret != 0.0 || sum != 0.0) {
                        return Err(MISMATCH.into());
                    }
                    n.cells[i].regret = regret;
                    n.cells[i].sum = sum;
                }
            }
            pos = end;
        }
        Ok(())
    }
}

struct Limits {
    min_regret: f64,
    max_regret: f64,
    max_sum: f64,
}
impl Limits {
    fn new(cfg: &Config, iterations: usize) -> Self {
        let t = iterations as f64;
        let max_regret = t * (cfg.pot + 2 * cfg.stack) as f64 * 1.000001;
        let linear = t * (t + 1.0) / 2.0;
        match cfg.algorithm {
            Algorithm::CfrPlus => Self {
                min_regret: 0.,
                max_regret,
                max_sum: linear * 1.000001,
            },
            Algorithm::Dcfr => Self {
                min_regret: -max_regret,
                max_regret,
                max_sum: linear * (2.0 * t + 1.0) / 3.0 * 1.000001,
            },
        }
    }
}

pub(crate) fn validate_initial(cfg: &Config, cells: &[Cell]) -> bool {
    let bounds = Limits::new(cfg, cfg.iterations);
    cells.iter().all(|c| {
        (bounds.min_regret..=bounds.max_regret).contains(&c.regret)
            && (0.0..=bounds.max_sum).contains(&c.sum)
    })
}

pub(super) struct Saved<'a> {
    file: &'a [u8],
    meta: Metadata,
    reader: Reader<'a>,
    limits: Limits,
}
impl<'a> Saved<'a> {
    pub(super) fn input(&self) -> &Value {
        &self.meta.input
    }
    pub(super) fn decode(data: &'a [u8], profile: Profile) -> Result<Self> {
        if data.len() > max_bytes_for(profile)
            || data.len() < 16
            || !(data.starts_with(MAGIC) || data.starts_with(COMPACT))
        {
            return Err(INVALID.into());
        }
        let file = data;
        let (data, tail) = data.split_at(data.len() - 4);
        if checksum(data) != u32::from_le_bytes(tail.try_into().unwrap()) {
            return Err("Checkpoint checksum mismatch".into());
        }
        let mut reader = Reader {
            bytes: &data[8..],
            cells: 0,
            max_cells: super::tree::MAX_CELLS,
            hands: [0; 2],
            compact: data.starts_with(COMPACT).then(Columns::new),
        };
        let len = reader.integer()?;
        if len > MAX_META {
            return Err(TOO_LARGE.into());
        }
        let meta: Metadata = serde_json::from_slice(reader.take(len)?).map_err(|_| INVALID)?;
        if !meta.input.is_object() {
            return Err(INVALID.into());
        }
        let cfg = Config::deserialize(&meta.input).map_err(|e| e.to_string())?;
        cfg.validate()?;
        if cfg.large_tree && profile == Profile::Standard {
            return Err("Large tree requires workstation mode".into());
        }
        if cfg.large_tree {
            reader.max_cells = if profile == Profile::HighMemory {
                super::tree::HIGH_MAX_CELLS
            } else {
                super::tree::LARGE_MAX_CELLS
            };
        } else if data.len() + 4 > MAX_BYTES {
            return Err(TOO_LARGE.into());
        }
        reader.hands = [cfg.oop.len(), cfg.ip.len()];
        let completed = meta.iterations;
        if !(1..=cfg.iterations).contains(&completed)
            || !(1..=super::tree::max_nodes(cfg.large_tree)).contains(&meta.nodes)
            || meta.request.as_ref().is_some_and(|r| !r.is_object())
            || (meta.goal_met && (cfg.target_gap.is_none() || !cfg.scheduled(completed)))
        {
            return Err(INVALID.into());
        }
        let mut samples = meta.samples.iter();
        if cfg.collect_curve {
            for n in (25..=completed).step_by(25).filter(|&n| cfg.scheduled(n)) {
                let &(step, bits) = samples.next().ok_or(INVALID)?;
                let gap = f64::from_bits(bits);
                if step != n
                    || !gap.is_finite()
                    || gap < 0.0
                    || (cfg.target_gap.is_some_and(|g| gap <= g)
                        != (n == completed && meta.goal_met))
                {
                    return Err(INVALID.into());
                }
            }
        }
        if samples.next().is_some() {
            return Err(INVALID.into());
        }
        Ok(Self {
            file,
            meta,
            reader,
            limits: Limits::new(&cfg, completed),
        })
    }

    pub(super) fn parse(data: &'a [u8], input: &Value, profile: Profile) -> Result<(Self, Value)> {
        let saved = Self::decode(data, profile)?;
        if input["iterations"].as_u64().unwrap_or_default() <= saved.completed() as u64 {
            return Err("New iteration limit must exceed completed iterations".into());
        }
        // Accumulators and the iteration schedule are device independent.
        // Tightening an existing goal preserves the schedule (every 25
        // iterations) and every earlier sample. Adding a goal where none
        // existed would change that schedule and cannot be replayed.
        let mut request = saved.meta.input.clone();
        request["iterations"] = input["iterations"].clone();
        let tightened = request.get("target_gap") != input.get("target_gap");
        if tightened {
            let (Some(old), Some(new)) =
                (request["target_gap"].as_f64(), input["target_gap"].as_f64())
            else {
                return Err(MISMATCH.into());
            };
            if !new.is_finite() || new < 0.0 || new >= old {
                return Err(
                    "The new target_gap must be nonnegative and below the saved target".into(),
                );
            }
            if saved
                .meta
                .samples
                .iter()
                .any(|&(_, bits)| f64::from_bits(bits) <= new)
            {
                return Err("Checkpoint already reached the requested target".into());
            }
            request["target_gap"] = input["target_gap"].clone();
        }
        // Compare every other key verbatim, including omitted defaults. An
        // omitted backend inherits the saved selector, also on the next save.
        let inherited = if let Some(backend) = input.get("backend") {
            request["backend"] = backend.clone();
            None
        } else {
            request.as_object_mut().ok_or(INVALID)?.remove("backend")
        };
        if &request != input {
            return Err(MISMATCH.into());
        }
        if let Some(backend) = inherited {
            request["backend"] = backend;
        }
        if saved.meta.goal_met && !tightened {
            return Err("Checkpoint already reached the requested target".into());
        }
        Ok((saved, request))
    }
    pub(super) fn completed(&self) -> usize {
        self.meta.iterations
    }
    pub(super) fn unrecorded_goal(&self) -> Option<f64> {
        if self.meta.goal_met && self.meta.samples.is_empty() {
            self.meta.input["target_gap"].as_f64()
        } else {
            None
        }
    }
    pub(super) fn restore(self, root: &mut Node, cfg: &Config) -> Result<Vec<Value>> {
        self.restore_inner(root, cfg, None).map(|(curve, _)| curve)
    }

    pub(super) fn restore_indexed(
        self,
        root: &mut Node,
        cfg: &Config,
    ) -> Result<(Vec<Value>, Option<Index>)> {
        let recording = Recording::new(root, cfg, self.completed(), cfg.profile());
        self.restore_inner(root, cfg, recording)
    }

    fn restore_inner(
        mut self,
        root: &mut Node,
        cfg: &Config,
        mut recording: Option<Recording>,
    ) -> Result<(Vec<Value>, Option<Index>)> {
        let mut index = 0;
        root.walk_mut(&mut |node| {
            let offset = self.file.len() - 4 - self.reader.bytes.len();
            Recording::before(&mut recording, node, offset, self.reader.compact.as_mut());
            self.reader.read_node(index, Some(node), &self.limits)?;
            index += 1;
            Ok(())
        })?;
        if index != self.meta.nodes || !self.reader.bytes.is_empty() {
            return Err(MISMATCH.into());
        }
        let branches = recording.and_then(|r| r.finish(self.file, self.reader.compact.as_mut()));
        let curve = self
            .meta
            .samples
            .into_iter()
            .map(|(n, bits)| {
                let gap = f64::from_bits(bits);
                json!({"iterations":n,"gap":gap,"mean_gap_pct":50.0*gap/cfg.pot as f64})
            })
            .collect();
        Ok((curve, branches))
    }
}

/// The original (display) request and effective solver input can differ by a
/// suit permutation. A caller attaching a display request must validate it.
pub struct Info {
    pub request: Value,
    pub input: Value,
    pub iterations: usize,
    pub goal_met: bool,
}
pub fn inspect(bytes: &[u8]) -> Result<Info> {
    inspect_with_limits(bytes, false)
}
pub fn inspect_with_limits(bytes: &[u8], workstation: bool) -> Result<Info> {
    inspect_with_profile(bytes, workstation.into())
}

/// Inspect a request for admission to an asynchronous open job. Checks the
/// checksum of the entire file and validates metadata. This does not verify
/// the nodes. Do not serve or resume the archive until open_with_view has
/// matched every row to the actual betting tree and checked the end of file.
pub fn open_metadata(bytes: &[u8], profile: Profile) -> Result<Info> {
    Ok(Saved::decode(bytes, profile)?.meta.into())
}

pub fn inspect_with_profile(bytes: &[u8], profile: Profile) -> Result<Info> {
    let mut saved = Saved::decode(bytes, profile)?;
    for id in 0..saved.meta.nodes {
        saved.reader.read_node(id, None, &saved.limits)?;
    }
    if !saved.reader.bytes.is_empty() {
        return Err(INVALID.into());
    }
    Ok(saved.meta.into())
}

impl From<Metadata> for Info {
    fn from(meta: Metadata) -> Self {
        Self {
            request: meta.request.unwrap_or_else(|| meta.input.clone()),
            input: meta.input,
            iterations: meta.iterations,
            goal_met: meta.goal_met,
        }
    }
}

#[cfg(test)]
#[test]
fn archive_checksum_compatible_across_alignments_and_tails() {
    assert_eq!(checksum(b"123456789"), 0xcbf43926);
    let buf: Vec<u8> = (0..131).map(|x| (x * 117) as u8).collect();
    for i in 0..8 {
        for j in i..buf.len() {
            let reference = !buf[i..j].iter().fold(!0u32, |crc, &b| {
                CRC_TABLE[(crc as u8 ^ b) as usize] ^ (crc >> 8)
            });
            assert_eq!(checksum(&buf[i..j]), reference);
        }
    }
}
