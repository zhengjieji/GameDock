//! A disposable, locally generated sidecar for random-access RRCP reads.
//! Never open a resumable solve with this data. Only a complete RRCP and
//! its original validation path may restore an optimizer. Recreate topology
//! and decoder limits from configuration, not file-supplied dimensions.
use super::{deal_bytes, render, Start, Viewer};
use crate::{
    checkpoint::{self, Index},
    tree::{Cell, Next, Node},
    Config, Deck, Profile,
};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::{Read, Seek, SeekFrom},
    sync::Arc,
};

const MAGIC: &[u8; 8] = b"RRSI\x01\r\n\x1a";
// v2 stores a second reduction at the initial chance boundary, for both
// flop and turn starts. Older v1 indexes store only profile values.
const RESPONSE_MAGIC: &[u8; 8] = b"RRSI\x02\r\n\x1a";
const INVALID: &str = "Saved projection index or checkpoint branch is invalid";
const LIMIT: usize = 112 << 20;
const MAX_JSON: usize = 512 << 10;
type Result<T> = std::result::Result<T, String>;

/// IO counts refer to bytes requested from the RRCP alone. They do not
/// count the index, platform read-ahead, file-system cache or API output.
pub struct Projected {
    pub result: Value,
    pub read_bytes: usize,
    pub spans: usize,
}

fn fingerprint(input: &Value) -> Result<[u8; 32]> {
    let bytes = serde_json::to_vec(input).map_err(|_| INVALID)?;
    Ok(Sha256::digest(bytes).into())
}

impl Viewer {
    /// Persist the starting-street state, unconditional chance values,
    /// dictionary dependencies and digest for each complete next-card branch.
    /// The caller binds the resulting bytes to its trusted local catalog.
    pub fn seek_bytes(&self, input: &Value) -> Result<Vec<u8>> {
        let archive = &self.file.data;
        let summary = serde_json::to_vec(&self.summary).map_err(|_| INVALID)?;
        if summary.len() > MAX_JSON {
            return Err(INVALID.into());
        }
        let head = 12 + u32::from_le_bytes(archive[8..12].try_into().unwrap()) as usize;
        let mut output = Vec::new();
        output.extend(if self.start.responses.is_empty() {
            MAGIC
        } else {
            RESPONSE_MAGIC
        });
        output.extend(fingerprint(input)?);
        output.extend((archive.len() as u64).to_le_bytes());
        output.extend((head as u32).to_le_bytes());
        output.extend(Sha256::digest(&archive[..head]));
        output.extend(&archive[archive.len() - 4..]);
        output.extend((summary.len() as u32).to_le_bytes());
        output.extend(summary);
        // Counts and ordering are implied by the validated topology.
        for row in self.start.cells.values() {
            for cell in row {
                output.extend(cell.regret.to_le_bytes());
                output.extend(cell.sum.to_le_bytes());
            }
        }
        for row in self
            .start
            .totals
            .values()
            .chain(self.start.responses.values())
        {
            for value in row {
                output.extend(value.to_le_bytes())
            }
        }
        for (id, span, seed) in self.file.index.records() {
            if output.len() + 56 + seed.len() * 8 + 32 > LIMIT {
                return Err(INVALID.into());
            }
            output.extend((id as u32).to_le_bytes());
            output.extend((span.start as u64).to_le_bytes());
            output.extend((span.end as u64).to_le_bytes());
            output.extend(Sha256::digest(&archive[span]));
            output.extend((seed.len() as u32).to_le_bytes());
            for word in seed {
                output.extend(word.to_le_bytes());
            }
        }
        output.extend(Sha256::digest(&output));
        Ok(output)
    }
}

struct Cursor<'a>(&'a [u8]);
impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (v, rest) = self.0.split_at_checked(n).ok_or(INVALID)?;
        self.0 = rest;
        Ok(v)
    }
    fn u32(&mut self) -> Result<usize> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()) as usize)
    }
    fn size(&mut self) -> Result<usize> {
        usize::try_from(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
            .map_err(|_| INVALID.into())
    }
    fn number(&mut self) -> Result<f64> {
        let n = f64::from_le_bytes(self.take(8)?.try_into().unwrap());
        if !n.is_finite() {
            return Err(INVALID.into());
        }
        Ok(n)
    }

    // DFS id order agrees with Start's sorted cell keys. Derive all chance
    // keys and dimensions anew, including actions not on the projected path.
    fn initial(
        &mut self,
        cfg: &Config,
        n: &Node,
        start: &mut Start,
        branches: &mut Vec<usize>,
        responses: bool,
    ) -> Result<()> {
        let widths = [cfg.oop.len(), cfg.ip.len()];
        let k = n.actions.len();
        let count = widths[n.actor] * k;
        start.bytes += count * 16 + 128;
        if start.bytes > 32 << 20 {
            return Err(INVALID.into());
        }
        let mut cells = Vec::with_capacity(count);
        for i in 0..count {
            let cell = Cell {
                regret: self.number()?,
                sum: self.number()?,
            };
            if n.locked.get(i / k) == Some(&true) && (cell.regret != 0. || cell.sum != 0.) {
                return Err(INVALID.into());
            }
            cells.push(cell);
        }
        if !checkpoint::validate_initial(cfg, &cells) {
            return Err(INVALID.into());
        }
        start.cells.insert(n.id, cells);
        for (i, edge) in n.actions.iter().enumerate() {
            match &edge.next {
                Next::Same(child) => self.initial(cfg, child, start, branches, responses)?,
                Next::Deal(lanes) => {
                    start.bytes += deal_bytes(widths[0] + widths[1], responses);
                    if start.bytes > 32 << 20 {
                        return Err(INVALID.into());
                    }
                    for (seat, width) in widths.iter().enumerate() {
                        start.totals.insert((n.id, i, seat), vec![0.; *width]);
                        if responses {
                            start.responses.insert((n.id, i, seat), vec![0.; *width]);
                        }
                    }
                    branches.extend(lanes.iter().flatten().map(|(_, child)| child.id));
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn selected(
        &mut self,
        ids: Vec<usize>,
        projected: Option<&[usize]>,
        head: usize,
        len: usize,
    ) -> Result<BTreeMap<usize, Span<'a>>> {
        let mut last = head;
        let mut selected = BTreeMap::new();
        for id in ids {
            if self.u32()? != id {
                return Err(INVALID.into());
            }
            let offset = self.size()?;
            let end = self.size()?;
            if offset < last || end <= offset || end > len - 4 {
                return Err(INVALID.into());
            }
            last = end;
            let hash = self.take(32)?;
            let words = self.u32()?;
            // At most 8192 dictionary + 64 recent slots and their bitmap.
            if words > 8385 {
                return Err(INVALID.into());
            }
            let seed = self.take(words * 8)?;
            if projected.is_none_or(|ids| ids[id] != usize::MAX) {
                selected.insert(
                    id,
                    Span {
                        offset,
                        bytes: end - offset,
                        hash,
                        seed,
                    },
                );
            }
        }
        if !self.0.is_empty() || selected.is_empty() {
            return Err(INVALID.into());
        }
        Ok(selected)
    }
}

struct Span<'a> {
    offset: usize,
    bytes: usize,
    hash: &'a [u8],
    seed: &'a [u8],
}
struct Archive<'a, R> {
    file: &'a mut R,
    bytes: usize,
    spans: usize,
}

impl<R: Read + Seek> Archive<'_, R> {
    fn read(&mut self, offset: usize, n: usize) -> Result<Vec<u8>> {
        let mut data = Vec::new();
        data.try_reserve_exact(n).map_err(|_| INVALID)?;
        data.resize(n, 0);
        self.file
            .seek(SeekFrom::Start(offset as u64))
            .map_err(|_| INVALID)?;
        self.file.read_exact(&mut data).map_err(|_| INVALID)?;
        self.bytes += n;
        self.spans += 1;
        Ok(data)
    }

    fn branch(
        &mut self,
        span: Span<'_>,
        cfg: &Config,
        compact: bool,
        node: &mut Node,
    ) -> Result<()> {
        // The RRCP writer uses at most 18 bytes per cell, 14 per node.
        // Bound the allocation by the selected geometry even on corrupt input.
        let mut max = 0;
        node.walk_mut(&mut |n| {
            max += 14 + 18 * n.cells.len();
            Ok(())
        })?;
        if span.bytes > max {
            return Err(INVALID.into());
        }
        let data = self.read(span.offset, span.bytes)?;
        if Sha256::digest(&data)[..] != *span.hash {
            return Err(INVALID.into());
        }
        let seed: Vec<u64> = span
            .seed
            .chunks_exact(8)
            .map(|v| u64::from_le_bytes(v.try_into().unwrap()))
            .collect();
        Index::restore_slice(&data, node, cfg, compact, &seed)
    }
}

/// Read through only the subtrees of a selected first draw, except when
/// recovering a v1 turn index without response totals. Legacy v1 flop
/// projections omit flop_quality: a selected turn cannot reconstruct it.
/// The path and
/// input use the same suit order as the solver. Only use indexes generated
/// locally or installed with a trusted catalog. No caller-supplied offsets.
pub fn project_seek<R: Read + Seek>(
    file: &mut R,
    index: &[u8],
    input: &Value,
    profile: Profile,
    runout: &[String],
) -> Result<Projected> {
    read_projection(file, index, input, profile, runout, None)
}

/// Compare one decision across the next public draw in a trusted local
/// seek index. `runout` is the known prefix and `path` lists action indices
/// from the root, skipping the deals themselves. Reads each required branch
/// once. An already known turn therefore requires just one branch.
pub fn sweep_seek<R: Read + Seek>(
    file: &mut R,
    index: &[u8],
    input: &Value,
    profile: Profile,
    runout: &[String],
    path: &[usize],
) -> Result<Projected> {
    read_projection(file, index, input, profile, runout, Some(path))
}

fn read_projection<R: Read + Seek>(
    file: &mut R,
    index: &[u8],
    input: &Value,
    profile: Profile,
    runout: &[String],
    path: Option<&[usize]>,
) -> Result<Projected> {
    if !(40..=LIMIT).contains(&index.len()) || (path.is_none() && runout.is_empty()) {
        return Err(INVALID.into());
    }
    let (body, sum) = index.split_at(index.len() - 32);
    if Sha256::digest(body)[..] != *sum {
        return Err(INVALID.into());
    }
    let mut reader = Cursor(body);
    let version = reader.take(8)?;
    let responses = version == RESPONSE_MAGIC;
    if (!responses && version != MAGIC) || reader.take(32)? != fingerprint(input)? {
        return Err(INVALID.into());
    }
    let len = reader.size()?;
    let head = reader.u32()?;
    if !(12..=MAX_JSON + 12).contains(&head)
        || len < head + 4
        || len > checkpoint::max_bytes_for(profile)
        || file.seek(SeekFrom::End(0)).map_err(|_| INVALID)? != len as u64
    {
        return Err(INVALID.into());
    }
    let mut archive = Archive {
        file,
        bytes: 0,
        spans: 0,
    };
    let header = archive.read(0, head)?;
    if header[..4] != *b"RRCP"
        || !matches!(header[4], 1 | 2)
        || header[5..8] != *b"\r\n\x1a"
        || Sha256::digest(&header)[..] != *reader.take(32)?
        || archive.read(len - 4, 4)? != reader.take(4)?
    {
        return Err(INVALID.into());
    }
    let compact = header[4] == 2;
    let size = reader.u32()?;
    if size > MAX_JSON {
        return Err(INVALID.into());
    }
    let summary: Value = serde_json::from_slice(reader.take(size)?).map_err(|_| INVALID)?;
    let mut cfg = Config::deserialize(input).map_err(|e| e.to_string())?;
    cfg.high_memory = profile == Profile::HighMemory;
    // Validate the original configuration before substituting the completed
    // count or projection. A seek index cannot relax checkpoint admission.
    cfg.validate()?;
    if !matches!(cfg.board.len(), 3 | 4)
        || (cfg.large_tree && profile == Profile::Standard)
        || (!cfg.large_tree && len > checkpoint::MAX_BYTES)
    {
        return Err(INVALID.into());
    }
    let done = summary["iterations"].as_u64().ok_or(INVALID)?;
    if done > cfg.iterations as u64 {
        return Err(INVALID.into());
    }
    cfg.iterations = done as usize;
    cfg.root_only = false;
    cfg.export_runout = Some(runout.to_vec());
    cfg.validate()?;
    let deck = Deck::new(&cfg)?;
    let mut spans = BTreeMap::new();
    let result = render(
        cfg.clone(),
        &deck,
        summary,
        runout,
        path,
        |root, projected| {
            let mut start = Start {
                totals: BTreeMap::new(),
                responses: BTreeMap::new(),
                cells: BTreeMap::new(),
                bytes: 0,
            };
            let mut ids = vec![];
            reader.initial(&cfg, root, &mut start, &mut ids, responses)?;
            for row in start
                .totals
                .values_mut()
                .chain(start.responses.values_mut())
            {
                for v in row {
                    *v = reader.number()?;
                    if v.abs() > (cfg.pot + cfg.stack * 2) as f64 {
                        return Err(INVALID.into());
                    }
                }
            }
            let spans = &mut spans;
            let recover = path.is_none() && cfg.board.len() == 4 && !responses;
            *spans = reader.selected(ids, (!recover).then_some(projected), head, len)?;
            let archive = &mut archive;
            let cfg = &cfg;
            Ok((Arc::new(start), move |child: &mut Node| {
                let range = spans.remove(&child.id).ok_or(INVALID)?;
                archive.branch(range, cfg, compact, child)
            }))
        },
    )?;
    if !spans.is_empty() {
        return Err(INVALID.into());
    }
    Ok(Projected {
        result,
        read_bytes: archive.bytes,
        spans: archive.spans,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{cards::name, solve_with_view};
    use serde_json::json;
    use std::io::Cursor as Stream;
    mod sweep;

    fn fixture() -> (Value, Viewer) {
        let input = json!({"board":["Js","8h","4c"],
          "oop":[{"combo":"AsAh","weight":0.3},{"combo":"QsQd","weight":0.7},"JcJd"],
          "ip":["2s3s","ThTc","KsKc"],"pot":11,"stack":9,"min_bet":2,
          "bets":[50],"iterations":3,"threads":3,"collect_curve":true,"export_runout":[]});
        let view = indexed(&input);
        (input, view)
    }

    fn indexed(input: &Value) -> Viewer {
        let (_, view) = solve_with_view(input, None, Profile::Standard, |_, _, f| {
            if let Some(frame) = f.filter(|f| f.finished) {
                frame.encode_for_browsing(input).unwrap();
            }
            true
        })
        .unwrap();
        view.unwrap()
    }

    fn response_bytes(v: &Viewer, bytes: &[u8]) -> std::ops::Range<usize> {
        assert_eq!(&bytes[..8], RESPONSE_MAGIC);
        let summary_len = u32::from_le_bytes(bytes[88..92].try_into().unwrap()) as usize;
        let start = 92
            + summary_len
            + v.start.cells.values().map(|v| 16 * v.len()).sum::<usize>()
            + v.start.totals.values().map(|v| 8 * v.len()).sum::<usize>();
        let count = v
            .start
            .responses
            .values()
            .map(|v| 8 * v.len())
            .sum::<usize>();
        assert!(count > 0);
        start..start + count
    }

    // The original wire format stores every profile value, no responses.
    fn legacy_index(v: &Viewer, bytes: &[u8]) -> Vec<u8> {
        let mut legacy = bytes[..bytes.len() - 32].to_vec();
        legacy[..8].copy_from_slice(MAGIC);
        legacy.drain(response_bytes(v, bytes));
        legacy.extend(Sha256::digest(&legacy));
        legacy
    }

    #[test]
    fn v1_flop_projection_reads_no_extra_branch_and_omits_only_missing_responses() {
        let (q, v) = fixture();
        let current = v.seek_bytes(&q).unwrap();
        let legacy = legacy_index(&v, &current);
        assert!(v.summary.get("flop_quality").is_none());
        let project = |index: &[u8], cards: &[String]| {
            project_seek(
                &mut Stream::new(&v.file.data),
                index,
                &q,
                Profile::Standard,
                cards,
            )
            .unwrap()
        };
        for cards in [vec!["7h".into()], vec!["7h".into(), "6h".into()]] {
            let old = project(&legacy, &cards);
            let mut new = project(&current, &cards);
            assert_eq!(old.spans, new.spans);
            assert_eq!(old.read_bytes, new.read_bytes);
            assert!(old.read_bytes < v.file.data.len() / 4);
            assert!(old.result.get("flop_quality").is_none());
            assert!(new.result["flop_quality"].is_object());
            assert_eq!(
                new.result,
                crate::leg_with_profile(&v.file.data, &cards, Profile::Standard).unwrap()
            );
            new.result.as_object_mut().unwrap().remove("flop_quality");
            assert_eq!(new.result, old.result);
        }
        for (cards, path) in [(vec![], vec![0, 0]), (vec!["7h".into()], vec![0, 0, 0, 0])] {
            let run = |index: &[u8]| {
                sweep_seek(
                    &mut Stream::new(&v.file.data),
                    index,
                    &q,
                    Profile::Standard,
                    &cards,
                    &path,
                )
                .unwrap()
            };
            let old = run(&legacy);
            let new = run(&current);
            assert_eq!(new.spans, old.spans);
            assert_eq!(new.read_bytes, old.read_bytes);
            assert_eq!(new.result, old.result);
            assert_eq!(new.result, v.sweep(&cards, &path).unwrap());
            assert!(new.result.get("flop_quality").is_none());
            assert!(new.result["nodes"][0]["response"].is_object());
        }
    }

    #[test]
    fn all_turns_match_average_strategy_independent_of_future_draw() {
        let (q, v) = fixture();
        let bytes = v.seek_bytes(&q).unwrap();
        assert_eq!(&bytes[..8], RESPONSE_MAGIC);
        let mut cursor = Stream::new(&v.file.data);
        let origin = v.project(&[]).unwrap();
        let mut checked = 0;
        for card in (0..52)
            .map(name)
            .filter(|s| !q["board"].as_array().unwrap().contains(&json!(s)))
        {
            let cards = [card.clone()];
            let turn = project_seek(&mut cursor, &bytes, &q, Profile::Standard, &cards).unwrap();
            assert_eq!(turn.result, v.project(&cards).unwrap());
            assert_eq!(
                turn.result["nodes"][0]["combos"],
                origin["nodes"][0]["combos"]
            );
            let path = [
                card.clone(),
                if card == "7h" { "6h" } else { "7h" }.to_owned(),
            ];
            let river = project_seek(&mut cursor, &bytes, &q, Profile::Standard, &path).unwrap();
            assert_eq!(river.result, v.project(&path).unwrap());
            assert_eq!(river.read_bytes, turn.read_bytes);
            assert_eq!(river.spans, turn.spans);
            assert!(turn.spans > 2 && turn.read_bytes < v.file.data.len() / 4);
            checked += 1;
        }
        assert_eq!(checked, 49);
    }

    #[test]
    fn turn_index_uses_unconditional_responses_and_recovers_legacy_totals() {
        let q = json!({"board":["Js","8h","4c","7s"],
            "oop":["AsAh","QsQd","JcJd"],"ip":["2s3s","ThTc","KsKc"],
            "pot":11,"stack":9,"bets":[50],"iterations":2,"threads":4});
        let v = indexed(&q);
        let bytes = v.seek_bytes(&q).unwrap();
        assert_eq!(&bytes[..8], RESPONSE_MAGIC);
        for key in ["nodes", "turn_quality", "river_quality"] {
            assert!(v.summary.get(key).is_none());
        }
        let source = v.project(&[]).unwrap();
        assert!(source.get("river_quality").is_none());
        let cards = ["Ks".to_owned()];
        let project = |index: &[u8]| {
            project_seek(
                &mut Stream::new(&v.file.data),
                index,
                &q,
                Profile::Standard,
                &cards,
            )
        };
        let current = project(&bytes).unwrap();
        assert_eq!(current.result, v.project(&cards).unwrap());
        assert_eq!(
            current.result,
            crate::leg_with_profile(&v.file.data, &cards, Profile::Standard).unwrap()
        );
        assert_eq!(
            current.result["turn_quality"]["0"],
            source["turn_quality"]["0"]
        );
        assert!(current.read_bytes < v.file.data.len() / 4);
        // The old sidecar had profile values only. Reproduce that exact wire
        // layout and ensure its recovery reads all rivers without exporting them.
        let responses = response_bytes(&v, &bytes).start;
        let legacy = legacy_index(&v, &bytes);
        let recovered = project(&legacy).unwrap();
        assert_eq!(recovered.spans, 2 + v.file.index.records().count());
        assert_eq!(recovered.result, current.result);
        for index in [&bytes, &legacy] {
            let sweep = sweep_seek(
                &mut Stream::new(&v.file.data),
                index,
                &q,
                Profile::Standard,
                &[],
                &[0, 0],
            )
            .unwrap();
            assert_eq!(sweep.result, v.sweep(&[], &[0, 0]).unwrap());
            assert_eq!(sweep.spans, 2 + 48);
            assert!(sweep.result.get("turn_quality").is_none());
            assert!(sweep.result.get("river_quality").is_none());
            let row = sweep.result["nodes"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["board"][4] == "Ks")
                .unwrap();
            assert_eq!(row["response"], current.result["river_quality"]["2"]);
        }
        let mut corrupt = bytes[..bytes.len() - 32].to_vec();
        corrupt[responses..responses + 8].copy_from_slice(&f64::NAN.to_le_bytes());
        corrupt.extend(Sha256::digest(&corrupt));
        assert!(project(&corrupt).is_err());
    }

    #[test]
    fn malformed_seed_and_sidecar_fail_before_reporting_a_projection() {
        let (q, v) = fixture();
        let bytes = v.seek_bytes(&q).unwrap();
        let raw = v.file.data.as_ref();
        let cards = ["7h".into()];
        let run = |q: &Value, index: &[u8], raw: &[u8]| {
            project_seek(&mut Stream::new(raw), index, q, Profile::Standard, &cards)
        };
        for cut in [0, 1, 8, 40, bytes.len() / 2, bytes.len() - 1] {
            assert!(run(&q, &bytes[..cut], raw).is_err());
        }
        let mut different = q.clone();
        different["oop"][0]["weight"] = json!(1.0);
        assert!(run(&different, &bytes, raw).is_err());
        assert!(run(&q, &bytes, &raw[1..]).is_err());
        for at in [0, 12, raw.len() - 1] {
            let mut damaged = raw.to_vec();
            damaged[at] ^= 1;
            assert!(run(&q, &bytes, &damaged).is_err());
        }
        let reseal = |data: &mut Vec<u8>| {
            data.truncate(data.len() - 32);
            data.extend(Sha256::digest(&data));
        };
        let mut bad = bytes.clone();
        let summary_len = u32::from_le_bytes(bad[88..92].try_into().unwrap()) as usize;
        let cells = 92 + summary_len;
        let records = response_bytes(&v, &bytes).end;
        bad[cells..cells + 8].copy_from_slice(&f64::NAN.to_le_bytes());
        reseal(&mut bad);
        assert!(run(&q, &bad, raw).is_err());
        for at in [records + 4, records + 12, records + 52] {
            let mut bad = bytes.clone();
            bad[at..at + 4].fill(0xff);
            reseal(&mut bad);
            assert!(run(&q, &bad, raw).is_err());
        }
        // Keep sizes and outer checksums valid. A corrupt v2 bitmap must
        // not be able to read past the supplied dictionary words.
        let mut pos = records;
        let mut poisoned = bytes.clone();
        let mut found = false;
        for (_, _, seed) in v.file.index.records() {
            if !seed.is_empty() {
                poisoned[pos + 56..pos + 56 + 129 * 8].fill(0);
                found = true;
            }
            pos += 56 + seed.len() * 8;
        }
        assert!(found);
        reseal(&mut poisoned);
        assert!(run(&q, &poisoned, raw).is_err());
    }
}
