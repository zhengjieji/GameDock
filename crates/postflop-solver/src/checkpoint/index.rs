//! Seek points into an immutable, locally encoded or fully validated RRCP.
//! The tree's DFS order makes each next-card subtree a contiguous byte range.
//! A separate validated seek file can retain these offsets and decoder
//! dependencies. Building it never changes the RRCP representation.
use super::{Columns, Config, Limits, Node, Profile, Reader, Result, COMPACT, MAGIC, MISMATCH};
use crate::tree::{self, Next};

struct Branch {
    id: usize,
    start: usize,
    end: usize,
    seed: Vec<u64>,
}

/// A bounded set of branch offsets and shared column dependencies.
/// Its owner must keep the associated checkpoint bytes immutable.
pub struct Index {
    branches: Vec<Branch>,
    hands: [usize; 2],
    limits: Limits,
    max_cells: usize,
    len: usize,
    trailer: [u8; 4],
    compact: bool,
}

impl Index {
    pub(crate) fn records(&self) -> impl Iterator<Item = (usize, std::ops::Range<usize>, &[u64])> {
        self.branches
            .iter()
            .map(|b| (b.id, b.start..b.end, b.seed.as_slice()))
    }

    /// Retained storage, including vector capacities and this object.
    pub fn bytes(&self) -> usize {
        size_of::<Self>()
            + self.branches.capacity() * size_of::<Branch>()
            + self
                .branches
                .iter()
                .map(|b| b.seed.capacity() * size_of::<u64>())
                .sum::<usize>()
    }

    pub(crate) fn restore_branch(&self, data: &[u8], root: &mut Node) -> Result<()> {
        // This is a sanity check, not validation of arbitrary input. The
        // caller owns a single immutable file and its matching private index.
        if data.len() != self.len
            || !data.ends_with(&self.trailer)
            || !data.starts_with(if self.compact { COMPACT } else { MAGIC })
        {
            return Err(MISMATCH.into());
        }
        let pos = self
            .branches
            .binary_search_by_key(&root.id, |b| b.id)
            .map_err(|_| MISMATCH)?;
        let branch = &self.branches[pos];
        Self::decode(
            self.hands,
            self.max_cells,
            &self.limits,
            self.compact,
            &branch.seed,
            data.get(branch.start..branch.end).ok_or(MISMATCH)?,
            root,
        )
    }

    pub(crate) fn restore_slice(
        bytes: &[u8],
        root: &mut Node,
        cfg: &Config,
        compact: bool,
        seed: &[u64],
    ) -> Result<()> {
        if (!compact && !seed.is_empty()) || !Columns::valid_seed(seed) {
            return Err(MISMATCH.into());
        }
        let max_cells = match cfg.profile() {
            Profile::Standard => tree::MAX_CELLS,
            Profile::Workstation => tree::LARGE_MAX_CELLS,
            Profile::HighMemory => tree::HIGH_MAX_CELLS,
        };
        Self::decode(
            [cfg.oop.len(), cfg.ip.len()],
            max_cells,
            &Limits::new(cfg, cfg.iterations),
            compact,
            seed,
            bytes,
            root,
        )
    }

    fn decode(
        hands: [usize; 2],
        max_cells: usize,
        limits: &Limits,
        compact: bool,
        seed: &[u64],
        bytes: &[u8],
        root: &mut Node,
    ) -> Result<()> {
        let mut reader = Reader {
            bytes,
            hands,
            max_cells,
            cells: 0,
            compact: compact.then(|| Columns::seeded(seed)),
        };
        let mut next = root.id;
        root.walk_mut(&mut |n| {
            reader.read_node(next, Some(n), limits)?;
            next += 1;
            Ok(())
        })?;
        if !reader.bytes.is_empty() {
            return Err(MISMATCH.into());
        }
        Ok(())
    }
}

// Only visit starting-street decisions. Do not traverse the large subtrees
// to discover their boundaries, or depend on the number of worker lanes.
fn starts(root: &Node, f: &mut impl FnMut(usize)) {
    for action in &root.actions {
        match &action.next {
            Next::Same(next) => starts(next, f),
            Next::Deal(lanes) => {
                for (_, child) in lanes.iter().flatten() {
                    f(child.id);
                }
            }
            _ => {}
        }
    }
}

pub(super) struct Recording {
    index: Index,
    next: usize,
    active: bool,
    remaining: usize,
}

impl Recording {
    pub(super) fn new(
        root: &Node,
        cfg: &Config,
        iterations: usize,
        profile: Profile,
    ) -> Option<Self> {
        let (mib, max_cells) = match profile {
            Profile::Standard => (8, tree::MAX_CELLS),
            Profile::Workstation => (32, tree::LARGE_MAX_CELLS),
            Profile::HighMemory => (64, tree::HIGH_MAX_CELLS),
        };
        let limit = (mib << 20) - size_of::<Index>();
        let mut count = 0;
        starts(root, &mut |_| count += 1);
        if count == 0 || count > limit / size_of::<Branch>() {
            return None;
        }
        let mut branches = vec![];
        branches.try_reserve_exact(count).ok()?;
        let remaining = limit.checked_sub(branches.capacity() * size_of::<Branch>())?;
        starts(root, &mut |id| {
            branches.push(Branch {
                id,
                start: 0,
                end: 0,
                seed: vec![],
            })
        });
        Some(Self {
            index: Index {
                branches,
                hands: [cfg.oop.len(), cfg.ip.len()],
                limits: Limits::new(cfg, iterations),
                max_cells,
                len: 0,
                trailer: [0; 4],
                compact: false,
            },
            next: 0,
            active: false,
            remaining,
        })
    }

    fn close(&mut self, offset: usize, columns: Option<&mut Columns>) -> Option<()> {
        if self.active {
            let prev = &mut self.index.branches[self.next - 1];
            prev.end = offset;
            if let Some(columns) = columns {
                prev.seed = columns.finish_branch(self.remaining)?;
                self.remaining = self
                    .remaining
                    .checked_sub(prev.seed.capacity() * size_of::<u64>())?;
            }
            self.active = false;
        }
        Some(())
    }

    fn visit(
        &mut self,
        node: &Node,
        offset: usize,
        mut columns: Option<&mut Columns>,
    ) -> Option<()> {
        let starts = self
            .index
            .branches
            .get(self.next)
            .is_some_and(|b| b.id == node.id);
        if starts || node.board == 0 {
            self.close(offset, columns.as_deref_mut())?;
        }
        if starts {
            if let Some(columns) = columns {
                columns.begin_branch()?;
            }
            self.index.branches[self.next].start = offset;
            self.active = true;
            self.next += 1;
        }
        Some(())
    }

    // Memory pressure must never prevent an otherwise valid checkpoint.
    pub(super) fn before(
        record: &mut Option<Self>,
        node: &Node,
        offset: usize,
        mut columns: Option<&mut Columns>,
    ) {
        if let Some(rec) = record {
            if rec.visit(node, offset, columns.as_deref_mut()).is_none() {
                if let Some(table) = columns {
                    table.stop_tracing();
                }
                *record = None;
            }
        }
    }

    pub(super) fn finish(mut self, data: &[u8], columns: Option<&mut Columns>) -> Option<Index> {
        self.close(data.len() - 4, columns)?;
        self.index.len = data.len();
        self.index.trailer.copy_from_slice(&data[data.len() - 4..]);
        self.index.compact = data.starts_with(COMPACT);
        (self.next == self.index.branches.len()).then_some(self.index)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkpoint::{checksum, fields, write_node, Saved, MAX_BYTES};
    use crate::tree::Cell;
    use serde::Deserialize;
    use serde_json::json;

    fn bits(node: &mut Node) -> Vec<(u64, u64)> {
        let mut values = vec![];
        node.walk_mut(&mut |n| {
            values.extend(n.cells.iter().map(fields));
            Ok(())
        })
        .unwrap();
        values
    }

    fn verify_all(node: &mut Node, index: &Index, data: &[u8]) -> usize {
        let mut tested = 0;
        // Seek backwards in the file, independently of the original worker count.
        for action in node.actions.iter_mut().rev() {
            match &mut action.next {
                Next::Same(child) => tested += verify_all(child, index, data),
                Next::Deal(lanes) => {
                    for (_, child) in lanes.iter_mut().flatten().rev() {
                        let original = bits(child);
                        if tested == 0 {
                            assert!(index
                                .restore_branch(&data[..data.len() - 1], child)
                                .is_err());
                            child.actor ^= 1;
                            assert!(index.restore_branch(data, child).is_err());
                            child.actor ^= 1;
                        }
                        child
                            .walk_mut(&mut |n| {
                                n.cells.fill(Cell {
                                    regret: f64::NAN,
                                    sum: f64::NAN,
                                });
                                Ok(())
                            })
                            .unwrap();
                        index.restore_branch(data, child).unwrap();
                        assert_eq!(bits(child), original);
                        tested += 1;
                    }
                }
                _ => {}
            }
        }
        tested
    }

    #[test]
    fn dropping_an_exhausted_index_never_changes_the_stream() {
        let input = json!({
            "board":["Js","8h","4c","3h"],"oop":["AsKd","AhKh"],"ip":["2h3d","JdJc"],
            "bets":[50], "pot":10,"stack":8,"iterations":3,"export_runout":[]
        });
        let cfg = Config::deserialize(&input).unwrap();
        let mut done = false;
        crate::solve_with_checkpoint(&input, None, |_, _, frame| {
            let Some(f) = frame.filter(|f| f.finished) else {
                return true;
            };
            let mut record = Recording::new(f.root, &cfg, f.iterations, f.profile);
            record.as_mut().unwrap().remaining = 0;
            let expected = f.encode().unwrap();
            let offset = 12 + u32::from_le_bytes(expected[8..12].try_into().unwrap()) as usize;
            let mut out = expected[..offset].to_vec();
            let mut columns = Columns::new();
            f.root
                .walk_mut(&mut |node| {
                    Recording::before(&mut record, node, out.len(), Some(&mut columns));
                    columns.encode(node, &mut out);
                    Ok(())
                })
                .unwrap();
            assert!(record.is_none());
            out.extend(checksum(&out).to_le_bytes());
            assert_eq!(out, expected);
            done = true;
            true
        })
        .unwrap();
        assert!(done);
    }

    #[test]
    fn river_needs_no_branch_storage() {
        let input = json!({
            "board":["Js","8h","4c","3h","6h"],"oop":["AsKd"],"ip":["2h3d"],
            "bets":[50], "pot":10,"stack":8,"iterations":1
        });
        let mut done = false;
        crate::solve_with_checkpoint(&input, None, |_, _, frame| {
            let Some(f) = frame.filter(|f| f.finished) else {
                return true;
            };
            let (bytes, index) = f.encode_indexed(&input).unwrap();
            assert!(index.is_none());
            assert_eq!(f.encode().unwrap(), bytes);
            done = true;
            true
        })
        .unwrap();
        assert!(done);
    }

    #[test]
    fn fresh_and_imported_indexes_preserve_each_subtree_and_both_formats() {
        for board in [json!(["Js", "8h", "4c"]), json!(["Js", "8h", "4c", "3h"])] {
            let input = json!({
                "board":board, "oop":["AsKd","AhKh"], "ip":["2h3d","JdJc"],
                "bets":[50], "pot":10,"stack":8,"threads":4,"iterations":3,
                "algorithm":"dcfr", "export_runout":[], "collect_curve":true,
                "locks":[{"node":0, "combo":"AsKd", "strategy":[0.25,0.75]}]
            });
            let cfg = Config::deserialize(&input).unwrap();
            let mut done = false;
            crate::solve_with_checkpoint(&input, None, |_, _, frame| {
                let Some(f) = frame.filter(|f| f.finished) else {
                    return true;
                };
                let flat = f.encode().unwrap();
                let (data, index) = f.encode_indexed(&input).unwrap();
                let index = index.unwrap();
                assert!(index.bytes() <= 8 << 20);
                assert_eq!(data, flat);
                assert!(index.restore_branch(&data, f.root).is_err());
                assert!(index.branches.iter().any(|b| !b.seed.is_empty()));
                let count = verify_all(f.root, &index, &data);
                assert_eq!(count, index.branches.len());
                assert!(count > 48);
                let meta = u32::from_le_bytes(data[8..12].try_into().unwrap()) as usize;
                let mut old = data[..12 + meta].to_vec();
                old[..8].copy_from_slice(MAGIC);
                f.root
                    .walk_mut(&mut |n| write_node(n, &mut old, MAX_BYTES))
                    .unwrap();
                old.extend(checksum(&old).to_le_bytes());
                for bytes in [&data, &old] {
                    let saved = Saved::decode(bytes, Profile::Standard).unwrap();
                    let expected = bits(f.root);
                    let (_, imported) = saved.restore_indexed(f.root, &cfg).unwrap();
                    assert_eq!(expected, bits(f.root));
                    let imported = imported.unwrap();
                    assert_eq!(verify_all(f.root, &imported, bytes), count);
                    let (_, loaded) = crate::open_with_view(
                        bytes.clone().into(),
                        &[],
                        Profile::Standard,
                        |_, _, _| true,
                    )
                    .unwrap();
                    let loaded = loaded.unwrap();
                    let seek = loaded.seek_bytes(&input).unwrap();
                    let cards = vec!["9h".to_owned()];
                    let projection = crate::project_seek(
                        &mut std::io::Cursor::new(bytes),
                        &seek,
                        &input,
                        Profile::Standard,
                        &cards,
                    )
                    .unwrap();
                    assert_eq!(projection.result, loaded.project(&cards).unwrap());
                    assert!(projection.read_bytes < bytes.len());
                    for (w, r) in index.branches.iter().zip(&imported.branches) {
                        assert_eq!(w.id, r.id);
                        if imported.compact {
                            assert_eq!((w.start, w.end, &w.seed), (r.start, r.end, &r.seed));
                        } else {
                            assert!(r.seed.is_empty());
                        }
                    }
                }
                done = true;
                true
            })
            .unwrap();
            assert!(done);
        }
    }
}
